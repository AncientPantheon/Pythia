import { PLACEMENT_RETENTION_MS } from "./db.js";
import type { PlacementStore } from "./placements.js";

export type MempoolStatus = "pending" | "mined" | "piling-up";

export interface MempoolKeyView {
  requestKey: string;
  status: MempoolStatus;
  targetId: string;
  url: string;
  pool: string;
  placedAt: string;
  blockHeight?: number;
}

export interface MempoolPoolTotals {
  pending: number;
  mined: number;
  pilingUp: number;
}

export interface MempoolSnapshot {
  keys: MempoolKeyView[];
  totals: { upload: MempoolPoolTotals; observation: MempoolPoolTotals };
}

/** Per-node load for ONE node, as the rollup reports it.
 *
 * `unmined` is pending + piling-up: a piling-up key is still sitting in that
 * node's mempool, so it is load. Mined keys are counted into NEITHER field —
 * they are resolved, and (because the cache deliberately keeps them for the
 * admin view) a mined-inclusive count would only ever grow. */
export interface MempoolTargetLoad {
  unmined: number;
  pilingUp: number;
}

/**
 * The aggregate `/api/mempool` serves, computed in ONE pass over the cache and
 * allocating only the rollup — never the per-key {@link MempoolKeyView}s. That
 * is the point of its existence next to {@link MempoolSnapshot}: the public
 * endpoint is anonymous and unthrottled, so materialising a 7-field view per
 * cached key on every request made the per-request cost scale with all of the
 * gateway's historical traffic.
 *
 * `pilingUp` stays a COUNT here. The observer reports what it sees; turning it
 * into a boolean is an anonymisation decision, and that decision belongs to the
 * route that publishes it, where it is documented.
 */
export interface MempoolLoadRollup {
  totals: { upload: MempoolPoolTotals; observation: MempoolPoolTotals };
  byTarget: Map<string, MempoolTargetLoad>;
}

/** Resolve a batch of request keys to their CONFIRMATION outcome (the same
 * primitive `POST /stoachain/poll` already uses). A key still pending is
 * simply ABSENT from the returned map. */
export type PollConfirmationFn = (
  requestKeys: string[],
) => Promise<Map<string, { final: boolean; blockHeight?: number }>>;

export interface MempoolObserverOptions {
  placements: PlacementStore;
  poll: PollConfirmationFn;
  /** ms-epoch clock (injectable for deterministic piling-up tests). */
  clock?: () => number;
  /** How long a key may sit pending before it's shown as piling-up (default 5 min). */
  pilingUpAfterMs?: number;
  /** Poll-loop cadence when started (default 15s). */
  intervalMs?: number;
}

const DEFAULT_PILING_UP_AFTER_MS = 5 * 60_000;

/**
 * Most request keys in ONE `/poll` to a node.
 *
 * The tick used to send every unresolved key in a single request. On 2026-12-28
 * a StoaChain operator measured 117 KB bodies (~2,560 keys) every 15 s against
 * one node, with ~3 responses a minute over 50 KB; that node's memory reached
 * its 12 GB cap and it was OOM-killed three times in a day, while the siblings
 * we were not using sat at ~1 GB.
 *
 * The root cause was separate (we read `blockHeight` from the wrong field, so
 * nothing ever resolved — see reads/poll.ts), but an unbounded request is
 * unbounded regardless: one busy day rebuilds the same shape. 100 is the figure
 * the node operator asked for.
 */
export const MAX_KEYS_PER_POLL = 100;
const DEFAULT_INTERVAL_MS = 15_000;

/**
 * The **self-polling mempool viewer** — the observability upgrade to
 * `PlacementStore`. Unlike `TxTracker` (`apps/pythia/src/pyth/txTracker.ts`),
 * which deletes each key the moment it resolves and tracks billing state,
 * this cache is durable and organized by node: it keeps resolved (mined)
 * keys around so the admin page can show them, not just pending ones.
 */
export class MempoolObserver {
  private readonly placements: PlacementStore;
  private readonly poll: PollConfirmationFn;
  private readonly clock: () => number;
  private readonly pilingUpAfterMs: number;
  private readonly intervalMs: number;
  private readonly cache = new Map<
    string,
    { status: MempoolStatus; targetId: string; url: string; pool: string; placedAt: string; blockHeight?: number }
  >();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(opts: MempoolObserverOptions) {
    this.placements = opts.placements;
    this.poll = opts.poll;
    this.clock = opts.clock ?? (() => Date.now());
    this.pilingUpAfterMs = opts.pilingUpAfterMs ?? DEFAULT_PILING_UP_AFTER_MS;
    this.intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  }

