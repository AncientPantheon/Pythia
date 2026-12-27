import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BatchStore,
  QUEUED_ACROSS_BATCHES_SQL,
  MAX_BATCH_ITEMS,
  CHAIN_ABSORPTION_LEGS_PER_SEC,
} from "./batchStore.js";
import { getBroadcastDb, BATCH_SUMMARY_RETENTION_MS, ABANDONED_BATCH_TTL_MS } from "./db.js";

let dir: string;
// A SQLite file, named like one — `db.test.ts` and the bench use the same name.
const path = () => join(dir, "broadcast.db");

/** Row count straight from the table, bypassing every read path's filtering. */
const itemRowCount = (): number =>
  getBroadcastDb(path()).prepare("SELECT COUNT(*) FROM batch_items").pluck().get() as number;

/** The batch row's own running count of how many items it was ever given an index for. */
const appendedColumn = (batchId: string): number =>
  getBroadcastDb(path())
    .prepare("SELECT appended FROM batches WHERE batch_id = ?")
    .pluck()
    .get(batchId) as number;

/** Whether one item row still physically exists, regardless of its state. */
const itemRowExists = (batchId: string, idx: number): boolean =>
  getBroadcastDb(path())
    .prepare("SELECT COUNT(*) FROM batch_items WHERE batch_id = ? AND idx = ?")
    .pluck()
    .get(batchId, idx) === 1;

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
    // The prior target_id MUST survive the requeue: `batchFiller.ts:122` picks the next
    // node with `eligible.find((t) => t.id !== item.targetId)`, so if requeue ever cleared
    // it (a plausible "cleanup"), every recycled item would go straight back to the node
    // that just failed it — silently, with the whole suite still green.
    expect(queued[0].targetId).toBe("node-a");
  });

  it("durability — a second BatchStore on the same filePath sees a still-queued item's cmd intact", () => {
    const first = new BatchStore({ filePath: path() });
    const batchId = first.create(1);
    first.append(batchId, [{ cmd: { signed: "durable-bytes" }, referenceTag: "durable-ref" }]);

    // Close first, so the second instance cannot be served by a shared in-process
    // handle — this has to prove a real reopen-from-disk.
    first.close();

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

/** A signed-command shape carrying its own TTL, the way `append()` receives it. */
function cmdExpiring(creationTime: number, ttl: number): { cmd: string } {
  return { cmd: JSON.stringify({ meta: { creationTime, ttl } }) };
}

describe("BatchStore — mined rows are deleted behind a durable count", () => {
  it("markMined() removes the item row entirely while status().mined still reports it", () => {
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: "x" }, { cmd: "y" }]);
    store.markPlaced(batchId, 0, "req-x", "node-a");

    store.markMined(batchId, 0);

    // The signed bytes are physically gone, not merely re-stated as "mined"...
    expect(itemRowExists(batchId, 0)).toBe(false);
    expect(itemRowExists(batchId, 1)).toBe(true);
    // ...so neither read path can see it...
    expect(store.queuedItems(batchId).map((i) => i.index)).toEqual([1]);
    expect(store.allPlacedAcrossBatches()).toEqual([]);
    expect(store.allQueuedAcrossBatches().map((x) => x.item.index)).toEqual([1]);
    // ...yet the batch's totals stay accurate.
    const status = store.status(batchId)!;
    expect(status).toMatchObject({ queued: 1, placed: 0, mined: 1 });
  });

  it("status().mined survives close() and reopening the same file", () => {
    const first = new BatchStore({ filePath: path() });
    const batchId = first.create(1);
    first.append(batchId, [{ cmd: "x" }, { cmd: "y" }]);
    first.markMined(batchId, 0);
    first.markMined(batchId, 1);
    first.finalize(batchId, 2);
    first.close();

    const second = new BatchStore({ filePath: path() });

    const status = second.status(batchId)!;
    expect(status).toMatchObject({ total: 2, finalized: true, queued: 0, placed: 0, mined: 2 });
  });

  it("append() after an item has mined keeps assigning fresh indexes and finalize() still counts it", () => {
    // The filler drains queued items from a batch that is still being appended to, so a
    // row can vanish mid-ingestion. If "how many were appended" came from the surviving
    // rows, the next index would collide with the deleted one and finalize would reject a
    // correct total.
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: "first" }]);
    store.markMined(batchId, 0);

    expect(store.append(batchId, [{ cmd: "second" }])).toEqual({ accepted: 1 });

    expect(store.queuedItems(batchId).map((i) => i.index)).toEqual([1]);
    expect(store.finalize(batchId, 2)).toEqual({ ok: true, total: 2 });
  });

  it("the next index comes from a counter ON THE BATCH ROW that still counts deleted rows", () => {
    // `COUNT(*) FROM batch_items WHERE batch_id = ?` per append chunk is O(rows already
    // there), so chunked ingestion of a large batch was quadratic in exactly the dimension
    // this engine exists to remove. The counter replaces it — and because a mined row is
    // DELETED, the counter must keep counting those rows or the next index collides.
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);

    store.append(batchId, [{ cmd: "a" }, { cmd: "b" }]);
    expect(appendedColumn(batchId)).toBe(2);

    store.markMined(batchId, 0);
    store.append(batchId, [{ cmd: "c" }]);

    expect(appendedColumn(batchId)).toBe(3);
    // The row really is gone, so the count is the batch's own record, not a row tally.
    expect(itemRowCount()).toBe(2);
    expect(store.queuedItems(batchId).map((i) => i.index)).toEqual([1, 2]);
  });

  it("a refused append (finalized / unknown batch) does not move the counter", () => {
    // The counter is the index allocator: an increment without rows would leave a
    // permanent hole and make a correct `finalize()` total impossible to reach.
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: "a" }]);
    store.finalize(batchId, 1);

    store.append(batchId, [{ cmd: "late" }]);

    expect(appendedColumn(batchId)).toBe(1);
  });

  it("markMined() on an unknown index leaves mined at 0 — no phantom increment", () => {
    // mined_count is the only record a mined item ever existed; a blind increment would
    // let a stray call inflate a batch's totals forever.
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: "x" }]);

    store.markMined(batchId, 7);

    expect(store.status(batchId)!.mined).toBe(0);
  });
});

