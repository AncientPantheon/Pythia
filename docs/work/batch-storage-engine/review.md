# Batch Storage Engine — Review (round 1)

Scope: the 15-file working-tree change (five `broadcast/` modules + tests, `index.ts`,
`Dockerfile`, `DEPLOY.md`, `scripts/bench-broadcast-store.mjs`, `.gitignore`).
Lenses: correctness, conventions, tests, security, performance — 5 agents, parallel.
26 raw findings → 24 after dedup → validated by 5 independent agents in fresh contexts.

Four root causes were found independently by two lenses each (handle-acquisition split,
`referenceTags` binding, unpruned abandoned batches, test handle leaks) — recorded as a
confidence signal, not as extra findings.

**Verdict tally: 14 CONFIRMED, 1 REFUTED, 11 STYLISTIC (deferred to the owner).**

Note on method: `nectar:validator` agents have no shell, so the empirical checks requested
for F1, F22 and F23 could not be run by them. The orchestrator ran them directly; the
`EXPLAIN QUERY PLAN` output below is observed, not inferred.

---

## CONFIRMED — MEDIUM

### F1 — `allQueuedAcrossBatches(limit)`'s LIMIT does not bound the work
- **Where:** `apps/pythia/src/broadcast/batchStore.ts:245-253`
- **Evidence:** `ORDER BY batches.created_at, batch_items.idx` spans the join while every
  index lives on `batch_items`; `batches` has no index on `created_at`. Observed plan:
  ```
  SEARCH batch_items USING INDEX idx_items_state (state=?)
  SEARCH batches USING INDEX sqlite_autoindex_batches_1 (batch_id=?)
  USE TEMP B-TREE FOR ORDER BY
  ```
- **Why it matters:** `BatchFiller.tick()` runs this every 15s forever. The temp B-tree
  materializes and sorts *every* queued row — carrying the `cmd` payload — before `LIMIT`
  applies, so the bounded read bounds rows *returned*, not work *done*. The committed
  benchmark never calls this method, so its gate cannot catch it.
- **Verdict:** CONFIRMED, HIGH → MEDIUM. Validation note: schema confirms no `created_at`
  index; severity lowered because `totalHeadroom` is ≥10,000/target so the limit only binds
  past ~20k simultaneously-queued rows — a scaling cost at the aspirational target, not
  wrong behavior at demonstrated scale.
- **Resolution:** fixed — see round 2.

### F3 — `appendedCount()` runs `COUNT(*)` per append chunk — O(N²) across chunked ingestion
- **Where:** `batchStore.ts:124-135`, called from `append()` (:158) and `finalize()` (:178)
- **Evidence:** `SELECT COUNT(*) FROM batch_items WHERE batch_id = ?` per call; no counter
  column exists to read instead.
- **Why it matters:** Chunked ingestion is the real model (`/stoachain/batch/:id/append`,
  and the bench itself appends in 500-item slices). Counting is O(rows already present), so
  a 1M-item batch in 1k chunks costs ~5×10⁸ index steps — quadratic in exactly the dimension
  this topic set out to remove. The bench measures bytes only, so it cannot catch a CPU-side
  quadratic.
- **Verdict:** CONFIRMED, MEDIUM. Validation note: no alternative counter in the schema;
  fix needs a migration path since `CREATE TABLE IF NOT EXISTS` cannot add a column.
- **Resolution:** fixed — see round 2.

### F4 — Batches never finalized are never pruned
- **Where:** `batchStore.ts:335-356`
- **Evidence:** the only completion stamp is `WHERE finalized = 1 AND completed_at IS NULL
  AND NOT EXISTS (...)`; both deletes key off `completed_at IS NOT NULL`. No other
  `DELETE FROM batches` exists.
- **Why it matters:** A caller who abandons ingestion leaves rows permanently. Worse, an item
  whose `expiryOf` returned `null` is skipped by `sweepExpired`'s `expires_at IS NOT NULL`
  predicate *and* by `isExpired`, so it stays `queued` with its full signed payload and is
  re-read and re-delivered every tick indefinitely — no retry cap, no retention bound. The
  design's own stated defect was "nothing is ever pruned, so `/data` grows without bound".
- **Verdict:** CONFIRMED, MEDIUM (found independently by security + correctness lenses).
- **Resolution:** fixed — see round 2.

### F7 — Unvalidated `referenceTags` entries bound into SQLite return 500, not 400
- **Where:** `batchStore.ts:153-163`; caller `apps/pythia/src/routes/batch.ts:94-99`
- **Evidence:** route validates only `Array.isArray` + length then casts
  `referenceTags[i] as string | undefined`; `append()` binds `referenceTag ?? null` with no
  try/catch at either layer, and `index.ts` registers no `app.onError`.
- **Why it matters:** `{"referenceTags":[true]}` throws `TypeError` from better-sqlite3's
  binder; `{"referenceTags":[{"a":1}]}` throws `RangeError` ("Too few parameter values"),
  because a plain object is treated as a named-parameter bag. Either escapes as an opaque 500
  on a route whose contract is accept-or-400. The previous JSON store accepted any JSON value,
  so this is a regression. A numeric tag binds but violates the declared `referenceTag?: string`.
