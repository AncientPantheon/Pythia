/**
 * Types for `organ-bump.mjs`.
 *
 * The resolver itself is plain ESM, not TypeScript, because the host deployer runs it in a
 * throwaway `node:22-alpine` container in step 1 — BEFORE the image build — when no `dist/`
 * exists and nothing can compile TypeScript. This sidecar declaration gives its two consumers
 * (`apps/pythia/src/deploy/devUpdate.ts` and `apps/pythia/src/deploy/organBump.test.ts`) real
 * types instead of a `@ts-expect-error` that silently widens everything to `any` — which is how
 * the first cut of the test file ended up contributing 12 implicit-any errors to `typecheck`.
 *
 * Keep in sync by hand with the `export`s in `organ-bump.mjs`.
 */

/** The workspace the organ pins live in (`npm install -w <this>`). */
export const ORGAN_WORKSPACE: string;

/**
 * The organ packages a bump adopts — the SINGLE source of truth. Bare package names, no
 * `@latest` suffix: the ladder may legitimately land below latest.
 */
export const ORGAN_PACKAGES: readonly string[];

/** How many older releases rung 3 will try before giving up. */
export const DEFAULT_MAX_CANDIDATES: number;

/** The unsatisfied peer requirement parsed out of an npm ERESOLVE block. */
export interface BlockingPeer {
  pkg: string;
  range: string;
}

/**
 * Extract the blocking peer from npm's ERESOLVE stderr, or `null` when the failure is not a
 * peer conflict. Only the `peer <pkg>@"<range>" from` line under `Could not resolve
 * dependency:` counts — the `Found:` side names the same package with the CURRENT range and
 * must not be mistaken for the requirement.
 */
export function parseBlockingPeer(stderr: string | null | undefined): BlockingPeer | null;

/**
 * Rung 3's candidate list: published releases newer than `installed`, newest first, excluding
 * `latest` (already tried) and prereleases, capped at `max`. Never returns a version at or
 * below `installed` — the ladder only moves an organ forward.
 */
export function candidateVersions(opts: {
  published: readonly string[];
  installed: string | null;
  latest: string | null;
  max?: number;
}): string[];

/** The outcome of one organ's bump. */
export type OrganOutcome = "adopted" | "already-current" | "held-back";

export interface OrganVerdict {
  pkg: string;
  from: string | null;
  /**
   * The version the ladder EVALUATED — `dist-tags.latest` at the time of the run, or
   * `null` when the registry lookup failed. Held-back verdicts used to carry no target at
   * all, so the panel fell back to the live `available` version and attributed a stored
   * reason to a release no deploy ever attempted.
   */
  target: string | null;
  /** What is installed AFTER the run — read from the tree, not from `dist-tags`. */
  to: string | null;
  outcome: OrganOutcome;
  note: string;
}

/** One `npm install` attempt. `specs` are full `<pkg>@<version>` arguments. */
export type OrganInstallRunner = (
  specs: readonly string[],
) => Promise<{ code?: number; stderr?: string } | null | undefined>;

/** Registry lookup for one package. */
export type OrganVersionLister = (
  pkg: string,
) => Promise<{ published?: readonly string[]; latest?: string | null } | null | undefined>;

/**
 * Reads what a package sits at in the tree RIGHT NOW. Called after each successful
 * attempt, so the verdict's `to` is the truth rather than whatever `dist-tags.latest`
 * claimed before the install (which is `null` whenever `npm view` failed).
 */
export type OrganInstalledReader = (
  pkg: string,
) => string | null | Promise<string | null | undefined> | undefined;

/**
 * Run the three-rung ladder for ONE organ. Never throws — one organ's conflict must not be
 * able to abort the whole run, which is the defect this resolver exists to fix.
 */
export function bumpOrgan(opts: {
  pkg: string;
  run: OrganInstallRunner;
  listVersions: OrganVersionLister;
  installedVersion?: string | null;
  readInstalled?: OrganInstalledReader;
  /**
   * Whether rung 2 is allowed to install a peer at all. The peer's NAME comes out of
   * parsed npm error text, so it may only ever move a package the manifests already
   * declare — never grow the direct-dependency surface. Defaults to
   * `isDeclaredDependency` against this repo.
   */
  isKnownDependency?: (pkg: string) => boolean;
  max?: number;
}): Promise<OrganVerdict>;

/** The tag that opens every flat held-back record (`ORGAN-HELDBACK`). */
export const HELD_BACK_TAG: string;

/**
 * The tag that opens the per-organ JSON line on stdout (`ORGAN-VERDICT`). For the
 * operator's log only — the panel's file is written by `--verdict-out`, never recovered
 * from a console stream that also carries npm's raw output.
 */
export const VERDICT_TAG: string;

/**
 * One held-back organ as the flat, tab-separated record the host deployer reads with
 * `while IFS=$'\t' read` — `ORGAN-HELDBACK \t <pkg> \t <installed> \t <reason>`, four
 * fields — or `null` for an organ that moved. Exists so bash never has to parse the
 * `ORGAN-VERDICT {json}` line, whose key ORDER would otherwise be load-bearing.
 */
export function formatHeldBackLine(verdict: OrganVerdict | null | undefined): string | null;

/** The human summary table printed at the end of the bump phase. */
export function formatVerdicts(verdicts: readonly OrganVerdict[]): string;

/** Installed version from `node_modules`, falling back to the declared range floor. */
export function installedVersionOf(pkg: string, root?: string): string | null;

/**
 * Whether `pkg` is already declared by the organ workspace or the workspace root — the
 * question rung 2 asks before installing a peer whose name came from npm's error text.
 */
export function isDeclaredDependency(pkg: string, root?: string): boolean;

/**
 * The exact `npm` argument vector of every install attempt, `-w ORGAN_WORKSPACE`
 * included. Pure, so the workspace scope the whole nesting rests on can be pinned by a
 * test: scoped to that one workspace is what keeps `@ouronet/ouronet-core` 5.5.0 under
 * `apps/pythia` and 4.6.0 at the root.
 */
export function installArgs(specs: readonly string[]): string[];

/**
 * The npm executable to spawn — `npm.cmd` on Windows — so no shell is involved. Node does
 * not quote arguments under `shell: true`, and rung 2's real argument carries `>`.
 */
export function npmBinary(platform?: string): string;

/** The workspace root this script was run from. */
export function repoRoot(): string;

/**
 * CLI entry. Resolves to the process exit code: 0 adopted, 3 nothing adopted, 1 could not
 * run (thrown, handled by the direct-execution guard).
 *
 * `--verdict-out <path>` makes the resolver write `{"verdicts":[...]}` to `<path>` itself
 * (temp + rename), including on a run that adopted nothing. `overrides` is for tests only:
 * without it the exit-code contract the deployer branches on cannot be exercised without
 * firing real installs.
 */
export function main(
  argv?: readonly string[],
  overrides?: {
    run?: OrganInstallRunner;
    listVersions?: OrganVersionLister;
    installedVersion?: OrganInstalledReader;
    isKnownDependency?: (pkg: string) => boolean;
    verdictOut?: string | null;
  },
): Promise<number>;
