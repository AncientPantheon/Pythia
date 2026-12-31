import { PollOutputsTooLargeError } from "../reads/poll.js";
import { PLACEMENT_RETENTION_MS } from "./db.js";
import type { PlacementStore } from "./placements.js";

/**
 * `"expired"` is a FOURTH value and a RESOLVED one (design D1): the node reported
 * chainweb's `TxExpired`, so the tx's TTL elapsed while it was in no block and it
 * can never be mined. It is terminal in the same way `"mined"` is — the tick stops
 * polling it — but it is NOT mined, so it is counted into no pool bucket and no
 * node's load. Treating it as `"pending"` is what re-polled dead keys every 15 s
 * for the five days of {@link PLACEMENT_RETENTION_MS}.
 */
export type MempoolStatus = "pending" | "mined" | "piling-up" | "expired";

/** Has the node given a TERMINAL answer for this key? Mined and expired both end
 * the conversation, and `tick()` excludes both from the next poll; everything else
 * is still worth asking about. One predicate so the key list and the rollups can
 * never disagree about what "done" means. */
function isResolved(status: MempoolStatus | undefined): boolean {
  return status === "mined" || status === "expired";
}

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

/**
 * Add ONE cached key to the pool totals {@link MempoolObserver.load} and
 * {@link MempoolObserver.snapshot} both publish. Shared by the two because a
 * regression test exists purely to prove they agree: two copies of this
 * three-way count drifted apart the moment a fourth status arrived.
 *
 * `"expired"` lands in NO bucket. It is not pending (nothing is waiting for it),
 * not mined (it never made a block), and not piling up (it occupies nothing), so
 * the three published counts no longer sum to the key count — deliberately. The
 * public `/api/mempool` divides `pending + pilingUp` by fleet capacity to publish
 * utilisation; folding dead keys into either term would report a node as loaded
 * with transactions that no longer exist, for the five days they stay cached.
 * `snapshot().keys` and `lookup()` still carry the status itself, which is where
 * a caller is meant to learn that its tx died.
 */
function countInto(
  totals: { upload: MempoolPoolTotals; observation: MempoolPoolTotals },
  pool: string,
  status: MempoolStatus,
): void {
  const bucket = pool === "upload" ? totals.upload : pool === "observation" ? totals.observation : undefined;
  if (!bucket) return;
  if (status === "mined") bucket.mined += 1;
  else if (status === "piling-up") bucket.pilingUp += 1;
  else if (status === "pending") bucket.pending += 1;
}

/** Resolve a batch of request keys to their CONFIRMATION outcome (the same
 * primitive `POST /stoachain/poll` already uses). A key still pending is
 * simply ABSENT from the returned map — an EXPIRED one is present and flagged,
 * because "the node has answered, and the answer is never" is information the
 * absence of a key cannot carry. */
export interface PollOutcome {
  final: boolean;
  /** The node answered `TxExpired`: TTL elapsed, in no block, unmineable forever.
   * Optional so a poll implementation that cannot distinguish it (or a node that
   * never reports it) keeps today's pending/final behaviour unchanged. */
  expired?: boolean;
  blockHeight?: number;
}

export type PollConfirmationFn = (requestKeys: string[]) => Promise<Map<string, PollOutcome>>;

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
 *
 * 100 keys is still not a guarantee of an ACCEPTABLE RESPONSE. Chainweb
 * v3.3.0-stoa1 caps the stored outputs one `/poll` may return (16 MiB by default)
 * and answers HTTP 413 past it, so 100 fat keys can exceed a limit that 100 thin
 * ones do not. That refusal is where {@link MempoolObserver.pollChunk}'s halving
 * takes over (design R2): the ceiling the operator asked for is the STARTING size,
 * and the node's own cap decides how much smaller this particular 100 has to get.
 */
export const MAX_KEYS_PER_POLL = 100;

/**
 * Smallest per-tick budget of extra (split) requests, used when the tick has too
 * few chunks for {@link MempoolObserver.tick}'s `ceil(K/100)` budget to pay for a
 * halving at all.
 *
 * 2 is the floor because a single refused chunk splits into exactly TWO halves:
 * a budget of 1 would re-ask the first half and silently abandon the second for
 * the whole tick, so the smallest possible tick could never demonstrate the fix
 * it exists for. The cost is one request above the doubled bound in a tick that
 * holds at most 100 keys — not the request shape the 2026-12-28 incident was
 * about, which was thousands of keys in one body.
 */
