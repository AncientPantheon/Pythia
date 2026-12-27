import { randomUUID } from "node:crypto";
import {
  getBroadcastDb,
  closeBroadcastDb,
  withBroadcastTransaction,
  BATCH_SUMMARY_RETENTION_MS,
  ABANDONED_BATCH_TTL_MS,
  type BroadcastDb,
} from "./db.js";
import { expiryOf } from "./ttl.js";

export type BatchItemState = "queued" | "placed" | "mined" | "expired-undelivered";

/**
 * Maximum legs in ONE batch, counting every chunk ever appended to it.
 *
 * Derived, not chosen. Chain 0 absorbs ~0.49 legs/sec at the step-12 gas profile — the
 * conservative of the two measured figures (see {@link CHAIN_ABSORPTION_LEGS_PER_SEC}) —
 * so 25,000 legs drain in ~14.2 h against chainweb's hard 172,800 s (48 h) TTL ceiling:
 * **30 % of the budget, a 3.4x margin** for congestion, a slow node, or a gas profile worse
 * than measured. It also sits under the fleet's aggregate mempool capacity (8 x 10,000).
 *
 * The number that matters more is the one just above it: at **85,000 legs the drain EQUALS
 * the TTL ceiling**, so such a batch is undeliverable by any gateway — its last legs expire
 * before the chain can physically reach them. That is arithmetic between the chain's
 * absorption rate and its own admission ceiling; no body cap, extra concurrency or faster
 * transport can move it, because the bottleneck is block gas.
 *
 * Hence 100,000 legs must be **sequential waves, never one batch**: TTL starts at SIGNING
 * and cannot be extended, so signing all 100,000 up front burns ~40 h of wave 4's 48 h
 * budget before anyone offers it to a node, while signing each wave when its turn comes
 * gives every wave a full budget.
 */
export const MAX_BATCH_ITEMS = 25_000;

/**
 * How fast one chain absorbs legs, in legs per second — the measured physics the whole
 * feasibility check is built on.
 *
 * Measured, then derated twice. The hub's own instrumented evict (2026-12-23) placed 753
 * legs in ~30 min = 0.418 legs/sec at 57 % block fullness, so 0.418 / 0.57 = **0.73
 * legs/sec at 100 %** on its step-0 gas profile. Cross-checked against gas: a 2,000,000
 * block budget / 79,000 avg per leg = ~25 legs/block, and 25 / 0.73 = ~34 s per block,
 * consistent with chainweb's ~30 s cadence.
 *
 * At the step-12 profile (119k avg gas per leg) the identical arithmetic gives **0.49
 * legs/sec**, and we design against the slower figure because a planner may route either.
 *
 * Neither number is ours to change: the bottleneck is block gas, so no amount of
 * concurrency, batching or transport tuning moves it.
 */
export const CHAIN_ABSORPTION_LEGS_PER_SEC = 0.49;

export interface BatchItem {
  index: number;
  /** Raw signed command. Cleared (`undefined`) once `mined` or `expired-undelivered`. */
  cmd: unknown;
  /** Opaque caller-supplied tag, stored and echoed back, never interpreted. */
  referenceTag?: string;
  state: BatchItemState;
  /** Set once `placed`. */
  requestKey?: string;
  /** Set once `placed`. */
  targetId?: string;
}

/**
 * Why the store refused a mutation. The route maps this to a status code (an
 * `"over-capacity"` append is a 413, everything else a 400/404) — a discriminant rather
 * than a `String.includes` on the prose, so rewording a message can never silently
 * change an HTTP contract.
 */
export type BatchRefusalReason =
  | "unknown-batch"
  | "already-finalized"
  | "over-capacity"
  | "count-mismatch"
  | "ttl-infeasible";

/** A refused mutation: the operator-facing prose plus its machine-readable cause. */
export interface BatchRefused {
  error: string;
  reason: BatchRefusalReason;
}