describe("BatchStore — bounded queued reads", () => {
  it("allQueuedAcrossBatches(limit) returns the `limit` lowest indexes, while no argument returns everything", () => {
    // The filler passes its total fleet headroom as the limit; reading more than it can
    // place is the whole-backlog materialization this engine exists to avoid.
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: "0" }, { cmd: "1" }, { cmd: "2" }, { cmd: "3" }, { cmd: "4" }]);

    expect(store.allQueuedAcrossBatches(2).map((x) => x.item.index)).toEqual([0, 1]);
    expect(store.allQueuedAcrossBatches().map((x) => x.item.index)).toEqual([0, 1, 2, 3, 4]);
  });

  it("the limit bounds the WORK, not just the rows returned — the plan has no TEMP B-TREE", () => {
    // Ordering across the join (`batches.created_at`) could be served by no index, so
    // SQLite materialized and sorted EVERY queued row — each carrying its ~400-byte
    // signed `cmd` — before applying LIMIT. On the 15s filler tick that is the whole
    // backlog, every tick, forever. The plan is the only thing that proves it is gone.
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: "0" }, { cmd: "1" }, { cmd: "2" }]);

    const plan = (
      getBroadcastDb(path())
        .prepare("EXPLAIN QUERY PLAN " + QUEUED_ACROSS_BATCHES_SQL)
        .all(1) as Array<{ detail: string }>
    ).map((row) => row.detail);

    expect(plan.join("\n")).not.toContain("TEMP B-TREE");
    expect(plan.join("\n")).toContain("idx_items_state_seq");
  });

  it("orders FIFO ACROSS batches — the older batch's items first, then spilling into the newer", () => {
    // Items are placed oldest-first across the whole backlog, not per batch: a caller's
    // first batch must drain before a batch appended after it starts getting slots.
    const store = new BatchStore({ filePath: path() });
    const older = store.create(1);
    store.append(older, [{ cmd: "o0" }, { cmd: "o1" }, { cmd: "o2" }]);
    const newer = store.create(2);
    store.append(newer, [{ cmd: "n0" }, { cmd: "n1" }]);

    const firstFour = store.allQueuedAcrossBatches(4);

    expect(firstFour.map((x) => [x.batchId, x.item.index])).toEqual([
      [older, 0],
      [older, 1],
      [older, 2],
      [newer, 0],
    ]);
    expect(firstFour.map((x) => x.chainId)).toEqual([1, 1, 1, 2]);
  });
});

