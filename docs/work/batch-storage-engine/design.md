# Batch Storage Engine — Design

## Problem

`BatchStore` and `PlacementStore` persist by serializing their **entire** in-memory state
to a JSON file on **every mutation**. Since the filler marks each item placed and then
mined individually, draining a batch costs O(N) full-file rewrites of an O(N) file — O(N²)
bytes written. This is measured, not estimated (`/tmp/bench-batchstore.mjs`, 2026-12-25,
~400-byte signed commands):

| Batch (N) | Full-file rewrites | Bytes written | Actual data |
|---|---|---|---|
| 250 | 753 | 58 MB | 0.18 MB |
| 500 | 1,503 | 233 MB | 0.36 MB |
| 1,000 | 3,004 | 930 MB | 0.72 MB |
| 2,000 | 6,006 | 3,722 MB | 1.44 MB |

Doubling N quadruples the write volume, confirming the quadratic. Extrapolated, a single
10,000-item batch costs **~93 GB of disk writes to move ~4 MB of data** (~23,000×
amplification). Two further limits compound it: the whole store is `JSON.parse`d into
memory at boot (a 1M-item batch would be a ~720 MB file, several GB as live objects — the
container OOMs before write volume matters), and `allQueuedAcrossBatches()` /
`allPlacedAcrossBatches()` materialize the complete backlog **every 15-second tick**.
Finally, nothing is ever pruned, so `/data` grows without bound. This directly blocks the
project's stated target of batches in the tens of thousands growing toward millions.

### Result after this change

Measured 2026-12-25 via the committed `scripts/bench-broadcast-store.mjs` — identical
workload, fixture size and mutation sequence as the baseline above:

| Batch (N) | Mutations | Bytes written | Per item | vs JSON |
|---|---|---|---|---|
| 250 | 753 | 4.2 MB | 17.2 KB | 14× less |
| 500 | 1,503 | 4.4 MB | 9.0 KB | 53× less |
| 1,000 | 3,004 | 4.8 MB | 4.9 KB | 194× less |
| 2,000 | 6,006 | 5.5 MB | 2.8 KB | **677× less** |

The N=1,000 → N=2,000 ratio is **1.16×** (was 4.0×), so the quadratic is gone; per-item
cost now *falls* as batches grow, because fixed page and schema overhead amortizes. The
measurement sums each file's positive size deltas independently (db, `-wal`, `-shm`), which
double-counts bytes that pass through the WAL and are later checkpointed — a deliberate
upper bound, the honest direction for a "stays under" claim. The script also asserts
`status().mined === N` per run, so a store that silently stopped recording could not report
a flattering number.

## Approach

Replace the JSON persistence of **both** stores with **SQLite** via `better-sqlite3` —
already a production dependency of `apps/pythia` (`^12.11.1`), already shipped in the
image, already used by Khronoton. Follow `automaton/khronoton/db.ts`'s established
pattern exactly: runtime `createRequire` (so no bundler statically analyses the native
module), a directory on the `/data` volume, idempotent schema install, a cached handle,
`journal_mode = WAL`. One deliberate divergence from Khronoton: the handle is cached in a
module-level `Map` keyed by **resolved absolute path** rather than as a single
`globalThis` singleton, because two stores must share the handle for one path while tests
open many independent paths in the same process.

**Both stores share one database file.** This is forced, not chosen: the requirement that
marking an item placed and recording its placement commit atomically cannot be met across
two separate SQLite files. One `broadcast.db` holds both.

**The public method signatures of both classes are preserved**, so `BatchFiller`, the
routes, and `MempoolObserver` are untouched and their existing tests become the proof that
behavior did not shift. The single exception is additive: `allQueuedAcrossBatches()` gains
an optional `limit`, which existing callers may ignore.

Key mechanics:

- **Mined → `DELETE` the row**, and increment a `mined_count` column on the batch row in
  the same transaction. `status()` keeps reporting accurate totals forever at O(1)
  storage, even though the item itself is gone. This is what makes "when it's done we
  simply delete" compatible with the existing status contract.
- **Expired-undelivered rows are kept** (with `cmd` cleared), because `status()` must list
  each one's index and `referenceTag` so the caller can rebuild and re-sign replacements.
  They are few by nature.