export interface BatchStatus {
  batchId: string;
  chainId: number;
  /** `null` until `finalize()` has succeeded. */
  total: number | null;
  finalized: boolean;
  queued: number;
  placed: number;
  mined: number;
  expiredUndelivered: Array<{ index: number; referenceTag?: string }>;
}

/** A `batch_items` row as SQLite hands it back. */
interface ItemRow {
  batch_id: string;
  idx: number;
  cmd: string | null;
  reference_tag: string | null;
  state: string;
  request_key: string | null;
  target_id: string | null;
}

/** An item row joined to its batch's `chain_id`, for the cross-batch reads. */
type ItemRowWithChain = ItemRow & { chain_id: number };

/** The columns every item read needs, aliased consistently for {@link toItem}. */
const ITEM_COLUMNS =
  "batch_items.batch_id, batch_items.idx, batch_items.cmd, batch_items.reference_tag," +
  " batch_items.state, batch_items.request_key, batch_items.target_id";

/**
 * The bounded cross-batch queued read, in full.
 *
 * `batches` is joined for `chain_id` only — never for ordering: `ORDER BY batch_items.seq`
 * is served by `idx_items_state_seq`, so `LIMIT` stops the index walk rather than trimming
 * a temp B-tree that already sorted (and carried the `cmd` of) the entire backlog.
 * `LIMIT ?` is always present because SQLite treats a negative limit as unlimited, which
 * keeps the unbounded call on the identical plan.
 *
 * Exported so `batchStore.test.ts` can assert `EXPLAIN QUERY PLAN` against *this*
 * statement; a copy of the SQL in the test could drift from what actually runs.
 */
export const QUEUED_ACROSS_BATCHES_SQL =
  `SELECT ${ITEM_COLUMNS}, batches.chain_id FROM batch_items` +
  " JOIN batches ON batches.batch_id = batch_items.batch_id" +
  " WHERE batch_items.state = 'queued'" +
  " ORDER BY batch_items.seq LIMIT ?";

function toItem(row: ItemRow): BatchItem {
  return {
    index: row.idx,
    cmd: row.cmd === null ? undefined : (JSON.parse(row.cmd) as unknown),
    referenceTag: row.reference_tag ?? undefined,
    state: row.state as BatchItemState,
    requestKey: row.request_key ?? undefined,
    targetId: row.target_id ?? undefined,
  };
}

/**
 * Durable, per-item custody of a batch of signed commands from the moment
 * they're received until each is either mined or provably unmineable
 * (TTL expired before ever placed). SQLite-backed (WAL + `synchronous = FULL`)
 * through the shared handle in `./db.ts`, which `PlacementStore` opens too —
 * constructing both on the same `filePath` gives them one connection, so
 * marking an item placed and recording its placement can commit atomically.
 *
 * A batch is created, appended to across many small chunks (so no one
 * oversized request risks losing the whole batch on a dropped connection),
 * then finalized once the caller has sent everything. `BatchFiller` (a
 * separate component) drives items `queued -> placed -> mined`, or
 * `queued -> expired-undelivered` when an item's own TTL has already
 * passed before it was ever placed.
 *
 * Nothing is held in memory: every method is a statement against the file, so
 * boot is O(1) and a mutation writes one row rather than rewriting the batch.
 * A mined item's row is **deleted** and `batches.mined_count` incremented in
 * the same transaction, so `status()` reports accurate totals forever at O(1)
 * storage. Expired-undelivered rows are kept (with `cmd` cleared) because
 * `status()` must list each one's index and `referenceTag`.
 */
export class BatchStore {
  private readonly filePath: string;
  /**
   * Epoch milliseconds, injectable. Only {@link finalize}'s feasibility check reads it —
   * every other time-dependent method (`sweepExpired`, `prune`) takes its instant as a
   * parameter, but `finalize`'s signature is the caller's contract, so the clock comes in
   * through the constructor instead of being hard-wired to `Date.now()`.
   */
  private readonly now: () => number;

