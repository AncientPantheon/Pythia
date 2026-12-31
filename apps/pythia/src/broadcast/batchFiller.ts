import type { MempoolMembership, MempoolStatusReading } from "../chainweb/mempool.js";
import type { FetchImpl } from "../dial/index.js";
import {
  CHAIN_ABSORPTION_LEGS_PER_SEC,
  type BatchItem,
  type BatchStore,
  LOST_FACTOR,
} from "./batchStore.js";
import { withBroadcastTransaction } from "./db.js";
import { MAX_KEYS_PER_POLL, type MempoolSnapshot } from "./mempoolObserver.js";
import { MAX_PLACEMENTS_PER_TICK } from "./batchStore.js";
// Re-exported from its new home so this module stays the name every caller already
// knows. It LIVES in batchStore.ts because `mempoolObserver.ts` derives its own
// per-tick cap from it, and this file already imports the observer and dereferences
// it at MODULE SCOPE (see MAX_KEYS_PER_MEMBER_QUERY) -- so importing it back from
// there is an ESM cycle that TDZ-throws at boot under native ESM, while vitest's
// lazy-getter transform hides it. Green tests, dead container. Keep it in a leaf.
export { MAX_PLACEMENTS_PER_TICK };
import type { PlacementStore } from "./placements.js";
import type { TargetSubmitResult } from "./submitToTarget.js";
import { isExpired } from "./ttl.js";

/** chainweb-node's own ceiling (`Chainweb/Mempool/InMem.hs`'s `maxNumPending`) — a
 * pure transaction COUNT per node, not a byte size. A node already at this count
 * silently truncates further inserts, so `BatchFiller` estimates headroom against
 * it rather than offering a node more than it can actually hold. */
export const NODE_MEMPOOL_CAPACITY = 10_000;

/**
 * Request keys per `mempool/member` query — the SAME 100 the poll uses, imported
 * rather than re-declared so the two can never drift. It is the figure the node
 * operator asked for after a 117 KB poll body contributed to OOM-killing his node
 * (see {@link MAX_KEYS_PER_POLL}); nothing about asking a different endpoint makes
 * a bigger body kinder.
 */
const MAX_KEYS_PER_MEMBER_QUERY = MAX_KEYS_PER_POLL;

/**
 * The most `mempool/member` requests ONE tick may issue, whatever the backlog.
 *
 * Derived, not chosen: a tick can re-place at most {@link MAX_PLACEMENTS_PER_TICK}
 * legs, so confirming more than 500 convictions buys nothing this tick could act
 * on, and at {@link MAX_KEYS_PER_MEMBER_QUERY} keys a request that is 500/100 = 5.
 *
 * FLOORED, and that is not cosmetic. Both inputs are figures their own docblocks
 * invite re-deriving — the per-tick bound from the chain's drain rate, the chunk
 * size from whatever the node operator next asks for — and the moment they stop
 * dividing exactly this becomes a FRACTION. A fractional budget spent one request
 * at a time never lands on any particular value, so a guard that watched for one
 * (`=== 0`) never fired at all and the cap silently became `ceil(C/100)`: 250
 * POSTs a tick for a 25,000-leg conviction cohort, aimed at ONE node. The guard in
 * `sparedByNode` is `<= 0` for the same reason, as the second layer: a whole
 * number here, and an exhaustion test that cannot be stepped over there.
 *
 * The cap matters because convictions are not bounded by anything else: a cohort
 * crossing the threshold together can be thousands of legs, and `ceil(C/100)` would
 * put 20 extra POSTs on a node for a 2,000-leg cohort and 250 for the full 25,000
 * backlog — the request growth this whole adoption promised not to add (design R3).
 * Convictions past the cap simply keep today's threshold-only verdict, which is the
 * behaviour the endpoint is REPLACING, so degradation is never worse than today.
 */
