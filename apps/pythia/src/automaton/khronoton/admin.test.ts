import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { Hono } from "hono";
import { registerKhronotonAdmin } from "./admin.js";
import { CodexStore } from "../codexStore.js";
import { SealedStore } from "../../codex/sealedStore.js";
import { ensureSodiumReady, parseMasterKey } from "../../codex/vault.js";
import { signSession } from "../../admin/session.js";
import type { OidcConfig } from "../../admin/oidcConfig.js";

// This suite exercises the ADAPTER glue I wrote — the ancient gate wrapping every
// route + the method/path → handler routing — not the package handlers (covered by
// engine.test.ts + the package). The unmatched-route cases return before the engine
// is built, so no db/runtime/network is touched.
const SECRET = "unit-test-session-secret-at-least-32-chars";
const KEY = Buffer.from(new Uint8Array(32).fill(7)).toString("base64");
const tmpDirs: string[] = [];

beforeAll(async () => {
  await ensureSodiumReady();
});
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), "pythia-khadmin-"));
  tmpDirs.push(dir);
  const codex = new CodexStore(new SealedStore({ dir, keyProvider: () => parseMasterKey(KEY) }));
  const app = new Hono();
  registerKhronotonAdmin(app, { sessionSecret: SECRET } as OidcConfig, codex);
  return { app };
}
async function ancientCookie(): Promise<string> {
  const t = await signSession({ sub: "u1", roles: ["ancient"], name: "Ancient" }, SECRET);
  return `pythia_admin_session=${t}`;
}

describe("Khronoton admin routes", () => {
  it("gates every route behind ancient (401 without a session)", async () => {
    const { app } = makeApp();
    expect((await app.request("/admin/khronoton")).status).toBe(401);
    expect((await app.request("/admin/khronoton/signers")).status).toBe(401);
    expect((await app.request("/admin/khronoton/abc")).status).toBe(401);
    expect((await app.request("/admin/khronoton", { method: "POST" })).status).toBe(401);
  });

  it("403s a non-ancient session", async () => {
    const { app } = makeApp();
    const t = await signSession({ sub: "u2", roles: ["modern"], name: "M" }, SECRET);
    const res = await app.request("/admin/khronoton/signers", {
      headers: { cookie: `pythia_admin_session=${t}` },
    });
    expect(res.status).toBe(403);
  });

  it("404s an unmatched route for an authenticated ancient (routing glue, no engine)", async () => {
    const { app } = makeApp();
    const cookie = await ancientCookie();
    // PATCH on the collection root — only GET (list) / POST (commit) exist there.
    expect((await app.request("/admin/khronoton", { method: "PATCH", headers: { cookie } })).status).toBe(404);
    // A 3-segment path that no route claims.
    expect((await app.request("/admin/khronoton/a/b/c", { headers: { cookie } })).status).toBe(404);
    // The recover shape requires exactly /:id/fires/:fireId/recover.
    expect((await app.request("/admin/khronoton/x/fires/y/nope", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: "{}",
    })).status).toBe(404);
  });
});

// ── Chained CRUD / chain-json / export-all ──────────────────────────────────
//
// These cases actually build the real Khronoton engine (getKhronotonContext),
// unlike the routing-only tests above — so each test gets its OWN isolated
// sqlite db (a fresh temp PYTHIA_KHRONOTON_DIR + resetting both the db AND the
// engine-ctx process-globals the engine caches — db.ts/context.ts's own
// singletons — matching chainJsonProjection.test.ts/engine.test.ts's own
// isolation pattern), so a row committed in one test can never leak into, or
// be shadowed by, another.
type KhGlobals = { __pythiaKhronotonDb?: { close?: () => void }; __pythiaKhronotonCtx?: unknown };
let khDir: string;

const CONFIRMED = { "x-khronoton-confirmed": "1" } as const;
const JSON_HEADERS = { "content-type": "application/json" } as const;

