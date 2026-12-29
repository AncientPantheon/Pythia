import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BatchStore,
  QUEUED_ACROSS_BATCHES_SQL,
  MAX_BATCH_ITEMS,
  CHAIN_ABSORPTION_LEGS_PER_SEC,
  LOST_FACTOR,
} from "./batchStore.js";
import {
  getBroadcastDb,
  BATCH_SUMMARY_RETENTION_MS,
  ABANDONED_BATCH_TTL_MS,
  MAX_CHAIN_TTL_SECONDS,
} from "./db.js";

let dir: string;
// A SQLite file, named like one — `db.test.ts` and the bench use the same name.
const path = () => join(dir, "broadcast.db");

/**
 * A signed-command envelope carrying a readable 48 h TTL — the shape `append` now requires,
 * since a leg whose `meta.creationTime`/`meta.ttl` cannot be read is refused at the door.
 * `payload` rides inside the signed JSON so a test can still prove exact bytes round-tripped.
 */
const leg = (payload: unknown = "leg"): { cmd: string } => ({
  cmd: JSON.stringify({ payload, meta: { creationTime: Math.floor(Date.now() / 1000), ttl: 172_800 } }),
});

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
      { cmd: leg({ a: 1 }), referenceTag: "elite-split-1" },
      { cmd: leg({ a: 2 }), referenceTag: "elite-split-2" },
      { cmd: leg({ a: 3 }) },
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
    store.append(batchId, [{ cmd: leg("x") }, { cmd: leg("y") }]);

    const result = store.finalize(batchId, 2);

    expect(result).toEqual({ ok: true, total: 2 });
    const status = store.status(batchId)!;
    expect(status.finalized).toBe(true);
    expect(status.total).toBe(2);
  });

  it("finalize() with a WRONG count returns {error} and leaves finalized: false", () => {
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: leg("x") }]);

    const result = store.finalize(batchId, 5);

    expect(result).toHaveProperty("error");
    const status = store.status(batchId)!;
    expect(status.finalized).toBe(false);
    expect(status.total).toBeNull();
  });

  it("append() after a successful finalize() returns {error} and does not add the item", () => {
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: leg("x") }]);
    store.finalize(batchId, 1);

    const result = store.append(batchId, [{ cmd: leg("late-arrival") }]);

    expect(result).toHaveProperty("error");
    expect(store.status(batchId)!.queued).toBe(1);
  });

  it("markMined() moves an item out of queued into the mined count AND queuedItems() no longer returns it", () => {
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: leg("x") }, { cmd: leg("y") }]);

    store.markMined(batchId, 0);

    const status = store.status(batchId)!;
    expect(status.queued).toBe(1);
    expect(status.mined).toBe(1);
    expect(store.queuedItems(batchId).map((i) => i.index)).toEqual([1]);
  });

  it("markExpired() moves an item into status().expiredUndelivered carrying its referenceTag", () => {
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: leg("x"), referenceTag: "ref-expired" }]);

    store.markExpired(batchId, 0);

    const status = store.status(batchId)!;
    expect(status.queued).toBe(0);
    expect(status.expiredUndelivered).toEqual([{ index: 0, referenceTag: "ref-expired" }]);
  });

  it("requeue() moves a placed item back into queuedItems()'s result with its ORIGINAL cmd content still intact", () => {
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    const signed = leg({ signed: "bytes-123" });
    store.append(batchId, [{ cmd: signed }]);
    store.markPlaced(batchId, 0, "req-key-1", "node-a");

    store.requeue(batchId, 0);

    const queued = store.queuedItems(batchId);
    expect(queued).toHaveLength(1);
    expect(queued[0].state).toBe("queued");
    expect(queued[0].cmd).toEqual(signed);
    // The prior target_id MUST survive the requeue: `batchFiller.ts:122` picks the next
    // node with `eligible.find((t) => t.id !== item.targetId)`, so if requeue ever cleared
    // it (a plausible "cleanup"), every recycled item would go straight back to the node
    // that just failed it — silently, with the whole suite still green.
    expect(queued[0].targetId).toBe("node-a");
  });

  it("durability — a second BatchStore on the same filePath sees a still-queued item's cmd intact", () => {
    const first = new BatchStore({ filePath: path() });
    const batchId = first.create(1);
    const signed = leg({ signed: "durable-bytes" });
    first.append(batchId, [{ cmd: signed, referenceTag: "durable-ref" }]);

    // Close first, so the second instance cannot be served by a shared in-process
    // handle — this has to prove a real reopen-from-disk.
    first.close();

    const second = new BatchStore({ filePath: path() });
    const items = second.queuedItems(batchId);

    expect(items).toHaveLength(1);
    expect(items[0].cmd).toEqual(signed);
    expect(items[0].referenceTag).toBe("durable-ref");
  });

  it("allQueuedAcrossBatches() returns queued items from two different batches together, excluding placed/mined/expired items", () => {
    const store = new BatchStore({ filePath: path() });
    const batchA = store.create(1);
    const batchB = store.create(2);
    store.append(batchA, [{ cmd: leg("a0") }, { cmd: leg("a1") }]);
    store.append(batchB, [{ cmd: leg("b0") }, { cmd: leg("b1") }]);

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
    store.append(batchA, [{ cmd: leg("a0") }, { cmd: leg("a1") }]);
    store.append(batchB, [{ cmd: leg("b0") }, { cmd: leg("b1") }]);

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

/**
 * A fixed clock for the feasibility tests. Every expected number below is arithmetic
 * against THIS instant, so the assertions are exact rather than approximate.
 */
const NOW_MS = 1_800_000_000_000;
const NOW_SECONDS = NOW_MS / 1000;

/** A signed-command shape carrying its own TTL, the way `append()` receives it. */
function cmdExpiring(creationTime: number, ttl: number): { cmd: string } {
  return { cmd: JSON.stringify({ meta: { creationTime, ttl } }) };
}

describe("BatchStore — mined rows are deleted behind a durable count", () => {
  it("markMined() removes the item row entirely while status().mined still reports it", () => {
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: leg("x") }, { cmd: leg("y") }]);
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
    first.append(batchId, [{ cmd: leg("x") }, { cmd: leg("y") }]);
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
    store.append(batchId, [{ cmd: leg("first") }]);
    store.markMined(batchId, 0);

    expect(store.append(batchId, [{ cmd: leg("second") }])).toEqual({ accepted: 1 });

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

    store.append(batchId, [{ cmd: leg("a") }, { cmd: leg("b") }]);
    expect(appendedColumn(batchId)).toBe(2);

    store.markMined(batchId, 0);
    store.append(batchId, [{ cmd: leg("c") }]);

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
    store.append(batchId, [{ cmd: leg("a") }]);
    store.finalize(batchId, 1);

    store.append(batchId, [{ cmd: leg("late") }]);

    expect(appendedColumn(batchId)).toBe(1);
  });

  it("markMined() on an unknown index leaves mined at 0 — no phantom increment", () => {
    // mined_count is the only record a mined item ever existed; a blind increment would
    // let a stray call inflate a batch's totals forever.
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: leg("x") }]);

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
    store.append(batchId, [{ cmd: leg("0") }, { cmd: leg("1") }, { cmd: leg("2") }, { cmd: leg("3") }, { cmd: leg("4") }]);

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
    store.append(batchId, [{ cmd: leg("0") }, { cmd: leg("1") }, { cmd: leg("2") }]);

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
    store.append(older, [{ cmd: leg("o0") }, { cmd: leg("o1") }, { cmd: leg("o2") }]);
    const newer = store.create(2);
    store.append(newer, [{ cmd: leg("n0") }, { cmd: leg("n1") }]);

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
    const [first, second] = [leg({ signed: "bytes-123" }), leg({ signed: "bytes-456" })];
    store.append(batchId, [{ cmd: first }, { cmd: second }]);
    store.markPlaced(batchId, 0, "req-key-1", "node-a");

    const [placed] = store.allPlacedAcrossBatches();

    expect(placed.item.cmd).toBeUndefined();
    // Structurally still a BatchItem, carrying exactly what the reconciler needs.
    expect(placed).toEqual({
      batchId,
      item: { index: 0, cmd: undefined, state: "placed", requestKey: "req-key-1", targetId: "node-a" },
    });
    // ...and the payload itself is untouched on the paths that actually resubmit it.
    expect(store.allQueuedAcrossBatches()[0].item.cmd).toEqual(second);
  });
});