export const MAX_MEMBER_QUERIES_PER_TICK = Math.floor(
  MAX_PLACEMENTS_PER_TICK / MAX_KEYS_PER_MEMBER_QUERY,
);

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
 * Consecutive TICKS in which no membership answer names a given LEG before the threshold's
 * verdict stands for it anyway.
 *
 * Counted PER LEG, on the request key, not per target — see `memberQuerySilentTicks`. A
 * requeue happens to a leg, so the run that authorises sparing one is the run of silences
 * about that leg: a node silent about a different chunk each tick has answered about every
 * leg it was asked about in between, and banking those unrelated silences into one shared
 * run requeued legs the node had just reported `pending`. It also makes the bound LOCAL —
 * `sparedByNode`'s `catch` consults and charges the same counter in the same two lines
 * that decide the spare — where the per-target count left it emergent from two counters,
 * two reconciliation passes and a budget guard, through which three separate review rounds
 * each found a different route back to permanent amnesty.
 *
 * A failed query is a silence, not an answer, so the chunk is spared — see
 * `sparedByNode`. The question is how long that amnesty may last, and the answer cannot
 * be "forever": the only host that can answer "are you holding this key" is the SUSPECT
 * NODE ITSELF (`index.ts` wires the lane per-target, because no other node could answer
 * it). A target that is `enabled` but unreachable stays in `targets()` indefinitely —
 * `resolveBroadcastTargets` filters on `enabled`, never on reachability — so the STRANDED
 * branch never fires for it either. Permanent amnesty therefore means the leg is convicted
 * every tick, spared every tick, and never requeued: it stays `placed`, where `sweepExpired`
 * does not look, until the 7-day abandoned prune DELETES the batch, while the caller polling
 * its status is told `placed` throughout. The transaction is lost, silently, and that is
 * strictly worse than before this endpoint existed — the threshold alone would have
 * re-offered it to a live node. It breaks the governing rule in writing: an endpoint that
 * errors must fall back to TODAY's behaviour, and permanent amnesty is not today's behaviour.
 *
 * Three, the same figure and the same reasoning as {@link TARGET_STRIKES_PER_TICK} and
 * {@link ITEM_STRIKES}: one failure cannot tell a blip — a restart, a GC pause, a deploy,
 * one dial timeout — from an endpoint that is never going to answer (a pre-3.3.0 node 404s
 * on this path deterministically). A RUN of them can. At the 15s cadence that is ~30s of
 * continuous silence from a node already given a 10s dial attempt per tick, against a leg
 * that has by then waited out the whole presumed-lost threshold (>= 30 min), so the grace
 * costs under 0.2% of the wait it is added to and the verdict is reached in well under a
 * minute. Consecutive, not cumulative: an answer NAMING THAT LEG clears its run, because a
 * node that answers about a leg has proved it answers about that leg.
 *
 * Applies to SILENCE only. A `pending` answer spares its leg every tick, indefinitely, and
 * must: the node is saying it holds the transaction, so requeueing it duplicates a healthy
 * leg into a second mempool — the re-offering signature that OOM-killed a partner's node,
 * and the exact outcome this endpoint exists to prevent. Capping a `pending` spare would
 * not bound a loss, it would manufacture one.
 */
const MEMBER_QUERY_SILENT_TICKS = 3;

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

/** One placed row's identity — all step 5's writes need. */
interface PlacedRef {
  batchId: string;
  index: number;
}

/** A placed leg the derived threshold has convicted, carrying what it takes to ask the
 * node that holds it whether the conviction is sound. */
