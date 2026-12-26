import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import { NODE_MEMPOOL_CAPACITY } from "../broadcast/batchFiller.js";
import type { MempoolKeyView, MempoolLoadRollup, MempoolTargetLoad } from "../broadcast/mempoolObserver.js";
import { PYTHIA_VALIDATION } from "./errorEnvelope.js";
import { registerMempoolPublic } from "./mempoolPublic.js";

/** Planted in the fixture so the exposure test can grep the serialized bytes
 * for them. Both are the kind of value `/api/pools` already refuses to publish
 * (an admin-added Upload sender's id + URL). */
const SECRET_ID = "upload-sender-7f3a";
const SECRET_URL = "https://secret-node.example";

interface PoolTotals {
  pending: number;
  mined: number;
  pilingUp: number;
}

interface NodeLoadRow {
  share: number;
  pilingUp: boolean;
}

interface MempoolPublicBody {
  fleet: PoolTotals & { capacity: number; nodes: number; utilisation: number };
  upload: PoolTotals;
  observation: PoolTotals;
  nodeLoad: NodeLoadRow[];
}

function key(over: Partial<MempoolKeyView> & { requestKey: string }): MempoolKeyView {
  return {
    status: "pending",
    targetId: SECRET_ID,
    url: SECRET_URL,
    pool: "upload",
    placedAt: "2026-12-25T10:00:00.000Z",
    ...over,
  };
}

/** The rollup `MempoolObserver.load()` would produce for these keys — mined
 * counted into the pool totals but into NO per-target load, exactly as the
 * observer does it (see its `load()`). */
function rollupOf(keys: MempoolKeyView[], totals?: MempoolLoadRollup["totals"]): MempoolLoadRollup {
  const computed = {
    upload: { pending: 0, mined: 0, pilingUp: 0 },
    observation: { pending: 0, mined: 0, pilingUp: 0 },
  };
  const byTarget = new Map<string, MempoolTargetLoad>();
  for (const k of keys) {
    const bucket = k.pool === "upload" ? computed.upload : k.pool === "observation" ? computed.observation : undefined;
    if (bucket) {
      if (k.status === "mined") bucket.mined += 1;
      else if (k.status === "piling-up") bucket.pilingUp += 1;
      else bucket.pending += 1;
    }
    let row = byTarget.get(k.targetId);
    if (!row) {
      row = { unmined: 0, pilingUp: 0 };
      byTarget.set(k.targetId, row);
    }
    if (k.status === "mined") continue;
    row.unmined += 1;
    if (k.status === "piling-up") row.pilingUp += 1;
  }
  return { totals: totals ?? computed, byTarget };
}

/** A stand-in observer exposing only the two O(1)-ish primitives the route is
 * allowed to use. `snapshot` is deliberately absent — the route must never
 * materialise the whole cache on an anonymous request. */
function observerOf(keys: MempoolKeyView[], totals?: MempoolLoadRollup["totals"]) {
  const index = new Map(keys.map((k) => [k.requestKey, k]));
  return {
    load: () => rollupOf(keys, totals),
    lookup: (requestKey: string) => index.get(requestKey),
  };
}

function appWith(
  observer: ReturnType<typeof observerOf>,
  targets: Array<{ id: string }> = [],
): Hono {
  const app = new Hono();
  registerMempoolPublic(app, { observer, targets: () => targets });
  return app;
}

function appFor(keys: MempoolKeyView[], targets: Array<{ id: string }> = []): Hono {
  return appWith(observerOf(keys), targets);
}

