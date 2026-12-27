import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerBatch, MAX_APPEND_CMDS } from "./batch.js";
import { BatchStore, MAX_BATCH_ITEMS, type BatchStatus } from "../broadcast/batchStore.js";

let dir: string;
const path = () => join(dir, "batches.json");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pythia-batch-routes-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function appWith(store: BatchStore): Hono {
  const app = new Hono();
  registerBatch(app, { store });
  return app;
}

async function post(app: Hono, url: string, body: unknown): Promise<Response> {
  return app.request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("batch ingestion routes", () => {
  it("full happy path: create, append two chunks, finalize with the correct total, status reflects it", async () => {
    const store = new BatchStore({ filePath: path() });
    const app = appWith(store);

    const createRes = await post(app, "/stoachain/batch", { chainId: 2 });
    expect(createRes.status).toBe(201);
    const { batchId, chainId } = (await createRes.json()) as {
      batchId: string;
      chainId: number;
    };
    expect(chainId).toBe(2);
    expect(typeof batchId).toBe("string");

    const appendRes1 = await post(app, `/stoachain/batch/${batchId}/append`, {
      cmds: [{ cmd: "cmd-0" }, { cmd: "cmd-1" }],
      referenceTags: ["ref-0", "ref-1"],
    });
    expect(appendRes1.status).toBe(200);
    expect((await appendRes1.json()) as { accepted: number }).toEqual({ accepted: 2 });

    const appendRes2 = await post(app, `/stoachain/batch/${batchId}/append`, {
      cmds: [{ cmd: "cmd-2" }],
    });
    expect(appendRes2.status).toBe(200);
    expect((await appendRes2.json()) as { accepted: number }).toEqual({ accepted: 1 });

    const finalizeRes = await post(app, `/stoachain/batch/${batchId}/finalize`, {
      totalExpected: 3,
    });
    expect(finalizeRes.status).toBe(200);
    expect((await finalizeRes.json()) as { ok: boolean; total: number }).toEqual({
      ok: true,
      total: 3,
    });

    const statusRes = await app.request(`/stoachain/batch/${batchId}`);
    expect(statusRes.status).toBe(200);
    const status = (await statusRes.json()) as BatchStatus;
    expect(status.finalized).toBe(true);
    expect(status.queued).toBe(3);
    expect(status.mined).toBe(0);
  });

  it("appending to an unknown batch id returns 404", async () => {
    const store = new BatchStore({ filePath: path() });
    const app = appWith(store);

    const res = await post(app, "/stoachain/batch/does-not-exist/append", {
      cmds: [{ cmd: "cmd-0" }],
    });

    expect(res.status).toBe(404);
  });

  it("appending after finalize returns 400", async () => {
    const store = new BatchStore({ filePath: path() });
    const app = appWith(store);

    const createRes = await post(app, "/stoachain/batch", {});
    const { batchId } = (await createRes.json()) as { batchId: string };

    await post(app, `/stoachain/batch/${batchId}/append`, { cmds: [{ cmd: "cmd-0" }] });
    await post(app, `/stoachain/batch/${batchId}/finalize`, { totalExpected: 1 });

    const res = await post(app, `/stoachain/batch/${batchId}/append`, {
      cmds: [{ cmd: "cmd-1" }],
    });

    expect(res.status).toBe(400);
  });

  it("finalize with a wrong total returns 400, and a subsequent correct finalize still succeeds", async () => {
    const store = new BatchStore({ filePath: path() });
    const app = appWith(store);

    const createRes = await post(app, "/stoachain/batch", {});
    const { batchId } = (await createRes.json()) as { batchId: string };
    await post(app, `/stoachain/batch/${batchId}/append`, { cmds: [{ cmd: "cmd-0" }] });

    const wrongRes = await post(app, `/stoachain/batch/${batchId}/finalize`, {
      totalExpected: 5,
    });
    expect(wrongRes.status).toBe(400);

    const rightRes = await post(app, `/stoachain/batch/${batchId}/finalize`, {
      totalExpected: 1,
    });
    expect(rightRes.status).toBe(200);
    expect((await rightRes.json()) as { ok: boolean; total: number }).toEqual({
      ok: true,
      total: 1,
    });
  });

  it("mismatched cmds/referenceTags lengths is rejected 400 with no items appended", async () => {
    const store = new BatchStore({ filePath: path() });
    const app = appWith(store);

    const createRes = await post(app, "/stoachain/batch", {});
    const { batchId } = (await createRes.json()) as { batchId: string };

    const res = await post(app, `/stoachain/batch/${batchId}/append`, {
      cmds: [{ cmd: "cmd-0" }, { cmd: "cmd-1" }],
      referenceTags: ["only-one"],
    });
    expect(res.status).toBe(400);

    const statusRes = await app.request(`/stoachain/batch/${batchId}`);
    const status = (await statusRes.json()) as BatchStatus;
    expect(status.queued).toBe(0);
  });

  describe("non-string referenceTags entries are rejected at the route, not bound into SQLite", () => {
    // Each of these used to reach better-sqlite3's parameter binder: an object
    // threw RangeError ("Too few parameter values were provided") because a plain
    // object is read as a named-parameter bag, a boolean threw TypeError, and a
    // number bound silently — violating the declared `referenceTag?: string` and
    // round-tripping as a number. The first two escaped as an opaque 500 on a
    // route whose contract is accept-or-400.
    for (const [label, tag] of [
      ["an object", { a: 1 }],
      ["a boolean", true],
      ["a number", 7],
    ] as const) {
      it(`rejects ${label} referenceTag with 400 and appends nothing`, async () => {
        const store = new BatchStore({ filePath: path() });
        const app = appWith(store);

        const createRes = await post(app, "/stoachain/batch", {});
        const { batchId } = (await createRes.json()) as { batchId: string };

        const res = await post(app, `/stoachain/batch/${batchId}/append`, {
          cmds: [{ cmd: "cmd-0" }],
          referenceTags: [tag],
        });

        expect(res.status).toBe(400);
        const body = (await res.json()) as { code: string; error: string };
        expect(body.code).toBe("pythia_validation");
        expect(typeof body.error).toBe("string");

        const statusRes = await app.request(`/stoachain/batch/${batchId}`);
        const status = (await statusRes.json()) as BatchStatus;
        expect(status.queued).toBe(0);
      });
    }

    it("treats a null referenceTag as absent so a caller can tag only some cmds", async () => {
      const store = new BatchStore({ filePath: path() });
      const app = appWith(store);

      const createRes = await post(app, "/stoachain/batch", {});
      const { batchId } = (await createRes.json()) as { batchId: string };

      const res = await post(app, `/stoachain/batch/${batchId}/append`, {
        cmds: [{ cmd: "cmd-0" }, { cmd: "cmd-1" }],
        referenceTags: [null, "ref-1"],
      });

      expect(res.status).toBe(200);
      const statusRes = await app.request(`/stoachain/batch/${batchId}`);
      const status = (await statusRes.json()) as BatchStatus;
      expect(status.queued).toBe(2);
    });
  });

  it("status on an unknown batch id returns 404", async () => {
    const store = new BatchStore({ filePath: path() });
    const app = appWith(store);

    const res = await app.request("/stoachain/batch/does-not-exist");

    expect(res.status).toBe(404);
    const body = (await res.json()) as { code: string; error: string };
    expect(body.code).toBe("pythia_validation");
  });

  it("an oversized append body is rejected with HTTP 413", async () => {
    const store = new BatchStore({ filePath: path() });
    const app = appWith(store);

    const createRes = await post(app, "/stoachain/batch", {});
    const { batchId } = (await createRes.json()) as { batchId: string };

    // 10 MiB: over MAX_BATCH_BODY_BYTES (8 MiB). Was 2 MiB when the ceiling was
    // the 1 MiB relay cap; the ceiling moved, so the fixture must too, or this
    // test silently stops testing anything.
    const huge = "x".repeat(10 * 1024 * 1024);
    const res = await post(app, `/stoachain/batch/${batchId}/append`, {
      cmds: [{ cmd: huge }],
    });

    expect(res.status).toBe(413);
  });
});

/**
 * Regression suite for the 2026-12-27 evict stall.
 *
 * A 498-leg custody batch was rejected 1,494 times (498 legs x 3 retries) with
 * `413 {"error":"Request body too large"}` on append. The batch never accepted a
 * single leg, so the mempool starved and the run hung for two hours with nothing
 * in Pythia explaining why.
 *
 * Three distinct defects, one per group below:
 *   1. the cap was MAX_RELAY_BODY_BYTES (1 MiB) — smaller than khronoton-core's
 *      own default chunkSize of 1000 legs can ever serialise to;
 *   2. the 413 named neither the limit nor the observed size, so the client
 *      retried the identical oversized body instead of adapting;
 *   3. nothing recorded the rejection, so 1,494 failures were invisible.
 *
 * REAL_LEG_BYTES is measured, not assumed: OuronetUI instrumented one
 * {cmd,hash,sigs} envelope at 4,244 bytes. The original sizing bug was using a
 * guessed ~450 B when that measurement was already in hand.
 */
const REAL_LEG_BYTES = 4244;
const realLeg = (i: number) => ({
  cmd: `{"idx":${i},"pad":"${"x".repeat(REAL_LEG_BYTES - 40)}"}`,
});

describe("batch append — capacity contract (2026-12-27 evict stall)", () => {
  it("accepts khronoton-core's DEFAULT chunk of 1000 realistically-sized legs", async () => {
    const store = new BatchStore({ filePath: path() });
    const app = appWith(store);
    const { batchId } = (await (
      await post(app, "/stoachain/batch", { chainId: 0 })
    ).json()) as { batchId: string };

    const cmds = Array.from({ length: 1000 }, (_, i) => realLeg(i));
    const bytes = Buffer.byteLength(JSON.stringify({ cmds }), "utf8");
    // The body the library's own default produces: ~4.05 MiB, well over 1 MiB.
    expect(bytes).toBeGreaterThan(4 * 1024 * 1024);

    const res = await post(app, `/stoachain/batch/${batchId}/append`, { cmds });
    expect(res.status).toBe(200);
    expect((await res.json()) as { accepted: number }).toEqual({ accepted: 1000 });
  });

  it("accepts the hub's real 498-leg evict chunk that was rejected 1,494 times", async () => {
    const store = new BatchStore({ filePath: path() });
    const app = appWith(store);
    const { batchId } = (await (
      await post(app, "/stoachain/batch", { chainId: 0 })
    ).json()) as { batchId: string };

    const cmds = Array.from({ length: 498 }, (_, i) => realLeg(i));
    const res = await post(app, `/stoachain/batch/${batchId}/append`, { cmds });
    expect(res.status).toBe(200);
    expect((await res.json()) as { accepted: number }).toEqual({ accepted: 498 });
  });

  it("rejects 1001 legs with a 413 that NAMES the count and the limit, so a client can adapt", async () => {
    const store = new BatchStore({ filePath: path() });
    const app = appWith(store);
    const { batchId } = (await (
      await post(app, "/stoachain/batch", { chainId: 0 })
    ).json()) as { batchId: string };

    const cmds = Array.from({ length: 1001 }, (_, i) => ({ cmd: `c-${i}` }));
    const res = await post(app, `/stoachain/batch/${batchId}/append`, { cmds });
    expect(res.status).toBe(413);
    const body = (await res.json()) as { code?: string; error: string };
    // The whole point: the message must carry both numbers. A bare
    // "Request body too large" is what made the hub retry the same body.
    expect(body.error).toContain("1001");
    expect(body.error).toContain("1000");
    expect(body.code).toBe("pythia_validation");
  });

  it("names BOTH limits when the byte ceiling is what fired, not the count", async () => {
    const store = new BatchStore({ filePath: path() });
    const app = appWith(store);
    const { batchId } = (await (
      await post(app, "/stoachain/batch", { chainId: 0 })
    ).json()) as { batchId: string };

    // 200 legs of 64 KiB each = 12.5 MiB: under the 1000-leg count cap, over bytes.
    const fat = { cmd: "y".repeat(64 * 1024) };
    const cmds = Array.from({ length: 200 }, () => fat);
    // Real clients (undici/fetch) always set content-length; Hono's test client
    // does not, so set it explicitly to exercise the production message.
    const payload = JSON.stringify({ cmds });
    const res = await app.request(`/stoachain/batch/${batchId}/append`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(payload, "utf8")),
      },
      body: payload,
    });
    expect(res.status).toBe(413);
    const body = (await res.json()) as { code?: string; error: string };
    // The leg COUNT is deliberately absent here: this guard fires before the body
    // is buffered, so it cannot know it. What it MUST carry is the observed size,
    // the ceiling, and what to do about it — enough to halve a chunk without
    // guessing, which the old bare "Request body too large" was not.
    expect(body.error).toContain("12.50 MiB");
    expect(body.error).toContain("8.00 MiB");
    expect(body.error).toContain("chunkSize");
    expect(body.code).toBe("pythia_validation");
  });

  it("records every oversize rejection, so 1,494 of them can never again be invisible", async () => {
    const store = new BatchStore({ filePath: path() });
    const seen: string[] = [];
    const app = new Hono();
    registerBatch(app, { store, onRejected: (line) => seen.push(line) });

    const { batchId } = (await (
      await post(app, "/stoachain/batch", { chainId: 0 })
    ).json()) as { batchId: string };

    const cmds = Array.from({ length: 1001 }, (_, i) => ({ cmd: `c-${i}` }));
    await post(app, `/stoachain/batch/${batchId}/append`, { cmds });

    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("append");
    expect(seen[0]).toContain("1001");
    expect(seen[0]).toContain(batchId);
  });
});

