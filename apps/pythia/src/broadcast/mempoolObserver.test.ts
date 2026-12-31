import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLACEMENT_RETENTION_MS } from "./db.js";
import { PlacementStore, type PlacementRecord } from "./placements.js";
import { PollOutputsTooLargeError } from "../reads/poll.js";
import { MAX_PLACEMENTS_PER_TICK } from "./batchFiller.js";
import {
  MempoolObserver,
  MAX_KEYS_PER_POLL,
  MAX_KEYS_PER_TICK,
  REFUSED_KEY_BACKOFF_MS,
  type PollOutcome,
} from "./mempoolObserver.js";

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

/**
 * Regression for design R2 — the PERMANENT 413 loop.
 *
 * Chainweb v3.3.0-stoa1 caps one `/poll`'s stored OUTPUTS (16 MiB by default) and
 * answers 413 past it. That refusal is DETERMINISTIC: the identical 100 keys will
 * be refused forever, so the blanket `catch` that leaves a chunk for the next tick
 * turned the cap into an endless same-size retry against a node — the bug class
 * that OOM-killed a StoaChain node on 2026-12-28, reintroduced by their new cap.
 * The tick must therefore SHRINK the chunk inside the same tick, and must do so
 * within a bounded number of requests: an unbounded split tree over 100 keys is
 * 199 requests, which would cure the loop by handing the node even more work.
 */
function fakePlacements(count: number, prefix = "rk"): never {
  const placed = Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      `${prefix}-${i}`,
      { placedAt: new Date(NOW_MS).toISOString(), placements: [{ targetId: "t", url: "u", pool: "upload" }] },
    ]),
  );
  return { all: () => placed, prune: () => 0 } as never;
}

function tooLarge(): PollOutputsTooLargeError {
  return new PollOutputsTooLargeError({ source: "https://node-a", maxOutputBytes: 16 * 1024 * 1024 });
}

describe("MempoolObserver — a 413 splits the chunk inside the tick (design R2)", () => {
  it("halves a chunk the node refused as too large and resolves every key from the halves", async () => {
    // The sequence is the assertion: one 100-key request, refused, then the SAME
    // tick re-asks as 50 + 50. Without the split those 100 keys stay unresolved
    // and come back at 100 on the next tick, forever.
    const sizes: number[] = [];
    const observer = new MempoolObserver({
      placements: fakePlacements(100),
      poll: async (keys) => {
        sizes.push(keys.length);
        if (keys.length > 50) throw tooLarge();
        return new Map(keys.map((k) => [k, { final: true, blockHeight: 5 }]));
      },
      clock: () => NOW_MS,
    });

    await observer.tick();

    expect(sizes).toEqual([100, 50, 50]);
    expect(observer.snapshot().keys.filter((k) => k.status === "mined")).toHaveLength(100);
  });

  it("drops a single key that still 413s instead of looping, and still resolves the rest of the tick", async () => {
    // A one-key chunk cannot be halved. It must be left unresolved for the next
    // tick and the tick must MOVE ON: splitting forever, or re-asking the same
    // single key, is the same permanent loop in a smaller body.
    const calls: string[][] = [];
    const observer = new MempoolObserver({
      placements: fakePlacements(2),
      poll: async (keys) => {
        calls.push([...keys]);
        if (keys.includes("rk-0")) throw tooLarge();
        return new Map(keys.map((k) => [k, { final: true, blockHeight: 9 }]));
      },
      clock: () => NOW_MS,
    });

    await observer.tick();

    // [rk-0, rk-1] refused -> [rk-0] refused and dropped -> [rk-1] resolves.
    expect(calls).toEqual([["rk-0", "rk-1"], ["rk-0"], ["rk-1"]]);
    expect(observer.lookup("rk-0")?.status).toBe("pending");
    expect(observer.lookup("rk-1")?.status).toBe("mined");
  });

  it("does NOT split on any other error — the chunk is left unresolved exactly as before", async () => {
    // Lock on today's behaviour. A transient 500 or a socket reset is not
    // size-related: halving it doubles the requests a struggling node receives.
    const sizes: number[] = [];
    const observer = new MempoolObserver({
      placements: fakePlacements(100),
      poll: async (keys) => {
        sizes.push(keys.length);
        throw new Error("connect ECONNREFUSED");
      },
      clock: () => NOW_MS,
    });

    await observer.tick();

    expect(sizes).toEqual([100]);
    expect(observer.snapshot().keys.every((k) => k.status === "pending")).toBe(true);
  });

  it("stays inside 2 x ceil(polled/100) requests when EVERY request is refused as too large", async () => {
    // The worst case is the one that matters: a full halving tree down to single
    // keys is 2L-1 requests per chunk (199 for 100 keys), which would answer an
    // overloaded node by flooding it. The per-tick split budget is what bounds it.
    //
    // The bound's base is the keys this tick actually POLLS — min(K, MAX_KEYS_PER_TICK)
    // since the per-tick cap landed, not K. Same budget, same intent; the cap is what
    // stops the budget itself growing with the backlog (see the 25,000-key case).
    const keyCount = 1000;
    const sizes: number[] = [];
    const observer = new MempoolObserver({
      placements: fakePlacements(keyCount),
      poll: async (keys) => {
        sizes.push(keys.length);
        throw tooLarge();
      },
      clock: () => NOW_MS,
    });

    await observer.tick();

    const chunks = Math.ceil(Math.min(keyCount, MAX_KEYS_PER_TICK) / MAX_KEYS_PER_POLL);
    // Both halves of the bound: it DID split (or the assertion below would pass
    // by doing nothing at all), and it never exceeded one extra request per chunk.
    expect(sizes.length).toBeGreaterThan(chunks);
    expect(sizes.length).toBeLessThanOrEqual(2 * chunks);
    expect(observer.snapshot().keys.every((k) => k.status === "pending")).toBe(true);
  });
});

