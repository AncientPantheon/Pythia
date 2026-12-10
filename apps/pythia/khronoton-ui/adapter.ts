/**
 * createKhronotonAdapter — Pythia's client-side {@link KhronotonAdapter} for
 * the packaged `@ancientpantheon/khronoton-core/ui` screens (the
 * `ChainedBuilder` is the first consumer, wired in a later task).
 *
 * The package ships a ready `createFetchAdapter(baseUrl)` whose 16 required
 * methods already map 1:1 onto Pythia's existing `/admin/khronoton/*` routes.
 * This module takes that base adapter and adds the 6 OPTIONAL chained methods
 * the package defines but `createFetchAdapter` does not implement —
 * `commitChain`/`updateChain`/`simulateChain`/`simulateChainStream`/
 * `listRuns`/`listRunLegs` (`resolvers` is already covered by the base
 * adapter via the existing `GET /admin/khronoton/resolvers` route). It also
 * wraps the base adapter's `.list` with the `pact_code ?? ""` default
 * `KhronotonApp.tsx` used to apply inline — see the comment on `list` below
 * for why that workaround exists and must not be dropped.
 *
 * Adapted from the Hub's own reference implementation
 * (`lib/codex-cronoton/khronoton-adapter.ts`), with two deliberate
 * differences: the base path is `/admin/khronoton`, and every request uses
 * `credentials: "same-origin"` rather than the Hub's `"include"` — Pythia's
 * admin session cookie is first-party, matching the `fetch("/api/me")` call
 * already in `KhronotonApp.tsx`.
 *
 * The confirm signal rides as the package's `CONFIRMED_HEADER` on a retried
 * request, exactly like the base adapter's own mutating methods; Pythia's
 * `ancientAuthSeam` reads that header back into `req.confirmed`.
 */
import {
  createFetchAdapter,
  CONFIRMED_HEADER,
  parseFetchResponse,
  type ConfirmOpts,
  type KhronotonAdapter,
} from "@ancientpantheon/khronoton-core/provider";
import type {
  ChainCommitBody,
  ChainCommitView,
  ChainSimulateView,
} from "@ancientpantheon/khronoton-core/handlers";

/** Pythia's Khronoton admin API base — the same routes the base adapter calls. */
const BASE = "/admin/khronoton";

/**
 * A `POST` that carries the fresh-confirm header when the provider's gate says
 * a confirm accompanied the call, and parses the response through the
 * package's own status map (2xx → body; 401 `admin_confirm_required` →
 * `NeedsConfirmError`; else `Error`) — the identical error contract the base
 * fetch adapter's own mutating methods use.
 */
async function postGated<T>(path: string, body: unknown, confirm?: ConfirmOpts): Promise<T> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (confirm?.confirmed === true) headers[CONFIRMED_HEADER] = "1";
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers,
    credentials: "same-origin",
    body: JSON.stringify(body),
  });
  return parseFetchResponse<T>(res);
}

/** A credentialed `GET` + the package status map — for the read-only run-history methods. */
async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(`${BASE}${path}`, { credentials: "same-origin" });
  return parseFetchResponse<T>(res);
}

// Derive the run-history view + streaming-hook shapes from the adapter
// interface itself rather than importing server-only types directly, so this
// client module stays pinned to whatever the installed package's own
// KhronotonAdapter seam actually declares.
type RunsView = Awaited<ReturnType<NonNullable<KhronotonAdapter["listRuns"]>>>;
type RunLegsView = Awaited<ReturnType<NonNullable<KhronotonAdapter["listRunLegs"]>>>;
type SimStreamHooks = Parameters<NonNullable<KhronotonAdapter["simulateChainStream"]>>[1];
type OnSingleTxArg = Parameters<NonNullable<SimStreamHooks["onSingleTx"]>>[0];
type OnStepArg = Parameters<NonNullable<SimStreamHooks["onStep"]>>[0];