describe("batch append — the per-batch TOTAL cap (MAX_BATCH_ITEMS)", () => {
  /** Fill `batchId` to `n` legs through the route, in the 1000-leg chunks a client sends. */
  async function fillViaRoute(app: Hono, batchId: string, n: number): Promise<void> {
    for (let sent = 0; sent < n; sent += MAX_APPEND_CMDS) {
      const size = Math.min(MAX_APPEND_CMDS, n - sent);
      const res = await post(app, `/stoachain/batch/${batchId}/append`, {
        cmds: Array.from({ length: size }, (_, i) => ({ cmd: `leg-${sent + i}` })),
      });
      expect(res.status).toBe(200);
    }
  }

  it("accepts 25,000 legs in legal chunks, then refuses the 25,001st with 413 naming the running total, the incoming count and the limit", async () => {
    // Every chunk here is inside MAX_APPEND_CMDS, so the per-request cap never fires: the
    // only thing that can refuse the 25,001st leg is the running total. 413 (not 400)
    // because this is a capacity refusal — the same class as the per-chunk 413, and the
    // only status that tells a client "smaller/later", not "malformed".
    const store = new BatchStore({ filePath: path() });
    const seen: string[] = [];
    const app = new Hono();
    registerBatch(app, { store, onRejected: (line) => seen.push(line) });
    const { batchId } = (await (
      await post(app, "/stoachain/batch", { chainId: 0 })
    ).json()) as { batchId: string };

    await fillViaRoute(app, batchId, MAX_BATCH_ITEMS);

    const res = await post(app, `/stoachain/batch/${batchId}/append`, {
      cmds: [{ cmd: "the-25001st" }],
    });

    expect(res.status).toBe(413);
    const body = (await res.json()) as { code?: string; error: string };
    expect(body.code).toBe("pythia_validation");
    expect(body.error).toContain("25000");
    expect(body.error).toContain("1");
    // A silent refusal is the 2026-12-27 defect: 1,494 of them were invisible.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain(batchId);
    expect(seen[0]).toContain("413");
    expect(seen[0]).toContain("25000");
    // Refused means refused: the batch is still exactly at the cap.
    const status = (await (await app.request(`/stoachain/batch/${batchId}`)).json()) as BatchStatus;
    expect(status.queued).toBe(MAX_BATCH_ITEMS);
  });

  it("keeps the ordinary append refusals on 400/404 — the capacity 413 must not swallow them", async () => {
    // The handler distinguishes causes by the store's `reason` discriminant, not by
    // matching prose; this pins that the two non-capacity paths kept their status codes.
    const store = new BatchStore({ filePath: path() });
    const app = appWith(store);
    const { batchId } = (await (await post(app, "/stoachain/batch", { chainId: 0 })).json()) as {
      batchId: string;
    };
    await post(app, `/stoachain/batch/${batchId}/append`, { cmds: [{ cmd: "a" }] });
    await post(app, `/stoachain/batch/${batchId}/finalize`, { totalExpected: 1 });

    expect(
      (await post(app, `/stoachain/batch/${batchId}/append`, { cmds: [{ cmd: "late" }] })).status,
    ).toBe(400);
    expect(
      (await post(app, "/stoachain/batch/nope/append", { cmds: [{ cmd: "x" }] })).status,
    ).toBe(404);
  });
});

