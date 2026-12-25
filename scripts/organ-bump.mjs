/**
 * The shared automaton-organ version resolver, used by BOTH the host deployer
 * (`deploy/host/pythia-deploy.sh`, inside its throwaway node container) and the dev
 * updater (`apps/pythia/src/deploy/devUpdate.ts`).
 *
 * Why this file exists: on 2026-12-25 Pythia deployed v3.3.15 while BOTH constructor
 * organs silently stayed on their old pins. The deploy ran ONE combined
 * `npm install codex@latest khronoton-core@latest`, npm treats that as all-or-nothing,
 * and Codex's peer conflict took Khronoton down with it — five Khronoton releases lost
 * to another package's problem. Worse, when `@latest` could not resolve, the script
 * adopted NOTHING, even though every Codex up to 1.13.0 resolved fine against the
 * installed `ouronet-core`. See `docs/work/organ-version-adoption/design.md`.
 *
 * Why plain ESM and not TypeScript: the host deployer bumps the pins in step 1, BEFORE
 * the image build, in a throwaway `node:22-alpine` container — no `dist/` exists and no
 * `tsc` can run at that point. Plain `.mjs` is the only thing executable there.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

/** The workspace whose dependencies the organs are pinned in. */
export const ORGAN_WORKSPACE = "@ancientpantheon/pythia";

/**
 * The organs a deploy bumps — the SINGLE source of truth. Before this file the list
 * lived twice (host deployer + `devUpdate.ts`) with no test tying them together, which
 * is the structural cause under the incident: host and dev could and did drift.
 * `apps/pythia/tests/organConsistency.test.ts` fails if this drifts from the panel.
 */
export const ORGAN_PACKAGES = ["@ancientpantheon/codex", "@ancientpantheon/khronoton-core"];

/**
 * Pull the UNSATISFIED peer requirement out of an npm ERESOLVE block:
 * `{ pkg, range }`, or `null` when the text holds no peer conflict (the caller then
 * falls through to the version walk rather than guessing).
 *
 * The anchoring on `Could not resolve dependency:` is load-bearing, not tidiness.
 * npm's `Found:` block names the SAME package at the range already installed
 * (`@ouronet/ouronet-core@"^4.6.0"`), and can carry its own `peer` lines. A parse that
 * takes the first match it sees answers `^4.6.0` — the version that is already there —
 * which turns rung 2 into a no-op that reports success while changing nothing. That is
 * the silent non-adoption this whole file exists to end.
 */
export function parseBlockingPeer(stderr) {
  if (typeof stderr !== "string" || stderr === "") return null;
  const marker = stderr.lastIndexOf("Could not resolve dependency:");
  const scope = marker === -1 ? stderr : stderr.slice(marker);
  // Every line may carry npm's `npm ERR! ` / `npm error ` prefix and leading indent.
  const m = /^(?:npm (?:ERR!|error)\s*)?\s*peer\s+(\S+)@"([^"]+)"\s+from\s/m.exec(scope);
  if (!m) return null;
  return { pkg: m[1], range: m[2] };
}

/**
 * How many walk-back attempts rung 3 is allowed. Each one is a real `npm install`, so
 * this is a time budget, not a taste: an organ with a long published tail must not turn
 * one deploy into an afternoon. The organ we actually care about today (Codex) lands on
 * its answer at the first candidate.
 */
export const DEFAULT_MAX_CANDIDATES = 5;

/**
 * Dotted numeric parts, or `null` when unparseable. Mirrors `admin/versionInfo.ts`.
 *
 * Prereleases are unparseable BY DESIGN — an unattended deploy never adopts one. That
 * rule used to govern only rung 3's candidate list, so a prerelease sitting on the
 * `latest` dist-tag was installed by rung 1 without a second thought; `isPrerelease`
 * below is what extends the rule to every rung.
 */
function parts(v) {
  if (typeof v !== "string" || v === "") return null;
  if (v.includes("-")) return null; // prerelease: never adopted by an unattended deploy
  const nums = v.split(".").map((p) => Number(p));
  if (nums.length < 1 || nums.some((n) => !Number.isFinite(n))) return null;
  return nums;
}

