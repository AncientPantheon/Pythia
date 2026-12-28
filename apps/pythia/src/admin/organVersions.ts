import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HEALTH_TIMEOUT_MS } from "../health/resolver.js";
import type { FetchImpl } from "../dial/index.js";
import { stateDir } from "../deploy/spool.js";
import { isNewer } from "./versionInfo.js";

/**
 * The automaton organs Pythia carries as dependencies, surfaced in the Update &
 * Deploy panel's multi-version readout (Mnemosyne-style: entity + each organ). Their
 * INSTALLED version is read from node_modules; their AVAILABLE version is the npm
 * `dist-tags.latest` — best-effort, so the panel degrades to "installed only" offline.
 */
export interface OrganPackage {
  key: string;
  pkg: string;
  label: string;
}

// Row order is fixed and centralized — NOT this file's call. Per
// `docs/pantheonic-architecture/automaton/05-deploy-panel-and-progress.md`
// §1e, every conformant panel across every automaton shows the CONSTRUCTORS
// group in the same order: Pythia, Codex, Khronoton. Do not reorder this
// array to "whatever order Pythia happened to adopt them in" — that's
// exactly the inconsistency §1e exists to prevent.
export const ORGAN_PACKAGES: readonly OrganPackage[] = [
  { key: "pythia-client", pkg: "@ancientpantheon/pythia-client", label: "Pythia" },
  { key: "codex", pkg: "@ancientpantheon/codex", label: "Codex" },
  { key: "khronoton", pkg: "@ancientpantheon/khronoton-core", label: "Khronoton" },
] as const;

/**
 * Why an organ the panel advertises an update for did NOT take it — the deploy's own
 * verdict, in the operator's words. `null` is the normal case (it adopted, or no deploy
 * has run on this box yet).
 */
export interface OrganHeldBack {
  /**
   * WHY the row is not running `target`, and the two cases are not interchangeable.
   *
   * `held-back` — the RESOLVER refused it before the image was ever built: an
   * unsatisfiable peer range or similar. Deterministic, and the constructor has to fix it.
   *
   * `reverted`  — it resolved and installed fine, the IMAGE BUILD then failed, and the
   * deploy restored the committed pin and rebuilt. On this box that has been INTERMITTENT
   * (one deploy adopted khronoton, the next did not), which points at the build host
   * rather than the release. Calling this "not adopted on purpose" is a false diagnosis
   * and sends the operator after the wrong team, which is why it is a separate kind.
   */
  kind: "held-back" | "reverted";
  /**
   * The version that was refused — what the row would otherwise just point an arrow at.
   * Always the version the row ADVERTISES (`available`), never an older one the reason
   * was really about; `null` only when the registry is unreachable. See `heldBackFor`.
   */
  target: string | null;
  /**
   * The blocking requirement as the resolver reported it — npm's own words, already
   * flattened to one line, stripped of control/bidi characters and length-capped by
   * `cleanReason`. Still untrusted third-party text: NEVER HTML.
   */
  reason: string;
}

export interface OrganVersion {
  key: string;
  label: string;
  pkg: string;
  installed: string;
  available: string | null;
  updateAvailable: boolean;
  heldBack: OrganHeldBack | null;
}

export interface OrganVersionOpts {
  fetchImpl?: FetchImpl;
  timeoutMs?: number;
  /** Env the deploy spool is located from. Injected in tests; `process.env` at runtime. */
  env?: NodeJS.ProcessEnv;
}

/** The file name the host deployer writes its per-organ verdicts under, in `state/`. */
export const ORGAN_VERDICTS_FILE = "organ-verdicts.json";

/** One organ's verdict as `scripts/organ-bump.mjs` emits it (`ORGAN-VERDICT {json}`). */
interface PersistedVerdict {
  pkg: string;
  to: string | null;
  /** The version the ladder actually refused. Absent in files written before it existed. */
  target?: string | null;
  outcome: string;
  note: string;
}

