import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLACEMENT_RETENTION_MS } from "./db.js";
import { PlacementStore, type PlacementRecord } from "./placements.js";
import { MempoolObserver, MAX_KEYS_PER_POLL } from "./mempoolObserver.js";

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

describe("MempoolObserver.lookup", () => {
  it("resolves a cached key directly and answers undefined for one it has never seen", async () => {
    // The PUBLIC key route resolves through this: if it stopped hitting the
    // cache index (or started returning undefined for live keys), every valid
    // `/api/mempool/key/:requestKey` probe would 404 while the key is tracked.
    const store = placements();
    place(store, "rk1", { targetId: "node-a", url: "https://a", pool: "upload" });
    const observer = new MempoolObserver({
      placements: store,
      poll: async () => new Map([["rk1", { final: true, blockHeight: 9 }]]),
      clock: () => Date.now(),
    });

    await observer.tick();

    expect(observer.lookup("rk1")).toEqual(observer.snapshot().keys.find((k) => k.requestKey === "rk1"));
    expect(observer.lookup("rk1")?.blockHeight).toBe(9);
    expect(observer.lookup("rk-never-seen")).toBeUndefined();
  });
});

describe("MempoolObserver.load", () => {
  it("rolls up pool totals plus per-target unmined/piling-up counts, counting mined into neither", async () => {
    // What `/api/mempool` serves on every anonymous request. `unmined` must be
    // pending + piling-up (a piling-up key is still sitting in a node's
    // mempool), and a mined key must add to NO per-target load — otherwise the
    // published share would grow monotonically with historical traffic.
    const store = placements();
    place(store, "rk-a-pending", { targetId: "node-a", url: "https://a", pool: "upload" });
    place(store, "rk-a-mined", { targetId: "node-a", url: "https://a", pool: "upload" });
    place(store, "rk-b-stale", { targetId: "node-b", url: "https://b", pool: "observation" });
    const start = Date.now();
    let now = start;
    const observer = new MempoolObserver({
      placements: store,
      poll: async () => new Map([["rk-a-mined", { final: true, blockHeight: 3 }]]),
      clock: () => now,
      pilingUpAfterMs: 5_000,
    });

    now = start + 6_000; // rk-b-stale and rk-a-pending are both past the piling-up cut
    await observer.tick();
    const { totals, byTarget } = observer.load();

    expect(totals.upload).toEqual({ pending: 0, mined: 1, pilingUp: 1 });
    expect(totals.observation).toEqual({ pending: 0, mined: 0, pilingUp: 1 });
    expect(byTarget.get("node-a")).toEqual({ unmined: 1, pilingUp: 1 });
    expect(byTarget.get("node-b")).toEqual({ unmined: 1, pilingUp: 1 });
  });

  it("agrees with snapshot().totals while never materialising the key views", async () => {
    const store = placements();
    place(store, "rk1", { targetId: "node-a", url: "https://a", pool: "upload" });
    place(store, "rk2", { targetId: "node-a", url: "https://a", pool: "upload" });
    place(store, "rk3", { targetId: "node-c", url: "https://c", pool: "observation" });
    const observer = new MempoolObserver({
      placements: store,
      poll: async () => new Map([["rk1", { final: true, blockHeight: 1 }]]),
      clock: () => Date.now(),
    });

    await observer.tick();
    const load = observer.load();

    expect(load.totals).toEqual(observer.snapshot().totals);
    expect(load.byTarget.get("node-a")).toEqual({ unmined: 1, pilingUp: 0 });
    expect(load.byTarget.get("node-c")).toEqual({ unmined: 1, pilingUp: 0 });
    // A pure rollup: nothing in it carries a request key or a 7-field key view.
    expect(JSON.stringify([...load.byTarget.values()])).not.toContain("rk");
  });
});

