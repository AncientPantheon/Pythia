# organ-version-adoption — Design

> Follows the 2026-12-25 incident: Pythia deployed `v3.3.15` successfully while **both**
> constructor organs silently stayed on their old pins, and the panel kept advertising
> updates with no explanation.

## Problem

The deploy's organ bump (`deploy/host/pythia-deploy.sh:117`) is a single npm command for both
organs, best-effort, with a one-line warning on failure. Three defects compound:

1. **Atomic bump — one organ's conflict blocks the other.** npm treats the combined install as
   all-or-nothing, so Codex's peer conflict aborted the whole command and took Khronoton with it.
   *Measured:* Khronoton installs cleanly on its own (`EXIT=0`, range → `^0.36.0`). It was never
   blocked. Five Khronoton releases were lost to another package's problem — including 0.35.0's
   bounded-concurrent leg submission (~650 legs in ~8 min instead of ~1 h).

2. **All-or-nothing `@latest` — gives up instead of taking the best available.** When `@latest`
   cannot resolve, the script adopts *nothing*, even when a slightly older release resolves fine.
   *Measured:* every Codex up to and including **1.13.0** peers `@ouronet/ouronet-core >=4.6.0`;
   only `1.14.0` raised it to `>=5.4.2`. Pythia sits on **1.8.1**. So five Codex releases were
   installable the entire time and were never taken.

3. **Silent.** The deploy reports `success`, the panel still says "update available", and nothing
   tells the operator *which* organ was held back or *why*. This is what made the incident cost a
   full round-trip to diagnose rather than being readable off the deploy log.

A fourth, structural cause sits underneath: the organ list is **duplicated** in
`deploy/host/pythia-deploy.sh` and `apps/pythia/src/deploy/devUpdate.ts`, with no test tying them
together, so host and dev can and do drift.

### The conflict looked unsatisfiable. It is not — corrected by experiment

| Package | peers `@ouronet/ouronet-core` |
|---|---|
| `codex@1.14.0` | `>=5.4.2` |
| `khronoton-core@0.36.0` (latest) | `^4.6.0` → `<5.0.0` |

**The first version of this design concluded from that table that Codex 1.14.0 was unreachable
until Khronoton shipped 5.x support. That conclusion was wrong**, and the end-to-end run proved it
wrong. The error was reasoning about *one* version for the whole tree: npm does not have to pick
one. It nests.

What the ladder's rung 2 actually produces, verified by running the real resolver against this
repo's real pins and then building and testing the result:

```
apps/pythia/node_modules/@ouronet/ouronet-core  = 5.5.0   ← codex@1.14.0 nests here, needs >=5.4.2  ✅
node_modules/@ouronet/ouronet-core              = 4.6.0   ← khronoton-core@0.36.0 hoists here, needs ^4.6.0  ✅
```

Both organs resolve a version they declare support for. This is deterministic, not luck: the bump
runs `-w @ancientpantheon/pythia`, so it moves only that workspace's dependency, while the **root
manifest's `devDependencies` keeps `@ouronet/ouronet-core: ^4.6.0`** — which is what holds 4.6.0 at
the root for the hoisted organ. Proof: build green, 961 + 112 tests green with both organs at
latest.

The earlier experiment that misled me was a *combined* install (`codex@latest khronoton@latest` in
one command), which does fail. Sequential per-organ installs with the blocking peer bumped do not.
That is the same all-or-nothing defect the topic set out to fix, showing up a second time — this
time in my own analysis rather than in the deploy script.

**Consequence: both organs reach latest.** Codex `1.8.1 → 1.14.0`, Khronoton `0.31.0 → 0.36.0`.

### Why rung 2 is safe where `--force` is not

Rung 2 bumps a shared dependency, including across a major. That deserves scrutiny, because it is
adjacent to the `--force` option this design refuses. The distinction is load-bearing: rung 2 only
ever produces trees in which **every package resolves a version it declares support for** — npm
still enforces every peer range, it is simply allowed to satisfy them at different depths.
`--force` does the opposite: it produces a tree a package *declares it does not support* and
proceeds anyway. The first is a legal solution to the constraint system; the second is ignoring it.