- **Verdict:** CONFIRMED, MEDIUM (two lenses). Validation corrected the error type for the
  object case — verdict unchanged.
- **Resolution:** fixed — see round 2.

### F8 — The reconcile read pulls and parses every placed item's `cmd`, unbounded
- **Where:** `batchStore.ts:53-66`, `:258-268`; consumer `batchFiller.ts:146-157`
- **Evidence:** `ITEM_COLUMNS` includes `cmd`; `toItem` unconditionally `JSON.parse`s it;
  `allPlacedAcrossBatches()` takes no `limit`. The sole consumer reads only `requestKey`,
  `targetId`, `index`. `markPlaced` does not clear `cmd`, so placed rows carry the payload.
- **Why it matters:** Placed rows accumulate to `NODE_MEMPOOL_CAPACITY` (10,000) per target,
  so every tick parses tens of thousands of ~400-byte commands to discard them. It is the one
  unbounded read left in the hot path, and `design.md` names this very method as part of the
  problem while the "Bounded reads" bullet fixes only the queued read.
- **Verdict:** CONFIRMED, HIGH → MEDIUM (a scalability gap, not wrong behavior). Validation
  checked the fix against tests: no test asserts `cmd` on this path.
- **Resolution:** fixed — see round 2.

### F9 — Drain reconciliation commits one `synchronous = FULL` fsync per item
- **Where:** `batchFiller.ts:146-157`; `batchStore.ts:285-296`, `:363-367`
- **Evidence:** step 5 calls `markMined`/`requeue` per row; `markMined` opens its own
  `withBroadcastTransaction` per call, `requeue` is a bare `UPDATE`. Handle is opened with
  `synchronous = FULL`.
- **Why it matters:** A tick reconciling 10,000 mined keys issues 10,000 commits, each
  forcing an fsync — far beyond the 15s interval, and `setInterval` does not wait, so ticks
  overlap and compound. **This directly contradicts this topic's own design**, which states:
  "One transaction per tick wraps that tick's state transitions, so the drain costs a handful
  of fsyncs rather than one per item." Step 4 has the same per-item commit shape.
- **Verdict:** CONFIRMED, MEDIUM. Validation found the design contradiction the lens had not
  cited, and confirmed no batched path exists.
- **Resolution:** fixed — see round 2.

### F12 — The two stores acquire the shared handle by opposite idioms
- **Where:** `placements.ts:36-41` vs `batchStore.ts:105-107`
- **Evidence:** `PlacementStore` freezes `this.db` at construction; `BatchStore` re-fetches
  per access via `private get db()`. `closeBroadcastDb` evicts and closes, so after either
  store's `close()` `BatchStore` silently reopens while `PlacementStore` holds a dead handle.
- **Why it matters:** The design rests on both stores sharing one connection — that is what
  makes the place-and-record pair atomic. The idioms diverge under any close/reopen.
- **Verdict:** CONFIRMED, MEDIUM (two lenses). Validation note: latent, not live — no
  production code closes either store, and the cited bench line does not actually exhibit the
  fault (nothing uses `placements` after `batches.close()`). Kept MEDIUM as a maintainability
  trap; the fix is safe since `db` is private and untouched by callers or tests.
- **Resolution:** fixed — see round 2.

### F14 — The place-and-record atomicity guarantee is only asserted against a mocked passthrough
- **Where:** `batchFiller.test.ts:6-8`, `:157-190`
- **Evidence:** `vi.mock("./db.js", ...)` replaces the seam; the test asserts only call
  counts observed inside the mock callback. The only real-handle rollback tests
  (`db.test.ts:133-172`) use raw SQL, never the two store objects.
- **Why it matters:** The design's central custody claim has no behavioral test; if the two
  stores were ever built on different paths the suite would stay green.
- **Verdict:** CONFIRMED, HIGH → MEDIUM. Validation note: behavior is correct *today* —
  `index.ts` hands the identical path string to both constructors and `getBroadcastDb` caches
  by resolved path — so this is a missing test, not a live bug.
- **Resolution:** fixed — see round 2.

### F16 — `requeue()`'s test does not assert `target_id` survives
- **Where:** `batchStore.test.ts:118-130`
- **Evidence:** `requeue` is exactly `UPDATE batch_items SET state = 'queued' WHERE ...`;
  the test asserts only `state` and `cmd`. The only assertions on a post-requeue `targetId`
  are hand-built `BatchItem` literals in `batchFiller.test.ts` that never pass through the store.
- **Why it matters:** Dead-node recycling depends on the prior `target_id` surviving
  (`batchFiller.ts:122`). Adding `target_id = NULL` as a plausible cleanup would keep the
  suite green while sending every recycled item straight back to the node that failed it.
- **Verdict:** CONFIRMED, MEDIUM.
- **Resolution:** fixed — see round 2.

## CONFIRMED — LOW

### F15 — The `activeDb` fallback's surviving-handle arm is never asserted
- **Where:** `db.test.ts:163-172`. Validation corrected the evidence: the arm *does* execute
  (other test files leak handles into the map), it is simply never asserted. CONFIRMED, LOW.