/** Whether a version string carries a prerelease tail (`2.0.0-rc.1`). */
function isPrerelease(v) {
  return typeof v === "string" && v.includes("-");
}

/** -1 / 0 / 1 on the dotted numeric ordering. Unparseable sorts last. */
function compareVersions(a, b) {
  const x = parts(a);
  const y = parts(b);
  if (!x) return y ? 1 : 0;
  if (!y) return -1;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const dx = x[i] ?? 0;
    const dy = y[i] ?? 0;
    if (dx !== dy) return dx > dy ? 1 : -1;
  }
  return 0;
}

/**
 * The rung-3 walk-back list: published releases STRICTLY newer than what is installed,
 * newest first, minus `latest` (rung 1 already tried it), capped at `max`.
 *
 * The `> installed` floor is the invariant: the ladder can move an organ forward or
 * leave it alone, never backward. A deploy that quietly downgraded a working pin would
 * be a worse incident than the one this file fixes.
 */
export function candidateVersions({ published, installed, latest, max = DEFAULT_MAX_CANDIDATES }) {
  const list = Array.isArray(published) ? published : [];
  return list
    .filter((v) => parts(v) !== null)
    .filter((v) => v !== latest)
    .filter((v) => compareVersions(v, installed) > 0)
    .sort((a, b) => compareVersions(b, a))
    .slice(0, Math.max(0, max));
}

/** Last line of npm's noise, for a verdict note when there is no peer to name. */
function failureSummary(stderr) {
  const lines = String(stderr ?? "")
    .split(/\r?\n/)
    .map((l) => l.replace(/^npm (?:ERR!|error)\s?/, "").trim())
    .filter((l) => l !== "");
  return lines.length > 0 ? lines[lines.length - 1] : "install attempt failed";
}

/**
 * Attempt ONE organ, in isolation, and return a verdict. Never throws and never
 * rejects: the whole reason the combined install is gone is that Codex's conflict took
 * Khronoton down with it, and a throw here would reintroduce that coupling one layer up.
 *
 * The ladder, stopping at the first success:
 *   1. `@latest` — the happy path, unchanged behavior when nothing conflicts. Skipped
 *      when `latest` is a prerelease or is not strictly newer than what is installed:
 *      the never-backward floor governs EVERY rung, not only rung 3.
 *   2. `@latest` + the blocking peer parsed out of ERESOLVE — "pull whatever
 *      dependencies are needed". Best-effort; no parse means fall through, not guess.
 *      Only ever moves a peer the manifests already declare (the name comes from parsed
 *      error text), and re-pins it to a bounded range afterwards.
 *   3. Walk the published list newest-first, floored at the installed version.
 *
 * `to` is always read back from the TREE after a success, never copied from
 * `dist-tags.latest` — which is `null` whenever `npm view` failed, and a claim rather
 * than a fact even when it did not.
 *
 * Each failed attempt leaves the tree untouched (npm install is atomic per invocation),
 * so a failed rung costs time and nothing else.
 *
 * Deliberately NOT `--force` / `--legacy-peer-deps`: those would install an organ
 * against a dependency the organ itself declares unsupported. `tsc` catches type-level
 * breakage but not runtime breakage, and the blue-green gate only probes `/healthz`, so
 * a broken organ would reach production looking healthy. For a service holding custody
 * of third-party signed transactions, being one release behind beats knowingly shipping
 * an unsupported combination — and the verdict says so out loud instead of pretending.
 */
