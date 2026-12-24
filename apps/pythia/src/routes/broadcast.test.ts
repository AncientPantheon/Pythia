import { describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import { registerBroadcast } from "./broadcast.js";
import type { TxSenderStore } from "../txsenders/store.js";
import type { NodePool } from "../pool/nodePool.js";
import type { PlacementStore, PlacementRecord } from "../broadcast/placements.js";

/** A fake TxSenderStore exposing only the `.list()` surface `resolveBroadcastTargets`
 * actually reads — the real store's file-backed persistence is irrelevant here. */
function fakeTxSenders(
  senders: Array<{ id: string; url: string; enabled: boolean; gasLimit?: number }>,
): TxSenderStore {
  return {
    list: () =>
      senders.map((s) => ({
        id: s.id,
        url: s.url,
        label: s.id,
        enabled: s.enabled,
        seed: false,
        addedAt: "2026-01-01T00:00:00.000Z",
        gasLimit: s.gasLimit,
      })),
  } as unknown as TxSenderStore;
}

/** A fake NodePool exposing only `.usableHubSlots()`. */
function fakePool(slots: Array<{ id: string; url: string }> = []): NodePool {
  return { usableHubSlots: () => slots } as unknown as NodePool;
}

interface RecordCall {
  requestKey: string;
  placements: PlacementRecord[];
}

/** A fake PlacementStore that logs every `record()` call instead of touching disk. */
function fakePlacements(): PlacementStore & { calls: RecordCall[] } {
  const calls: RecordCall[] = [];
  return {
    record: (requestKey: string, placements: PlacementRecord[]) => {
      calls.push({ requestKey, placements });
    },
    get: () => undefined,
    calls,
  } as unknown as PlacementStore & { calls: RecordCall[] };
}

function appWith(opts: {
  upload: Array<{ id: string; url: string; gasLimit?: number }>;
  fetchImpl: typeof fetch;
  placements?: PlacementStore;
}): Hono {
  const app = new Hono();
  registerBroadcast(app, {
    txSenders: fakeTxSenders(opts.upload.map((t) => ({ ...t, enabled: true }))),
    pool: fakePool([]),
    placements: opts.placements ?? fakePlacements(),
    fetchImpl: opts.fetchImpl as never,
  });
  return app;
}

function nodeOk(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function post(app: Hono, body: unknown): Promise<Response> {
  return app.request("/stoachain/broadcast", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** A caller-SIGNED command, optionally declaring a `meta.gasLimit`. */
function cmdWithGas(gasLimit?: number) {
  return {
    cmd: JSON.stringify({
      payload: {},
      meta: gasLimit === undefined ? {} : { gasLimit },
    }),
    hash: `hash-${Math.random()}`,
    sigs: [{ sig: "caller-own-signature" }],
  };
}

const T1 = { id: "target-1", url: "https://t1.example" };
const T2 = { id: "target-2", url: "https://t2.example" };

describe("POST /stoachain/broadcast partitioned delivery", () => {
  it("spreads 4 cmds with no declared gas round-robin across 2 targets, 2 each", async () => {
    const capturedBodies: Record<string, unknown[]> = {};
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(init!.body as string) as { cmds: unknown[] };
      capturedBodies[url] = body.cmds;
      return nodeOk({ requestKeys: body.cmds.map((_, i) => `rk-${url}-${i}`) });
    });

    const cmds = [cmdWithGas(), cmdWithGas(), cmdWithGas(), cmdWithGas()];
    const app = appWith({ upload: [T1, T2], fetchImpl: fetchImpl as never });
    const res = await post(app, { chainId: 0, cmds });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { requestKeys: (string | null)[] };
    expect(body.requestKeys).toHaveLength(4);
    expect(body.requestKeys.every((k) => typeof k === "string")).toBe(true);

    const t1Url = `${T1.url}/chainweb/0.0/stoa/chain/0/pact/api/v1/send`;
    const t2Url = `${T2.url}/chainweb/0.0/stoa/chain/0/pact/api/v1/send`;
    expect(capturedBodies[t1Url]).toHaveLength(2);
    expect(capturedBodies[t2Url]).toHaveLength(2);
  });

  it("places a cmd whose declared gas exceeds one target's limit ONLY on the eligible target", async () => {
    const capturedBodies: Record<string, unknown[]> = {};
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(init!.body as string) as { cmds: unknown[] };
      capturedBodies[url] = body.cmds;
      return nodeOk({ requestKeys: body.cmds.map((_, i) => `rk-${i}`) });
    });

    const lowGasTarget = { id: "low", url: "https://low.example", gasLimit: 1_000_000 };
    const highGasTarget = { id: "high", url: "https://high.example", gasLimit: 3_000_000 };
    const cmd = cmdWithGas(2_000_000);

    const app = appWith({
      upload: [lowGasTarget, highGasTarget],
      fetchImpl: fetchImpl as never,
    });
    const res = await post(app, { chainId: 0, cmds: [cmd] });

    expect(res.status).toBe(200);
    const lowUrl = `${lowGasTarget.url}/chainweb/0.0/stoa/chain/0/pact/api/v1/send`;
    const highUrl = `${highGasTarget.url}/chainweb/0.0/stoa/chain/0/pact/api/v1/send`;
    expect(capturedBodies[lowUrl]).toBeUndefined();
    expect(capturedBodies[highUrl]).toHaveLength(1);

    const body = (await res.json()) as {
      excludedByGas: number[];
      perSource: { sourceId: string; failure?: string }[];
    };
    expect(body.excludedByGas).toEqual([]);
    const lowSource = body.perSource.find((p) => p.sourceId === "low");
    expect(lowSource).toBeUndefined(); // never attempted — no shard, no failure
  });

  it("excludes a cmd whose declared gas exceeds EVERY target's limit — no fetch, null key", async () => {
    const fetchImpl = vi.fn(async () => nodeOk({ requestKeys: [] }));
    const cmd = cmdWithGas(5_000_000);

    const app = appWith({
      upload: [
        { ...T1, gasLimit: 2_000_000 },
        { ...T2, gasLimit: 2_000_000 },
      ],
      fetchImpl: fetchImpl as never,
    });
    const res = await post(app, { chainId: 0, cmds: [cmd] });

    expect(res.status).toBe(200);
    expect(fetchImpl).not.toHaveBeenCalled();
    const body = (await res.json()) as {
      requestKeys: (string | null)[];
      excludedByGas: number[];
    };
    expect(body.excludedByGas).toEqual([0]);
    expect(body.requestKeys).toEqual([null]);
  });

  it("stays 200 when one target's fetch rejects while another succeeds, reporting the failure in perSource", async () => {
    const t1Url = `${T1.url}/chainweb/0.0/stoa/chain/0/pact/api/v1/send`;
    const fetchImpl = vi.fn(async (url: string) => {
      if (url === t1Url) throw new TypeError("network down");
      return nodeOk({ requestKeys: ["rk-ok"] });
    });

    const cmds = [cmdWithGas(), cmdWithGas()];
    const app = appWith({ upload: [T1, T2], fetchImpl: fetchImpl as never });
    const res = await post(app, { chainId: 0, cmds });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      requestKeys: (string | null)[];
      perSource: { sourceId: string; failure?: string; accepted: number }[];
    };
    // cmd 0 → target-1 (fails), cmd 1 → target-2 (succeeds), round robin from cursor 0.
    expect(body.requestKeys[0]).toBeNull();
    expect(body.requestKeys[1]).toBe("rk-ok");
    const t1Source = body.perSource.find((p) => p.sourceId === T1.id);
    const t2Source = body.perSource.find((p) => p.sourceId === T2.id);
    expect(t1Source?.failure).toBeTruthy();
    expect(t1Source?.accepted).toBe(0);
    expect(t2Source?.accepted).toBe(1);
    expect(t2Source?.failure).toBeUndefined();
  });

  it("records a placement for every accepted key with the correct targetId/url/pool", async () => {
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(init!.body as string) as { cmds: unknown[] };
      return nodeOk({ requestKeys: body.cmds.map((_, i) => `rk-${url}-${i}`) });
    });
    const placements = fakePlacements();

    const cmds = [cmdWithGas(), cmdWithGas()];
    const app = appWith({
      upload: [T1, T2],
      fetchImpl: fetchImpl as never,
      placements,
    });
    const res = await post(app, { chainId: 0, cmds });
    expect(res.status).toBe(200);

    expect(placements.calls).toHaveLength(2);
    const byTarget = new Map(placements.calls.map((c) => [c.requestKey, c.placements]));
    for (const [key, recs] of byTarget) {
      expect(recs).toHaveLength(1);
      expect(recs[0].pool).toBe("upload");
      expect([T1.id, T2.id]).toContain(recs[0].targetId);
      expect(key).toContain(recs[0].url);
    }
  });

  it("rejects a missing/empty cmds array with 400 pythia_validation and NO fetch", async () => {
    const fetchImpl = vi.fn(async () => nodeOk({}));
    const app = appWith({ upload: [T1, T2], fetchImpl: fetchImpl as never });

    const res = await post(app, { chainId: 0, cmds: [] });

    expect(res.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("pythia_validation");
  });

  it("returns 503 pythia_no_broadcast_target when both pools are empty — NO fetch", async () => {
    const fetchImpl = vi.fn(async () => nodeOk({}));
    const app = appWith({ upload: [], fetchImpl: fetchImpl as never });

    const res = await post(app, { chainId: 0, cmds: [cmdWithGas()] });

    expect(res.status).toBe(503);
    expect(fetchImpl).not.toHaveBeenCalled();
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("pythia_no_broadcast_target");
  });

  it("rejects an over-limit body with HTTP 413 and NO fetch", async () => {
    const fetchImpl = vi.fn(async () => nodeOk({}));
    const app = appWith({ upload: [T1, T2], fetchImpl: fetchImpl as never });

    const huge = "x".repeat(2 * 1024 * 1024);
    const res = await app.request("/stoachain/broadcast", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cmds: [{ cmd: huge }] }),
    });

    expect(res.status).toBe(413);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
