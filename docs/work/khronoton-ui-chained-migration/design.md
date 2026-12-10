# khronoton-ui-chained-migration — Design

## Problem

Pythia's `/admin/khronoton` operator console — the "Khronoton" tab, the one used to inspect
and fire cronotons like "Daily Pyth Flush" — is still wired to the classic, single-step
`@ancientpantheon/khronoton-core/ui` components (`Builder`, `CronotonList`, `Detail`),
integrated back at khronoton-core 0.6.0. Pythia now runs khronoton-core 0.31.0 server-side,
which ships a materially richer authoring + inspection surface the console never adopted:
the canonical chain-JSON model (`ChainCommitBody`), `ChainedBuilder` (chained authoring),
a Raw-JSON/Copy/Download detail view, per-step/per-leg run history, and an Import Raw
Cronoton path.

The concrete cost of the gap, surfaced directly during the pyth-flush incident: the classic
`Detail` view has no way to export a cronoton's definition as JSON, so a stuck cronoton's
exact Pact code/config/payload can't be handed to anyone outside this admin session (e.g. for
an independent Pact-contract review) without manual transcription.

## Approach

**Tier A backend, mirroring the package's own recommendation**: mount the package's
framework-agnostic chained `/handlers` (`commitChainedCronoton`, `simulateChain`,
`simulateStep`, `fetchRuns`, `fetchRunLegs`, `fireStep`) into the *existing*
`admin/khronoton/admin.ts` route table, behind the *same* `ancientAuthSeam`/session gate the
classic routes already use — **not** the package's `defaultOpenAuth` convenience export, which
assumes a trusted single-tenant surface and would silently drop Pythia's OIDC/ancient-role
check. This keeps one dispatcher, one auth story, one route table.

**A hand-written chain-JSON projection**, because khronoton-core 0.31.0 doesn't ship one (only
`commitChainedCronoton`/`simulateChainBody` live in `/server`). Mirrors the Hub's own two-tier
shape (its reference implementation, read directly, not copied verbatim):
- A pure, zero-import projector for the single-tx case (every one of Pythia's cronotons today)
  — one step, `mode: "single"`, built from the persisted row's own fields.
- A DB-backed projector for the chained case (reads `listStepsForCronoton` + the parent row),
  used if/when a chained cronoton ever exists.

Exposed as a new `GET /admin/khronoton/:id/chain-json` route.

**Frontend**: replace `Builder`/`CronotonList`/`Detail` in `khronoton-ui/KhronotonApp.tsx`
with `ChainedBuilder` (new + edit) mounted inside a bounded-height container (the package's
documented #1 gotcha — height:auto ancestors collapse it to blank), a new Detail component
(Raw JSON + Copy/Download, run history grouped by step/leg, download buttons), and an Import
Raw Cronoton modal. The adapter (`createFetchAdapter` today) gains the 7 optional chained
methods (`commitChain`/`updateChain`/`simulateChain`/`simulateChainStream`/`listRuns`/
`listRunLegs`/`resolvers`), following the Hub's `khronoton-adapter.ts` almost verbatim —
`simulateChainStream`'s NDJSON reader reuses the same incremental-fetch-reading shape Pythia's
own deploy-log SSE already does, just a different wire format.

**Download-all ZIP**: a new `GET /admin/khronoton/export-all` route streaming a ZIP of every
cronoton's chain-JSON. Needs a ZIP-writing capability Node doesn't ship; adds `archiver`
(small, no native bindings, widely used for exactly this) as a new dependency rather than
hand-rolling a ZIP central-directory writer.

### Alternatives considered

- **Tier B (hand-rolled thin routes), matching the Hub** — rejected. The Hub's Tier B predates
  `/handlers` existing at all; Pythia has no legacy routes to preserve, so Tier A is strictly
  less code and can't drift from the package's own contract, exactly as the package's own
  handoff doc recommends for a greenfield surface.
- **Switch to `defaultOpenAuth`** to cut the custom `AuthSeam` glue — rejected outright: it
  assumes a trusted single-tenant surface and would remove the OIDC/ancient-role check
  entirely, a real security regression, not a simplification.
- **Hand-rolled ZIP writer** (avoid a new dependency) — rejected as disproportionate complexity
  for a one-off admin convenience button; `archiver` is small, mature, and used read-only
  (stream out, never parse untrusted zips back in).

## Acceptance criteria

- [ ] The package's chained handlers (`commitChainedCronoton`, `simulateChain`,
      `simulateStep`, `fetchRuns`, `fetchRunLegs`, `fireStep`) are mounted in
      `admin/khronoton/admin.ts`'s route table behind the same ancient-session gate as the
      existing classic routes.
- [ ] `GET /admin/khronoton/:id/chain-json` returns the canonical `ChainCommitBody` for any
      cronoton — a 1-step projection for a single-tx row, the real step rail for a chained one.
- [ ] `khronoton-ui`'s adapter exposes the 7 optional chained methods
      (`commitChain`/`updateChain`/`simulateChain`/`simulateChainStream`/`listRuns`/
      `listRunLegs`/`resolvers`) pointing at the routes above.
- [ ] `<ChainedBuilder>` (not `<Builder>`) mounts for both New and Edit, inside a
      bounded-height container; the Pact editor pane visibly fills the available height
      rather than collapsing to one line.
- [ ] Editing an existing cronoton (single-tx or chained) loads via the chain-json
      projection and saves through `adapter.updateChain` — never creates a duplicate row.
- [ ] The Detail view shows a Raw JSON panel (the canonical chain-JSON) with working Copy and
      Download buttons, for single-tx and chained cronotons alike.
- [ ] Download buttons exist and work for: per-cronoton JSON, paged fire-history export, and a
      list-level "download all" ZIP (verified: downloaded zip contains one JSON per cronoton).
- [ ] A chained cronoton's run history renders grouped by step, each leg showing its own
      status (pending/submitted/confirmed/failed) — not an undifferentiated flat list.
      Single-tx cronotons keep today's flat fire-history table (nothing to group).
- [ ] Import Raw Cronoton: paste or upload JSON → shape-checked → every signer public key
      resolved against Pythia's own codex → commit (fresh-confirm gated) — Create is blocked
      while any signer key is unresolved.
- [ ] The classic `Builder`/`CronotonList`/`Detail` components and their ad-hoc JSON handling
      are deleted from `khronoton-ui/` — no dead, still-mounted old path left behind.
- [ ] `--khr-*` tokens are overridden to Pythia's existing admin palette, not the package
      defaults.
- [ ] Full suite green (typecheck + build + test) in the real deploy environment (the same
      `node:22-alpine`/npm 10.9.8 Docker check used for every fix this week) — including that
      the whole surface stays reachable only through the existing OIDC/ancient-gated
      `/admin/khronoton` path, never the keyless client surface.

## Out of scope

- The public OuronetUI `/app/cronotons` read feed — a separate, already-shipped surface; this
  topic is the operator-console authoring/detail UI only.
- Migrating any of Pythia's existing cronotons (`pyth-flush`, `dual-link-activate`,
  `dual-link-break`) from single-tx to chained — none are chained today; this ships the
  *capability*, it doesn't restructure existing automation.
- A planner picker — no planners are registered in Pythia's engine today; the package's own
  guidance is to probe availability before surfacing a picker, so this is deferred until a
  planner actually exists to pick.
- Fixing the live pyth-flush Pact-signature error (`executor` ownership/guard mismatch) —
  tracked and being worked separately; this topic's Raw-JSON export is what makes that
  diagnosis easier going forward, not a fix for it.
