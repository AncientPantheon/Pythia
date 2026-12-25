# organ-version-adoption — Plan

Design: `docs/work/organ-version-adoption/design.md`

**Shape of the change.** One new shared resolver replaces two divergent call sites. The pure
decision logic (candidate ordering, ERESOLVE parsing, verdict formatting) is unit-tested; the
install attempts themselves are driven through an injectable runner so the ladder can be tested
without touching the network or the tree.

**Why `.mjs` and not `.ts`.** The host deployer runs the bump in a throwaway `node:22-alpine`
container in step 1, *before* the image build — so no `dist/` exists and TypeScript cannot be
executed. Plain ESM is the only thing runnable at that point. Verified that vitest resolves a
root-level `.mjs` imported from a `src/**` test, so testability is not sacrificed.

---

## Wave 1

### T1 — `scripts/organ-bump.mjs`: the shared resolver
**Files:** `scripts/organ-bump.mjs` (new), `apps/pythia/src/deploy/organBump.test.ts` (new)

Exports (pure, individually testable) plus a CLI `main` guarded by an
`import.meta.url === process.argv[1]`-style check:

- `ORGAN_PACKAGES` — the single source of truth for which organs get bumped
  (`@ancientpantheon/codex`, `@ancientpantheon/khronoton-core`).
- `parseBlockingPeer(stderr)` → `{ pkg, range } | null`. Parses npm's
  `peer <pkg>@"<range>" from <who>` out of an ERESOLVE block. Returns `null` when the text has no
  peer conflict (so the caller falls through rather than guessing).
- `candidateVersions({ published, installed, latest, max })` → ordered array. Newest-first,
  **strictly greater than `installed`** (never a downgrade), excluding `latest` (already tried as
  rung 1), capped at `max`. Prerelease versions excluded.
- `formatVerdicts(verdicts)` → the human summary table.
- `bumpOrgan({ pkg, run, listVersions, installedVersion })` → verdict object
  `{ pkg, from, to, outcome, note }` where `outcome` ∈ `adopted` | `already-current` | `held-back`.
  Implements the three-rung ladder; `run` is the injected install runner returning
  `{ code, stderr }`.

**Done when**
1. `parseBlockingPeer` extracts `{pkg:"@ouronet/ouronet-core", range:">=5.4.2"}` from the real
   captured ERESOLVE text (fixture copied verbatim from the reproduction), and returns `null` for
   a non-ERESOLVE failure and for empty input.
2. `candidateVersions` never returns a version `<=` installed; returns newest-first; excludes
   `latest`; respects `max`; drops prereleases. Pinned with the real Codex version list.
3. `bumpOrgan` rung 1: when `@latest` succeeds, returns `adopted` with `to === latest` and makes
   exactly **one** `run` call (no needless extra attempts).
4. `bumpOrgan` rung 2: when `@latest` fails with a parseable peer conflict, the **second** `run`
   call includes the blocking peer; if that succeeds the verdict is `adopted` and names the peer in
   `note`.
5. `bumpOrgan` rung 3: when rungs 1–2 fail, it walks candidates newest-first and returns `adopted`
   at the first success, with `to` equal to that version — proven with a fake `run` that rejects
   `1.14.0` and accepts `1.13.0`, asserting `to === "1.13.0"`.
6. `bumpOrgan` exhaustion: when every rung fails, returns `held-back` with the blocking requirement
   in `note` and the tree conceptually untouched — and the attempt count is bounded by `max`.