  constructor(opts: { filePath: string; now?: () => number }) {
    this.filePath = opts.filePath;
    this.now = opts.now ?? Date.now;
    // Open eagerly so the schema exists before the first read, and so a store built
    // on an existing file is immediately usable.
    getBroadcastDb(this.filePath);
  }

  /**
   * This store's handle. Re-fetched per call: it is a cache hit, and it makes *this*
   * file the one `withBroadcastTransaction` wraps even when another path was opened
   * more recently.
   */
  private get db(): BroadcastDb {
    return getBroadcastDb(this.filePath);
  }

  /** Register a new, empty, unfinalized batch for a chain; returns its batchId. */
  create(chainId: number): string {
    const batchId = randomUUID();
    this.db
      .prepare("INSERT INTO batches (batch_id, chain_id, created_at) VALUES (?, ?, ?)")
      .run(batchId, chainId, Date.now());
    return batchId;
  }

  /**
   * How many items this batch has ever been given an index for — read straight off the
   * batch row's own counter, in one primary-key lookup. The filler drains a batch while it
   * is still being appended to, so a row can vanish mid-ingestion: counting the surviving
   * rows would reuse an index, make `finalize()` reject a correct total, and cost
   * O(rows) per append chunk (quadratic across chunked ingestion).
   */
  private appendedCount(batchId: string): number {
    const appended = this.db
      .prepare("SELECT appended FROM batches WHERE batch_id = ?")
      .pluck()
      .get(batchId) as number | undefined;
    return appended ?? 0;
  }

  /**
   * How many legs are still undelivered across every OTHER batch — `queued` or `placed`,
   * which together are exactly the work the chain must absorb before (and alongside) this
   * batch. A `COUNT(*)` over the state index, never a materialization: counting via
   * `allQueuedAcrossBatches()` would JSON-parse the whole backlog's signed commands on the
   * finalize path, which is the memory cost the bounded reads exist to remove.
   *
   * `placed` counts because a placed-but-unmined leg still occupies absorption capacity
   * ahead of this batch; `mined` rows are deleted and `expired-undelivered` ones are dead,
   * so neither can consume any.
   */
  private undeliveredOutsideBatch(batchId: string): number {
    return this.db
      .prepare(
        "SELECT COUNT(*) FROM batch_items" +
          " WHERE state IN ('queued', 'placed') AND batch_id != ?",
      )
      .pluck()
      .get(batchId) as number;
  }

  /**
   * Append a chunk of items to a batch. Refuses (appending nothing) for an
   * unknown batchId, a batch that's already finalized — chunked ingestion
   * stops accepting more the moment the caller has said "that's everything" —
   * or a chunk that would take the batch past {@link MAX_BATCH_ITEMS}.
   *
   * The total cap lives here rather than only in the route because it is an
   * invariant of the batch, not of one HTTP request: the route sees a single
   * chunk, the store sees the running total.
   */
  append(
    batchId: string,
    items: Array<{ cmd: unknown; referenceTag?: string }>,
  ): { accepted: number } | BatchRefused {
    const db = this.db;
    const batch = db
      .prepare("SELECT finalized FROM batches WHERE batch_id = ?")
      .get(batchId) as { finalized: number } | undefined;
    if (!batch) return { reason: "unknown-batch", error: `unknown batchId: ${batchId}` };
    if (batch.finalized) {
      return { reason: "already-finalized", error: `batch already finalized: ${batchId}` };
    }

    // {@link MAX_BATCH_ITEMS} is a TOTAL, so it can only be checked against the running
    // count: every chunk of a chunked ingestion is individually legal, and the route's
    // per-request cap cannot see how many came before. All-or-nothing — a partial take
    // would leave the caller a count it cannot predict and a chunk it cannot retry.
    const appended = this.appendedCount(batchId);
    if (appended + items.length > MAX_BATCH_ITEMS) {
      return {
        reason: "over-capacity",
        error:
          `batch capacity exceeded: ${appended} items already appended + ${items.length} ` +
          `incoming exceeds the ${MAX_BATCH_ITEMS}-item limit (MAX_BATCH_ITEMS). ` +
          `Nothing was appended. A larger run must be sent as sequential batches, each ` +
          `signed when its turn comes — TTL starts at signing and cannot be extended.`,
      };
    }

    const insert = db.prepare(
      "INSERT INTO batch_items (batch_id, idx, cmd, reference_tag, state, expires_at)" +
        " VALUES (?, ?, ?, ?, 'queued', ?)",
    );
    withBroadcastTransaction(() => {
      let idx = this.appendedCount(batchId);
      for (const { cmd, referenceTag } of items) {
        // `?? null`: anything JSON.stringify cannot represent (undefined, a function)
        // becomes a NULL cmd rather than an unbindable parameter.
        insert.run(batchId, idx++, JSON.stringify(cmd) ?? null, referenceTag ?? null, expiryOf(cmd));
      }
      // Same transaction as the inserts: the counter IS the index allocator, so it can
      // never be ahead of (leaving a hole) or behind (colliding with) the rows it issued.
      db.prepare("UPDATE batches SET appended = appended + ? WHERE batch_id = ?").run(
        items.length,
        batchId,
      );
    });
    return { accepted: items.length };
  }