- **One transaction per tick** wraps that tick's state transitions, so the drain costs a
  handful of fsyncs rather than one per item.
- **`synchronous = FULL`** alongside WAL. This store *is* the delivery guarantee, so an
  `append` that returned 200 must survive power loss; WAL+FULL is still vastly cheaper
  than rewriting a multi-MB file. (`NORMAL` was rejected: it can lose the most recent
  commits on OS crash, which for an accepted `append` means silently dropping custody of
  commands the caller was told Pythia had.)
- **Bounded reads.** The filler can never place more items in one tick than the fleet has
  headroom for, so it passes that bound as `limit` instead of materializing the backlog.
- **Retention**, owner-specified: placement rows are pruned once they were **placed** more
  than **2.5 × the chain's maximum TTL** ago. Pruning on placement age rather than mined
  time is deliberate and strictly simpler: past 2.5× a 2-day ceiling a key is necessarily
  resolved — mined, expired, or dead — so no `mined_at` column and no change to
  `MempoolObserver` is needed to know when a row is safe to drop. Max TTL is a hard
  chainweb limit of 172,800s
  (2 days, `defaultMaxTTLSeconds`, enforced in both Pact4 and Pact5), so this is 5 days —
  derived in code from a named max-TTL constant, never a literal `5`, so the relationship
  stays self-documenting. Completed batch summaries are pruned after **30 days**. Pruning
  is a cheap indexed `DELETE` on the existing filler tick, rate-limited to hourly; no new
  background loop.

**No data migration is needed.** Neither JSON store was ever writable in the container —
`/app` is root-owned while the process runs as uid 1001, the defect fixed in v3.3.14 — so
no production data exists in either file. Local dev files are disposable.

Alternatives considered:

- **One file per transaction plus a ledger** (the owner's first proposal) — correctly kills
  the amplification, and rejected only on the surrounding costs: the ledger would have to
  be strictly append-only or it reinstates the same problem one level up; a million files
  needs directory sharding; a ~400-byte command still occupies a 4 KB block (~10× on disk);
  and answering "what is still queued" means touching up to N files per tick.
- **Keep JSON, batch the writes** (debounce persist, flush every N ms) — smallest diff, but
  only lowers the constant: writes stay O(N) per flush of an O(N) file, boot still parses
  everything, and a crash loses the un-flushed window of a custody store.
- **Postgres / external DB** — rejected outright: a new service dependency and operational
  surface for something that is single-writer, single-process, local state.

## Acceptance criteria

- [ ] Re-running the same benchmark shows **linear** growth: going from N=1,000 to N=2,000
      roughly doubles bytes written rather than quadrupling it, and N=2,000 writes under
      50 MB (today: 3,722 MB).
- [ ] Every existing test for `BatchStore`, `PlacementStore`, `BatchFiller`, the batch
      routes, and `MempoolObserver` passes **unmodified**, except where a test asserts
      JSON-file layout directly.
- [ ] After an item mines, its row is absent from the database while
      `GET /stoachain/batch/<id>` still reports it in `mined`.
- [ ] Marking an item placed and recording its placement commit atomically: killing the
      process between them cannot produce a placed item with no placement record.
- [ ] A placement recorded more than 2.5 × max-TTL ago is gone from the database;
      a batch completed more than 30 days ago is gone; neither prune touches live rows.
- [ ] A tick reads at most as many queued items as the fleet has headroom for, rather than
      the whole backlog, and boot does not load all rows into memory.
- [ ] The database lives under the `/data` volume and a batch survives container
      destruction and recreation; `dockerEnvConsistency.test.ts` covers the new env var.

## Out of scope

- Migrating existing JSON data from either store (none exists in production).
- Converting the other nine JSON-backed stores (`stats`, `connectors`, `txsenders`,
  `verifiers`, `settings`, `pyth-*`, `ephemeral-keys`) — unrelated and far smaller.
- Metering broadcast/batch traffic into stats + the Pyth ledger (known gap, own design).
- The `pythia-client` batch SDK and its transparent chunking (known gap, own topic).
- Any change to the gate, the routes' request/response shapes, or the filler's placement
  algorithm.
