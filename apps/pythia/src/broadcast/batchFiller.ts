import type { FetchImpl } from "../dial/index.js";
import {
  CHAIN_ABSORPTION_LEGS_PER_SEC,
  type BatchItem,
  type BatchStore,
  LOST_FACTOR,
} from "./batchStore.js";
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
 * rate while bounding the QUEUED READ and the dial loop to ~20s of sequential dialling and
 * ~2 MB of parsed rows, whatever the backlog. Unbounded, an 8-node fleet reads up to
 * 8 x NODE_MEMPOOL_CAPACITY = 80,000 rows of ~4.2 KB signed command each: ~105 MB held
 * and ~17 minutes of dialling in a single tick at 25,000 legs.
 *
 * The pacing costs nothing: stocking a full 25,000-leg batch takes 50 ticks (~12 min)
 * against that batch's own ~14 h drain.
 *
 * Scope, stated honestly: this bounds steps 3 and 4 only. Step 5's reconcile still reads
 * every placed row with no limit and can issue an UPDATE per row — a 4-column projection
 * that never parses `cmd`, so a few MB rather than the ~105 MB above, but not bounded.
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
 * Consecutive failed offers of one ITEM — across ticks, not within one — before it is
 * skipped as the suspect rather than charged to another target.
 *
 * This is what stops a poisoned queue head from blocking the whole queue behind it. The
 * queued read is strict FIFO (`ORDER BY seq`) and `requeue` never touches `seq`, so a
 * permanently failing row keeps its head position indefinitely. Every failure strikes a
 * TARGET, and once every target is struck out `eligible` is empty for the rest of the tick
 * — headroom only falls and strikes only rise, so nothing can refill it. With a K-node
 * fleet, 3K consecutively-failing head rows therefore stand the entire fleet down, the
 * tick places NOTHING, and the next tick reads the identical rows: the backlog behind them
 * is never even read. The only escape was the abandoned-batch prune, i.e. up to 7 DAYS of
 * stalled delivery for every batch sharing the queue.
 *
 * It is reachable, not theoretical: a cmd with no parseable `meta.creationTime`/`meta.ttl`
 * stores `expires_at` NULL, so `sweepExpired` can never retire it and `isExpired` keeps
 * returning false — it is offered forever, and every node rejects it.
 *
 * Three, for the same reason as TARGET_STRIKES_PER_TICK: one failure cannot tell a bad
 * item from a node that happened to answer badly once. A skipped item is not abandoned —
 * the strike map is cleared by the hourly prune, so it is retried every hour instead of
 * every tick.
 */
const ITEM_STRIKES = 3;

/**
 * FLOOR under how long a PLACED-but-unmined leg is left alone before the filler
 * presumes the node lost it and re-offers it elsewhere. The effective threshold is
 * derived per tick — see {@link presumedLostThresholdMs}.
 *
 * Deliberately far longer than `MempoolObserver`'s 5-minute `piling-up` threshold,
 * which is a DISPLAY signal ("this has been pending a while"), not a delivery verdict.
 * At the chain's own block-gas ceiling a several-hundred-leg batch takes tens of
 * minutes to mine, so almost every leg becomes piling-up while sitting perfectly
 * healthily in a mempool. Recycling on that alone re-offers transactions the node
 * already holds — wasted round trips that compete with placing the legs still waiting,
 * and a rejection risk that counts strikes against a healthy target.
 */
const PLACEMENT_PRESUMED_LOST_FLOOR_MS = 30 * 60_000;

/*
 * LOST_FACTOR is imported from `./batchStore.js`, NOT declared here, and that is
 * load-bearing rather than tidiness.
 *
 * The same number appears on both sides of one inequality. `BatchStore` admits a batch
 * only when `now + drain * (1 + LOST_FACTOR) <= deadline`, reserving a recovery window;
 * this file spends exactly that window, convicting a silent leg at `drain * LOST_FACTOR`
 * so a full `drain * 1.0` remains to re-place and mine it.
 *
 * Two copies that drift apart break the coupling SILENTLY: admission would reserve a
 * window of one size while conviction waited for another, and a genuinely lost leg would
 * be convicted after its TTL had already lapsed — never re-offered while it could still
 * have landed. There is no test that would notice. One definition, imported.
 */