  /**
   * Mark a batch complete at `totalExpected` items. Refuses (without marking
   * finalized) if the count appended so far doesn't match — the caller can
   * keep appending more chunks, or retry finalize once it does — or if the batch
   * provably cannot drain before its own earliest leg expires
   * ({@link ttlInfeasibility}).
   *
   * Finalize is where the feasibility check belongs: it is the first moment the batch is
   * complete, so the first moment its true count is known, and it is before a single leg
   * has been offered to a node. The alternative is discovering the same arithmetic hours
   * later as a pile of expired legs that must be rebuilt and re-signed.
   */
  finalize(batchId: string, totalExpected: number): { ok: true; total: number } | BatchRefused {
    const db = this.db;
    const exists = db.prepare("SELECT 1 FROM batches WHERE batch_id = ?").pluck().get(batchId);
    if (!exists) return { reason: "unknown-batch", error: `unknown batchId: ${batchId}` };

    const appended = this.appendedCount(batchId);
    if (appended !== totalExpected) {
      return {
        reason: "count-mismatch",
        error: `totalExpected ${totalExpected} does not match ${appended} items appended so far`,
      };
    }
    const infeasible = this.ttlInfeasibility(batchId);
    if (infeasible) return infeasible;

    db.prepare("UPDATE batches SET finalized = 1, total = ? WHERE batch_id = ?").run(totalExpected, batchId);
    return { ok: true, total: totalExpected };
  }

