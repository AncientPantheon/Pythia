import { describe, it, expect, vi } from "vitest";
import { BatchFiller, NODE_MEMPOOL_CAPACITY } from "./batchFiller.js";
import type { BatchStore, BatchItem } from "./batchStore.js";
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
  } as unknown as BatchStore;
}

function makePlacements(): PlacementStore {
  return { record: vi.fn() } as unknown as PlacementStore;
}

describe("BatchFiller", () => {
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

    expect(batches.markExpired).toHaveBeenCalledWith("b1", 0);
    expect(submitFn).not.toHaveBeenCalled();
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
    const submitFn = vi.fn(async () => ({ accepted: 1, keys: ["rk1"] }));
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

  it("requeues a placed item whose mempool status is piling-up", async () => {
    const item: BatchItem = { index: 0, cmd: undefined, state: "placed", requestKey: "rk1", targetId: "node-a" };
    const batches = makeBatches([], [{ batchId: "b1", item }]);
    const filler = new BatchFiller({
      batches,
      targets: () => [{ id: "node-a", url: "https://a", pool: "upload" }],
      mempool: {
        snapshot: () =>
          snapshotWithKeys([
            { requestKey: "rk1", status: "piling-up", targetId: "node-a", url: "https://a", pool: "upload", placedAt: "x" },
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
    const submitTwoTargets = vi.fn(async () => ({ accepted: 1, keys: ["rk1"] }));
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
    const submitOneTarget = vi.fn(async () => ({ accepted: 1, keys: ["rk2"] }));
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