describe("BatchStore — the reconcile read is a projection", () => {
  it("allPlacedAcrossBatches() carries no cmd at all, while the queued reads still do", () => {
    // Its only consumer (`batchFiller`'s step 5) reads requestKey, targetId and index —
    // never cmd. Placed rows pile up to the fleet's whole mempool capacity, so selecting
    // and JSON.parse-ing every ~400-byte signed payload just to discard it was the last
    // unbounded cost on the tick. Asserting `undefined` is how we pin that it is not read.
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: { signed: "bytes-123" } }, { cmd: { signed: "bytes-456" } }]);
    store.markPlaced(batchId, 0, "req-key-1", "node-a");

    const [placed] = store.allPlacedAcrossBatches();

    expect(placed.item.cmd).toBeUndefined();
    // Structurally still a BatchItem, carrying exactly what the reconciler needs.
    expect(placed).toEqual({
      batchId,
      item: { index: 0, cmd: undefined, state: "placed", requestKey: "req-key-1", targetId: "node-a" },
    });
    // ...and the payload itself is untouched on the paths that actually resubmit it.
    expect(store.allQueuedAcrossBatches()[0].item.cmd).toEqual({ signed: "bytes-456" });
  });
});

describe("BatchStore — indexed expiry sweep", () => {
  it("sweepExpired() flips only rows strictly past their own expires_at and returns the count", () => {
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [
      { cmd: cmdExpiring(1000, 100), referenceTag: "ref-expired" }, // expires at 1100
      { cmd: cmdExpiring(1000, 500) }, // expires at 1500
      { cmd: "no-ttl-metadata" }, // expires_at NULL
    ]);

    // Boundary: now === expires_at is not yet expired.
    expect(store.sweepExpired(1100)).toBe(0);
    expect(store.status(batchId)!.queued).toBe(3);

    expect(store.sweepExpired(1101)).toBe(1);

    const status = store.status(batchId)!;
    expect(status.queued).toBe(2);
    expect(status.expiredUndelivered).toEqual([{ index: 0, referenceTag: "ref-expired" }]);
    expect(store.queuedItems(batchId).map((i) => i.index)).toEqual([1, 2]);
  });

  it("sweepExpired() clears the swept row's cmd and never touches a placed item", () => {
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: cmdExpiring(1000, 100) }, { cmd: cmdExpiring(1000, 100) }]);
    store.markPlaced(batchId, 1, "req-1", "node-a");

    expect(store.sweepExpired(5000)).toBe(1);

    expect(store.allPlacedAcrossBatches().map((x) => x.item.index)).toEqual([1]);
    expect(store.status(batchId)!.expiredUndelivered).toEqual([{ index: 0, referenceTag: undefined }]);
  });
});

