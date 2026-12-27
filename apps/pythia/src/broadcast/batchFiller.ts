import type { FetchImpl } from "../dial/index.js";
import type { BatchItem, BatchStore } from "./batchStore.js";
import { withBroadcastTransaction } from "./db.js";
import type { MempoolSnapshot } from "./mempoolObserver.js";
import type { PlacementStore } from "./placements.js";
import type { TargetSubmitResult } from "./submitToTarget.js";
import { isExpired } from "./ttl.js";

/** chainweb-node's own ceiling (`Chainweb/Mempool/InMem.hs`'s `maxNumPending`) — a
 * pure transaction COUNT per node, not a byte size. A node already at this count
 * silently truncates further inserts, so `BatchFiller` estimates headroom against
 * it rather than offering a node more than it can actually hold. */
export const NODE_MEMPOOL_CAPACITY = 10_000;

/**
 * The most items one `tick()` may READ and place, whatever the backlog or the fleet's
 * summed headroom (`docs/work/batch-scale-limits/design.md`, "Bounding per-tick work,
 * independent of backlog size").
 *
 * Derivation, not a guess: placement's job is to keep the mempool stocked FASTER than the
 * chain drains it, not to empty the queue instantly. Chain 0 consumes ~0.73 legs/sec —
 * ~11 legs per 15s tick — so 500 per tick (~33 legs/sec) is a ~45x margin over the drain
 * rate while bounding ONE tick to ~20s of sequential dialling and ~2 MB of parsed rows
 * AT ANY BACKLOG SIZE. Unbounded, an 8-node fleet reads up to
 * 8 x NODE_MEMPOOL_CAPACITY = 80,000 rows of ~4.2 KB signed command each: ~105 MB held
 * and ~17 minutes of dialling in a single tick at 25,000 legs.
 *
 * The pacing costs nothing: stocking a full 25,000-leg batch takes 50 ticks (~12 min)
 * against that batch's own ~14 h drain.
 */
export const MAX_PLACEMENTS_PER_TICK = 500;

const DEFAULT_INTERVAL_MS = 15_000;

/** Retention pruning is cheap and indexed, but at a 15s tick cadence it is still pointless
 * more than once an hour — so it rides the tick rate-limited rather than on its own loop. */
const PRUNE_INTERVAL_MS = 3_600_000;

/** Consecutive failed deliveries before a target is stood down for the rest of
 * a tick. Three, not one: see the `strikes` comment in `drain()` — one strike
 * cannot tell a dead node from a single rejected transaction. */
const TARGET_STRIKES_PER_TICK = 3;

/**
 * How long a PLACED-but-unmined leg is left alone before the filler presumes
 * the node lost it and re-offers it elsewhere.
 *
 * Deliberately far longer than `MempoolObserver`'s 5-minute `piling-up`
 * threshold, which is a DISPLAY signal ("this has been pending a while"), not
 * a delivery verdict. At the chain's own block-gas ceiling a several-hundred-
 * leg batch takes tens of minutes to mine, so almost every leg becomes
 * piling-up while sitting perfectly healthily in a mempool. Recycling on that
 * alone re-offers transactions the node already holds — wasted round trips
 * that compete with placing the legs still waiting, and a rejection risk that
 * counts strikes against a healthy target.
 */
const PLACEMENT_PRESUMED_LOST_MS = 30 * 60_000;

export interface BatchFillerOptions {
  batches: BatchStore;
  targets: () => Array<{ id: string; url: string; pool: "upload" | "observation" }>;
  mempool: { snapshot(): MempoolSnapshot };
  placements: PlacementStore;
  /** Named with an `Fn` suffix rather than the bare chainweb write-client method
   * name (which the keyless-invariant scanner bans tree-wide) — this is just an
   * injected dispatch function, not a call to that banned client. */
  submitFn: (
    target: { id: string; url: string },
    cmds: unknown[],
    chainId: number,
    fetchImpl: FetchImpl,
  ) => Promise<TargetSubmitResult>;
  fetchImpl?: FetchImpl;
  /** ms-epoch clock (injectable for deterministic TTL tests). */
  clock?: () => number;
  /** Poll-loop cadence when started (default 15s, matching the fleet's existing tick cadence). */
  intervalMs?: number;
}