describe("BatchStore — indexed expiry sweep", () => {
  it("sweepExpired() flips only rows strictly past their own expires_at and returns the count", () => {
    // The expiries are relative to the store's own clock because `append` now refuses a
    // chunk it cannot deliver, and legs dated 1970 are refused as already dead. The
    // boundary under test (now === expires_at is NOT yet expired) is unchanged; only the
    // instant the fixture is built around moved.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(1);
    store.append(batchId, [
      { cmd: cmdExpiring(NOW_SECONDS, 100), referenceTag: "ref-expired" }, // expires at NOW+100
      { cmd: cmdExpiring(NOW_SECONDS, 500) }, // expires at NOW+500
    ]);
    // The NULL-expiry row the sweep must never touch. Written directly because the append
    // door now refuses an unreadable TTL — such rows exist only from before that check,
    // which is exactly the population this clause protects.
    insertLegacyNullExpiryRowsAt(batchId, 2, 1);

    // Boundary: now === expires_at is not yet expired.
    expect(store.sweepExpired(NOW_SECONDS + 100)).toBe(0);
    expect(store.status(batchId)!.queued).toBe(3);

    expect(store.sweepExpired(NOW_SECONDS + 101)).toBe(1);

    const status = store.status(batchId)!;
    expect(status.queued).toBe(2);
    expect(status.expiredUndelivered).toEqual([{ index: 0, referenceTag: "ref-expired" }]);
    expect(store.queuedItems(batchId).map((i) => i.index)).toEqual([1, 2]);
  });

  it("sweepExpired() clears the swept row's cmd and never touches a placed item", () => {
    // Same fixture move as above: appendable legs, dated against the store's clock.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(1);
    store.append(batchId, [
      { cmd: cmdExpiring(NOW_SECONDS, 100) },
      { cmd: cmdExpiring(NOW_SECONDS, 100) },
    ]);
    store.markPlaced(batchId, 1, "req-1", "node-a");

    expect(store.sweepExpired(NOW_SECONDS + 5000)).toBe(1);

    expect(store.allPlacedAcrossBatches().map((x) => x.item.index)).toEqual([1]);
    expect(store.status(batchId)!.expiredUndelivered).toEqual([{ index: 0, referenceTag: undefined }]);
  });
});