describe("GET /api/mempool", () => {
  it("leaks no node identity at all — not the target id, URL or pool, in any byte of the body", async () => {
    // THE acceptance criterion of this route. `/api/pools` deliberately never
    // publishes an admin-added Upload sender's URL, and `send` depends on
    // exactly two Upload nodes — so node identity + live load together would
    // point straight at the fleet's delivery chokepoint. The assertion is on
    // the serialized BYTES, not the key set, because a key set check would miss
    // an id smuggled into a label string.
    const keys = [
      key({ requestKey: "rk-1" }),
      key({ requestKey: "rk-2", status: "mined", blockHeight: 42 }),
      key({ requestKey: "rk-3", targetId: "hub-slot-3", url: "https://hub-3.example", pool: "observation" }),
    ];

    const res = await appFor(keys, [{ id: SECRET_ID }, { id: "hub-slot-3" }]).request("/api/mempool");
    expect(res.status).toBe(200);
    const raw = await res.text();

    expect(raw).not.toContain(SECRET_ID);
    expect(raw).not.toContain(SECRET_URL);
    expect(raw).not.toContain("hub-slot-3");
    expect(raw).not.toContain("hub-3.example");
    expect(raw).not.toContain("targetId");
    expect(raw).not.toContain("url");
    expect(raw).not.toContain("rk-1");

    // Per-node rows carry a load RATIO and nothing else: no id, no pool name,
    // no index, and — the S1 fix — no absolute count of any kind. `mined` never
    // decreases and was never evicted, so publishing it per row gave an
    // anonymous poller a stable fingerprint to follow across refreshes.
    const body = JSON.parse(raw) as MempoolPublicBody;
    const nodeLoadBytes = JSON.stringify(body.nodeLoad);
    expect(nodeLoadBytes).not.toContain("pool");
    expect(nodeLoadBytes).not.toContain("upload");
    expect(nodeLoadBytes).not.toContain("observation");
    expect(nodeLoadBytes).not.toContain("mined");
    expect(nodeLoadBytes).not.toContain("pending");
    for (const row of body.nodeLoad) {
      expect(Object.keys(row).sort()).toEqual(["pilingUp", "share"]);
    }
  });

  it("publishes exactly four top-level fields, so a new one is a deliberate edit of this test", async () => {
    // Outside `nodeLoad` nothing was shape-pinned, which is how a per-node
    // absolute could reappear beside the anonymised rows unnoticed.
    const res = await appFor([key({ requestKey: "rk-1" })], [{ id: SECRET_ID }]).request("/api/mempool");
    const body = (await res.json()) as Record<string, unknown>;

    expect(Object.keys(body).sort()).toEqual(["fleet", "nodeLoad", "observation", "upload"]);
    expect(Object.keys(body.fleet as object).sort()).toEqual([
      "capacity",
      "mined",
      "nodes",
      "pending",
      "pilingUp",
      "utilisation",
    ]);
  });

  it("scales share against the busiest node: the hottest row is exactly 1 and half the load is 0.5", async () => {
    // The ratio IS the anonymisation. Against a moving peak it is not an
    // identifier, and it carries no differential an observer can attribute to a
    // pool the way a per-row `mined` delta could.
    const keys = [
      key({ requestKey: "a-1", targetId: "a" }),
      key({ requestKey: "a-2", targetId: "a" }),
      key({ requestKey: "b-1", targetId: "b" }),
    ];

    const res = await appFor(keys, [{ id: "a" }, { id: "b" }]).request("/api/mempool");
    const body = (await res.json()) as MempoolPublicBody;

    expect(body.nodeLoad).toEqual([
      { share: 1, pilingUp: false },
      { share: 0.5, pilingUp: false },
    ]);
  });

  it("rounds share to 2 decimals", async () => {
    const keys = [
      key({ requestKey: "a-1", targetId: "a" }),
      key({ requestKey: "a-2", targetId: "a" }),
      key({ requestKey: "a-3", targetId: "a" }),
      key({ requestKey: "b-1", targetId: "b" }),
    ];

    const res = await appFor(keys, [{ id: "a" }, { id: "b" }]).request("/api/mempool");
    const body = (await res.json()) as MempoolPublicBody;

    expect(body.nodeLoad.map((r) => r.share)).toEqual([1, 0.33]);
  });

  it("never rounds a node that HOLDS unmined keys down to share 0 — `0` means idle, and only idle", async () => {
    // `share: 0` is what the panel renders as the word "idle". One key against
    // a 300-key peak is 0.0033, which rounds to 0 at 2dp, so plain rounding
    // would print "idle" for a node that is not idle. (200 is NOT enough to
    // show this: 0.005 rounds half-up to 0.01 and passes by luck.) The fleet
    // utilisation already refuses that exact lie (`fmtUtilisation` shows
    // "<0.1%" rather than a flat 0%); the per-node share must agree.
    const keys = [
      ...Array.from({ length: 300 }, (_, i) => key({ requestKey: `a-${i}`, targetId: "a" })),
      key({ requestKey: "b-1", targetId: "b" }),
    ];

    const res = await appFor(keys, [{ id: "a" }, { id: "b" }, { id: "c" }]).request("/api/mempool");
    const body = (await res.json()) as MempoolPublicBody;

    expect(body.nodeLoad).toEqual([
      { share: 1, pilingUp: false },
      { share: 0.01, pilingUp: false }, // live, however faintly — NOT idle
      { share: 0, pilingUp: false }, // genuinely holds nothing
    ]);
  });

  it("counts piling-up keys as load, since they are still sitting in the node's mempool", async () => {
    const keys = [
      key({ requestKey: "a-1", targetId: "a" }),
      key({ requestKey: "a-2", targetId: "a", status: "piling-up" }),
      key({ requestKey: "b-1", targetId: "b" }),
    ];

    const res = await appFor(keys, [{ id: "a" }, { id: "b" }]).request("/api/mempool");
    const body = (await res.json()) as MempoolPublicBody;

    expect(body.nodeLoad).toEqual([
      { share: 1, pilingUp: true },
      { share: 0.5, pilingUp: false },
    ]);
  });

  it("gives a node holding only MINED keys share 0 — a resolved key is not load", async () => {
    // Mined is the field that made rows followable: it only ever grows, and the
    // cache keeps resolved keys on purpose for the admin view. It must not feed
    // the published ratio at all.
    const keys = [
      key({ requestKey: "a-1", targetId: "a" }),
      key({ requestKey: "b-1", targetId: "b", status: "mined", blockHeight: 5 }),
      key({ requestKey: "b-2", targetId: "b", status: "mined", blockHeight: 6 }),
      key({ requestKey: "b-3", targetId: "b", status: "mined", blockHeight: 7 }),
    ];

    const res = await appFor(keys, [{ id: "a" }, { id: "b" }]).request("/api/mempool");
    const body = (await res.json()) as MempoolPublicBody;

    expect(body.nodeLoad).toEqual([
      { share: 1, pilingUp: false },
      { share: 0, pilingUp: false },
    ]);
    // The pool totals still carry the exact mined integer — that was already
    // public and stays where it was.
    expect(body.fleet.mined).toBe(3);
  });

  it("publishes share 0 (never NaN or Infinity) for every row when the fleet has no unmined keys", async () => {
    // Dividing by the busiest node's load divides by zero on a fully-resolved
    // fleet, and the landing page renders these numbers directly.
    const keys = [
      key({ requestKey: "a-1", targetId: "a", status: "mined", blockHeight: 1 }),
      key({ requestKey: "b-1", targetId: "b", status: "mined", blockHeight: 2 }),
    ];

    const res = await appFor(keys, [{ id: "a" }, { id: "b" }]).request("/api/mempool");
    const body = (await res.json()) as MempoolPublicBody;

    expect(body.nodeLoad).toEqual([
      { share: 0, pilingUp: false },
      { share: 0, pilingUp: false },
    ]);
    for (const row of body.nodeLoad) expect(Number.isFinite(row.share)).toBe(true);
  });

  it("flags pilingUp only on the node that actually holds a piling-up key", async () => {
    const keys = [
      key({ requestKey: "a-1", targetId: "a" }),
      key({ requestKey: "b-1", targetId: "b", status: "piling-up" }),
      key({ requestKey: "b-2", targetId: "b" }),
    ];

    const res = await appFor(keys, [{ id: "a" }, { id: "b" }]).request("/api/mempool");
    const body = (await res.json()) as MempoolPublicBody;

    expect(body.nodeLoad).toEqual([
      { share: 1, pilingUp: true },
      { share: 0.5, pilingUp: false },
    ]);
  });

  it("counts nodes from targets(), so an idle node shows as a zero row instead of vanishing", async () => {
    // The observer's rollup only contains keys it has SEEN. Deriving the node
    // count from it would drop idle nodes, shrinking the capacity denominator
    // and overstating congestion exactly when the fleet is healthy.
    const keys = [key({ requestKey: "rk-1" }), key({ requestKey: "rk-2" })];

    const res = await appFor(keys, [{ id: SECRET_ID }, { id: "idle-a" }, { id: "idle-b" }]).request("/api/mempool");
    const body = (await res.json()) as MempoolPublicBody;

    expect(body.nodeLoad).toHaveLength(3);
    expect(body.fleet.nodes).toBe(3);
    expect(body.nodeLoad).toEqual([
      { share: 1, pilingUp: false },
      { share: 0, pilingUp: false },
      { share: 0, pilingUp: false },
    ]);
  });

  it("derives capacity from the live target count", async () => {
    const res = await appFor([key({ requestKey: "rk-1" })], [{ id: SECRET_ID }, { id: "idle-a" }]).request(
      "/api/mempool",
    );
    const body = (await res.json()) as MempoolPublicBody;

    expect(body.fleet.capacity).toBe(NODE_MEMPOOL_CAPACITY * 2);
    expect(body.fleet.utilisation).toBeCloseTo(1 / (NODE_MEMPOOL_CAPACITY * 2), 12);
  });

  it("counts piling-up keys as occupied capacity — a stuck fleet must not read 0% utilisation", async () => {
    // A piling-up key is UNMINED and still occupying the slot it was placed in;
    // `BatchFiller` already treats it that way when it estimates headroom
    // (`status === "pending" || status === "piling-up"` decrements the target).
    // Counting only `pending` here made a fleet whose every key was stuck read
    // "0 pending · 0.0% utilisation" — the headline saying idle while nothing
    // could move, which is precisely the reassuring-but-false readout this whole
    // panel exists to stop. Observed live on 8 nodes with 23 keys piling up.
    const keys = [
      key({ requestKey: "stuck-1", status: "piling-up" }),
      key({ requestKey: "stuck-2", status: "piling-up" }),
      key({ requestKey: "live-1" }),
      key({ requestKey: "done-1", status: "mined" }),
    ];

    const res = await appFor(keys, [{ id: SECRET_ID }]).request("/api/mempool");
    const body = (await res.json()) as MempoolPublicBody;

    // 2 piling-up + 1 pending occupy a slot; the mined one does not.
    expect(body.fleet.utilisation).toBeCloseTo(3 / NODE_MEMPOOL_CAPACITY, 12);
    // The per-state tiles stay separate and honest — this is about the headline.
    expect(body.fleet.pending).toBe(1);
    expect(body.fleet.pilingUp).toBe(2);
    expect(body.fleet.mined).toBe(1);
  });

  it("reads 0% rather than NaN or Infinity when the fleet has no targets at all", async () => {
    // A misconfigured/empty fleet divides pending by zero. The landing page
    // renders this number directly, so NaN/Infinity would surface as garbage.
    const res = await appFor([key({ requestKey: "rk-1" })], []).request("/api/mempool");
    const body = (await res.json()) as MempoolPublicBody;

    expect(body.fleet.capacity).toBe(0);
    expect(body.fleet.nodes).toBe(0);
    expect(body.fleet.utilisation).toBe(0);
    expect(Number.isFinite(body.fleet.utilisation)).toBe(true);
    expect(body.nodeLoad).toEqual([]);
  });

  it("reports fleet totals as the sum of the two pools, with the per-pool integers unchanged", async () => {
    const observer = observerOf([], {
      upload: { pending: 3, mined: 1, pilingUp: 2 },
      observation: { pending: 4, mined: 5, pilingUp: 6 },
    });

    const res = await appWith(observer, [{ id: "a" }]).request("/api/mempool");
    const body = (await res.json()) as MempoolPublicBody;

    expect(body.fleet.pending).toBe(7);
    expect(body.fleet.mined).toBe(6);
    expect(body.fleet.pilingUp).toBe(8);
    expect(body.upload).toEqual({ pending: 3, mined: 1, pilingUp: 2 });
    expect(body.observation).toEqual({ pending: 4, mined: 5, pilingUp: 6 });
  });

  it("sorts rows by share descending then piling-up first, identically across calls", async () => {
    // Rank IS the anonymisation: the label is a position in a sorted list, not
    // a handle. A non-deterministic tie-break would make two refreshes of an
    // UNCHANGED rollup disagree, which reads to the operator as load moving.
    const keys = [
      key({ requestKey: "a-1", targetId: "a" }),
      key({ requestKey: "b-1", targetId: "b" }),
      key({ requestKey: "b-2", targetId: "b" }),
      key({ requestKey: "c-1", targetId: "c", status: "piling-up" }),
      key({ requestKey: "d-1", targetId: "d", status: "mined", blockHeight: 2 }),
    ];
    const app = appFor(keys, [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }]);

    const first = (await (await app.request("/api/mempool")).json()) as MempoolPublicBody;
    const second = (await (await app.request("/api/mempool")).json()) as MempoolPublicBody;

    // `c` ties `a` on share (1 unmined each) and wins the tie on pilingUp;
    // `d` holds only a mined key, so it sinks to 0.
    expect(first.nodeLoad).toEqual([
      { share: 1, pilingUp: false },
      { share: 0.5, pilingUp: true },
      { share: 0.5, pilingUp: false },
      { share: 0, pilingUp: false },
    ]);
    expect(second.nodeLoad).toEqual(first.nodeLoad);
  });

  it("invents no node row for a key whose target has left the fleet", async () => {
    // Targets are admin-editable: a removed sender keeps its keys in the
    // observer cache. Those keys must not resurrect a row for a node that is
    // no longer part of the fleet (and must not throw).
    const keys = [
      key({ requestKey: "rk-1", targetId: "retired-node" }),
      key({ requestKey: "rk-2", targetId: "live-node" }),
    ];

    const res = await appFor(keys, [{ id: "live-node" }]).request("/api/mempool");
    expect(res.status).toBe(200);
    const body = (await res.json()) as MempoolPublicBody;

    expect(body.nodeLoad).toEqual([{ share: 1, pilingUp: false }]);
    expect(body.fleet.nodes).toBe(1);
    expect(await (await appFor(keys, [{ id: "live-node" }]).request("/api/mempool")).text()).not.toContain(
      "retired-node",
    );
  });

  it("returns a zeroed shape when there is no broadcast activity yet", async () => {
    const res = await appFor([], [{ id: "a" }, { id: "b" }]).request("/api/mempool");
    expect(res.status).toBe(200);
    const body = (await res.json()) as MempoolPublicBody;

    expect(body.fleet).toEqual({
      pending: 0,
      mined: 0,
      pilingUp: 0,
      capacity: NODE_MEMPOOL_CAPACITY * 2,
      nodes: 2,
      utilisation: 0,
    });
    expect(body.upload).toEqual({ pending: 0, mined: 0, pilingUp: 0 });
    expect(body.observation).toEqual({ pending: 0, mined: 0, pilingUp: 0 });
    expect(body.nodeLoad).toEqual([
      { share: 0, pilingUp: false },
      { share: 0, pilingUp: false },
    ]);
  });
});

