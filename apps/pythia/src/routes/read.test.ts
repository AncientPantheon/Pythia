import { describe, it, expect, vi } from "vitest";
import { blake2b } from "@noble/hashes/blake2b";
import { Hono } from "hono";
import { registerRead } from "./read.js";
import type { SourceConfig } from "../config/index.js";

const primary: SourceConfig = {
  id: "stoachain-primary",
  url: "https://primary.example",
  role: "primary",
  chain: "stoa",
};
const fallback: SourceConfig = {
  id: "stoachain-fallback",
  url: "https://fallback.example",
  role: "fallback",
  chain: "stoa",
};

function appWith(fetchImpl: typeof fetch): Hono {
  const app = new Hono();
  registerRead(app, {
    sources: { primary, fallback },
    fetchImpl: fetchImpl as never,
  });
  return app;
}

function nodeOk(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

async function post(app: Hono, body: unknown): Promise<Response> {
  return app.request("/stoachain/read", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** Independently recompute the node's hash rule. */
function expectedHash(cmd: string): string {
  return Buffer.from(blake2b(new TextEncoder().encode(cmd), { dkLen: 32 }))
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

describe("POST /stoachain/read dirty read", () => {
  it("relays a valid {cmd,hash,sigs} /local command whose hash matches blake2b(cmd)", async () => {
    // The node verifies hash == blake2b(cmd); the route must build a command that
    // survives that check, else every read would be rejected by the node.
    let capturedBody: string | undefined;
    let capturedUrl: string | undefined;
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      capturedUrl = url;
      capturedBody = init?.body as string;
      return nodeOk({ result: { status: "success", data: 3 } });
    });

    const res = await post(appWith(fetchImpl as never), {
      chainId: 0,
      code: "(+ 1 2)",
    });

    expect(res.status).toBe(200);
    expect(capturedUrl).toBe(
      "https://primary.example/chainweb/0.0/stoa/chain/0/pact/api/v1/local",
    );
    const envelope = JSON.parse(capturedBody!) as {
      cmd: string;
      hash: string;
      sigs: unknown[];
    };
    expect(envelope.hash).toBe(expectedHash(envelope.cmd));
    expect(envelope.sigs).toEqual([]);
    const cmd = JSON.parse(envelope.cmd) as {
      payload: { exec: { code: string } };
    };
    expect(cmd.payload.exec.code).toBe("(+ 1 2)");
  });

  it("returns the node's response VERBATIM — a keys-required failure passes through unchanged", async () => {
    // A read that needs caps/keys comes back as the node's failure envelope; that
    // failure IS the useful output and must reach the caller undecoded.
    const nodeFailure = {
      result: { status: "failure", error: { message: "Keyset failure" } },
    };
    const fetchImpl = vi.fn(async () => nodeOk(nodeFailure));

    const res = await post(appWith(fetchImpl as never), { code: "(protected)" });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual(nodeFailure);
  });

  it("defaults to chain 0 when chainId is omitted", async () => {
    let capturedUrl: string | undefined;
    const fetchImpl = vi.fn(async (url: string) => {
      capturedUrl = url;
      return nodeOk({ ok: true });
    });

    await post(appWith(fetchImpl as never), { code: "(f)" });

    expect(capturedUrl).toBe(
      "https://primary.example/chainweb/0.0/stoa/chain/0/pact/api/v1/local",
    );
  });

  it("carries the caller's data + sender into the built command", async () => {
    let capturedBody: string | undefined;
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedBody = init?.body as string;
      return nodeOk({ ok: true });
    });

    await post(appWith(fetchImpl as never), {
      chainId: 1,
      code: "(read)",
      data: { acct: "k:z" },
      sender: "k:sender",
    });

    const cmd = JSON.parse(
      (JSON.parse(capturedBody!) as { cmd: string }).cmd,
    ) as { payload: { exec: { data: unknown } }; meta: { sender: string } };
    expect(cmd.payload.exec.data).toEqual({ acct: "k:z" });
    expect(cmd.meta.sender).toBe("k:sender");
  });

  it("defaults meta.gasLimit to the injected config readGasLimit when the body omits gasLimit", async () => {
    // The route's effective budget is config.readGasLimit unless the caller
    // overrides it; an omitted body.gasLimit must fall through to the config value.
    let capturedBody: string | undefined;
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedBody = init?.body as string;
      return nodeOk({ ok: true });
    });
    const app = new Hono();
    registerRead(app, {
      sources: { primary, fallback },
      fetchImpl: fetchImpl as never,
      readGasLimit: 42_000_000,
    });

    await post(app, { code: "(f)" });

    const cmd = JSON.parse(
      (JSON.parse(capturedBody!) as { cmd: string }).cmd,
    ) as { meta: { gasLimit: number } };
    expect(cmd.meta.gasLimit).toBe(42_000_000);
  });

  /** The metering ceiling this route published for a given request body, with the
   * OPERATOR's figure pinned at 42M. Read after the response so the route has run. */
  async function meterCeilingFor(body: unknown): Promise<number | undefined> {
    let seen: number | undefined;
    const app = new Hono();
    app.use("*", async (c, next) => {
      await next();
      seen = c.get("meteredGasCeiling");
    });
    registerRead(app, {
      sources: { primary, fallback },
      fetchImpl: vi.fn(async () => nodeOk({ ok: true })) as never,
      readGasLimit: 42_000_000,
    });
    await post(app, body);
    return seen;
  }

  it("publishes the EFFECTIVE ceiling on the context, for both the override and the config default", async () => {
    // The metering middleware must reject a failed read whose reported burn equals
    // the ceiling that was actually DECLARED — that signature is how ~33,000
    // Stoicism was over-minted. The ceiling is resolved HERE (body override wins,
    // else config), so it is published HERE rather than re-derived in the meter: two
    // copies of this rule would drift silently, and the meter would then reject at a
    // ceiling no command ever carried. A LOWER override is published as-is — it is
    // genuinely the ceiling that command carried.
    expect(await meterCeilingFor({ code: "(f)" })).toBe(42_000_000);
    expect(await meterCeilingFor({ code: "(f)", gasLimit: 7_500_000 })).toBe(7_500_000);
  });

  it("caps the PUBLISHED metering ceiling at the operator's figure, however high the caller declares", async () => {
    // The caller may raise what we ASK the node for; it may never raise what we are
    // willing to METER. The node that answers `gasConsumed` is handed `meta.gasLimit`
    // inside the very command we send it, so it knows the ceiling exactly and can sit
    // just below it: an uncapped 1e18 declaration plus a node answering
    // 9e17 meters ~474,342,097 pondus against an honest read's ~10.8,
    // and the beneficiary is the slot that served the read. The cap is what bounds
    // that at the operator's own figure.
    expect(await meterCeilingFor({ code: "(f)", gasLimit: 1_000_000_000_000_000_000 })).toBe(
      42_000_000,
    );
  });

  it("still sends the caller's own gasLimit to the node after the metering cap", async () => {
    // The cap is a METERING bound, not a functional one. A caller who needs a bigger
    // budget for an expensive read still gets it in meta.gasLimit — capping the
    // command would silently change what the node executes.
    let capturedBody: string | undefined;
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedBody = init?.body as string;
      return nodeOk({ ok: true });
    });
    const app = new Hono();
    registerRead(app, {
      sources: { primary, fallback },
      fetchImpl: fetchImpl as never,
      readGasLimit: 42_000_000,
    });

    await post(app, { code: "(f)", gasLimit: 1_000_000_000_000_000_000 });

    const cmd = JSON.parse((JSON.parse(capturedBody!) as { cmd: string }).cmd) as {
      meta: { gasLimit: number };
    };
    expect(cmd.meta.gasLimit).toBe(1_000_000_000_000_000_000);
  });

  it("ignores a NON-FINITE injected readGasLimit instead of publishing a NaN ceiling", async () => {
    // `??` only guards null/undefined, so `Number(process.env.PYTHIA_READ_GAS_LIMIT)` on a
    // typo arrives as NaN. `Math.min(declared, NaN)` is NaN, which the meter reads as an
    // UNKNOWN ceiling — safe on the failure branch (0), but the SUCCESS branch does not
    // clamp an unknown ceiling at all, so one typo would silently unbound this lane's
    // metering. The config figure must win over a figure that is not a number.
    let seen: number | undefined;
    const app = new Hono();
    app.use("*", async (c, next) => {
      await next();
      seen = c.get("meteredGasCeiling");
    });
    registerRead(app, {
      sources: { primary, fallback },
      fetchImpl: vi.fn(async () => nodeOk({ ok: true })) as never,
      readGasLimit: Number.NaN,
    });

    await post(app, { code: "(f)" });

    expect(seen).not.toBeNaN();
    expect(Number.isFinite(seen)).toBe(true);
  });

  it("honors a body gasLimit override over the config default", async () => {
    // A caller may pin a per-read budget; the body value wins over config so an
    // expensive read can raise (or lower) its own ceiling.
    let capturedBody: string | undefined;
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedBody = init?.body as string;
      return nodeOk({ ok: true });
    });
    const app = new Hono();
    registerRead(app, {
      sources: { primary, fallback },
      fetchImpl: fetchImpl as never,
      readGasLimit: 42_000_000,
    });

    await post(app, { code: "(f)", gasLimit: 7_500_000 });

    const cmd = JSON.parse(
      (JSON.parse(capturedBody!) as { cmd: string }).cmd,
    ) as { meta: { gasLimit: number } };
    expect(cmd.meta.gasLimit).toBe(7_500_000);
  });

  it("rejects a non-positive-integer body gasLimit with a 400 and NO fetch", async () => {
    // An invalid override (zero, negative, fractional) is a caller input error
    // caught before any network attempt.
    const fetchImpl = vi.fn(async () => nodeOk({}));

    const res = await post(appWith(fetchImpl as never), {
      code: "(f)",
      gasLimit: -5,
    });

    expect(res.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("pythia_validation");
  });

  it("rejects a missing code with a self-identifying 400 (pythia_validation) and NO fetch", async () => {
    const fetchImpl = vi.fn(async () => nodeOk({}));

    const res = await post(appWith(fetchImpl as never), { chainId: 0 });

    expect(res.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
    const body = (await res.json()) as { code: string; error: string };
    expect(body.code).toBe("pythia_validation");
    expect(body.error).toMatch(/code/i);
  });

  it("rejects an empty-string code with a 400 and NO fetch", async () => {
    const fetchImpl = vi.fn(async () => nodeOk({}));

    const res = await post(appWith(fetchImpl as never), { code: "   " });

    expect(res.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects an out-of-range chainId with a 400 and NO fetch", async () => {
    const fetchImpl = vi.fn(async () => nodeOk({}));

    const res = await post(appWith(fetchImpl as never), {
      chainId: 99,
      code: "(f)",
    });

    expect(res.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("pythia_validation");
  });

  it("surfaces pool exhaustion as a 502 carrying both per-source failures", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("all down");
    });

    const res = await post(appWith(fetchImpl as never), {
      chainId: 2,
      code: "(f)",
    });

    expect(res.status).toBe(502);
    const body = (await res.json()) as {
      code: string;
      chainId: number;
      failures: { sourceId: string }[];
    };
    expect(body.code).toBe("pythia_pool_exhausted");
    expect(body.failures.map((f) => f.sourceId)).toEqual([
      "stoachain-primary",
      "stoachain-fallback",
    ]);
    expect(body.chainId).toBe(2);
  });

  it("rejects an over-limit body with HTTP 413 and NO fetch", async () => {
    const fetchImpl = vi.fn(async () => nodeOk({}));
    const app = appWith(fetchImpl as never);

    const huge = "x".repeat(2 * 1024 * 1024);
    const res = await app.request("/stoachain/read", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "(f)", data: { blob: huge } }),
    });

    expect(res.status).toBe(413);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
