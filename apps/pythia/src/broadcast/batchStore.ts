import { randomUUID } from "node:crypto";
import {
  getBroadcastDb,
  closeBroadcastDb,
  withBroadcastTransaction,
  BATCH_SUMMARY_RETENTION_MS,
  ABANDONED_BATCH_TTL_MS,
  MAX_CHAIN_TTL_SECONDS,
  type BroadcastDb,
} from "./db.js";
import { expiryOf } from "./ttl.js";

export type BatchItemState = "queued" | "placed" | "mined" | "expired-undelivered";

/**
 * Maximum legs in ONE batch, counting every chunk ever appended to it.
 *
 * Derived, not chosen, and stated here as the arithmetic ADMISSION ACTUALLY PERFORMS so a
 * partner can recompute it rather than re-guess (design acceptance criterion 8).
 *
 * Chain 0 absorbs ~0.49 legs/sec at the step-12 gas profile — the conservative of the two
 * measured figures (see {@link CHAIN_ABSORPTION_LEGS_PER_SEC}) — so 25,000 legs drain in
 * 51,021 s (~14.2 h). Admission does not stop there: it reserves the recovery window a lost
 * leg needs, `drain x (1 + LOST_FACTOR)`, so the figure it enforces is
 *
 *     (25,000 / 0.49) * 2.5 = 127,551 s  —  74 % of chainweb's 172,800 s (48 h) ceiling,
 *                                           a 1.35x margin.
 *
 * Practical consequence for a caller: **a full 25,000-leg batch needs a TTL of at least
 * 127,552 s** (the ceiling of 127,551.02; 127,551 is itself refused, by 0.02 s). A batch
 * signed with the bare 51,021 s drain figure is refused.
 *
 * The cap also sits under the fleet's aggregate mempool capacity (8 x 10,000). And it is
 * well inside the global ceiling: the largest batch ANY TTL could satisfy is **33,868** legs
 * (33,869 would need 172,801.02 s, one second past what chainweb admits), which is why
 * 100,000 legs must be sequential waves rather than one batch — see below.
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

/**
 * The most items one `tick()` may READ and place, whatever the backlog or the fleet's
 * summed headroom (`docs/work/batch-scale-limits/design.md`, "Bounding per-tick work,
 * independent of backlog size").
 *
 * Derivation, not a guess: placement's job is to keep the mempool stocked FASTER than the
 * chain drains it, not to empty the queue instantly. Chain 0 consumes ~0.73 legs/sec —
 * ~11 legs per 15s tick — so 500 per tick (~33 legs/sec) is a ~45x margin over the drain
 * rate while bounding the QUEUED READ and the dial loop to ~20s of sequential dialling and
 * ~2 MB of parsed rows, whatever the backlog. Unbounded, an 8-node fleet reads up to
 * 8 x NODE_MEMPOOL_CAPACITY = 80,000 rows of ~4.2 KB signed command each: ~105 MB held
 * and ~17 minutes of dialling in a single tick at 25,000 legs.
 *
 * The pacing costs nothing: stocking a full 25,000-leg batch takes 50 ticks (~12 min)
 * against that batch's own ~14 h drain.
 *
 * Scope, stated honestly: this bounds steps 3 and 4 only. Step 5's reconcile still reads
 * every placed row with no limit and can issue an UPDATE per row — a 4-column projection
 * that never parses `cmd`, so a few MB rather than the ~105 MB above, but not bounded.
 */
export const MAX_PLACEMENTS_PER_TICK = 500;