  /** One resolution pass: poll every known key not already cached as
   * "mined", and update the cache from the result. Best-effort — a transient
   * poll error just retries next tick (the unresolved keys stay as they were). */
  async tick(): Promise<void> {
    const entries = this.placements.all();
    const keys = Object.keys(entries).filter((rk) => this.cache.get(rk)?.status !== "mined");
    if (keys.length === 0) {
      // Still evict: a fleet that has gone quiet is exactly when the cache
      // would otherwise sit on its whole history forever.
      this.evict();
      return;
    }

    // Chunked, and SEQUENTIALLY: the point is to stop handing one node a huge
    // body, which firing every chunk at once would not achieve. A failing chunk
    // costs only its own keys — they simply stay unresolved until the next tick,
    // which is the same outcome as a failed whole-poll but for 100 keys rather
    // than thousands.
    const outcomes = new Map<string, { final: boolean; blockHeight?: number }>();
    for (let i = 0; i < keys.length; i += MAX_KEYS_PER_POLL) {
      const chunk = keys.slice(i, i + MAX_KEYS_PER_POLL);
      try {
        for (const [k, v] of await this.poll(chunk)) outcomes.set(k, v);
      } catch {
        // leave this chunk unresolved; the next tick retries it
      }
    }

    const now = this.clock();
    for (const rk of keys) {
      const entry = entries[rk];
      const placement = entry.placements[0];
      const outcome = outcomes.get(rk);
      const status: MempoolStatus =
        outcome?.final ? "mined" : now - new Date(entry.placedAt).getTime() >= this.pilingUpAfterMs ? "piling-up" : "pending";
      this.cache.set(rk, {
        status,
        targetId: placement?.targetId ?? "",
        url: placement?.url ?? "",
        pool: placement?.pool ?? "",
        placedAt: entry.placedAt,
        blockHeight: outcome?.final ? outcome.blockHeight : undefined,
      });
    }
    // AFTER the refresh, so a key the store has already pruned cannot be
    // re-admitted by this very tick and then outlive the window.
    this.evict();
  }

  /**
   * Bound the cache on the SAME window `PlacementStore.prune` uses
   * ({@link PLACEMENT_RETENTION_MS}): past 2.5 × the chain's max TTL a request
   * key is necessarily resolved, so an entry older than that is outliving its
   * own source row. Without this the cache never shrank at all, which is what
   * made every anonymous `/api/mempool` request cost O(total historical
   * traffic). Driven by the injected `clock()` so it is deterministic in tests.
   */
  private evict(): void {
    const cutoff = this.clock() - PLACEMENT_RETENTION_MS;
    for (const [requestKey, v] of this.cache) {
      if (new Date(v.placedAt).getTime() < cutoff) this.cache.delete(requestKey);
    }
  }

  /** ONE cached key, by direct index hit — no array built, no scan. The public
   * key route runs on this: `snapshot().keys` is an array whose length grows
   * with fleet traffic, so indexing it per probe (let alone scanning it) put an
   * O(N) allocation on an ungated endpoint. */
  lookup(requestKey: string): MempoolKeyView | undefined {
    const v = this.cache.get(requestKey);
    if (!v) return undefined;
    return {
      requestKey,
      status: v.status,
      targetId: v.targetId,
      url: v.url,
      pool: v.pool,
      placedAt: v.placedAt,
      blockHeight: v.blockHeight,
    };
  }

  /** The aggregate behind `/api/mempool` — see {@link MempoolLoadRollup}. */
  load(): MempoolLoadRollup {
    const totals = {
      upload: { pending: 0, mined: 0, pilingUp: 0 },
      observation: { pending: 0, mined: 0, pilingUp: 0 },
    };
    const byTarget = new Map<string, MempoolTargetLoad>();
    for (const v of this.cache.values()) {
      const bucket = v.pool === "upload" ? totals.upload : v.pool === "observation" ? totals.observation : undefined;
      if (bucket) {
        if (v.status === "mined") bucket.mined += 1;
        else if (v.status === "piling-up") bucket.pilingUp += 1;
        else bucket.pending += 1;
      }
      let row = byTarget.get(v.targetId);
      if (!row) {
        row = { unmined: 0, pilingUp: 0 };
        byTarget.set(v.targetId, row);
      }
      if (v.status === "mined") continue;
      row.unmined += 1;
      if (v.status === "piling-up") row.pilingUp += 1;
    }
    return { totals, byTarget };
  }

  /** The current cached view (never triggers a network call). */
  snapshot(): MempoolSnapshot {
    const totals = {
      upload: { pending: 0, mined: 0, pilingUp: 0 },
      observation: { pending: 0, mined: 0, pilingUp: 0 },
    };
    const keys: MempoolKeyView[] = [];
    for (const [requestKey, v] of this.cache) {
      keys.push({
        requestKey,
        status: v.status,
        targetId: v.targetId,
        url: v.url,
        pool: v.pool,
        placedAt: v.placedAt,
        blockHeight: v.blockHeight,
      });
      const bucket = v.pool === "upload" ? totals.upload : v.pool === "observation" ? totals.observation : undefined;
      if (bucket) {
        if (v.status === "mined") bucket.mined += 1;
        else if (v.status === "piling-up") bucket.pilingUp += 1;
        else bucket.pending += 1;
      }
    }
    return { keys, totals };
  }

  /** Start the periodic resolution loop. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      // See `BatchFiller.start()` for the full reasoning: a bare `void
      // this.tick()` lets any throw inside a tick become an unhandled
      // rejection, which under Node's default settings kills the process on a
      // timer. A failed tick keeps the last good snapshot and retries next tick.
      void this.tick().catch(() => {
        /* keep the previous snapshot; the next tick refreshes it */
      });
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
