## Wave 1

- [x] T1: Chain-JSON projection module — done when: `apps/pythia/src/automaton/khronoton/chainJsonProjection.ts`
      exports `projectCronotonToChainJson(id: string, opts?: { db?: Database }): Promise<{ document: Record<string, unknown>; isChained: boolean } | null>`
      (`Database` imported from `@ancientpantheon/khronoton-core/server`, defaulting to
      `getKhronotonDb()` from `./db.js` when `opts.db` is omitted). Mirrors the Hub's two-tier
      projection (`lib/codex-cronoton/chain-json-projection.ts` +
      `lib/codex-cronoton/detail-to-chain-json.ts`, read as reference, not copied — field names
      differ since this reads the package's OWN row shape via `getCodexCronoton`/
      `listStepsForCronoton` from `/server`, not a Hub-specific DAO):
      - No step rows (`listStepsForCronoton(id, { db }).length === 0`) → `isChained: false`,
        `document` is the 1-step projection: `{ name, description?, schedule|externalFireable,
        serverResolver?, steps: [{ mode: "single", pactCode?, config, payload?, gasPayer,
        signers? }] }` built directly from the parent row's own fields (`pact_code`,
        `config_json`, `payload_json`, `gas_payer_json`, `signers_json`, `schedule_mode`,
        `schedule_config_json`, `server_resolver`, `external_fireable`), JSON-parsed.
      - ≥1 step row → `isChained: true`, `document.steps` built from the real step rows (mode,
        yieldAs, pactCode or plannerName/plannerParams, config, payload, gasPayer, signers,
        idempotent — each JSON-parsed from its `_json` column), plus `document.singleTxFirst`
        populated from the parent row IFF its `pact_code` is non-empty.
      - Returns `null` when `getCodexCronoton(id, { db })` finds no row.
      `apps/pythia/src/automaton/khronoton/chainJsonProjection.test.ts` covers: a single-tx
      cronoton (seeded via the real `commitCodexCronoton` store call against a tmp sqlite db)
      projects to `isChained:false` with the exact 1-step shape above; a cronoton with 2 step
      rows (seeded via `insertStep`) projects to `isChained:true` with both steps present in
      order; an unknown id returns `null`. Checkable: `docker run --rm -v "$PWD":/w -w /w
      node:22-alpine npx vitest run --passWithNoTests apps/pythia/src/automaton/khronoton/chainJsonProjection.test.ts`
      green.
  - files: `apps/pythia/src/automaton/khronoton/chainJsonProjection.ts`,
    `apps/pythia/src/automaton/khronoton/chainJsonProjection.test.ts`