export async function bumpOrgan({
  pkg,
  run,
  listVersions,
  installedVersion = null,
  readInstalled = () => null,
  isKnownDependency = (p) => isDeclaredDependency(p),
  max = DEFAULT_MAX_CANDIDATES,
}) {
  const from = installedVersion;
  let published = [];
  let latest = null;
  let blocking = null;
  let note = "";
  let registryNote = "";

  try {
    const info = (await listVersions(pkg)) ?? {};
    published = Array.isArray(info.published) ? info.published : [];
    latest = typeof info.latest === "string" ? info.latest : null;
  } catch (err) {
    // Best-effort: a registry hiccup costs us rung 3's candidate list, not the deploy.
    registryNote = `registry lookup failed: ${err instanceof Error ? err.message : String(err)}`;
    note = registryNote;
  }

  /**
   * What the organ sits at RIGHT NOW, read from the tree rather than from `dist-tags`.
   *
   * This is what makes a successful install honest when `npm view` failed: `latest` is
   * then `null`, and reporting `to: null` produced "1.8.1 (unchanged) [adopted]" — a
   * claim of adoption and of no movement in one line — while an organ that was already
   * current was classed `adopted`, arming the deployer's revert path against a tree
   * identical to `origin/main`. Injectable so it is testable without a real install;
   * `main` passes the real `installedVersionOf`.
   */
  const installedOf = async (p) => {
    try {
      const v = await readInstalled(p);
      return typeof v === "string" && v !== "" ? v : null;
    } catch {
      return null; // bumpOrgan must never throw — one organ cannot abort the run.
    }
  };
  const installedNow = () => installedOf(pkg);

  /** Conservative by construction: anything but a clear `true` means "do not install it". */
  const knownDependency = (p) => {
    try {
      return isKnownDependency(p) === true;
    } catch {
      return false;
    }
  };

  const attempt = async (specs) => {
    try {
      const res = (await run(specs)) ?? {};
      return { code: typeof res.code === "number" ? res.code : 1, stderr: res.stderr ?? "" };
    } catch (err) {
      return { code: 1, stderr: err instanceof Error ? err.message : String(err) };
    }
  };

  /**
   * Replace npm's requirement with a BOUNDED range around the version actually installed,
   * once rung 2 has resolved.
   *
   * Rung 2 has to pass the peer requirement through verbatim, because that is the thing
   * npm resolves against — but the install also SAVES a range into the manifest, and what
   * it saves depends on the operator. Measured on npm 9.2.0: `pkg@">=7.5.0"` is saved as
   * `^7.8.6` (normalized around the resolved version), while `pkg@"<=7.5.0"` is saved
   * VERBATIM. So a curated `^4.6.0` really can be replaced by a raw range out of parsed
   * error text — unbounded upward, or pinning a shared dependency downward. On the host
   * `git reset --hard` discards that manifest each deploy; `devUpdate.ts` runs this same
   * resolver against a developer's real checkout, where it survives and gets committed.
   *
   * Re-pinning explicitly makes the saved range independent of npm's version and of any
   * `save-prefix` / `save-exact` setting, at the cost of one extra install on a rung that
   * only ever fires after a peer conflict.
   */
  const repinPeer = async (peer) => {
    const installed = await installedOf(peer.pkg);
    if (installed === null) {
      return ` (its installed version could not be read, so npm's own range stayed in the manifest)`;
    }
    const bounded = `^${installed}`;
    const res = await attempt([`${peer.pkg}@${bounded}`]);
    return res.code === 0
      ? ` and re-pinning it to "${bounded}"`
      : ` (re-pinning it to "${bounded}" failed, so npm's own range stayed in the manifest)`;
  };

  const adopted = async (requested, why) => {
    const to = (await installedNow()) ?? requested ?? null;
    return {
      pkg,
      from,
      target: latest,
      to,
      outcome: to !== null && to === from ? "already-current" : "adopted",
      note: registryNote ? `${why} (${registryNote})` : why,
    };
  };

  /**
   * The never-backward floor, applied BEFORE rung 1 — not only inside rung 3.
   *
   * `DEPLOY.md`, the design and `candidateVersions`' own doc all promise the ladder never
   * moves an organ backward, but rungs 1 and 2 install `@latest` without ever comparing
   * it to `from`. A `latest` dist-tag that moved backward (a rollback after a bad publish)
   * therefore DOWNGRADED a working pin and reported `adopted` — and since the panel then
   * sees `installed === available`, the downgrade is invisible. Same for a prerelease
   * tagged `latest`: rung 1 installed it into a service holding signing custody.
   *
   * `null` means "@latest is fine to attempt". A reason string means skip rungs 1 AND 2
   * (rung 2 installs `@latest` too) and fall through to the walk, which is floored.
   * An unknown or unparseable `latest` (a registry hiccup) is NOT a skip: nothing can be
   * compared, and refusing to install would reinstate the non-adoption this file ends.
   */
  const alreadyAtLatest =
    parts(latest) !== null && parts(from) !== null && compareVersions(latest, from) === 0;
  const latestSkip = (() => {
    if (isPrerelease(latest)) {
      return `@latest (${latest}) is a prerelease — never adopted by an unattended deploy`;
    }
    if (parts(latest) === null || parts(from) === null) return null;
    if (compareVersions(latest, from) > 0) return null;
    return alreadyAtLatest
      ? `already at @latest (${latest})`
      : `@latest (${latest}) is not newer than the installed ${from} — the ladder never moves an organ backward`;
  })();

  // Already at @latest: nothing to install, and saying so costs no `npm install` at all.
  if (alreadyAtLatest) {
    return { pkg, from, target: latest, to: from, outcome: "already-current", note: latestSkip };
  }
  if (latestSkip !== null) note = latestSkip;

  // Rung 1 — @latest.
  if (latestSkip === null) {
    const first = await attempt([`${pkg}@latest`]);
    if (first.code === 0) return await adopted(latest, "resolved at @latest");
    blocking = parseBlockingPeer(first.stderr);
    note = blocking
      ? `blocked by peer ${blocking.pkg}@"${blocking.range}"`
      : failureSummary(first.stderr);
  }

  // Rung 2 — @latest plus the blocking peer bumped to something that satisfies it.
  // npm accepts a range as an install spec, so the requirement is passed through
  // verbatim rather than being re-derived (and possibly mis-derived) here.
  //
  // The peer NAME comes out of parsed error text, so it is only ever allowed to move a
  // dependency the manifests ALREADY declare — never to grow the direct-dependency
  // surface of a service holding signing custody. An undeclared peer falls through to the
  // walk, which is the honest answer rather than a guess.
  if (blocking) {
    if (!knownDependency(blocking.pkg)) {
      note = `${note} — ${blocking.pkg} is not a declared dependency of ${ORGAN_WORKSPACE} or the workspace root, so it was not added from npm's error text`;
    } else {
      const withPeer = await attempt([`${pkg}@latest`, `${blocking.pkg}@${blocking.range}`]);
      if (withPeer.code === 0) {
        const repinned = await repinPeer(blocking);
        return await adopted(
          latest,
          `resolved after bumping ${blocking.pkg} to "${blocking.range}"${repinned}`,
        );
      }
    }
  }

  // Rung 3 — the newest release that resolves, never below what is installed.
  for (const version of candidateVersions({ published, installed: from, latest, max })) {
    const walk = await attempt([`${pkg}@${version}`]);
    if (walk.code === 0) {
      return await adopted(
        version,
        `adopted ${version} because @latest${latest ? ` (${latest})` : ""} is unresolvable — ${note}`,
      );
    }
  }

  return { pkg, from, target: latest, to: null, outcome: "held-back", note };
}