describe("batch finalize — the TTL feasibility refusal", () => {
  /** The same fixed clock the store's own feasibility tests use. */
  const NOW_MS = 1_800_000_000_000;
  const NOW_SECONDS = NOW_MS / 1000;
  /** A real signed-command shape carrying its own TTL, as the route receives it. */
  const legExpiringIn = (seconds: number) => ({
    cmd: JSON.stringify({ meta: { creationTime: NOW_SECONDS, ttl: seconds } }),
  });

  it("refuses an undeliverable batch with 400, records it, and leaves the batch UNfinalized so the caller can remediate", async () => {
    // 1000 legs need 2041 s to drain at 0.49 legs/sec; these expire in 600 s. 400, not 413:
    // the request is perfectly well-formed and no smaller chunk would help — the batch is
    // physically undeliverable as signed, which is a validation failure about its content.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const seen: string[] = [];
    const app = new Hono();
    registerBatch(app, { store, onRejected: (line) => seen.push(line) });
    const { batchId } = (await (
      await post(app, "/stoachain/batch", { chainId: 0 })
    ).json()) as { batchId: string };
    await post(app, `/stoachain/batch/${batchId}/append`, {
      cmds: Array.from({ length: 1000 }, () => legExpiringIn(600)),
    });

    const res = await post(app, `/stoachain/batch/${batchId}/finalize`, { totalExpected: 1000 });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string; error: string };
    expect(body.code).toBe("pythia_validation");
    expect(body.error).toContain("1000"); // legs in this batch
    expect(body.error).toContain("2041"); // seconds of drain required
    expect(body.error).toContain(String(NOW_SECONDS + 600)); // the deadline it misses
    expect(body.error).toContain("1441"); // by how much
    // Invisible refusals are the 2026-12-27 defect; this one must leave a trace too.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain(batchId);
    expect(seen[0]).toContain("400");
    // Remediable: the items are untouched and the batch is still open, so the caller can
    // re-sign with a longer TTL or deliver it as smaller waves.
    const status = (await (await app.request(`/stoachain/batch/${batchId}`)).json()) as BatchStatus;
    expect(status.finalized).toBe(false);
    expect(status.total).toBeNull();
    expect(status.queued).toBe(1000);
  });

  it("finalizes the same batch once its legs carry a deliverable TTL", async () => {
    // The control: identical size and route, a 48 h TTL, accepted — so the 400 above is
    // about feasibility, not about a thousand legs being too many.
    const store = new BatchStore({ filePath: path(), now: () => NOW_MS });
    const app = appWith(store);
    const { batchId } = (await (
      await post(app, "/stoachain/batch", { chainId: 0 })
    ).json()) as { batchId: string };
    await post(app, `/stoachain/batch/${batchId}/append`, {
      cmds: Array.from({ length: 1000 }, () => legExpiringIn(172_800)),
    });

    const res = await post(app, `/stoachain/batch/${batchId}/finalize`, { totalExpected: 1000 });

    expect(res.status).toBe(200);
    expect((await res.json()) as { ok: boolean; total: number }).toEqual({ ok: true, total: 1000 });
  });

  it("keeps finalize's unknown-batch 404 and wrong-total 400 intact", async () => {
    const store = new BatchStore({ filePath: path() });
    const app = appWith(store);
    const { batchId } = (await (
      await post(app, "/stoachain/batch", { chainId: 0 })
    ).json()) as { batchId: string };
    await post(app, `/stoachain/batch/${batchId}/append`, { cmds: [{ cmd: "a" }] });

    expect((await post(app, "/stoachain/batch/nope/finalize", { totalExpected: 1 })).status).toBe(404);
    expect(
      (await post(app, `/stoachain/batch/${batchId}/finalize`, { totalExpected: 9 })).status,
    ).toBe(400);
  });
});