interface Conviction extends PlacedRef {
  requestKey: string;
  targetId: string;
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
  /**
   * Ask ONE target's node what its own mempool occupancy is, for one chain
   * (`GET mempool/status`, design D5 / announcement item 2) — the real headroom
   * that replaces {@link NODE_MEMPOOL_CAPACITY} minus our own placed keys.
   *
   * Injected with an `Fn` suffix for the same reasons as `submitFn`: the keyless
   * scanner bans the bare client method names tree-wide, and a seam here is what
   * lets these tests assert the per-tick REQUEST COUNT, which is the binding
   * constraint on this whole adoption (design R3).
   *
   * OPTIONAL, and absent it the filler behaves exactly as it did before: every
   * target starts at the constant. That is the same fail-safe D5 demands of a
   * null reading, so an unwired deployment is a safe deployment rather than a
   * broken one. `apps/pythia/src/index.ts` is what wires the real client.
   */
  mempoolStatusFn?: (
    target: { id: string; url: string },
    chainId: number,
    fetchImpl: FetchImpl,
  ) => Promise<MempoolStatusReading | null>;
  /**
   * Ask ONE target's node which of `requestKeys` it is still holding for one chain
   * (`POST mempool/member`, design D4 / announcement item 1).
   *
   * Injected on the same `Fn`-suffixed seam as `submitFn` and `mempoolStatusFn`,
   * and for the same reason: the per-tick REQUEST COUNT is the constraint this
   * feature lives or dies by, and a seam is what lets a test assert it.
   *
   * It THROWS (never an empty map) when the whole request fails — see
   * `mempoolMember`. OPTIONAL: absent, every conviction keeps the derived
   * threshold's verdict, i.e. exactly today's behaviour.
   */
  mempoolMemberFn?: (
    requestKeys: string[],
    target: { id: string; url: string },
    chainId: number,
    fetchImpl: FetchImpl,
  ) => Promise<Map<string, MempoolMembership>>;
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
  private readonly mempoolStatusFn: BatchFillerOptions["mempoolStatusFn"];
  private readonly mempoolMemberFn: BatchFillerOptions["mempoolMemberFn"];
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
  /** Consecutive TICKS in which no membership answer named this LEG, by REQUEST KEY —
   * the bound on the amnesty a silence buys (see {@link MEMBER_QUERY_SILENT_TICKS}).
   *
   * Keyed on the leg, NOT on the target, and that is the whole mechanism rather than a
   * detail of it. A requeue happens to a leg, so the run that authorises sparing one must
   * be the run of silences about THAT leg: `sparedByNode`'s `catch` reads and writes this
   * entry in the same two lines that decide the spare, so no budget guard, early return,
   * loop restructure or set-membership subtlety can separate the spare from its charge.
   * The per-target count it replaces made the bound EMERGENT from two counters, two
   * reconciliation loops and a budget guard, and three separate review passes each found
   * the same permanent amnesty by a different route through them.
   *
   * BOUNDED by {@link sparedByNode}'s opening pass, which drops every key that is not
   * convicted in the tick it is running: a leg that has been mined, requeued or swept can
   * never be convicted under that key again, so its run leaves with it. Without that the
   * map would be keyed by something unbounded — every leg the fleet has ever held — where
   * the per-target map was bounded by the fleet size.
   *
   * Deliberately NOT cleared by the hourly prune, unlike {@link itemStrikes} right above:
   * that map is cleared to RETRY a deferred row hourly, whereas clearing this one would
   * hand a leg nobody can answer for a fresh amnesty every hour — re-opening, once an
   * hour forever, exactly the silent loss the bound exists to close. */
  private readonly memberQuerySilentTicks = new Map<string, number>();