/** The tag that opens every flat held-back record. Grepped for, verbatim, in bash. */
export const HELD_BACK_TAG = "ORGAN-HELDBACK";

/**
 * The tag that opens the per-organ JSON line on stdout.
 *
 * It is for the operator's log ONLY. It used to be the panel's source of truth, recovered
 * by `sed -n 's/^ORGAN-VERDICT //p'` over a stream that also carries npm's raw stdout and
 * stderr verbatim — so any line a package's postinstall happens to open with that prefix
 * was concatenated into the file the panel reads, breaking `JSON.parse` and silently
 * ending the panel's explanations for good. `--verdict-out` writes that file here instead.
 */
export const VERDICT_TAG = "ORGAN-VERDICT";

/**
 * ONE held-back organ as a flat, tab-separated record the host deployer can read with
 * `while IFS=$'\t' read`, or `null` for any organ that actually moved.
 *
 *   ORGAN-HELDBACK \t <pkg> \t <installed version> \t <reason>
 *
 * Four fields, in that order. There is deliberately no target-version field: a
 * held-back verdict has no `to` by definition (nothing was adopted), and the version
 * the operator needs is already named inside `<reason>` as the blocking requirement.
 *
 * Why this exists alongside `ORGAN-VERDICT {json}`: the deployer first recovered the
 * held-back summary by sed-ing the JSON line on the assumption that `note` is the LAST
 * key of the verdict object. Reordering the keys here — a change no test could have
 * caught — would silently stop matching and restore the incident's defining symptom,
 * a deploy that says nothing about the organ it left behind. The JSON line stays for
 * consumers that genuinely want structure (the panel's verdict file); bash gets this.
 *
 * Every field is flattened to one line: the reason is raw npm output, so an embedded
 * newline would split the record in two and a tab would shift every later field.
 */