const MIN_SPLIT_REQUESTS_PER_TICK = 2;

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

  /** One resolution pass: poll every known key not already RESOLVED (mined or
   * expired — see {@link isResolved}), and update the cache from the result.
   * Best-effort — a transient poll error just retries next tick (the unresolved
   * keys stay as they were). */
  async tick(): Promise<void> {
    const entries = this.placements.all();
    const keys = Object.keys(entries).filter((rk) => !isResolved(this.cache.get(rk)?.status));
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
    //
    // The split budget is shared by the WHOLE tick, and is what keeps `pollChunk`'s
    // halving from curing a 413 loop by flooding the node instead: one extra
    // request per chunk, so a tick costs at most `2 × ceil(K/100)` requests (plus
    // the {@link MIN_SPLIT_REQUESTS_PER_TICK} floor) no matter how many chunks are
    // refused. Exhausting it leaves the remaining halves unresolved, which is
    // precisely today's outcome for a failed chunk.
    //
    // It is spent FIRST-COME, so one badly over-cap chunk can drill itself down to
    // single keys and leave the later chunks un-split for this tick. That is the
    // intended trade: outputs only exist for MINED txs, so a sub-chunk that comes
    // back under the cap resolves and leaves the key list for good — the backlog
    // shrinks from the front across ticks instead of every chunk inching down at
    // once, and the per-tick request ceiling holds either way.
    const outcomes = new Map<string, PollOutcome>();
    const splitBudget = {
      left: Math.max(MIN_SPLIT_REQUESTS_PER_TICK, Math.ceil(keys.length / MAX_KEYS_PER_POLL)),
    };
    for (let i = 0; i < keys.length; i += MAX_KEYS_PER_POLL) {
      await this.pollChunk(keys.slice(i, i + MAX_KEYS_PER_POLL), outcomes, splitBudget);
    }

    const now = this.clock();
    for (const rk of keys) {
      const entry = entries[rk];
      const placement = entry.placements[0];
      const outcome = outcomes.get(rk);
      // `final` is checked before `expired` on purpose: a key the node reports as
      // mined IS mined, whatever else came back with it, and the mined reading is
      // the one with a block height behind it.
      const status: MempoolStatus = outcome?.final
        ? "mined"
        : outcome?.expired
          ? "expired"
          : now - new Date(entry.placedAt).getTime() >= this.pilingUpAfterMs
            ? "piling-up"
            : "pending";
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
   * Poll ONE chunk, halving it if the node refused it for SIZE (design R2).
   *
   * HTTP 413 `poll outputs too large` is a DETERMINISTIC refusal: the identical
   * keys at the identical size will be refused forever. Leaving such a chunk to
   * the next tick — what the blanket `catch` below still does for every other
   * error — therefore re-offers a request that cannot ever succeed, every 15 s,
   * for the five days a key is retained. That is the 2026-12-28 incident's bug
   * class wearing the node's new output cap as a hat, so this one error (and only
   * this one) is answered by shrinking the batch inside the SAME tick.
   *
   * Three things bound it, because "retry smaller" is itself a way to flood a node:
   * - a single key is never split further. It cannot be, and re-asking it would be
   *   the same-size retry with extra steps, so it is dropped for this tick and
   *   left unresolved — the next tick retries it exactly as any failed chunk.
   * - every retry spends from the tick-wide `budget`, so the worst case is linear
   *   in the backlog rather than the `2L-1` requests a full halving tree over L
   *   keys would cost (199 for one 100-key chunk).
   * - the halves are awaited one after the other. Firing them concurrently would
   *   hand the node the same total work in the same instant, which is the opposite
   *   of what shrinking the batch is for.
   *
   * Any other failure keeps today's behaviour byte for byte: the chunk is left
   * unresolved and the tick moves on. A transient 500 or a reset socket is not a
   * size problem, and halving it would only double what a struggling node receives.
   */
  private async pollChunk(
    chunk: string[],
    outcomes: Map<string, PollOutcome>,
    budget: { left: number },
  ): Promise<void> {
    try {
      for (const [k, v] of await this.poll(chunk)) outcomes.set(k, v);
    } catch (error) {
      if (!(error instanceof PollOutputsTooLargeError) || chunk.length <= 1) {
        // leave this chunk unresolved; the next tick retries it
        return;
      }
      const mid = Math.ceil(chunk.length / 2);
      for (const half of [chunk.slice(0, mid), chunk.slice(mid)]) {
        if (budget.left <= 0) return;
        budget.left -= 1;
        await this.pollChunk(half, outcomes, budget);
      }
    }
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
      countInto(totals, v.pool, v.status);
      let row = byTarget.get(v.targetId);
      if (!row) {
        row = { unmined: 0, pilingUp: 0 };
        byTarget.set(v.targetId, row);
      }
      // Expired joins mined in counting towards NO node's load: the tx is dead, it
      // holds no mempool slot, and it will never hold one again. Counting it as
      // unmined would publish a node as busy with keys that no longer exist, for
      // the whole retention window.
      if (isResolved(v.status)) continue;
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
      countInto(totals, v.pool, v.status);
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