/**
 * The verdicts of the LAST deploy, or `[]` — read best-effort from the root-owned,
 * world-readable `state/organ-verdicts.json` the host deployer writes (the same
 * mechanism as `<id>.log` / `<id>.status`: root writes, this container only reads).
 *
 * Every failure mode degrades to `[]` rather than throwing, because all of them are
 * NORMAL: no spool at all on a dev box, no file at all until the first deploy of a
 * freshly provisioned box, and a partially written file whenever the panel is loaded
 * during step 1 of a deploy. The version readout must survive all three — it is the one
 * panel an operator opens when they are already unsure what is running.
 */
export function readOrganVerdicts(env: NodeJS.ProcessEnv = process.env): PersistedVerdict[] {
  const dir = stateDir(env);
  if (dir === null) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, ORGAN_VERDICTS_FILE), "utf8"));
    const verdicts = (parsed as { verdicts?: unknown } | null)?.verdicts;
    if (!Array.isArray(verdicts)) return [];
    return verdicts.filter(
      (v): v is PersistedVerdict =>
        typeof (v as PersistedVerdict | null)?.pkg === "string",
    );
  } catch {
    return [];
  }
}

/**
 * The longest operator-facing reason the panel will carry. `reason` is raw npm stderr
 * that is re-serialized into EVERY `/admin/version-info` response for as long as the
 * organ stays held back, so one pathological error line would otherwise tax every panel
 * load; the cut is marked so the operator knows the text was shortened, not lost.
 */
const MAX_REASON_CHARS = 300;

/** Control characters and bidi overrides/isolates/marks — see `cleanReason`. */
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * One line of plain, bounded text out of third-party npm output.
 *
 * Three distinct hazards, all of which reach the operator's DOM through
 * `held.textContent` (which stops markup, and nothing else):
 *  - npm's ERESOLVE output is a BLOCK; dropped into a one-line badge its newlines
 *    collapse to nothing and the words run together. Whitespace runs flatten to one
 *    space FIRST, so a newline becomes a word separator instead of disappearing.
 *  - U+202E and friends re-order every character that follows them — including the rest
 *    of the panel's own sentence, which the reason is interpolated into. A reason may
 *    describe the hold-back; it may never re-render the row around it. Terminal escapes
 *    (C0/C1) go the same way.
 *  - Length is unbounded at the source. Capped with a visible ellipsis.
 */
function cleanReason(raw: string): string {
  const flat = raw.replace(/\s+/g, " ").replace(UNSAFE_TEXT, "").trim();
  return flat.length > MAX_REASON_CHARS
    ? `${flat.slice(0, MAX_REASON_CHARS - 1).trimEnd()}…`
    : flat;
}

/**
 * The held-back explanation for ONE organ, or `null`.
 *
 * Matched by package name, so a verdict for an organ the panel no longer carries is
 * simply never found (a positional match would hang a dropped organ's reason on its
 * neighbour). A verdict that reached the installed version describes an adoption, not a
 * hold-back — reporting it would tell the operator a version is unreachable while they
 * are looking at the row running it.
 *
 * The reason is only ever presented for the release the row is ACTUALLY advertising. The
 * verdict records `target` — the version the ladder refused — and the panel compares it to
 * the live `available`. When they differ, the reason belongs to a different release and is
 * dropped: Codex was held back at 1.14.0 for `peer ouronet-core >=5.4.2`, and 1.15.0 may
 * well be the release that relaxes it, so "v1.15.0 not adopted on purpose — blocked by
 * peer ..." would be a flat falsehood about a version no deploy has ever attempted. The
 * row then falls back to its plain arrow, which is true: an update is available and
 * nothing has refused it. A missing `target` (a file from a deploy before this field) is
 * the same situation — the reason cannot be tied to any release — and degrades the same way.
 *
 * `available === null` (registry unreachable) is the one case where a recorded target is
 * reported as-is: the row names no version to contradict, so the last deploy's local
 * record is the only, and best, answer the panel has.
 */
