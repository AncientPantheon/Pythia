import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BatchStore } from "./batchStore.js";

let dir: string;
const path = () => join(dir, "batches.json");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pythia-batchstore-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("BatchStore", () => {
  it("create() returns a batchId; status() on an unknown id returns undefined", () => {
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    expect(typeof batchId).toBe("string");
    expect(batchId.length).toBeGreaterThan(0);
    expect(store.status("never-created")).toBeUndefined();
  });

  it("append() then status() shows the right queued count and each item's referenceTag", () => {
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);

    store.append(batchId, [
      { cmd: { a: 1 }, referenceTag: "elite-split-1" },
      { cmd: { a: 2 }, referenceTag: "elite-split-2" },
      { cmd: { a: 3 } },
    ]);

    const status = store.status(batchId)!;
    expect(status.queued).toBe(3);
    expect(status.placed).toBe(0);
    expect(status.mined).toBe(0);

    const items = store.queuedItems(batchId);
    expect(items.map((i) => i.referenceTag)).toEqual(["elite-split-1", "elite-split-2", undefined]);
  });

  it("finalize() with a matching count succeeds, sets finalized: true and total", () => {
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: "x" }, { cmd: "y" }]);

    const result = store.finalize(batchId, 2);

    expect(result).toEqual({ ok: true, total: 2 });
    const status = store.status(batchId)!;
    expect(status.finalized).toBe(true);
    expect(status.total).toBe(2);
  });

  it("finalize() with a WRONG count returns {error} and leaves finalized: false", () => {
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: "x" }]);

    const result = store.finalize(batchId, 5);

    expect(result).toHaveProperty("error");
    const status = store.status(batchId)!;
    expect(status.finalized).toBe(false);
    expect(status.total).toBeNull();
  });

  it("append() after a successful finalize() returns {error} and does not add the item", () => {
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: "x" }]);
    store.finalize(batchId, 1);

    const result = store.append(batchId, [{ cmd: "late-arrival" }]);

    expect(result).toHaveProperty("error");
    expect(store.status(batchId)!.queued).toBe(1);
  });

  it("markMined() moves an item out of queued into the mined count AND queuedItems() no longer returns it", () => {
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: "x" }, { cmd: "y" }]);

    store.markMined(batchId, 0);

    const status = store.status(batchId)!;
    expect(status.queued).toBe(1);
    expect(status.mined).toBe(1);
    expect(store.queuedItems(batchId).map((i) => i.index)).toEqual([1]);
  });

  it("markExpired() moves an item into status().expiredUndelivered carrying its referenceTag", () => {
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: "x", referenceTag: "ref-expired" }]);

    store.markExpired(batchId, 0);

    const status = store.status(batchId)!;
    expect(status.queued).toBe(0);
    expect(status.expiredUndelivered).toEqual([{ index: 0, referenceTag: "ref-expired" }]);
  });

  it("requeue() moves a placed item back into queuedItems()'s result with its ORIGINAL cmd content still intact", () => {
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: { signed: "bytes-123" } }]);
    store.markPlaced(batchId, 0, "req-key-1", "node-a");

    store.requeue(batchId, 0);

    const queued = store.queuedItems(batchId);
    expect(queued).toHaveLength(1);
    expect(queued[0].state).toBe("queued");
    expect(queued[0].cmd).toEqual({ signed: "bytes-123" });
  });

  it("durability — a second BatchStore on the same filePath sees a still-queued item's cmd intact", () => {
    const first = new BatchStore({ filePath: path() });
    const batchId = first.create(1);
    first.append(batchId, [{ cmd: { signed: "durable-bytes" }, referenceTag: "durable-ref" }]);

    const second = new BatchStore({ filePath: path() });
    const items = second.queuedItems(batchId);

    expect(items).toHaveLength(1);
    expect(items[0].cmd).toEqual({ signed: "durable-bytes" });
    expect(items[0].referenceTag).toBe("durable-ref");
  });

  it("allQueuedAcrossBatches() returns queued items from two different batches together, excluding placed/mined/expired items", () => {
    const store = new BatchStore({ filePath: path() });
    const batchA = store.create(1);
    const batchB = store.create(2);
    store.append(batchA, [{ cmd: "a0" }, { cmd: "a1" }]);
    store.append(batchB, [{ cmd: "b0" }, { cmd: "b1" }]);

    // Remove one item from each batch's "still queued" pool via every non-queued path.
    store.markPlaced(batchA, 0, "req-a0", "node-a");
    store.markMined(batchB, 0);

    const all = store.allQueuedAcrossBatches();

    expect(all).toHaveLength(2);
    expect(
      all.map((x) => ({ batchId: x.batchId, chainId: x.chainId, index: x.item.index })).sort((a, b) =>
        a.batchId.localeCompare(b.batchId),
      ),
    ).toEqual(
      [
        { batchId: batchA, chainId: 1, index: 1 },
        { batchId: batchB, chainId: 2, index: 1 },
      ].sort((a, b) => a.batchId.localeCompare(b.batchId)),
    );
  });

  it("allPlacedAcrossBatches() returns only placed items across multiple batches, excluding queued/mined/expired-undelivered ones", () => {
    const store = new BatchStore({ filePath: path() });
    const batchA = store.create(1);
    const batchB = store.create(2);
    store.append(batchA, [{ cmd: "a0" }, { cmd: "a1" }]);
    store.append(batchB, [{ cmd: "b0" }, { cmd: "b1" }]);

    store.markPlaced(batchA, 0, "req-a0", "node-a");
    store.markPlaced(batchB, 1, "req-b1", "node-b");
    store.markMined(batchA, 1);
    store.markExpired(batchB, 0);

    const all = store.allPlacedAcrossBatches();

    expect(all).toHaveLength(2);
    expect(
      all.map((x) => ({ batchId: x.batchId, index: x.item.index, requestKey: x.item.requestKey })).sort(
        (a, b) => a.batchId.localeCompare(b.batchId),
      ),
    ).toEqual(
      [
        { batchId: batchA, index: 0, requestKey: "req-a0" },
        { batchId: batchB, index: 1, requestKey: "req-b1" },
      ].sort((a, b) => a.batchId.localeCompare(b.batchId)),
    );
  });
});