describe("MempoolObserver cache eviction", () => {
  it("drops a cached entry older than PLACEMENT_RETENTION_MS on the next tick", async () => {
    // The cache had NO eviction anywhere, so it outlived its own source data
    // (the placement store prunes on exactly this window) and grew without
    // bound — every public request paid for all historical traffic.
    const store = placements();
    place(store, "rk-old", { targetId: "node-a", url: "https://a", pool: "upload" });
    const start = Date.now();
    let now = start;
    const observer = new MempoolObserver({
      placements: store,
      poll: async () => new Map(),
      clock: () => now,
    });

    await observer.tick();
    expect(observer.lookup("rk-old")).toBeDefined();

    now = start + PLACEMENT_RETENTION_MS + 1;
    await observer.tick();

    expect(observer.lookup("rk-old")).toBeUndefined();
    expect(observer.snapshot().keys).toEqual([]);
    expect(observer.load().totals.upload).toEqual({ pending: 0, mined: 0, pilingUp: 0 });
  });

  it("keeps an entry still inside the retention window", async () => {
    const store = placements();
    place(store, "rk-fresh", { targetId: "node-a", url: "https://a", pool: "upload" });
    const start = Date.now();
    let now = start;
    const observer = new MempoolObserver({
      placements: store,
      poll: async () => new Map(),
      clock: () => now,
    });

    await observer.tick();
    now = start + PLACEMENT_RETENTION_MS - 60_000;
    await observer.tick();

    expect(observer.lookup("rk-fresh")).toBeDefined();
  });

  it("keeps a MINED entry inside the window, which the admin view exists to show", async () => {
    // Mined keys are never re-polled, so they are only reachable through the
    // cache: evicting them early would empty `/admin/mempool`'s resolved rows.
    const store = placements();
    place(store, "rk-mined", { targetId: "node-a", url: "https://a", pool: "upload" });
    place(store, "rk-other", { targetId: "node-a", url: "https://a", pool: "upload" });
    const start = Date.now();
    let now = start;
    const observer = new MempoolObserver({
      placements: store,
      poll: async (keys) => (keys.includes("rk-mined") ? new Map([["rk-mined", { final: true, blockHeight: 11 }]]) : new Map()),
      clock: () => now,
    });

    await observer.tick();
    now = start + PLACEMENT_RETENTION_MS - 1;
    await observer.tick();

    expect(observer.lookup("rk-mined")?.status).toBe("mined");
    expect(observer.lookup("rk-mined")?.blockHeight).toBe(11);
  });
});

/**
 * Regression for the 2026-12-28 StoaChain node incident.
 *
 * Every tick sent EVERY unresolved request key in ONE /poll. With the
 * blockHeight bug keeping 5 days of keys unresolved, the node operator measured
 * single requests of 117 KB (~2,560 keys) every 15 s, and ~3 responses a minute
 * over 50 KB. The node's memory climbed to its 12 GB cap and it was OOM-killed
 * three times in a day while its unused siblings sat at ~1 GB.
 *
 * The blockHeight fix removes most of the volume, but an unbounded request is
 * still an unbounded request: one busy day would rebuild the same shape. The
 * poll is now chunked.
 */
const NOW_MS = Date.UTC(2026, 11, 29, 0, 0, 0);

describe("MempoolObserver — the poll is chunked, never one giant request", () => {
  it("splits a large key set into bounded chunks instead of one request", async () => {
    const placed = Object.fromEntries(
      Array.from({ length: 250 }, (_, i) => [
        `rk-${i}`,
        { placedAt: new Date(NOW_MS).toISOString(), placements: [{ targetId: "t", url: "u", pool: "upload" }] },
      ]),
    );
    const sizes: number[] = [];
    const observer = new MempoolObserver({
      placements: { all: () => placed, prune: () => 0 } as never,
      poll: async (keys) => {
        sizes.push(keys.length);
        return new Map();
      },
      clock: () => NOW_MS,
    });

    await observer.tick();

    expect(sizes.length).toBeGreaterThan(1);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(MAX_KEYS_PER_POLL);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(250);
  });
});
