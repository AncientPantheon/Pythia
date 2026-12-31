import { describe, it, expect, vi } from "vitest";

// The filler commits its place-and-record pair through this seam; the real export is a
// passthrough when no database is open, so the default mock below behaves identically
// while letting one test observe what actually happened inside a single transaction.
vi.mock("./db.js", () => ({
  withBroadcastTransaction: vi.fn((fn: () => unknown) => fn()),
}));

import {
  BatchFiller,
  MAX_MEMBER_QUERIES_PER_TICK,
  MAX_PLACEMENTS_PER_TICK,
  NODE_MEMPOOL_CAPACITY,
  type BatchFillerOptions,
} from "./batchFiller.js";
import { MAX_KEYS_PER_POLL } from "./mempoolObserver.js";
import type { MempoolMembership } from "../chainweb/mempool.js";
import type { BatchStore, BatchItem } from "./batchStore.js";
import { withBroadcastTransaction } from "./db.js";
import type { MempoolKeyView, MempoolSnapshot } from "./mempoolObserver.js";
import type { PlacementStore } from "./placements.js";
import type { TargetSubmitResult } from "./submitToTarget.js";

// Fixed instant so `isExpired`'s own `nowSeconds` math is deterministic across tests.
const NOW_MS = 2_000_000_000_000;
const NOW_SECONDS = Math.floor(NOW_MS / 1000);

/** The chain every canned batch lives on. Not 0, so a test can prove a node query names
 * the BATCH's own chain rather than a default that happens to be right. */
const BATCH_CHAIN_ID = 5;

type StatusFn = NonNullable<BatchFillerOptions["mempoolStatusFn"]>;
type MemberFn = NonNullable<BatchFillerOptions["mempoolMemberFn"]>;

/** A node that answers `GET mempool/status` with a fixed occupancy. */
function statusOf(pending: number, capacity = NODE_MEMPOOL_CAPACITY): StatusFn {
  return vi.fn(async () => ({ pending, capacity }));
}

/** A node that answers `POST mempool/member` with ONE verdict for every key asked about. */
function memberAll(verdict: MempoolMembership): MemberFn {
  return vi.fn(async (requestKeys: string[]) => new Map(requestKeys.map((k) => [k, verdict])));
}

/** Which targets a `mempoolStatusFn` spy was asked about, in call order. */
function askedTargets(fn: StatusFn): string[] {
  return vi.mocked(fn).mock.calls.map((call) => call[0].id);
}

/** How many legs each target was offered, by target id. */
function offersPerTarget(submitFn: ReturnType<typeof vi.fn>): Map<string, number> {
  const perTarget = new Map<string, number>();
  for (const call of submitFn.mock.calls) {
    const id = (call[0] as { id: string }).id;
    perTarget.set(id, (perTarget.get(id) ?? 0) + 1);
  }
  return perTarget;
}

/** How many legs were offered for each CHAIN, by chainId — `submitFn`'s third argument. */
function offersPerChain(submitFn: ReturnType<typeof vi.fn>): Map<number, number> {
  const perChain = new Map<number, number>();
  for (const call of submitFn.mock.calls) {
    const chainId = call[2] as number;
    perChain.set(chainId, (perChain.get(chainId) ?? 0) + 1);
  }
  return perChain;
}

/** A signed-cmd fixture whose `meta.creationTime`/`meta.ttl` land `offsetSeconds`
 * away from `NOW_SECONDS`, same shape `ttl.ts`'s `isExpired()` parses. */
function cmdWithTtl(offsetSeconds: number, ttl: number): unknown {
  return { cmd: JSON.stringify({ meta: { creationTime: NOW_SECONDS + offsetSeconds, ttl } }) };
}
const notExpiredCmd = (): unknown => cmdWithTtl(-10, 1000); // creationTime+ttl far in the future
const expiredCmd = (): unknown => cmdWithTtl(-1000, 10); // creationTime+ttl long past

function emptySnapshot(): MempoolSnapshot {
  return {
    keys: [],
    totals: { upload: { pending: 0, mined: 0, pilingUp: 0 }, observation: { pending: 0, mined: 0, pilingUp: 0 } },
  };
}
function snapshotWithKeys(keys: MempoolKeyView[]): MempoolSnapshot {
  return { ...emptySnapshot(), keys };
}

interface QueuedEntry {
  batchId: string;
  chainId: number;
  item: BatchItem;
}
interface PlacedEntry {
  batchId: string;
  item: BatchItem;
}

/** Canned `BatchStore` double — spies on every mutator, serves fixed queued/placed
 * lists (matching `mempoolObserver.test.ts`/`txTracker.test.ts`'s canned-dependency,
 * tick()-direct convention). */
function makeBatches(queued: QueuedEntry[], placed: PlacedEntry[]): BatchStore {
  return {
    allQueuedAcrossBatches: vi.fn(() => queued),
    allPlacedAcrossBatches: vi.fn(() => placed),
    markExpired: vi.fn(),
    markPlaced: vi.fn(),
    markMined: vi.fn(),
    requeue: vi.fn(),
    sweepExpired: vi.fn(() => 0),
    prune: vi.fn(() => 0),
    // Step 5 resolves a CONVICTED leg's chain through the batch it belongs to: the placed
    // projection deliberately carries no `chain_id` (see `allPlacedAcrossBatches`), and a
    // membership query has to name a chain. BATCH_CHAIN_ID is deliberately not 0 so a test
    // can tell the batch's own chain from a hardcoded default.
    status: vi.fn((batchId: string) => ({ batchId, chainId: BATCH_CHAIN_ID })),
  } as unknown as BatchStore;
}

function makePlacements(): PlacementStore {
  return { record: vi.fn(), prune: vi.fn(() => 0) } as unknown as PlacementStore;
}

/** How many times a canned store's spied method has been called. */
function callCount(method: (...args: never[]) => unknown): number {
  return vi.mocked(method).mock.calls.length;
}

/** `count` pending keys on one target — i.e. that much of its `NODE_MEMPOOL_CAPACITY`
 * headroom already spent. Defaults to the whole capacity: no headroom left there. */
function occupiedMempoolKeys(
  targetId: string,
  url: string,
  count: number = NODE_MEMPOOL_CAPACITY,
): MempoolKeyView[] {
  return Array.from({ length: count }, (_, i) => ({
    requestKey: `${targetId}-full-${i}`,
    status: "pending",
    targetId,
    url,
    pool: "upload",
    placedAt: new Date().toISOString(),
  }));
}

/** An n-node upload fleet — the shape design.md derives its 8 x NODE_MEMPOOL_CAPACITY
 * (80,000-row) worst-case headroom from. */
function fleetOf(size: number): Array<{ id: string; url: string; pool: "upload" }> {
  return Array.from({ length: size }, (_, i) => ({
    id: `node-${i}`,
    url: `https://node-${i}`,
    pool: "upload" as const,
  }));
}

/** A `BatchStore` double over `count` queued legs that reads like the real SQLite one:
 * `allQueuedAcrossBatches` returns at most its `limit` argument, and `markPlaced` takes a
 * row out of that read. Both halves are load-bearing for the per-tick bound tests — a
 * double that ignored `limit` would make a read-bounded filler look unbounded, and one
 * whose placed rows stayed queued would re-offer them on the next tick.
 *
 * `chainOfLeg` is how a queue that SPANS CHAINS is expressed, which is the production
 * shape: `QUEUED_ACROSS_BATCHES_SQL` orders by `seq` across ALL batches and carries each
 * row's own `chain_id`, so the FIFO head is simply whichever row is oldest — not a
 * statement about what chain the tick is working on. Defaults to chain 0 for every leg,
 * i.e. the single-chain queue every other test here uses. */
function makeDrainableBatches(
  count: number,
  batchId = "b1",
  chainOfLeg: (index: number) => number = () => 0,
): { batches: BatchStore; items: BatchItem[] } {
  const items: BatchItem[] = Array.from({ length: count }, (_, index) => ({
    index,
    cmd: notExpiredCmd(),
    state: "queued",
  }));
  const batches = {
    allQueuedAcrossBatches: vi.fn((limit: number) =>
      items
        .filter((it) => it.state === "queued")
        .slice(0, limit)
        .map((item) => ({ batchId, chainId: chainOfLeg(item.index), item })),
    ),
    // Derived from the same rows, like the real projection — so a test can observe how
    // requeued legs compete with fresh ones for the next tick's budget.
    allPlacedAcrossBatches: vi.fn(() =>
      items.filter((it) => it.state === "placed").map((item) => ({ batchId, item })),
    ),
    markExpired: vi.fn(),
    // Records WHERE the leg landed, like the real mutator: step 5 requeues anything with
    // no `targetId`, so a double that dropped it would recycle every leg it just placed.
    markPlaced: vi.fn((_b: string, index: number, requestKey: string, targetId: string) => {
      const it = items[index];
      if (it) {
        it.state = "placed";
        it.requestKey = requestKey;
        it.targetId = targetId;
      }
    }),
    markMined: vi.fn((_b: string, index: number) => {
      const it = items[index];
      if (it) it.state = "mined";
    }),
    // A real requeue: back to `queued` with its array (i.e. `seq`) position retained,
    // exactly like the store's own UPDATE, which never touches `seq`.
    requeue: vi.fn((_b: string, index: number) => {
      const it = items[index];
      if (it) it.state = "queued";
    }),
    sweepExpired: vi.fn(() => 0),
    prune: vi.fn(() => 0),
    status: vi.fn((id: string) => ({ batchId: id, chainId: BATCH_CHAIN_ID })),
  } as unknown as BatchStore;
  return { batches, items };
}

/** `count` placed legs that reconcile to NOTHING on their own: a live target, and no
 * mempool key at all, so they neither mine nor requeue. They exist purely to give step 5
 * the placed-backlog SIZE that the presumed-lost threshold is derived from. Indices start
 * well past the subject legs' so the two never collide. */
function inertPlacedBacklog(count: number, targetId: string, batchId = "b1"): PlacedEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    batchId,
    item: {
      index: 1_000_000 + i,
      cmd: undefined,
      state: "placed",
      requestKey: `rk-inert-${i}`,
      targetId,
    } as BatchItem,
  }));
}

/** A `piling-up` mempool key placed `agoMs` before NOW — the input the presumed-lost
 * threshold is compared against. */
function pilingUpFor(requestKey: string, agoMs: number): MempoolKeyView {
  return {
    requestKey,
    status: "piling-up",
    targetId: "node-a",
    url: "https://a",
    pool: "upload",
    placedAt: new Date(NOW_MS - agoMs).toISOString(),
  };
}

/** `count` placed legs that each carry a REAL `piling-up` mempool key of age `ageMs` —
 * the production shape, unlike `inertPlacedBacklog`: legs the fleet is holding and the
 * observer can actually see. Returns the store entries and the snapshot keys that must be
 * fed to the same tick, so a population can be made to straddle the threshold. */
function placedPilingUp(
  count: number,
  ageMs: number,
  startIndex: number,
  targetId = "node-a",
  batchId = "b1",
): { entries: PlacedEntry[]; keys: MempoolKeyView[] } {
  const entries: PlacedEntry[] = [];
  const keys: MempoolKeyView[] = [];
  for (let i = 0; i < count; i += 1) {
    const index = startIndex + i;
    const requestKey = `rk-placed-${index}`;
    entries.push({
      batchId,
      item: { index, cmd: undefined, state: "placed", requestKey, targetId } as BatchItem,
    });
    keys.push(pilingUpFor(requestKey, ageMs));
  }
  return { entries, keys };
}

/** Which item each `submitFn` call carried, by index — `notExpiredCmd()` returns a fresh
 * object per leg, so the cmd identity IS the leg's identity. */
function indexOfOfferedCmd(items: BatchItem[], cmd: unknown): number {
  return items.findIndex((it) => it.cmd === cmd);
}

