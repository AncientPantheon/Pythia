import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlacementStore, type PlacementRecord } from "./placements.js";
import { MempoolObserver } from "./mempoolObserver.js";

const tmpDirs: string[] = [];
function placements(): PlacementStore {
  const dir = mkdtempSync(join(tmpdir(), "pythia-mempool-"));
  tmpDirs.push(dir);
  return new PlacementStore({ filePath: join(dir, "placements.json") });
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function place(store: PlacementStore, requestKey: string, record: PlacementRecord): void {
  store.record(requestKey, [record]);
}

describe("MempoolObserver", () => {
  it("shows a key the poll resolves final:true as mined with the right blockHeight after tick()", async () => {
    const store = placements();
    place(store, "rk1", { targetId: "node-a", url: "https://a", pool: "upload" });
    const observer = new MempoolObserver({
      placements: store,
      poll: async () => new Map([["rk1", { final: true, blockHeight: 42 }]]),
      clock: () => 1000,
    });

    await observer.tick();
    const key = observer.snapshot().keys.find((k) => k.requestKey === "rk1");

    expect(key?.status).toBe("mined");
    expect(key?.blockHeight).toBe(42);
  });

  it("shows a key the poll leaves unresolved and younger than pilingUpAfterMs as pending", async () => {
    const store = placements();
    place(store, "rk1", { targetId: "node-a", url: "https://a", pool: "upload" });
    // placedAt is stamped with real wall-clock time by PlacementStore.record(), so
    // the injected clock must be anchored to real time too, not an arbitrary small int.
    let now = Date.now();
    const observer = new MempoolObserver({
      placements: store,
      poll: async () => new Map(),
      clock: () => now,
      pilingUpAfterMs: 5000,
    });

    await observer.tick();
    const key = observer.snapshot().keys.find((k) => k.requestKey === "rk1");

    expect(key?.status).toBe("pending");
  });

  it("shows the same unresolved key as piling-up once the injected clock advances past pilingUpAfterMs", async () => {
    const store = placements();
    place(store, "rk1", { targetId: "node-a", url: "https://a", pool: "upload" });
    const start = Date.now();
    let now = start;
    const observer = new MempoolObserver({
      placements: store,
      poll: async () => new Map(),
      clock: () => now,
      pilingUpAfterMs: 5000,
    });

    await observer.tick(); // still fresh
    expect(observer.snapshot().keys.find((k) => k.requestKey === "rk1")?.status).toBe("pending");

    now = start + 6000; // past pilingUpAfterMs relative to placedAt
    await observer.tick();
    const key = observer.snapshot().keys.find((k) => k.requestKey === "rk1");

    expect(key?.status).toBe("piling-up");
  });

  it("never re-polls a key once it's mined — a second tick's poll call omits it", async () => {
    const store = placements();
    place(store, "rk1", { targetId: "node-a", url: "https://a", pool: "upload" });
    place(store, "rk2", { targetId: "node-b", url: "https://b", pool: "observation" });
    const calls: string[][] = [];
    const observer = new MempoolObserver({
      placements: store,
      poll: async (keys) => {
        calls.push(keys);
        if (calls.length === 1) return new Map([["rk1", { final: true, blockHeight: 7 }]]);
        return new Map();
      },
      clock: () => 1000,
    });

    await observer.tick();
    await observer.tick();

    expect(calls[1]).not.toContain("rk1");
    expect(calls[1]).toContain("rk2");
  });

  it("snapshot().totals counts multiple keys split across pool: upload and observation", async () => {
    const store = placements();
    place(store, "rk-upload-1", { targetId: "node-a", url: "https://a", pool: "upload" });
    place(store, "rk-upload-2", { targetId: "node-b", url: "https://b", pool: "upload" });
    place(store, "rk-obs-1", { targetId: "node-c", url: "https://c", pool: "observation" });
    const observer = new MempoolObserver({
      placements: store,
      poll: async () => new Map([["rk-upload-1", { final: true, blockHeight: 1 }]]),
      clock: () => 1000,
    });

    await observer.tick();
    const totals = observer.snapshot().totals;

    expect(totals.upload).toEqual({ pending: 1, mined: 1, pilingUp: 0 });
    expect(totals.observation).toEqual({ pending: 1, mined: 0, pilingUp: 0 });
  });
});