Residual risk, stated plainly: a major bump of a shared dependency can still break Pythia at
runtime in ways `tsc` does not see. The existing build-failure revert catches compile breakage, and
nothing catches runtime breakage — so a deploy that adopts a major bump is worth watching. That is
an argument for looking at the verdict table after a deploy, not for refusing the rung.

## Acceptance criteria

- [ ] A conflict in one organ **cannot** hold back any other organ. Each organ is attempted
      independently.
- [ ] When `@latest` cannot resolve, the deploy adopts the **newest version that does**, never
      downgrading below what is already installed, rather than adopting nothing.
- [ ] When an organ's own blocking peer can be bumped to satisfy it, the bump is **attempted**
      before falling back to an older organ release ("pull whatever dependencies are needed").
- [ ] The deploy log ends with an explicit **per-organ verdict** — adopted version, or held-back
      version plus the blocking requirement in the operator's own words.
- [ ] A deploy that held an organ back is still a **successful deploy** (Pythia's own releases are
      never hostage to a constructor), but it is never **silent** about it.
- [ ] The host deployer and the dev updater share **one** implementation and **one** organ list; a
      test fails if they drift.
- [x] On this repo today: Codex `1.8.1 → 1.14.0` and Khronoton `0.31.0 → 0.36.0` in one deploy —
      both at latest, verified end-to-end (build + 961 + 112 tests green on the resulting tree).
- [ ] Keyless invariant green; full suite green.

## Approach

### One shared resolver, replacing two divergent call sites

A single `scripts/organ-bump.mjs`, invoked by **both** the host deployer (inside the existing
throwaway `node:22-alpine` container) and `devUpdate.ts` (directly, since dev has Node). It owns
the organ list, the escalation ladder, and the verdict report. The duplication that let host and
dev drift disappears, and the decision logic becomes unit-testable instead of living in bash.

### Per-organ escalation ladder

For each organ, in order, stopping at the first success:

1. **`@latest`.** The happy path; unchanged behavior when nothing conflicts.
2. **`@latest` + the blocking peer.** Parse `ERESOLVE` for the unsatisfied `peer <pkg>@"<range>"`
   and retry with that peer bumped to a satisfying version. This is the literal "pull whatever
   dependencies are needed" step, and it is the one that will matter for *future* conflicts where
   bumping a shared dependency genuinely is the answer. Best-effort: if the parse finds nothing,
   fall through.
3. **Walk back to the newest resolvable release.** Descend the published version list, newest
   first, attempting each. **Floored at the currently-installed version** — the ladder can only
   ever move an organ forward or leave it alone, never backward. Bounded attempt count so a
   pathological package cannot stall a deploy.

Each attempt that fails leaves the tree untouched (`npm install` is atomic per invocation), so a
failed rung costs nothing but time.

### Deliberately NOT `--force` / `--legacy-peer-deps`

These would install `codex@1.14.0` against `ouronet-core@4.6.0` — a combination Codex itself
declares unsupported. `tsc` catches type-level breakage but not runtime breakage, and the
blue-green gate only probes `/healthz`, so a broken organ could reach production looking healthy.
For a service holding custody of third-party signed transactions, knowingly shipping an
unsupported combination is worse than being one release behind. **This is the honest limit of
"whatever it takes," and the report says so out loud rather than failing quietly.**

### Reporting, not silence

The resolver emits a machine-readable verdict line per organ and a human summary table. The
deployer prints it at the end of the bump phase and again in the closing summary, so a held-back
organ is visible in the operator's terminal without reading back through the build output.

## Out of scope

- Changing the build-failure revert path (step 2's `git reset --hard` + rebuild). It is sound and
  earned by a real incident; this design only changes what gets *attempted* before the build.
- The `updateAvailable` panel readout itself. It is correct — an update genuinely is available.
  Making the panel explain *why* an available update was not adopted needs the verdict to be
  persisted and surfaced, which is a follow-up, not this change.
- Fixing the Codex/Khronoton peer conflict. That is a Khronoton release.
- The root-owned-files side effect of `npm install` running as root in a bind-mounted container.
  Real, pre-existing, noted in the backlog.