describe("BatchFiller", () => {
  // A tick that drains a large backlog issues one awaited request PER ITEM, so it
  // routinely outlives its own 15s interval — and `setInterval` does not wait. Without
  // a reentrancy guard the next tick reads the same still-`queued` rows the in-flight
  // tick has not reached yet and offers them to a node a second time. Chainweb dedups
  // by hash so nothing executes twice on chain, but the wasted round-trips compound
  // with every overlapping tick, against the one node the backlog is already pointed at.
  it("never offers the same queued item twice when a slow tick overlaps the next one", async () => {
    // The store double mirrors SQLite: a placed row leaves the queued read immediately.
    const { batches, items } = makeDrainableBatches(20);

    const offered: number[] = [];
    const submitFn = vi.fn<BatchFillerOptions["submitFn"]>(async (_t, cmds) => {
      const index = indexOfOfferedCmd(items, cmds[0]);
      offered.push(index);
      await new Promise((resolve) => setTimeout(resolve, 2)); // a node round-trip
      return { accepted: 1, keys: [`rk-${index}`] };
    });

    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => emptySnapshot() },
      placements: makePlacements(),
      submitFn,
      clock: () => NOW_MS,
    });

    await Promise.all([filler.tick(), filler.tick()]);

    expect(offered).toHaveLength(20);
    expect(new Set(offered).size).toBe(20);
  });


  // Expiry is swept in one indexed UPDATE before the queue is read, so the filler no
  // longer has to see an item to notice its TTL lapsed (which is what lets the read be
  // bounded at all). The per-item guard stays as belt-and-braces: a row the sweep has
  // not reached must still never be offered to a node.
  it("marks a queued item past its own TTL expired and never submits it", async () => {
    const item: BatchItem = { index: 0, cmd: expiredCmd(), state: "queued" };
    const batches = makeBatches([{ batchId: "b1", chainId: 0, item }], []);
    const submitFn = vi.fn();
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => emptySnapshot() },
      placements: makePlacements(),
      submitFn,
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(batches.sweepExpired).toHaveBeenCalledWith(NOW_SECONDS);
    expect(submitFn).not.toHaveBeenCalled();
  });

  // An unbounded read materializes the ENTIRE backlog on every 15s tick (the defect
  // design.md measures): the fleet can never accept more than its summed headroom in one
  // tick, so anything beyond that bound is read, parsed, and thrown away. When that summed
  // headroom is BELOW MAX_PLACEMENTS_PER_TICK, it is still the binding bound — a nearly
  // full fleet must not be offered 500 legs it has no room for.
  it("reads and places no more than the fleet's summed headroom when that is tighter than the per-tick bound", async () => {
    const { batches } = makeDrainableBatches(1000);
    // 5 keys of headroom left on one node, 2 on the other: 7 all told, far under the bound.
    const occupied: MempoolKeyView[] = [
      ...occupiedMempoolKeys("node-a", "https://a", NODE_MEMPOOL_CAPACITY - 5),
      ...occupiedMempoolKeys("node-b", "https://b", NODE_MEMPOOL_CAPACITY - 2),
    ];
    const submitFn = vi.fn<BatchFillerOptions["submitFn"]>(async () => ({ accepted: 1, keys: ["rk"] }));
    const filler = new BatchFiller({
      batches,
      targets: () => [
        { id: "node-a", url: "https://a", pool: "upload" },
        { id: "node-b", url: "https://b", pool: "upload" },
      ],
      mempool: { snapshot: () => snapshotWithKeys(occupied) },
      placements: makePlacements(),
      submitFn,
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(batches.allQueuedAcrossBatches).toHaveBeenCalledWith(7);
    expect(submitFn).toHaveBeenCalledTimes(7);
  });

  // design.md "Bounding per-tick work, independent of backlog size": the ROWS READ are the
  // memory cost. At 8 nodes the summed headroom is 80,000 rows of ~4.2 KB signed command
  // each — ~105 MB JSON-parsed in a single tick, then dialled one sequential HTTP request
  // per leg (~17 minutes at 25,000 legs). Bounding only the dial loop would leave that
  // ~105 MB read exactly where it is, so the bound has to reach the read itself.
  it("places at most MAX_PLACEMENTS_PER_TICK from a backlog far larger than the bound, and READS no more than it places", async () => {
    const { batches } = makeDrainableBatches(1200);
    const submitFn = vi.fn<BatchFillerOptions["submitFn"]>(async () => ({ accepted: 1, keys: ["rk"] }));
    const filler = new BatchFiller({
      batches,
      targets: () => fleetOf(8), // 8 x NODE_MEMPOOL_CAPACITY = 80,000 of headroom
      mempool: { snapshot: () => emptySnapshot() },
      placements: makePlacements(),
      submitFn,
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(submitFn).toHaveBeenCalledTimes(MAX_PLACEMENTS_PER_TICK);
    // The memory claim, asserted directly rather than inferred from the dial count: the
    // limit handed to the store is the bound, NOT the fleet's 80,000 headroom.
    expect(batches.allQueuedAcrossBatches).toHaveBeenCalledWith(MAX_PLACEMENTS_PER_TICK);
  });

  // Bounding a tick must only PACE the drain, never cap it: every leg of a backlog bigger
  // than the bound still has to land, exactly once, across successive ticks. 500/tick is
  // ~33 legs/sec against a chain that absorbs ~0.73 — the pacing costs nothing.
  it("drains a backlog larger than the bound completely across successive ticks, each leg exactly once", async () => {
    const { batches, items } = makeDrainableBatches(1200);
    const offered: number[] = [];
    const submitFn = vi.fn<BatchFillerOptions["submitFn"]>(async (_t, cmds) => {
      const index = indexOfOfferedCmd(items, cmds[0]);
      offered.push(index);
      return { accepted: 1, keys: [`rk-${index}`] };
    });
    const filler = new BatchFiller({
      batches,
      targets: () => fleetOf(8),
      mempool: { snapshot: () => emptySnapshot() },
      placements: makePlacements(),
      submitFn,
      clock: () => NOW_MS,
    });

    const perTick: number[] = [];
    for (let tick = 0; tick < Math.ceil(1200 / MAX_PLACEMENTS_PER_TICK); tick += 1) {
      const before = offered.length;
      await filler.tick();
      perTick.push(offered.length - before);
    }

    expect(perTick).toEqual([MAX_PLACEMENTS_PER_TICK, MAX_PLACEMENTS_PER_TICK, 1200 - 2 * MAX_PLACEMENTS_PER_TICK]);
    // Nothing offered twice, and nothing skipped: all 1,200 indices, once each.
    expect(offered).toHaveLength(1200);
    expect(new Set(offered).size).toBe(1200);
    expect(Math.min(...offered)).toBe(0);
    expect(Math.max(...offered)).toBe(1199);
  });

  // v3.4.3's spreading must survive the bound: a bounded tick is still a fan across the
  // fleet, not 500 legs piled onto the first eligible node (which at scale is exactly the
  // silent-truncation failure v3.4.3 shipped to fix).
  it("still SPREADS a bounded tick across the fleet instead of concentrating its placements", async () => {
    const { batches } = makeDrainableBatches(1200);
    const submitFn = vi.fn<BatchFillerOptions["submitFn"]>(async () => ({ accepted: 1, keys: ["rk"] }));
    const filler = new BatchFiller({
      batches,
      targets: () => fleetOf(4),
      mempool: { snapshot: () => emptySnapshot() },
      placements: makePlacements(),
      submitFn,
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(submitFn).toHaveBeenCalledTimes(MAX_PLACEMENTS_PER_TICK);
    const perTarget = new Map<string, number>();
    for (const call of submitFn.mock.calls) {
      const id = (call[0] as { id: string }).id;
      perTarget.set(id, (perTarget.get(id) ?? 0) + 1);
    }
    expect([...perTarget.keys()].sort()).toEqual(["node-0", "node-1", "node-2", "node-3"]);
    expect([...perTarget.values()]).toEqual([
      MAX_PLACEMENTS_PER_TICK / 4,
      MAX_PLACEMENTS_PER_TICK / 4,
      MAX_PLACEMENTS_PER_TICK / 4,
      MAX_PLACEMENTS_PER_TICK / 4,
    ]);
  });

  it("does not read the queue at all when the whole fleet is out of headroom", async () => {
    const item: BatchItem = { index: 0, cmd: notExpiredCmd(), state: "queued" };
    const batches = makeBatches([{ batchId: "b1", chainId: 0, item }], []);
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "full-node", url: "https://full", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(occupiedMempoolKeys("full-node", "https://full")) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(batches.allQueuedAcrossBatches).not.toHaveBeenCalled();
    // The expiry sweep still runs — it is independent of the fleet's capacity.
    expect(batches.sweepExpired).toHaveBeenCalledWith(NOW_SECONDS);
  });

  // Marking the item placed and recording where it landed must commit together: a crash
  // between them leaves a placed item with no placement record, so nothing can ever
  // reconcile or recycle it.
  it("commits the placed mark and the placement record in one transaction", async () => {
    const item: BatchItem = { index: 0, cmd: notExpiredCmd(), state: "queued" };
    const batches = makeBatches([{ batchId: "b1", chainId: 0, item }], []);
    const placements = makePlacements();
    const transaction = vi.mocked(withBroadcastTransaction);
    /** Mutations observed *inside* each transaction callback. */
    const committedTogether: Array<{ markPlaced: number; record: number }> = [];
    transaction.mockImplementation((fn) => {
      const before = { markPlaced: callCount(batches.markPlaced), record: callCount(placements.record) };
      const result = fn();
      committedTogether.push({
        markPlaced: callCount(batches.markPlaced) - before.markPlaced,
        record: callCount(placements.record) - before.record,
      });
      return result;
    });

    try {
      const filler = new BatchFiller({
        batches,
        targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
        mempool: { snapshot: () => emptySnapshot() },
        placements,
        submitFn: vi.fn<BatchFillerOptions["submitFn"]>(async () => ({ accepted: 1, keys: ["rk1"] })),
        clock: () => NOW_MS,
      });

      await filler.tick();
    } finally {
      transaction.mockImplementation((fn) => fn());
    }

    expect(committedTogether).toEqual([{ markPlaced: 1, record: 1 }]);
  });

  // The store commits with `synchronous = FULL`, so every transaction forces an fsync.
  // Reconciling per item would make a tick that mines 10,000 keys issue 10,000 commits —
  // far beyond the 15s interval, and since setInterval does not wait, ticks would overlap
  // and compound. design.md's own guarantee is "one transaction per tick wraps that tick's
  // state transitions, so the drain costs a handful of fsyncs rather than one per item".
  it("reconciles every placed item of a tick inside ONE transaction", async () => {
    const mined = (i: number, requestKey: string): PlacedEntry => ({
      batchId: "b1",
      item: { index: i, cmd: undefined, state: "placed", requestKey, targetId: "node-a" },
    });
    const batches = makeBatches(
      [], // nothing queued, so step 4 opens no transaction of its own
      [
        mined(0, "rk-mined-a"),
        mined(1, "rk-mined-b"),
        // placed on a node that has dropped out of the fleet — recycled, not mined
        { batchId: "b1", item: { index: 2, cmd: undefined, state: "placed", requestKey: "rk-dead", targetId: "gone" } },
      ],
    );
    const transaction = vi.mocked(withBroadcastTransaction);
    /** Reconciling mutations observed *inside* each transaction callback. */
    const perTransaction: Array<{ markMined: number; requeue: number }> = [];
    transaction.mockImplementation((fn) => {
      const before = { markMined: callCount(batches.markMined), requeue: callCount(batches.requeue) };
      const result = fn();
      perTransaction.push({
        markMined: callCount(batches.markMined) - before.markMined,
        requeue: callCount(batches.requeue) - before.requeue,
      });
      return result;
    });

    try {
      const filler = new BatchFiller({
        batches,
        targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
        mempool: {
          snapshot: () =>
            snapshotWithKeys([
              { requestKey: "rk-mined-a", status: "mined", targetId: "node-a", url: "https://a", pool: "upload", placedAt: "x" },
              { requestKey: "rk-mined-b", status: "mined", targetId: "node-a", url: "https://a", pool: "upload", placedAt: "x" },
            ]),
        },
        placements: makePlacements(),
        submitFn: vi.fn(),
        clock: () => NOW_MS,
      });

      await filler.tick();
    } finally {
      transaction.mockImplementation((fn) => fn());
    }

    // Exactly one transaction, and all three transitions happened inside it — not one
    // commit per row, and not an empty transaction alongside unwrapped mutations.
    expect(perTransaction).toEqual([{ markMined: 2, requeue: 1 }]);
  });

  // Pruning is a cheap indexed DELETE riding the existing tick rather than a new
  // background loop — but at a 15s cadence it must not run every tick.
  it("prunes both stores on the first tick, then at most once an hour", async () => {
    let now = NOW_MS;
    const batches = makeBatches([], []);
    const placements = makePlacements();
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => emptySnapshot() },
      placements,
      submitFn: vi.fn(),
      clock: () => now,
    });

    await filler.tick();
    expect(batches.prune).toHaveBeenCalledWith(NOW_MS);
    expect(placements.prune).toHaveBeenCalledWith(NOW_MS);

    now = NOW_MS + 1_800_000; // half an hour later — still inside the window
    await filler.tick();
    expect(batches.prune).toHaveBeenCalledTimes(1);
    expect(placements.prune).toHaveBeenCalledTimes(1);

    now = NOW_MS + 3_600_000; // a full hour after the last prune
    await filler.tick();
    expect(batches.prune).toHaveBeenCalledTimes(2);
    expect(batches.prune).toHaveBeenLastCalledWith(now);
    expect(placements.prune).toHaveBeenCalledTimes(2);
  });

  it("submits a non-expired queued item to an eligible target and records a successful placement", async () => {
    const item: BatchItem = { index: 0, cmd: notExpiredCmd(), state: "queued" };
    const batches = makeBatches([{ batchId: "b1", chainId: 5, item }], []);
    const submitFn = vi.fn(async () => ({ accepted: 1, keys: ["rk1"] }));
    const placements = makePlacements();
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => emptySnapshot() },
      placements,
      submitFn,
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(submitFn).toHaveBeenCalledWith(
      { id: "node-a", url: "https://a", pool: "upload" },
      [item.cmd],
      5,
      expect.anything(),
    );
    expect(batches.markPlaced).toHaveBeenCalledWith("b1", 0, "rk1", "node-a");
    expect(placements.record).toHaveBeenCalledWith("rk1", [{ targetId: "node-a", url: "https://a", pool: "upload" }]);
  });

  it("offers no new placement to a target already at full headroom, but does to a different target with headroom", async () => {
    const item: BatchItem = { index: 0, cmd: notExpiredCmd(), state: "queued" };
    const batches = makeBatches([{ batchId: "b1", chainId: 0, item }], []);
    const fullKeys: MempoolKeyView[] = Array.from({ length: NODE_MEMPOOL_CAPACITY }, (_, i) => ({
      requestKey: `full-${i}`,
      status: "pending",
      targetId: "full-node",
      url: "https://full",
      pool: "upload",
      placedAt: new Date().toISOString(),
    }));
    // Typed with the real dispatch signature so `.mock.calls[0][0]` is the target argument
    // rather than an index into `vi.fn`'s inferred zero-arg tuple.
    const submitFn = vi.fn<BatchFillerOptions["submitFn"]>(async () => ({ accepted: 1, keys: ["rk1"] }));
    const filler = new BatchFiller({
      batches,
      targets: () => [
        { id: "full-node", url: "https://full", pool: "upload" },
        { id: "spare-node", url: "https://spare", pool: "upload" },
      ],
      mempool: { snapshot: () => snapshotWithKeys(fullKeys) },
      placements: makePlacements(),
      submitFn,
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(submitFn).toHaveBeenCalledTimes(1);
    expect(submitFn.mock.calls[0][0]).toMatchObject({ id: "spare-node" });
  });

  it("SPREADS a fresh batch across the whole fleet instead of filling one node to capacity", async () => {
    // A never-placed item has no prior `targetId`, so "prefer a target other than
    // the item's own prior target" used to resolve to the SAME first eligible
    // target for every leg of a fresh batch. That concentrates the entire backlog
    // on one node until its 10,000-key headroom is exhausted.
    //
    // At evict scale this is the binding constraint: a 10,000-leg fan would land
    // ALL of it on one node, exactly at chainweb's `maxNumPending`, which silently
    // truncates further inserts. And the headroom estimate only subtracts Pythia's
    // OWN placed keys — it cannot see the node's other traffic — so real capacity
    // is lower than 10,000 and the truncation starts earlier. A truncated insert
    // still returns a request key, so those legs read as placed, never mine, and
    // are indistinguishable from slow ones until their TTL lapses.
    const entries = Array.from({ length: 8 }, (_, i) => ({
      batchId: "b1",
      chainId: 0,
      item: { index: i, cmd: notExpiredCmd(), state: "queued" } as BatchItem,
    }));
    const batches = makeBatches(entries, []);
    const submitFn = vi.fn<BatchFillerOptions["submitFn"]>(async () => ({
      accepted: 1,
      keys: ["rk"],
    }));
    const filler = new BatchFiller({
      batches,
      targets: () => [
        { id: "node-a", url: "https://a", pool: "upload" },
        { id: "node-b", url: "https://b", pool: "upload" },
        { id: "node-c", url: "https://c", pool: "upload" },
        { id: "node-d", url: "https://d", pool: "upload" },
      ],
      mempool: { snapshot: () => emptySnapshot() },
      placements: makePlacements(),
      submitFn,
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(submitFn).toHaveBeenCalledTimes(8);
    const perTarget = new Map<string, number>();
    for (const call of submitFn.mock.calls) {
      const id = (call[0] as { id: string }).id;
      perTarget.set(id, (perTarget.get(id) ?? 0) + 1);
    }
    // Every node carries its even share — not 8 on one node and 0 on the rest.
    expect([...perTarget.keys()].sort()).toEqual(["node-a", "node-b", "node-c", "node-d"]);
    expect([...perTarget.values()]).toEqual([2, 2, 2, 2]);
  });

  it("marks a leg MINED when the node says it is already on chain, instead of re-offering it forever", async () => {
    // The 2026-12-28 StoaChain incident. A leg already on chain was re-offered
    // indefinitely: the node answered "Transaction already exists on chain", the
    // filler read that as a delivery failure, struck the target, requeued the leg
    // and tried again — 3 attempts 15 s apart, every hour. The node operator
    // measured exactly that signature before the node was OOM-killed.
    //
    // Already on chain IS the goal. Mark it mined and stop.
    // The DRAINABLE double, not `makeBatches`: the real `markMined` DELETES the
    // row, so a mined leg can never be re-read. A stub that merely records the
    // call cannot show that the second tick re-offers nothing, which is the
    // whole claim.
    const { batches } = makeDrainableBatches(1);
    const submitFn = vi.fn<BatchFillerOptions["submitFn"]>(async () => ({
      accepted: 0,
      keys: null,
      failure: "status 400: Validation failed: Transaction already exists on chain",
      alreadyOnChain: true,
    }));
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => emptySnapshot() },
      placements: makePlacements(),
      submitFn,
      clock: () => NOW_MS,
    });

    await filler.tick();
    await filler.tick();

    expect(batches.markMined).toHaveBeenCalledWith("b1", 0);
    expect(batches.requeue).not.toHaveBeenCalled();
    // One offer only. A second tick must not re-offer it.
    expect(submitFn).toHaveBeenCalledTimes(1);
  });

  it("stands a DEAD node down after a run of failures, so it cannot eat the whole batch", async () => {
    // Placement prefers a target other than the item's own prior `targetId`, and
    // a never-placed item has none — so every item of a FRESH batch resolves to
    // the same first eligible target. If that target is dead but still listed,
    // nothing would ever be offered anywhere else: the failure leaves the item
    // queued and the next tick repeats it, forever.
    //
    // It is stood down after TARGET_STRIKES_PER_TICK CONSECUTIVE failures, not
    // one — a single rejection is an ITEM problem (see the next test), a run of
    // them is a NODE problem. So a dead node costs exactly three probes per
    // tick and the rest of the backlog goes somewhere that works.
    const items: BatchItem[] = [0, 1, 2, 3, 4, 5].map((index) => ({
      index,
      cmd: notExpiredCmd(),
      state: "queued",
    }));
    const batches = makeBatches(
      items.map((item) => ({ batchId: "b1", chainId: 0, item })),
      [],
    );
    const offers: string[] = [];
    const submitFn = vi.fn<BatchFillerOptions["submitFn"]>(async (target) => {
      offers.push(target.id);
      return target.id === "dead-node"
        ? { accepted: 0, keys: null }
        : { accepted: 1, keys: [`rk-${offers.length}`] };
    });

    const filler = new BatchFiller({
      batches,
      targets: () => [
        { id: "dead-node", url: "https://dead", pool: "upload" },
        { id: "live-node", url: "https://live", pool: "upload" },
      ],
      mempool: { snapshot: () => emptySnapshot() },
      placements: makePlacements(),
      submitFn,
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(offers.filter((id) => id === "dead-node")).toHaveLength(3);
    // The three it swallowed stay queued for the next tick; the rest land.
    expect(offers.filter((id) => id === "live-node")).toHaveLength(3);
    expect(callCount(batches.markPlaced)).toBe(3);
  });

  it("does not let ONE rejected item stall the rest of the batch on a healthy node", async () => {
    // v3.3.18 skipped a target for the rest of the tick after a single failed
    // delivery, to stop a dead-but-listed node absorbing the whole backlog.
    // That conflated TWO different things: "this target is dead" and "this ITEM
    // was rejected". A node rejects an individual item for item-specific
    // reasons — an expired TTL, a duplicate already in its mempool, a bad
    // signature — and answers perfectly well for every other item. Treating
    // that as a dead target means one poisoned leg disables a healthy node, and
    // once every target is disabled the tick places NOTHING. For a 753-leg
    // batch that is the difference between draining and crawling.
    const items: BatchItem[] = [0, 1, 2, 3].map((index) => ({
      index,
      cmd: notExpiredCmd(),
      state: "queued",
    }));
    const batches = makeBatches(
      items.map((item) => ({ batchId: "b1", chainId: 0, item })),
      [],
    );
    const offered: number[] = [];
    const submitFn = vi.fn<BatchFillerOptions["submitFn"]>(async (_t, cmds) => {
      const index = items.findIndex((it) => it.cmd === cmds[0]);
      offered.push(index);
      // Item 0 only: the node ANSWERED, and rejected this one transaction.
      return index === 0
        ? { accepted: 0, keys: null, failure: "status 400: Transaction expired" }
        : { accepted: 1, keys: [`rk-${index}`] };
    });

    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "only-node", url: "https://only", pool: "upload" }],
      mempool: { snapshot: () => emptySnapshot() },
      placements: makePlacements(),
      submitFn,
      clock: () => NOW_MS,
    });

    await filler.tick();

    // Every item still gets its turn; the healthy node is not written off.
    expect(offered).toEqual([0, 1, 2, 3]);
    expect(callCount(batches.markPlaced)).toBe(3);
  });

  it("marks a placed item mined once the mempool snapshot reports it mined", async () => {
    const item: BatchItem = { index: 0, cmd: undefined, state: "placed", requestKey: "rk1", targetId: "node-a" };
    const batches = makeBatches([], [{ batchId: "b1", item }]);
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: {
        snapshot: () =>
          snapshotWithKeys([
            { requestKey: "rk1", status: "mined", targetId: "node-a", url: "https://a", pool: "upload", placedAt: "x" },
          ]),
      },
      placements: makePlacements(),
      submitFn: vi.fn(),
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(batches.markMined).toHaveBeenCalledWith("b1", 0);
    expect(batches.requeue).not.toHaveBeenCalled();
  });

  it("requeues a placed item whose placed-on node has dropped out of the current fleet entirely", async () => {
    const item: BatchItem = { index: 0, cmd: undefined, state: "placed", requestKey: "rk1", targetId: "dead-node" };
    const batches = makeBatches([], [{ batchId: "b1", item }]);
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }], // dead-node absent
      mempool: { snapshot: () => emptySnapshot() }, // never even observed
      placements: makePlacements(),
      submitFn: vi.fn(),
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(batches.requeue).toHaveBeenCalledWith("b1", 0);
    expect(batches.markMined).not.toHaveBeenCalled();
  });

  it("does NOT requeue a piling-up placement that is merely slow to mine", async () => {
    // `piling-up` means "pending past 5 minutes". For a large batch that is the
    // NORMAL state, not a failure: at the chain's own block-gas ceiling a
    // several-hundred-leg batch takes far longer than five minutes to mine, so
    // nearly every leg passes the threshold while sitting healthily in a
    // mempool. Requeueing on that alone re-offers a transaction the node
    // already holds — wasted round trips at best, and at worst a rejection that
    // counts as a strike against a perfectly good target. Both compete with
    // placing the legs that have NOT been delivered yet.
    const item: BatchItem = {
      index: 0,
      cmd: notExpiredCmd(),
      state: "placed",
      requestKey: "rk-slow",
      targetId: "node-a",
    };
    const batches = makeBatches([], [{ batchId: "b1", item }]);
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: {
        snapshot: () =>
          snapshotWithKeys([
            {
              requestKey: "rk-slow",
              status: "piling-up",
              targetId: "node-a",
              url: "https://a",
              pool: "upload",
              // Placed 6 minutes ago: past the piling-up threshold, nowhere
              // near "the node has lost it".
              placedAt: new Date(NOW_MS - 6 * 60_000).toISOString(),
            },
          ]),
      },
      placements: makePlacements(),
      submitFn: vi.fn(),
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(callCount(batches.requeue)).toBe(0);
  });

  it("requeues a placed item the node has PRESUMABLY LOST — piling-up and long past the window", async () => {
    const item: BatchItem = { index: 0, cmd: undefined, state: "placed", requestKey: "rk1", targetId: "node-a" };
    const batches = makeBatches([], [{ batchId: "b1", item }]);
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: {
        snapshot: () =>
          snapshotWithKeys([
            {
              requestKey: "rk1",
              status: "piling-up",
              targetId: "node-a",
              url: "https://a",
              pool: "upload",
              // Well past PLACEMENT_PRESUMED_LOST_MS: no longer "slow to mine".
              placedAt: new Date(NOW_MS - 45 * 60_000).toISOString(),
            },
          ]),
      },
      placements: makePlacements(),
      submitFn: vi.fn(),
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(batches.requeue).toHaveBeenCalledWith("b1", 0);
  });

  // THE SCALE DEFECT. `piling-up` only means "placed and not observed mined after 5
  // minutes" — the NORMAL state of a leg waiting its turn in a mempool, not evidence of
  // loss. A fixed 30-minute verdict is wrong by more than an order of magnitude at batch
  // scale: 25,000 legs draining at CHAIN_ABSORPTION_LEGS_PER_SEC take ~14.2 HOURS, so
  // every leg crosses 30 minutes while sitting perfectly healthily in a node's mempool.
  // The whole batch is then requeued and re-offered, competing with fresh legs for the
  // bounded per-tick budget, and a large batch never converges. v3.4.1 already raised this
  // 5min -> 30min; the threshold has to come from the backlog, not from another raise.
  it("does NOT requeue a leg piling-up for 45 minutes when the placed backlog is 25,000 legs (~14.2 h of legitimate drain)", async () => {
    const subject: BatchItem = { index: 0, cmd: undefined, state: "placed", requestKey: "rk-subject", targetId: "node-a" };
    const batches = makeBatches([], [
      { batchId: "b1", item: subject },
      ...inertPlacedBacklog(24_999, "node-a"),
    ]);
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys([pilingUpFor("rk-subject", 45 * 60_000)]) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      clock: () => NOW_MS,
    });

    await filler.tick();

    // 25,000 / 0.49 = 51,020 s = 14.17 h, x1.5 = ~21.3 h. 45 minutes is nowhere near it.
    expect(callCount(batches.requeue)).toBe(0);
  });

  // The fix cannot be "never requeue": with a SMALL placed backlog there is no legitimate
  // 14-hour wait to respect, so the floor still convicts a genuinely lost leg.
  it("DOES requeue the same 45-minute piling-up leg when only 10 legs are placed", async () => {
    const subject: BatchItem = { index: 0, cmd: undefined, state: "placed", requestKey: "rk-subject", targetId: "node-a" };
    const batches = makeBatches([], [
      { batchId: "b1", item: subject },
      ...inertPlacedBacklog(9, "node-a"),
    ]);
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys([pilingUpFor("rk-subject", 45 * 60_000)]) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(batches.requeue).toHaveBeenCalledWith("b1", 0);
    expect(callCount(batches.requeue)).toBe(1);
  });

  // ...and the derived threshold is a real bound, not infinity: past the backlog's OWN
  // expected drain (with its 1.5x margin) a leg really has been lost, at any scale.
  it("still requeues a leg at 25,000 placed once it is past the DERIVED threshold (~21.3 h), not merely the floor", async () => {
    const subject: BatchItem = { index: 0, cmd: undefined, state: "placed", requestKey: "rk-subject", targetId: "node-a" };
    const batches = makeBatches([], [
      { batchId: "b1", item: subject },
      ...inertPlacedBacklog(24_999, "node-a"),
    ]);
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      // 30 hours: past the ~21.3 h the 25,000-leg backlog can justify.
      mempool: { snapshot: () => snapshotWithKeys([pilingUpFor("rk-subject", 30 * 3_600_000)]) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(batches.requeue).toHaveBeenCalledWith("b1", 0);
  });

  // At a tiny backlog the derived value is seconds, so the FLOOR governs and the verdict is
  // exactly today's: 30 minutes, unchanged. Both sides of the boundary in one tick.
  it("keeps the unchanged 30-minute floor verdict at a tiny placed backlog", async () => {
    const justUnder: BatchItem = { index: 0, cmd: undefined, state: "placed", requestKey: "rk-29min", targetId: "node-a" };
    const justOver: BatchItem = { index: 1, cmd: undefined, state: "placed", requestKey: "rk-31min", targetId: "node-a" };
    const batches = makeBatches([], [
      { batchId: "b1", item: justUnder },
      { batchId: "b1", item: justOver },
    ]);
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: {
        snapshot: () =>
          snapshotWithKeys([
            pilingUpFor("rk-29min", 29 * 60_000),
            pilingUpFor("rk-31min", 31 * 60_000),
          ]),
      },
      placements: makePlacements(),
      submitFn: vi.fn(),
      clock: () => NOW_MS,
    });

    await filler.tick();

    // 2 placed legs derive a threshold of ~6 seconds, so only the floor can be doing this.
    expect(batches.requeue).toHaveBeenCalledWith("b1", 1);
    expect(callCount(batches.requeue)).toBe(1);
  });

  // THE CROSSING. `placed.length` falls monotonically through a drain (`markMined` deletes
  // rows) while leg age rises, so a threshold derived from it SHRINKS toward the ages it
  // already justified. For 25,000 legs at 0.49/sec: P(t) = 25,000 - 0.49t and
  // threshold(t) = 3.0612 * P(t) seconds, which meet age ~ t at
  // t = 3.0612 * 25,000 / (1 + LOST_FACTOR) = 30,612 s = 8.5 h, where 10,000 legs are
  // still placed. At that ONE tick all 10,000 are piling-up and past the shrunken
  // threshold, so all 10,000 healthy legs — 60 % of the way through a legitimate drain —
  // are requeued at once and deliberately re-offered to a DIFFERENT node, duplicating each
  // tx into a second mempool. The cascade repeats with ratio 1/(1 + LOST_FACTOR) = 0.4:
  // 10,000, 4,000, 1,600, 640 — ~16,700 spurious round trips out of the 500/tick budget.
  // The high-water mark is the whole defence, which is why it must not be "simplified" back.
  it("does not convict a healthy cohort when the placed backlog SHRINKS below the ages it already justified", async () => {
    const survivors = placedPilingUp(10_000, 9 * 3_600_000, 0); // 9 h old: past 8.5 h
    let placedNow: PlacedEntry[] = [...survivors.entries, ...inertPlacedBacklog(15_000, "node-a")];
    const batches = makeBatches([], []);
    vi.mocked(batches.allPlacedAcrossBatches).mockImplementation(() => placedNow);
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(survivors.keys) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      clock: () => NOW_MS,
    });

    // Tick 1 at 25,000 placed: the threshold is ~21.3 h, so 9 h is untouched.
    await filler.tick();
    expect(callCount(batches.requeue)).toBe(0);

    // Tick 2 after 15,000 have mined away — the same legs, the same ages, a smaller
    // backlog. The verdict the batch already earned must not be revoked.
    placedNow = survivors.entries;
    await filler.tick();
    expect(callCount(batches.requeue)).toBe(0);

    // Contrast, and the reason this is not luck: a filler that never SAW the 25,000
    // derives 8.5 h from the 10,000 it can see and convicts every single one of them.
    const freshBatches = makeBatches([], survivors.entries);
    const freshFiller = new BatchFiller({
      batches: freshBatches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(survivors.keys) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      clock: () => NOW_MS,
    });
    await freshFiller.tick();
    expect(callCount(freshBatches.requeue)).toBe(10_000);
  });

  // Latching FOREVER would be the mirror-image defect: a genuinely lost leg in a later
  // 10-leg batch would never be recovered, because a long-finished 25,000-leg batch still
  // set the verdict. An empty placed set means the system drained, so the mark resets.
  it("resets the high-water mark once nothing is placed, so a later small batch is judged by the floor again", async () => {
    const big = placedPilingUp(25_000, 45 * 60_000, 0);
    const small = placedPilingUp(10, 45 * 60_000, 100_000);
    let placedNow: PlacedEntry[] = big.entries;
    let keysNow: MempoolKeyView[] = big.keys;
    const batches = makeBatches([], []);
    vi.mocked(batches.allPlacedAcrossBatches).mockImplementation(() => placedNow);
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(keysNow) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      clock: () => NOW_MS,
    });

    await filler.tick(); // 25,000 placed: ~21.3 h, so 45 minutes is nothing
    expect(callCount(batches.requeue)).toBe(0);

    placedNow = [];
    keysNow = [];
    await filler.tick(); // drained — the mark goes back to zero

    placedNow = small.entries;
    keysNow = small.keys;
    await filler.tick();

    // 10 placed legs justify ~31 s of waiting, so the floor governs and all 10 are lost.
    expect(callCount(batches.requeue)).toBe(10);
  });

  // The crossover asserted directly, from both sides: 588 / 0.49 = 1,200 s of drain, and
  // x LOST_FACTOR that is exactly PLACEMENT_PRESUMED_LOST_FLOOR_MS. So 588 is the last
  // count whose verdict is still today's flat 30 minutes.
  it("puts the floor/derived crossover at exactly 588 placed legs", async () => {
    const subject = placedPilingUp(1, 30 * 60_000, 0); // aged exactly to the floor
    const company = placedPilingUp(588, 6 * 60_000, 1); // young, so only the subject is at risk

    const atFloor = makeBatches([], [...subject.entries, ...company.entries.slice(0, 587)]);
    const fillerAtFloor = new BatchFiller({
      batches: atFloor,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys([...subject.keys, ...company.keys.slice(0, 587)]) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      clock: () => NOW_MS,
    });

    await fillerAtFloor.tick();

    // 588 placed -> threshold is exactly 1,800,000 ms, and the comparison is `>=`.
    expect(atFloor.requeue).toHaveBeenCalledWith("b1", 0);
    expect(callCount(atFloor.requeue)).toBe(1);

    // One leg more and the backlog's own drain takes over: 589 / 0.49 x 1.5 = 1,803,061 ms,
    // so the same 30-minute-old leg is no longer convicted.
    const pastFloor = makeBatches([], [...subject.entries, ...company.entries]);
    const fillerPastFloor = new BatchFiller({
      batches: pastFloor,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys([...subject.keys, ...company.keys]) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      clock: () => NOW_MS,
    });

    await fillerPastFloor.tick();

    expect(callCount(pastFloor.requeue)).toBe(0);
  });

  // A real population, not a count: every leg here has an observable piling-up key, and
  // their ages straddle the threshold. The tick must split them exactly at it — not take
  // the whole population, and not spare it.
  it("requeues exactly the placed legs past the threshold when a real piling-up population straddles it", async () => {
    // 1,000 placed: 1,000 / 0.49 = 2,041 s x 1.5 = ~51 min.
    const past = placedPilingUp(400, 60 * 60_000, 0);
    const within = placedPilingUp(600, 40 * 60_000, 1000);
    const batches = makeBatches([], [...past.entries, ...within.entries]);
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys([...past.keys, ...within.keys]) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(callCount(batches.requeue)).toBe(400);
    // ...and they are the OLD cohort (indices 0-399), not an arbitrary 400.
    const requeuedIndices = vi.mocked(batches.requeue).mock.calls.map((call) => call[1] as number);
    expect(Math.max(...requeuedIndices)).toBeLessThan(400);
  });

  // TOTAL DELIVERY STALL. The queued read is strict FIFO (`ORDER BY seq`) and `requeue`
  // never touches `seq`, so a permanently failing row keeps its head position forever. Each
  // failure charges a strike to a TARGET, and once every target is struck out `eligible` is
  // empty for the rest of the tick — headroom only falls and strikes only rise, so nothing
  // can refill it. With a K-node fleet, 3K consecutively-failing head rows stand the whole
  // fleet down, the tick places NOTHING, and the next tick reads the identical rows: the
  // backlog behind them is never even read. Escape was only via the abandoned-batch prune —
  // up to 7 DAYS of stalled delivery for every batch in the shared queue. It is reachable:
  // a cmd with no parseable meta.creationTime/ttl gets `expires_at` NULL, so `sweepExpired`
  // can never retire it and `isExpired` is false, and every node rejects it. The cure is
  // that a failed offer must also cost the ITEM, not only the target.
  it("does not let a POISONED QUEUE HEAD stall the fleet: the healthy rows behind it still get placed", async () => {
    const { batches, items } = makeDrainableBatches(16);
    const poisoned = (index: number): boolean => index < 6; // 3 x a 2-node fleet
    const offers: number[] = [];
    const submitFn = vi.fn<BatchFillerOptions["submitFn"]>(async (_t, cmds) => {
      const index = indexOfOfferedCmd(items, cmds[0]);
      offers.push(index);
      // Every node rejects these, every time — an unretirable leg, not a dead node.
      return poisoned(index) ? { accepted: 0, keys: null } : { accepted: 1, keys: [`rk-${index}`] };
    });
    const filler = new BatchFiller({
      batches,
      targets: () => fleetOf(2),
      mempool: { snapshot: () => emptySnapshot() },
      placements: makePlacements(),
      submitFn,
      clock: () => NOW_MS,
    });

    const placedPerTick: number[] = [];
    for (let tick = 0; tick < 5; tick += 1) {
      const before = callCount(batches.markPlaced);
      await filler.tick();
      placedPerTick.push(callCount(batches.markPlaced) - before);
    }

    // The first four ticks are spent charging item strikes — four rather than three because
    // the boot prune at the end of tick 1 deliberately clears the strike map — and each of
    // them stands both nodes down at row 6. On the fifth the head is skipped as the suspect
    // it is, costing no target a strike, and all ten healthy rows behind it land.
    expect(placedPerTick).toEqual([0, 0, 0, 0, 10]);
    // 6 poisoned rows x one offer per strike-charging tick, and then never again — rather
    // than six offers a tick forever while the queue behind them starves.
    expect(offers.filter((index) => poisoned(index))).toHaveLength(24);
    expect(offers.filter((index) => !poisoned(index))).toHaveLength(10);
  });

  // Waiting time is only ONE of the three requeue conditions. A leg whose node has left the
  // fleet, or that has no target at all, is genuinely STRANDED — nothing about a big
  // backlog makes it more likely to mine, so those two must still fire immediately.
  it("still requeues stranded legs immediately — no target, or a target gone from the fleet — however large the backlog", async () => {
    const noTarget: BatchItem = { index: 0, cmd: undefined, state: "placed", requestKey: "rk-no-target" };
    const goneTarget: BatchItem = { index: 1, cmd: undefined, state: "placed", requestKey: "rk-gone", targetId: "retired-node" };
    const batches = makeBatches([], [
      { batchId: "b1", item: noTarget },
      { batchId: "b1", item: goneTarget },
      ...inertPlacedBacklog(24_998, "node-a"),
    ]);
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      // Placed seconds ago: no waiting-time case to lean on, at any threshold.
      mempool: { snapshot: () => snapshotWithKeys([pilingUpFor("rk-gone", 5_000)]) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(batches.requeue).toHaveBeenCalledWith("b1", 0);
    expect(batches.requeue).toHaveBeenCalledWith("b1", 1);
    expect(callCount(batches.requeue)).toBe(2);
  });

  it("does not re-offer a requeued item to its prior target when another target has headroom, but does when it's the only target available", async () => {
    // Half A: a requeued item (targetId still "node-a" from its prior placement) is
    // queued again. With a second target available, it must land on the OTHER one.
    const requeuedItem: BatchItem = { index: 0, cmd: notExpiredCmd(), state: "queued", targetId: "node-a" };
    const batchesTwoTargets = makeBatches([{ batchId: "b1", chainId: 0, item: requeuedItem }], []);
    const submitTwoTargets = vi.fn<BatchFillerOptions["submitFn"]>(async () => ({ accepted: 1, keys: ["rk1"] }));
    const fillerTwoTargets = new BatchFiller({
      batches: batchesTwoTargets,
      targets: () => [
        { id: "node-a", url: "https://a", pool: "upload" },
        { id: "node-b", url: "https://b", pool: "upload" },
      ],
      mempool: { snapshot: () => emptySnapshot() },
      placements: makePlacements(),
      submitFn: submitTwoTargets,
      clock: () => NOW_MS,
    });

    await fillerTwoTargets.tick();

    expect(submitTwoTargets.mock.calls[0][0]).toMatchObject({ id: "node-b" });

    // Half B: same requeued item, but node-a is the ONLY target left — re-trying it
    // beats not trying at all.
    const requeuedItemAlone: BatchItem = { index: 0, cmd: notExpiredCmd(), state: "queued", targetId: "node-a" };
    const batchesOneTarget = makeBatches([{ batchId: "b2", chainId: 0, item: requeuedItemAlone }], []);
    const submitOneTarget = vi.fn<BatchFillerOptions["submitFn"]>(async () => ({ accepted: 1, keys: ["rk2"] }));
    const fillerOneTarget = new BatchFiller({
      batches: batchesOneTarget,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => emptySnapshot() },
      placements: makePlacements(),
      submitFn: submitOneTarget,
      clock: () => NOW_MS,
    });

    await fillerOneTarget.tick();

    expect(submitOneTarget.mock.calls[0][0]).toMatchObject({ id: "node-a" });
  });

  // ---------------------------------------------------------------------------------
  // REAL HEADROOM (design D5 / announcement item 2). `NODE_MEMPOOL_CAPACITY` minus OUR OWN
  // placed keys is an UPPER BOUND that can be arbitrarily wrong: it is blind to every other
  // client on the node. Being wrong pushes past the real ceiling into a mempool that
  // SILENTLY TRUNCATES the overflow while still returning request keys, so the legs read as
  // placed, never mine, and are indistinguishable from slow ones until their TTL lapses.
  // ---------------------------------------------------------------------------------

  it("offers only as many legs as the NODE's own occupancy leaves room for, not the blind constant", async () => {
    // The node is 90% full and almost none of it is ours: today's figure says ~10,000 free,
    // the node says 1,000. `pending` GROWS with what we place, because we are part of the
    // node's own count — which is exactly why the real reading must not have our keys
    // subtracted from it a second time.
    const { batches, items } = makeDrainableBatches(1500);
    let ours = 0;
    const mempoolStatusFn: StatusFn = vi.fn(async () => ({ pending: 9000 + ours, capacity: 10_000 }));
    const submitFn = vi.fn<BatchFillerOptions["submitFn"]>(async (_t, cmds) => {
      ours += 1;
      return { accepted: 1, keys: [`rk-${indexOfOfferedCmd(items, cmds[0])}`] };
    });
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => emptySnapshot() }, // none of the 9,000 are ours
      placements: makePlacements(),
      submitFn,
      mempoolStatusFn,
      clock: () => NOW_MS,
    });

    for (let tick = 0; tick < 4; tick += 1) await filler.tick();

    // 1,000 free slots, placed 500 at a time, and then NOTHING — not the 1,500 the
    // constant would have authorised, 500 of which the node would have silently dropped.
    expect(submitFn).toHaveBeenCalledTimes(1000);
  });

  // THE FAIL-SAFE LOCK (D5): headroom must never become a hard dependency on a reachable
  // node. `mempoolStatus` returns null on ANY failure or unexpected shape and a bad
  // injection could still throw; both must land on EXACTLY today's figure for that target —
  // the constant minus our own placed keys — never on "no room" and never on "full
  // capacity, place freely".
  it("falls back to today's constant-based figure for a target whose status read fails", async () => {
    const { batches } = makeDrainableBatches(500);
    // node-a: 9,990 of OUR keys, so today's figure is 10. node-c: 9,995, so 5.
    const occupied = [
      ...occupiedMempoolKeys("node-a", "https://a", NODE_MEMPOOL_CAPACITY - 10),
      ...occupiedMempoolKeys("node-c", "https://c", NODE_MEMPOOL_CAPACITY - 5),
    ];
    const mempoolStatusFn: StatusFn = vi.fn(async (target) => {
      if (target.id === "node-a") return null; // the documented "cannot tell you" answer
      if (target.id === "node-c") throw new Error("socket hang up"); // a bad injection
      return { pending: 0, capacity: NODE_MEMPOOL_CAPACITY };
    });
    const submitFn = vi.fn<BatchFillerOptions["submitFn"]>(async () => ({ accepted: 1, keys: ["rk"] }));
    const filler = new BatchFiller({
      batches,
      targets: () => [
        { id: "node-a", url: "https://a", pool: "upload" },
        { id: "node-b", url: "https://b", pool: "upload" },
        { id: "node-c", url: "https://c", pool: "upload" },
      ],
      mempool: { snapshot: () => snapshotWithKeys(occupied) },
      placements: makePlacements(),
      submitFn,
      mempoolStatusFn,
      clock: () => NOW_MS,
    });

    await filler.tick();

    const offers = offersPerTarget(submitFn);
    // Exactly today's behaviour on both unanswered targets — not a share of the 500.
    expect(offers.get("node-a")).toBe(10);
    expect(offers.get("node-c")).toBe(5);
    expect(offers.get("node-b")).toBe(485);
  });

  // THE BUDGET (R3). The filler routinely holds 25,000 placed legs. Asking the node about
  // every placed key would be ceil(25,000/100) = 250 extra requests every 15 seconds —
  // worse than the bug being fixed. One GET per TARGET per tick, and nothing else.
  it("asks each target for its status exactly ONCE per tick, whatever the backlog", async () => {
    const { batches } = makeDrainableBatches(5000);
    const mempoolStatusFn = statusOf(0);
    const submitFn = vi.fn<BatchFillerOptions["submitFn"]>(async () => ({ accepted: 1, keys: ["rk"] }));
    const filler = new BatchFiller({
      batches,
      targets: () => fleetOf(6),
      mempool: { snapshot: () => emptySnapshot() },
      placements: makePlacements(),
      submitFn,
      mempoolStatusFn,
      clock: () => NOW_MS,
    });

    await filler.tick();

    // 6, the number of SLOTS — not 50 (a request per 100 queued keys), not 500 (one per
    // placed leg), and not 6 x anything.
    expect(mempoolStatusFn).toHaveBeenCalledTimes(6);
    expect(askedTargets(mempoolStatusFn).sort()).toEqual(["node-0", "node-1", "node-2", "node-3", "node-4", "node-5"]);
    expect(submitFn).toHaveBeenCalledTimes(MAX_PLACEMENTS_PER_TICK);
  });

  it("offers nothing at all to a node reporting itself at or past capacity", async () => {
    const { batches } = makeDrainableBatches(10);
    const mempoolStatusFn: StatusFn = vi.fn(async (target) =>
      target.id === "over-node"
        ? { pending: 10_500, capacity: 10_000 } // past its own ceiling: 0 free, NOT -500
        : { pending: 0, capacity: 10_000 },
    );
    const submitFn = vi.fn<BatchFillerOptions["submitFn"]>(async () => ({ accepted: 1, keys: ["rk"] }));
    const filler = new BatchFiller({
      batches,
      targets: () => [
        { id: "over-node", url: "https://over", pool: "upload" },
        { id: "spare-node", url: "https://spare", pool: "upload" },
      ],
      mempool: { snapshot: () => emptySnapshot() }, // none of its load is ours
      placements: makePlacements(),
      submitFn,
      mempoolStatusFn,
      clock: () => NOW_MS,
    });

    await filler.tick();

    const offers = offersPerTarget(submitFn);
    expect(offers.get("over-node")).toBeUndefined();
    expect(offers.get("spare-node")).toBe(10);
  });

  // ---------------------------------------------------------------------------------
  // A READING IS ABOUT ONE CHAIN. `mempool/status` names a chain in its path, so a reading
  // is a statement about THAT chain's mempool on that node — chainweb keeps one mempool per
  // chain, each with its own `maxNumPending`. The queued read spans chains (it orders by
  // `seq` across all batches and carries each row's own `chain_id`), so the chain a tick can
  // afford to ask about is just the one at the FIFO head. Applying that one answer to legs
  // of EVERY chain turns another client's busy chain-0 mempool into a fleet-wide placement
  // stall: the head row's chain is re-read the same way every tick, so nothing for any other
  // chain is ever placed again.
  // ---------------------------------------------------------------------------------

  // THE HEADLINE. A node full on CHAIN 0 (with other clients' transactions — none of it
  // ours) must not stop a chain-5 backlog being delivered.
  it("still places legs of other chains when the node reports chain 0 FULL", async () => {
    // FIFO head is chain 0, so chain 0 is the chain the one status GET can be spent on.
    const { batches } = makeDrainableBatches(10, "b1", (index) => (index < 5 ? 0 : 5));
    const mempoolStatusFn: StatusFn = vi.fn(async () => ({ pending: 10_000, capacity: 10_000 }));
    const submitFn = vi.fn<BatchFillerOptions["submitFn"]>(async () => ({ accepted: 1, keys: ["rk"] }));
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => emptySnapshot() }, // none of the 10,000 is ours
      placements: makePlacements(),
      submitFn,
      mempoolStatusFn,
      clock: () => NOW_MS,
    });

    await filler.tick();

    const perChain = offersPerChain(submitFn);
    // The reading applies to the chain it was read for: chain 0 has no room, so no chain-0
    // leg is offered...
    expect(perChain.get(0)).toBeUndefined();
    // ...and every chain-5 leg still goes, on exactly today's constant-based figure.
    expect(perChain.get(5)).toBe(5);
    // Only chain 0 was ever asked about — the budget is unchanged, not widened to ten chains.
    expect(vi.mocked(mempoolStatusFn).mock.calls.map((call) => call[1])).toEqual([0]);
  });

  // ...and the reading must still BIND its own chain, which is the whole point of reading it.
  it("still bounds placement for legs of the chain the reading was read for", async () => {
    // 150 legs on chain 0 behind the head, then 10 on chain 5. The node says chain 0 has
    // 100 free slots; today's blind figure would have offered all 150.
    const { batches } = makeDrainableBatches(160, "b1", (index) => (index < 150 ? 0 : 5));
    const mempoolStatusFn: StatusFn = vi.fn(async () => ({ pending: 9_900, capacity: 10_000 }));
    const submitFn = vi.fn<BatchFillerOptions["submitFn"]>(async () => ({ accepted: 1, keys: ["rk"] }));
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => emptySnapshot() },
      placements: makePlacements(),
      submitFn,
      mempoolStatusFn,
      clock: () => NOW_MS,
    });

    await filler.tick();

    const perChain = offersPerChain(submitFn);
    expect(perChain.get(0)).toBe(100);
    expect(perChain.get(5)).toBe(10);
  });

  // THE BUDGET, again (R3): making the reading chain-aware must not buy it with requests.
  // Ten chains x six targets would be 60 GETs a tick against a fleet whose request count
  // this whole adoption promised not to raise.
  it("asks each target for its status exactly ONCE per tick even when the queue spans chains", async () => {
    const { batches } = makeDrainableBatches(300, "b1", (index) => [0, 5, 9][index % 3]!);
    const mempoolStatusFn = statusOf(0);
    const submitFn = vi.fn<BatchFillerOptions["submitFn"]>(async () => ({ accepted: 1, keys: ["rk"] }));
    const filler = new BatchFiller({
      batches,
      targets: () => fleetOf(6),
      mempool: { snapshot: () => emptySnapshot() },
      placements: makePlacements(),
      submitFn,
      mempoolStatusFn,
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(mempoolStatusFn).toHaveBeenCalledTimes(6);
    expect(askedTargets(mempoolStatusFn).sort()).toEqual(["node-0", "node-1", "node-2", "node-3", "node-4", "node-5"]);
    // One chain — the FIFO head's — not one request per chain present in the queue.
    expect(new Set(vi.mocked(mempoolStatusFn).mock.calls.map((call) => call[1]))).toEqual(new Set([0]));
    // All three chains still got delivered.
    expect([...offersPerChain(submitFn).keys()].sort()).toEqual([0, 5, 9]);
  });

  // ---------------------------------------------------------------------------------
  // DETERMINISTIC REJECTIONS (announcement item 6). Chainweb v3.3.0-stoa1 moved /send
  // rejections from a bare 500 to a 400 carrying the reason, and a 500 now means a real
  // node problem; `submitToTarget` derives `retryable` from that STATUS. The filler used to
  // treat every non-success identically — one target strike, item left queued, retried — so
  // a transaction that will NEVER be accepted cost three offers an hour, forever.
  // ---------------------------------------------------------------------------------

  /** Offer counts over five ticks of a four-leg batch whose HEAD always comes back with
   * `badResult`, on a one-node fleet. The head is the interesting row: the queued read is
   * strict FIFO, so it is re-read first every tick for as long as it stays queued. */
  async function fiveTicksWithPoisonedHead(
    badResult: TargetSubmitResult,
  ): Promise<{ head: number; others: number; placed: number; mined: number }> {
    const { batches, items } = makeDrainableBatches(4);
    const offered: number[] = [];
    const submitFn = vi.fn<BatchFillerOptions["submitFn"]>(async (_t, cmds) => {
      const index = indexOfOfferedCmd(items, cmds[0]);
      offered.push(index);
      return index === 0 ? badResult : { accepted: 1, keys: [`rk-${index}`] };
    });
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "only-node", url: "https://only", pool: "upload" }],
      mempool: { snapshot: () => emptySnapshot() },
      placements: makePlacements(),
      submitFn,
      clock: () => NOW_MS,
    });

    for (let tick = 0; tick < 5; tick += 1) await filler.tick();

    return {
      head: offered.filter((index) => index === 0).length,
      others: offered.filter((index) => index !== 0).length,
      placed: callCount(batches.markPlaced),
      // `markMined` DELETEs the row and its signed command — so for a rejection it is the
      // number that says whether a leg was destroyed or merely stopped.
      mined: callCount(batches.markMined),
    };
  }

  it("stops offering an item the node DETERMINISTICALLY refused, instead of spending three attempts on it", async () => {
    const { head, others, placed } = await fiveTicksWithPoisonedHead({
      accepted: 0,
      keys: null,
      failure: "status 400: Validation failed: insufficient gas price",
      status: 400,
      retryable: false,
    });

    // Two offers, not four: the strikes are exhausted in ONE go, and the second offer is
    // only there because the boot prune at the end of tick 1 deliberately clears the strike
    // map (the designed hourly retry cadence — the row is deferred, never abandoned).
    expect(head).toBe(2);
    // ...and the rest of the batch flowed on the very first tick regardless.
    expect(others).toBe(3);
    expect(placed).toBe(3);
  });

  // A GUESSED "already on chain" WORDING MAY NEVER DESTROY A ROW. `markMined` runs
  // `DELETE FROM batch_items` and increments `mined_count`: the row, its signed command and
  // the caller's ability to ever learn the truth all go with it. Four of the five wordings
  // that could set the strong flag are labelled GUESS in their own source, and the trigger
  // is routine — a requeued leg re-offered to the node that still holds it in its MEMPOOL
  // (which `pool = preferred.length > 0 ? preferred : eligible` does whenever it is the only
  // eligible target) answers `400 duplicate transaction`. On a guess the leg is therefore
  // STOPPED, not buried: the row stays queued, `sweepExpired` adjudicates it honestly as
  // `expired-undelivered` when its TTL lapses, and the caller re-signs work that may have
  // landed. The asymmetry is the whole point — a false "mined" is a silent, unrecoverable
  // loss, a false "expired-undelivered" is waste. Wasteful beats silent.
  it("never marks a leg MINED on a GUESSED already-on-chain wording — it stops offering it", async () => {
    const { head, others, placed, mined } = await fiveTicksWithPoisonedHead({
      accepted: 0,
      keys: null,
      failure: "status 400: Validation failed: duplicate transaction (already in mempool)",
      status: 400,
      retryable: false,
      possiblyAlreadyOnChain: true,
    });

    // NOTHING was deleted on a guess.
    expect(mined).toBe(0);
    // Two offers, exactly as any other deterministic 4xx: strikes exhausted in one go, plus
    // the one the boot prune's strike-map clear deliberately allows.
    expect(head).toBe(2);
    expect(others).toBe(3);
    expect(placed).toBe(3);
  });

  // ...and the GUESS flag has to carry that on its own, not ride on `retryable: false`
  // happening to be set alongside it. The flag is the node's own adjudication of these
  // exact bytes; if a future wording reaches us on a path that leaves `retryable` unset,
  // a possibly-mined leg must still not be offered three more times.
  it("exhausts an item's strikes on a GUESSED wording even when `retryable` is absent", async () => {
    const { head, mined } = await fiveTicksWithPoisonedHead({
      accepted: 0,
      keys: null,
      failure: "status 400: Validation failed: duplicate transaction",
      status: 400,
      possiblyAlreadyOnChain: true,
    });

    expect(mined).toBe(0);
    expect(head).toBe(2);
  });

  // REGRESSION LOCK. A 5xx is "a real node problem" in 3.3.0 — transient, and the same
  // bytes may well be accepted next tick. It must keep costing exactly three attempts.
  it("keeps today's three-attempt behaviour for a RETRYABLE (5xx) rejection", async () => {
    const { head, others } = await fiveTicksWithPoisonedHead({
      accepted: 0,
      keys: null,
      failure: "status 503: service unavailable",
      status: 503,
      retryable: true,
    });

    expect(head).toBe(4);
    expect(others).toBe(3);
  });

  // REGRESSION LOCK. ABSENT means "not classified" (the malformed-2xx path wave 1 left
  // untouched), NOT "non-retryable". Reading absence as a deterministic refusal would
  // silently stop re-offering legs no node has ever actually adjudicated.
  it("keeps today's three-attempt behaviour when `retryable` is absent", async () => {
    const { head, others } = await fiveTicksWithPoisonedHead({
      accepted: 0,
      keys: null,
      failure: "invalid response shape",
    });

    expect(head).toBe(4);
    expect(others).toBe(3);
  });

  // The TARGET accounting is untouched on this path, and that is the point: a node that
  // adjudicates one leg's bytes and refuses them has told us nothing about its health.
  // Standing it down over that would be the self-inflicted outage the consecutive-strike
  // design already exists to prevent.
  it("keeps using a target for the rest of the batch after it deterministically refuses one leg", async () => {
    const { batches, items } = makeDrainableBatches(4);
    const offered: number[] = [];
    const submitFn = vi.fn<BatchFillerOptions["submitFn"]>(async (_t, cmds) => {
      const index = indexOfOfferedCmd(items, cmds[0]);
      offered.push(index);
      return index === 0
        ? { accepted: 0, keys: null, failure: "status 400: bad signature", status: 400, retryable: false }
        : { accepted: 1, keys: [`rk-${index}`] };
    });
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "only-node", url: "https://only", pool: "upload" }],
      mempool: { snapshot: () => emptySnapshot() },
      placements: makePlacements(),
      submitFn,
      clock: () => NOW_MS,
    });

    await filler.tick();

    // Every remaining leg still offered, to the SAME node, within the same tick.
    expect(offered).toEqual([0, 1, 2, 3]);
    expect(offersPerTarget(submitFn).get("only-node")).toBe(4);
    expect(callCount(batches.markPlaced)).toBe(3);
  });

  // ---------------------------------------------------------------------------------
  // CONVICTION CONFIRMED BY THE NODE (design D4 / announcement item 1). The derived time
  // threshold has been rewritten three times and one version convicted 10,000 healthy legs
  // in a single tick, because every number in it stands in for a question only the node can
  // answer. `POST mempool/member` is that question — asked ONLY about legs the threshold
  // has ALREADY convicted, so the extra requests are bounded by the number of CONVICTIONS
  // and never by the backlog. The heuristic proposes; the node confirms.
  // ---------------------------------------------------------------------------------

  /** The arguments of one `mempoolMemberFn` call. */
  function memberCall(fn: MemberFn, nth: number): { keys: string[]; targetId: string; chainId: number } {
    const call = vi.mocked(fn).mock.calls[nth]!;
    return { keys: call[0], targetId: call[1].id, chainId: call[2] };
  }

  // THE HEADLINE. A leg the node is still HOLDING is healthy and the threshold was simply
  // wrong about it. Requeueing it re-offers a transaction a node already has — a duplicate
  // in a second mempool, round trips stolen from the legs that really are undelivered, and
  // at cohort scale exactly the re-offering signature that OOM-killed a partner's node.
  it("does NOT requeue a leg past the threshold that the node reports it is still holding", async () => {
    const subject = placedPilingUp(1, 45 * 60_000, 0); // 1 placed, so the 30-min floor governs
    const batches = makeBatches([], subject.entries);
    const mempoolMemberFn = memberAll("pending");
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(subject.keys) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      mempoolMemberFn,
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(callCount(batches.requeue)).toBe(0);
    // Asked once, about that one key, of the node that HOLDS it, on the BATCH's own chain.
    expect(mempoolMemberFn).toHaveBeenCalledTimes(1);
    expect(memberCall(mempoolMemberFn, 0)).toEqual({
      keys: ["rk-placed-0"],
      targetId: "node-a",
      chainId: BATCH_CHAIN_ID,
    });
  });

  // `unknown` explicitly INCLUDES "already in a block" and "no room", so it is not evidence
  // of loss and must never be read as confirmation — it falls back to the threshold verdict,
  // which is today's behaviour exactly.
  it("requeues a leg past the threshold the node reports as `unknown`, exactly as today", async () => {
    const subject = placedPilingUp(1, 45 * 60_000, 0);
    const batches = makeBatches([], subject.entries);
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(subject.keys) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      mempoolMemberFn: memberAll("unknown"),
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(batches.requeue).toHaveBeenCalledWith("b1", 0);
    expect(callCount(batches.requeue)).toBe(1);
  });

  // `badlisted` means that node DROPPED it after it failed while the node was building a
  // block, and will refuse it for up to 2 days. Re-offering it to the same node is
  // guaranteed waste for two days, so the existing "prefer a target other than the item's
  // own prior one" rule has to be what carries it — which it is, because `requeue` keeps
  // `target_id` on the row.
  it("requeues a BADLISTED leg and offers it to a DIFFERENT node", async () => {
    const { batches, items } = makeDrainableBatches(1);
    let attempt = 0;
    // A FRESH request key per placement, like a real node: the second placement of the same
    // leg is a different transaction in a different mempool.
    const submitFn = vi.fn<BatchFillerOptions["submitFn"]>(async (_t, cmds) => {
      attempt += 1;
      return { accepted: 1, keys: [`rk-${indexOfOfferedCmd(items, cmds[0])}-${attempt}`] };
    });
    let keysNow: MempoolKeyView[] = [];
    const filler = new BatchFiller({
      batches,
      targets: () => fleetOf(2),
      mempool: { snapshot: () => snapshotWithKeys(keysNow) },
      placements: makePlacements(),
      submitFn,
      mempoolMemberFn: memberAll("badlisted"),
      clock: () => NOW_MS,
    });

    await filler.tick(); // lands on node-0
    expect(offersPerTarget(submitFn).get("node-0")).toBe(1);

    // Now that node reports it piling-up well past the floor, and badlisted when asked.
    keysNow = [{ ...pilingUpFor(items[0]!.requestKey!, 45 * 60_000), targetId: "node-0" }];
    await filler.tick(); // convicted, confirmed dropped, requeued
    expect(callCount(batches.requeue)).toBe(1);

    await filler.tick(); // re-offered — and NOT to the node that badlisted it
    expect(submitFn).toHaveBeenCalledTimes(2);
    expect(offersPerTarget(submitFn).get("node-1")).toBe(1);
  });

  // The client THROWS when the whole request fails, deliberately: an empty map would make
  // "the node did not answer" identical to "the node is not holding these", and those demand
  // opposite actions. On silence we make NO membership-based decision for that chunk and
  // re-offer NOTHING this tick — the design's own instruction. A genuinely lost leg waits
  // one more 15s tick and is reconsidered then (its age only grows, so the conviction is
  // sticky); re-offering on silence would duplicate healthy legs into a second mempool at up
  // to the per-tick bound, which is the failure that actually killed a node.
  it("requeues nothing from a chunk the node could not answer, and does not crash the tick", async () => {
    const subject = placedPilingUp(3, 45 * 60_000, 0);
    const batches = makeBatches([], subject.entries);
    const mempoolMemberFn: MemberFn = vi.fn(async () => {
      throw new Error("all sources failed");
    });
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(subject.keys) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      mempoolMemberFn,
      clock: () => NOW_MS,
    });

    await expect(filler.tick()).resolves.toBeUndefined();

    expect(mempoolMemberFn).toHaveBeenCalledTimes(1);
    expect(callCount(batches.requeue)).toBe(0);
  });

  // THE AMNESTY IS BOUNDED, because the node that cannot answer is the SUSPECT itself.
  // `mempoolMemberFn` is wired per-target, so the only host that can answer "are you
  // holding this key" is the very node the leg is stranded on. A target that is `enabled`
  // but unreachable — power cut, OOM-killed, firewalled — stays in `targets()` for as long
  // as the operator leaves it there (`resolveBroadcastTargets` filters on `enabled`, never
  // on reachability), so the STRANDED branch never fires either. Permanent amnesty then
  // means: convicted every tick, query throws every tick, requeue never called, the row
  // stays `placed` where `sweepExpired` does not look, and the caller polling batch status
  // is told `placed` until the 7-day abandoned prune deletes the batch. The transaction is
  // lost in silence — strictly WORSE than before the endpoint existed, where the threshold
  // alone would have re-offered it to a healthy node. A pre-3.3.0 node answering 404 on
  // /mempool/member produces the identical loop, deterministically.
  it("eventually requeues a convicted leg from a node that NEVER answers the membership query", async () => {
    const subject = placedPilingUp(1, 45 * 60_000, 0);
    const batches = makeBatches([], subject.entries);
    const mempoolMemberFn: MemberFn = vi.fn(async () => {
      throw new Error("all sources failed");
    });
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(subject.keys) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      mempoolMemberFn,
      clock: () => NOW_MS,
    });

    // Grace, for the blip the throw might be...
    await filler.tick();
    expect(callCount(batches.requeue)).toBe(0);
    await filler.tick();
    expect(callCount(batches.requeue)).toBe(0);

    // ...and then today's behaviour, which is the behaviour the endpoint REPLACES: the
    // threshold's own verdict stands and the leg goes back in the queue for a live node.
    await filler.tick();
    expect(batches.requeue).toHaveBeenCalledWith("b1", 0);
    expect(callCount(batches.requeue)).toBe(1);
  });

  it("charges the silent tick even when convictions EXCEED the per-tick query budget", async () => {
    // The budget guard used to `return` out of the whole method, which skipped the
    // bookkeeping that runs after the loop — so a silent target holding more than
    // MAX_MEMBER_QUERIES_PER_TICK x 100 convictions never had its run counter written,
    // recomputed it as 0 + 1 = 1 every tick, and was spared FOREVER. That is exactly the
    // permanent amnesty the bound was added to close, one regime further up, and it is
    // the regime the bound exists for: the docblock says a cohort crossing the threshold
    // together can be thousands of legs.
    // Derived, not hardcoded: with a literal 100 here, re-deriving the operator's chunk
    // figure (MAX_KEYS_PER_POLL) would make this test stop producing more chunks than
    // the budget allows -- it would go green against the OLD code too and pin nothing.
    const COUNT = MAX_MEMBER_QUERIES_PER_TICK * MAX_KEYS_PER_POLL + 1;
    const subject = placedPilingUp(COUNT, 45 * 60_000, 0);
    const batches = makeBatches([], subject.entries);
    const mempoolMemberFn: MemberFn = vi.fn(async () => {
      throw new Error("all sources failed");
    });
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(subject.keys) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      mempoolMemberFn,
      clock: () => NOW_MS,
    });

    // Index 0 is in the FIRST chunk, so it is one of the legs the budget does reach and
    // the amnesty does spare. (The overflow past the budget keeps the threshold's verdict
    // and is requeued every tick, which is today's behaviour and not what this pins.)
    await filler.tick();
    // The break must actually have fired, or this test is not in the >budget regime at all.
    expect(callCount(mempoolMemberFn)).toBe(MAX_MEMBER_QUERIES_PER_TICK);
    await filler.tick();
    expect(batches.requeue).not.toHaveBeenCalledWith("b1", 0);

    // Third consecutive silence: the grace is spent and the threshold's verdict stands
    // for the spared cohort too. Before the fix this never arrived, at any tick count.
    await filler.tick();
    expect(batches.requeue).toHaveBeenCalledWith("b1", 0);
  });

  it("charges the silent tick when a target ANSWERS one chunk and goes silent on another", async () => {
    // The amnesty was keyed on "this target answered at all", so a target that answered
    // chunk 1 and timed out on chunk 2 had its run counter DELETED every tick — the
    // thrown chunk's legs were spared forever, which is the permanent amnesty one axis
    // over from the one the labelled break closed. A node under memory pressure answering
    // some requests and timing out others is exactly the shape this was written for.
    const COUNT = MAX_KEYS_PER_POLL * 2;
    const subject = placedPilingUp(COUNT, 45 * 60_000, 0);
    const batches = makeBatches([], subject.entries);
    let call = 0;
    const mempoolMemberFn: MemberFn = vi.fn(async (keys: string[]) => {
      // First chunk answers (and spares its legs legitimately); second chunk times out.
      if (call++ % 2 === 0) return new Map(keys.map((k) => [k, "pending" as const]));
      throw new Error("timed out");
    });
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(subject.keys) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      mempoolMemberFn,
      clock: () => NOW_MS,
    });

    // A leg in the SILENT chunk. Grace covers it for two ticks...
    const silentLeg = COUNT - 1;
    await filler.tick();
    await filler.tick();
    expect(batches.requeue).not.toHaveBeenCalledWith("b1", silentLeg);

    // ...and then the run reaches its bound, even though the target answered every tick.
    await filler.tick();
    expect(batches.requeue).toHaveBeenCalledWith("b1", silentLeg);
    // The ANSWERED chunk's legs are still spared: the node said it is holding them.
    expect(batches.requeue).not.toHaveBeenCalledWith("b1", 0);
  });

  // ...and the transient blip the amnesty exists for must survive it. One failed query is
  // not evidence of anything: re-offering on it duplicates a healthy leg into a second
  // mempool, which at cohort scale is the re-offering signature that killed a node.
  it("does NOT requeue when one membership query fails and the next answers `pending`", async () => {
    const subject = placedPilingUp(1, 45 * 60_000, 0);
    const batches = makeBatches([], subject.entries);
    let calls = 0;
    const mempoolMemberFn: MemberFn = vi.fn(async (requestKeys: string[]) => {
      calls += 1;
      if (calls === 1) throw new Error("socket hang up");
      return new Map(requestKeys.map((k) => [k, "pending" as MempoolMembership]));
    });
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(subject.keys) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      mempoolMemberFn,
      clock: () => NOW_MS,
    });

    await filler.tick();
    await filler.tick();

    expect(callCount(batches.requeue)).toBe(0);
  });

  // The count is CONSECUTIVE, like every other strike counter here: a node that answers has
  // proved it answers, so the silence before that answer cannot be banked against it. Were
  // it cumulative, a node with one bad tick an hour would eventually have every convicted
  // leg requeued out from under it on the strength of failures months apart.
  it("resets the membership-silence count on any answered query", async () => {
    const subject = placedPilingUp(1, 45 * 60_000, 0);
    const batches = makeBatches([], subject.entries);
    // throw, throw, ANSWER, then silent for good — never three in a row until the answer
    // is five ticks behind.
    const script = [true, true, false];
    let calls = 0;
    const mempoolMemberFn: MemberFn = vi.fn(async (requestKeys: string[]) => {
      const silent = script[calls] ?? true;
      calls += 1;
      if (silent) throw new Error("all sources failed");
      return new Map(requestKeys.map((k) => [k, "pending" as MempoolMembership]));
    });
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(subject.keys) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      mempoolMemberFn,
      clock: () => NOW_MS,
    });

    for (let tick = 0; tick < 5; tick += 1) await filler.tick();
    expect(callCount(batches.requeue)).toBe(0);

    // The sixth query is the third consecutive silence since the answer, so now it stands.
    await filler.tick();
    expect(callCount(batches.requeue)).toBe(1);
  });

  // -----------------------------------------------------------------------------------
  // THE SILENCE RUN IS COUNTED PER LEG. The run used to be counted per TARGET, and three
  // separate review passes each found the same HIGH by a different route: no bound at all,
  // a budget guard that skipped the bookkeeping after the loop, and a target sitting in
  // both the answered and the silent set. Every fix was correct; the shape was the problem.
  // The invariant -- "no leg is spared for silence more than MEMBER_QUERY_SILENT_TICKS
  // consecutive ticks" -- was EMERGENT from per-target counters plus two reconciliation
  // loops plus a budget guard, so each new code path was a fresh chance to bypass it and
  // the consequence was identical every time: a convicted leg spared forever, left
  // `placed` where `sweepExpired` never looks, lost in silence until the 7-day prune while
  // the caller is told `placed`. Counting on the LEG makes the spare and the count the
  // same two lines, so nothing -- budget guard, early return, loop restructure, set
  // membership -- can separate them. These tests pin the invariant from the outside.
  // -----------------------------------------------------------------------------------

  // THE HEADLINE GUARD, and the one thing the cap must never touch. `pending` means the
  // node says it IS holding the transaction, so sparing it is correct every tick,
  // indefinitely: requeueing it duplicates a healthy leg into a second mempool, which at
  // cohort scale is the re-offering signature that OOM-killed a partner's node. A cap on
  // `pending` spares would delete this endpoint's entire reason to exist. Only SILENCE is
  // capped, because only silence is the absence of an answer.
  it("spares a leg the node answers `pending` for INDEFINITELY, far past the silence cap", async () => {
    const subject = placedPilingUp(1, 45 * 60_000, 0);
    const batches = makeBatches([], subject.entries);
    const mempoolMemberFn = memberAll("pending");
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(subject.keys) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      mempoolMemberFn,
      clock: () => NOW_MS,
    });

    const TICKS = 10; // >> MEMBER_QUERY_SILENT_TICKS, by more than a factor of three
    for (let tick = 0; tick < TICKS; tick += 1) await filler.tick();

    // The node really was asked every tick — otherwise this proves nothing about spares.
    expect(callCount(mempoolMemberFn)).toBe(TICKS);
    expect(callCount(batches.requeue)).toBe(0);
  });

  // The finding-3 shape, which must stay fixed: a node under memory pressure answers some
  // requests and times out others. Routed by KEY rather than by call parity, so the pin
  // does not depend on how many times or in what order a tick happens to ask.
  it("requeues the leg whose OWN chunk has been silent three ticks running, while the target answers its other chunk throughout", async () => {
    const COUNT = MAX_KEYS_PER_POLL * 2; // two chunks, one target, one chain
    const subject = placedPilingUp(COUNT, 45 * 60_000, 0);
    const answeredKey = subject.keys[0]!.requestKey;
    const batches = makeBatches([], subject.entries);
    const mempoolMemberFn: MemberFn = vi.fn(async (keys: string[]) => {
      if (!keys.includes(answeredKey)) throw new Error("timed out");
      return new Map(keys.map((k) => [k, "pending" as MempoolMembership]));
    });
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(subject.keys) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      mempoolMemberFn,
      clock: () => NOW_MS,
    });

    const silentLeg = COUNT - 1;
    await filler.tick();
    await filler.tick();
    expect(batches.requeue).not.toHaveBeenCalledWith("b1", silentLeg);

    // Third consecutive silence about THIS leg: the threshold's own verdict stands, which
    // is the behaviour the endpoint replaces rather than a new failure mode.
    await filler.tick();
    expect(batches.requeue).toHaveBeenCalledWith("b1", silentLeg);
    // The answered chunk's legs are untouched: the node said it is holding them.
    expect(batches.requeue).not.toHaveBeenCalledWith("b1", 0);
  });

  // The per-target count's real cost, in the regime the bound exists for. A node that is
  // silent about a DIFFERENT chunk each tick never answers "yes" about everything, but no
  // single leg has gone unanswered twice running — and it is legs, not nodes, that get
  // requeued. Per-target counting banked those unrelated silences into one shared run and
  // requeued a leg the node had answered `pending` about in the very previous tick.
  it("does NOT requeue any leg when the target's silence ROTATES between its chunks, so no leg is ever silent twice running", async () => {
    const COUNT = MAX_KEYS_PER_POLL * 2;
    const subject = placedPilingUp(COUNT, 45 * 60_000, 0);
    const firstChunkKey = subject.keys[0]!.requestKey;
    const batches = makeBatches([], subject.entries);
    let call = 0;
    let silences = 0;
    const mempoolMemberFn: MemberFn = vi.fn(async (keys: string[]) => {
      const tickIndex = Math.floor(call / 2); // exactly two chunks are asked per tick
      call += 1;
      const isFirstChunk = keys.includes(firstChunkKey);
      if (isFirstChunk === (tickIndex % 2 === 0)) {
        silences += 1;
        throw new Error("timed out");
      }
      return new Map(keys.map((k) => [k, "pending" as MempoolMembership]));
    });
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(subject.keys) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      mempoolMemberFn,
      clock: () => NOW_MS,
    });

    const TICKS = 6;
    for (let tick = 0; tick < TICKS; tick += 1) await filler.tick();

    // The target was silent about something on EVERY one of those ticks — a per-target run
    // of six, double the bound — so this is squarely in the regime the bound governs.
    expect(silences).toBe(TICKS);
    expect(callCount(batches.requeue)).toBe(0);
  });

  // CONSECUTIVE, not cumulative, on the leg's own axis: an answer about THIS leg wipes its
  // run rather than pausing it, because a node that answered about it has proved it
  // answers about it. Were it cumulative, a leg on a node with one bad tick an hour would
  // eventually be requeued out from under a healthy mempool on the strength of failures
  // hours apart.
  it("does not requeue a leg silent twice, answered, then silent twice again — the run is consecutive, not cumulative", async () => {
    const COUNT = MAX_KEYS_PER_POLL * 2;
    const subject = placedPilingUp(COUNT, 45 * 60_000, 0);
    const answeredKey = subject.keys[0]!.requestKey;
    const batches = makeBatches([], subject.entries);
    // The first chunk answers throughout; the second — the subject leg's — runs this
    // script, so the leg's own run is broken by its own chunk's answer.
    const script = [true, true, false, true, true];
    let subjectCalls = 0;
    const mempoolMemberFn: MemberFn = vi.fn(async (keys: string[]) => {
      if (!keys.includes(answeredKey)) {
        const silent = script[subjectCalls] ?? true;
        subjectCalls += 1;
        if (silent) throw new Error("timed out");
      }
      return new Map(keys.map((k) => [k, "pending" as MempoolMembership]));
    });
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(subject.keys) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      mempoolMemberFn,
      clock: () => NOW_MS,
    });

    for (let tick = 0; tick < script.length; tick += 1) await filler.tick();

    expect(subjectCalls).toBe(script.length); // the whole script really ran
    expect(callCount(batches.requeue)).toBe(0);
  });

  // The finding-2 shape, which must stay fixed. A cohort crossing the threshold together
  // is thousands of legs, so the per-tick query budget genuinely runs out mid-cohort —
  // and the budget guard used to `return` out of the method, skipping the bookkeeping
  // that ran after the loop, so the run counter was never written and the whole cohort
  // was spared FOREVER. Now the charge is the spare, in the same two lines, so no exit
  // can step over it.
  it("keeps the threshold's verdict for convictions the query BUDGET never reached, while a leg inside the budget still reaches its cap", async () => {
    // Derived, not hardcoded: re-deriving the operator's chunk figure must not quietly
    // take this fixture out of the >budget regime it exists to exercise.
    const COUNT = MAX_MEMBER_QUERIES_PER_TICK * MAX_KEYS_PER_POLL + 1;
    const subject = placedPilingUp(COUNT, 45 * 60_000, 0);
    const batches = makeBatches([], subject.entries);
    const mempoolMemberFn: MemberFn = vi.fn(async () => {
      throw new Error("all sources failed");
    });
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(subject.keys) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      mempoolMemberFn,
      clock: () => NOW_MS,
    });

    const beyondBudget = COUNT - 1; // the one leg in the chunk the budget never funds

    await filler.tick();
    // The budget really was exhausted, or this fixture is not in the regime at all.
    expect(callCount(mempoolMemberFn)).toBe(MAX_MEMBER_QUERIES_PER_TICK);
    // Nothing was ASKED about it, so there is no silence to respect: today's threshold
    // verdict stands from the very first tick, which is the pre-endpoint behaviour.
    expect(batches.requeue).toHaveBeenCalledWith("b1", beyondBudget);
    // A leg the budget did reach is graced instead...
    expect(batches.requeue).not.toHaveBeenCalledWith("b1", 0);
    await filler.tick();
    expect(batches.requeue).not.toHaveBeenCalledWith("b1", 0);
    // ...and its grace is spent on the third consecutive silence, budget or no budget.
    await filler.tick();
    expect(batches.requeue).toHaveBeenCalledWith("b1", 0);
  });

  // A map keyed by LEG is a map keyed by something unbounded — every leg the fleet has
  // ever held — where the per-target one was bounded by the fleet size. So the bound is
  // explicit: an entry survives only while its leg is still CONVICTED, and the pass drops
  // every other key each time it runs. A leg that has been mined, requeued or swept can
  // never be convicted under that key again, so keeping its run would be a leak.
  it("keeps the per-leg silence map bounded: a run survives only while its leg is still convicted", async () => {
    const COUNT = MAX_KEYS_PER_POLL * 2;
    const subject = placedPilingUp(COUNT, 45 * 60_000, 0);
    const batches = makeBatches([], subject.entries);
    let snapshotKeys = subject.keys;
    const mempoolMemberFn: MemberFn = vi.fn(async () => {
      throw new Error("all sources failed");
    });
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(snapshotKeys) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      mempoolMemberFn,
      clock: () => NOW_MS,
    });
    const runs = (filler as unknown as { memberQuerySilentTicks: Map<string, number> })
      .memberQuerySilentTicks;

    await filler.tick();
    expect(runs.size).toBe(COUNT); // one run per LEG, not one per target

    // Every leg but the first leaves `placed` — mined, requeued, swept. Their runs leave
    // with them rather than sitting in the map until the process restarts.
    vi.mocked(batches.allPlacedAcrossBatches).mockReturnValue([subject.entries[0]!]);
    await filler.tick();
    expect(runs.size).toBe(1);
    expect([...runs.keys()]).toEqual([subject.keys[0]!.requestKey]);

    // And a tick that convicts NOTHING empties it: the leg is still placed, but the
    // observer reports no key for it, so no question is asked about any leg at all.
    snapshotKeys = [];
    await filler.tick();
    expect(runs.size).toBe(0);
  });

  // THE BUDGET (R3), and it is the design. Convictions can be thousands at batch scale; the
  // membership checks may not scale with them. MAX_MEMBER_QUERIES_PER_TICK is
  // MAX_PLACEMENTS_PER_TICK / MAX_KEYS_PER_MEMBER_QUERY = 500/100 = 5: a tick cannot
  // re-place more than 500 legs anyway, so confirming more than 500 convictions buys
  // nothing a tick can act on. Convictions past the cap keep today's threshold-only
  // behaviour, which is safe by construction.
  it("caps membership checks at MAX_MEMBER_QUERIES_PER_TICK however many legs are convicted", async () => {
    // 25,000 placed -> ~21.3 h threshold, so a 30-hour age convicts; 2,000 of them do.
    const convicted = placedPilingUp(2000, 30 * 3_600_000, 0);
    const batches = makeBatches([], [...convicted.entries, ...inertPlacedBacklog(23_000, "node-a")]);
    const mempoolMemberFn = memberAll("unknown");
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(convicted.keys) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      mempoolMemberFn,
      clock: () => NOW_MS,
    });

    await filler.tick();

    // 5 requests, not the 20 that chunking 2,000 keys at 100 would be, and emphatically not
    // the 250 that asking about all 25,000 placed keys would be.
    expect(mempoolMemberFn).toHaveBeenCalledTimes(MAX_MEMBER_QUERIES_PER_TICK);
    const keysAsked = vi.mocked(mempoolMemberFn).mock.calls.flatMap((call) => call[0]);
    expect(Math.max(...vi.mocked(mempoolMemberFn).mock.calls.map((call) => call[0].length))).toBe(100);
    expect(keysAsked).toHaveLength(500);
    // Recovery is NOT reduced by the cap: every convicted leg is still requeued, the
    // unconfirmed ones on exactly today's threshold-only verdict.
    expect(callCount(batches.requeue)).toBe(2000);
  });

  // THE CAP MUST NOT DEPEND ON THE TWO CONSTANTS DIVIDING EXACTLY. The budget is DERIVED
  // (`MAX_PLACEMENTS_PER_TICK / MAX_KEYS_PER_MEMBER_QUERY`) from two figures whose own
  // docblocks invite re-derivation — the per-tick bound from the chain's drain rate, the
  // chunk size from whatever the node operator asks for next. The moment that division
  // leaves a FRACTION, a budget decremented by 1 and stopped only at `=== 0` never stops:
  // the cap silently degrades to `ceil(convictions / chunk)`, i.e. 250 POSTs a tick for a
  // 25,000-leg conviction cohort — the exact figure design R3 forbids, aimed at one node.
  //
  // Driven by re-deriving the operator's KEYS-per-query figure (100 -> 90) rather than by
  // editing the constants under test, so the module computes its own budget from a
  // non-multiple exactly as a future tune would.
  it("caps membership checks when the per-tick bound is NOT an exact multiple of the chunk size", async () => {
    vi.resetModules();
    vi.doMock("./mempoolObserver.js", () => ({ MAX_KEYS_PER_POLL: 90 })); // 500 / 90 = 5.55...
    const rederived = await import("./batchFiller.js");
    try {
      const convicted = placedPilingUp(2000, 30 * 3_600_000, 0);
      const batches = makeBatches([], [...convicted.entries, ...inertPlacedBacklog(23_000, "node-a")]);
      const mempoolMemberFn = memberAll("unknown");
      const filler = new rederived.BatchFiller({
        batches,
        targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
        mempool: { snapshot: () => snapshotWithKeys(convicted.keys) },
        placements: makePlacements(),
        submitFn: vi.fn(),
        mempoolMemberFn,
        clock: () => NOW_MS,
      });

      await filler.tick();

      // 5 POSTs of 90 keys, not the 23 that chunking 2,000 convictions at 90 would be.
      expect(mempoolMemberFn).toHaveBeenCalledTimes(5);
      expect(Math.max(...vi.mocked(mempoolMemberFn).mock.calls.map((call) => call[0].length))).toBe(90);
      // Recovery is still complete: the unconfirmed convictions keep the threshold verdict.
      expect(callCount(batches.requeue)).toBe(2000);
      // ...and the budget figure itself is a whole number of requests, which is the root of
      // it: a fractional budget is a budget a `budget -= 1` loop can step straight over.
      expect(rederived.MAX_MEMBER_QUERIES_PER_TICK).toBe(5); // floored, never 5.55...
    } finally {
      vi.doUnmock("./mempoolObserver.js");
      vi.resetModules();
    }
  });

  // The heuristic GATES the query, and that is what makes the budget unbypassable: a leg
  // the threshold has not convicted is never asked about at all, so no amount of backlog
  // can turn this into a scan of the placed set.
  it("never asks the node about a leg the threshold has not convicted", async () => {
    const old = placedPilingUp(1, 45 * 60_000, 0); // past the 30-min floor
    const young = placedPilingUp(1, 6 * 60_000, 1); // piling-up, but nowhere near it
    const batches = makeBatches([], [...old.entries, ...young.entries]);
    const mempoolMemberFn = memberAll("pending");
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys([...old.keys, ...young.keys]) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      mempoolMemberFn,
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(mempoolMemberFn).toHaveBeenCalledTimes(1);
    expect(memberCall(mempoolMemberFn, 0).keys).toEqual(["rk-placed-0"]);
    expect(callCount(batches.requeue)).toBe(0);
  });

  // ---------------------------------------------------------------------------------
  // EXPIRED PLACEMENTS (design D1). The observer gained a fourth status from chainweb
  // v3.3.0-stoa1's `TxExpired`: the TTL elapsed while the transaction sat in NO block, so it
  // can never be mined by anyone. Before that status existed such a leg read as pending ->
  // piling-up and was eventually recycled by the threshold. Now it matches neither the
  // `mined` branch nor the `piling-up` one, so without an explicit clause the row sits in
  // `placed` — where `sweepExpired` never looks (batchStore.ts:628) — until the 7-day
  // abandoned-batch prune, and the caller waiting on that leg is never told it died.
  // ---------------------------------------------------------------------------------

  /** A placed leg whose mempool key reads `expired`, placed `agoMs` ago. */
  function expiredPlacement(agoMs: number): { entries: PlacedEntry[]; keys: MempoolKeyView[] } {
    return {
      entries: [
        {
          batchId: "b1",
          item: { index: 0, cmd: undefined, state: "placed", requestKey: "rk-expired", targetId: "node-a" } as BatchItem,
        },
      ],
      keys: [{ ...pilingUpFor("rk-expired", agoMs), status: "expired" }],
    };
  }

  it("requeues an EXPIRED placement on the very next tick, without waiting out the presumed-lost threshold", async () => {
    // Two minutes old: inside the 30-minute floor, let alone any derived threshold. If the
    // clause were folded into the piling-up branch instead, this leg would sit untouched.
    const expired = expiredPlacement(2 * 60_000);
    const batches = makeBatches([], expired.entries);
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(expired.keys) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(batches.requeue).toHaveBeenCalledWith("b1", 0);
    expect(batches.markMined).not.toHaveBeenCalled();
  });

  // THE ORDERING LOCK. Membership describes what ONE node is holding this instant; expiry
  // is a statement about what can ever be mined. If they disagree, the chain wins — so an
  // expired leg must never even be offered to the membership query, let alone spared by it.
  it("requeues an expired leg even when the node would report it as still PENDING", async () => {
    const expired = expiredPlacement(45 * 60_000); // old enough that the threshold would convict too
    const batches = makeBatches([], expired.entries);
    const mempoolMemberFn = memberAll("pending");
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(expired.keys) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      mempoolMemberFn,
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(batches.requeue).toHaveBeenCalledWith("b1", 0);
    // Never asked about at all: expiry is not a conviction awaiting confirmation.
    expect(mempoolMemberFn).not.toHaveBeenCalled();
  });

  // REGRESSION LOCK: the new clause is for `expired` ONLY. A merely piling-up leg still
  // waits out the full derived threshold, exactly as today.
  it("still makes a merely piling-up leg wait out the whole derived threshold", async () => {
    const slow = placedPilingUp(1, 2 * 60_000, 0);
    const batches = makeBatches([], slow.entries);
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(slow.keys) },
      placements: makePlacements(),
      submitFn: vi.fn(),
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(callCount(batches.requeue)).toBe(0);
  });

  // The headroom loop needed NO change for the fourth status, and this is the filler-side
  // proof rather than an assumption about the observer: an expired transaction is held by
  // nobody, so it must cost no headroom. The loop counts `pending` and `piling-up` only —
  // an explicit allow-list, not "everything that is not mined".
  it("charges no headroom for expired keys, so a node full of them is still fully offerable", async () => {
    const { batches } = makeDrainableBatches(10);
    const deadKeys: MempoolKeyView[] = occupiedMempoolKeys("node-a", "https://a", NODE_MEMPOOL_CAPACITY).map((key) => ({
      ...key,
      status: "expired",
    }));
    const submitFn = vi.fn<BatchFillerOptions["submitFn"]>(async () => ({ accepted: 1, keys: ["rk"] }));
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: { snapshot: () => snapshotWithKeys(deadKeys) },
      placements: makePlacements(),
      submitFn,
      clock: () => NOW_MS,
    });

    await filler.tick();

    expect(submitFn).toHaveBeenCalledTimes(10);
  });

  // A tick runs on a 15s interval for the whole life of the process. Under
  // Node's default `--unhandled-rejections=throw`, a bare `void this.tick()`
  // turns ANY throw inside a tick (a failed persist on a full disk, a bad
  // snapshot) into an unhandled rejection that KILLS the process — i.e. a
  // crash-loop on a timer. `start()` must therefore swallow tick failures and
  // let the next tick retry, while `tick()` itself still rejects so direct
  // callers (these tests, future callers) can see real errors.
  describe("start() error containment", () => {
    function throwingFiller(): BatchFiller {
      return new BatchFiller({
        batches: makeBatches([], []),
        targets: () => {
          throw new Error("boom");
        },
        mempool: { snapshot: () => emptySnapshot() },
        placements: makePlacements(),
        submitFn: vi.fn(),
        clock: () => NOW_MS,
        intervalMs: 1000,
      });
    }

    it("still rejects when tick() is called directly, so real errors stay visible", async () => {
      await expect(throwingFiller().tick()).rejects.toThrow("boom");
    });

    it("does not raise an unhandled rejection when a scheduled tick throws", async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      const filler = throwingFiller();

      try {
        vi.useFakeTimers();
        filler.start();
        // Fire several scheduled ticks, each of which throws internally.
        await vi.advanceTimersByTimeAsync(3000);
        filler.stop();
        vi.useRealTimers();
        // Unhandled-rejection detection lands a macrotask later, so yield on a
        // REAL timer (fake ones are already restored) before asserting.
        await new Promise((resolve) => setTimeout(resolve, 10));
      } finally {
        vi.useRealTimers();
        process.off("unhandledRejection", onUnhandled);
      }

      expect(unhandled).toEqual([]);
    });
  });
});
