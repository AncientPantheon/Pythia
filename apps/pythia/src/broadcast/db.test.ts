import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getBroadcastDb,
  installBroadcastSchema,
  withBroadcastTransaction,
  closeBroadcastDb,
  MAX_CHAIN_TTL_SECONDS,
  PLACEMENT_RETENTION_MS,
  BATCH_SUMMARY_RETENTION_MS,
  ABANDONED_BATCH_TTL_MS,
} from "./db.js";

let dir: string;
const path = () => join(dir, "broadcast.db");

/** Every handle this test opened, so each test leaves the module cache empty. */
const opened: string[] = [];
const open = (filePath: string) => {
  opened.push(filePath);
  return getBroadcastDb(filePath);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pythia-broadcast-db-"));
});
afterEach(() => {
  for (const filePath of opened) closeBroadcastDb(filePath);
  opened.length = 0;
  rmSync(dir, { recursive: true, force: true });
});

const objectNames = (db: ReturnType<typeof getBroadcastDb>, type: "table" | "index") =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = ?").pluck().all(type) as string[])
    .filter((name) => !name.startsWith("sqlite_"))
    .sort();

describe("broadcast db schema", () => {
  it("creates exactly the batches/batch_items/placements tables and their indexes", () => {
    const db = open(path());

    expect(objectNames(db, "table")).toEqual(["batch_items", "batches", "placements"]);
    // No single-column `idx_items_state`: the composite (state, expires_at) index serves a
    // state-only predicate identically (asserted below), so a second B-tree on the
    // most-mutated column would be maintained for nothing.
    expect(objectNames(db, "index")).toEqual([
      "idx_batches_completed_at",
      "idx_batches_open",
      "idx_items_state_expires",
      "idx_items_state_seq",
      "idx_placements_placed_at",
    ]);
  });

  it("batch_items.seq is a monotonic per-database counter that never reuses a deleted value", () => {
    // `seq` is what makes the cross-batch queued read FIFO *and* indexable. If a deleted
    // (mined) row's seq were handed out again, a freshly appended item could sort ahead
    // of items queued long before it.
    const db = open(path());
    const insert = db.prepare(
      "INSERT INTO batch_items (batch_id, idx, cmd, state) VALUES (?, ?, NULL, 'queued')",
    );
    insert.run("b-1", 0);
    insert.run("b-1", 1);
    const before = db.prepare("SELECT seq FROM batch_items WHERE idx = 1").pluck().get() as number;

    db.prepare("DELETE FROM batch_items").run();
    insert.run("b-2", 0);

    expect(db.prepare("SELECT seq FROM batch_items").pluck().get()).toBeGreaterThan(before);
  });

  it("a state-only item predicate is still index-served after dropping idx_items_state", () => {
    // The guard for dropping `idx_items_state`: either composite index leads with `state`,
    // so a bare `state = ?` lookup is still a SEARCH. If that ever regressed to a SCAN,
    // every queued/placed read would walk the whole table.
    const db = open(path());

    const plan = (
      db
        .prepare("EXPLAIN QUERY PLAN SELECT idx FROM batch_items WHERE state = 'queued'")
        .all() as Array<{ detail: string }>
    )
      .map((row) => row.detail)
      .join("\n");

    expect(plan).toMatch(/SEARCH batch_items USING (COVERING )?INDEX idx_items_state_\w+ \(state=\?\)/);
    expect(plan).not.toContain("SCAN");
  });

  it("opening a file that still carries the redundant idx_items_state drops it", () => {
    // Local dev files predate the drop; the install is a convergence, not create-if-missing.
    const db = open(path());
    db.exec("CREATE INDEX idx_items_state ON batch_items(state)");

    installBroadcastSchema(db);

    expect(objectNames(db, "index")).not.toContain("idx_items_state");
  });

  it("both retention predicates on batches are index-served, not full scans", () => {
    // `prune()` is documented as indexed and runs on the filler tick; before these indexes
    // existed, each retention DELETE scanned every batch summary in the file.
    const db = open(path());
    const plan = (sql: string) =>
      (db.prepare("EXPLAIN QUERY PLAN " + sql).all(1) as Array<{ detail: string }>)
        .map((row) => row.detail)
        .join("\n");

    // Which of the two batch indexes the planner picks is its business (it varies with
    // row counts); that neither predicate degrades to a SCAN is the property that matters.
    expect(plan("DELETE FROM batches WHERE completed_at IS NOT NULL AND completed_at < ?")).toMatch(
      /SEARCH batches USING INDEX idx_batches_\w+/,
    );
    expect(plan("DELETE FROM batches WHERE completed_at IS NULL AND created_at < ?")).toMatch(
      /SEARCH batches USING INDEX idx_batches_\w+/,
    );
  });

  it("installBroadcastSchema is idempotent — a second call does not throw and leaves the same objects", () => {
    const db = open(path());
    const tablesBefore = objectNames(db, "table");
    const indexesBefore = objectNames(db, "index");

    expect(() => installBroadcastSchema(db)).not.toThrow();

    expect(objectNames(db, "table")).toEqual(tablesBefore);
    expect(objectNames(db, "index")).toEqual(indexesBefore);
  });

  it("a minimal batches row defaults finalized/mined_count/appended to 0 and leaves total/completed_at NULL", () => {
    const db = open(path());

    db.prepare("INSERT INTO batches (batch_id, chain_id, created_at) VALUES (?, ?, ?)").run(
      "b-1",
      2,
      1_700_000_000_000,
    );

    expect(db.prepare("SELECT * FROM batches WHERE batch_id = ?").get("b-1")).toEqual({
      batch_id: "b-1",
      chain_id: 2,
      total: null,
      finalized: 0,
      mined_count: 0,
      // The index allocator: how many items this batch was ever given an index for,
      // including mined rows that were deleted.
      appended: 0,
      created_at: 1_700_000_000_000,
      completed_at: null,
    });
  });

  it("batch_items is keyed by (batch_id, idx) — the same idx collides within a batch but not across batches", () => {
    const db = open(path());
    const insert = db.prepare(
      "INSERT INTO batch_items (batch_id, idx, cmd, reference_tag, state, request_key, target_id, expires_at)" +
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    insert.run("b-1", 0, '{"a":1}', "tag-a", "queued", null, null, 1_700_000_000);

    expect(() => insert.run("b-1", 0, null, null, "queued", null, null, null)).toThrow(/UNIQUE/);
    expect(() => insert.run("b-2", 0, null, null, "queued", null, null, null)).not.toThrow();
  });
});

describe("getBroadcastDb", () => {
  it("opens with journal_mode = WAL and synchronous = FULL", () => {
    const db = open(path());

    expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(db.pragma("synchronous", { simple: true })).toBe(2);
  });

  it("returns the identical handle for the same resolved path and a different handle for another path", () => {
    const first = open(path());
    const again = open(path());
    const other = open(join(dir, "other.db"));

    expect(again).toBe(first);
    expect(other).not.toBe(first);
  });

  it("keys the cache by the RESOLVED path, so an equivalent unnormalized path shares the handle", () => {
    const first = open(path());
    const viaDotDot = open(join(dir, "nested", "..", "broadcast.db"));

    expect(viaDotDot).toBe(first);
  });

  it("reopens from disk after closeBroadcastDb — a new handle still sees committed rows", () => {
    const first = open(path());
    first
      .prepare("INSERT INTO batches (batch_id, chain_id, created_at) VALUES (?, ?, ?)")
      .run("b-persist", 1, 123);
    closeBroadcastDb(path());

    const second = open(path());

    expect(second).not.toBe(first);
    expect(second.prepare("SELECT chain_id FROM batches WHERE batch_id = ?").pluck().get("b-persist")).toBe(1);
  });
});

describe("withBroadcastTransaction", () => {
  it("rolls back every write when fn throws, and propagates the throw", () => {
    const db = open(path());

    expect(() =>
      withBroadcastTransaction(() => {
        db.prepare("INSERT INTO batches (batch_id, chain_id, created_at) VALUES (?, ?, ?)").run("b-rollback", 1, 1);
        db.prepare(
          "INSERT INTO placements (request_key, targets, placed_at, placed_at_ms) VALUES (?, ?, ?, ?)",
        ).run("rk-rollback", "[]", "2026-12-25T00:00:00.000Z", 1);
        throw new Error("boom");
      }),
    ).toThrow("boom");

    expect(db.prepare("SELECT COUNT(*) FROM batches").pluck().get()).toBe(0);
    expect(db.prepare("SELECT COUNT(*) FROM placements").pluck().get()).toBe(0);
  });

  it("commits every write when fn returns, and returns fn's value", () => {
    const db = open(path());

    const result = withBroadcastTransaction(() => {
      db.prepare("INSERT INTO batches (batch_id, chain_id, created_at) VALUES (?, ?, ?)").run("b-commit", 1, 1);
      return "committed";
    });

    expect(result).toBe("committed");
    expect(db.prepare("SELECT COUNT(*) FROM batches").pluck().get()).toBe(1);
  });

  it("after the ACTIVE handle is closed it falls back to a surviving one, which still rolls back", () => {
    // The other arm of the same fallback: closing one store's file must not silently
    // demote another live file's writes to unwrapped, un-rolled-back statements — a
    // half-applied place-and-record pair is exactly what the shared handle exists to
    // prevent. Only a real rollback through the surviving handle proves it was selected.
    const first = open(path());
    const secondPath = join(dir, "second.db");
    open(secondPath); // becomes the active handle
    closeBroadcastDb(secondPath);

    expect(() =>
      withBroadcastTransaction(() => {
        first
          .prepare("INSERT INTO batches (batch_id, chain_id, created_at) VALUES (?, ?, ?)")
          .run("b-fallback", 1, 1);
        throw new Error("boom");
      }),
    ).toThrow("boom");

    expect(first.prepare("SELECT COUNT(*) FROM batches").pluck().get()).toBe(0);
  });

  it("passes fn straight through when no handle is open — including after every handle was closed", () => {
    // BatchFiller's unit tests inject fake stores and never open a database; this is the
    // seam that keeps them working. A stale closed handle must not be used either.
    expect(withBroadcastTransaction(() => 41 + 1)).toBe(42);

    open(path());
    closeBroadcastDb(path());

    expect(withBroadcastTransaction(() => "no handle")).toBe("no handle");
  });
});

describe("retention constants", () => {
  it("derives placement retention from the chain's max TTL and batch retention from 30 days", () => {
    expect(MAX_CHAIN_TTL_SECONDS).toBe(172_800);
    expect(PLACEMENT_RETENTION_MS).toBe(432_000_000);
    expect(BATCH_SUMMARY_RETENTION_MS).toBe(2_592_000_000);
  });

  it("retires an abandoned batch at 3.5 × max TTL — after every item is dead, before the summary window", () => {
    // Both relationships are load-bearing: shorter than the summary window, so an
    // abandoned batch never outlives a completed one; longer than any item's own maximum
    // life, so a batch is only ever retired once nothing in it could still be mined.
    expect(ABANDONED_BATCH_TTL_MS).toBe(604_800_000);
    expect(ABANDONED_BATCH_TTL_MS).toBeGreaterThan(MAX_CHAIN_TTL_SECONDS * 1000);
    expect(ABANDONED_BATCH_TTL_MS).toBeLessThan(BATCH_SUMMARY_RETENTION_MS);
  });
});