export function formatHeldBackLine(verdict) {
  if (!verdict || verdict.outcome !== "held-back") return null;
  const field = (value) =>
    String(value ?? "")
      .replace(/[\t\r\n]+/g, " ")
      .trim();
  return [
    HELD_BACK_TAG,
    field(verdict.pkg) || "unknown",
    field(verdict.from) || "unknown",
    field(verdict.note) || "no reason reported",
  ].join("\t");
}

/**
 * The human summary the deployer prints at the end of the bump phase and again in the
 * closing summary. One line per organ, so a held-back organ is readable next to an
 * adopted one without scrolling back through the build output.
 */
export function formatVerdicts(verdicts) {
  const rows = Array.isArray(verdicts) ? verdicts : [];
  if (rows.length === 0) return "organ bump: no organs attempted";
  const width = Math.max(...rows.map((v) => String(v.pkg).length));
  const mark = { adopted: "✓", "already-current": "=", "held-back": "⚠" };
  const lines = rows.map((v) => {
    const move = v.to ? `${v.from ?? "?"} → ${v.to}` : `${v.from ?? "?"} (unchanged)`;
    return `  ${mark[v.outcome] ?? "·"} ${String(v.pkg).padEnd(width)}  ${move}  [${v.outcome}]${
      v.note ? ` — ${v.note}` : ""
    }`;
  });
  return ["organ bump verdicts:", ...lines].join("\n");
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * What the organ sits at today — the floor the ladder may never go below.
 *
 * node_modules first (the truth), then the range declared in the workspace manifest.
 * That fallback is not a nicety: the host bumps pins in a throwaway container against a
 * freshly `git reset` tree where node_modules may not exist, and an unknown floor
 * filters EVERY rung-3 candidate away — silently reinstating the non-adoption this file
 * exists to fix, in the one environment that matters.
 */
export function installedVersionOf(pkg, root = repoRoot()) {
  // Workspace BEFORE root — this is node's own resolution order from the consuming
  // workspace, and it is load-bearing: rung 2 installs the blocking peer with
  // `-w @ancientpantheon/pythia`, so npm nests it under `apps/pythia/node_modules` while
  // the root keeps whatever version another organ requires. Asking root first answers for
  // the wrong consumer and reports a stale version for the package just installed.
  for (const base of [join(root, "apps", "pythia"), root]) {
    const found = readJson(join(base, "node_modules", ...pkg.split("/"), "package.json"));
    if (found && typeof found.version === "string" && found.version !== "") return found.version;
  }
  const manifest = readJson(join(root, "apps", "pythia", "package.json"));
  const range = manifest?.dependencies?.[pkg] ?? manifest?.devDependencies?.[pkg];
  if (typeof range !== "string") return null;
  const floor = /(\d+\.\d+\.\d+)/.exec(range);
  return floor ? floor[1] : null;
}

/**
 * Whether `pkg` is ALREADY a declared dependency of the organ workspace or of the
 * workspace root — the question rung 2 must answer before installing a package whose name
 * it read out of npm's error text. See `repinPeer` / rung 2 in `bumpOrgan`.
 */
export function isDeclaredDependency(pkg, root = repoRoot()) {
  const fields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
  for (const path of [join(root, "apps", "pythia", "package.json"), join(root, "package.json")]) {
    const manifest = readJson(path);
    if (!manifest) continue;
    for (const field of fields) {
      const range = manifest?.[field]?.[pkg];
      if (typeof range === "string" && range !== "") return true;
    }
  }
  return false;
}

/** Repo root, derived from this file's own location (`<root>/scripts/`). */
export function repoRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

/**
 * The npm executable to spawn, named explicitly so NO shell is involved.
 *
 * The only reason the spawns ever asked for `shell: true` was that npm is `npm.cmd` on
 * Windows — but Node does not quote individual arguments under a shell, and rung 2's real
 * argument is `@ouronet/ouronet-core@>=5.4.2`. Under cmd.exe `>` is a redirect operator,
 * so that attempt created a file named `=5.4.2` and mangled the rest of the command line;
 * the range is `[^"]+`, so it can equally carry `&`, `|` or `&&`. `spawnSync` runs a
 * named `.cmd` without a shell, which removes the whole class of problem.
 */
export function npmBinary(platform = process.platform) {
  return platform === "win32" ? "npm.cmd" : "npm";
}

/**
 * The argument vector of EVERY install attempt — a pure function so the one invariant the
 * whole design rests on can be pinned by a test.
 *
 * `-w ORGAN_WORKSPACE` is that invariant. The nesting that lets Codex 1.14.0 and Khronoton
 * 0.36.0 coexist — `@ouronet/ouronet-core` 5.5.0 under `apps/pythia`, 4.6.0 at the root —
 * exists only because the bump touches that ONE workspace's dependency while the root
 * manifest keeps `^4.6.0`. Drop or change `-w` and the install moves the root pin, the
 * nesting collapses, and Khronoton loses the version it declares support for — invisible
 * to the suite, to `tsc`, and to the blue-green `/healthz` gate.
 *
 * Specs come first: npm reads positional specs before flags, and `-w` consumes the NEXT
 * argument, so a spec appended after it would silently become the workspace name.
 */
export function installArgs(specs) {
  const list = Array.isArray(specs) ? specs : [specs];
  return ["install", ...list, "-w", ORGAN_WORKSPACE, "--no-audit", "--no-fund"];
}

/**
 * Real registry lookup. `npm view <pkg> --json` carries both the full published
 * `versions` array and `dist-tags.latest` in one request. Best-effort by contract:
 * `bumpOrgan` treats a throw here as "no rung 3", not as a deploy failure.
 */
function npmListVersions(pkg, cwd) {
  const res = spawnSync(npmBinary(), ["view", pkg, "--json"], {
    cwd,
    encoding: "utf8",
  });
  if (res.status !== 0) throw new Error(`npm view ${pkg} exited with ${res.status}`);
  const body = JSON.parse(res.stdout);
  return { published: body.versions ?? [], latest: body["dist-tags"]?.latest ?? null };
}

/**
 * Real install attempt. Streams npm's output so the deploy log shows the work, and
 * returns the captured stderr so the ERESOLVE parse has something to read.
 */
function npmInstall(specs, cwd) {
  const args = installArgs(specs);
  console.log(`$ npm ${args.join(" ")}`);
  const res = spawnSync(npmBinary(), args, {
    cwd,
    encoding: "utf8",
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  return { code: res.status ?? 1, stderr: res.stderr ?? "" };
}

/**
 * Parse the CLI arguments: the organs to attempt, and where to write the verdict file.
 *
 * `--verdict-out <path>` has to CONSUME its value. `main` used to pick organs with
 * `argv.filter((a) => !a.startsWith("-"))`, and a path does not start with `-`, so the
 * path itself would have become the one and only "organ" the deploy attempted.
 */
function parseArgs(argv) {
  const list = Array.isArray(argv) ? [...argv] : [];
  const organs = [];
  let verdictOut = null;
  for (let i = 0; i < list.length; i++) {
    const arg = String(list[i]);
    if (arg === "--verdict-out") {
      verdictOut = i + 1 < list.length ? String(list[i + 1]) : null;
      i++;
      continue;
    }
    if (arg.startsWith("--verdict-out=")) {
      verdictOut = arg.slice("--verdict-out=".length);
      continue;
    }
    if (arg.startsWith("-")) continue;
    organs.push(arg);
  }
  return { organs, verdictOut };
}

/**
 * Write `{"verdicts":[...]}` where the admin panel reads it — temp file first, then
 * `rename`, which is atomic on the same filesystem so a panel loaded mid-deploy never
 * sees half a file (and the rename REPLACES any symlink at the destination rather than
 * writing through it).
 */
function writeVerdictFile(path, verdicts) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ verdicts })}\n`);
  renameSync(tmp, path);
}

/**
 * CLI entry: attempt every organ INDEPENDENTLY and report.
 *
 * Exit codes (the deployer's `BUMPED` gate reads these — see T2):
 *   0 — at least one organ was adopted; the tree changed.
 *   3 — nothing adopted. NOT an error: every organ was already current or held back,
 *       and a held-back organ is still a successful deploy. The tree is unchanged, so
 *       the build-failure revert path has nothing to revert.
 *   1 — could not run at all (thrown out of here, handled below). The deployer keeps the
 *       pins committed on main.
 *
 * `overrides` exists for the tests: with `run`/`listVersions` hardcoded, the exit-code
 * contract above — which is what arms the deployer's revert path — could not be exercised
 * without firing real installs against the checkout. Production passes nothing.
 */
export async function main(argv = process.argv.slice(2), overrides = {}) {
  const cwd = repoRoot();
  const run = overrides.run ?? ((specs) => npmInstall(specs, cwd));
  const listVersions = overrides.listVersions ?? ((p) => npmListVersions(p, cwd));
  const installedVersion = overrides.installedVersion ?? ((p) => installedVersionOf(p, cwd));
  const isKnownDependency = overrides.isKnownDependency ?? ((p) => isDeclaredDependency(p, cwd));
  const parsed = parseArgs(argv);
  const verdictOut = overrides.verdictOut ?? parsed.verdictOut;
  const organs = parsed.organs.length > 0 ? parsed.organs : ORGAN_PACKAGES;
  const verdicts = [];

  for (const pkg of organs) {
    const from = await installedVersion(pkg);
    console.log(`→ ${pkg} (installed ${from ?? "unknown"})`);
    const verdict = await bumpOrgan({
      pkg,
      run,
      listVersions,
      installedVersion: from,
      // Read AFTER each successful attempt, so `to` is what the tree actually holds
      // rather than what `dist-tags.latest` claimed before the install.
      readInstalled: installedVersion,
      isKnownDependency,
    });
    verdicts.push(verdict);
    // Machine-readable, one line per organ, for the operator's log and the dev log. NOT
    // the panel's source of truth any more — `--verdict-out` is (see VERDICT_TAG).
    console.log(`${VERDICT_TAG} ${JSON.stringify(verdict)}`);
    // ...and the flat, tab-separated twin for the deployer's bash, which must not have
    // to parse JSON to tell the operator which organ stayed put (see formatHeldBackLine).
    // Printed UNINDENTED on purpose: bash greps `^ORGAN-HELDBACK` + an immediate tab.
    const heldBackLine = formatHeldBackLine(verdict);
    if (heldBackLine !== null) console.log(heldBackLine);
  }

  console.log(`\n${formatVerdicts(verdicts)}`);

  // The panel's file, written by the resolver itself — never recovered from this console
  // stream again. Written even when NOTHING was adopted: a held-back-only run is exactly
  // the run that has to explain itself. Never written when there is no verdict at all,
  // because an empty verdict set would truncate the last deploy's explanation; and a
  // failure to write is NOT "could not run" — the pins did move, so the exit code stands.
  if (verdictOut && verdicts.length > 0) {
    try {
      writeVerdictFile(verdictOut, verdicts);
      console.log(`→ organ verdicts written to ${verdictOut}`);
    } catch (err) {
      console.error(
        `⚠ could not write the organ verdict file (${verdictOut}): ${
          err instanceof Error ? err.message : String(err)
        } — the previous one is left alone`,
      );
    }
  }

  const adopted = verdicts.filter((v) => v.outcome === "adopted");
  return adopted.length > 0 ? 0 : 3;
}

// Only when executed directly — importing this module (tests, devUpdate) must never
// fire real installs.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`organ bump could not run: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
}