describe("BatchStore — pruning completed batches", () => {
  it("prune() deletes a completed batch and its item rows once it is older than the retention window", () => {
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: leg("mined-one") }, { cmd: leg("doomed-one") }]);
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
    // Written directly: the append door refuses unreadable TTLs now, so this population is
    // precisely the legacy rows nothing else can ever reclaim — which is why age-based
    // retirement has to exist at all.
    insertLegacyNullExpiryRowsAt(batchId, 0, 2);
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
    store.append(batchId, [{ cmd: leg("x") }]);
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
    // FIXED clock, not Date.now(). This test used to read the wall clock AFTER
    // create()+append(), so any millisecond those writes took made the stored
    // `created_at` older than the cutoff and the batch was pruned — a race that
    // fired intermittently and got likelier as the append path grew more work.
    // The intent is a boundary assertion, not a timing one.
    const createdAt = Date.UTC(2026, 11, 29, 0, 0, 0);
    const store = new BatchStore({ filePath: path(), now: () => createdAt });
    const batchId = store.create(1);
    // The envelope's creationTime must come from the SAME clock as the store, or
    // the expiry door reads it as beyond the 48 h ceiling and refuses the append.
    store.append(batchId, [
      {
        // The ENVELOPE object, matching `leg()` — `expiryOf` reads `cmd.cmd`, so a
        // bare JSON string here is an unreadable TTL and the chunk is refused.
        cmd: {
          cmd: JSON.stringify({
            payload: "still-being-uploaded",
            meta: { creationTime: Math.floor(createdAt / 1000), ttl: 172_800 },
          }),
        },
      },
    ]);

    expect(store.prune(createdAt + ABANDONED_BATCH_TTL_MS - 1)).toBe(0);

    expect(store.status(batchId)!.queued).toBe(1);
    expect(itemRowCount()).toBe(1);
  });

  it("prune() leaves a batch with a still-queued item untouched, however old", () => {
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(1);
    store.append(batchId, [{ cmd: leg("mined-one") }, { cmd: leg("still-waiting") }]);
    store.finalize(batchId, 2);
    store.markMined(batchId, 0);

    const now = 1_700_000_000_000;
    store.prune(now);

    expect(store.prune(now + BATCH_SUMMARY_RETENTION_MS * 10)).toBe(0);
    expect(store.status(batchId)!.queued).toBe(1);
  });
});

/** Append `n` items in `chunk`-sized pieces, the way a real chunked ingestion arrives. */
function appendChunked(
  store: BatchStore,
  batchId: string,
  n: number,
  chunk = 1000,
  make: (size: number) => Array<{ cmd: unknown }> = (size) =>
    Array.from({ length: size }, (_, i) => ({ cmd: leg(`leg-${i}`) })),
): void {
  for (let sent = 0; sent < n; sent += chunk) {
    const size = Math.min(chunk, n - sent);
    expect(store.append(batchId, make(size))).toEqual({ accepted: size });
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

    const refused = store.append(batchId, [{ cmd: leg("would-be-25000") }, { cmd: leg("would-be-25001") }]);

    expect(refused).toHaveProperty("error");
    const error = (refused as { error: string }).error;
    // All three numbers, so a caller knows how much still fits without guessing.
    expect(error).toContain("24999 items already appended + 2 incoming");
    expect(error).toContain("25000");
    // The boundary itself is legal: the refusal is about crossing, not about reaching.
    expect(store.append(batchId, [{ cmd: leg("the-25000th") }])).toEqual({ accepted: 1 });
    expect(store.status(batchId)!.queued).toBe(MAX_BATCH_ITEMS);
    expect(store.append(batchId, [{ cmd: leg("the-25001st") }])).toHaveProperty("error");
    expect(appendedColumn(batchId)).toBe(MAX_BATCH_ITEMS);
  });

  it("a refused over-capacity append inserts NOTHING — not even the part of the chunk that would have fitted", () => {
    // 24,999 appended + a 2-item chunk: the first item fits. A per-item check inside the
    // insert loop would take it and refuse the second, leaving the caller with a batch
    // whose count it cannot predict and a chunk it cannot safely retry.
    const store = new BatchStore({ filePath: path() });
    const batchId = store.create(0);
    appendChunked(store, batchId, MAX_BATCH_ITEMS - 1);

    store.append(batchId, [{ cmd: leg("fits") }, { cmd: leg("does-not-fit") }]);

    expect(store.status(batchId)!.queued).toBe(MAX_BATCH_ITEMS - 1);
    expect(itemRowCount()).toBe(MAX_BATCH_ITEMS - 1);
    // The counter IS the index allocator: an increment without rows leaves a permanent hole.
    expect(appendedColumn(batchId)).toBe(MAX_BATCH_ITEMS - 1);
  });

  it("MAX_BATCH_ITEMS is 25,000 — the derived limit, not a round number", () => {
    // What admission actually enforces is drain x 2.5 (the reserved recovery window), so
    // 25,000 legs consume 127,551 s of the 172,800 s ceiling — 74%, a 1.35x margin — and
    // need a TTL of at least 127,552 s. The largest batch any TTL could satisfy is 33,868;
    // 33,869 would need 172,801 s, one second past the ceiling.
    expect(MAX_BATCH_ITEMS).toBe(25_000);
  });
});

/** `n` items that all expire `inSeconds` after {@link NOW_SECONDS}. */
const expiringIn = (n: number, inSeconds: number) =>
  // The whole `{cmd}` envelope, not its inner string: `expiryOf` reads `cmd.cmd`.
  Array.from({ length: n }, () => ({ cmd: cmdExpiring(NOW_SECONDS, inSeconds) }));

/**
 * Park `n` undelivered legs in another batch, each with a full 48 h TTL — legal to append
 * (a 48 h deadline clears any projection this suite builds) and undelivered, so they are
 * backlog ahead of every other batch.
 */
function parkAhead(store: BatchStore, n: number): string {
  const other = store.create(0);
  expect(store.append(other, expiringIn(n, 172_800))).toEqual({ accepted: n });
  return other;
}

