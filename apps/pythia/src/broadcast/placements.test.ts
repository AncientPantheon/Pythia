import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlacementStore, type PlacementRecord } from "./placements.js";
import { BatchStore } from "./batchStore.js";
import { PLACEMENT_RETENTION_MS } from "./db.js";

let dir: string;
const path = () => join(dir, "broadcast.db");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pythia-placements-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("PlacementStore", () => {
  it("records placements for a request key and returns them exactly via get(), with an ISO placedAt", () => {
    const store = new PlacementStore({ filePath: path() });
    const placements: PlacementRecord[] = [
      { targetId: "node-a", url: "https://a", pool: "upload" },
      { targetId: "node-b", url: "https://b", pool: "observation" },
    ];

    store.record("req-key-1", placements);
    const result = store.get("req-key-1");

    expect(result?.placements).toEqual(placements);
    expect(() => new Date(result!.placedAt).toISOString()).not.toThrow();
    expect(new Date(result!.placedAt).toISOString()).toBe(result!.placedAt);
  });

  it("round-trips through disk — a second instance pointed at the same filePath sees data recorded by the first", () => {
    const first = new PlacementStore({ filePath: path() });
    const placements: PlacementRecord[] = [{ targetId: "node-c", url: "https://c", pool: "upload" }];
    first.record("req-key-2", placements);

    // Closing first drops the cached handle, so `second` must genuinely reopen the file
    // rather than inheriting an in-process connection that still holds the row.
    first.close();

    const second = new PlacementStore({ filePath: path() });
    expect(second.get("req-key-2")?.placements).toEqual(placements);
  });

  // Both stores share ONE connection per file — that is what makes marking an item placed
  // and recording its placement commit atomically. `close()` evicts and closes that shared
  // handle, so a store that froze it at construction would be left holding a dead one while
  // its partner transparently reopened: the one-connection-per-path invariant would break
  // silently, on whichever store happened not to close.
  it("keeps working after a BatchStore on the same file closes the shared handle", () => {
    const filePath = path();
    const placements = new PlacementStore({ filePath });
    const batches = new BatchStore({ filePath });
    const records: PlacementRecord[] = [{ targetId: "node-a", url: "https://a", pool: "upload" }];

    batches.close();

    expect(() => placements.record("req-key-after-close", records)).not.toThrow();
    expect(placements.get("req-key-after-close")?.placements).toEqual(records);
  });

  it("returns undefined for a request key that was never recorded", () => {
    const store = new PlacementStore({ filePath: path() });
    expect(store.get("never-recorded")).toBeUndefined();
  });

  it("all() returns every recorded key with its own placements/placedAt after two record() calls", () => {
    const store = new PlacementStore({ filePath: path() });
    const placementsA: PlacementRecord[] = [{ targetId: "node-a", url: "https://a", pool: "upload" }];
    const placementsB: PlacementRecord[] = [{ targetId: "node-b", url: "https://b", pool: "observation" }];

    store.record("req-key-a", placementsA);
    store.record("req-key-b", placementsB);
    const all = store.all();

    expect(Object.keys(all).sort()).toEqual(["req-key-a", "req-key-b"]);
    expect(all["req-key-a"].placements).toEqual(placementsA);
    expect(all["req-key-b"].placements).toEqual(placementsB);
    expect(all["req-key-a"].placedAt).toBe(store.get("req-key-a")?.placedAt);
    expect(all["req-key-b"].placedAt).toBe(store.get("req-key-b")?.placedAt);
  });

  it("all() on a fresh store with nothing recorded returns {}", () => {
    const store = new PlacementStore({ filePath: path() });
    expect(store.all()).toEqual({});
  });

  it("recording the same request key twice replaces the entry instead of throwing or duplicating", () => {
    // A retried submit can record the same key again; a bare INSERT would blow up on the
    // primary key, and a duplicate row would make all() report the key twice.
    const store = new PlacementStore({ filePath: path() });
    const firstPlacements: PlacementRecord[] = [{ targetId: "node-a", url: "https://a", pool: "upload" }];
    const secondPlacements: PlacementRecord[] = [{ targetId: "node-b", url: "https://b", pool: "observation" }];

    store.record("req-key-dup", firstPlacements);
    expect(() => store.record("req-key-dup", secondPlacements)).not.toThrow();

    expect(store.get("req-key-dup")?.placements).toEqual(secondPlacements);
    expect(Object.keys(store.all())).toEqual(["req-key-dup"]);
  });

  describe("prune", () => {
    it("deletes a placement older than PLACEMENT_RETENTION_MS and returns the deleted count", () => {
      // Nothing else ever removes placement rows, so without this /data grows forever.
      const store = new PlacementStore({ filePath: path() });
      store.record("req-key-stale", [{ targetId: "node-a", url: "https://a", pool: "upload" }]);
      // Read the clock after record() so the row is provably at least this old at `nowMs`.
      const placedNoLaterThan = Date.now();

      const deleted = store.prune(placedNoLaterThan + PLACEMENT_RETENTION_MS + 1);

      expect(deleted).toBe(1);
      expect(store.get("req-key-stale")).toBeUndefined();
      expect(store.all()).toEqual({});
    });

    it("leaves a placement made 1 ms ago untouched and returns 0", () => {
      // Pruning a live key would make MempoolObserver forget an in-flight placement.
      const store = new PlacementStore({ filePath: path() });
      // Read the clock before record() so the row is provably no older than `nowMs - 1`.
      const placedNoEarlierThan = Date.now();
      const placements: PlacementRecord[] = [{ targetId: "node-a", url: "https://a", pool: "upload" }];
      store.record("req-key-fresh", placements);

      const deleted = store.prune(placedNoEarlierThan + 1);

      expect(deleted).toBe(0);
      expect(store.get("req-key-fresh")?.placements).toEqual(placements);
    });
  });
});
