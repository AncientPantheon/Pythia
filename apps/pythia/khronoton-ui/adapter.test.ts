import { afterEach, describe, expect, it, vi } from "vitest";
import { createKhronotonAdapter } from "./adapter.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function ndjsonResponse(lines: string): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(lines));
      controller.close();
    },
  });
  return new Response(stream, { status: 200 });
}

describe("createKhronotonAdapter — chained methods", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Each of these checks the exact wire contract (method + URL) the backend
  // route table (T3) is built to match — a drift here would silently 404/405
  // at runtime since there's no compile-time link between the two.

  it("commitChain POSTs the body to /admin/khronoton/chained", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true, codexCronotonId: "c1" }));
    vi.stubGlobal("fetch", fetchMock);

    const adapter = createKhronotonAdapter();
    await adapter.commitChain!({ name: "n", steps: [] } as never);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/admin/khronoton/chained");
    expect(init.method).toBe("POST");
  });

  it("updateChain POSTs to /admin/khronoton/:id/chained", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true, codexCronotonId: "c1" }));
    vi.stubGlobal("fetch", fetchMock);

    const adapter = createKhronotonAdapter();
    await adapter.updateChain!("c1", { name: "n", steps: [] } as never);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/admin/khronoton/c1/chained");
    expect(init.method).toBe("POST");
  });

  it("simulateChain POSTs only { steps, singleTxFirst } to /admin/khronoton/chain-simulate", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true, steps: [] }));
    vi.stubGlobal("fetch", fetchMock);

    const adapter = createKhronotonAdapter();
    await adapter.simulateChain!({
      name: "n",
      serverResolver: "ignored-by-the-route",
      steps: [{ mode: "single", pactCode: "(+ 1 1)" }],
    } as never);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/admin/khronoton/chain-simulate");
    expect(init.method).toBe("POST");
    // The route only understands { steps, singleTxFirst } — forwarding the
    // whole ChainCommitBody (e.g. `serverResolver`) would be harmless but is
    // not the documented contract, so pin it down exactly.
    expect(JSON.parse(init.body as string)).toEqual({
      steps: [{ mode: "single", pactCode: "(+ 1 1)" }],
      singleTxFirst: undefined,
    });
  });

  it("listRuns GETs /admin/khronoton/:id/runs with only the query params that are set", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true, runs: [], total: 0, limit: 50, offset: 0 }));
    vi.stubGlobal("fetch", fetchMock);

    const adapter = createKhronotonAdapter();
    await adapter.listRuns!("c1", { limit: 10, offset: 20 });

    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/admin/khronoton/c1/runs?limit=10&offset=20");
  });

  it("listRuns omits unset query params rather than sending them empty", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true, runs: [], total: 0, limit: 50, offset: 0 }));
    vi.stubGlobal("fetch", fetchMock);

    const adapter = createKhronotonAdapter();
    await adapter.listRuns!("c1");

    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/admin/khronoton/c1/runs");
  });

  it("listRunLegs GETs /admin/khronoton/:id/runs/:runId", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true, legs: [], yields: {} }));
    vi.stubGlobal("fetch", fetchMock);

    const adapter = createKhronotonAdapter();
    await adapter.listRunLegs!("c1", "run-9");

    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/admin/khronoton/c1/runs/run-9");
  });

  it("simulateChainStream dispatches NDJSON lines to hooks and resolves with the result view", async () => {
    const fetchMock = vi.fn(async () =>
      ndjsonResponse(
        '{"t":"start","stepTotal":1,"hasSingleTx":false}\n' +
          '{"t":"result","view":{"ok":true,"steps":[]}}\n',
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const onStart = vi.fn();
    const adapter = createKhronotonAdapter();
    const view = await adapter.simulateChainStream!(
      { name: "n", steps: [] } as never,
      { onStart },
    );

    // onStart firing exactly once with the decoded payload is what proves the
    // NDJSON line-splitter dispatched the "start" event rather than, say,
    // silently dropping it or firing on every chunk boundary.
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onStart).toHaveBeenCalledWith({ stepTotal: 1, hasSingleTx: false });
    expect(view).toEqual({ ok: true, steps: [] });
  });

  it("list defaults a missing pact_code to \"\" so the package's <CronotonList> doesn't crash", async () => {
    // Regression guard for the khronoton-core 0.6.0 crash documented on the
    // base adapter's `.list` override this wraps: `listCodexCronotons` omits
    // `pact_code` from the list projection, but the package's own
    // `<CronotonList>` does `row.pact_code.replace(...)` with no undefined
    // guard — a row missing `pact_code` must still come back with a string.
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        ok: true,
        codexCronotons: [{ id: "c1", name: "n" }],
        total: 1,
        limit: 50,
        offset: 0,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const adapter = createKhronotonAdapter();
    const view = await adapter.list();

    expect(view.codexCronotons[0]).toMatchObject({ id: "c1", pact_code: "" });
  });

  it("list preserves a real pact_code rather than overwriting it", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        ok: true,
        codexCronotons: [{ id: "c1", name: "n", pact_code: "(+ 1 1)" }],
        total: 1,
        limit: 50,
        offset: 0,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const adapter = createKhronotonAdapter();
    const view = await adapter.list();

    expect(view.codexCronotons[0]).toMatchObject({ pact_code: "(+ 1 1)" });
  });

  it("simulateChainStream rejects when the stream ends without a result line", async () => {
    // A truncated/aborted stream must surface as a rejection, not resolve with
    // `undefined` — a caller awaiting this promise would otherwise treat a
    // broken dry run as a successful one with no steps.
    const fetchMock = vi.fn(async () =>
      ndjsonResponse('{"t":"start","stepTotal":1,"hasSingleTx":false}\n'),
    );
    vi.stubGlobal("fetch", fetchMock);

    const adapter = createKhronotonAdapter();
    await expect(
      adapter.simulateChainStream!({ name: "n", steps: [] } as never, {}),
    ).rejects.toThrow(/result/i);
  });
});
