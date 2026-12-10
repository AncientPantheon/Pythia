import { Readable } from "node:stream";
import type { Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { stream } from "hono/streaming";
import { ZipArchive } from "archiver";
import {
  cancelExecuteBatch,
  commitChainedCronoton,
  commitCodexCronoton,
  deleteCodexCronoton,
  editCodexCronoton,
  executeNow,
  fetchFires,
  fetchRunLegs,
  fetchRuns,
  fetchSigners,
  getCodexCronoton,
  getExecuteBatch,
  json,
  listCodexCronotons,
  listResolvers,
  pauseCodexCronoton,
  recoverFire,
  resumeCodexCronoton,
  simulateChain,
  simulateCodexTx,
  simulateStep,
  startExecuteBatch,
  triggerCronoton,
} from "@ancientpantheon/khronoton-core/handlers";
import type {
  AuthSeam,
  Handler,
  HandlerContext,
  HandlerRequest,
  HandlerResponse,
} from "@ancientpantheon/khronoton-core/handlers";
import { createAdminGate } from "../../admin/routes.js";
import type { OidcConfig } from "../../admin/oidcConfig.js";
import type { CodexStore } from "../codexStore.js";
import {
  findCodexCronotonIdByServerResolver,
  getCodexCronoton as storeGetCronoton,
  deleteCodexCronoton as storeDeleteCronoton,
  insertStep,
  listCodexCronotons as storeListCodexCronotons,
} from "@ancientpantheon/khronoton-core/server";
import type { SimulateChainInput, SimulateChainHooks } from "@ancientpantheon/khronoton-core/server";
import { getKhronotonContext } from "./context.js";
import { projectCronotonToChainJson } from "./chainJsonProjection.js";
import { createPythiaSignerSource } from "./keyResolver.js";
import { enforceEventedScheduleless, commitServerResolver } from "./eventedResolvers.js";

/**
 * The ancient-gated Khronoton admin surface — the server side of the scheduled-
 * signing UI. ONE catch-all under `/admin/khronoton` adapts Hono requests onto the
 * package's sixteen framework-agnostic handlers (`/handlers`), sharing the same
 * engine context (db + sealed-codex resolver + chain runtime) as the tick loop.
 *
 * Keyed: registered from the composition root (index.ts), lives under
 * `src/automaton/`, so the keyless client request path never reaches it.
 *
 * Auth: every route — read and mutate — sits behind the `ancient` session gate
 * (createAdminGate) enforced by Hono BEFORE dispatch. The package AuthSeam then
 * only arbitrates the mutation confirm bit: `requireConfirm` demands the
 * `x-khronoton-confirmed: 1` header the UI sends after its confirm gate resolves
 * (a missing confirm → 401 `admin_confirm_required`, which the client turns into
 * one re-prompt + retry). Read handlers ride the always-pass read gate.
 *
 * Route contract (segments under /admin/khronoton), mirroring the package:
 *   GET    /                          list          PATCH  /:id          edit
 *   POST   /                          commit        PATCH  /:id/pause    pause
 *   GET    /signers                   signers       PATCH  /:id/resume   resume
 *   GET    /resolvers                 resolver roster ({name,kind,evented}, 0.7.0+)
 *   POST   /simulate                  simulate      DELETE /:id          delete
 *   GET    /:id                       get           POST   /:id/execute  execute-now
 *   GET    /:id/fires                 fires         POST   /:id/trigger  trigger
 *   POST   /:id/fires/:fireId/recover recover
 *   POST   /:id/execute-batch  start  GET/DELETE /:id/execute-batch  poll/stop
 *
 * Chained additions (docs/work/khronoton-ui-chained-migration):
 *   POST   /chained                   commit-chain  POST /:id/chained      update-chain (local)
 *   POST   /chain-simulate            simulate-chain
 *   POST   /chain-simulate-stream     NDJSON streaming simulate (hand-rolled, no package handler)
 *   POST   /:id/steps/:index/simulate simulate-step
 *   GET    /:id/runs                  fetch-runs    GET  /:id/runs/:runId  fetch-run-legs
 *   GET    /:id/chain-json            the canonical chain-JSON projection (T1)
 *   GET    /export-all                streams a ZIP of every cronoton's chain-JSON
 */

/** The confirm signal the UI's fetch adapter sends after its confirm gate resolves. */
const CONFIRMED_HEADER = "x-khronoton-confirmed";
const PREFIX = "/admin/khronoton";

type RouteMatch = { handler: Handler; params: Record<string, string> };

/**
 * Narrow helper: true when a chained-edit body reduces to exactly one plain
 * single-tx step — no single-tx-first variant, no planner, a non-empty
 * `pactCode` — mirroring the Hub's own `bodyIsSingleTx` branch
 * (`pages/api/admin/codex-cronotons/[id]/chained.ts`, read as reference). Such
 * a body is written back through the EXISTING classic `editCodexCronoton` path
 * rather than ever becoming a step-only chain (which would never fire with the
 * chained engine off).
 */
function bodyReducesToSingleTx(body: Record<string, unknown>): boolean {
  const steps = body.steps;
  if (!Array.isArray(steps) || steps.length !== 1) return false;
  const s0 = steps[0] as Record<string, unknown>;
  return (
    s0.mode === "single" &&
    !body.singleTxFirst &&
    !s0.plannerName &&
    typeof s0.pactCode === "string" &&
    s0.pactCode.trim() !== ""
  );
}

/** Adapt a chain-commit-shaped step (plus the body's own name/description/
 *  schedule) into the classic edit-patch body `editCodexCronoton` already
 *  expects (`{name?,description?,envelope?,schedule?}`) — never duplicating
 *  that handler's own patch logic, only reshaping the wire body onto it. */
function singleTxEditBody(body: Record<string, unknown>, step: Record<string, unknown>): Record<string, unknown> {
  const edit: Record<string, unknown> = {
    envelope: {
      pactCode: step.pactCode,
      config: step.config,
      payload: step.payload,
      gasPayer: step.gasPayer,
      signers: step.signers,
      serverResolver: body.serverResolver,
    },
  };
  if (body.name !== undefined) edit.name = body.name;
  if (body.description !== undefined) edit.description = body.description;
  if (body.schedule !== undefined) edit.schedule = body.schedule;
  return edit;
}

/**
 * `POST /:id/chained` — in-place edit of a chained (or single-tx) cronoton:
 * the parent row + schedule + every step row, replaced atomically. Mirrors
 * the Hub's own `pages/api/admin/codex-cronotons/[id]/chained.ts` (read as
 * reference, not copied): a body that reduces to one plain single-tx step is
 * delegated to the EXISTING classic `editCodexCronoton` path — the same
 * single-tx update path `PATCH /:id` already uses — never duplicated here.
 * Any real multi-step/planner/single-tx-first body replaces the step rows
 * wholesale (delete-then-reinsert; the package's `Database` seam has no
 * ambient transaction, mirroring `commitChainedCronoton`'s own non-atomic
 * contract) and, when `singleTxFirst` accompanies it, pushes the parent row's
 * own single-tx-first/schedule fields through that same classic edit path.
 * Returns the `ChainCommitView` shape `commitChainedCronoton` returns.
 */
async function updateChain(ctx: HandlerContext, id: string, req: HandlerRequest): Promise<HandlerResponse> {
  const body = req.body;
  if (!body || typeof body !== "object") {
    return json(400, { error: "request body must be a chain commit object" });
  }
  const b = body as Record<string, unknown>;
  const steps = Array.isArray(b.steps) ? (b.steps as Record<string, unknown>[]) : [];

  if (bodyReducesToSingleTx(b)) {
    const editRes = await editCodexCronoton(ctx, { ...req, params: { id }, body: singleTxEditBody(b, steps[0]) });
    if (editRes.status >= 400) return editRes;
    const nextFireAt = (editRes.body as { nextFireAt?: string | null }).nextFireAt ?? null;
    return json(200, { ok: true, codexCronotonId: id, nextFireAt, stepIds: [] });
  }

  // A real multi-step/planner/single-tx-first body mutates — same confirm
  // gate the package's own `withConfirm` enforces for every mutating handler
  // (the raw step replace below bypasses the package entirely, so it must be
  // gated here instead of inheriting it from a handler call).
  const gate = await ctx.auth.requireConfirm(req);
  if (!gate.ok) return gate.response;

  ctx.db.prepare("DELETE FROM codex_cronoton_steps WHERE codex_cronoton_id = ?").run(id);
  const stepIds = steps.map((step, index) =>
    insertStep(
      {
        codexCronotonId: id,
        stepIndex: index,
        mode: step.mode === "planner" ? "planner" : "single",
        pactCode: step.pactCode as string | undefined,
        config: step.config,
        payload: step.payload,
        gasPayer: step.gasPayer,
        signers: step.signers,
        plannerName: step.plannerName as string | undefined,
        plannerParams: step.plannerParams,
        idempotent: step.idempotent as boolean | undefined,
        yieldAs: step.yieldAs as string | undefined,
      },
      { db: ctx.db },
    ),
  );

  let nextFireAt: string | null = null;
  if (b.singleTxFirst && typeof b.singleTxFirst === "object") {
    const singleTxFirst = b.singleTxFirst as Record<string, unknown>;
    const editBody: Record<string, unknown> = {
      envelope: {
        pactCode: singleTxFirst.pactCode,
        config: singleTxFirst.config,
        payload: singleTxFirst.payload,
        gasPayer: singleTxFirst.gasPayer,
        signers: singleTxFirst.signers,
      },
    };
    if (b.name !== undefined) editBody.name = b.name;
    if (b.description !== undefined) editBody.description = b.description;
    if (b.schedule !== undefined) editBody.schedule = b.schedule;
    const editRes = await editCodexCronoton(ctx, { ...req, params: { id }, body: editBody });
    if (editRes.status >= 400) return editRes;
    nextFireAt = (editRes.body as { nextFireAt?: string | null }).nextFireAt ?? null;
  }

  return json(200, { ok: true, codexCronotonId: id, nextFireAt, stepIds });
}

/** `GET /:id/chain-json` — the canonical chain-JSON projection (T1's
 *  `projectCronotonToChainJson`): a 1-step projection for a single-tx row, the
 *  real step rail for a chained one. 404 `{error:"not found"}` on no row. */
async function chainJsonHandler(ctx: HandlerContext, req: HandlerRequest): Promise<HandlerResponse> {
  const id = req.params?.id ?? "";
  const projection = await projectCronotonToChainJson(id, { db: ctx.db });
  if (!projection) return json(404, { error: "not found" });
  return json(200, { ok: true, document: projection.document, isChained: projection.isChained });
}

function match(method: string, seg: string[]): RouteMatch | null {
  if (seg.length === 0) {
    if (method === "GET") return { handler: listCodexCronotons, params: {} };
    if (method === "POST") return { handler: commitCodexCronoton, params: {} };
    return null;
  }
  if (seg.length === 1) {
    if (seg[0] === "signers" && method === "GET") return { handler: fetchSigners, params: {} };
    // The server-authoritative resolver roster ({ name, kind, evented }) — the source
    // for showing which server resolvers exist and (cross-referenced with the cronoton
    // list) which are consumed. New in khronoton-core 0.7.0.
    if (seg[0] === "resolvers" && method === "GET") return { handler: listResolvers, params: {} };
    if (seg[0] === "simulate" && method === "POST") return { handler: simulateCodexTx, params: {} };
    if (seg[0] === "chained" && method === "POST") return { handler: commitChainedCronoton, params: {} };
    if (seg[0] === "chain-simulate" && method === "POST") return { handler: simulateChain, params: {} };
    const params = { id: seg[0] };
    if (method === "GET") return { handler: getCodexCronoton, params };
    if (method === "PATCH") return { handler: editCodexCronoton, params };
    if (method === "DELETE") return { handler: deleteCodexCronoton, params };
    return null;
  }
  if (seg.length === 2) {
    const params = { id: seg[0] };
    const tail = seg[1];
    if (tail === "fires" && method === "GET") return { handler: fetchFires, params };
    if (tail === "pause" && method === "PATCH") return { handler: pauseCodexCronoton, params };
    if (tail === "resume" && method === "PATCH") return { handler: resumeCodexCronoton, params };
    if (tail === "execute" && method === "POST") return { handler: executeNow, params };
    if (tail === "trigger" && method === "POST") return { handler: triggerCronoton, params };
    if (tail === "chained" && method === "POST") {
      return { handler: (ctx, req) => updateChain(ctx, params.id, req), params };
    }
    if (tail === "chain-json" && method === "GET") return { handler: chainJsonHandler, params };
    if (tail === "runs" && method === "GET") return { handler: fetchRuns, params };
    if (tail === "execute-batch") {
      if (method === "POST") return { handler: startExecuteBatch, params };
      if (method === "GET") return { handler: getExecuteBatch, params };
      if (method === "DELETE") return { handler: cancelExecuteBatch, params };
    }
    return null;
  }
  if (seg.length === 3 && seg[1] === "runs" && method === "GET") {
    return { handler: fetchRunLegs, params: { id: seg[0], runId: seg[2] } };
  }
  if (seg.length === 4 && seg[1] === "fires" && seg[3] === "recover" && method === "POST") {
    return { handler: recoverFire, params: { id: seg[0], fireId: seg[2] } };
  }
  if (seg.length === 4 && seg[1] === "steps" && seg[3] === "simulate" && method === "POST") {
    return { handler: simulateStep, params: { id: seg[0], index: seg[2] } };
  }
  return null;
}

/** Confirm-bit-only seam — the ancient session gate already ran in Hono middleware. */
function ancientAuthSeam(identity: { id?: string; email?: string }): AuthSeam {
  return {
    requireRead: () => ({ ok: true, identity }),
    requireConfirm: (req: HandlerRequest) =>
      req.confirmed === true
        ? { ok: true, identity }
        : { ok: false, response: { status: 401, body: { error: "admin_confirm_required" } } },
  };
}

export function registerKhronotonAdmin(app: Hono, cfg: OidcConfig, codex: CodexStore): void {
  const gate = createAdminGate(cfg);
  const signers = createPythiaSignerSource(codex);

  const dispatch = async (c: Context): Promise<Response> => {
    c.header("cache-control", "no-store");

    // Segments under the prefix (Hono gives the full matched path on c.req.path).
    const rest = c.req.path.slice(PREFIX.length).replace(/^\/+/, "");
    const seg = rest.length ? rest.split("/").filter(Boolean) : [];
    const method = c.req.method;
    const matched = match(method, seg);
    if (!matched) return c.json({ error: "not found" }, 404);

    let body: unknown;
    if (method !== "GET") body = await c.req.json().catch(() => undefined);

    // EVENT-DRIVEN resolvers are scheduleless by construction: picking one (e.g.
    // `dual-link-activate`, fired by the link event) turns scheduling OFF. Enforce
    // it on COMMIT (POST /) — force externalFireable so the row is stored with
    // next_fire_at = NULL and the tick's due-query skips it. The system knowing the
    // resolver is evented is what disables the scheduler, exactly as intended.
    if (method === "POST" && seg.length === 0) body = enforceEventedScheduleless(body);

    const q: Record<string, string | string[]> = {};
    for (const [k, values] of Object.entries(c.req.queries())) {
      q[k] = values.length === 1 ? values[0] : values;
    }

    const session = c.get("adminSession") as { sub?: string; name?: string } | undefined;
    const handlerRequest: HandlerRequest = {
      params: matched.params,
      query: q,
      body,
      confirmed: c.req.header(CONFIRMED_HEADER) === "1",
    };

    let engine: Awaited<ReturnType<typeof getKhronotonContext>>;
    try {
      engine = await getKhronotonContext(codex);
    } catch {
      return c.json({ error: "khronoton engine unavailable — is PYTHIA_MASTER_KEY set?" }, 503);
    }

    // ONE resolver ↔ ONE cronoton. A server-resolver name may bind exactly one
    // cronoton: the fire lookup (findCodexCronotonIdByServerResolver) keys off the
    // name and returns the most-recent match, so a second cronoton on the same
    // resolver silently shadows the first (the wrong template fires). Reject a
    // COMMIT that reuses an already-bound resolver — delete the existing one first.
    if (method === "POST" && seg.length === 0) {
      const resolverName = commitServerResolver(body);
      if (resolverName && findCodexCronotonIdByServerResolver(resolverName, { db: engine.db })) {
        return c.json(
          {
            error:
              `a cronoton is already bound to server resolver "${resolverName}" — a server resolver ` +
              "may bind only one cronoton; delete the existing one before creating another",
          },
          409,
        );
      }
    }

    const handlerContext: HandlerContext = {
      db: engine.db,
      runtime: engine.runtime,
      resolver: engine.resolver,
      resolveFireMode: engine.resolveFireMode,
      onAudit: engine.onAudit,
      config: engine.config,
      auth: ancientAuthSeam({ id: session?.sub, email: session?.name }),
      signers,
    };

    // The execution routes (simulate / execute / trigger) follow khronoton-core's
    // own "HTTP 200 even on failure, the error rides in the body" convention
    // (REQ-H04); the UI's fetch adapter treats ANY non-2xx from them as an opaque
    // transport failure and renders a misleading "Simulation failed — network
    // error." with the real reason nowhere visible. So for these routes we make
    // sure the real error always reaches the UI in a 200 body — covering BOTH
    // failure shapes: a handler that THROWS (caught below), and — critically —
    // one that CATCHES its own throw and RETURNS a structured 5xx (khronoton-
    // core's `withConfirm` → `mapStoreError` does exactly this for a simulate's
    // internal chain/build/codex failure, so the throw never escapes the handler
    // and the catch below never sees it). Both are logged server-side too.
    const isExecutionRoute =
      method === "POST" &&
      (seg[0] === "simulate" ||
        seg[0] === "chain-simulate" ||
        (seg.length === 2 && (seg[1] === "execute" || seg[1] === "trigger")) ||
        (seg.length === 4 && seg[1] === "steps" && seg[3] === "simulate"));

    let res: Awaited<ReturnType<Handler>>;
    try {
      res = await matched.handler(handlerContext, handlerRequest);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[khronoton] handler ${method} /${seg.join("/")} threw:`, err);
      if (isExecutionRoute) return c.json({ ok: false, error: message }, 200);
      return c.json({ error: message }, 500);
    }

    if (isExecutionRoute && res.status >= 500) {
      const body = res.body as { error?: unknown } | undefined;
      const message = typeof body?.error === "string" ? body.error : `HTTP ${res.status}`;
      console.error(`[khronoton] handler ${method} /${seg.join("/")} → ${res.status}: ${message}`);
      return c.json({ ok: false, error: message }, 200);
    }

    // Hono's status arg is a union of literal codes; the handler's number is any HTTP status.
    return c.json(res.body, res.status as ContentfulStatusCode);
  };

  // OVERRIDE DELETE — the escape hatch for a SYSTEM (server-resolver) cronoton, which
  // khronoton-core's normal delete refuses ("pause, don't delete"). Needed to clean up
  // a wrong/duplicate system cronoton (a server resolver binds only one — a leftover
  // can't otherwise be removed). Bypasses the protection by calling the STORE delete
  // directly. Ancient-gated + confirm-required + audited. Registered BEFORE the
  // catch-all so it wins the route match. Deleting the automaton's sole template
  // stops activation until it's recreated — deliberate, hence the confirm.
  app.post(`${PREFIX}/:id/force-delete`, gate, async (c: Context) => {
    c.header("cache-control", "no-store");
    const id = c.req.param("id");
    if (!id) return c.json({ error: "cronoton id is required" }, 400);
    if (c.req.header(CONFIRMED_HEADER) !== "1") {
      return c.json({ error: "admin_confirm_required" }, 401);
    }
    let engine: Awaited<ReturnType<typeof getKhronotonContext>>;
    try {
      engine = await getKhronotonContext(codex);
    } catch {
      return c.json({ error: "khronoton engine unavailable — is PYTHIA_MASTER_KEY set?" }, 503);
    }
    const row = storeGetCronoton(id, { db: engine.db });
    if (!row) return c.json({ error: "not found" }, 404);
    storeDeleteCronoton(id, { db: engine.db });
    const session = c.get("adminSession") as { sub?: string; name?: string } | undefined;
    await engine.onAudit?.({
      action: "codex_cronoton.force_delete",
      result: "ok",
      targetKind: "codex_cronoton",
      targetId: id,
      detail: {
        serverResolver: row.server_resolver ?? null,
        actor: session?.name ?? session?.sub ?? "ancient",
      },
    });
    return c.json({ ok: true, forced: true }, 200);
  });

  // STREAMING whole-chain simulate — no package `/handlers` entry covers this
  // (only the one-shot `simulateChain` does), so it is hand-rolled directly
  // against `/server`'s `simulateChainBody` (dynamically imported — the only
  // caller in this module that needs it). Mirrors `routes/adminDeploy.ts`'s own
  // SSE route for the low-level Hono streaming mechanism (`hono/streaming`'s
  // `stream()` helper, headers set via `c.header` BEFORE the stream starts —
  // same ordering constraint `streamSSE` itself follows internally), just
  // NDJSON framing (one `{t:"..."}\n` line per hook event) instead of SSE
  // `data:` framing. Confirm-gated like the one-shot `simulateChain` (a dry
  // run still signs + costs a real node read). Registered BEFORE the
  // catch-all so it wins the route match.
  app.post(`${PREFIX}/chain-simulate-stream`, gate, async (c: Context) => {
    c.header("cache-control", "no-store");
    if (c.req.header(CONFIRMED_HEADER) !== "1") {
      return c.json({ error: "admin_confirm_required" }, 401);
    }
    const body = await c.req.json().catch(() => undefined);
    if (!body || typeof body !== "object") {
      return c.json({ error: "request body must be a chain simulate object" }, 400);
    }
    const b = body as Record<string, unknown>;
    const input: SimulateChainInput = {
      singleTxFirst: b.singleTxFirst as SimulateChainInput["singleTxFirst"],
      steps: Array.isArray(b.steps) ? (b.steps as SimulateChainInput["steps"]) : [],
    };

    let engine: Awaited<ReturnType<typeof getKhronotonContext>>;
    try {
      engine = await getKhronotonContext(codex);
    } catch {
      return c.json({ error: "khronoton engine unavailable — is PYTHIA_MASTER_KEY set?" }, 503);
    }

    const { simulateChainBody } = await import("@ancientpantheon/khronoton-core/server");
    c.header("content-type", "application/x-ndjson");
    return stream(c, async (streamApi) => {
      const line = (event: Record<string, unknown>) => streamApi.writeln(JSON.stringify(event));
      const hooks: SimulateChainHooks = {
        onStart: (info) => void line({ t: "start", ...info }),
        onSingleTx: (singleTx) => void line({ t: "singleTx", singleTx }),
        onLeg: (p) => void line({ t: "leg", ...p }),
        onStepStart: (p) => void line({ t: "stepStart", ...p }),
        onStep: (step, p) => void line({ t: "step", step, ...p }),
      };
      const view = await simulateChainBody(
        input,
        { runtime: engine.runtime, resolver: engine.resolver, config: engine.config },
        hooks,
      );
      await line({ t: "result", view });
    });
  });

  // DOWNLOAD-ALL ZIP — one `<cronoton-id>.json` chain-JSON projection per row,
  // streamed out via `archiver` (added as a new dependency — Node ships no
  // ZIP writer; see design.md's "Download-all ZIP" section). Read-only: never
  // parses an untrusted zip back in. Registered BEFORE the catch-all so it
  // wins the route match (same precedent as `/:id/force-delete` above).
  app.get(`${PREFIX}/export-all`, gate, async (c: Context) => {
    c.header("cache-control", "no-store");
    let engine: Awaited<ReturnType<typeof getKhronotonContext>>;
    try {
      engine = await getKhronotonContext(codex);
    } catch {
      return c.json({ error: "khronoton engine unavailable — is PYTHIA_MASTER_KEY set?" }, 503);
    }
    const rows = storeListCodexCronotons({ limit: 200 }, { db: engine.db });
    const archive = new ZipArchive({ zlib: { level: 9 } });
    archive.on("error", (zipErr) => console.error("[khronoton] export-all archive error:", zipErr));
    // Fire-and-forget: `archive` is a Transform stream — `append`/`finalize`
    // queue writes onto its readable side, which `Readable.toWeb` below
    // drains as the response body streams out, so this does not need (and
    // must not) block the response on completion.
    void (async () => {
      for (const row of rows) {
        const projection = await projectCronotonToChainJson(row.id, { db: engine.db });
        if (!projection) continue;
        archive.append(JSON.stringify(projection.document, null, 2), { name: `${row.id}.json` });
      }
      await archive.finalize();
    })();

    const filename = `khronoton-export-${new Date().toISOString().slice(0, 10)}.zip`;
    c.header("content-type", "application/zip");
    c.header("content-disposition", `attachment; filename="${filename}"`);
    return c.newResponse(Readable.toWeb(archive));
  });

  app.all(PREFIX, gate, dispatch);
  app.all(`${PREFIX}/*`, gate, dispatch);
}