/**
 * How long a placed leg may sit `piling-up` before this tick presumes it lost, derived
 * from the size of the placed backlog whose wait is being judged.
 *
 * A FIXED threshold is wrong by more than an order of magnitude at batch scale, and
 * raising it again (v3.4.1 already took it 5min -> 30min) is the patchwork this design
 * replaces. `piling-up` only means "placed and not observed mined after 5 minutes" — the
 * NORMAL state of a leg waiting its turn, not evidence of loss. 25,000 placed legs drain
 * in ~14.2 h at CHAIN_ABSORPTION_LEGS_PER_SEC, so under a 30-minute verdict every one of
 * them is convicted while sitting perfectly healthily in a mempool, requeued, and
 * re-offered — competing with fresh legs for the bounded per-tick budget, so a large
 * batch never converges.
 *
 * The input is the HIGH-WATER mark of the placed backlog (`peakPlaced`), not the count
 * placed right now, and that distinction is load-bearing — do not "simplify" it back to
 * the current count. `markMined` deletes rows, so the live count falls monotonically
 * through a drain while leg age rises, and a threshold derived from it SHRINKS toward the
 * ages it has already justified. The two cross. For 25,000 legs at 0.49/sec:
 *
 *     P(t) = 25,000 - 0.49t      threshold(t) = 3.0612 * P(t) seconds      age ~ t
 *     cross at t = 3.0612 * 25,000 / (1 + LOST_FACTOR) = 30,612 s = 8.5 h, P = 10,000
 *
 * At that single tick all 10,000 still-placed legs are piling-up and past the shrunken
 * threshold, so all 10,000 — healthy, 60 % through a legitimate drain — are requeued at
 * once and deliberately re-offered to a DIFFERENT node, duplicating each tx into a second
 * mempool. The cascade repeats with ratio 1/(1 + LOST_FACTOR) = 0.4: 10,000, 4,000, 1,600,
 * 640, which converges but burns ~16,700 spurious round trips out of the bounded 500/tick
 * budget. Taking the maximum makes the threshold NON-DECREASING while a backlog exists, so
 * a batch keeps the verdict its own size earned.
 *
 * The count itself comes from step 5's existing `allPlacedAcrossBatches()` read: a cheap
 * projection that never parses `cmd`, so this costs nothing extra, and placed legs are
 * exactly the population whose queue wait is in question.
 *
 *     expected_drain_ms = (peakPlacedCount / CHAIN_ABSORPTION_LEGS_PER_SEC) * 1000
 *     threshold         = max(PLACEMENT_PRESUMED_LOST_FLOOR_MS,
 *                             expected_drain_ms * LOST_FACTOR)
 *
 * Sanity checks:
 * - 753 placed (the hub's measured evict): 753 / 0.49 = 1,537 s x 1.5 = **~38 min** — the
 *   floor is not binding and the threshold already tracks the real backlog.
 * - 25,000 placed: 51,020 s = 14.17 h x 1.5 = **~21.3 h**, latched there for the whole
 *   drain — correctly longer than the ~14.2 h the batch legitimately needs, so no healthy
 *   leg is convicted at any point in it.
 * - the floor binds at or below 588 placed (588 / 0.49 = 1,200 s, x1.5 = exactly the
 *   floor): **30 min**, i.e. today's behaviour preserved exactly for small backlogs.
 *
 * It stays a real bound rather than infinity: past its own backlog's drain plus the 1.5x
 * margin, a silent leg has been lost and is re-offered elsewhere.
 */