/**
 * Design D1 — an EXPIRED key must stop being polled.
 *
 * `pollConfirmations` reports `status: "expired"` for a chainweb `TxExpired`
 * result: the TTL elapsed, the tx is in no block, and it can NEVER be mined. The
 * observer used to receive that as `final: false`, i.e. as "still pending", so a
 * dead key was re-polled every 15 s until PLACEMENT_RETENTION_MS (2.5 × the max
 * TTL — five days) evicted it. Five days of requests, per expired key, for an
 * answer the node has already given. Expired is therefore RESOLVED here, exactly
 * as mined is, and it stays visible: the point is to stop polling it, not to hide it.
 */
describe("MempoolObserver — expired keys are resolved, not re-polled (design D1)", () => {
  it("caches an expired key as \"expired\" while a mined and an unmined sibling are unaffected", async () => {
    const observer = new MempoolObserver({
      placements: fakePlacements(3),
      poll: async (keys) => {
        const answered = new Map<string, PollOutcome>();
        for (const k of keys) {
          if (k === "rk-0") answered.set(k, { final: false, expired: true });
          else if (k === "rk-1") answered.set(k, { final: true, blockHeight: 77 });
        }
        return answered;
      },
      clock: () => NOW_MS,
    });

    await observer.tick();

    expect(observer.lookup("rk-0")?.status).toBe("expired");
    expect(observer.lookup("rk-1")?.status).toBe("mined");
    expect(observer.lookup("rk-1")?.blockHeight).toBe(77);
    expect(observer.lookup("rk-2")?.status).toBe("pending");
  });

  it("omits the expired key from the NEXT tick's poll, exactly as it omits a mined one", async () => {
    // The whole point of the third status. If this key comes back in the second
    // tick's list, it comes back in every tick's list for five days.
    const calls: string[][] = [];
    const observer = new MempoolObserver({
      placements: fakePlacements(2),
      poll: async (keys) => {
        calls.push([...keys]);
        return new Map(keys.filter((k) => k === "rk-0").map((k) => [k, { final: false, expired: true }]));
      },
      clock: () => NOW_MS,
    });

    await observer.tick();
    await observer.tick();

    expect(calls[0]).toEqual(["rk-0", "rk-1"]);
    expect(calls[1]).toEqual(["rk-1"]);
  });

  it("keeps an expired key visible but counts it as neither pending nor occupying a node", async () => {
    // Visible (the admin view and the public key route are how a caller learns the
    // tx died), but NOT load: an expired tx holds no mempool slot and will never
    // hold one, so counting it as pending would inflate the published utilisation
    // with dead keys for the whole retention window.
    const observer = new MempoolObserver({
      placements: fakePlacements(2),
      poll: async (keys) => new Map(keys.filter((k) => k === "rk-0").map((k) => [k, { final: false, expired: true }])),
      clock: () => NOW_MS,
    });

    await observer.tick();
    const { totals, byTarget } = observer.load();

    expect(observer.snapshot().keys.map((k) => k.status)).toEqual(["expired", "pending"]);
    expect(totals.upload).toEqual({ pending: 1, mined: 0, pilingUp: 0 });
    expect(byTarget.get("t")).toEqual({ unmined: 1, pilingUp: 0 });
  });
});