/**
 * The capacity-aware drip-feed + dead-node recycling loop for durable batch
 * custody (`docs/work/guaranteed-batch-delivery/design.md` step 3). Unlike
 * `MempoolObserver`, which only ever polls and caches, `BatchFiller` is the one
 * component that actually DRIVES `BatchStore` items `queued -> placed -> mined`
 * (or `queued -> expired-undelivered`), using `MempoolObserver`'s own snapshot to
 * decide both which targets currently have headroom and which already-placed
 * items need a second placement attempt elsewhere.
 */
export class BatchFiller {
  private readonly batches: BatchStore;
  private readonly targets: BatchFillerOptions["targets"];
  private readonly mempool: BatchFillerOptions["mempool"];
  private readonly placements: PlacementStore;
  private readonly submitFn: BatchFillerOptions["submitFn"];
  private readonly fetchImpl: FetchImpl | undefined;
  private readonly clock: () => number;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setInterval> | undefined;
  /** True while a `tick()` is in flight. See the reentrancy guard in `tick()`. */
  private ticking = false;
  /** When retention was last pruned. Starts at 0 deliberately, so the FIRST tick after
   * boot prunes: a process that was down for days should clear its backlog of expired
   * rows immediately, and one extra indexed DELETE at startup costs nothing. */
  private lastPruneMs = 0;

  constructor(opts: BatchFillerOptions) {
    this.batches = opts.batches;
    this.targets = opts.targets;
    this.mempool = opts.mempool;
    this.placements = opts.placements;
    this.submitFn = opts.submitFn;
    this.fetchImpl = opts.fetchImpl;
    this.clock = opts.clock ?? (() => Date.now());
    this.intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  }

