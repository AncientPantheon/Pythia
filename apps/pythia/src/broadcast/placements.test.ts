import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlacementStore, type PlacementRecord } from "./placements.js";

let dir: string;
const path = () => join(dir, "placements.json");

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

    const second = new PlacementStore({ filePath: path() });
    expect(second.get("req-key-2")?.placements).toEqual(placements);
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
});