/**
 * Regression for the MISSING reentrancy guard.
 *
 * `start()` fires `tick()` every 15 s and `setInterval` does not wait for the
 * previous callback. A tick polls its chunks SEQUENTIALLY and `dial` allows 10 s
 * per attempt, so a backlog whose tick runs past 15 s launches a SECOND tick over
 * the same key list, then a third — each holding its own sequential chain of
 * requests aimed at the one node that is already too slow to answer. That is the
 * shape of a node under memory pressure, i.e. the state we put a node into on
 * 2026-12-28, and the pile-up is unbounded: nothing ends a tick that is waiting.
 *
 * `BatchFiller.tick()` has had exactly this guard since v3.3.18 (two overlapping
 * ticks were measured offering 20 items 40 times); the observer did not.
 */
describe("MempoolObserver — overlapping ticks cannot pile up", () => {
  it("does not poll a second time when a tick starts while the previous one is still awaiting", async () => {
    let calls = 0;
    let release!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      release = resolve;
    });
    const observer = new MempoolObserver({
      placements: fakePlacements(1),
      poll: async () => {
        calls += 1;
        await inFlight;
        return new Map();
      },
      clock: () => NOW_MS,
    });

    const first = observer.tick();
    await Promise.resolve(); // let the first tick reach its awaited poll
    await observer.tick(); // the 15 s interval fires again — must be a no-op

    expect(calls).toBe(1);

    release();
    await first;
    expect(calls).toBe(1);
  });

  it("polls again on a later tick once the in-flight one has finished — the guard RELEASES", async () => {
    // The other half of the bound: a guard that never clears turns the observer
    // into a process that holds a stale snapshot forever and never polls again.
    let calls = 0;
    let release!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      release = resolve;
    });
    const observer = new MempoolObserver({
      placements: fakePlacements(1),
      poll: async () => {
        calls += 1;
        if (calls === 1) await inFlight;
        return new Map();
      },
      clock: () => NOW_MS,
    });

    const first = observer.tick();
    await Promise.resolve();
    await observer.tick(); // skipped
    release();
    await first;

    await observer.tick(); // nothing in flight any more

    expect(calls).toBe(2);
  });

  it("releases the guard when the tick itself THROWS, so one failure cannot wedge the observer forever", async () => {
    // Only a `finally` survives this. A poll error is swallowed by `pollChunk`, so
    // the throw that actually escapes `tick()` is a store read failing — and if it
    // leaves `ticking` set, every subsequent tick returns immediately and the
    // observer is permanently dead with no error after the first one.
    let allCalls = 0;
    let polls = 0;
    const live = fakePlacements(1) as unknown as { all: () => Record<string, unknown> };
    const all = live.all;
    const observer = new MempoolObserver({
      placements: {
        all: () => {
          allCalls += 1;
          if (allCalls === 1) throw new Error("placements file unreadable");
          return all();
        },
        prune: () => 0,
      } as never,
      poll: async () => {
        polls += 1;
        return new Map();
      },
      clock: () => NOW_MS,
    });

    await expect(observer.tick()).rejects.toThrow("placements file unreadable");
    await observer.tick();

    expect(polls).toBe(1);
  });

  it("keeps polling after a tick whose poll fn threw", async () => {
    // The ordinary failure: a node refused or reset the connection. The tick
    // itself resolves (pollChunk leaves the chunk unresolved), and the next tick
    // must go back to the node.
    let calls = 0;
    const observer = new MempoolObserver({
      placements: fakePlacements(1),
      poll: async () => {
        calls += 1;
        throw new Error("connect ECONNREFUSED");
      },
      clock: () => NOW_MS,
    });

    await observer.tick();
    await observer.tick();

    expect(calls).toBe(2);
  });
});