describe("BatchStore — finalize refuses a batch that cannot physically drain before it expires", () => {
  it("is derived against 0.49 legs/sec — the conservative measured absorption rate", () => {
    // 753 legs / ~30 min at 57% block fullness = 0.418/sec -> 0.73/sec at 100%; the same
    // arithmetic at the 119k-gas step-12 profile gives 0.49. A planner may route either, so
    // feasibility is judged against the slower one.
    expect(CHAIN_ABSORPTION_LEGS_PER_SEC).toBe(0.49);
  });

  it("refuses a batch whose drain outlasts its earliest expiry, naming every number, and leaves it NOT finalized", () => {
    // Ingestion itself takes time, and finalize re-checks against the clock as it stands
    // when the batch is complete: 1000 legs with a 6000 s deadline needed 5102 s (2041 s of
    // drain plus its reserved recovery window) and fitted when they were appended, but 20
    // minutes of chunked upload later they no longer do.
    // Refusing here is the whole point — the alternative is discovering it hours later as a
    // pile of dead legs that must be rebuilt and re-signed, because TTL lives inside the
    // signed payload.
    let now = NOW_MS;
    const store = new BatchStore({ filePath: path(), now: () => now });
    const batchId = store.create(0);
    expect(store.append(batchId, expiringIn(1000, 6000))).toEqual({ accepted: 1000 });
    now = NOW_MS + 1200 * 1000;

    const result = store.finalize(batchId, 1000);

    expect(result).toHaveProperty("error");
    const error = (result as { error: string }).error;
    expect(error).toContain("1000 legs in this batch");
    expect(error).toContain("0 undelivered legs ahead"); // nothing else in the system
    expect(error).toContain("needing 5103 s (a 2041 s drain");
    expect(error).toContain(String(NOW_SECONDS + 6000)); // the deadline, in epoch seconds
    expect(error).toContain("— 303 s too late"); // the shortfall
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

  it("uses the EARLIEST expiry even when it is in the middle of the append order, not the first or the last", () => {
    // 400 generous legs, one tight leg, 400 more generous ones. Taking the first item's
    // expiry, the last item's, or MAX instead of MIN all yield a 48 h deadline here, which
    // 1635 s of drain clears easily — so each of those bugs passes this batch silently
    // while the one leg that matters is already doomed.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);
    store.append(batchId, expiringIn(400, 172_800));
    store.append(batchId, expiringIn(1, 5000)); // the earliest expiry in the batch
    store.append(batchId, expiringIn(400, 172_800));
    // 801 legs need 4087 s (drain + reserve) and fit inside 5000 s, so every append above
    // was legal. What tips the batch over is the 200 legs that joined the queue afterwards —
    // which is also why finalize must re-run the projection rather than trust ingestion.
    parkAhead(store, 200);

    const result = store.finalize(batchId, 801);

    expect(result).toHaveProperty("error");
    const error = (result as { error: string }).error;
    expect(error).toContain(String(NOW_SECONDS + 5000));
    expect(error).not.toContain(String(NOW_SECONDS + 172_800));
    expect(error).toContain("needing 5108 s (a 2043 s drain"); // 1001 legs / 0.49, reserved
    expect(error).toContain("— 108 s too late"); // the shortfall
    expect(store.status(batchId)!.finalized).toBe(false);
  });

  it("HEADLINE: two batches that each pass in isolation are refused when finalized back-to-back with the first still undelivered", () => {
    // The evasion the count cap pushes callers toward: split 100k into four 25k batches and
    // finalize them concurrently. Each passes its own check while the aggregate is far past
    // the TTL ceiling — the filler drains ONE shared queue, so the backlog, not the batch,
    // is the real queue. 4500 legs need 9184 s and 2000 need 4082, both inside the 10,000 s
    // deadline; together 6500 legs need 13,265 s and nothing can save the second batch.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    // Concurrent, which is how the evasion is actually performed: this batch is appended
    // first (2000 legs need 10,205 s once the recovery window is reserved, inside their
    // 12,000 s TTL — legal), and the sibling 4500-leg batch, whose own 48 h TTL makes it
    // legal too, lands in the shared queue while this one is still being ingested. Together
    // the 6,500 legs need 33,164 s, which neither batch can see from its own numbers.
    const mine = store.create(0);
    expect(store.append(mine, expiringIn(2000, 12_000))).toEqual({ accepted: 2000 });
    parkAhead(store, 4500);

    const result = store.finalize(mine, 2000);

    expect(result).toHaveProperty("error");
    const error = (result as { error: string }).error;
    expect(error).toContain("2000 legs in this batch");
    expect(error).toContain("4500 undelivered legs ahead"); // the sibling batch
    expect(error).toContain("6500 legs projected"); // the aggregate neither batch sees alone
    expect(error).toContain("needing 33164 s (a 13266 s drain");
    expect(error).toContain("— 21164 s too late"); // the shortfall
    // When the queue ahead dominates, the message must say so: the caller's lever is
    // waiting, not splitting — splitting is what got it here.
    expect(error).toContain("AHEAD");
    expect(error).toContain("roughly 9184 s (2.6 h)");
    expect(store.status(mine)!.finalized).toBe(false);
  });

  it("counts PLACED legs in the backlog ahead, not only queued ones", () => {
    // A placed-but-unmined leg still consumes the chain's absorption capacity ahead of this
    // batch. Counting only 'queued' would make the projection drop to zero the moment the
    // filler hands the backlog to the nodes — precisely when it is most real.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);
    expect(store.append(batchId, expiringIn(1400, 7500))).toEqual({ accepted: 1400 });

    // 100 legs join the queue ahead and are then handed to a node, so NOTHING ahead of this
    // batch is still 'queued' — a queued-only count would see an empty system.
    const ahead = parkAhead(store, 100);
    for (let i = 0; i < 100; i++) store.markPlaced(ahead, i, `req-${i}`, "node-a");
    expect(store.status(ahead)!.queued).toBe(0);

    const result = store.finalize(batchId, 1400);

    // 1400 alone needs 7143 s (drain + reserve) and passes; 1500 needs 7653 s and does not.
    expect(result).toHaveProperty("error");
    const error = (result as { error: string }).error;
    expect(error).toContain("100 undelivered legs ahead"); // the placed legs
    expect(error).toContain("1500 legs projected");
    expect(error).toContain("— 154 s too late"); // the shortfall
    expect(store.status(batchId)!.finalized).toBe(false);
  });

  it("EXCLUDES the batch being finalized from the backlog ahead, so its own legs are never counted twice", () => {
    // The same 1400-leg, 7500 s batch as above, alone in the system: 7143 s of drain and
    // reserve, inside its deadline, accepted. Counting its own queued rows as "pending
    // ahead" would double the projection to 14,286 s and refuse a feasible batch.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);
    store.append(batchId, expiringIn(1400, 7500));

    expect(store.finalize(batchId, 1400)).toEqual({ ok: true, total: 1400 });
    expect(store.status(batchId)!.finalized).toBe(true);
  });
});

describe("BatchStore — append refuses legs the backlog ahead cannot deliver", () => {
  it("refuses on the FIRST append when the backlog ahead is already too long — ZERO legs enter the system", () => {
    // The filler drains `state = 'queued'` across all batches whether or not they are
    // finalized, so delivery begins at the first append, not at finalize: by the time
    // finalize could refuse, 25,000 legs are already queued and already being placed.
    // Checking the same projection here is what makes the control preventive.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    parkAhead(store, 9000);
    const batchId = store.create(0);

    const result = store.append(batchId, expiringIn(500, 3000));

    expect(result).toHaveProperty("error");
    // Reached the backlog projection, not the per-leg expiry check: every leg here is
    // alive, so the two checks compose rather than one shadowing the other.
    expect(result).toMatchObject({ reason: "ttl-infeasible-on-append" });
    const error = (result as { error: string }).error;
    expect(error).toContain("500"); // the incoming chunk
    expect(error).toContain("9000"); // the backlog ahead
    expect(error).toContain("9500"); // projected
    expect(error).toContain("needing 48470 s (a 19388 s drain");
    expect(error).toContain(String(NOW_SECONDS + 3000)); // the deadline it misses
    expect(error).toContain("— 45470 s too late");
    // The remedy has to be unmistakable, and it is not "send smaller chunks".
    expect(error).toContain("WAIT for the 9000 legs ahead to drain");
    // A bare leg count is not actionable for someone on call; the expected wait is.
    expect(error).toContain("roughly 18368 s (5.1 h)");
    // Nothing entered: not the chunk, not part of it, and not the index allocator.
    expect(store.status(batchId)!.queued).toBe(0);
    expect(appendedColumn(batchId)).toBe(0);
    expect(itemRowCount()).toBe(9000);
  });

  it("accepts the SAME chunk into an empty system — it is the backlog ahead that refuses it, not the chunk", () => {
    // 500 legs need 2551 s once the recovery window is reserved, and have 3000 s: identical
    // request, no backlog, accepted. Without this the refusal above could be a size cap
    // wearing a feasibility message.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);

    expect(store.append(batchId, expiringIn(500, 3000))).toEqual({ accepted: 500 });
    expect(store.status(batchId)!.queued).toBe(500);
  });

  it("takes the deadline from the INCOMING chunk when that chunk carries the earliest expiry", () => {
    // The stored rows all have 48 h; the arriving leg has 60 s. Judging only the rows
    // already in the table reads a 48 h deadline, accepts the leg, and lets a batch that is
    // already undeliverable keep growing — the chunk's own `expiryOf` must count.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);
    expect(store.append(batchId, expiringIn(1000, 172_800))).toEqual({ accepted: 1000 });

    const result = store.append(batchId, expiringIn(1, 60));

    expect(result).toHaveProperty("error");
    const error = (result as { error: string }).error;
    expect(error).toContain(String(NOW_SECONDS + 60));
    expect(error).not.toContain(String(NOW_SECONDS + 172_800));
    expect(error).toContain("needing 5108 s (a 2043 s drain"); // 1001 legs / 0.49, reserved
    expect(error).toContain("— 5048 s too late");
    expect(store.status(batchId)!.queued).toBe(1000);
  });

  it("lets the capacity refusal take precedence when both apply, so a 413 never silently becomes a 400", () => {
    // 24,999 stored + a 2-leg chunk that is BOTH over the cap and undeliverable. The cap is
    // the actionable one (the caller must start a new batch); reporting feasibility instead
    // would downgrade the status code the client keys off.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);
    appendChunked(store, batchId, MAX_BATCH_ITEMS - 1, 1000, (n) => expiringIn(n, 172_800));

    const result = store.append(batchId, expiringIn(2, 60));

    expect(result).toMatchObject({ reason: "over-capacity" });
    expect((result as { error: string }).error).toContain("capacity");
    expect(store.status(batchId)!.queued).toBe(MAX_BATCH_ITEMS - 1);
  });
});

/**
 * `n` legs, of which the ones at `expiredIndices` are already past their own deadline and
 * the rest have a full 48 h left — a chunk mid-upload, where a leg signed early with a
 * tight TTL has lapsed while its siblings are perfectly deliverable.
 */
const error_of = (result: unknown): string => (result as { error: string }).error;

const chunkWithExpiredAt = (n: number, expiredIndices: number[]) =>
  Array.from({ length: n }, (_, i) => ({
    cmd: cmdExpiring(NOW_SECONDS, expiredIndices.includes(i) ? -60 : 172_800),
  }));

describe("BatchStore — append names the already-expired legs instead of condemning the chunk", () => {
  it("ONE already-expired leg must not poison the other 999 — the refusal names that leg's index, not a verdict on the chunk", () => {
    // The hub signs 25,000 legs and uploads them over ~20 minutes, so a leg signed early
    // with a tight TTL can lapse mid-upload. Taking the MIN expiry across the chunk would
    // drag the deadline into the past and refuse all 1000 with a message naming no index —
    // the same failure class as the v3.4.1 regression where one rejected transaction stood
    // down a healthy node. The caller must be told WHICH leg to re-sign.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);

    const result = store.append(batchId, chunkWithExpiredAt(1000, [437]));

    expect(result).toMatchObject({ reason: "legs-already-expired" });
    const error = (result as { error: string }).error;
    expect(error).toContain("437");
    // The 999 deliverable legs are not stored either — all-or-nothing, as for every other
    // refusal, so the caller retries one known chunk rather than reconciling a partial take.
    expect(store.status(batchId)!.queued).toBe(0);
    expect(appendedColumn(batchId)).toBe(0);
    expect(itemRowCount()).toBe(0);
  });

  it("names EVERY expired leg when several have lapsed", () => {
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);

    const result = store.append(batchId, chunkWithExpiredAt(1000, [3, 17, 998]));

    const error = (result as { error: string }).error;
    expect(error).toContain("cmds array: 3, 17, 998.");
    expect(error).toContain("3 of its 1000 legs"); // how many lapsed, out of how many
  });

  it("lists the first 10 expired legs and says how many more, so a wholly-stale chunk cannot emit a 1,000-index message", () => {
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);

    const result = store.append(batchId, chunkWithExpiredAt(1000, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]));

    const error = (error_of(result));
    expect(error).toContain("0, 1, 2, 3, 4, 5, 6, 7, 8, 9");
    expect(error).toContain("and 2 more");
    expect(error).not.toContain("10, 11");
  });

  it("reports indices relative to the INCOMING CHUNK, not to the batch — the caller numbers its own cmds array from 0", () => {
    // A caller cannot act on a batch-relative index: it never sees one. After a legal
    // 5-leg chunk, the next chunk's third leg is batch index 7 and chunk index 2; only 2
    // identifies anything in the array the caller just sent.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);
    expect(store.append(batchId, expiringIn(5, 172_800))).toEqual({ accepted: 5 });

    const result = store.append(batchId, chunkWithExpiredAt(4, [2]));

    const error = error_of(result);
    // The phrase, not a bare digit: a batchId UUID can contain any digit at all.
    expect(error).toContain("cmds array: 2.");
    expect(error).not.toContain("cmds array: 7");
    expect(store.status(batchId)!.queued).toBe(5);
  });

  it("lets the capacity refusal take precedence over an already-expired chunk too", () => {
    // Both apply; the cap is the one the caller must act on first (start a new batch), and
    // it is their 413. A 400 here would send them re-signing legs into a full batch.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);
    appendChunked(store, batchId, MAX_BATCH_ITEMS - 1, 1000, (n) => expiringIn(n, 172_800));

    const result = store.append(batchId, chunkWithExpiredAt(2, [0, 1]));

    expect(result).toMatchObject({ reason: "over-capacity" });
    expect(store.status(batchId)!.queued).toBe(MAX_BATCH_ITEMS - 1);
  });
});