function heldBackFor(
  verdicts: readonly PersistedVerdict[],
  pkg: string,
  installed: string,
  available: string | null,
): OrganHeldBack | null {
  const verdict = verdicts.find((v) => v.pkg === pkg);
  if (!verdict) return null;
  const kind =
    verdict.outcome === "held-back"
      ? ("held-back" as const)
      : verdict.outcome === "reverted"
        ? ("reverted" as const)
        : null;
  if (kind === null) return null;
  // A `reverted` verdict records `to` as the pin the build fell BACK to, which is the
  // installed version — so the held-back path's "the verdict reached what is installed,
  // therefore it adopted" shortcut must not apply to it.
  if (kind === "held-back" && typeof verdict.to === "string" && verdict.to === installed) {
    return null;
  }
  const recorded = typeof verdict.target === "string" ? cleanReason(verdict.target) : "";
  const target = recorded !== "" ? recorded : null;
  if (available !== null && target !== available) return null;
  const note = typeof verdict.note === "string" ? cleanReason(verdict.note) : "";
  if (kind === "reverted") {
    return {
      kind,
      target,
      reason: note !== "" ? note : "the image build failed with this version",
    };
  }
  return {
    kind,
    target,
    reason: note !== "" ? note : "the published release does not resolve against this build",
  };
}

/** Walk up from `startDir` looking for `<dir>/node_modules/<pkg>/package.json`. */
function walkUpForVersion(startDir: string, segments: string[]): string | null {
  let dir = startDir;
  for (;;) {
    const pkgPath = join(dir, "node_modules", ...segments, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
        return typeof parsed.version === "string" && parsed.version ? parsed.version : null;
      } catch {
        return null;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null; // reached filesystem root
    dir = parent;
  }
}

/**
 * The installed version of an organ package, read from its own package.json in
 * node_modules (the packages' `exports` maps don't expose `./package.json`, so a
 * direct path read is used).
 *
 * Walks up from **this module's own location first**, then from cwd. That covers BOTH
 * npm layouts: hoisted to the workspace root (`/app/node_modules/...`) and left nested
 * under the consuming workspace (`/app/apps/pythia/node_modules/...`) — npm chooses
 * either depending on how the dependency resolves. A cwd-only walk reported `"unknown"`
 * for a nested install, because the container's cwd is the workspace ROOT (`/app`) and
 * the walk only ever goes further up, never back down into `apps/pythia`.
 */
export function readInstalledOrganVersion(pkg: string): string {
  const segments = pkg.split("/");
  const here = dirname(fileURLToPath(import.meta.url));
  return (
    walkUpForVersion(here, segments) ?? walkUpForVersion(process.cwd(), segments) ?? "unknown"
  );
}

/**
 * The latest version PUBLISHED on npm (`dist-tags.latest`) for an organ package.
 * Returns `null` on any failure (offline, non-2xx, timeout, bad JSON). Uses the
 * abbreviated-packument accept header for a small response; not cached (a live check).
 */
export async function fetchLatestOrganVersion(
  pkg: string,
  opts: OrganVersionOpts = {},
): Promise<string | null> {
  const fetchImpl = opts.fetchImpl ?? (globalThis.fetch as FetchImpl);
  const timeoutMs = opts.timeoutMs ?? HEALTH_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`https://registry.npmjs.org/${pkg}`, {
      headers: { accept: "application/vnd.npm.install-v1+json" },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { "dist-tags"?: { latest?: unknown } };
    const latest = body["dist-tags"]?.latest;
    return typeof latest === "string" && latest ? latest : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Installed→available for every organ, with `updateAvailable` set only when the
 * registry is strictly newer. Runs the per-organ registry probes concurrently;
 * each degrades to `available: null` independently.
 *
 * `heldBack` carries the last deploy's verdict for organs whose advertised update was
 * deliberately not adopted, read once per call (not per organ) and best-effort — on
 * 2026-12-25 the panel advertised `Codex v1.13.0 → v1.14.0` with no hint that 1.14.0 is
 * unreachable until Khronoton accepts `ouronet-core` 5.x, and the operator had to ask.
 */
export async function collectOrganVersions(opts: OrganVersionOpts = {}): Promise<OrganVersion[]> {
  const verdicts = readOrganVerdicts(opts.env);
  return Promise.all(
    ORGAN_PACKAGES.map(async ({ key, pkg, label }) => {
      const installed = readInstalledOrganVersion(pkg);
      const available = await fetchLatestOrganVersion(pkg, opts);
      const updateAvailable =
        available !== null && installed !== "unknown" ? isNewer(available, installed) : false;
      const heldBack = heldBackFor(verdicts, pkg, installed, available);
      return { key, label, pkg, installed, available, updateAvailable, heldBack };
    }),
  );
}