/**
 * How much longer than a backlog's own expected drain a placed leg must be silent before
 * `BatchFiller` presumes it lost and requeues it.
 *
 * It lives here, beside {@link CHAIN_ABSORPTION_LEGS_PER_SEC}, because it is a property of
 * the same physical model and it now appears on BOTH sides of one inequality:
 *
 *  - the filler convicts a lost leg at `drain x LOST_FACTOR`, then needs up to a further
 *    `drain x 1.0` to re-place and mine it;
 *  - so admission ({@link BatchStore.append}, {@link BatchStore.finalize}) must reserve
 *    `drain x (1 + LOST_FACTOR)` of TTL, or a batch is admitted with no recovery window at
 *    all and a silently-truncated leg is convicted only after its deadline has passed —
 *    while sitting in `placed`, where `sweepExpired` never looks.
 *
 * Two copies of this number could drift apart and break that coupling silently, which is
 * also why `MAX_BATCH_ITEMS` is not independently tunable:
 *
 *     (MAX_BATCH_ITEMS / CHAIN_ABSORPTION_LEGS_PER_SEC) * (1 + LOST_FACTOR) < MAX_CHAIN_TTL_SECONDS
 *     (25,000 / 0.49) * 2.5 = 127,551 s  <  172,800 s   (~12.6 h spare)
 *
 * At 50,000 legs the same arithmetic gives 70.8 h, past the ceiling: a lost leg could never
 * be recovered in time. See docs/work/batch-scale-limits/design.md, "The cap and the
 * recovery factor are coupled".
 *
 * 1.5x itself is the filler's margin for a slow node, a congested chain or a gas profile
 * worse than measured, while still convicting a leg that has gone genuinely missing.
 */
export const LOST_FACTOR = 1.5;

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
  | "ttl-infeasible"
  | "ttl-infeasible-on-append"
  | "legs-already-expired"
  | "legs-unreadable-ttl"
  | "legs-expiry-too-far";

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

/** How many already-expired indices a refusal lists before summarising the rest. */
const MAX_LISTED_EXPIRED_INDICES = 10;

/**
 * The index list a per-leg refusal quotes: chunk-relative, capped at
 * {@link MAX_LISTED_EXPIRED_INDICES}, and summarised past the cap so a wholly-bad chunk
 * cannot emit a thousand-index message.
 *
 * One renderer for every per-leg refusal, so the two cannot drift into quoting indices in
 * different shapes — a caller reads exactly one format.
 */
function renderIndexList(indices: number[]): string {
  const listed = indices.slice(0, MAX_LISTED_EXPIRED_INDICES).join(", ");
  const remainder = indices.length - MAX_LISTED_EXPIRED_INDICES;
  return remainder > 0 ? `${listed} ... and ${remainder} more` : listed;
}

/**
 * The positions **within `items`** of legs whose own TTL cannot be read at all — no
 * parseable numeric `meta.creationTime`/`meta.ttl`, so {@link expiryOf} yields `null`.
 */
function unreadableTtlLegIndices(items: Array<{ cmd: unknown }>): number[] {
  const unreadable: number[] = [];
  for (const [index, { cmd }] of items.entries()) {
    if (expiryOf(cmd) === null) unreadable.push(index);
  }
  return unreadable;
}

/**
 * The positions **within `items`** of legs whose deadline is further out than any chain will
 * admit (`expiry - now > MAX_CHAIN_TTL_SECONDS`).
 *
 * The mirror image of an unreadable TTL, with the same accidental cause: a `meta.creationTime`
 * in MILLISECONDS (`Date.now()` rather than `Date.now() / 1000`) yields an expiry around
 * 1.8e12, which is neither null nor past. Such a leg clears both other per-leg doors, makes
 * the drain shortfall hugely negative at any batch size, is never swept, is rejected by every
 * node it is offered to, and sits queued inflating every other consumer's projection until
 * the 7-day abandoned-batch prune.
 */
function expiryBeyondCeilingIndices(items: Array<{ cmd: unknown }>, nowSeconds: number): number[] {
  const tooFar: number[] = [];
  for (const [index, { cmd }] of items.entries()) {
    const expiry = expiryOf(cmd);
    if (expiry !== null && expiry - nowSeconds > MAX_CHAIN_TTL_SECONDS) tooFar.push(index);
  }
  return tooFar;
}