describe("BatchStore — admission reserves the recovery window a lost leg needs", () => {
  it("refuses a batch admitted with ZERO recovery window — slack above 1.0x drain but under 2.5x is not enough", () => {
    // The review's numbers. 5000 legs expiring in 11,000 s: a 10,204 s drain, so the old
    // `now + drain <= deadline` test admitted them with 796 s to spare. But the filler only
    // convicts a lost leg at 1.5x drain (15,306 s) and then needs a further 1.0x to re-place
    // and mine it. A leg the node silently truncated at t=0 — placed-looking, with a request
    // key, never mining — would be convicted 4,306 s AFTER its TTL had already lapsed, and
    // `sweepExpired` never sees it because it only touches `queued` rows. Admission must
    // reserve the window that recovery depends on: (N / rate) * (1 + LOST_FACTOR).
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);

    const result = store.append(batchId, expiringIn(5000, 11_000));

    expect(result).toMatchObject({ reason: "ttl-infeasible-on-append" });
    const error = error_of(result);
    // The figure quoted must be the figure checked, or the handoff message misleads.
    expect(error).toContain("needing 25511 s (a 10205 s drain");
    expect(error).toContain("— 14511 s too late");
    // H1: with nothing ahead, "wait for the backlog" would be advice about nothing. The
    // chunk's own volume is the only problem, so the remedy must name what WOULD fit.
    expect(error).toContain("at most 2156 more legs");
    expect(error).not.toContain("WAIT");
    expect(store.status(batchId)!.queued).toBe(0);
  });

  it("still admits the same batch when the slack clears 2.5x drain", () => {
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);

    expect(store.append(batchId, expiringIn(5000, 30_000))).toEqual({ accepted: 5000 });
  });

  it("admits EXACTLY 2.5x drain — the inequality is <=, so the boundary case is deliverable", () => {
    // 49 legs drain in exactly 100 s, so the reserved requirement is exactly 250 s. One
    // second less is refused: this pins which side of the boundary is admitted, which a
    // ">= vs >" slip would otherwise flip silently.
    expect(49 / CHAIN_ABSORPTION_LEGS_PER_SEC).toBe(100);
    // One store per side of the boundary: the admitted 49 legs would otherwise be backlog
    // ahead of the second case and change the very projection under test.
    const admits = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const refuses = new BatchStore({ filePath: join(dir, "boundary.db"), now: () => NOW_MS });

    expect(admits.append(admits.create(0), expiringIn(49, 250))).toEqual({ accepted: 49 });
    expect(refuses.append(refuses.create(0), expiringIn(49, 249))).toMatchObject({
      reason: "ttl-infeasible-on-append",
    });

    refuses.close();
  });

  it("LOST_FACTOR is 1.5 and lives with the absorption rate — one home for the physical model", () => {
    // It is now on both sides of the same inequality: the filler convicts a lost leg at
    // drain x LOST_FACTOR, and admission reserves drain x (1 + LOST_FACTOR) so that
    // conviction always leaves a full re-drain inside the TTL. Two copies could drift.
    expect(LOST_FACTOR).toBe(1.5);
    // The cap is what keeps the factor safe: 25,000 legs need 127,551 s of drain +
    // recovery, inside chainweb's 172,800 s ceiling with ~12.6 h spare.
    expect((MAX_BATCH_ITEMS / CHAIN_ABSORPTION_LEGS_PER_SEC) * (1 + LOST_FACTOR)).toBeLessThan(172_800);
  });
});