/** Build Pythia's full adapter: the reference fetch adapter + the chained methods. */
export function createKhronotonAdapter(): KhronotonAdapter {
  const base = createFetchAdapter(BASE);
  return {
    ...base,
    // WORKAROUND for a khronoton-core 0.6.0 crash (Pythia's deploy auto-adopts
    // @latest): the cronoton LIST projection (`listCodexCronotons`) returns only
    // id/name/schedule_mode/status/next_fire_at/last_fire_at/created_at/
    // modified_at/created_by — it OMITS `pact_code` — yet the package's own
    // <CronotonList> renders `pactPreview(row.pact_code)`, which does
    // `pact_code.replace(/\s+/g, " ")` with no undefined guard. So the whole
    // Khronoton admin page white-screens ("Cannot read properties of undefined
    // (reading 'replace')") the moment the list has ≥1 cronoton. Pythia can't
    // patch the package's component, but it OWNS this adapter — so default
    // `pact_code` to "" on every list row (the preview then reads "(empty)"
    // instead of crashing). Forward-compatible: a fixed package that DOES return
    // pact_code keeps its real value via `?? `. Real fix tracked in
    // docs/HANDOFF-khronoton-cronotonlist-crash.md (khronoton-core 0.6.1).
    list: async (query?: Parameters<typeof base.list>[0]) => {
      const view = await base.list(query);
      return {
        ...view,
        codexCronotons: view.codexCronotons.map((r) => ({ ...r, pact_code: r.pact_code ?? "" })),
      };
    },
    commitChain(body: ChainCommitBody, opts?: ConfirmOpts): Promise<ChainCommitView> {
      return postGated<ChainCommitView>("/chained", body, opts);
    },
    updateChain(id: string, body: ChainCommitBody, opts?: ConfirmOpts): Promise<ChainCommitView> {
      // EDIT: the packaged ChainedBuilder calls this on Save when mounted with
      // an `editId`. In-place update of the chained cronoton at `id` (parent
      // single-tx variant + schedule + all steps replaced atomically,
      // server-side).
      return postGated<ChainCommitView>(`/${encodeURIComponent(id)}/chained`, body, opts);
    },
    simulateChain(body: ChainCommitBody, opts?: ConfirmOpts): Promise<ChainSimulateView> {
      // The whole-chain dry run needs only the steps + the optional single-tx
      // variant — the route builds the engine ctx itself.
      return postGated<ChainSimulateView>(
        "/chain-simulate",
        { steps: body.steps, singleTxFirst: body.singleTxFirst },
        opts,
      );
    },
    // STREAMING dry run: same final ChainSimulateView, but the server emits
    // NDJSON progress events (start / per-leg / per-step / result) that drive
    // the ChainedBuilder's live step cards. We read the stream and fan each
    // line out to the hooks the builder passed, resolving on the `result`
    // line.
    async simulateChainStream(
      body: ChainCommitBody,
      hooks: SimStreamHooks,
      opts?: ConfirmOpts,
    ): Promise<ChainSimulateView> {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (opts?.confirmed === true) headers[CONFIRMED_HEADER] = "1";
      const res = await fetch(`${BASE}/chain-simulate-stream`, {
        method: "POST",
        headers,
        credentials: "same-origin",
        body: JSON.stringify({ steps: body.steps, singleTxFirst: body.singleTxFirst }),
      });
      // Non-2xx (401 admin_confirm_required, 400 bad body, 405) → the
      // package's status map throws exactly as the one-shot path would, so
      // the builder's re-prompt/error handling is unchanged.
      if (!res.ok || !res.body) {
        return parseFetchResponse<ChainSimulateView>(res);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let final: ChainSimulateView | undefined;

      const handleLine = (line: string): void => {
        const s = line.trim();
        if (!s) return;
        let ev: Record<string, unknown>;
        try {
          ev = JSON.parse(s) as Record<string, unknown>;
        } catch {
          return; // ignore a torn / malformed line
        }
        switch (ev.t) {
          case "start":
            hooks.onStart?.({ stepTotal: Number(ev.stepTotal), hasSingleTx: Boolean(ev.hasSingleTx) });
            break;
          case "singleTx":
            hooks.onSingleTx?.(ev.singleTx as OnSingleTxArg);
            break;
          case "leg":
            hooks.onLeg?.({
              stepIndex: Number(ev.stepIndex),
              legDone: Number(ev.legDone),
              legTotal: Number(ev.legTotal),
            });
            break;
          case "stepStart":
            hooks.onStepStart?.({
              stepIndex: Number(ev.stepIndex),
              stepTotal: Number(ev.stepTotal),
              mode: ev.mode === "single" ? "single" : "planner",
            });
            break;
          case "step":
            hooks.onStep?.(ev.step as OnStepArg, {
              stepIndex: Number(ev.stepIndex),
              stepTotal: Number(ev.stepTotal),
            });
            break;
          case "result":
            final = ev.view as ChainSimulateView;
            break;
          default:
            break;
        }
      };

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          handleLine(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          nl = buf.indexOf("\n");
        }
      }
      if (buf) handleLine(buf);

      if (!final) throw new Error("chain-simulate stream ended without a result");
      return final;
    },
    // EDIT-mode "Run history". The builder only renders the block when both
    // of these are present, so implementing them turns it on.
    listRuns(id, query) {
      const qs = new URLSearchParams();
      if (query?.limit != null) qs.set("limit", String(query.limit));
      if (query?.offset != null) qs.set("offset", String(query.offset));
      const q = qs.toString();
      return getJson<RunsView>(`/${encodeURIComponent(id)}/runs${q ? `?${q}` : ""}`);
    },
    listRunLegs(id, runId) {
      return getJson<RunLegsView>(`/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}`);
    },
  };
}