  /**
   * Whether this batch provably cannot drain before its own earliest leg expires, as a
   * ready-made refusal — or `undefined` when it can.
   *
   *     projected      = this batch's undelivered legs + every other batch's
   *     required_drain = projected / CHAIN_ABSORPTION_LEGS_PER_SEC
   *     deadline       = MIN(expires_at) over THIS batch's undelivered legs
   *     refuse when      now + required_drain > deadline
   *
   * The projection spans the whole backlog, not this batch alone, because `BatchFiller`
   * drains every batch from one shared queue: a per-batch check is trivially evaded by
   * splitting 100,000 legs into four 25,000-leg batches, each of which passes its own
   * check at 14.2 h while the aggregate needs 56.7 h — past the 48 h TTL ceiling.
   *
   * Scoped to `queued`/`placed` rows on both sides. An `expired-undelivered` row is
   * already dead, so neither does it need draining nor may its lapsed `expires_at` drag
   * the deadline into the past and refuse a batch whose live legs are all fine.
   *
   * `MIN` ignores NULLs, which is acceptance criterion 4 exactly: an item whose
   * `meta.creationTime`/`meta.ttl` could not be parsed has `expires_at IS NULL` and never
   * sets the deadline, and a batch where every item is such an item has no deadline at all
   * and finalizes normally. An unknown deadline is a separate known defect and must not be
   * silently converted into a finalize failure.
   */
  private ttlInfeasibility(batchId: string): BatchRefused | undefined {
    const own = this.db
      .prepare(
        "SELECT COUNT(*) AS n, MIN(expires_at) AS deadline FROM batch_items" +
          " WHERE batch_id = ? AND state IN ('queued', 'placed')",
      )
      .get(batchId) as { n: number; deadline: number | null };
    if (own.deadline === null || own.n === 0) return undefined;

    const ahead = this.undeliveredOutsideBatch(batchId);
    const projected = own.n + ahead;
    const requiredDrainSeconds = projected / CHAIN_ABSORPTION_LEGS_PER_SEC;
    const nowSeconds = this.now() / 1000;
    const shortfall = nowSeconds + requiredDrainSeconds - own.deadline;
    if (shortfall <= 0) return undefined;

    // Which lever the caller should pull depends on which side dominates the projection,
    // so the message says it outright rather than leaving them to compare the numbers.
    const diagnosis =
      ahead > own.n
        ? `The backlog AHEAD of this batch is the problem: ${ahead} of those ${projected} ` +
          `legs belong to other batches, so this batch is deliverable on its own — wait ` +
          `for the backlog to drain, then finalize it.`
        : `This batch's own size is the problem: ${own.n} of those ${projected} legs are ` +
          `its own. Re-sign it as smaller sequential waves, each signed when its turn ` +
          `comes — TTL starts at signing and cannot be extended, so signing everything up ` +
          `front burns the budget of every wave but the first.`;

    return {
      reason: "ttl-infeasible",
      error:
        `batch ${batchId} cannot drain before its earliest leg expires: ${own.n} legs in ` +
        `this batch + ${ahead} undelivered legs ahead of it = ${projected} legs projected, ` +
        `needing ${Math.round(requiredDrainSeconds)} s to drain at ` +
        `${CHAIN_ABSORPTION_LEGS_PER_SEC} legs/sec, but this batch's earliest expires_at is ` +
        `${own.deadline} (epoch seconds) — ${Math.round(shortfall)} s too late. ` +
        `Not finalized, so the batch can still be remediated. ${diagnosis}`,
    };
  }

  /** Live counts + finalize state for one batch, or undefined if unknown. */
  status(batchId: string): BatchStatus | undefined {
    const db = this.db;
    const batch = db
      .prepare("SELECT batch_id, chain_id, total, finalized, mined_count FROM batches WHERE batch_id = ?")
      .get(batchId) as
      | { batch_id: string; chain_id: number; total: number | null; finalized: number; mined_count: number }
      | undefined;
    if (!batch) return undefined;

    const counts = db
      .prepare("SELECT state, COUNT(*) AS n FROM batch_items WHERE batch_id = ? GROUP BY state")
      .all(batchId) as Array<{ state: string; n: number }>;
    const countOf = (state: BatchItemState) => counts.find((row) => row.state === state)?.n ?? 0;

    const expiredRows = db
      .prepare(
        "SELECT idx, reference_tag FROM batch_items" +
          " WHERE batch_id = ? AND state = 'expired-undelivered' ORDER BY idx",
      )
      .all(batchId) as Array<{ idx: number; reference_tag: string | null }>;

    return {
      batchId: batch.batch_id,
      chainId: batch.chain_id,
      total: batch.total,
      finalized: batch.finalized === 1,
      queued: countOf("queued"),
      placed: countOf("placed"),
      // Mined rows are deleted; the batch's own counter is the lasting record.
      mined: batch.mined_count,
      expiredUndelivered: expiredRows.map((row) => ({
        index: row.idx,
        referenceTag: row.reference_tag ?? undefined,
      })),
    };
  }