  constructor(opts: BatchFillerOptions) {
    this.batches = opts.batches;
    this.targets = opts.targets;
    this.mempool = opts.mempool;
    this.placements = opts.placements;
    this.submitFn = opts.submitFn;
    this.mempoolStatusFn = opts.mempoolStatusFn;
    this.mempoolMemberFn = opts.mempoolMemberFn;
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

  /**
   * Which of the threshold's CONVICTIONS the node itself has overturned, by request
   * key (`POST mempool/member` — design D4, announcement item 1).
   *
   * The verdicts, and why each is what it is:
   * - `pending`   — the node IS holding it, so the threshold was wrong and the leg is
   *   healthy. SPARED. This is the entire value of the endpoint: requeueing a leg a
   *   node already holds duplicates it into a second mempool and spends round trips
   *   the genuinely undelivered legs need, which at cohort scale is the re-offering
   *   signature that OOM-killed a partner's node.
   * - `badlisted` — the node DROPPED it (it failed while that node built a block) and
   *   will refuse it for up to 2 days. Requeued, and the existing "prefer a target
   *   other than the item's own prior one" rule is what sends it elsewhere: `requeue`
   *   keeps `target_id` on the row precisely so that preference still has an input.
   * - `unknown`   — NOT evidence of loss: it explicitly includes "already in a block"
   *   and "no room". Falls back to the threshold verdict, i.e. today's behaviour.
   *
   * A THROW means the request failed as a whole (the client throws rather than
   * returning an empty map, because "the node did not answer" and "the node is not
   * holding these" demand opposite actions). Every key in that chunk is then SPARED:
   * no membership-based decision is made, and nothing is re-offered. That is the
   * cheaper error for a BLIP. A genuinely lost leg waits one more 15s tick and is
   * reconsidered then — conviction is sticky, because age only grows — whereas
   * re-offering on silence duplicates up to a whole cohort of healthy legs into
   * second mempools, which is the failure that has actually happened.
   *
   * A SILENCE amnesty is BOUNDED at {@link MEMBER_QUERY_SILENT_TICKS} consecutive ticks
   * PER LEG, and that bound is not a detail: the only host that can answer is the suspect
   * node itself, so a permanent amnesty is a permanently un-requeued leg on a node nobody
   * can reach, left `placed` where `sweepExpired` never looks until the 7-day prune
   * deletes it. Past the bound the threshold's own verdict stands, which is exactly
   * today's behaviour — the fail-safe the design demands of every endpoint here. The
   * STRANDED branch only covers the day an operator takes the node out of the fleet,
   * which may never come. A `pending` amnesty is NOT bounded and must not be: see
   * {@link MEMBER_QUERY_SILENT_TICKS}. The invariant the cap states, in one sentence, is
   * that no leg is spared for silence more than that many consecutive ticks — which is
   * why the counter lives on the leg, in the `catch`, beside the spare it authorises.
   *
   * Bounded by {@link MAX_MEMBER_QUERIES_PER_TICK}, chunked at
   * {@link MAX_KEYS_PER_MEMBER_QUERY}, and SEQUENTIAL like the poll's chunks — these
   * can be many bodies aimed at ONE node, which is exactly the shape that has to be
   * paced, unlike the one-per-node status reads.
   */
  private async sparedByNode(
    convicted: Conviction[],
    targets: Array<{ id: string; url: string }>,
  ): Promise<Set<string>> {
    const spared = new Set<string>();
    // THE BOUND on `memberQuerySilentTicks`, and it runs before every early return below
    // so no pass can skip it. A run is only ever consulted for a leg this pass is about to
    // ask about, so a key that is not convicted HERE is dead weight: the leg has been
    // mined, requeued or swept and can never be convicted under that key again. Dropping
    // it now also gives a leg that comes back later (requeued, re-placed, convicted again
    // on another node) the full fresh grace it is owed rather than a stale run.
    //
    // The residual: a tick with NOTHING placed at all does not reach this method (step 5
    // skips the whole block), so the map can hold the previous pass's keys until any
    // placed row exists again. That is a BOUND, not growth — its size can never exceed the
    // convictions of the most recent pass, itself bounded by the placed backlog.
    const convictedKeys = new Set(convicted.map((row) => row.requestKey));
    for (const requestKey of this.memberQuerySilentTicks.keys()) {
      if (!convictedKeys.has(requestKey)) this.memberQuerySilentTicks.delete(requestKey);
    }
    const memberFn = this.mempoolMemberFn;
    if (!memberFn || convicted.length === 0) return spared;
    const fetchImpl = this.fetchImpl ?? globalThis.fetch;

    // One query names one node AND one chain, so convictions group by both. The chain
    // comes from the leg's BATCH: `allPlacedAcrossBatches` is a deliberately narrow
    // projection that carries no `chain_id`, and widening it is another module's
    // business — so it is read here, once per convicted BATCH (not per leg, and only
    // when there are convictions at all), and memoized for the tick. Asking the wrong
    // chain would answer `unknown` for keys the node is actually holding, manufacturing
    // the one verdict we must never manufacture.
    const chainOfBatch = new Map<string, number | undefined>();
    const targetById = new Map(targets.map((target) => [target.id, target]));
    const groups = new Map<string, { target: { id: string; url: string }; chainId: number; rows: Conviction[] }>();
    for (const row of convicted) {
      if (!chainOfBatch.has(row.batchId)) {
        chainOfBatch.set(row.batchId, this.batches.status(row.batchId)?.chainId);
      }
      const chainId = chainOfBatch.get(row.batchId);
      const target = targetById.get(row.targetId);
      // No chain or no target means no question can be asked — and unlike a throw,
      // nothing was asked, so there is no silence to respect: today's threshold verdict
      // stands, which is the pre-existing behaviour for this leg.
      if (chainId === undefined || target === undefined) continue;
      const groupKey = `${target.id}\u0000${chainId}`;
      const group = groups.get(groupKey) ?? { target, chainId, rows: [] };
      group.rows.push(row);
      groups.set(groupKey, group);
    }

    let budget = MAX_MEMBER_QUERIES_PER_TICK;
    // Labelled rather than a bare `return spared`, which is what it used to be: that
    // return skipped the per-target bookkeeping that ran after this loop, so a silent
    // target holding more convictions than the budget can ask about never had its run
    // counter written, recomputed it as 0 + 1 = 1 every tick, and was spared FOREVER.
    // Nothing runs after the loop any more — the charge now happens in the `catch`, where
    // no exit can step over it — but the single exit point is kept so that a step added
    // after this loop cannot be skipped by the budget again, which is the mistake, not
    // the line it was made on.
    budgeted: for (const group of groups.values()) {
      for (let i = 0; i < group.rows.length; i += MAX_KEYS_PER_MEMBER_QUERY) {
        // Out of budget: every remaining conviction keeps the threshold's verdict, which
        // is the behaviour this endpoint replaces rather than a new failure mode.
        //
        // `<= 0`, never `=== 0`: see {@link MAX_MEMBER_QUERIES_PER_TICK}. An equality
        // test on a running total is only sound while that total is an integer, which is
        // a property of two constants rather than of this loop. The sibling guard in
        // `mempoolObserver`'s split budget is `<= 0` for the same reason.
        if (budget <= 0) break budgeted;
        budget -= 1;
        const chunk = group.rows.slice(i, i + MAX_KEYS_PER_MEMBER_QUERY);
        try {
          const memberships = await memberFn(
            chunk.map((row) => row.requestKey),
            group.target,
            group.chainId,
            fetchImpl,
          );
          for (const row of chunk) {
            // The node ANSWERED about this leg — either verdict, `pending` or not — so its
            // silence run is over, not paused: the run has to be CONSECUTIVE, because a
            // node that answers about a leg has proved it answers about that leg. Cleared
            // before the verdict is read, because an `unknown` answer is still an answer.
            this.memberQuerySilentTicks.delete(row.requestKey);
            // And a `pending` spare is NOT capped, at any tick count: the node says it is
            // holding the transaction, so requeueing it duplicates a healthy leg into a
            // second mempool. Only the `catch` below is bounded, because only silence is
            // the absence of an answer.
            if (memberships.get(row.requestKey) === "pending") spared.add(row.requestKey);
          }
        } catch {
          for (const row of chunk) {
            // Charged and consulted on THIS LEG, in these two lines. The counter that
            // bounds the spare and the spare itself cannot be separated by any control
            // flow, which is the point of counting here rather than per target: a leg is
            // spared for silence for at most MEMBER_QUERY_SILENT_TICKS consecutive ticks,
            // full stop, and the bound no longer has to EMERGE from reconciliation passes
            // that three review rounds each found a way around.
            const silentTicks = (this.memberQuerySilentTicks.get(row.requestKey) ?? 0) + 1;
            this.memberQuerySilentTicks.set(row.requestKey, silentTicks);
            if (silentTicks < MEMBER_QUERY_SILENT_TICKS) spared.add(row.requestKey);
          }
        }
      }
    }

    return spared;
  }

  /**
   * What each node says about ITS OWN occupancy on ONE chain (`GET mempool/status` —
   * design D5, announcement item 2), as free slots by target id. A target absent from
   * the returned map has no reading and keeps the estimate.
   *
   * ## The answer is about ONE CHAIN, and only that chain may use it
   *
   * The endpoint names a chain in its path, and chainweb keeps a SEPARATE mempool per
   * chain, each with its own `maxNumPending`. So this is a reading for `chainId` and
   * nothing else, which is why it is returned as a value keyed to that chain by the
   * caller rather than written over a per-target figure that gates every chain. It was
   * written over that figure once: with two live batches on different chains, a node
   * whose CHAIN 0 mempool was busy with other clients published 0 free slots, and the
   * tick then placed nothing for a chain-5 backlog — indefinitely, because the chain
   * being read is re-derived the same way every tick. A reading that does not apply is
   * a delivery stall, not caution.
   *
   * ## The budget is the point (design R3)
   *
   * At most ONE GET per target per tick: six for today's six slots, and the figure
   * does not move with the backlog, the number of batches, the number of keys, or the
   * number of CHAINS the queue spans. Asking per chain would be ten times the budget
   * and asking per placed key would be ceil(25,000/100) = 250 extra requests every 15
   * seconds — both worse than the blindness they would cure. Issued CONCURRENTLY,
   * unlike the observer's sequential poll chunks: that loop is sequential to stop one
   * node being handed many bodies at once, whereas these are one request each to
   * DIFFERENT nodes, so the only thing serializing them would buy is T dial timeouts in
   * a row on a dead fleet.
   *
   * ## Fail-safe, non-negotiable (D5)
   *
   * `null` — the client's documented answer to any failure or unexpected shape — and a
   * throw from a mis-wired injection BOTH leave that target out of the map, i.e.
   * exactly today's estimate for that target. A node that cannot answer must never
   * become a node we refuse to use.
   *
   * ## Do NOT subtract our own keys from a real reading
   *
   * Our placements are already inside the node's `pending` count — we are one of its
   * clients. Subtracting them again would charge every leg twice and silently halve
   * throughput, and nothing downstream would look wrong.
   */
  private async readNodeReportedHeadroom(
    targets: Array<{ id: string; url: string }>,
    chainId: number | undefined,
  ): Promise<Map<string, number>> {
    const reported = new Map<string, number>();
    const statusFn = this.mempoolStatusFn;
    // Nothing queued means no chain to ask about and nothing to place anyway, so the
    // tick spends NO request at all — an idle fleet is the steady state of most ticks.
    if (!statusFn || chainId === undefined) return reported;
    const fetchImpl = this.fetchImpl ?? globalThis.fetch;

    const readings = await Promise.all(
      targets.map(async (target) => {
        try {
          return [target.id, await statusFn(target, chainId, fetchImpl)] as const;
        } catch {
          return [target.id, null] as const;
        }
      }),
    );

    for (const [targetId, reading] of readings) {
      if (!reading) continue;
      // Floored at 0: a node past its own ceiling has no room, and a negative would
      // be arithmetic nobody downstream is expecting.
      reported.set(targetId, Math.max(0, reading.capacity - reading.pending));
    }
    return reported;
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

    // Step 2: ESTIMATED per-target headroom, starting every current target at
    // full capacity and subtracting one per pending/piling-up key already
    // occupying it. Only those two statuses are load: a `mined` key is resolved,
    // and an `expired` one was never in a block and is no longer held by anyone,
    // so neither costs headroom. The predicate is an explicit allow-list rather
    // than "anything that is not mined", which is why the observer's new
    // `expired` status needed no change here.
    //
    // It is an ESTIMATE because it subtracts only the keys WE placed: it is blind
    // to every other client on that node, so it is an upper bound that can be
    // arbitrarily wrong. Step 3b replaces it with the node's own figure wherever
    // the node will give one.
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

    // Step 3b: the node's OWN occupancy replaces the estimate, FOR ONE CHAIN, wherever it
    // can be had.
    //
    // After the read, not before, and that is a deliberate trade. The query names a
    // CHAIN, and the only thing that says which chains this tick could work is the queued
    // read itself; asking about all ten chains per target would multiply the GET budget
    // by ten, against a fleet whose request count we promised not to raise. So the READ
    // stays bounded by exactly today's figure (an upper bound, itself capped by
    // MAX_PLACEMENTS_PER_TICK), while PLACEMENT obeys the node. The cost is that a tick
    // can read rows it then declines to place — the same shape the per-tick bound already
    // has, and rows are cheap next to a silently truncated insert.
    //
    // WHICH chain, and the limits of the answer: the queued read is FIFO across all
    // batches (`ORDER BY seq`) and every row carries its own `chain_id`, so the head row's
    // chain is simply the oldest waiting leg's chain — not a statement about the tick. One
    // GET per target buys a reading for that one chain, and `readingChainId` is what keeps
    // it there: legs of any OTHER chain are placed on exactly today's constant-based
    // estimate. Applying the reading to all of them instead is a delivery stall (see
    // `readNodeReportedHeadroom`), and reading every chain is a budget breach.
    const readingChainId = stillQueued[0]?.chainId;
    const nodeReported = await this.readNodeReportedHeadroom(currentTargets, readingChainId);

    /**
     * How many more legs OF THIS CHAIN this target may be offered: the node's own figure
     * when it answered for this chain, otherwise today's estimate. Per (target, chain)
     * rather than per target, because that is the unit a mempool actually is.
     */
    const allowanceOf = (targetId: string, chainId: number): number =>
      chainId === readingChainId
        ? (nodeReported.get(targetId) ?? headroom.get(targetId) ?? 0)
        : (headroom.get(targetId) ?? 0);

    /** Charge one placed leg to whichever of the two figures authorised it. */
    const spendAllowance = (targetId: string, chainId: number): void => {
      if (chainId === readingChainId && nodeReported.has(targetId)) {
        nodeReported.set(targetId, (nodeReported.get(targetId) ?? 0) - 1);
      } else {
        headroom.set(targetId, (headroom.get(targetId) ?? 0) - 1);
      }
    };

    /** Whether this target could still take a leg of SOME chain — the estimate for the
     * chains it gave no reading for, the reading for the one it did. */
    const hasAnyAllowance = (targetId: string): boolean =>
      (headroom.get(targetId) ?? 0) > 0 || (nodeReported.get(targetId) ?? 0) > 0;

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
          allowanceOf(t.id, chainId) > 0 &&
          (strikes.get(t.id) ?? 0) < TARGET_STRIKES_PER_TICK,
      );
      if (eligible.length === 0) {
        // Nothing can take a leg of THIS chain. That no longer implies nothing can be
        // placed at all: the allowance that blocked it may be a reading for one chain,
        // while the rows behind this one are on chains still running on the estimate.
        // So `break` only once EVERY target is struck out or out of allowance on every
        // chain — neither of which can recover within this tick (allowances only fall,
        // strikes only rise) — and otherwise skip this row and keep going.
        if (currentTargets.every(
          (t) => (strikes.get(t.id) ?? 0) >= TARGET_STRIKES_PER_TICK || !hasAnyAllowance(t.id),
        )) {
          break;
        }
        continue;
      }
      // Re-placed items still avoid the target that already has them — unless it
      // is the only one left, which is what `preferred.length === 0` means here.
      const preferred = eligible.filter((t) => t.id !== item.targetId);
      const pool = preferred.length > 0 ? preferred : eligible;
      const target = pool[rotation++ % pool.length]!;

      spendAllowance(target.id, chainId);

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
        // ONLY the strong flag reaches this branch, and that asymmetry is the whole
        // point. `markMined` DELETEs the row and its signed command and increments
        // `mined_count`, so this branch is irreversible and tells the caller the leg
        // landed; `submitToTarget` therefore sets `alreadyOnChain` only for the one
        // wording a real node has actually been OBSERVED to use, and only on a 4xx.
        // Its guessed siblings arrive as `possiblyAlreadyOnChain` and are handled below
        // as what they provably are — a deterministic refusal — leaving the row queued
        // for `sweepExpired` to adjudicate honestly. A false "mined" is a silent,
        // unrecoverable loss of a transaction; a false "expired-undelivered" only makes
        // a caller re-sign work that had in fact landed. Wasteful beats silent.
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
        //
        // The TARGET strike is charged on this path exactly as before, including for a
        // deterministic refusal, and that is deliberate. Removing it would leave a
        // misconfigured node that answers 4xx to EVERYTHING — a gateway serving 403 or
        // 404 on /send — free to absorb one offer per queued row, every tick, which is
        // the dead-but-still-listed absorption the target strikes exist to stop. It is
        // safe to keep because a strike is CONSECUTIVE: the very next accepted leg
        // clears it, so one refused leg among healthy ones never stands a node down.
        strikes.set(target.id, (strikes.get(target.id) ?? 0) + 1);
        // An explicitly NON-RETRYABLE result exhausts the item's strikes in one go.
        // `retryable === false` is derived from the HTTP status (4xx), so the node
        // ADJUDICATED these exact bytes and refused them: the same bytes will be refused
        // again, and spending three offers an hour forever to re-learn that was costing
        // the fleet round trips that the legs still waiting needed. Not a new terminal
        // state and not a deleted row: the hourly prune clears this map, so the row is
        // retried every hour — which is what a deterministic rejection that stops being
        // deterministic (a node upgrade, a restored balance) needs.
        //
        // `undefined` is NOT this path. It means "not classified" (wave 1 left it so on
        // the unchanged malformed-2xx path), and absence must keep today's behaviour.
        //
        // `possiblyAlreadyOnChain` exhausts them too, and on its OWN rather than by
        // leaning on the `retryable: false` that today's 4xx-only derivation happens to
        // set alongside it. The flag means the node adjudicated THESE bytes with a
        // wording that might mean "already mined": that is never evidence enough to
        // delete the row (see the branch above), but it is always evidence enough to stop
        // spending the fleet's round trips re-offering it on a timer.
        this.itemStrikes.set(
          itemKey,
          result.retryable === false || result.possiblyAlreadyOnChain === true
            ? ITEM_STRIKES
            : (this.itemStrikes.get(itemKey) ?? 0) + 1,
        );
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
      // Classified FIRST, written LAST. The membership confirmation below is async, and
      // better-sqlite3 refuses a transaction function that returns a promise outright, so
      // the awaits cannot sit inside the commit — and holding a write transaction open
      // across node round-trips would block the routes' own appends for the whole tick
      // anyway. The classification pass is pure: it reads, decides, and writes nothing.
      const toMine: PlacedRef[] = [];
      const toRequeue: PlacedRef[] = [];
      /** Legs the THRESHOLD has convicted, which is all the node is ever asked about. */
      const convicted: Conviction[] = [];

      for (const { batchId, item } of placed) {
        const mempoolKey = item.requestKey ? mempoolByKey.get(item.requestKey) : undefined;
        if (mempoolKey?.status === "mined") {
          toMine.push({ batchId, index: item.index });
          continue;
        }
        // STRANDED: no target at all, or placed on a node that has left the fleet.
        // Requeued unasked — there is no node to ask, and no membership answer could
        // change the fact that nothing is holding it on our behalf.
        if (item.targetId === undefined || !currentTargetIds.has(item.targetId)) {
          toRequeue.push({ batchId, index: item.index });
          continue;
        }
        // EXPIRED: the node reported chainweb's `TxExpired` — the TTL elapsed while the
        // transaction was in NO block, so it can never be mined, by anyone, ever. Requeued
        // IMMEDIATELY rather than waiting out presumedLostMs for a piling-up reading that
        // will now never arrive: before the observer learned this status such a leg read as
        // piling-up and was eventually recycled, and without this clause it matches neither
        // the mined nor the piling-up branch and sits in `placed` until the 7-day abandoned
        // prune. Requeueing is also what brings the row back within reach of step 1's
        // `sweepExpired`, which only ever looks at `queued` (batchStore.ts:628) — so this is
        // what makes the caller waiting on that leg hear `expired-undelivered` at all.
        //
        // Checked BEFORE the conviction branch, and that ordering is load-bearing: an
        // expired leg is never offered to `mempoolMember`, so no membership verdict can
        // spare it. If a node did report `pending` for a key the chain says is expired, the
        // CHAIN WINS — membership describes what one node is holding this instant, while
        // expiry is a statement about what can ever be mined.
        if (mempoolKey?.status === "expired") {
          toRequeue.push({ batchId, index: item.index });
          continue;
        }
        // PRESUMED LOST: the derived threshold PROPOSES, and (design D4) the node
        // CONFIRMS. Only these legs are ever asked about, which is what bounds the extra
        // requests to the convictions rather than to the backlog.
        if (
          mempoolKey?.status === "piling-up" &&
          nowMs - new Date(mempoolKey.placedAt).getTime() >= presumedLostMs &&
          item.requestKey !== undefined
        ) {
          convicted.push({
            batchId,
            index: item.index,
            requestKey: item.requestKey,
            targetId: item.targetId,
          });
        }
      }

      const spared = await this.sparedByNode(convicted, currentTargets);

      withBroadcastTransaction(() => {
        for (const row of toMine) this.batches.markMined(row.batchId, row.index);
        for (const row of toRequeue) this.batches.requeue(row.batchId, row.index);
        for (const row of convicted) {
          if (!spared.has(row.requestKey)) this.batches.requeue(row.batchId, row.index);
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
