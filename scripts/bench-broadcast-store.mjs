/**
 * Write-amplification benchmark for the shared broadcast store.
 *
 * Why this exists: the JSON-file implementation this replaced serialized its ENTIRE
 * state on every mutation, so draining a batch cost O(N) full rewrites of an O(N)
 * file — O(N²) bytes written. That was measured, not guessed, and the numbers are in
 * `docs/work/batch-storage-engine/design.md`. This script is the standing check that
 * the SQLite implementation is linear instead, and is the acceptance gate for the
 * topic: N=2000 must write well under 50 MB (JSON baseline: 3,722 MB), and the
 * N=1000 → N=2000 ratio must be near 2× rather than the JSON baseline's 4×.
 *
 * Run: `npm run build -w @ancientpantheon/pythia && node scripts/bench-broadcast-store.mjs`
 *
 * Measurement note: SQLite in WAL mode appends to `<db>-wal` on commit and folds it
 * back into `<db>` on checkpoint. We therefore sum the POSITIVE size deltas of each
 * file independently (db, -wal, -shm) after every mutation. That double-counts bytes
 * which pass through the WAL and are later checkpointed into the main file, so the
 * figure is a deliberate UPPER BOUND — the honest direction for a "stays under X" claim.
 */
import { BatchStore } from "../apps/pythia/dist/broadcast/batchStore.js";
import { PlacementStore } from "../apps/pythia/dist/broadcast/placements.js";
import { mkdtempSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Same fixture shape and size class as the JSON baseline run, so the comparison is
// apples-to-apples: a ~400-byte signed command.
const PAYLOAD = "x".repeat(300);
const cmd = () => ({
  cmd: JSON.stringify({ meta: { creationTime: 1, ttl: 99_999 }, payload: PAYLOAD }),
  hash: "h".repeat(43),
  sigs: [{ sig: "s".repeat(128) }],
});

const CHUNK = 500;
const SIZES = [250, 500, 1000, 2000];

function run(N) {
  const dir = mkdtempSync(join(tmpdir(), "bench-broadcast-"));
  const dbPath = join(dir, "broadcast.db");
  const batches = new BatchStore({ filePath: dbPath });
  const placements = new PlacementStore({ filePath: dbPath });

  // Track each file's own high-water growth; a shrinking WAL (checkpoint) contributes 0.
  const tracked = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`];
  const last = new Map(tracked.map((f) => [f, 0]));
  let bytes = 0;
  let mutations = 0;

  const measure = () => {
    mutations++;
    for (const f of tracked) {
      let size = 0;
      try {
        size = statSync(f).size;
      } catch {
        size = 0; // not created yet, or already checkpointed away
      }
      const delta = size - last.get(f);
      if (delta > 0) bytes += delta;
      last.set(f, size);
    }
  };

  const id = batches.create(0);
  measure();

  for (let i = 0; i < N; i += CHUNK) {
    const items = [];
    for (let j = 0; j < Math.min(CHUNK, N - i); j++) items.push({ cmd: cmd() });
    batches.append(id, items);
    measure();
  }
  batches.finalize(id, N);
  measure();

  // The drain: exactly what BatchFiller does per item over the batch's life.
  for (let i = 0; i < N; i++) {
    batches.markPlaced(id, i, `rk-${i}`, "node-a");
    measure();
    placements.record(`rk-${i}`, [{ targetId: "node-a", url: "https://a", pool: "upload" }]);
    measure();
    batches.markMined(id, i);
    measure();
  }

  const status = batches.status(id);
  batches.close();
  rmSync(dir, { recursive: true, force: true });
  return { N, mutations, bytes, mined: status?.mined };
}

const results = [];
for (const N of SIZES) results.push(run(N));

console.log("N      mutations   written       per_item   mined");
for (const r of results) {
  const mb = r.bytes / 1024 / 1024;
  console.log(
    `${String(r.N).padStart(5)}  ${String(r.mutations).padStart(9)}  ` +
      `${mb.toFixed(1).padStart(8)} MB  ${(r.bytes / r.N / 1024).toFixed(1).padStart(7)} KB  ` +
      `${String(r.mined).padStart(5)}`,
  );
}

// The two acceptance gates from docs/work/batch-storage-engine/plan.md T6.
const at1000 = results.find((r) => r.N === 1000);
const at2000 = results.find((r) => r.N === 2000);
const mbAt2000 = at2000.bytes / 1024 / 1024;
const ratio = at2000.bytes / at1000.bytes;
console.log(`\nN=2000 total: ${mbAt2000.toFixed(1)} MB (gate: < 50 MB; JSON baseline 3722 MB)`);
console.log(`N=1000 -> N=2000 ratio: ${ratio.toFixed(2)}x (gate: < 2.5x; JSON baseline 4.0x quadratic)`);

// A correctness tripwire: if mined rows were not actually deleted and counted, the
// whole premise of the measurement is wrong, so fail loudly rather than report a
// flattering number for a store that silently stopped working.
for (const r of results) {
  if (r.mined !== r.N) {
    console.error(`\nFAIL: N=${r.N} reported mined=${r.mined}, expected ${r.N}`);
    process.exit(1);
  }
}

if (mbAt2000 >= 50 || ratio >= 2.5) {
  console.error("\nFAIL: write-amplification gate not met");
  process.exit(1);
}
console.log("\nPASS: both gates met");