7. A failing organ never throws out of `bumpOrgan` (one organ's conflict cannot abort the run).

**Verify:** `npm test -w @ancientpantheon/pythia -- deploy/organBump`,
`npm run build -w @ancientpantheon/pythia`.

---

## Wave 2 (disjoint files, both depend only on T1)

### T2 — host deployer calls the shared resolver
**Files:** `deploy/host/pythia-deploy.sh`

Replace the single combined `npm install ... codex@latest khronoton-core@latest` with one
`docker run ... node scripts/organ-bump.mjs` invocation. Keep: the throwaway-container approach and
its rationale comment, `BUMPED` semantics (set when *any* organ moved, since that is what gates the
build-failure revert), the best-effort posture, and the step-2 revert path **unchanged**.

Add: the resolver's verdict table echoed into the log at the end of the bump phase, and a
held-back warning repeated in the closing summary so it is visible without scrolling.

**Done when**
1. `grep -c 'codex@latest' deploy/host/pythia-deploy.sh` is `0` — the atomic two-package install is
   gone, with no second copy of the organ list left in bash.
2. `BUMPED=1` iff at least one organ was adopted; the existing revert-and-rebuild-once path is
   byte-identical apart from its surrounding comments.
3. `bash -n deploy/host/pythia-deploy.sh` parses clean, and a `shellcheck` pass (if available)
   reports nothing new.
4. The closing summary prints a held-back line when any organ was held back, and nothing extra when
   all organs adopted.

**Verify:** `bash -n deploy/host/pythia-deploy.sh`; the T4 consistency test.

### T3 — dev updater calls the shared resolver
**Files:** `apps/pythia/src/deploy/devUpdate.ts`, `apps/pythia/src/deploy/devUpdate.test.ts` (new)

Replace the hardcoded `DEV_CONSTRUCTORS` install with a spawn of `node scripts/organ-bump.mjs`,
keeping the existing log/status/heartbeat contract exactly (the SSE tail and progress UI depend on
it) and the subsequent `npm run build` step. `DEV_CONSTRUCTORS` is re-exported from the resolver's
`ORGAN_PACKAGES` rather than redeclared, so dev and host cannot drift.

Note: `devUpdate.ts` currently has **no test file at all** — the first test here is net-new
coverage for a path that had none.

**Done when**
1. `startDevConstructorUpdate` spawns the resolver (asserted through the existing injectable
   `spawnImpl`), then the build, in that order; a non-zero resolver exit writes `failed` and does
   **not** run the build.
2. `DEV_CONSTRUCTORS` is derived from the resolver's `ORGAN_PACKAGES`, not a second literal.
3. The log/status contract is unchanged: `<id>.log` + `<id>.status` with `running` → `success` /
   `failed`, heartbeat line still emitted.

**Verify:** `npm test -w @ancientpantheon/pythia -- deploy/devUpdate`,
`npm run build -w @ancientpantheon/pythia`.

---

## Wave 3

### T4 — drift guard + docs
**Files:** `apps/pythia/tests/organConsistency.test.ts` (new), `DEPLOY.md`,
`docs/work/organ-version-adoption/design.md`

A consistency test in the spirit of `dockerEnvConsistency.test.ts` — parse the real files on disk
rather than trusting imports:

**Done when**
1. The host deployer references `scripts/organ-bump.mjs` and contains **no** literal
   `@ancientpantheon/<organ>@latest` install (the drift the incident was made of).
2. Every `ORGAN_PACKAGES` entry in the resolver is a real dependency of `apps/pythia/package.json`
   (a typo'd organ name would otherwise silently never bump).
3. The bumped-organ set equals `organVersions.ts`'s `ORGAN_PACKAGES` **minus first-party**
   (`@ancientpantheon/pythia-client`) — so an organ added to the panel but not to the bumper, or
   vice versa, fails the test. This is the drift that made the panel advertise an update nothing
   would ever adopt.
4. `DEPLOY.md` documents the ladder and states plainly that an organ can be deliberately held back,
   where the verdict appears, and that `--force` is refused on purpose.

**Verify:** `npm test -w @ancientpantheon/pythia -- organConsistency`.

---

## Final gates (orchestrator, after the last edit)

- `npm test -w @ancientpantheon/pythia` (full suite) + `npm test -w @ancientpantheon/pythia-client`
- `npm run build -w @ancientpantheon/pythia`
- `npm test -w @ancientpantheon/pythia -- tests/keyless-invariant`
- `bash -n deploy/host/pythia-deploy.sh`
- **End-to-end proof on a throwaway copy of the manifests:** run the real resolver and assert it
  adopts `codex 1.13.0` + `khronoton 0.36.0` from the current pins — the acceptance criterion that
  the whole topic exists for. Must not touch the working tree.

---

## Wave 4 (added mid-build — see note) — COMPLETE

### T5 — the panel explains a held-back organ
**Files:** `deploy/host/pythia-deploy.sh` (verdict file write), `apps/pythia/src/admin/organVersions.ts`,
`apps/pythia/src/admin/organVersions.test.ts`, `apps/pythia/public/admin.js`

**Why this was added after planning.** T1–T4 fix the *mechanism*: both organs now move, and the
deploy log says what happened. But the panel will still render `Codex v1.13.0 → v1.14.0` forever,
with no hint that 1.14.0 is deliberately unreachable. The operator's original question — "why
didn't this update?" — would therefore recur the next time they look at the panel, which is the
exact confusion this topic exists to end. Fixing the bump without fixing the readout leaves the
reported symptom intact.

**Contract.** The deployer writes the resolver's verdicts to `$STATE_DIR/organ-verdicts.json` —
the same root-owned, world-readable (0755) state dir it already writes `<id>.log` and
`<id>.status` into, so the uid-1001 container can READ but never write it. One file, overwritten
per deploy (latest deploy wins; no history, no growth).

**Done when**
1. The deployer writes `organ-verdicts.json` next to the log, world-readable, containing the
   per-organ verdicts; a failed resolver leaves any previous file intact rather than truncating it
   to something misleading.
2. `collectOrganVersions` attaches `heldBack: { target, reason } | null` per organ, read
   best-effort from that file — a missing/unreadable/stale file degrades to `null` (the panel must
   never break because a deploy has not run yet, which is the state on every fresh box).
3. A verdict whose `to` equals the installed version is NOT reported as held back (it adopted
   successfully; nothing to explain).
4. A verdict naming an organ no longer in `ORGAN_PACKAGES` is ignored rather than rendered.
5. `verRow` renders the reason when `heldBack` is present, replacing the bare `→ v1.14.0` with
   something that states the version is deliberately not adopted and why.
6. Existing panel behavior unchanged when no verdict file exists — the three current states
   (`up to date`, `→ vX`, `latest: unreachable`) all still render as they do today.

**Verify:** `npm test -w @ancientpantheon/pythia -- admin/organVersions`,
`npm run build -w @ancientpantheon/pythia`, `bash -n deploy/host/pythia-deploy.sh`.

**Sequencing:** touches `deploy/host/pythia-deploy.sh`, so it must run strictly AFTER T2.

---

**Status: complete.** All tasks landed; review pass run (3 lenses, 18 findings, all
fixed) and recorded in `review.md`. Verified end-to-end against the real pins: Codex
`1.8.1 → 1.14.0` and Khronoton `0.31.0 → 0.36.0`, both at latest.
