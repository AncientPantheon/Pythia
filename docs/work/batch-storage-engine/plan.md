# Batch Storage Engine — Plan

Design: `docs/work/batch-storage-engine/design.md`

Context every task needs: `better-sqlite3@^12.11.1` is already a production dependency of
`apps/pythia`. The established in-repo pattern to follow is
`apps/pythia/src/automaton/khronoton/db.ts` — load the native module through a runtime
`createRequire(import.meta.url)` (never a static import), `mkdirSync` the directory, open
the file, set pragmas, install the schema idempotently, cache the handle. Both stores keep
their current `constructor(opts: { filePath: string })` signature, where `filePath` now
names the SQLite file; this is what lets every existing test keep passing unmodified.

## Wave 1

- [x] T1: Create the shared SQLite handle, schema, transaction helper and retention constants.
  - files: `apps/pythia/src/broadcast/db.ts` (new), `apps/pythia/src/broadcast/db.test.ts` (new)
  - Export `getBroadcastDb(filePath: string): Database` — opens (via runtime
    `createRequire`) and returns a handle cached in a module-level `Map` keyed by the
    **resolved absolute path**, so two stores constructed on the same path share one
    connection (required for cross-store atomicity). Sets `journal_mode = WAL` and
    `synchronous = FULL` on open, then calls `installBroadcastSchema`.
  - Export `installBroadcastSchema(db): void` — idempotent `CREATE TABLE IF NOT EXISTS` /
    `CREATE INDEX IF NOT EXISTS` for exactly:
    - `batches(batch_id TEXT PRIMARY KEY, chain_id INTEGER NOT NULL, total INTEGER, finalized INTEGER NOT NULL DEFAULT 0, mined_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, completed_at INTEGER)` — `total` is NULL until finalize; `created_at`/`completed_at` are epoch ms.
    - `batch_items(batch_id TEXT NOT NULL, idx INTEGER NOT NULL, cmd TEXT, reference_tag TEXT, state TEXT NOT NULL, request_key TEXT, target_id TEXT, expires_at INTEGER, PRIMARY KEY (batch_id, idx))` — `cmd` holds `JSON.stringify` of the signed command and is set to NULL once resolved; `expires_at` is epoch **seconds**, NULL when unparseable.
    - indexes `idx_items_state ON batch_items(state)` and `idx_items_state_expires ON batch_items(state, expires_at)`.
    - `placements(request_key TEXT PRIMARY KEY, targets TEXT NOT NULL, placed_at TEXT NOT NULL, placed_at_ms INTEGER NOT NULL)` — `targets` is a JSON array of `PlacementRecord`; `placed_at` keeps the exact ISO string `PlacementEntry` exposes; `placed_at_ms` exists solely for the pruning index.
    - index `idx_placements_placed_at ON placements(placed_at_ms)`.
  - Export `withBroadcastTransaction<T>(fn: () => T): T` — if **no** handle has been opened
    yet, call `fn()` directly and return its result; otherwise run it inside
    `db.transaction(fn)()` on the most recently opened handle. The no-handle passthrough is
    what lets `BatchFiller`'s existing unit tests (which inject fake stores and never open a
    database) keep passing untouched.
  - Export `closeBroadcastDb(filePath: string): void` — closes and un-caches one handle, so
    tests can prove real reopen-from-disk persistence.
  - Export `MAX_CHAIN_TTL_SECONDS = 172_800` (chainweb's hard `defaultMaxTTLSeconds`, 2
    days, enforced in both Pact4 and Pact5),
    `PLACEMENT_RETENTION_MS = 2.5 * MAX_CHAIN_TTL_SECONDS * 1000` (computed, never a
    literal `432000000` or `5`), and `BATCH_SUMMARY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000`.
  - done when: `npm test -w @ancientpantheon/pythia -- broadcast/db` passes with tests
    proving — (1) calling `installBroadcastSchema` twice on one handle does not throw and
    leaves the same tables, (2) `db.pragma("journal_mode", {simple:true})` returns `"wal"`
    and `db.pragma("synchronous", {simple:true})` returns `2` (FULL), (3) two
    `getBroadcastDb()` calls on the same path return the identical object while a different
    path returns a different one, (4) `withBroadcastTransaction` rolls back every write when
    `fn` throws and the throw propagates, (5) `withBroadcastTransaction` returns `fn`'s value
    and performs no transaction when no handle is open, (6) `PLACEMENT_RETENTION_MS ===
    432_000_000` and `BATCH_SUMMARY_RETENTION_MS === 2_592_000_000`.

