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
    if (keys.length === 0) return;

    let outcomes = new Map<string, { final: boolean; blockHeight?: number }>();
    try {
      outcomes = await this.poll(keys);
    } catch {
      outcomes = new Map();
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