/**
 * The positions **within `items`** of legs whose own deadline has already passed.
 *
 * Per-leg, deliberately: a single lapsed leg among a thousand is one caller error, not a
 * verdict on the chunk. Taking `MIN(expiry)` across the chunk instead would drag the
 * deadline into the past and refuse all thousand — the same failure class as the v3.4.1
 * regression in which one rejected transaction stood down a healthy node.
 *
 * Indices are chunk-relative because that is the only numbering the caller has: it sees its
 * own `cmds` array, never the batch's index space.
 */
function expiredLegIndices(items: Array<{ cmd: unknown }>, nowSeconds: number): number[] {
  const expired: number[] = [];
  for (const [index, { cmd }] of items.entries()) {
    const expiry = expiryOf(cmd);
    // Strictly past, matching `sweepExpired`'s `expires_at < ?` and `ttl.ts`'s `isExpired`.
    // Those two document the boundary second as NOT expired, on purpose — the chain is the
    // final arbiter. A door at `<=` would refuse a leg whose identical stored twin is kept
    // and offered, which is the sort of disagreement nobody finds until it matters.
    if (expiry !== null && expiry < nowSeconds) expired.push(index);
  }
  return expired;
}

/**
 * The earliest **still-live** expiry among `items`' own signed TTLs (`> afterSeconds`), or
 * `null` when none of them has a parseable, future `meta.creationTime`/`meta.ttl`.
 *
 * The chunk arriving at `append` may carry the earliest deadline in the whole batch, and it
 * is not in the table yet, so `MIN(expires_at)` over the stored rows cannot see it. NULLs are
 * skipped on this side exactly as SQL's `MIN` skips them on the other: an unknown deadline
 * never sets the deadline, and an all-unknown chunk contributes none at all.
 *
 * Already-lapsed legs are skipped because {@link BatchStore.append} has already refused any
 * chunk containing one, by index. A past deadline is not a deadline a drain projection can
 * act on: it would turn every stale leg into a verdict about the backlog.
 */
function earliestLiveExpiryOf(items: Array<{ cmd: unknown }>, afterSeconds: number): number | null {
  let earliest: number | null = null;
  for (const { cmd } of items) {
    const expiry = expiryOf(cmd);
    if (expiry !== null && expiry > afterSeconds && (earliest === null || expiry < earliest)) {
      earliest = expiry;
    }
  }
  return earliest;
}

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

/** One drain projection, as arithmetic: no database, so it can be asked twice per call. */
function projectDrain(
  count: number,
  ahead: number,
  deadline: number | null,
  nowSeconds: number,
):
  | { projected: number; requiredDrainSeconds: number; requiredWithRecoverySeconds: number; shortfall: number }
  | undefined {
  if (deadline === null || count === 0) return undefined;
  const projected = count + ahead;
  const requiredDrainSeconds = projected / CHAIN_ABSORPTION_LEGS_PER_SEC;
  const requiredWithRecoverySeconds = requiredDrainSeconds * (1 + LOST_FACTOR);
  const shortfall = nowSeconds + requiredWithRecoverySeconds - deadline;
  // `<= 0`: exactly enough is enough. The reserve is already the pessimistic case.
  if (shortfall <= 0) return undefined;
  return { projected, requiredDrainSeconds, requiredWithRecoverySeconds, shortfall };
}

/**
 * How long the legs already ahead are expected to take to clear, rendered for a human.
 *
 * An ESTIMATE from the absorption rate, never a promise: the backlog can grow while a caller
 * waits, and **nothing reserves their place in line**. That is a real fairness gap — one
 * consumer sitting at {@link MAX_BATCH_ITEMS} can refuse every other consumer of a shared
 * gateway for hours, and they can neither see nor influence the work ahead of them. Pythia
 * has no tenant model to fix it with (one key gates the surface; consumers are resolved for
 * metering, never for quota), so this release states the wait honestly rather than pretending
 * it is bounded. The alternative it replaces is worse: those legs used to be accepted and
 * then silently expire undelivered.
 */