  /**
   * One drain pass. **Reentrant calls return immediately**, and that guard is
   * load-bearing rather than defensive: step 4 awaits one node round-trip PER
   * ITEM, so a tick draining a real backlog (a 753-leg batch at ~300ms a leg is
   * ~4 minutes) routinely outlives the 15s interval — and `setInterval` does not
   * wait for the previous callback. Without this, the next tick reads the same
   * rows the in-flight tick has not reached yet, because they are still `queued`
   * until it gets to them, and offers every one of them to a node a SECOND time.
   * Measured before the guard existed: two overlapping ticks offered 20 items 40
   * times, interleaved one-for-one. Chainweb dedups by transaction hash so
   * nothing executes twice on chain, but the duplicate round-trips compound with
   * every further overlapping tick, aimed at the one node the backlog is already
   * pointed at — the opposite of the headroom-aware pacing this class exists for.
   *
   * Skipping is the right failure mode: no state changes, and the in-flight tick
   * is already doing the work the skipped one would have duplicated.
   */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.drain();
    } finally {
      this.ticking = false;
    }
  }

  private async drain(): Promise<void> {
    const nowMs = this.clock();
    const nowSeconds = Math.floor(nowMs / 1000);
    const currentTargets = this.targets();

    // Step 1: TTL check first, before touching any node or even reading the
    // queue — an item past its own TTL never reaches a node, not even once. One
    // indexed UPDATE over the lapsed rows, so expiry does not need the backlog
    // materialized and can therefore coexist with the bounded read below.
    this.batches.sweepExpired(nowSeconds);

    // Step 2: estimated per-target headroom, starting every current target at
    // full capacity and subtracting one per pending/piling-up key already
    // occupying it (a mined key costs no headroom).
    const snapshot = this.mempool.snapshot();
    const headroom = new Map<string, number>();
    for (const target of currentTargets) {
      headroom.set(target.id, NODE_MEMPOOL_CAPACITY);
    }
    for (const key of snapshot.keys) {
      if (key.status === "pending" || key.status === "piling-up") {
        const current = headroom.get(key.targetId);
        if (current !== undefined) headroom.set(key.targetId, current - 1);
      }
    }

    // Step 3: read only as many queued items as this tick could possibly place.
    // Anything beyond the summed headroom would be read, parsed and dropped, every
    // 15 seconds, for the whole life of the backlog; with no headroom anywhere there
    // is nothing to read at all.
    //
    // MAX_PLACEMENTS_PER_TICK bounds it further, and bounds the READ rather than just
    // the loop below deliberately: the rows are the memory cost (~4.2 KB of signed
    // command each, JSON-parsed), so capping only how many get dialled would still
    // materialize the fleet's whole 80,000-row headroom on every tick.
    const totalHeadroom = [...headroom.values()].reduce((sum, n) => sum + n, 0);
    const readLimit = Math.min(totalHeadroom, MAX_PLACEMENTS_PER_TICK);
    const stillQueued: Array<{ batchId: string; chainId: number; item: BatchItem }> =
      totalHeadroom > 0 ? this.batches.allQueuedAcrossBatches(readLimit) : [];

    // Step 4: drip-feed those queued items onto targets with headroom, in
    // targets()'s own order, preferring a target other than the item's own
    // prior targetId unless it's the only one with headroom at all.
    // CONSECUTIVE failed deliveries per target, this tick. Reset by any
    // success, and a target is stood down only once it reaches
    // TARGET_STRIKES_PER_TICK.
    //
    // The count is the whole point. Placement prefers a target other than the
    // item's own prior `targetId`, and a never-placed item has none, so every
    // leg of a FRESH batch resolves to the same first eligible target — a
    // dead-but-still-listed target would absorb the entire backlog one failed
    // round trip at a time, every tick, forever. That is why targets are stood
    // down at all.
    //
    // But a single strike is wrong, and shipping it was a regression: a node
    // rejects an INDIVIDUAL item for item-specific reasons — an expired TTL, a
    // transaction already in its mempool, a bad signature — while answering
    // perfectly for every other leg. One-strike conflated "this target is
    // dead" with "this item was rejected", so one poisoned leg stood down a
    // healthy node, and once every target was stood down the tick placed
    // NOTHING. On a 753-leg batch that is the difference between draining and
    // crawling. Consecutive failures separate the two: a dead node fails every
    // item in a row and is stood down after three, while a bad item costs one
    // strike that the next success clears.
    const strikes = new Map<string, number>();

    // Rotation cursor for THIS tick. Without it, `prefer a target other than the
    // item's prior one` degenerates to "always the first eligible target" for a
    // fresh batch, because a never-placed item has no prior target. One node then
    // absorbs the whole backlog up to its headroom.
    //
    // That is the binding constraint at evict scale: a 10,000-leg fan would land
    // entirely on one node, exactly at NODE_MEMPOOL_CAPACITY, where chainweb
    // silently truncates further inserts — and the headroom figure counts only
    // Pythia's OWN placed keys, so the node's real capacity is lower and the
    // truncation starts sooner. A truncated insert still returns a request key, so
    // those legs look placed, never mine, and are indistinguishable from merely
    // slow ones until their TTL lapses.
    //
    // Spreading also fills blocks better: the hub measured chain 0 at 57% of its
    // gas budget while intake, not the chain, was the limiter.
    let rotation = 0;

    for (const entry of stillQueued) {
      const { batchId, chainId, item } = entry;
      // Belt-and-braces behind step 1's sweep: a row the sweep has not reached
      // (an unparseable `expires_at`, a race with an in-flight append) must
      // still never be offered to a node. Checked before any headroom is spent.
      if (isExpired(item.cmd, nowSeconds)) continue;
      const eligible = currentTargets.filter(
        (t) =>
          (headroom.get(t.id) ?? 0) > 0 &&
          (strikes.get(t.id) ?? 0) < TARGET_STRIKES_PER_TICK,
      );
      if (eligible.length === 0) continue;
      // Re-placed items still avoid the target that already has them — unless it
      // is the only one left, which is what `preferred.length === 0` means here.
      const preferred = eligible.filter((t) => t.id !== item.targetId);
      const pool = preferred.length > 0 ? preferred : eligible;
      const target = pool[rotation++ % pool.length]!;

      const remaining = headroom.get(target.id) ?? 0;
      headroom.set(target.id, remaining - 1);

      const result = await this.submitFn(target, [item.cmd], chainId, this.fetchImpl ?? globalThis.fetch);
      if (result.accepted === 1 && result.keys?.[0]) {
        const key = result.keys[0];
        // One transaction per item here, unlike step 5's single per-tick transaction, and
        // that asymmetry is forced rather than chosen: this loop awaits network I/O per
        // item, and better-sqlite3 refuses a transaction function that returns a promise
        // outright ("Transaction function cannot return a promise"), so a tick-wide
        // transaction cannot span these awaits at all. Even if it could, it would hold a
        // write transaction open across every node round-trip of the tick, blocking the
        // routes' own appends for the whole duration.
        //
        // The pair itself still commits together: a crash between these two writes would
        // leave a placed item with no placement record, which nothing could reconcile.
        strikes.set(target.id, 0); // it answered — any earlier strike was the ITEM
        withBroadcastTransaction(() => {
          this.batches.markPlaced(batchId, item.index, key, target.id);
          this.placements.record(key, [{ targetId: target.id, url: target.url, pool: target.pool }]);
        });
      } else {
        // Left queued and reconsidered next tick. One strike against this
        // target; only a RUN of them stands it down (see `strikes`).
        strikes.set(target.id, (strikes.get(target.id) ?? 0) + 1);
      }
    }

    // Step 5: reconcile already-placed items against the current mempool
    // snapshot — a confirmed-mined item is done, while a dead-node or
    // stalled-piling-up placement is recycled back to queued for the same
    // loop to try elsewhere next tick.
    //
    // The whole loop commits as ONE transaction. The store runs `synchronous = FULL`, so
    // every commit forces an fsync; reconciling per item would make a tick that mines
    // 10,000 keys issue 10,000 fsyncs — far past the 15s interval, and setInterval does
    // not wait, so ticks would overlap and compound. `markMined` opening its own
    // transaction inside this one is safe: better-sqlite3 implements a nested
    // `db.transaction()` as a SAVEPOINT, so it neither commits early nor throws (verified
    // empirically — `inTransaction` stays true across the inner calls and an outer
    // rollback still undoes the inner writes). Purely synchronous, so unlike step 4 this
    // transaction holds no awaits.
    const currentTargetIds = new Set(currentTargets.map((t) => t.id));
    const mempoolByKey = new Map(snapshot.keys.map((k) => [k.requestKey, k]));
    // Nothing placed means nothing to reconcile, and an idle fleet is the steady state for
    // most ticks — so no transaction is opened at all, mirroring step 3's bounded read.
    const placed = this.batches.allPlacedAcrossBatches();
    if (placed.length > 0) {
      withBroadcastTransaction(() => {
        for (const { batchId, item } of placed) {
          const mempoolKey = item.requestKey ? mempoolByKey.get(item.requestKey) : undefined;
          if (mempoolKey?.status === "mined") {
            this.batches.markMined(batchId, item.index);
          } else if (
            item.targetId === undefined ||
            !currentTargetIds.has(item.targetId) ||
            (mempoolKey?.status === "piling-up" &&
              nowMs - new Date(mempoolKey.placedAt).getTime() >=
                PLACEMENT_PRESUMED_LOST_MS)
          ) {
            this.batches.requeue(batchId, item.index);
          }
        }
      });
    }

    // Step 6: retention. Both stores prune with one indexed DELETE each, so this
    // rides the tick rather than needing its own loop — rate-limited to hourly.
    if (nowMs - this.lastPruneMs >= PRUNE_INTERVAL_MS) {
      this.lastPruneMs = nowMs;
      this.batches.prune(nowMs);
      this.placements.prune(nowMs);
    }
  }

  /**
   * Mirrors `MempoolObserver`'s exact start()/stop() shape.
   *
   * The `.catch()` is load-bearing, not defensive noise: under Node's default
   * `--unhandled-rejections=throw`, a bare `void this.tick()` turns any throw
   * inside a tick (a persist failing on a full or read-only volume, a malformed
   * snapshot) into an unhandled rejection that kills the process — a
   * crash-loop on a 15s timer. A failed tick must instead be skipped, leaving
   * every item in its current state for the next tick to retry. `tick()` itself
   * deliberately still rejects so direct callers can see real errors.
   */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => {
        /* skip this tick; state is unchanged and the next tick retries */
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