/**
 * Regression for POLL VOLUME SCALING WITH THE BACKLOG.
 *
 * Chunking the poll fixed the per-request BODY (117 KB in one request is what
 * spiked the node's memory on 2026-12-28) but left the AGGREGATE per tick
 * untouched: every unresolved key, every 15 s. At the 25,000-leg backlog the
 * batch cap admits that is 250 POSTs a tick — 1,000 a minute at ONE node — and a
 * node answering 413 to everything got ~500, forever, with nothing resolving and
 * nothing leaving the key list until the five-day retention evicted it.
 *
 * The tick now polls at most {@link MAX_KEYS_PER_TICK} keys and ROTATES through
 * the rest across ticks, so the request count is a constant, not a function of K.
 */
describe("MempoolObserver — per-tick poll volume is independent of the backlog", () => {
  it("issues 5 requests for a 25,000-key backlog, not 250", async () => {
    // The headline. 250 POSTs per tick at one node is the incident's aggregate
    // shape; 5 is what the cap buys, and it is the SAME 5 at 100,000 keys.
    const sizes: number[] = [];
    const observer = new MempoolObserver({
      placements: fakePlacements(25_000),
      poll: async (keys) => {
        sizes.push(keys.length);
        return new Map();
      },
      clock: () => NOW_MS,
    });

    await observer.tick();

    expect(sizes.length).toBe(5);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(MAX_KEYS_PER_TICK);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(MAX_KEYS_PER_POLL);
  });

  it("caps the keys per tick at MAX_PLACEMENTS_PER_TICK — the filler's own rate, so the observed set cannot fall behind the placed set", async () => {
    // The derivation IS the number: the observer must learn about placements at
    // least as fast as BatchFiller creates them. Re-declaring 500 here is how the
    // two silently drift apart and the cap starts throttling below the fill rate.
    expect(MAX_KEYS_PER_TICK).toBe(MAX_PLACEMENTS_PER_TICK);
  });

  it("polls DIFFERENT keys on the next tick — the cursor rotates instead of re-asking the head forever", async () => {
    // Without rotation a capped tick is worse than no cap: the first 500 keys are
    // polled every 15 s for five days and key 501 is never asked about at all.
    // Per TICK, not per request: one tick's 500 keys arrive as five 100-key chunks.
    const asked: string[] = [];
    const observer = new MempoolObserver({
      placements: fakePlacements(1_200),
      poll: async (keys) => {
        asked.push(...keys);
        return new Map();
      },
      clock: () => NOW_MS,
    });

    await observer.tick();
    const first = asked.splice(0);
    await observer.tick();
    const second = asked.splice(0);

    expect(first).toHaveLength(MAX_KEYS_PER_TICK);
    expect(second).toHaveLength(MAX_KEYS_PER_TICK);
    expect(second.filter((k) => first.includes(k))).toEqual([]);
  });

  it("covers EVERY key of a backlog within ceil(K / MAX_KEYS_PER_TICK) ticks — no key is starved", async () => {
    // The anti-starvation half of the cap. A key that can go unpolled while others
    // are polled repeatedly is a key whose tx can sit mined-and-unreported, or
    // dead, for as long as the backlog lasts.
    const keyCount = 1_200;
    const polled = new Set<string>();
    const observer = new MempoolObserver({
      placements: fakePlacements(keyCount),
      poll: async (keys) => {
        for (const k of keys) polled.add(k);
        return new Map();
      },
      clock: () => NOW_MS,
    });

    for (let i = 0; i < Math.ceil(keyCount / MAX_KEYS_PER_TICK); i += 1) await observer.tick();

    expect(polled.size).toBe(keyCount);
  });

  it("resumes at the right key when the set SHRINKS under it — a resolved key must not make the cursor skip", async () => {
    // The cursor cannot be a raw index: resolving the keys a tick just polled
    // shifts every later key down, so an index would step over exactly the keys it
    // was about to ask about. Here the whole first window mines and leaves the
    // list; the second tick must continue at rk-500, not jump past it.
    const asked: string[] = [];
    const resolved = new Set<string>();
    let ticks = 0;
    const observer = new MempoolObserver({
      placements: fakePlacements(1_200),
      poll: async (keys) => {
        asked.push(...keys);
        const answered = new Map<string, PollOutcome>();
        // Only the FIRST tick's keys resolve; after that the list is stable.
        if (ticks === 1) for (const k of keys) answered.set(k, { final: true, blockHeight: 1 });
        for (const k of answered.keys()) resolved.add(k);
        return answered;
      },
      clock: () => NOW_MS,
    });

    ticks = 1;
    await observer.tick();
    asked.splice(0);
    ticks = 2;
    await observer.tick();
    const second = asked.splice(0);

    expect(resolved.size).toBe(MAX_KEYS_PER_TICK);
    // No key the first tick already resolved is re-asked, and nothing between the
    // two windows is skipped: the second window starts exactly where the first stopped.
    expect(second.filter((k) => resolved.has(k))).toEqual([]);
    expect(second[0]).toBe("rk-500");
    expect(second).toHaveLength(MAX_KEYS_PER_TICK);
  });

  it("still covers every live key when the key the cursor stopped at is EVICTED between ticks", async () => {
    // The one case a key-based cursor cannot resume from. Falling back to the head
    // repeats one window — bounded — but it must not permanently strand the tail.
    const keyCount = 1_200;
    const all = Object.keys((fakePlacements(keyCount) as unknown as { all: () => object }).all());
    let dropped: string | undefined;
    const placed = (fakePlacements(keyCount) as unknown as { all: () => Record<string, unknown> }).all();
    const polled = new Set<string>();
    const observer = new MempoolObserver({
      placements: {
        all: () => {
          if (dropped) delete placed[dropped];
          return placed;
        },
        prune: () => 0,
      } as never,
      poll: async (keys) => {
        for (const k of keys) polled.add(k);
        return new Map();
      },
      clock: () => NOW_MS,
    });

    await observer.tick(); // polls rk-0..rk-499, stops AT rk-500
    dropped = "rk-500"; // retention evicts the very key the cursor is parked on
    polled.clear();
    for (let i = 0; i < Math.ceil(keyCount / MAX_KEYS_PER_TICK) + 1; i += 1) await observer.tick();

    const live = all.filter((k) => k !== dropped);
    expect([...polled].sort()).toEqual(live.sort());
  });

  it("stays inside 2 x ceil(min(K, MAX_KEYS_PER_TICK) / 100) requests when a node 413s EVERYTHING at a 25,000-key backlog", async () => {
    // The old split budget was max(2, ceil(K/100)) over the whole backlog, so a
    // node refusing everything was handed ~500 POSTs a tick, forever. The budget
    // now derives from the CAPPED key count: 2 x ceil(500/100) = 10, at any K.
    const sizes: number[] = [];
    const observer = new MempoolObserver({
      placements: fakePlacements(25_000),
      poll: async (keys) => {
        sizes.push(keys.length);
        throw tooLarge();
      },
      clock: () => NOW_MS,
    });

    await observer.tick();

    const chunks = Math.ceil(MAX_KEYS_PER_TICK / MAX_KEYS_PER_POLL);
    expect(sizes.length).toBeGreaterThan(chunks); // it DID split
    expect(sizes.length).toBeLessThanOrEqual(2 * chunks);
  });
});