  /** The still-queued items of one batch, in index order. */
  queuedItems(batchId: string): BatchItem[] {
    const rows = this.db
      .prepare(
        `SELECT ${ITEM_COLUMNS} FROM batch_items` +
          " WHERE batch_id = ? AND state = 'queued' ORDER BY idx",
      )
      .all(batchId) as ItemRow[];
    return rows.map(toItem);
  }

  /**
   * Every queued item across every batch, each tagged with its own batchId/chainId, in
   * append order across the whole backlog (FIFO, deterministic) — see
   * {@link QUEUED_ACROSS_BATCHES_SQL}.
   *
   * `limit` caps how many rows are read at all: `BatchFiller` can never place more
   * items in one tick than the fleet has headroom for, so it passes that bound rather
   * than materializing the whole backlog. Omitted, every queued item is returned.
   */
  allQueuedAcrossBatches(limit?: number): Array<{ batchId: string; chainId: number; item: BatchItem }> {
    // A negative SQLite LIMIT means "no limit", so one statement serves both calls.
    const rows = this.db.prepare(QUEUED_ACROSS_BATCHES_SQL).all(limit ?? -1) as ItemRowWithChain[];
    return rows.map((row) => ({ batchId: row.batch_id, chainId: row.chain_id, item: toItem(row) }));
  }

  /**
   * Every placed item across every batch, each tagged with its own batchId, in append
   * order (`seq`).
   *
   * A **projection**, not a full item read: reconciling a tick's placements needs only
   * `requestKey`, `targetId` and `index`, while placed rows accumulate to the fleet's
   * entire mempool capacity — selecting and `JSON.parse`-ing every signed `cmd` only to
   * discard it was pure waste on the hot path. The shape is still `BatchItem`, with `cmd`
   * simply `undefined`, so callers are unaffected.
   */
  allPlacedAcrossBatches(): Array<{ batchId: string; item: BatchItem }> {
    const rows = this.db
      .prepare(
        "SELECT batch_id, idx, request_key, target_id FROM batch_items" +
          " WHERE state = 'placed' ORDER BY seq",
      )
      .all() as Array<Pick<ItemRow, "batch_id" | "idx" | "request_key" | "target_id">>;
    return rows.map((row) => ({
      batchId: row.batch_id,
      item: {
        index: row.idx,
        cmd: undefined,
        // Not read back from the row: the predicate above is what proves it.
        state: "placed",
        requestKey: row.request_key ?? undefined,
        targetId: row.target_id ?? undefined,
      },
    }));
  }

  /** The item was accepted by a target node — moves queued -> placed. */
  markPlaced(batchId: string, index: number, requestKey: string, targetId: string): void {
    this.db
      .prepare(
        "UPDATE batch_items SET state = 'placed', request_key = ?, target_id = ?" +
          " WHERE batch_id = ? AND idx = ?",
      )
      .run(requestKey, targetId, batchId, index);
  }

  /**
   * The item is confirmed mined — its signed bytes serve no further purpose, so the row
   * is deleted and the batch's `mined_count` incremented in **one** transaction. The count
   * is all `status()` needs, so a drained batch costs O(1) storage instead of O(N).
   */
  markMined(batchId: string, index: number): void {
    const db = this.db;
    withBroadcastTransaction(() => {
      const deleted = db
        .prepare("DELETE FROM batch_items WHERE batch_id = ? AND idx = ?")
        .run(batchId, index).changes;
      // No row, no increment — a stray call must not inflate the batch's totals.
      if (deleted > 0) {
        db.prepare("UPDATE batches SET mined_count = mined_count + 1 WHERE batch_id = ?").run(batchId);
      }
    });
  }