/**
 * Rows written straight to the table with `expires_at IS NULL`, the way they exist on disk
 * from before the append door started refusing unreadable TTLs. Mirrors exactly what
 * `append` does — insert plus the batch's own index counter — so `status`, `finalize` and
 * the sweep see a batch indistinguishable from a legacy one.
 */
function insertLegacyNullExpiryRowsAt(batchId: string, startIdx: number, n: number): void {
  const db = getBroadcastDb(path());
  const insert = db.prepare(
    "INSERT INTO batch_items (batch_id, idx, cmd, state, expires_at)" +
      " VALUES (?, ?, ?, 'queued', NULL)",
  );
  for (let i = 0; i < n; i++) {
    insert.run(batchId, startIdx + i, JSON.stringify(`legacy-no-ttl-${startIdx + i}`));
  }
  db.prepare("UPDATE batches SET appended = appended + ? WHERE batch_id = ?").run(n, batchId);
}

/** `n` legs, of which the ones at `badIndices` carry a TTL Pythia cannot read. */
const chunkWithUnreadableAt = (n: number, badIndices: number[]) =>
  Array.from({ length: n }, (_, i) =>
    badIndices.includes(i)
      ? // The real-world bug: `ttl` serialised as a STRING. `expiryOf` refuses it, exactly
        // as `isExpired` does, and the row would store `expires_at IS NULL`.
        { cmd: JSON.stringify({ meta: { creationTime: NOW_SECONDS, ttl: "172800" } }) }
      : { cmd: cmdExpiring(NOW_SECONDS, 172_800) },
  );

