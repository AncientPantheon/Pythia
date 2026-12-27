import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { EphemeralKeyStore } from "./ephemeralKeyStore.js";
import { ConnectorStore } from "../store.js";
import { connectorGateMiddleware } from "./gateMiddleware.js";
import { firstPartyKeyMiddleware } from "./effectiveKey.js";
import { makeResolveConsumer, type ReadConsumerResolver } from "../../stats/consumerResolver.js";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function freshConnectorStore(): ConnectorStore {
  const dir = mkdtempSync(join(tmpdir(), "pythia-gate-"));
  tmpDirs.push(dir);
  return new ConnectorStore({ filePath: join(dir, "connectors.json") });
}

/** A real resolver over the given stores (+ optional self secret) — the same one
 * the gate uses in production, so the test exercises actual recognition. */
const MARKER = "fp_test_marker";

function resolverFor(
  eph: EphemeralKeyStore,
  conn: ConnectorStore,
  selfSecret: string | null = null,
): ReadConsumerResolver {
  return makeResolveConsumer({
    selfSecret: () => selfSecret,
    resolveEphemeral: (s) => eph.resolve(s),
    nameForKey: (k) => conn.nameForKey(k),
    envConsumer: () => undefined,
    selfLabel: () => "pythia-self",
    firstPartyMarker: MARKER,
  });
}

function appWith(resolve: ReadConsumerResolver, selfSecret: string | null = null): Hono {
  const app = new Hono();
  app.use("*", firstPartyKeyMiddleware(() => selfSecret, MARKER));
  app.use("*", connectorGateMiddleware(resolve));
  app.get("/healthz", (c) => c.json({ status: "ok" }));
  app.post("/stoachain/read", (c) => c.json({ ok: true })); // keyless public lane
  app.post("/stoachain/send", (c) => c.json({ ok: true })); // GATED lane
  // The fleet-broadcast write lanes — same relay privilege as `send`, so same gate.
  app.post("/stoachain/broadcast", (c) => c.json({ ok: true }));
  app.post("/stoachain/batch", (c) => c.json({ ok: true }));
  app.post("/stoachain/batch/:id/append", (c) => c.json({ ok: true }));
  app.post("/stoachain/batch/:id/finalize", (c) => c.json({ ok: true }));
  app.get("/stoachain/batch/:id", (c) => c.json({ ok: true }));
  // The batched-local-simulation lane — one request fans out to up to 200 node
  // round trips, so it gates like the relay-write lanes (see design decision 1).
  app.post("/stoachain/simulate-batch", (c) => c.json({ ok: true }));
  return app;
}