- [x] T2: Extend the khronoton-ui adapter with the 6 chained methods — done when:
      `apps/pythia/khronoton-ui/adapter.ts` (new file) exports `createKhronotonAdapter(): KhronotonAdapter`
      — `createFetchAdapter("/admin/khronoton")` plus, copying
      `/home/ancientbox/ClaudeWS/StoaChain/_hub/AncientHoldings/lib/codex-cronoton/khronoton-adapter.ts`'s
      shape almost verbatim (adjust only the base path and drop the Hub's own confirm-session
      specifics — Pythia's existing `CONFIRMED_HEADER` handling is already identical):
      - `commitChain(body, opts)` → `POST /admin/khronoton/chained`
      - `updateChain(id, body, opts)` → `POST /admin/khronoton/${id}/chained`
      - `simulateChain(body, opts)` → `POST /admin/khronoton/chain-simulate` with
        `{ steps: body.steps, singleTxFirst: body.singleTxFirst }`
      - `simulateChainStream(body, hooks, opts)` → `POST /admin/khronoton/chain-simulate-stream`,
        reads the response body as NDJSON (one JSON object per `\n`-terminated line), dispatching
        `{t:"start"}` → `hooks.onStart`, `{t:"singleTx"}` → `hooks.onSingleTx`, `{t:"leg"}` →
        `hooks.onLeg`, `{t:"stepStart"}` → `hooks.onStepStart`, `{t:"step"}` → `hooks.onStep`,
        `{t:"result"}` → the resolved `ChainSimulateView` (throws if the stream ends with no
        `result` line) — byte-identical event names/shapes to `SimulateChainHooks` in
        `@ancientpantheon/khronoton-core/server`'s `chain-simulate.ts` (`onStart({stepTotal,
        hasSingleTx})`, `onSingleTx(outcome)`, `onLeg({stepIndex,legDone,legTotal})`,
        `onStepStart({stepIndex,stepTotal,mode})`, `onStep(outcome,{stepIndex,stepTotal})`) —
        **verify this against the type directly, do not rely on memory of it**.
      - `listRuns(id, query)` → `GET /admin/khronoton/${id}/runs?limit=&offset=`
      - `listRunLegs(id, runId)` → `GET /admin/khronoton/${id}/runs/${runId}`
      - `resolvers` is already correctly covered by the base `createFetchAdapter` (Pythia's
        classic `GET /admin/khronoton/resolvers` route already exists and works) — do not
        re-implement it.
      All methods route non-2xx through `parseFetchResponse` exactly like the base adapter (401
      `admin_confirm_required` → `NeedsConfirmError`), `credentials: "same-origin"` (matching
      the fetch calls already in `KhronotonApp.tsx`, not the Hub's `"include"` — Pythia's admin
      session cookie is first-party).
      `apps/pythia/khronoton-ui/adapter.test.ts` (new) covers: `commitChain`/`updateChain`/
      `simulateChain`/`listRuns`/`listRunLegs` each hit the expected method+URL (mock `global.fetch`);
      `simulateChainStream` fed a two-line NDJSON body (`{"t":"start",...}\n{"t":"result","view":{...}}\n`)
      calls `onStart` once and resolves with `view`; a stream ending without a `result` line rejects.
      `apps/pythia/vitest.config.ts`'s `test.include` gains `"khronoton-ui/**/*.test.ts"` (a sibling
      glob alongside the existing `src/**/*.test.ts/tests/**/*.test.ts` — this is the one place this
      plan adds UI-adjacent test coverage; the React components in later tasks are NOT unit-tested,
      consistent with how `KhronotonApp.tsx` has never had component tests — verified instead by
      build + manual/behavioral check, per T7). Checkable: `docker run --rm -v "$PWD":/w -w /w
      node:22-alpine npx vitest run --passWithNoTests khronoton-ui/adapter.test.ts` green (run from
      `apps/pythia/`).
  - files: `apps/pythia/khronoton-ui/adapter.ts`, `apps/pythia/khronoton-ui/adapter.test.ts`,
    `apps/pythia/vitest.config.ts`

## Wave 2 (depends on Wave 1)

- [x] T3: Backend route table — chained CRUD, simulate (incl. streaming), runs, chain-json,
      export-all — done when: `apps/pythia/src/automaton/khronoton/admin.ts`'s route `match()` +
      `dispatch()` gain, behind the SAME `gate`/`ancientAuthSeam` every existing route already
      uses (no `defaultOpenAuth`):
      - `POST /admin/khronoton/chained` → `commitChainedCronoton` (imported from
        `@ancientpantheon/khronoton-core/handlers`, same pattern as the existing classic handlers).
      - `POST /admin/khronoton/:id/chained` → a new local `updateChain(ctx, id, body)` function
        in `admin.ts`: if the submitted body reduces to exactly one `mode:"single"` step with no
        `singleTxFirst`, no `plannerName`, and a non-empty `pactCode` (mirroring the Hub's
        `bodyIsSingleTx` branch in `pages/api/admin/codex-cronotons/[id]/chained.ts`, read as
        reference), delegate to the EXISTING `editCodexCronoton` handler (same classic single-tx
        update path the current `PATCH /:id` route already uses — no duplicate logic); otherwise
        (a real multi-step body), delete the cronoton's existing step rows (raw
        `DELETE FROM codex_cronoton_steps WHERE codex_cronoton_id = ?`, the same db handle) then
        `insertStep` each submitted step in order (both from `/server`), and update the parent row's
        single-tx-first/schedule fields via `editCodexCronoton` when `singleTxFirst` is present.
        Returns the same `ChainCommitView` shape (`{ ok, codexCronotonId, stepIds, nextFireAt }`)
        as `commitChainedCronoton`.
      - `POST /admin/khronoton/chain-simulate` → `simulateChain`.
      - `POST /admin/khronoton/chain-simulate-stream` → a new hand-rolled streaming route (no
        package handler covers this): dynamically `import("@ancientpantheon/khronoton-core/server")`
        for `simulateChainBody`, call it with `{ runtime: engine.runtime, resolver: engine.resolver,
        config: engine.config }` and a `SimulateChainHooks` object whose each hook writes one
        `JSON.stringify({t:"...", ...}) + "\n"` chunk to the response stream (Hono's `stream()`
        helper — same streaming primitive `routes/adminDeploy.ts`'s SSE route already uses in this
        repo, read as the local precedent for writing to a Hono stream incrementally), then writes
        a final `{t:"result",view}\n` line and closes. `content-type: application/x-ndjson`.
      - `POST /admin/khronoton/:id/steps/:index/simulate` → `simulateStep`.
      - `GET /admin/khronoton/:id/runs` → `fetchRuns` (query `limit`/`offset` passed through).
      - `GET /admin/khronoton/:id/runs/:runId` → `fetchRunLegs`.
      - `GET /admin/khronoton/:id/chain-json` → calls `projectCronotonToChainJson(id)` from T1;
        404 `{error:"not found"}` on `null`, else `200 { ok: true, document, isChained }`.
      - `GET /admin/khronoton/export-all` → streams a ZIP (via the new `archiver` dependency —
        `npm install archiver -w @ancientpantheon/pythia`, plus `@types/archiver` as a devDependency)
        containing one `<cronoton-id>.json` entry per row from `listCodexCronotons`, each built via
        `projectCronotonToChainJson`; response headers `content-type: application/zip`,
        `content-disposition: attachment; filename="khronoton-export-<ISO-date>.zip"`.
      `apps/pythia/src/automaton/khronoton/admin.test.ts` (existing file — extend, do not replace)
      gains cases: `POST /chained` with a minimal valid single-step body returns 201 with a new id;
      `POST /:id/chained` on a single-tx cronoton updates in place (same id, row's `pact_code`
      changes) rather than creating a second row; `GET /:id/chain-json` on that same cronoton
      returns `{ok:true, isChained:false, document:{...}}` with `document.steps[0].pactCode`
      matching; `GET /:id/chain-json` on an unknown id returns 404; `GET /export-all` returns a
      response whose body, unzipped, contains that cronoton's `<id>.json`. Checkable: `docker run
      --rm -v "$PWD":/w -w /w node:22-alpine sh -c "npm run build -w @ancientpantheon/pythia &&
      npm test -w @ancientpantheon/pythia"` green.
  - files: `apps/pythia/src/automaton/khronoton/admin.ts`,
    `apps/pythia/src/automaton/khronoton/admin.test.ts`, `apps/pythia/package.json`,
    `package-lock.json`