describe("GET /api/mempool/key/:requestKey", () => {
  it("returns exactly status + timing, never which node or pool relayed the key", async () => {
    // A 200 confirms that THIS gateway relayed the transaction — which the
    // chain itself does not say — so the body is held to the minimum that still
    // answers "is my transaction stuck": no node, no pool. The exact-key-set
    // assertion forces any future field addition to be a deliberate edit here.
    const app = appFor(
      [
        key({ requestKey: "rk-pending" }),
        key({ requestKey: "rk-mined", status: "mined", blockHeight: 918_273, placedAt: "2026-12-24T09:00:00.000Z" }),
      ],
      [{ id: SECRET_ID }],
    );

    const minedRes = await app.request("/api/mempool/key/rk-mined");
    expect(minedRes.status).toBe(200);
    const minedRaw = await minedRes.text();
    expect(minedRaw).not.toContain(SECRET_ID);
    expect(minedRaw).not.toContain(SECRET_URL);
    expect(minedRaw).not.toContain("pool");
    expect(JSON.parse(minedRaw)).toEqual({
      requestKey: "rk-mined",
      status: "mined",
      placedAt: "2026-12-24T09:00:00.000Z",
      blockHeight: 918_273,
    });

    const pendingRes = await app.request("/api/mempool/key/rk-pending");
    const pending = (await pendingRes.json()) as Record<string, unknown>;
    expect(Object.keys(pending).sort()).toEqual(["placedAt", "requestKey", "status"]);
    expect(pending.status).toBe("pending");
  });

  it("404s an unknown request key with the house error envelope", async () => {
    const res = await appFor([key({ requestKey: "rk-1" })], [{ id: SECRET_ID }]).request(
      "/api/mempool/key/rk-absent",
    );

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: PYTHIA_VALIDATION, error: "unknown request key" });
  });

  it("resolves through the observer's direct index, never materialising the cache", async () => {
    // The endpoint is anonymous and unthrottled, so a per-request pass over the
    // whole cache made each probe cost all of the gateway's historical traffic.
    // `snapshot()` here THROWS: touching it is the regression.
    const keys = Array.from({ length: 5_000 }, (_, i) =>
      key({ requestKey: `rk-${i}`, status: i % 2 === 0 ? "mined" : "pending", blockHeight: i % 2 === 0 ? i : undefined }),
    );
    const base = observerOf(keys);
    const probes: string[] = [];
    const observer = {
      load: base.load,
      lookup: (requestKey: string) => {
        probes.push(requestKey);
        return base.lookup(requestKey);
      },
      snapshot: () => {
        throw new Error("the public routes must never materialise the whole cache");
      },
    };
    const app = appWith(observer, [{ id: SECRET_ID }]);

    const last = await app.request("/api/mempool/key/rk-4999");
    expect(last.status).toBe(200);
    expect((await last.json()) as Record<string, unknown>).toEqual({
      requestKey: "rk-4999",
      status: "pending",
      placedAt: "2026-12-25T10:00:00.000Z",
    });
    expect(probes).toEqual(["rk-4999"]);

    expect((await app.request("/api/mempool")).status).toBe(200);
    expect(probes).toEqual(["rk-4999"]);
  });
});