- **Resolution:** fixed — see round 2.

### F22 — `idx_items_state` is redundant with `idx_items_state_expires`
- **Where:** `db.ts:86-87`. Observed, after dropping the single-column index:
  ```
  BEFORE drop, state-only: SEARCH batch_items USING INDEX idx_items_state (state=?)
  AFTER  drop, state-only: SEARCH batch_items USING INDEX idx_items_state_expires (state=?)
  AFTER  drop, sweep:      SEARCH batch_items USING INDEX idx_items_state_expires (...)
  ```
  The composite serves state-only predicates identically, so the extra index only adds a
  second B-tree to maintain on the most-mutated column. CONFIRMED, LOW.
- **Resolution:** fixed — see round 2.

### F23 — `prune()` is documented "cheap and indexed" but its outer predicate is a full scan
- **Where:** `batchStore.ts:333-355`. Observed: `SCAN batches` for the stamp statement.
  The correlated `NOT EXISTS` *is* indexed (keys on the `batch_items` PK prefix), so the
  inaccuracy is the comment and the unindexed outer scan. CONFIRMED, LOW.
- **Resolution:** fixed — see round 2.

### F25 — New SQLite test fixtures are named `.json`
- **Where:** `placements.test.ts:9`, `batchStore.test.ts:9` vs `db.test.ts:16`'s
  `broadcast.db`. CONFIRMED, LOW; per-test tmpdirs so renaming breaks nothing.
- **Resolution:** fixed — see round 2.

### F26 — The image's stated custody boundary contradicts what it now persists
- **Where:** `Dockerfile:7-10` and `DEPLOY.md:6` ("holds NO keys and reaches NO
  broadcast/signing surface") vs `Dockerfile:112-121`. CONFIRMED, LOW. Validation note: the
  drift is **largely pre-existing** — `/stoachain/send` and `/stoachain/broadcast` predate
  this change, as do the vault and khronoton `ENV`s. The genuinely new element is plaintext
  third-party signed commands at rest on `/data`.
- **Resolution:** fixed — see round 2 (scoped to the new element only).

---

## REFUTED

### F2 — `markPlaced` has no state predicate, so a swept row becomes `placed` with NULL `cmd`
- **Verdict:** REFUTED. Validation note: the race is reachable (no re-entrancy guard, awaited
  per-item submit), but the claimed consequence does not occur. `markExpired` has no
  production caller, so every `expired-undelivered` row comes from `sweepExpired`, whose
  predicate requires `expires_at IS NOT NULL`; if step 5 requeues such a row, the *next*
  tick's step 1 sweep re-flips it before step 4 reads, so `[undefined]` is never delivered and
  the batch stays prunable. Also `markPlaced` is only reached when `result.accepted === 1`,
  which a node will not return for a TTL-lapsed command. Discarded — adding the predicate
  would be defensive hardening at most.

---

## STYLISTIC — owner's call, not applied

| # | Finding | Why it is a preference |
|---|---|---|
| F5 | `markMined` counts a row in any state | Sole caller selects `state = 'placed'`; the suggested predicate would break two committed tests that deliberately mine never-placed rows |
| F6 | FIFO ties for same-millisecond batches | Tied rows interleave by index, so a `limit` cut serves both batches — neither starves; residue is imprecise doc wording |
| F10 | One HTTP delivery per item, serial | **Pre-existing**, specified verbatim by the previous topic's plan, and "the filler's placement algorithm" is explicitly out of scope here |
| F11 | No prepared-statement reuse | An fsync dwarfs a single-row `prepare`; fixing F9 removes most of the commits this counts |
| F13 | Ambient `activeDb` module global | Argues a different architecture without demonstrating wrong behavior; every real path pins the handle before transacting |
| F17 | TTL test asserts delegation only | Delegation asserted in the collaborator, transition asserted in the owner — ordinary layering |
| F18 | Test files never release handles | Harm refuted: vitest per-file isolation prevents cross-file leakage; residue is open fds for one file's run |
| F19 | "1 ms ago" prune test is slack | A sibling test bounds the window from above and `db.test.ts` pins the constant exactly |
| F20 | Schema test pins the exact index list | Self-consistent discipline; it pins tables the same way |
| F21 | `isExpired` duplicates `expiryOf`'s parse | Two adjacent cross-documented 14-line functions, no divergence present |
| F24 | `cmd` parsed twice per tick | Per-item network latency dominates two small parses by orders of magnitude; the re-parse is deliberately documented as independent re-derivation |

## Out of scope — raised by validators, filed for later

- `BatchFiller.start()` has **no in-flight guard**, so a tick exceeding `intervalMs` overlaps
  the next and both read the same `queued` rows. Several findings leaned on this as an
  aggravating factor; none filed it. Pre-existing from the previous topic.
- `BatchStore.markExpired` and `BatchStore.queuedItems` have no production callers after this
  rework — dead public API.
- `Dockerfile:10`'s "The only runtime knob is PORT" is contradicted by the ~12 `ENV` knobs
  below it. Pre-existing, unrelated.