## Wave 2 (depends on Wave 1)

- [x] T2: Move `PlacementStore` onto SQLite and add pruning.
  - files: `apps/pythia/src/broadcast/placements.ts`, `apps/pythia/src/broadcast/placements.test.ts`
  - Keep `PlacementRecord`, `PlacementEntry`, and the exact signatures of
    `constructor(opts: {filePath: string})`, `record(requestKey, placements)`,
    `get(requestKey)`, `all()`. Drop every `node:fs` import and the in-memory
    `entries` cache — all four now read/write SQLite through `getBroadcastDb(filePath)`.
  - `record()` does an `INSERT OR REPLACE` storing `JSON.stringify(placements)` in
    `targets`, the same `new Date().toISOString()` value in `placed_at`, and `Date.now()` in
    `placed_at_ms`. `get()`/`all()` parse `targets` back and return the same
    `{placements, placedAt}` shape as today.
  - Add `prune(nowMs: number): number` — `DELETE FROM placements WHERE placed_at_ms < ?`
    using `nowMs - PLACEMENT_RETENTION_MS`, returning the deleted row count. Prune by
    **placement age, not mined time**: after 2.5× the chain's 2-day max TTL a key is
    necessarily resolved (mined, expired, or dead), so no mined-tracking column is needed
    and `MempoolObserver` needs no change.
  - Add `close(): void` delegating to `closeBroadcastDb(filePath)`.
  - done when: `npm test -w @ancientpantheon/pythia -- broadcast/placements` passes with
    all **five existing tests unmodified**, plus new tests proving — (1) after `close()`, a
    second `PlacementStore` on the same path still returns a previously recorded entry
    (real disk persistence, not a shared in-process handle), (2) `prune()` deletes a row
    whose `placed_at_ms` is `PLACEMENT_RETENTION_MS + 1` ms old and returns `1`, (3)
    `prune()` leaves a row placed 1 ms ago untouched and returns `0`.