describe("BatchStore — append refuses legs whose TTL cannot be read", () => {
  it("refuses a WHOLE-CHUNK unreadable payload: immune to the feasibility check while inflating everyone else's projection", () => {
    // The cross-consumer denial of service. A NULL-expiry row sets no deadline, so its own
    // batch can never be refused at any size, yet `undeliveredOutsideBatch` counts it — so
    // it inflates the projection that refuses every OTHER consumer on a shared gateway.
    // `sweepExpired` skips it too (`expires_at IS NOT NULL`), so it sits queued, is offered
    // to nodes forever, and is reclaimed only by the 7-day abandoned-batch prune.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);

    const result = store.append(batchId, chunkWithUnreadableAt(1000, [...Array(1000).keys()]));

    expect(result).toMatchObject({ reason: "legs-unreadable-ttl" });
    expect(store.status(batchId)!.queued).toBe(0);
    expect(itemRowCount()).toBe(0);
  });

  it("names the ONE unreadable leg by chunk index and stores none of the other 999", () => {
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);

    const result = store.append(batchId, chunkWithUnreadableAt(1000, [612]));

    expect(result).toMatchObject({ reason: "legs-unreadable-ttl" });
    const error = error_of(result);
    expect(error).toContain("cmds array: 612.");
    // The remedy names the actual client bug: numbers serialised as strings.
    expect(error).toContain("meta.creationTime");
    expect(error).toContain("meta.ttl");
    expect(store.status(batchId)!.queued).toBe(0);
    expect(appendedColumn(batchId)).toBe(0);
    expect(itemRowCount()).toBe(0);
  });

  it("is checked BEFORE the already-expired classification — an unreadable deadline cannot be judged expired or not", () => {
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);
    const chunk = [
      { cmd: cmdExpiring(NOW_SECONDS, 172_800) },
      { cmd: cmdExpiring(NOW_SECONDS, -60) }, // already expired
      { cmd: JSON.stringify({ meta: { creationTime: NOW_SECONDS, ttl: "172800" } }) }, // unreadable
    ];

    expect(store.append(batchId, chunk)).toMatchObject({ reason: "legs-unreadable-ttl" });
  });

  it("still yields the capacity 413 when the chunk is BOTH over the cap and unreadable", () => {
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);
    appendChunked(store, batchId, MAX_BATCH_ITEMS - 1, 1000, (n) => expiringIn(n, 172_800));

    expect(store.append(batchId, chunkWithUnreadableAt(2, [0, 1]))).toMatchObject({
      reason: "over-capacity",
    });
  });

  it("finalize still accepts a batch of legacy NULL-expiry rows — the door is an APPEND check only", () => {
    // Acceptance criterion 4 is unchanged: rows written before this check exist on disk and
    // their batch must still be completable. Only the door is closed; finalize is not
    // retroactive, or an upgrade would strand every batch mid-ingestion.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);
    insertLegacyNullExpiryRowsAt(batchId, 0, 1000);

    expect(store.finalize(batchId, 1000)).toEqual({ ok: true, total: 1000 });
    expect(store.status(batchId)!.finalized).toBe(true);
  });
});