- [x] T4: Mount `ChainedBuilder` in place of `Builder`, add the "Download all" button — done when:
      `apps/pythia/khronoton-ui/KhronotonApp.tsx`'s `builder` screen branch imports `ChainedBuilder`
      (not `Builder`) from `@ancientpantheon/khronoton-core/ui`, mounted inside a bounded-height
      wrapper — a sibling `<div>` under the existing `pyth-khr-backbar` with explicit
      `style={{ flex: 1, minHeight: 0 }}` inside a `style={{ display: "flex", flexDirection:
      "column", height: "calc(100vh - <existing chrome height>)" }}` ancestor (the package's
      documented #1 gotcha — a `height:auto` ancestor collapses it blank; verify by inspecting the
      rendered DOM, not just reading the code) — passing `key={screen.editId ?? "new"}`,
      `access`, `onDone`, `editId={screen.editId}`, and `initialDocument` fetched from
      `GET /admin/khronoton/:id/chain-json` (via `adapter` from T2) when `screen.editId` is set
      (loaded in a `useEffect` keyed on `screen.editId`, matching the Hub's
      `KhronotonEditLoader.client.tsx` fetch-then-route pattern, read as reference). The `adapter`
      `useMemo` now calls `createKhronotonAdapter()` from `./adapter.js` (T2) instead of building
      `createFetchAdapter` inline — the existing `pact_code ?? ""` list-row workaround moves into
      `adapter.ts` as a wrapper around its `.list` method, preserved verbatim. The list screen's
      chrome gains a "⬇ Download all" button that does `fetch("/admin/khronoton/export-all")` →
      `res.blob()` → `URL.createObjectURL` → a synthetic `<a download="khronoton-export.zip">`
      click, reading the real filename off `Content-Disposition` when present. Checkable: `docker
      run --rm -v "$PWD":/w -w /w node:22-alpine npm run build -w @ancientpantheon/pythia` succeeds
      (esbuild bundles `khronoton-island.js` without error) — functional verification (bounded
      height actually renders full-height, not just builds) happens in T7.
  - files: `apps/pythia/khronoton-ui/KhronotonApp.tsx`