/**
 * A key that 413s as a chunk of ONE cannot be served at any size: `/poll` returns
 * stored OUTPUTS, and one tx's outputs alone are over the node's 16 MiB cap. Asking
 * again at 15 s intervals is {@link PollOutputsTooLargeError}'s documented contract
 * ("never retry at the same size") violated once per tick for the five days of
 * PLACEMENT_RETENTION_MS. It is therefore held back for
 * {@link REFUSED_KEY_BACKOFF_MS} — held back, not hidden: it stays in the cache,
 * keeps ageing into `piling-up`, and keeps appearing in every operator view.
 */
describe("MempoolObserver — a key refused ALONE is backed off, not re-drilled every tick", () => {
  it("stops asking about it on the next tick and asks again once the backoff elapses", async () => {
    const calls: string[][] = [];
    let now = NOW_MS;
    const observer = new MempoolObserver({
      placements: fakePlacements(1),
      poll: async (keys) => {
        calls.push([...keys]);
        throw tooLarge();
      },
      clock: () => now,
    });

    await observer.tick();
    expect(calls).toEqual([["rk-0"]]);

    now = NOW_MS + REFUSED_KEY_BACKOFF_MS - 1;
    await observer.tick();
    expect(calls).toEqual([["rk-0"]]); // still backed off: NO request at all

    now = NOW_MS + REFUSED_KEY_BACKOFF_MS;
    await observer.tick();
    expect(calls).toEqual([["rk-0"], ["rk-0"]]);
  });

  it("keeps the backed-off key visible to the operator and still ageing into piling-up", async () => {
    // Parking a key the node will not answer about is only acceptable while the
    // operator can still see it. Silently dropping it from the views would hide
    // the one key that is genuinely stuck.
    let now = NOW_MS;
    const observer = new MempoolObserver({
      placements: fakePlacements(1),
      poll: async () => {
        throw tooLarge();
      },
      clock: () => now,
      pilingUpAfterMs: 5 * 60_000,
    });

    await observer.tick();
    expect(observer.lookup("rk-0")?.status).toBe("pending");

    now = NOW_MS + 6 * 60_000; // past the piling-up cut, still inside the backoff
    await observer.tick();

    expect(observer.lookup("rk-0")?.status).toBe("piling-up");
    expect(observer.snapshot().keys.map((k) => k.requestKey)).toEqual(["rk-0"]);
    expect(observer.load().byTarget.get("t")).toEqual({ unmined: 1, pilingUp: 1 });
  });

  it("backs off ONLY the single key the node refused, never its siblings", async () => {
    // The sibling keys in the refused chunk are refused for the chunk's size, not
    // their own, and must come straight back on the next tick.
    const calls: string[][] = [];
    const observer = new MempoolObserver({
      placements: fakePlacements(2),
      poll: async (keys) => {
        calls.push([...keys]);
        if (keys.includes("rk-0")) throw tooLarge();
        return new Map();
      },
      clock: () => NOW_MS,
    });

    await observer.tick(); // [rk-0, rk-1] -> [rk-0] refused alone -> [rk-1]
    await observer.tick();

    expect(calls[calls.length - 1]).toEqual(["rk-1"]);
    expect(calls.flat().filter((k) => k === "rk-0")).toHaveLength(2);
  });

  it("does NOT back off a key dropped for any other error — a transient failure retries next tick", async () => {
    const calls: string[][] = [];
    const observer = new MempoolObserver({
      placements: fakePlacements(1),
      poll: async (keys) => {
        calls.push([...keys]);
        throw new Error("socket hang up");
      },
      clock: () => NOW_MS,
    });

    await observer.tick();
    await observer.tick();

    expect(calls).toEqual([["rk-0"], ["rk-0"]]);
  });
});