describe("BatchStore — the projection is per CHAIN, like the absorption rate it is built on", () => {
  it("a large chain-0 backlog does not refuse a chain-7 chunk — one chain's legs consume none of another's block gas", () => {
    // CHAIN_ABSORPTION_LEGS_PER_SEC is derived from ONE chain's block gas budget, so legs
    // queued for chain 0 cannot slow chain 7 at all. Counting them together over-states the
    // projection by up to the number of chains in play (10x on a full fan-out), and every
    // refusal it produces is false. Every other fixture in this file uses create(0), which
    // is exactly why this was invisible.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const chain0 = store.create(0);
    expect(store.append(chain0, expiringIn(9000, 172_800))).toEqual({ accepted: 9000 });

    const chain7 = store.create(7);

    // 500 legs on their own chain need 2551 s and have 3000 s: deliverable, and the 9000
    // legs waiting on chain 0 have nothing to do with it.
    expect(store.append(chain7, expiringIn(500, 3000))).toEqual({ accepted: 500 });
    expect(store.finalize(chain7, 500)).toEqual({ ok: true, total: 500 });
  });

  it("still counts a SAME-chain sibling batch, so the concurrent-batch evasion stays closed per chain", () => {
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const sibling = store.create(7);
    expect(store.append(sibling, expiringIn(9000, 172_800))).toEqual({ accepted: 9000 });

    const mine = store.create(7);

    expect(store.append(mine, expiringIn(500, 3000))).toMatchObject({
      reason: "ttl-infeasible-on-append",
    });
  });
});

describe("BatchStore — append refuses an expiry beyond the chain's own TTL ceiling", () => {
  it("refuses a leg whose creationTime is in MILLISECONDS — the mirror image of the unreadable-TTL bypass", () => {
    // `Date.now()` instead of `Date.now() / 1000` yields expires_at ~1.8e12: non-null and
    // not past, so it clears both other per-leg doors, makes the shortfall hugely negative
    // at any batch size, is never swept, is rejected by every node, and sits queued
    // inflating every other consumer's projection until the 7-day prune. Same blast radius
    // as the NULL case, same accidental cause, opposite end of the number line.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);
    const chunk = [
      { cmd: cmdExpiring(NOW_SECONDS, 172_800) },
      { cmd: cmdExpiring(NOW_MS, 172_800) }, // creationTime in ms
    ];

    const result = store.append(batchId, chunk);

    expect(result).toMatchObject({ reason: "legs-expiry-too-far" });
    const error = error_of(result);
    expect(error).toContain("cmds array: 1.");
    expect(error).toContain("epoch SECONDS, not milliseconds");
    expect(error).toContain(String(MAX_CHAIN_TTL_SECONDS));
    expect(store.status(batchId)!.queued).toBe(0);
    expect(itemRowCount()).toBe(0);
  });

  it("accepts a leg sitting exactly ON the 48 h ceiling — chainweb admits it, so Pythia must too", () => {
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);

    expect(store.append(batchId, expiringIn(1, MAX_CHAIN_TTL_SECONDS))).toEqual({ accepted: 1 });
  });
});

describe("BatchStore — the injected clock governs every time-dependent write", () => {
  it("create() stamps created_at from the injected clock, so prune() cannot retire a batch it just created", () => {
    // Fixtures run at NOW_MS, ~18 days ahead of real time, against a 7-day abandoned TTL.
    // With created_at coming from Date.now() while prune() is driven by the injected clock,
    // a freshly created batch is already "abandoned" at birth.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);
    store.append(batchId, expiringIn(1, 172_800));

    expect(store.prune(NOW_MS)).toBe(0);
    expect(store.status(batchId)!.queued).toBe(1);
  });
});

describe("BatchStore — the already-expired door agrees with the sweep's boundary", () => {
  it("accepts a leg whose expiry equals NOW — strictly-past everywhere, or the door and the sweep disagree", () => {
    // `sweepExpired` and `ttl.ts`'s `isExpired` both use strictly-past, documented as a
    // deliberate conservative choice (the chain is the final arbiter). A door at `<=` would
    // refuse a boundary-second leg that the identical stored row is kept and offered for.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const batchId = store.create(0);

    expect(store.append(batchId, expiringIn(1, 0))).toEqual({ accepted: 1 });
    expect(store.status(batchId)!.queued).toBe(1);
  });
});

describe("BatchStore — finalize says which half is infeasible, and only what it checked", () => {
  it("names BOTH halves when the batch is infeasible alone AND the backlog ahead is too long — waiting cannot fix it", () => {
    // "This batch is deliverable on its own — wait for the backlog to drain" is a factual
    // claim, and picking that branch on `ahead > own` alone can assert it about a batch that
    // is already infeasible by itself. Waiting is then the one thing that cannot work.
    let now = NOW_MS;
    const store = new BatchStore({ filePath: path(), now: () => now });
    const mine = store.create(0);
    expect(store.append(mine, expiringIn(2000, 12_000))).toEqual({ accepted: 2000 });
    parkAhead(store, 4500);
    // 50 minutes of ingestion later, 2000 legs alone need 10,205 s and only 9,000 s remain.
    now = NOW_MS + 3000 * 1000;

    const result = store.finalize(mine, 2000);

    const error = error_of(result);
    expect(error).toContain("10205 s on their own");
    expect(error).toContain("9000 s");
    expect(error).toContain("smaller sequential waves");
    // The claim it must NOT make.
    expect(error).not.toContain("deliverable on its own");
    expect(store.status(mine)!.finalized).toBe(false);
  });
});