- [x] T3: Move `BatchStore` onto SQLite, delete mined rows behind a `mined_count`, bound
      queued reads, sweep expiry by index, and prune completed batches.
  - files: `apps/pythia/src/broadcast/batchStore.ts`, `apps/pythia/src/broadcast/batchStore.test.ts`, `apps/pythia/src/broadcast/ttl.ts`, `apps/pythia/src/broadcast/ttl.test.ts`
  - Keep `BatchItemState`, `BatchItem`, `BatchStatus` and the exact signatures of
    `constructor(opts: {filePath: string})`, `create`, `append`, `finalize`, `status`,
    `queuedItems`, `allPlacedAcrossBatches`, `markPlaced`, `markMined`, `markExpired`,
    `requeue`. Drop every `node:fs` import and the in-memory `batches` map.
  - `allQueuedAcrossBatches(limit?: number)` — additive optional parameter. Orders by
    `batches.created_at, batch_items.idx` (FIFO, deterministic) and applies `LIMIT` only
    when given, so existing callers and tests are unaffected.
  - `markMined(batchId, index)` — `DELETE` the `batch_items` row and
    `UPDATE batches SET mined_count = mined_count + 1` in **one** `withBroadcastTransaction`.
    `status()` computes `mined` from `batches.mined_count`, so a finished batch still
    reports accurate totals although the rows are gone. `markExpired` keeps its row (sets
    `state='expired-undelivered'`, `cmd=NULL`) because `status()` must list each one's
    `index` and `referenceTag`.
  - In `ttl.ts`, add `expiryOf(cmd: unknown): number | null` returning
    `meta.creationTime + meta.ttl` in epoch seconds, or `null` on any missing/non-numeric/
    unparseable field — reusing `isExpired`'s existing defensive parse shape exactly.
    Leave `isExpired` itself and all ten of its tests unchanged.
  - `append()` stores `expiryOf(cmd)` into each row's `expires_at`.
  - Add `sweepExpired(nowSeconds: number): number` — a single
    `UPDATE batch_items SET state='expired-undelivered', cmd=NULL WHERE state='queued' AND expires_at IS NOT NULL AND expires_at < ?`,
    returning the row count. This is what keeps bounded reads and expiry-marking from
    contradicting each other: expiry no longer needs the backlog materialized.
  - Add `prune(nowMs: number): number` — sets `completed_at` on any finalized batch with no
    remaining `queued`/`placed` rows, then deletes batches (and their items, explicitly —
    there is no `ON DELETE CASCADE`) whose `completed_at < nowMs - BATCH_SUMMARY_RETENTION_MS`,
    returning the deleted batch count.
  - Add `close(): void` delegating to `closeBroadcastDb(filePath)`.
  - done when: `npm test -w @ancientpantheon/pythia -- broadcast/batchStore broadcast/ttl`
    passes with all **thirteen existing `batchStore` tests and all ten existing `ttl` tests
    unmodified**, plus new tests proving — (1) after `markMined`, the item row is absent
    (`queuedItems`/`allPlacedAcrossBatches` exclude it) while `status().mined` is `1`, (2)
    `status().mined` survives `close()` and reopening on the same path, (3)
    `allQueuedAcrossBatches(2)` on a 5-item queued batch returns exactly 2 items, the two
    lowest `idx`, while `allQueuedAcrossBatches()` returns all 5, (4) `sweepExpired` flips
    only rows whose `expires_at` is strictly in the past and returns their count, leaving
    a not-yet-expired and a NULL-`expires_at` row `queued`, (5) `expiryOf` returns
    `creationTime + ttl` for a well-formed cmd and `null` for each of: missing `cmd.cmd`,
    unparseable JSON, missing `meta`, non-numeric `creationTime`, non-numeric `ttl`, (6)
    `prune()` deletes a fully-mined batch whose `completed_at` is older than
    `BATCH_SUMMARY_RETENTION_MS` along with its item rows, and leaves a batch with a
    still-`queued` item untouched.

## Wave 3 (depends on Wave 2)

- [x] T4: Make `BatchFiller` use the bounded read, the indexed expiry sweep, the atomic
      place-and-record, and hourly pruning.
  - files: `apps/pythia/src/broadcast/batchFiller.ts`, `apps/pythia/src/broadcast/batchFiller.test.ts`
  - Reorder `tick()` so step 2's per-target headroom map is computed **before** the queued
    items are fetched, then call `this.batches.allQueuedAcrossBatches(totalHeadroom)` where
    `totalHeadroom` is the sum of the headroom map's values — the filler can never place
    more than that in one tick, so reading more is waste.
  - Replace step 1's per-item `isExpired` loop with a single
    `this.batches.sweepExpired(nowSeconds)` call placed before the fetch. Keep the existing
    `isExpired(item.cmd, nowSeconds)` guard immediately before submitting an item, as
    belt-and-braces for a row the sweep has not reached.
  - Wrap the `markPlaced` + `placements.record` pair in one `withBroadcastTransaction(...)`
    so a crash between them cannot leave a placed item with no placement record.
  - Add an hourly-rate-limited prune: track `lastPruneMs` on the instance and, when
    `this.clock() - lastPruneMs >= 3_600_000`, call `this.batches.prune(now)` and
    `this.placements.prune(now)`.
  - Extend the test file's fake `BatchStore`/`PlacementStore` doubles with
    `sweepExpired`/`prune` (and `prune` on the placements double). The existing
    "marks a queued item past its own TTL expired and never submits it" test is re-pointed
    at the `sweepExpired` seam; the other eight tests stay unmodified.
  - done when: `npm test -w @ancientpantheon/pythia -- broadcast/batchFiller` passes with
    tests proving — (1) `allQueuedAcrossBatches` is called with the summed headroom as its
    argument, (2) `sweepExpired` is called with the tick's `nowSeconds` and the expired item
    is never submitted, (3) `markPlaced` and `placements.record` both occur for an accepted
    item, (4) two ticks less than an hour apart call `prune` exactly once in total, while a
    tick an hour later calls it again.

