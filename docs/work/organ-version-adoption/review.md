# organ-version-adoption — Review record

Three read-only lenses (correctness, security/trust-boundary, test quality) over the 11-file change,
followed by orchestrator verification. **18 distinct findings, 0 refuted, all fixed.**

## Cross-lens agreement (confidence signal)

| Finding | Independently found by |
|---|---|
| `installedVersionOf`'s declared-optional `root` throws `TypeError` | correctness + tests + orchestrator |
| "Never moves an organ backward" floor exists only on rung 3 | security + correctness |
| Rung 2 persists npm's raw, unvalidated range | security + correctness |
| Verdict structure recovered from a stream carrying npm's raw output | security + tests |

## The findings that mattered most

**The incident recurring one level down.** Both the writer (bash) and the reader
(`organVersions.ts`) of `organ-verdicts.json` were tested against hand-made counterparts of each
other, with the filename hardcoded three times and the `ORGAN-VERDICT` tag a bare inline literal.
Renaming any of them would leave `readOrganVerdicts` returning `[]` forever — the panel silently
degrading to a bare arrow — **with every test green**. That is precisely the shape of the original
defect: a silent failure behind a green signal. Now: the resolver writes its own JSON (bash never
recovers structure from a console stream), and `organConsistency.test.ts` pins the writer against
the reader's own exported constant.

**The one assertion holding the whole design up was absent.** `-w @ancientpantheon/pythia` is what
makes npm nest `ouronet-core` 5.5.0 under `apps/pythia` for Codex while the root keeps 4.6.0 for
Khronoton. Drop it and the install moves the root pin, the nesting collapses, and Khronoton runs
against a version it declares unsupported — invisible to the suite, to `tsc`, and to the `/healthz`
gate. Now pinned via an exported `installArgs(specs)`.

**A wrong statement to the operator, not a crash.** A held-back verdict recorded no target version,
so the panel attributed the stored reason to whatever npm had published since. Codex held back
against 1.14.0 with `blocked by peer @ouronet/ouronet-core@">=5.4.2"` would, once 1.15.0 shipped
(possibly relaxing that very peer), render `v1.15.0 not adopted on purpose — blocked by peer
>=5.4.2` — about a release no deploy ever evaluated. Now the refused version is recorded, and the
panel stays silent rather than guessing when the reason no longer applies.

**Found by running it, not by reading it.** The end-to-end run surfaced a defect no lens caught:
`installedVersionOf` checked the repo root *before* the workspace, which is backwards relative to
node's resolution from the consuming workspace. After rung 2 nests the peer under `apps/pythia`,
root-first returns the stale version — the observable symptom being an operator-facing note reading
`re-pinning it to "^4.6.0" failed` for a dependency just installed at 5.5.0.

## Findings where a lens or a spec was wrong

- **A4b's premise was partly wrong, and the fixing agent measured it.** npm 9 normalizes
  `install 'semver@>=7.5.0'` to a saved `^7.8.6`, so the incident's own range would *not* have been
  persisted raw; only the downward (`<=`) half of the concern is real. The re-pin was kept anyway
  (it makes the saved range independent of npm version and `save-prefix`), with the doc comment
  recording the measured behaviour rather than the finding's claim.
- **One agent's self-report overstated a safety property.** It reported `admin.js` as having
  "exactly 2 `innerHTML` uses, both static literals"; there are four real uses, two interpolating.
  All pre-existing and unrelated to organ rows — the organ path is `textContent`-only, which is the
  claim that mattered — but the overstatement was not repeated onward. Backlogged.
- **The drift guard's broadening instruction was wrong as literally written.** Replacing the
  `<organ>@latest`-anywhere scan with an npm-install-line scan would have *lost* coverage of a
  package list assembled into a shell variable, which is installed on a different line than the one
  naming the organs. Both scans were kept; the deviation was reported rather than silently taken.
- **`--verdict-out` was re-specified mid-fix.** The original spec pointed it into the deploy state
  dir, which requires mounting that dir into a container running third-party `postinstall` scripts
  as root — where `<id>.log`/`<id>.status`, the operator's live SSE feed, also live. Staging inside
  the already-exposed repo mount and relocating afterwards keeps that asymmetry *and* allows the
  verdicts to be published only after the build settles, so a reverted adoption is never recorded as
  an adoption. The pre-written guard test was corrected to match the better shape.

## Deliberately NOT fixed

- **Rung 2 can still downgrade the blocking peer.** The re-pin bounds the saved range but a peer
  declaring `<=1.2.3` is still installed at 1.2.3. A never-backward floor for the *peer* (as distinct
  from the organ) was out of scope. Backlog candidate.
- **The bump container still runs `npm install` as root with lifecycle scripts enabled**, against a
  read-write bind mount of the deploy checkout, now up to `2 + max` times per organ. Pre-existing;
  `--ignore-scripts` and `--user` are the fixes. Backlogged — and it bit locally during this very
  review (an `EACCES unlink` on root-owned `node_modules` files dated the day before).
- **The pre-existing `meteredRuntime.test.ts` typecheck error.** Unrelated file; `typecheck` sits at
  exactly 1 error, all of this topic's own contributions resolved.

## Process note

One fix agent's test run **fired real `npm install`s against the working tree** before its injection
seam existed, rewriting `apps/pythia/package.json` and `package-lock.json`. It disclosed this
unprompted and precisely. The manifests were reverted (the deployer does `git reset --hard
origin/main` before bumping, so pins are deliberately not committed) and `node_modules` restored via
`npm ci`. Silver lining: the resulting tree independently re-confirmed the end-to-end proof on the
real repository.

## Verification after the last edit

- `npm test -w @ancientpantheon/pythia` → **1001 passed** (114 files)
- `npm test -w @ancientpantheon/pythia-client` → **112 passed**
- `npm run build` → clean (both workspaces)
- `npm run typecheck -w @ancientpantheon/pythia` → 1 error, pre-existing and unrelated
- `bash -n deploy/host/pythia-deploy.sh` → clean
- **End-to-end against the real pins:** Codex `1.8.1 → 1.14.0`, Khronoton `0.31.0 → 0.36.0`, both at
  latest; verdict file written correctly with no stray temp; each organ verified resolving an
  `ouronet-core` it declares support for (5.5.0 nested for Codex, 4.6.0 at root for Khronoton).