function renderExpectedWait(ahead: number): string {
  const seconds = Math.ceil(ahead / CHAIN_ABSORPTION_LEGS_PER_SEC);
  return `roughly ${seconds} s (${(seconds / 3600).toFixed(1)} h) at ${CHAIN_ABSORPTION_LEGS_PER_SEC} legs/sec`;
}

/**
 * The largest number of ADDITIONAL legs that still fits before `deadline`, given what this
 * batch already holds and what is queued ahead of it. Negative when not even one fits.
 */
function largestAdditionalChunk(
  deadline: number,
  nowSeconds: number,
  stored: number,
  ahead: number,
): number {
  const budget = ((deadline - nowSeconds) * CHAIN_ABSORPTION_LEGS_PER_SEC) / (1 + LOST_FACTOR);
  return Math.floor(budget) - stored - ahead;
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
   * Epoch milliseconds, injectable. Read by every write whose own signature cannot carry an
   * instant: {@link create} (which stamps `created_at`, the input to `prune`'s abandonment
   * rule), {@link append}'s three per-leg doors and its drain projection, and
   * {@link finalize}'s feasibility check. `sweepExpired` and `prune` still take their
   * instant as a parameter, because their callers have one to give.
   *
   * These must agree: a store whose clock is offset from real time would otherwise stamp
   * `created_at` from one timeline and judge expiry from another.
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

  /**
   * The injected clock in whole epoch SECONDS, floored.
   *
   * Floored because `expires_at` is whole seconds and `batchFiller` floors too: an unfloored
   * fractional "now" makes the boundary second compare differently here than in the sweep.
   */
  private nowSeconds(): number {
    return Math.floor(this.now() / 1000);
  }

  /** Register a new, empty, unfinalized batch for a chain; returns its batchId. */
  create(chainId: number): string {
    const batchId = randomUUID();
    this.db
      .prepare("INSERT INTO batches (batch_id, chain_id, created_at) VALUES (?, ?, ?)")
      // The injected clock, not `Date.now()`: `prune()` judges abandonment by comparing
      // `created_at` against the instant IT is given, so a store whose clock is offset from
      // real time would otherwise retire batches it had only just created.
      .run(batchId, chainId, this.now());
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
          " JOIN batches ON batches.batch_id = batch_items.batch_id" +
          " WHERE batch_items.state IN ('queued', 'placed')" +
          "   AND batch_items.batch_id != ?" +
          "   AND batches.chain_id = (SELECT chain_id FROM batches WHERE batch_id = ?)",
      )
      .pluck()
      .get(batchId, batchId) as number;
  }

  /**
   * Append a chunk of items to a batch. Refuses (appending nothing) for an
   * unknown batchId, a batch that's already finalized — chunked ingestion
   * stops accepting more the moment the caller has said "that's everything" —
   * a chunk that would take the batch past {@link MAX_BATCH_ITEMS}, a chunk carrying legs
   * whose TTL cannot be read ({@link unreadableTtlRefusal}) or that expire beyond the
   * chain's own TTL ceiling ({@link expiryBeyondCeilingRefusal}), a chunk carrying legs that
   * have already expired ({@link alreadyExpiredRefusal}, which names them by index),
   * or a chunk the backlog ahead cannot deliver before it expires
   * ({@link appendInfeasibility}).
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

    // Deliberately AFTER the capacity check: when both apply, the cap is the actionable
    // one (start a new batch) and it is the caller's 413, which must not be downgraded.
    // Both checks sit after the capacity cap, which stays the caller's first (and 413)
    // refusal when it applies. The per-leg expiry check runs before the projection so the
    // projection only ever sees live legs: one lapsed leg is named, not blamed on the queue.
    const nowSeconds = this.nowSeconds();
    // Unreadable first: a leg with no readable deadline cannot be classified as expired or
    // not, and the projection's deadline is only meaningful once every leg has one.
    const unreadable = this.unreadableTtlRefusal(batchId, items);
    if (unreadable) return unreadable;

    const tooFar = this.expiryBeyondCeilingRefusal(batchId, items, nowSeconds);
    if (tooFar) return tooFar;

    const expiredLegs = this.alreadyExpiredRefusal(batchId, items, nowSeconds);
    if (expiredLegs) return expiredLegs;

    const infeasible = this.appendInfeasibility(batchId, items, nowSeconds);
    if (infeasible) return infeasible;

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
  /**
   * This batch's undelivered legs (`queued` + `placed`) and the earliest deadline among the
   * ones still live.
   *
   * The two halves are scoped differently on purpose. Every undelivered row counts toward
   * the drain, because the filler still reads it. The **deadline** takes only rows with a
   * future `expires_at`: a row whose deadline already passed is dead and belongs to
   * `sweepExpired`, and letting it set the deadline would refuse healthy work with a
   * verdict about a leg nothing can save. Rows with `expires_at IS NULL` set no deadline
   * either, which is acceptance criterion 4.
   */
  private undeliveredInBatch(
    batchId: string,
    aliveAfterSeconds: number,
  ): { n: number; deadline: number | null } {
    return this.db
      .prepare(
        "SELECT COUNT(*) AS n, MIN(CASE WHEN expires_at > ? THEN expires_at END) AS deadline" +
          " FROM batch_items WHERE batch_id = ? AND state IN ('queued', 'placed')",
      )
      .get(aliveAfterSeconds, batchId) as { n: number; deadline: number | null };
  }

  /**
   * The one drain projection both refusal paths share: how far `count` legs attributed to
   * `batchId`, queued behind everything else still undelivered, miss `deadline` by —
   * or `undefined` when they make it (or when there is no deadline to miss).
   *
   * What is required is NOT the bare drain but `drain x (1 + LOST_FACTOR)`, because
   * admission has to reserve the recovery window the rest of the system depends on: the
   * filler convicts a lost leg at `drain x LOST_FACTOR`, and that leg then needs up to a
   * full re-drain to be placed again and mined. Admitting on bare drain leaves batches with
   * a recovery window of zero or less — a leg a node silently truncated is then convicted
   * only AFTER its TTL has lapsed, and because it sits in `placed`, `sweepExpired` never
   * reclaims it. This is the same inequality `MAX_BATCH_ITEMS` is derived from, finally
   * enforced at the gate rather than assumed. See {@link LOST_FACTOR}.
   *
   * Factored out rather than written twice because `append` and `finalize` must agree to
   * the second: if they could disagree, a chunk could be accepted by one and the completed
   * batch refused by the other on identical facts.
   */
  private drainShortfall(
    batchId: string,
    count: number,
    deadline: number | null,
    nowSeconds: number,
  ):
    | {
        ahead: number;
        projected: number;
        requiredDrainSeconds: number;
        requiredWithRecoverySeconds: number;
        shortfall: number;
      }
    | undefined {
    const ahead = this.undeliveredOutsideBatch(batchId);
    const projection = projectDrain(count, ahead, deadline, nowSeconds);
    return projection === undefined ? undefined : { ahead, ...projection };
  }

  /**
   * Whether the legs in `items` provably cannot be delivered if accepted now — the same
   * projection {@link ttlInfeasibility} runs at finalize, run at ingestion.
   *
   * It has to run here because `QUEUED_ACROSS_BATCHES_SQL` has no `finalized` filter: the
   * filler drains `queued` rows from every batch, finalized or not, so **delivery begins at
   * the first append**. A check that only runs at finalize announces a problem it has
   * already allowed — up to {@link MAX_BATCH_ITEMS} legs are queued and being placed by
   * then. Refusing at append #1 instead means zero legs enter the system.
   *
   * What it cannot see is the batch's eventual full size (unknowable mid-ingestion), and it
   * does not guess: the case it catches is the one that actually bites at scale — the
   * backlog ahead is already long enough that these legs cannot make it.
   */
  /**
   * Whether this chunk carries legs whose TTL Pythia cannot read.
   *
   * Refused rather than stored, because accepting one is a promise with no mechanism behind
   * it. A row with `expires_at IS NULL` cannot be swept (`sweepExpired` matches
   * `expires_at IS NOT NULL`), cannot set a deadline for any drain projection, and can
   * never be reported as expired-undelivered — so it sits queued, is offered to nodes
   * forever, and is reclaimed only by the 7-day abandoned-batch prune.
   *
   * Worse, it is asymmetric: such a batch is immune to the feasibility check at any size
   * while {@link undeliveredOutsideBatch} still counts it, so it inflates the projection
   * that refuses every OTHER consumer of a shared gateway. That is reachable by accident —
   * a client serialising `ttl` as the string `"3600"` produces it — so the door fails
   * loudly instead of taking custody silently.
   *
   * **This is an APPEND-door check only.** `finalize` deliberately still accepts a batch
   * whose stored rows all have `expires_at IS NULL` (design acceptance criterion 4): those
   * rows predate this check or were written before an upgrade, and making finalize
   * retroactive would strand them with no way to complete. Do not "tidy" the two to match.
   */
  private unreadableTtlRefusal(
    batchId: string,
    items: Array<{ cmd: unknown }>,
  ): BatchRefused | undefined {
    const unreadable = unreadableTtlLegIndices(items);
    if (unreadable.length === 0) return undefined;

    return {
      reason: "legs-unreadable-ttl",
      error:
        `batch ${batchId} cannot accept this chunk: ${unreadable.length} of its ` +
        `${items.length} legs carry a TTL Pythia cannot read. Unreadable legs are at ` +
        `0-based index WITHIN THIS CHUNK's cmds array: ${renderIndexList(unreadable)}. ` +
        `Nothing was appended: zero legs entered the system, the other ` +
        `${items.length - unreadable.length} included. This is refused rather than stored ` +
        `because a leg whose deadline cannot be read can never be swept, projected or ` +
        `reported as expired — taking custody of it would be a promise with no mechanism ` +
        `behind it, and such a batch inflates the drain projection that refuses other ` +
        `callers while being immune to it itself. Check that meta.creationTime and meta.ttl ` +
        `are NUMBERS in the serialised cmd, not strings ("3600" instead of 3600 is the ` +
        `usual cause), then append the chunk again.`,
    };
  }

  /**
   * Whether this chunk carries legs whose deadline no chain would admit — see
   * {@link expiryBeyondCeilingIndices} for why that is a unit bug, not a long TTL.
   *
   * Checked before the already-expired door because such a leg cannot be stale by
   * construction (its deadline is in the far future), and before the projection because a
   * deadline nothing can honour must not be allowed to make a projection look comfortable.
   */
  private expiryBeyondCeilingRefusal(
    batchId: string,
    items: Array<{ cmd: unknown }>,
    nowSeconds: number,
  ): BatchRefused | undefined {
    const tooFar = expiryBeyondCeilingIndices(items, nowSeconds);
    if (tooFar.length === 0) return undefined;

    return {
      reason: "legs-expiry-too-far",
      error:
        `batch ${batchId} cannot accept this chunk: ${tooFar.length} of its ${items.length} ` +
        `legs expire further out than any chain will admit (more than ` +
        `${MAX_CHAIN_TTL_SECONDS} s from now, chainweb's hard TTL ceiling). Those legs are ` +
        `at 0-based index WITHIN THIS CHUNK's cmds array: ${renderIndexList(tooFar)}. ` +
        `Nothing was appended: zero legs entered the system, the other ` +
        `${items.length - tooFar.length} included. A node would reject every one of them ` +
        `while Pythia held them queued forever — they can never expire, so the sweep never ` +
        `reclaims them, and they inflate the drain projection that refuses other callers. ` +
        `meta.creationTime must be epoch SECONDS, not milliseconds (Date.now() / 1000, not ` +
        `Date.now() — that is the usual cause), then append the chunk again.`,
    };
  }

  /**
   * Whether this chunk carries legs that are already dead on arrival — a per-leg caller
   * error, detectable exactly, so the refusal names the offending indices instead of
   * condemning their siblings.
   *
   * Storing an already-expired leg is pointless work (it can only be swept and reported),
   * so the chunk is still refused in full — but the caller can now re-sign the two legs
   * that lapsed instead of rebuilding a thousand. The list is capped at
   * {@link MAX_LISTED_EXPIRED_INDICES} so a wholly-stale chunk cannot emit a
   * thousand-index message.
   */
  private alreadyExpiredRefusal(
    batchId: string,
    items: Array<{ cmd: unknown }>,
    nowSeconds: number,
  ): BatchRefused | undefined {
    const expired = expiredLegIndices(items, nowSeconds);
    if (expired.length === 0) return undefined;

    const indices = renderIndexList(expired);

    return {
      reason: "legs-already-expired",
      error:
        `batch ${batchId} cannot accept this chunk: ${expired.length} of its ${items.length} ` +
        `legs have ALREADY expired — their own deadline is in the past, so no gateway can ` +
        `deliver them. Expired legs are at 0-based index WITHIN THIS CHUNK's cmds array: ` +
        `${indices}. Nothing was appended: zero legs entered the system, the other ` +
        `${items.length - expired.length} included. Rebuild and re-sign the expired legs ` +
        `with a fresh TTL, then append the chunk again.`,
    };
  }

  private appendInfeasibility(
    batchId: string,
    items: Array<{ cmd: unknown }>,
    nowSeconds: number,
  ): BatchRefused | undefined {
    const stored = this.undeliveredInBatch(batchId, nowSeconds);
    const incomingDeadline = earliestLiveExpiryOf(items, nowSeconds);
    // Earliest of the two sides, each of which may legitimately have none.
    const deadline =
      stored.deadline === null
        ? incomingDeadline
        : incomingDeadline === null
          ? stored.deadline
          : Math.min(stored.deadline, incomingDeadline);

    const projection = this.drainShortfall(batchId, stored.n + items.length, deadline, nowSeconds);
    if (!projection) return undefined;
    const { ahead, projected, requiredDrainSeconds, requiredWithRecoverySeconds, shortfall } =
      projection;

    // Which half is actually at fault decides the remedy, and "wait for the queue ahead" is
    // false advice whenever there is no queue ahead — with `ahead === 0` the chunk's own
    // volume is the ONLY problem and there is nothing to wait for.
    const own = stored.n + items.length;
    let remedy: string;
    if (ahead > own) {
      remedy =
        `Re-chunking or retrying now cannot help — the chunk size is not the problem. ` +
        `WAIT for the ${ahead} legs ahead to drain — ${renderExpectedWait(ahead)}, an ` +
        `estimate and not a reservation — then sign and append this work, so it starts on ` +
        `a full TTL budget.`;
    } else {
      const fits = largestAdditionalChunk(deadline as number, nowSeconds, stored.n, ahead);
      remedy =
        fits > 0
          ? `The incoming volume is the problem, not the queue ahead: at most ${fits} more ` +
            `legs fit before this deadline. Send that many, or re-sign these legs with a ` +
            `longer TTL and append them as a later wave.`
          : `The incoming volume is the problem, not the queue ahead: not even one more leg ` +
            `fits before this deadline (${stored.n} already in this batch and ${ahead} ` +
            `ahead consume the whole budget). Re-sign these legs with a longer TTL and ` +
            `append them as a later wave.`;
    }

    return {
      reason: "ttl-infeasible-on-append",
      error:
        `batch ${batchId} cannot accept these legs: they cannot be delivered before their ` +
        `own earliest deadline. ${items.length} incoming legs + ${stored.n} already in this ` +
        `batch + ${ahead} undelivered legs ahead = ${projected} legs projected, needing ` +
        `${Math.ceil(requiredWithRecoverySeconds)} s (a ` +
        `${Math.ceil(requiredDrainSeconds)} s drain at ${CHAIN_ABSORPTION_LEGS_PER_SEC} ` +
        `legs/sec, x${1 + LOST_FACTOR} to reserve the window a lost leg needs to be ` +
        `re-placed and mined), but the earliest expires_at among them is ` +
        `${deadline as number} (epoch seconds) — ${Math.ceil(shortfall)} s too late. ` +
        `Nothing was appended: zero legs entered the system. ${remedy}`,
    };
  }

  private ttlInfeasibility(batchId: string): BatchRefused | undefined {
    const nowSeconds = this.nowSeconds();
    const own = this.undeliveredInBatch(batchId, nowSeconds);
    const projection = this.drainShortfall(batchId, own.n, own.deadline, nowSeconds);
    if (!projection) return undefined;
    const { ahead, projected, requiredDrainSeconds, requiredWithRecoverySeconds, shortfall } =
      projection;

    // "Deliverable on its own" is a claim about a projection nobody ran, so run it: the
    // same arithmetic with nothing ahead. Branching on `ahead > own.n` alone could tell a
    // batch that is already infeasible by itself to wait, which is the one thing that
    // cannot save it.
    const alone = projectDrain(own.n, 0, own.deadline, nowSeconds);
    const secondsLeft = Math.max(0, Math.floor((own.deadline as number) - nowSeconds));
    let diagnosis: string;
    if (alone !== undefined && ahead > 0) {
      diagnosis =
        `BOTH halves are infeasible: these ${own.n} legs need ` +
        `${Math.ceil(alone.requiredWithRecoverySeconds)} s on their own and only ` +
        `${secondsLeft} s remain before the deadline, and the ${ahead} legs ahead account ` +
        `for the rest. Waiting cannot fix this half — re-sign as smaller sequential waves, ` +
        `each signed when its turn comes.`;
    } else if (alone === undefined) {
      diagnosis =
        `The backlog AHEAD of this batch is the problem: ${ahead} of those ${projected} ` +
        `legs belong to other batches, and this batch IS deliverable on its own ` +
        `(${Math.ceil((own.n / CHAIN_ABSORPTION_LEGS_PER_SEC) * (1 + LOST_FACTOR))} s ` +
        `against ${secondsLeft} s remaining). Wait for the backlog to drain — ` +
        `${renderExpectedWait(ahead)}, an estimate and not a reservation — then finalize.`;
    } else {
      diagnosis =
        `This batch's own size is the problem: all ${own.n} of those ${projected} legs are ` +
        `its own. Re-sign it as smaller sequential waves, each signed when its turn ` +
        `comes — TTL starts at signing and cannot be extended, so signing everything up ` +
        `front burns the budget of every wave but the first.`;
    }

    return {
      reason: "ttl-infeasible",
      error:
        `batch ${batchId} cannot drain before its earliest leg expires: ${own.n} legs in ` +
        `this batch + ${ahead} undelivered legs ahead of it = ${projected} legs projected, ` +
        `needing ${Math.ceil(requiredWithRecoverySeconds)} s (a ` +
        `${Math.ceil(requiredDrainSeconds)} s drain at ${CHAIN_ABSORPTION_LEGS_PER_SEC} ` +
        `legs/sec, x${1 + LOST_FACTOR} to reserve the window a lost leg needs to be ` +
        `re-placed and mined), but this batch's earliest expires_at is ` +
        `${own.deadline} (epoch seconds) — ${Math.ceil(shortfall)} s too late. ` +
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