- [x] T5: Point the composition root and the image at one SQLite database on `/data`, retiring
      the two JSON env vars.
  - files: `apps/pythia/src/index.ts`, `Dockerfile`, `DEPLOY.md`
  - In `index.ts`, replace the two `filePath:` options (currently
    `process.env.BROADCAST_PLACEMENTS_FILE || "./pythia-broadcast-placements.json"` at the
    `PlacementStore` construction and `process.env.BATCH_FILE || "./pythia-batches.json"` at
    the `BatchStore` construction) with one shared path computed as
    `join(process.env.PYTHIA_BROADCAST_DIR || "./pythia-broadcast", "broadcast.db")`,
    passed to **both** constructors so they share a connection.
  - In the `Dockerfile`, delete the now-unreferenced `ENV BROADCAST_PLACEMENTS_FILE=...`
    and `ENV BATCH_FILE=...` lines (and their comments) and add
    `ENV PYTHIA_BROADCAST_DIR=/data/broadcast` with a comment matching the style of the
    neighbouring `ENV PYTHIA_KHRONOTON_DIR=/data/khronoton` block.
  - In `DEPLOY.md`, replace the `BROADCAST_PLACEMENTS_FILE` and `BATCH_FILE` table rows with
    a single `PYTHIA_BROADCAST_DIR` row (`/data/broadcast` image default) describing it as
    the shared SQLite home for broadcast placements plus durable batch custody.
  - done when: `npm test -w @ancientpantheon/pythia -- tests/dockerEnvConsistency` passes
    (it scans every `process.env.*_FILE`/`*_DIR` the source reads and requires a matching
    Dockerfile `ENV` under `/data`, so a missed rename fails here), `npm run build -w
    @ancientpantheon/pythia` typechecks clean, and `grep -rn "BATCH_FILE\|BROADCAST_PLACEMENTS_FILE"
    apps/pythia/src Dockerfile DEPLOY.md` returns nothing.
  - Also done when the container round-trip is demonstrated: `docker build -t pythia:sqlitecheck .`,
    run it with `-v <vol>:/data` and `-e PYTHIA_API_KEYS='[{"name":"T","key":"pk_live_t"}]'`,
    `POST /stoachain/batch` + `/append` + `/finalize` with the `x-pythia-key` header, then
    `docker rm -f` the container, start a **new** one on the **same** volume, and
    `GET /stoachain/batch/<id>` still returns the batch with its counts intact. Quote the
    status bodies from before and after in the task report.

- [x] T6: Commit the write-amplification benchmark and record the before/after numbers.
  - files: `scripts/bench-broadcast-store.mjs` (new), `docs/work/batch-storage-engine/design.md`
  - Port the throwaway measurement into a committed script: build first, import
    `BatchStore`/`PlacementStore` from `apps/pythia/dist/broadcast/`, and for each
    `N ∈ {250, 500, 1000, 2000}` run the full lifecycle against a temp directory —
    `create`, `append` in chunks of 500 with ~400-byte signed commands, `finalize`, then per
    item `markPlaced` → `placements.record` → `markMined`. Report per N: mutation count,
    total bytes written, and bytes per item. Measure bytes as the **growth of the database
    file plus its `-wal` sidekick** across each mutation (summing `statSync().size` deltas),
    since SQLite appends rather than rewriting.
  - Add the resulting table to design.md under the existing measured-baseline table, labelled
    as the after-figures with the same date convention.
  - done when: `node scripts/bench-broadcast-store.mjs` prints a table whose N=2000 row is
    **under 50 MB** (baseline: 3,722 MB) and whose N=1000 → N=2000 bytes-written ratio is
    **under 2.5×** (baseline: 4.0×, quadratic), and design.md contains the printed figures.