- [x] T5: Custom Detail component — Raw JSON, downloads, per-step/per-leg run history — done
      when: `apps/pythia/khronoton-ui/KhronotonDetail.tsx` (new file) exports a `Detail` component
      with the same props shape as the package's `Detail` it replaces (`{ id, access, onBack,
      onEdit, onNavigateToList }`), reproducing — adapted/trimmed from the Hub's
      `app/admin/khronoton/KhronotonDetail.client.tsx` (1753 lines; read as reference for the
      fetch/render shape, do NOT port Hub-specific pieces like its "solvency" panel, which has no
      Pythia equivalent) — plain `fetch()` calls against the existing + T3's routes, no adapter
      dependency:
      - Everything the CURRENT package `<Detail>` already renders for Pythia (schedule, status,
        next/last fire, created-by/at, "Execute Multiple Times", flat fire history) stays — this
        component is additive, not a strict subset.
      - A collapsible "Raw JSON" section: `GET /admin/khronoton/:id/chain-json` on open,
        `JSON.stringify(document, null, 2)` in a `<pre>`, with **Copy** (`navigator.clipboard
        .writeText`) and **Download JSON** (Blob + `URL.createObjectURL` + synthetic
        `<a download="<name>.json">`) buttons.
      - A **fire-history export** button: pages `GET /:id/fires?limit=100&offset=` until
        `total` is reached, saves `{ cronotonId, name, total, fires }` as
        `<name>-fire-history.json`.
      - When `GET /:id/chain-json` reports `isChained: true`: a **Run History** section —
        `GET /:id/runs` → a table of `{ id, status, step_index, step_count, started_at, attempt,
        txCount }`; clicking a run → `GET /:id/runs/:runId` → renders legs **grouped by
        `step_index`**, each leg showing its own status badge
        (`pending|submitted|confirmed|failed`) and `request_key`/`error_message` — this is the
        concrete "which leg is stuck" view the pyth-flush incident needed and didn't have.
        When `isChained: false`, this section is omitted (nothing to group) — the existing flat
        fire history already covers it.
      Checkable: `docker run --rm -v "$PWD":/w -w /w node:22-alpine npm run build -w
      @ancientpantheon/pythia` succeeds; behavioral verification in T7 (this file isn't imported
      by `KhronotonApp.tsx` yet, so the build succeeding here only proves it compiles in
      isolation — confirm by temporarily adding a throwaway import if needed, remove before
      done).
  - files: `apps/pythia/khronoton-ui/KhronotonDetail.tsx`

- [x] T6: Import Raw Cronoton modal — done when: `apps/pythia/khronoton-ui/ImportRawCronoton.tsx`
      (new file) exports a component (props: `{ onClose, onImported }`) reproducing — adapted
      from `app/admin/khronoton/ImportRawCronoton.client.tsx`, read as reference — a modal with:
      a textarea to paste JSON **and** a `.json` file upload (either populates the same parsed-text
      state); on submit, shape-checks the parsed JSON (`name` present and non-empty, `steps`
      non-empty array OR `singleTxFirst` present, exactly one of `schedule`/`externalFireable`),
      showing an inline error for a failure without clearing the pasted text; then resolves every
      signer's public key against Pythia's codex via the EXISTING `GET /admin/khronoton/signers`
      route (`fetchSigners`, already mounted) — **Create is disabled** while any referenced signer
      key doesn't resolve, with each unresolved key named in the UI; on a fully-resolved body,
      commits via `adapter.commitChain` (T2) with the fresh-confirm flow (same `onNeedConfirm`
      prop `KhronotonApp.tsx` already threads to the provider), then calls `onImported(id)`.
      Checkable: `docker run --rm -v "$PWD":/w -w /w node:22-alpine npm run build -w
      @ancientpantheon/pythia` succeeds in isolation (same caveat as T5 — not yet wired into
      `KhronotonApp.tsx`); behavioral verification in T7.
  - files: `apps/pythia/khronoton-ui/ImportRawCronoton.tsx`

## Wave 3 (depends on Wave 2)

- [x] T7: Wire it all together, theme, remove dead code, full verification — done when:
      `apps/pythia/khronoton-ui/KhronotonApp.tsx`'s `detail` screen branch renders the new `Detail`
      from T5 (not the package's `<Detail>` — remove that import and `CronotonList`'s/`Detail`'s
      now-unused package import if `CronotonList` is still used for the list screen, confirm it
      stays since nothing about it is single-tx-specific); the list screen's chrome gains an
      "Import Raw Cronoton" button opening T6's modal, `onImported` navigating to
      `{view:"detail", id}`; `apps/pythia/khronoton-ui/khronoton-island.css` gets the bounded-height
      wrapper's CSS (if not already inline from T4) plus a `--khr-*` token override block under
      `.khronoton-ui` matching Pythia's existing night/gold admin palette (reference the existing
      overrides already in this file for the current colors to match, e.g. the accent gold used
      elsewhere in `admin.js`'s CSS) — not the package defaults. `@ancientpantheon/khronoton-core/ui`'s
      `Builder` import is gone from the whole `khronoton-ui/` directory (`grep -rn "] from
      \"@ancientpantheon/khronoton-core/ui\"" apps/pythia/khronoton-ui/` shows no `Builder` in the
      import list anywhere). Full verification, exactly the standard established this week for
      every change in this repo:
      `docker run --rm -v "$PWD":/w -w /w node:22-alpine sh -c "npm run build -w
      @ancientpantheon/pythia-client && npm run build -w @ancientpantheon/pythia && npm test -w
      @ancientpantheon/pythia-client && npm test -w @ancientpantheon/pythia"` fully green. Then a
      manual/behavioral pass (this surface has no component tests, consistent with how
      `khronoton-ui` has never had them — this is the acceptance gate for the whole UI layer):
      run the app locally or via the real admin session, confirm (a) the builder mounts full-height
      with the Pact editor pane visibly filling its pane, not collapsed to one line; (b) New →
      create a trivial single-tx cronoton → it appears in the list and its Detail shows correct
      Raw JSON; (c) Edit that same cronoton → Save → confirms in-place update (same id, no
      duplicate row); (d) Detail's Copy/Download buttons produce the expected JSON; (e) Download
      all produces a ZIP containing that cronoton's JSON; (f) Import Raw Cronoton: paste the
      exported JSON back in → Create is enabled (signers resolve) → commits successfully. Record
      the pass in this task's checkbox only once every one of (a)-(f) is confirmed.
  - files: `apps/pythia/khronoton-ui/KhronotonApp.tsx`, `apps/pythia/khronoton-ui/khronoton-island.css`