function scheduleFixture() {
  return {
    mode: "every-n-minutes" as const,
    config: { mode: "every-n-minutes" as const, startDate: "2026-01-01T00:00:00.000Z", intervalMinutes: 5 },
  };
}
function txConfigFixture() {
  return { chainId: "0", gasPrice: 0, gasLimit: 1500, autoGasLimit: false, ttl: 600 };
}

/**
 * A minimal, REAL ZIP reader — just enough to pull each entry's name +
 * decompressed bytes out of an `archiver`-written zip, without pulling in a
 * full unzip dependency. Verified byte-for-byte against this exact package's
 * actual output: `archiver` streams its ZIP (general-purpose flag bit 3 set,
 * local-header sizes left at 0), so the real compressed-data boundary is
 * found via the data-descriptor signature (`PK\x07\x08`) that follows the
 * file data, not the (unset) local-header size field.
 */
function readZipEntries(buf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  const LOCAL_SIG = 0x04034b50;
  const DESC_SIG = Buffer.from([0x50, 0x4b, 0x07, 0x08]);
  let offset = 0;
  while (offset + 4 <= buf.length && buf.readUInt32LE(offset) === LOCAL_SIG) {
    const flags = buf.readUInt16LE(offset + 6);
    const method = buf.readUInt16LE(offset + 8);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = buf.toString("utf8", nameStart, nameStart + nameLen);
    const dataStart = nameStart + nameLen + extraLen;
    let dataEnd: number;
    if ((flags & 0x08) !== 0) {
      const descOffset = buf.indexOf(DESC_SIG, dataStart);
      dataEnd = descOffset;
      offset = descOffset + 16; // sig(4) + crc32(4) + compressedSize(4) + uncompressedSize(4)
    } else {
      dataEnd = dataStart + buf.readUInt32LE(offset + 18);
      offset = dataEnd;
    }
    const compressed = buf.subarray(dataStart, dataEnd);
    entries.set(name, method === 8 ? inflateRawSync(compressed) : Buffer.from(compressed));
  }
  return entries;
}