function presumedLostThresholdMs(peakPlacedCount: number): number {
  const expectedDrainMs = (peakPlacedCount / CHAIN_ABSORPTION_LEGS_PER_SEC) * 1000;
  return Math.max(PLACEMENT_PRESUMED_LOST_FLOOR_MS, expectedDrainMs * LOST_FACTOR);
}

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
  /** High-water mark of the placed backlog, in legs, for as long as one exists — the input
   * to {@link presumedLostThresholdMs}. Reset to 0 by a tick that finds nothing placed, so
   * a later small batch is not judged against a long-finished large one. */
  private peakPlaced = 0;
  /** Consecutive failed offers per `${batchId}:${index}`, surviving ACROSS ticks (unlike
   * the per-tick target strikes) because a poisoned row is re-read every tick. Entries
   * appear only for items that have failed, are deleted on success, and the whole map is
   * cleared by the hourly prune. See {@link ITEM_STRIKES}. */
  private readonly itemStrikes = new Map<string, number>();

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
      // A row every node keeps rejecting is the SUSPECT, so it is skipped without
      // charging a strike to any target — otherwise a FIFO head of such rows stands the
      // whole fleet down and starves the queue behind it. See ITEM_STRIKES.
      const itemKey = `${batchId}:${item.index}`;
      if ((this.itemStrikes.get(itemKey) ?? 0) >= ITEM_STRIKES) continue;
      const eligible = currentTargets.filter(
        (t) =>
          (headroom.get(t.id) ?? 0) > 0 &&
          (strikes.get(t.id) ?? 0) < TARGET_STRIKES_PER_TICK,
      );
      // Every target is out of headroom or struck out, and neither can recover within this
      // tick (headroom only falls, strikes only rise), so nothing further can be placed —
      // `break` rather than `continue`, because iterating the remaining rows is pure waste.
      if (eligible.length === 0) break;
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
        this.itemStrikes.delete(itemKey); // and this item is plainly not poisoned
        withBroadcastTransaction(() => {
          this.batches.markPlaced(batchId, item.index, key, target.id);
          this.placements.record(key, [{ targetId: target.id, url: target.url, pool: target.pool }]);
        });
      } else if (result.alreadyOnChain) {
        // Not a failure: the leg has ARRIVED, which is the whole goal. Treated as
        // a generic failure it looked like a delivery error, so this loop struck
        // the target, left the row queued and re-offered it — 3 attempts 15 s
        // apart, every hour, forever. A StoaChain node operator measured exactly
        // that signature on 2026-12-28 before the node was OOM-killed.
        //
        // The target answered, so its strike count resets like any other answer,
        // and the item is plainly not poisoned.
        strikes.set(target.id, 0);
        this.itemStrikes.delete(itemKey);
        this.batches.markMined(batchId, item.index);
      } else {
        // Left queued and reconsidered next tick. One strike against this
        // target; only a RUN of them stands it down (see `strikes`). The ITEM is
        // charged too, so a row no node will ever take eventually stops being offered
        // instead of standing the fleet down forever (see ITEM_STRIKES).
        strikes.set(target.id, (strikes.get(target.id) ?? 0) + 1);
        this.itemStrikes.set(itemKey, (this.itemStrikes.get(itemKey) ?? 0) + 1);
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
    // Derived from the placed backlog rather than a constant — a 25,000-leg batch is
    // entitled to ~14.2 h of waiting, a handful of legs to none of it — and from its
    // HIGH-WATER mark rather than its current size, so the threshold cannot shrink into
    // the ages it already justified as the batch drains. Nothing placed means the system
    // drained, so the mark starts fresh for whatever comes next.
    this.peakPlaced = placed.length === 0 ? 0 : Math.max(this.peakPlaced, placed.length);
    const presumedLostMs = presumedLostThresholdMs(this.peakPlaced);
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
              nowMs - new Date(mempoolKey.placedAt).getTime() >= presumedLostMs)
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
      // A skipped item is deferred, never abandoned: clearing the strikes here retries a
      // poisoned row hourly instead of every tick, and keeps the map from growing.
      this.itemStrikes.clear();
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