describe("connectorGateMiddleware (read keyless, send/poll gated)", () => {
  it("passes through a non-operational path unchanged, even with a bogus key header", async () => {
    const app = appWith(resolverFor(new EphemeralKeyStore(), freshConnectorStore()));
    const res = await app.request("/healthz", { headers: { "x-pythia-key": "not-a-real-key" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("SERVES a keyless dirty read — /{chain}/read is a public, un-gated utility", async () => {
    const app = appWith(resolverFor(new EphemeralKeyStore(), freshConnectorStore()));
    const res = await app.request("/stoachain/read", { method: "POST" }); // NO key, not same-origin
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("REJECTS a SEND with NO key header (the write/relay lane stays gated)", async () => {
    const app = appWith(resolverFor(new EphemeralKeyStore(), freshConnectorStore()));
    const res = await app.request("/stoachain/send", { method: "POST" });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "a valid connector API key is required" });
  });

  it("rejects a SEND with an unknown/expired key and never reaches the handler", async () => {
    let handlerCalled = false;
    const app = new Hono();
    app.use("*", connectorGateMiddleware(resolverFor(new EphemeralKeyStore(), freshConnectorStore())));
    app.post("/stoachain/send", (c) => {
      handlerCalled = true;
      return c.json({ ok: true });
    });
    const res = await app.request("/stoachain/send", {
      method: "POST",
      headers: { "x-pythia-key": "pk_eph_unknown-or-expired" },
    });
    expect(res.status).toBe(401);
    // A PRESENTED-but-stale key returns the SDK-self-heal-matched message so a
    // refreshable client re-mints + retries (must stay in lockstep with the client's
    // transport.ts INVALID_KEY_ERROR).
    expect(await res.json()).toEqual({ error: "invalid or expired connector key" });
    expect(handlerCalled).toBe(false);
  });

  it("passes a SEND whose key resolves via a real EphemeralKeyStore", async () => {
    const eph = new EphemeralKeyStore();
    const { secret } = eph.issue("₱.consumer-a");
    const app = appWith(resolverFor(eph, freshConnectorStore()));
    const res = await app.request("/stoachain/send", {
      method: "POST",
      headers: { "x-pythia-key": secret },
    });
    expect(res.status).toBe(200);
  });

  it("passes a SEND with a PRE-EXISTING permanent pk_live_ key — the live fleet must not break", async () => {
    const conn = freshConnectorStore();
    const { apiKey } = conn.add({ name: "existing-connector", url: "https://example.com", isPublic: false });
    const app = appWith(resolverFor(new EphemeralKeyStore(), conn));
    const res = await app.request("/stoachain/send", {
      method: "POST",
      headers: { "x-pythia-key": apiKey },
    });
    expect(res.status).toBe(200);
  });

  it("passes a SEND presenting Pythia's own self secret explicitly", async () => {
    const app = appWith(resolverFor(new EphemeralKeyStore(), freshConnectorStore(), "SELF-SECRET"), "SELF-SECRET");
    const res = await app.request("/stoachain/send", {
      method: "POST",
      headers: { "x-pythia-key": "SELF-SECRET" },
    });
    expect(res.status).toBe(200);
  });

  it("INJECTS the self key for a same-origin keyless SEND → served as pythia-self", async () => {
    const app = appWith(resolverFor(new EphemeralKeyStore(), freshConnectorStore(), "SELF-SECRET"), "SELF-SECRET");
    const res = await app.request("/stoachain/send", {
      method: "POST",
      headers: { "sec-fetch-site": "same-origin" },
    });
    expect(res.status).toBe(200);
  });

  it("does NOT inject for a cross-site keyless SEND → still rejected", async () => {
    const app = appWith(resolverFor(new EphemeralKeyStore(), freshConnectorStore(), "SELF-SECRET"), "SELF-SECRET");
    const res = await app.request("/stoachain/send", {
      method: "POST",
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(res.status).toBe(401);
  });

  // `/stoachain/broadcast` and the `/stoachain/batch*` lanes relay caller-signed
  // transactions to the node fleet exactly like `send` does — broadcast reaches MORE
  // nodes, and batch additionally takes durable custody of the signed commands on the
  // `/data` volume. They shipped outside this gate (the `OPERATIONAL_PATH` regex only
  // covered `read|send|poll`), which let an anonymous caller relay through the fleet for
  // free and write unbounded data to the volume. They must gate identically to `send`.
  describe("fleet-broadcast write lanes are gated like send", () => {
    const WRITE_LANES: Array<{ path: string; method: string }> = [
      { path: "/stoachain/broadcast", method: "POST" },
      { path: "/stoachain/batch", method: "POST" },
      { path: "/stoachain/batch/abc-123/append", method: "POST" },
      { path: "/stoachain/batch/abc-123/finalize", method: "POST" },
      { path: "/stoachain/batch/abc-123", method: "GET" },
    ];

    for (const { path, method } of WRITE_LANES) {
      it(`REJECTS ${method} ${path} with NO key`, async () => {
        const app = appWith(resolverFor(new EphemeralKeyStore(), freshConnectorStore()));
        const res = await app.request(path, { method });
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: "a valid connector API key is required" });
      });

      it(`returns the self-heal error for ${method} ${path} with an unknown key`, async () => {
        const app = appWith(resolverFor(new EphemeralKeyStore(), freshConnectorStore()));
        const res = await app.request(path, { method, headers: { "x-pythia-key": "pk_nope" } });
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: "invalid or expired connector key" });
      });

      it(`SERVES ${method} ${path} with a recognized connector key`, async () => {
        const conn = freshConnectorStore();
        const { apiKey } = conn.add({ name: "OuronetUI", url: "https://example.com", isPublic: false });
        const app = appWith(resolverFor(new EphemeralKeyStore(), conn));
        const res = await app.request(path, { method, headers: { "x-pythia-key": apiKey } });
        expect(res.status).toBe(200);
      });

      it(`gates ${method} ${path} without needing it to be a known route shape`, async () => {
        // Guards the regex itself: the lane list above is the contract, so a typo that
        // narrowed it (e.g. dropping the `/<id>/append` branch) fails here, not silently
        // in production.
        const app = appWith(resolverFor(new EphemeralKeyStore(), freshConnectorStore()));
        const res = await app.request(path, { method });
        expect(res.status).not.toBe(200);
      });

      it(`INJECTS the self key for a same-origin keyless ${method} ${path}`, async () => {
        // Pythia's own first-party surfaces must keep working without an explicit key,
        // exactly as they do for `send` — otherwise gating these lanes would 401 her
        // own site/automaton.
        const app = appWith(
          resolverFor(new EphemeralKeyStore(), freshConnectorStore(), "SELF-SECRET"),
          "SELF-SECRET",
        );
        const res = await app.request(path, { method, headers: { "sec-fetch-site": "same-origin" } });
        expect(res.status).toBe(200);
      });
    }

    // `/stoachain/simulate-batch` takes up to 200 pre-built `/local` envelopes and fans
    // them across the node pool, so ONE unauthenticated request becomes up to 200
    // concurrent round trips against operator-run hardware — and Pythia has no rate
    // limiter. The handoff asked for it "keyless, exactly as today"; keyless in Pythia
    // means she holds no SIGNING KEYS, never that a lane is unauthenticated
    // (`docs/SPEC-pythia-transaction-intake.md` §10). It gates exactly like `send`.
    describe("the batched-local-simulation lane is gated like send", () => {
      it("REJECTS POST /stoachain/simulate-batch with NO key", async () => {
        const app = appWith(resolverFor(new EphemeralKeyStore(), freshConnectorStore()));
        const res = await app.request("/stoachain/simulate-batch", { method: "POST" });
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: "a valid connector API key is required" });
      });

      it("returns the self-heal error for /stoachain/simulate-batch with an unknown key", async () => {
        // Byte-identical to the relay-write lanes: the client SDK matches this exact
        // string to invalidate + re-mint + retry once (transport.ts INVALID_KEY_ERROR).
        const app = appWith(resolverFor(new EphemeralKeyStore(), freshConnectorStore()));
        const res = await app.request("/stoachain/simulate-batch", {
          method: "POST",
          headers: { "x-pythia-key": "pk_eph_unknown-or-expired" },
        });
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: "invalid or expired connector key" });
      });

      it("SERVES /stoachain/simulate-batch with a recognized connector key", async () => {
        // Over-gating would be an outage for OuronetUI, which already holds a key.
        const conn = freshConnectorStore();
        const { apiKey } = conn.add({ name: "OuronetUI", url: "https://example.com", isPublic: false });
        const app = appWith(resolverFor(new EphemeralKeyStore(), conn));
        const res = await app.request("/stoachain/simulate-batch", {
          method: "POST",
          headers: { "x-pythia-key": apiKey },
        });
        expect(res.status).toBe(200);
      });

      it("never reaches the handler when the simulate key is unresolvable", async () => {
        // The amplifier must be stopped BEFORE the fan-out runs, not after.
        let handlerCalled = false;
        const app = new Hono();
        app.use("*", connectorGateMiddleware(resolverFor(new EphemeralKeyStore(), freshConnectorStore())));
        app.post("/stoachain/simulate-batch", (c) => {
          handlerCalled = true;
          return c.json({ ok: true });
        });
        const res = await app.request("/stoachain/simulate-batch", {
          method: "POST",
          headers: { "x-pythia-key": "pk_nope" },
        });
        expect(res.status).toBe(401);
        expect(handlerCalled).toBe(false);
      });

      it("leaves the keyless dirty read un-gated alongside the new simulate branch", async () => {
        // The new branch must not capture `/{chain}/read`: that is the public utility
        // any explorer may call without a key, and capturing it would 401 every
        // anonymous visitor of Pythia's own site.
        const app = appWith(resolverFor(new EphemeralKeyStore(), freshConnectorStore()));
        const read = await app.request("/stoachain/read", { method: "POST" }); // NO key
        expect(read.status).toBe(200);
        expect(await read.json()).toEqual({ ok: true });
        // ...while the simulate lane on the SAME app, same absent key, is rejected.
        const sim = await app.request("/stoachain/simulate-batch", { method: "POST" });
        expect(sim.status).toBe(401);
      });
    });

    // Over-gating is its own outage: if this regex caught the public site or the
    // keyless `/api/*` surfaces, Pythia's own pages would start 401-ing for anonymous
    // visitors. These paths must stay untouched.
    const MUST_NOT_GATE = [
      "/healthz",
      "/api/mempool",
      "/api/pools",
      "/stoachain/read",
      "/stoachain/batchfoo",
      "/stoachain/simulate-batchfoo",
      "/connectors",
    ];
    for (const path of MUST_NOT_GATE) {
      it(`leaves ${path} un-gated`, async () => {
        const app = new Hono();
        app.use("*", connectorGateMiddleware(resolverFor(new EphemeralKeyStore(), freshConnectorStore())));
        app.all(path, (c) => c.json({ ok: true }));
        const res = await app.request(path, { method: "POST" });
        expect(res.status).toBe(200);
      });
    }
  });
});
