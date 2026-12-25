import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import type BetterSqlite3Ctor from "better-sqlite3";

/** The shared SQLite handle both broadcast stores run on. */
export type BroadcastDb = BetterSqlite3Ctor.Database;

/**
 * Chainweb's hard ceiling on a command's TTL (`defaultMaxTTLSeconds`, 2 days, enforced in
 * both Pact4 and Pact5). Nothing we place can stay unresolved longer than this.
 */
export const MAX_CHAIN_TTL_SECONDS = 172_800;

/**
 * Placement rows are pruned 2.5 × the chain's max TTL after they were *placed*: past that
 * point a request key is necessarily resolved (mined, expired, or dead), so no mined-time
 * tracking is needed to know the row is safe to drop. Derived, so the relationship to the
 * chain limit stays self-documenting.
 */
export const PLACEMENT_RETENTION_MS = 2.5 * MAX_CHAIN_TTL_SECONDS * 1000;

/** Completed batch summaries are kept for 30 days, then pruned with their item rows. */
export const BATCH_SUMMARY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * A batch that was never driven to completion is retired this long after it was *created*,
 * whether or not it was ever finalized — otherwise an abandoned ingestion keeps its signed
 * payloads (and its place in every filler tick's read) forever: an item whose cmd carries
 * no readable TTL has `expires_at IS NULL`, which `sweepExpired` skips and `isExpired`
 * refuses to judge, so nothing else can ever reclaim it.
 *
 * The 3.5 × multiple is 1 × max TTL — the longest the *last* item appended could still be
 * mineable — plus the same 2.5 × resolution margin {@link PLACEMENT_RETENTION_MS} uses, so
 * a batch is only retired once every command in it is necessarily dead. That is 7 days:
 * deliberately shorter than {@link BATCH_SUMMARY_RETENTION_MS}, so an abandoned batch never
 * outlives one that ran to completion.
 */
export const ABANDONED_BATCH_TTL_MS = 3.5 * MAX_CHAIN_TTL_SECONDS * 1000;

/** Open handles, keyed by resolved absolute path so one file means one connection. */
const handles = new Map<string, BroadcastDb>();
/** The handle `withBroadcastTransaction` wraps; `undefined` until one is opened. */
let activeDb: BroadcastDb | undefined;

/**
 * Open (once per file) the broadcast DB with the schema installed (idempotent).
 *
 * Cached by **resolved absolute path**: `PlacementStore` and `BatchStore` constructed on
 * the same path get the identical handle, which is what makes marking an item placed and
 * recording its placement commit in one transaction.
 */
export function getBroadcastDb(filePath: string): BroadcastDb {
  const key = resolve(filePath);
  const cached = handles.get(key);
  if (cached) {
    activeDb = cached;
    return cached;
  }
  mkdirSync(dirname(key), { recursive: true });
  // better-sqlite3 is a native CJS module — load it through a runtime require so no
  // bundler statically analyses it (harmless under plain Node/tsc, safest under any).
  const requireNative = createRequire(import.meta.url);
  const BetterSqlite3 = requireNative("better-sqlite3") as typeof BetterSqlite3Ctor;
  const db = new BetterSqlite3(key);
  db.pragma("journal_mode = WAL");
  // This store *is* the delivery guarantee: an `append` that returned 200 must survive
  // power loss, so FULL rather than NORMAL (which can lose the latest commits).
  db.pragma("synchronous = FULL");
  installBroadcastSchema(db);
  handles.set(key, db);
  activeDb = db;
  return db;
}

/** Install the batch/placement schema. Idempotent — safe on every open. */
export function installBroadcastSchema(db: BroadcastDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS batches (
      batch_id TEXT PRIMARY KEY,
      chain_id INTEGER NOT NULL,
      total INTEGER,
      finalized INTEGER NOT NULL DEFAULT 0,
      mined_count INTEGER NOT NULL DEFAULT 0,
      -- How many items this batch was ever given an index for, mined-and-deleted rows
      -- included. It is the index allocator, bumped by the inserted count inside the same
      -- transaction as the insert; counting the surviving rows instead would be O(rows)
      -- per append chunk — quadratic across chunked ingestion — and would reuse the index
      -- of a row the filler already drained.
      appended INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      completed_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS batch_items (
      -- A monotonic per-database counter, assigned at append, which is what the
      -- cross-batch queued read orders by: it is FIFO across batches *and* indexable,
      -- unlike the batch's own created_at (a column on the other side of the join, so
      -- no index could serve the ORDER BY and every queued row had to be sorted before
      -- LIMIT applied). AUTOINCREMENT rather than MAX(seq)+1 so appending costs no read
      -- at all, and so a mined row's deleted seq is never handed out a second time.
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id TEXT NOT NULL,
      idx INTEGER NOT NULL,
      cmd TEXT,
      reference_tag TEXT,
      state TEXT NOT NULL,
      request_key TEXT,
      target_id TEXT,
      expires_at INTEGER,
      -- Identity is still (batch_id, idx); seq is only an ordering key.
      UNIQUE (batch_id, idx)
    );

    -- (state, expires_at) serves a bare "state = ?" lookup exactly as well as a
    -- single-column index would, so there is only one state B-tree to maintain on the
    -- most-mutated column. The DROP sheds that redundant index from files created before
    -- this schema: CREATE TABLE IF NOT EXISTS makes this install a convergence, and the
    -- same must hold for indexes.
    DROP INDEX IF EXISTS idx_items_state;
    CREATE INDEX IF NOT EXISTS idx_items_state_expires ON batch_items(state, expires_at);
    -- Serves the cross-batch queued/placed reads: an index-ordered walk of one state in
    -- seq order, so LIMIT stops the scan instead of trimming an already-sorted backlog.
    CREATE INDEX IF NOT EXISTS idx_items_state_seq ON batch_items(state, seq);

    -- prune()'s two DELETEs: by completion age, and by creation age for batches that
    -- never completed at all. The second is partial, so it indexes only the batches still
    -- open — the one set that has to be scanned by age.
    CREATE INDEX IF NOT EXISTS idx_batches_completed_at ON batches(completed_at);
    CREATE INDEX IF NOT EXISTS idx_batches_open ON batches(created_at) WHERE completed_at IS NULL;

    CREATE TABLE IF NOT EXISTS placements (
      request_key TEXT PRIMARY KEY,
      targets TEXT NOT NULL,
      placed_at TEXT NOT NULL,
      placed_at_ms INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_placements_placed_at ON placements(placed_at_ms);
  `);
}

/**
 * Run `fn` inside one transaction on the open broadcast DB.
 *
 * When no handle has been opened, `fn` runs directly: `BatchFiller`'s unit tests inject
 * fake stores and never touch a database, and they must keep working unchanged.
 */
export function withBroadcastTransaction<T>(fn: () => T): T {
  const db = activeDb;
  if (!db) return fn();
  return db.transaction(fn)();
}

/** Close one handle and drop it from the cache, so the next open reads from disk. */
export function closeBroadcastDb(filePath: string): void {
  const key = resolve(filePath);
  const db = handles.get(key);
  if (!db) return;
  handles.delete(key);
  if (activeDb === db) {
    // Fall back to the most recently opened surviving handle — never a closed one.
    activeDb = [...handles.values()].at(-1);
  }
  db.close();
}
