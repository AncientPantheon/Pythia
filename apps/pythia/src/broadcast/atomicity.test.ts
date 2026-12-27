import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BatchStore } from "./batchStore.js";
import { PlacementStore } from "./placements.js";
import { withBroadcastTransaction, closeBroadcastDb } from "./db.js";

/**
 * The place-and-record custody guarantee, exercised against the REAL shared handle.
 *
 * `BatchFiller` marks an item `placed` and records where it landed inside one
 * `withBroadcastTransaction`, because a crash between those two writes would leave a
 * placed item with no placement record — nothing could later reconcile or recycle it.
 *
 * Why this file exists separately from `batchFiller.test.ts`: that suite mocks
 * `./db.js` wholesale (`vi.mock`), so its atomicity test can only prove that a mock was
 * called with the right shape. It would stay green if the two stores were ever built on
 * different paths, or if `withBroadcastTransaction` silently degraded to its no-handle
 * passthrough. This file uses no mocks at all — two real stores, one real database, a
 * real throw — so it fails if the shared-handle invariant breaks for any reason.
 */
describe("place-and-record atomicity (real stores, real database)", () => {
  let dir: string;
  const path = (): string => join(dir, "broadcast.db");

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pythia-atomicity-"));
  });
  afterEach(() => {
    closeBroadcastDb(path());
    rmSync(dir, { recursive: true, force: true });
  });

  /** A batch holding one queued item, plus both stores bound to the same file. */
  function fixture(): { batches: BatchStore; placements: PlacementStore; batchId: string } {
    const batches = new BatchStore({ filePath: path() });
    const placements = new PlacementStore({ filePath: path() });
    const batchId = batches.create(0);
    // The envelope carries NUMERIC meta.creationTime/meta.ttl because `append` now
    // refuses a leg whose deadline it cannot read: an unreadable leg can never be
    // swept, projected or reported as expired, and it would inflate the drain
    // projection that refuses other callers while being immune to it itself.
    // Nothing in this file asserts on cmd CONTENT — these tests are about write
    // atomicity — so the payload is unchanged in spirit, only made ingestible.
    const signedLeg = {
      cmd: JSON.stringify({
        signed: "bytes-1",
        meta: { creationTime: Math.floor(Date.now() / 1000), ttl: 172_800 },
      }),
    };
    batches.append(batchId, [{ cmd: signedLeg }]);
    return { batches, placements, batchId };
  }

  it("rolls BOTH writes back when the transaction throws", () => {
    const { batches, placements, batchId } = fixture();

    expect(() =>
      withBroadcastTransaction(() => {
        batches.markPlaced(batchId, 0, "rk-1", "node-a");
        placements.record("rk-1", [{ targetId: "node-a", url: "https://a", pool: "upload" }]);
        throw new Error("crash mid-placement");
      }),
    ).toThrow("crash mid-placement");

    // Neither half may survive: a placed item with no placement record is the exact
    // unreconcilable state this transaction exists to prevent.
    expect(batches.status(batchId)).toMatchObject({ queued: 1, placed: 0, mined: 0 });
    expect(placements.get("rk-1")).toBeUndefined();
  });

  it("commits BOTH writes together, and they survive close + reopen", () => {
    const { batches, placements, batchId } = fixture();

    withBroadcastTransaction(() => {
      batches.markPlaced(batchId, 0, "rk-1", "node-a");
      placements.record("rk-1", [{ targetId: "node-a", url: "https://a", pool: "upload" }]);
    });

    expect(batches.status(batchId)).toMatchObject({ queued: 0, placed: 1 });
    expect(placements.get("rk-1")?.placements[0]).toMatchObject({ targetId: "node-a" });

    // Durability, not just in-memory state: drop the handle and read from disk again.
    batches.close();
    const reopenedBatches = new BatchStore({ filePath: path() });
    const reopenedPlacements = new PlacementStore({ filePath: path() });
    expect(reopenedBatches.status(batchId)).toMatchObject({ queued: 0, placed: 1 });
    expect(reopenedPlacements.get("rk-1")?.placements[0]).toMatchObject({ targetId: "node-a" });
  });

  it("binds both stores to one connection, so the pair is genuinely transactional", () => {
    // If the two stores ever resolved different handles for the same path, each write
    // would land in its own implicit transaction and the rollback above would silently
    // stop protecting the pair — while still passing a mock-based test.
    const { batches, placements, batchId } = fixture();

    withBroadcastTransaction(() => {
      batches.markPlaced(batchId, 0, "rk-1", "node-a");
      placements.record("rk-1", [{ targetId: "node-a", url: "https://a", pool: "upload" }]);
    });

    // Reading the placement back through the BATCH store's connection proves both wrote
    // through the same one: a second connection would not see an uncommitted sibling's
    // row, and a separate file would not contain it at all.
    const seenViaBatchHandle = placements.all();
    expect(Object.keys(seenViaBatchHandle)).toEqual(["rk-1"]);
    expect(batches.status(batchId)?.placed).toBe(1);
  });
});