describe("BatchStore — pruning completed batches", () => {
  it("prune() deletes a completed batch and its item rows once it is older than the retention window", () => {
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: "mined-one" }, { cmd: "doomed-one" }]);
    store.finalize(batchId, 2);
    store.markMined(batchId, 0);
    store.markExpired(batchId, 1);

    // First prune stamps completion; nothing is old enough to delete yet.
    const completedAt = 1_700_000_000_000;
    expect(store.prune(completedAt)).toBe(0);
    expect(store.status(batchId)).toBeDefined();

    expect(store.prune(completedAt + BATCH_SUMMARY_RETENTION_MS + 1)).toBe(1);

    expect(store.status(batchId)).toBeUndefined();
    // The expired-undelivered row must go with it — the schema has no ON DELETE CASCADE,
    // so this is checked at the table, not through a read path that filters by batch.
    expect(itemRowCount()).toBe(0);
  });

  it("prune() retires a batch abandoned before it was ever finalized, item rows and all", () => {
    // Nothing else can ever reclaim these: an item whose cmd carries no readable TTL gets
    // `expires_at IS NULL`, which `sweepExpired` skips and `isExpired` refuses to judge,
    // so it stays queued with its full signed payload and is re-read every tick forever.
    // Only an age-based retirement bounds that, and it cannot wait on `finalized`.
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: "no-ttl-metadata" }, { cmd: cmdExpiring(1000, 100) }]);
    const createdAt = Date.now();

    expect(store.prune(createdAt + ABANDONED_BATCH_TTL_MS + 1)).toBe(1);

    expect(store.status(batchId)).toBeUndefined();
    expect(itemRowCount()).toBe(0);
  });

  it("the abandoned window never shortens a COMPLETED batch's 30-day summary retention", () => {
    // The two rules must not collide: a batch that ran to completion keeps its summary for
    // the full retention window even though it was created long before the abandoned cutoff.
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: "x" }]);
    store.finalize(batchId, 1);
    store.markMined(batchId, 0);
    const createdAt = Date.now();
    const completedAt = createdAt + 1000;
    store.prune(completedAt); // stamps completed_at

    expect(store.prune(createdAt + ABANDONED_BATCH_TTL_MS + 1)).toBe(0);
    expect(store.status(batchId)).toMatchObject({ mined: 1 });

    expect(store.prune(completedAt + BATCH_SUMMARY_RETENTION_MS + 1)).toBe(1);
  });

  it("prune() leaves a freshly created unfinalized batch alone", () => {
    // Chunked ingestion means an unfinalized batch is the NORMAL state mid-upload; the
    // retirement window must only catch genuinely abandoned ones.
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: "still-being-uploaded" }]);
    const createdAt = Date.now();

    expect(store.prune(createdAt + ABANDONED_BATCH_TTL_MS - 1)).toBe(0);

    expect(store.status(batchId)!.queued).toBe(1);
    expect(itemRowCount()).toBe(1);
  });

  it("prune() leaves a batch with a still-queued item untouched, however old", () => {
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: "mined-one" }, { cmd: "still-waiting" }]);
    store.finalize(batchId, 2);
    store.markMined(batchId, 0);

    const now = 1_700_000_000_000;
    store.prune(now);

    expect(store.prune(now + BATCH_SUMMARY_RETENTION_MS * 10)).toBe(0);
    expect(store.status(batchId)!.queued).toBe(1);
  });
});

/** Append `n` items in `chunk`-sized pieces, the way a real chunked ingestion arrives. */
function appendChunked(store: BatchStore, batchId: string, n: number, chunk = 1000): void {
  for (let sent = 0; sent < n; sent += chunk) {
    const size = Math.min(chunk, n - sent);
    const result = store.append(
      batchId,
      Array.from({ length: size }, (_, i) => ({ cmd: `leg-${sent + i}` })),
    );
    expect(result).toEqual({ accepted: size });
  }
}

describe("BatchStore — MAX_BATCH_ITEMS, the per-batch total cap", () => {
  it("accepts chunks up to exactly MAX_BATCH_ITEMS and refuses the chunk that would cross it, naming the running total, the incoming count and the limit", () => {
    // The cap is a TOTAL, so it can only be enforced against the count already appended:
    // every individual chunk here is a legal 1000-leg chunk, and the per-request cap in
    // routes/batch.ts cannot see the running total at all.
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(0);
    appendChunked(store, batchId, MAX_BATCH_ITEMS - 1);

    const refused = store.append(batchId, [{ cmd: "would-be-25000" }, { cmd: "would-be-25001" }]);

    expect(refused).toHaveProperty("error");
    const error = (refused as { error: string }).error;
    // All three numbers, so a caller knows how much still fits without guessing.
    expect(error).toContain("24999");
    expect(error).toContain("2");
    expect(error).toContain("25000");
    // The boundary itself is legal: the refusal is about crossing, not about reaching.
    expect(store.append(batchId, [{ cmd: "the-25000th" }])).toEqual({ accepted: 1 });
    expect(store.status(batchId)!.queued).toBe(MAX_BATCH_ITEMS);
    expect(store.append(batchId, [{ cmd: "the-25001st" }])).toHaveProperty("error");
    expect(appendedColumn(batchId)).toBe(MAX_BATCH_ITEMS);
  });

  it("a refused over-capacity append inserts NOTHING — not even the part of the chunk that would have fitted", () => {
    // 24,999 appended + a 2-item chunk: the first item fits. A per-item check inside the
    // insert loop would take it and refuse the second, leaving the caller with a batch
    // whose count it cannot predict and a chunk it cannot safely retry.
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(0);
    appendChunked(store, batchId, MAX_BATCH_ITEMS - 1);

    store.append(batchId, [{ cmd: "fits" }, { cmd: "does-not-fit" }]);

    expect(store.status(batchId)!.queued).toBe(MAX_BATCH_ITEMS - 1);
    expect(itemRowCount()).toBe(MAX_BATCH_ITEMS - 1);
    // The counter IS the index allocator: an increment without rows leaves a permanent hole.
    expect(appendedColumn(batchId)).toBe(MAX_BATCH_ITEMS - 1);
  });

  it("MAX_BATCH_ITEMS is 25,000 — the derived limit, not a round number", () => {
    // 85,000 legs is where drain at 0.49 legs/sec EQUALS chainweb's 172,800 s TTL ceiling,
    // i.e. undeliverable by any gateway. 25,000 is 30% of that budget, a 3.4x margin.
    expect(MAX_BATCH_ITEMS).toBe(25_000);
  });
});

