import { describe, it, expect, vi } from "vitest";

// The filler commits its place-and-record pair through this seam; the real export is a
// passthrough when no database is open, so the default mock below behaves identically
// while letting one test observe what actually happened inside a single transaction.
vi.mock("./db.js", () => ({
  withBroadcastTransaction: vi.fn((fn: () => unknown) => fn()),
}));

import {
  BatchFiller,
  MAX_PLACEMENTS_PER_TICK,
  NODE_MEMPOOL_CAPACITY,
  type BatchFillerOptions,
} from "./batchFiller.js";
import type { BatchStore, BatchItem } from "./batchStore.js";
import { withBroadcastTransaction } from "./db.js";
import type { MempoolKeyView, MempoolSnapshot } from "./mempoolObserver.js";
import type { PlacementStore } from "./placements.js";

// Fixed instant so `isExpired`'s own `nowSeconds` math is deterministic across tests.
const NOW_MS = 2_000_000_000_000;
const NOW_SECONDS = Math.floor(NOW_MS / 1000);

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
 * whose placed rows stayed queued would re-offer them on the next tick. */
function makeDrainableBatches(count: number, batchId = "b1"): { batches: BatchStore; items: BatchItem[] } {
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
        .map((item) => ({ batchId, chainId: 0, item })),
    ),
    allPlacedAcrossBatches: vi.fn(() => []),
    markExpired: vi.fn(),
    markPlaced: vi.fn((_b: string, index: number) => {
      const it = items[index];
      if (it) it.state = "placed";
    }),
    markMined: vi.fn(),
    requeue: vi.fn(),
    sweepExpired: vi.fn(() => 0),
    prune: vi.fn(() => 0),
  } as unknown as BatchStore;
  return { batches, items };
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