  /**
   * The item's own TTL expired before it was ever placed — never submitted, not even once.
   * Unlike a mined item the row is kept (with `cmd` cleared): `status()` has to list each
   * one's index and `referenceTag` so the caller can rebuild and re-sign a replacement.
   */
  markExpired(batchId: string, index: number): void {
    this.db
      .prepare(
        "UPDATE batch_items SET state = 'expired-undelivered', cmd = NULL WHERE batch_id = ? AND idx = ?",
      )
      .run(batchId, index);
  }

  /**
   * Mark every queued item whose own TTL has lapsed as of `nowSeconds`
   * expired-undelivered, in one indexed `UPDATE`; returns how many were flipped.
   *
   * This is what lets bounded reads and expiry-marking coexist: the filler no longer has
   * to see an item to notice it expired. Strictly-past only (`expires_at < nowSeconds`),
   * matching `isExpired`'s conservative boundary, and rows whose expiry could not be
   * parsed (`expires_at IS NULL`) are never touched.
   */
  sweepExpired(nowSeconds: number): number {
    return this.db
      .prepare(
        "UPDATE batch_items SET state = 'expired-undelivered', cmd = NULL" +
          " WHERE state = 'queued' AND expires_at IS NOT NULL AND expires_at < ?",
      )
      .run(nowSeconds).changes;
  }

  /**
   * Retention, in three steps: stamp `completed_at` on every finalized batch with nothing
   * left to do; drop batches completed more than {@link BATCH_SUMMARY_RETENTION_MS} ago;
   * drop batches that never completed at all and were created more than
   * {@link ABANDONED_BATCH_TTL_MS} ago. Item rows go with the batch in both cases — the
   * schema has no `ON DELETE CASCADE`. Returns how many batches were deleted in total.
   *
   * Cost, honestly: both deletes are indexed (`idx_batches_completed_at` and the partial
   * `idx_batches_open`), and each row they remove is found through
   * `batch_items`' own `(batch_id, idx)` index. The completion **stamp** is not — it is a
   * `SCAN batches` whose correlated `NOT EXISTS` is indexed, so it costs one indexed probe
   * per batch *summary* (never per item). That is why this runs rate-limited on the filler
   * tick rather than every tick.
   */
  prune(nowMs: number): number {
    const db = this.db;
    const deleteBatchesWhere = (predicate: string, cutoff: number): number => {
      db.prepare(
        `DELETE FROM batch_items WHERE batch_id IN (SELECT batch_id FROM batches WHERE ${predicate})`,
      ).run(cutoff);
      return db.prepare(`DELETE FROM batches WHERE ${predicate}`).run(cutoff).changes;
    };

    return withBroadcastTransaction(() => {
      db.prepare(
        "UPDATE batches SET completed_at = ?" +
          " WHERE finalized = 1 AND completed_at IS NULL AND NOT EXISTS (" +
          "   SELECT 1 FROM batch_items" +
          "   WHERE batch_items.batch_id = batches.batch_id AND batch_items.state IN ('queued', 'placed')" +
          " )",
      ).run(nowMs);

      const completed = deleteBatchesWhere(
        "completed_at IS NOT NULL AND completed_at < ?",
        nowMs - BATCH_SUMMARY_RETENTION_MS,
      );
      // `completed_at IS NULL` keeps this off batches that did complete: those are the
      // summary window's business and must keep their full retention.
      const abandoned = deleteBatchesWhere(
        "completed_at IS NULL AND created_at < ?",
        nowMs - ABANDONED_BATCH_TTL_MS,
      );
      return completed + abandoned;
    });
  }

  /**
   * Recycle a `placed` item (dead node, stalled) back to `queued` so the
   * ordinary filler loop places it on a different node next tick. Keeps
   * `cmd` — it's still needed to resubmit elsewhere.
   */
  requeue(batchId: string, index: number): void {
    this.db
      .prepare("UPDATE batch_items SET state = 'queued' WHERE batch_id = ? AND idx = ?")
      .run(batchId, index);
  }

  /** Release this store's database handle, so the next open reads from disk. */
  close(): void {
    closeBroadcastDb(this.filePath);
  }
}