/**
 * A fixed clock for the feasibility tests. Every expected number below is arithmetic
 * against THIS instant, so the assertions are exact rather than approximate.
 */
const NOW_MS = 1_800_000_000_000;
const NOW_SECONDS = NOW_MS / 1000;

/** `n` items that all expire `inSeconds` after {@link NOW_SECONDS}. */
const expiringIn = (n: number, inSeconds: number) =>
  // The whole `{cmd}` envelope, not its inner string: `expiryOf` reads `cmd.cmd`.
  Array.from({ length: n }, () => ({ cmd: cmdExpiring(NOW_SECONDS, inSeconds) }));

describe("BatchStore — finalize refuses a batch that cannot physically drain before it expires", () => {
  it("is derived against 0.49 legs/sec — the conservative measured absorption rate", () => {
    // 753 legs / ~30 min at 57% block fullness = 0.418/sec -> 0.73/sec at 100%; the same
    // arithmetic at the 119k-gas step-12 profile gives 0.49. A planner may route either, so
    // feasibility is judged against the slower one.
    expect(CHAIN_ABSORPTION_LEGS_PER_SEC).toBe(0.49);
  });

  it("refuses a batch whose drain outlasts its earliest expiry, naming every number, and leaves it NOT finalized", () => {
    // 1000 legs need 2041 s at 0.49/sec; these expire in 60 s. Refusing at finalize is the
    // whole point: the alternative is discovering it hours later as a pile of dead legs
    // that must be rebuilt and re-signed, because TTL lives inside the signed payload.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);
    store.append(batchId, expiringIn(1000, 60));

    const result = store.finalize(batchId, 1000);

    expect(result).toHaveProperty("error");
    const error = (result as { error: string }).error;
    expect(error).toContain("1000"); // this batch's item count
    expect(error).toContain("0"); // nothing pending ahead of it
    expect(error).toContain("2041"); // required drain seconds
    expect(error).toContain(String(NOW_SECONDS + 60)); // the deadline, in epoch seconds
    expect(error).toContain("1981"); // the shortfall
    // NOT finalized, so the caller can still remediate (drop legs, re-sign, split).
    const status = store.status(batchId)!;
    expect(status.finalized).toBe(false);
    expect(status.total).toBeNull();
  });

  it("finalizes the SAME item count when the TTLs are generous", () => {
    // Pins that the refusal is about the deadline, not about the size: identical 1000-leg
    // batch, a full 48 h TTL, accepted.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);
    store.append(batchId, expiringIn(1000, 172_800));

    expect(store.finalize(batchId, 1000)).toEqual({ ok: true, total: 1000 });
    expect(store.status(batchId)!.finalized).toBe(true);
  });

  it("finalizes normally when EVERY item's expires_at is NULL", () => {
    // Acceptance criterion 4: an unparseable meta.creationTime/meta.ttl is a separate known
    // defect. Treating "unknown deadline" as "already too late" would convert it into a
    // hard finalize failure for batches that are perfectly deliverable — and would reject
    // every batch in the existing suite, whose cmds carry no TTL at all.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);
    store.append(
      batchId,
      Array.from({ length: 1000 }, (_, i) => ({ cmd: `no-ttl-metadata-${i}` })),
    );

    expect(store.finalize(batchId, 1000)).toEqual({ ok: true, total: 1000 });
  });

  it("uses the EARLIEST expiry even when it is in the middle of the append order, not the first or the last", () => {
    // 400 generous legs, one tight leg, 400 more generous ones. Taking the first item's
    // expiry, the last item's, or MAX instead of MIN all yield a 48 h deadline here, which
    // 1635 s of drain clears easily — so each of those bugs passes this batch silently
    // while the one leg that matters is already doomed.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);
    store.append(batchId, expiringIn(400, 172_800));
    store.append(batchId, expiringIn(1, 60));
    store.append(batchId, expiringIn(400, 172_800));

    const result = store.finalize(batchId, 801);

    expect(result).toHaveProperty("error");
    const error = (result as { error: string }).error;
    expect(error).toContain(String(NOW_SECONDS + 60));
    expect(error).not.toContain(String(NOW_SECONDS + 172_800));
    expect(error).toContain("1635"); // 801 legs / 0.49
    expect(error).toContain("1575"); // the shortfall
    expect(store.status(batchId)!.finalized).toBe(false);
  });

  it("HEADLINE: two batches that each pass in isolation are refused when finalized back-to-back with the first still undelivered", () => {
    // The evasion the count cap pushes callers toward: split 100k into four 25k batches and
    // finalize them concurrently. Each passes its own check while the aggregate is far past
    // the TTL ceiling — the filler drains ONE shared queue, so the backlog, not the batch,
    // is the real queue. 4500 legs need 9184 s and 2000 need 4082, both inside the 10,000 s
    // deadline; together 6500 legs need 13,265 s and nothing can save the second batch.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    // Ingested the way a caller splitting a run actually does it: one batch at a time.
    // (Appending both up front refuses the FIRST one too — correctly: a queued leg is
    // being drained by the filler whether or not its batch has been finalized.)
    const first = store.create(0);
    store.append(first, expiringIn(4500, 10_000));
    expect(store.finalize(first, 4500)).toEqual({ ok: true, total: 4500 });

    const second = store.create(0);
    store.append(second, expiringIn(2000, 10_000));
    const result = store.finalize(second, 2000);

    expect(result).toHaveProperty("error");
    const error = (result as { error: string }).error;
    expect(error).toContain("2000"); // this batch
    expect(error).toContain("4500"); // undelivered ahead of it
    expect(error).toContain("6500"); // projected total
    expect(error).toContain("13265"); // required drain for the projection
    expect(error).toContain("3265"); // the shortfall
    // When the queue ahead dominates, the message must say so: the caller's lever is
    // waiting, not splitting — splitting is what got it here.
    expect(error).toContain("AHEAD");
    expect(store.status(second)!.finalized).toBe(false);
  });

  it("counts PLACED legs in the backlog ahead, not only queued ones", () => {
    // A placed-but-unmined leg still consumes the chain's absorption capacity ahead of this
    // batch. Counting only 'queued' would make the projection drop to zero the moment the
    // filler hands the backlog to the nodes — precisely when it is most real.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const ahead = store.create(0);
    store.append(ahead, expiringIn(100, 172_800));
    for (let i = 0; i < 100; i++) store.markPlaced(ahead, i, `req-${i}`, "node-a");
    expect(store.status(ahead)!.queued).toBe(0);

    const batchId = store.create(0);
    store.append(batchId, expiringIn(1400, 3000));
    const result = store.finalize(batchId, 1400);

    // 1400 alone needs 2857 s and would pass; 1500 needs 3061 s and does not.
    expect(result).toHaveProperty("error");
    const error = (result as { error: string }).error;
    expect(error).toContain("100"); // the placed legs ahead
    expect(error).toContain("1500"); // projected
    expect(error).toContain("61"); // the shortfall
    expect(store.status(batchId)!.finalized).toBe(false);
  });

  it("EXCLUDES the batch being finalized from the backlog ahead, so its own legs are never counted twice", () => {
    // The same 1400-leg, 3000 s batch as above, alone in the system: 2857 s of drain, inside
    // its deadline, accepted. Counting its own queued rows as "pending ahead" would double
    // the projection to 5714 s and refuse every batch that is perfectly feasible.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);
    store.append(batchId, expiringIn(1400, 3000));

    expect(store.finalize(batchId, 1400)).toEqual({ ok: true, total: 1400 });
    expect(store.status(batchId)!.finalized).toBe(true);
  });
});