describe("Khronoton admin — chained CRUD, chain-json, export-all", () => {
  beforeEach(() => {
    khDir = mkdtempSync(join(tmpdir(), "pythia-khadmin-engine-"));
    process.env.PYTHIA_KHRONOTON_DIR = khDir;
    (globalThis as KhGlobals).__pythiaKhronotonDb = undefined;
    (globalThis as KhGlobals).__pythiaKhronotonCtx = undefined;
  });
  afterEach(() => {
    (globalThis as KhGlobals).__pythiaKhronotonDb?.close?.(); // release the sqlite handle before rm
    (globalThis as KhGlobals).__pythiaKhronotonDb = undefined;
    (globalThis as KhGlobals).__pythiaKhronotonCtx = undefined;
    delete process.env.PYTHIA_KHRONOTON_DIR;
    rmSync(khDir, { recursive: true, force: true });
  });

  it("POST /chained commits a new chained cronoton: 201, a new id, one step id", async () => {
    const { app } = makeApp();
    const cookie = await ancientCookie();
    const res = await app.request("/admin/khronoton/chained", {
      method: "POST",
      headers: { cookie, ...JSON_HEADERS, ...CONFIRMED },
      body: JSON.stringify({
        name: "Chained Example",
        schedule: scheduleFixture(),
        steps: [
          { mode: "single", pactCode: "(step.zero)", config: txConfigFixture(), gasPayer: { type: "gas-station" }, signers: [] },
        ],
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { ok: boolean; codexCronotonId: string; stepIds: string[] };
    expect(body.ok).toBe(true);
    expect(typeof body.codexCronotonId).toBe("string");
    expect(body.codexCronotonId.length).toBeGreaterThan(0);
    expect(body.stepIds).toHaveLength(1);
  });

  it("POST /:id/chained on a single-tx cronoton updates in place — same id, pact_code changes, no second row", async () => {
    const { app } = makeApp();
    const cookie = await ancientCookie();
    const commitRes = await app.request("/admin/khronoton", {
      method: "POST",
      headers: { cookie, ...JSON_HEADERS, ...CONFIRMED },
      body: JSON.stringify({
        name: "Single Tx",
        envelope: { pactCode: "(original.code)", config: txConfigFixture(), gasPayer: { type: "gas-station" }, signers: [] },
        schedule: scheduleFixture(),
      }),
    });
    expect(commitRes.status).toBe(201);
    const { codexCronotonId: id } = (await commitRes.json()) as { codexCronotonId: string };

    const updateRes = await app.request(`/admin/khronoton/${id}/chained`, {
      method: "POST",
      headers: { cookie, ...JSON_HEADERS, ...CONFIRMED },
      body: JSON.stringify({
        name: "Single Tx",
        schedule: scheduleFixture(),
        steps: [
          { mode: "single", pactCode: "(updated.code)", config: txConfigFixture(), gasPayer: { type: "gas-station" }, signers: [] },
        ],
      }),
    });
    expect(updateRes.status).toBe(200);
    const updateBody = (await updateRes.json()) as { ok: boolean; codexCronotonId: string };
    expect(updateBody.ok).toBe(true);
    expect(updateBody.codexCronotonId).toBe(id);

    const listRes = await app.request("/admin/khronoton", { headers: { cookie } });
    const { codexCronotons } = (await listRes.json()) as {
      codexCronotons: Array<{ id: string; pact_code: string }>;
    };
    expect(codexCronotons).toHaveLength(1); // no second row was created
    expect(codexCronotons[0].id).toBe(id);
    expect(codexCronotons[0].pact_code).toBe("(updated.code)");
  });

  it("GET /:id/chain-json projects a single-tx cronoton to isChained:false with its pactCode", async () => {
    const { app } = makeApp();
    const cookie = await ancientCookie();
    const commitRes = await app.request("/admin/khronoton", {
      method: "POST",
      headers: { cookie, ...JSON_HEADERS, ...CONFIRMED },
      body: JSON.stringify({
        name: "Chain JSON Me",
        envelope: { pactCode: "(chainjson.code)", config: txConfigFixture(), gasPayer: { type: "gas-station" }, signers: [] },
        schedule: scheduleFixture(),
      }),
    });
    const { codexCronotonId: id } = (await commitRes.json()) as { codexCronotonId: string };

    const res = await app.request(`/admin/khronoton/${id}/chain-json`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      isChained: boolean;
      document: { steps: Array<{ pactCode?: string }> };
    };
    expect(body.ok).toBe(true);
    expect(body.isChained).toBe(false);
    expect(body.document.steps[0].pactCode).toBe("(chainjson.code)");
  });

  it("GET /:id/chain-json 404s { error: 'not found' } for an unknown id", async () => {
    const { app } = makeApp();
    const cookie = await ancientCookie();
    const res = await app.request("/admin/khronoton/no-such-id/chain-json", { headers: { cookie } });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not found" });
  });

  it("GET /export-all streams a ZIP whose entries, unzipped, include <id>.json for a committed cronoton", async () => {
    const { app } = makeApp();
    const cookie = await ancientCookie();
    const commitRes = await app.request("/admin/khronoton", {
      method: "POST",
      headers: { cookie, ...JSON_HEADERS, ...CONFIRMED },
      body: JSON.stringify({
        name: "Export Me",
        envelope: { pactCode: "(export.me)", config: txConfigFixture(), gasPayer: { type: "gas-station" }, signers: [] },
        schedule: scheduleFixture(),
      }),
    });
    const { codexCronotonId: id } = (await commitRes.json()) as { codexCronotonId: string };

    const res = await app.request("/admin/khronoton/export-all", { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toContain("khronoton-export-");
    expect(res.headers.get("content-disposition")).toContain(".zip");

    const buf = Buffer.from(await res.arrayBuffer());
    const entries = readZipEntries(buf);
    expect(entries.has(`${id}.json`)).toBe(true);
    const document = JSON.parse(entries.get(`${id}.json`)!.toString("utf8")) as {
      steps: Array<{ pactCode?: string }>;
    };
    expect(document.steps[0].pactCode).toBe("(export.me)");
  });
});
