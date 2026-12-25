import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerBatch } from "./batch.js";
import { BatchStore, type BatchStatus } from "../broadcast/batchStore.js";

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

    const huge = "x".repeat(2 * 1024 * 1024);
    const res = await post(app, `/stoachain/batch/${batchId}/append`, {
      cmds: [{ cmd: huge }],
    });

    expect(res.status).toBe(413);
  });
});
