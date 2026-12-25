import { describe, it, expect } from "vitest";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { basename, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
// The READER's half of the verdict contract, imported rather than retyped: a renamed
// file or a moved state dir must break this test, not the panel in production.
import { ORGAN_VERDICTS_FILE } from "../src/admin/organVersions.js";
import { stateDir } from "../src/deploy/spool.js";

/**
 * The organ list must be the SAME list everywhere it is spoken.
 *
 * Why this test exists: on 2026-12-25 Pythia deployed v3.3.15 successfully while BOTH
 * constructor organs silently stayed on their old pins. Underneath the npm-level defects
 * sat a structural one — the organ list was DUPLICATED (host deployer in bash, dev
 * updater in TypeScript, admin panel in a third place) with no test tying the copies
 * together. `scripts/organ-bump.mjs` collapsed the bumping half into one resolver; this
 * test is what keeps the panel's half from drifting away from it again. The drift it
 * guards is not theoretical: a panel that lists an organ the bumper never touches
 * advertises "update available" forever for a version no deploy will ever adopt, which is
 * precisely the symptom the operator reported.
 *
 * Like `dockerEnvConsistency.test.ts`, this parses the real files ON DISK rather than
 * importing them. The host deployer is bash and cannot be imported at all, and for the
 * two module files the point is to catch a drifted literal, not to re-assert whatever the
 * module happens to export.
 *
 * See `docs/work/organ-version-adoption/design.md`.
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const RESOLVER = join(REPO_ROOT, "scripts", "organ-bump.mjs");
const HOST_DEPLOYER = join(REPO_ROOT, "deploy", "host", "pythia-deploy.sh");
const PANEL = join(REPO_ROOT, "apps", "pythia", "src", "admin", "organVersions.ts");
const SERVICE_MANIFEST = join(REPO_ROOT, "apps", "pythia", "package.json");
const ROOT_MANIFEST = join(REPO_ROOT, "package.json");
const DEPLOY_DOC = join(REPO_ROOT, "DEPLOY.md");

const read = (path: string): string => readFileSync(path, "utf8");

/**
 * The head of an `export const ORGAN_PACKAGES = [` declaration. Anchored on the
 * `export const` (not the bare identifier) because both files also mention
 * `ORGAN_PACKAGES` in prose and at their use sites.
 */
const ORGAN_PACKAGES_DECL = /export const ORGAN_PACKAGES\b[^=]*=\s*\[/;

/**
 * The `@ancientpantheon/*` names inside an `ORGAN_PACKAGES` literal. Deliberately
 * indifferent to whether the entries are bare strings (the resolver) or objects (the
 * panel) — the two shapes are each right for their consumer, and this test is about the
 * SET, not the shape.
 */
function organPackagesIn(text: string): string[] {
  // The `=` is load-bearing: the panel declares `ORGAN_PACKAGES: readonly OrganPackage[] =`,
  // so opening at the first `[` after the identifier lands inside the TYPE annotation and
  // yields an empty list — a parse that would make every assertion below vacuously pass.
  const decl = ORGAN_PACKAGES_DECL.exec(text);
  if (!decl) throw new Error("no `export const ORGAN_PACKAGES = [...]` declaration found");
  const open = decl.index + decl[0].length;
  const close = text.indexOf("]", open);
  if (close === -1) throw new Error("`ORGAN_PACKAGES` array literal is unterminated");
  const names = [...text.slice(open, close).matchAll(/["'](@ancientpantheon\/[a-z0-9-]+)["']/g)].map(
    (m) => m[1],
  );
  return [...new Set(names)].sort();
}

/** An `@ancientpantheon/<name>` package token with whatever version spec is attached. */
const ORGAN_SPEC = /@ancientpantheon\/[a-z0-9-]+(?:@[^\s"'`;&|]+)?/g;

/** A line that installs packages: `npm install`, its `npm i` alias, or `npm add`. */
const NPM_INSTALL_LINE = /\bnpm\s+(?:install|i|add)\b/;

/**
 * Organ installs a file performs ITSELF, rather than through the shared resolver.
 *
 * The incident install was `npm install <organ-a>@latest <organ-b>@latest` — atomic, so
 * one organ's peer conflict took the other down with it. The invariant is "no organ
 * install left in bash", so this deliberately does NOT key on that command's exact
 * spelling: an untagged `npm install @ancientpantheon/codex`, or a hand-pinned
 * `@ancientpantheon/codex@^1.14.0`, is the same defect — a second organ list, installed
 * outside the ladder — and matching only `<organ>@latest` let both through while
 * `scripts/organ-bump.mjs` sat on the next line keeping the companion assertion true.
 *
 * Two scans, because an install can hide in either place:
 *  - any organ token on a line that invokes npm install (any tag, or none at all);
 *  - any `<organ>@latest` token ANYWHERE, since a package list assembled into a variable
 *    is installed on a different line than the one that names the organs.
 * The resolver's own invocation line is exempt — that is the sanctioned way to move pins.
 */
function organInstallsIn(text: string): string[] {
  const found = new Set<string>();
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.includes("organ-bump.mjs")) continue;
    const installs = NPM_INSTALL_LINE.test(line);
    for (const m of line.matchAll(ORGAN_SPEC)) {
      if (installs || m[0].endsWith("@latest")) found.add(m[0]);
    }
  }
  return [...found].sort();
}

/** Splice an extra entry into a file's `ORGAN_PACKAGES` literal — drift, in memory only. */
function withExtraOrgan(text: string, entry: string): string {
  const drifted = text.replace(ORGAN_PACKAGES_DECL, (decl) => `${decl}${entry}`);
  if (drifted === text) throw new Error("drift splice matched nothing");
  return drifted;
}

/** Names of the packages this repo publishes itself, read from its own workspaces. */
function firstPartyPackages(): Set<string> {
  const globs: string[] = JSON.parse(read(ROOT_MANIFEST)).workspaces ?? [];
  const names = new Set<string>();
  for (const glob of globs) {
    if (!glob.endsWith("/*")) continue;
    const dir = join(REPO_ROOT, glob.slice(0, -2));
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      const manifest = join(dir, entry, "package.json");
      if (!existsSync(manifest)) continue;
      const name = JSON.parse(read(manifest)).name;
      if (typeof name === "string") names.add(name);
    }
  }
  return names;
}

/**
 * The last path segment of the dir `readOrganVerdicts` looks in — `stateDir()`'s
 * `<base>/state` shape, derived rather than retyped so a move of the reader's dir shows
 * up here as a failure instead of as a panel that silently finds nothing.
 */
const READER_STATE_SUBDIR = basename(stateDir({ PYTHIA_DEPLOY_DIR: "/base" }) as string);

/**
 * The host deployer's resolver invocation, as ONE logical line.
 *
 * Bash continues `docker run ... \` across physical lines, so a physical-line scan sees
 * the mount flags and the resolver's own args as unrelated text and could never check
 * that the verdict path it passes is actually inside a mounted dir.
 */
function resolverInvocation(text: string): string {
  const line = text
    .replace(/\\\n\s*/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => !l.startsWith("#") && l.includes("scripts/organ-bump.mjs"));
  if (line === undefined) {
    throw new Error("the host deployer never invokes `scripts/organ-bump.mjs`");
  }
  return line;
}

/** Strip one layer of shell quoting from a token. */
const unquote = (token: string): string => token.replace(/^["']|["']$/g, "");

/**
 * Where `--verdict-out` points, translated back to a HOST path through the invocation's
 * own `-v <host>:<container>` mounts. The resolver runs inside a throwaway container, so
 * the path it is handed is a CONTAINER path; comparing that to `$STATE_DIR` directly
 * would either pass by accident or fail for the wrong reason.
 */
function verdictOutHostPath(invocation: string): string {
  const flag = /--verdict-out(?:=|\s+)(\S+)/.exec(invocation);
  if (!flag) {
    throw new Error(`no \`--verdict-out\` in the resolver invocation: ${invocation}`);
  }
  const out = unquote(flag[1]);
  for (const m of invocation.matchAll(/-v\s+("?[^":\s]+"?):("?[^":\s]+"?)/g)) {
    const host = unquote(m[1]);
    const container = unquote(m[2]);
    if (out === container || out.startsWith(`${container}/`)) {
      return host + out.slice(container.length);
    }
  }
  return out;
}

/** The deployer's own state dir, as `<base-var>/<subdir>` — the WRITER's half. */
function deployerStateSubdir(text: string): string {
  const m = /^STATE_DIR="\$\{?[A-Z_]+\}?\/([a-z-]+)"\s*$/m.exec(text);
  if (!m) throw new Error('no `STATE_DIR="$<base>/<subdir>"` assignment in the host deployer');
  return m[1];
}

/**
 * The basename the deployer PUBLISHES into the state dir — the filename the panel will
 * actually open. This is the writer's half of the contract; the `--verdict-out` path the
 * resolver is handed is an internal staging detail and deliberately a different name.
 */
function publishedVerdictBasename(text: string): string {
  const m = /mv\s+-f\s+"\$VERDICT_TMP"\s+"\$STATE_DIR\/([A-Za-z0-9._-]+)"/.exec(text);
  if (!m) {
    throw new Error('no `mv -f "$VERDICT_TMP" "$STATE_DIR/<file>"` publication in the host deployer');
  }
  return m[1];
}

/** The `-v <host>:<container>` mounts on a docker invocation, as host paths. */
function mountedHostPaths(invocation: string): string[] {
  return [...invocation.matchAll(/-v\s+("?[^":\s]+"?):("?[^":\s]+"?)/g)].map((m) => unquote(m[1]));
}

/** Organs listed for bumping that the service does not actually depend on. */
function notDependedOn(organs: readonly string[], manifestText: string): string[] {
  const manifest = JSON.parse(manifestText);
  const declared = new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.devDependencies ?? {}),
  ]);
  return organs.filter((pkg) => !declared.has(pkg)).sort();
}

/** The organs the panel shows that a deploy is expected to bump: third-party only. */
function panelOrgansToBump(panelText: string, firstParty: ReadonlySet<string>): string[] {
  return organPackagesIn(panelText).filter((pkg) => !firstParty.has(pkg));
}

describe("the organ list does not drift between its speakers", () => {
  it("parses a non-empty organ list out of both the resolver and the panel", () => {
    // Sanity, in the spirit of dockerEnvConsistency: a regex regression here would make
    // every assertion below vacuously pass on two empty arrays.
    const resolverOrgans = organPackagesIn(read(RESOLVER));
    const panelOrgans = organPackagesIn(read(PANEL));
    expect(resolverOrgans.length).toBeGreaterThan(1);
    expect(panelOrgans.length).toBeGreaterThan(1);
    expect(resolverOrgans).toContain("@ancientpantheon/codex");
    // The panel carries first-party Pythia as well as the organs — if that stops being
    // true, the "minus first-party" rule below is comparing against the wrong thing.
    expect(panelOrgans).toContain("@ancientpantheon/pythia-client");
  });

  it("leaves the host deployer with no organ install of its own", () => {
    const deployer = read(HOST_DEPLOYER);

    expect(
      deployer.includes("scripts/organ-bump.mjs"),
      "the host deployer must bump organs through the shared resolver",
    ).toBe(true);

    const literals = organInstallsIn(deployer);
    expect(
      literals,
      `the host deployer must not install organs itself; found: ${literals.join(", ")}`,
    ).toEqual([]);
  });

  it("bumps only organs the service really depends on", () => {
    // A typo'd organ name is not a loud failure: `npm install @ancientpantheon/codexx`
    // simply never adopts anything, and the deploy still reports success. Pin the list to
    // the manifest so a misspelling cannot hide as a permanently-held-back organ.
    const organs = organPackagesIn(read(RESOLVER));
    const missing = notDependedOn(organs, read(SERVICE_MANIFEST));
    expect(
      missing,
      `not dependencies of apps/pythia/package.json, so they can never bump: ${missing.join(", ")}`,
    ).toEqual([]);
  });

  it("bumps exactly the third-party organs the panel advertises", () => {
    // The panel also carries `@ancientpantheon/pythia-client` — Pythia's OWN client,
    // released from this repo's `packages/*` and never installed from the registry by a
    // deploy. First-party is derived from the workspaces rather than hardcoded, so a new
    // local package joins the exemption automatically and a new THIRD-PARTY organ does
    // not.
    const expected = panelOrgansToBump(read(PANEL), firstPartyPackages());
    const bumped = organPackagesIn(read(RESOLVER));
    expect(
      bumped,
      "an organ in the panel but not the bumper advertises an update no deploy will adopt; " +
        "an organ in the bumper but not the panel moves with nothing to show it",
    ).toEqual(expected);
  });
});

describe("the deploy writes the verdict file the panel reads", () => {
  // The incident's own shape, one level down: the WRITER is bash and the READER is
  // `organVersions.ts`, and nothing tied them together. Rename the file or move the dir
  // on either side and `readOrganVerdicts` returns `[]` forever — the panel quietly
  // degrades to the bare arrow with no explanation, which is exactly the silence this
  // topic exists to end, and every test stays green while it happens.

  it("publishes the verdict file under exactly the name the panel opens", () => {
    const published = publishedVerdictBasename(read(HOST_DEPLOYER));
    expect(
      published,
      `the deployer publishes ${published} but the panel opens ${ORGAN_VERDICTS_FILE}`,
    ).toBe(ORGAN_VERDICTS_FILE);
  });

  it("stages the verdicts inside the repo mount, never by mounting the state dir", () => {
    // Not a style point. That container runs `npm install`, i.e. arbitrary third-party
    // lifecycle scripts, AS ROOT — and the state dir also holds <id>.log and <id>.status,
    // the operator's live SSE feed. Mounting it here would let a postinstall script
    // rewrite the deploy's own progress report. The repo mount is already exposed to
    // those scripts; the state dir must stay out of reach, and the verdicts are relocated
    // into it by the host afterwards.
    const invocation = resolverInvocation(read(HOST_DEPLOYER));
    const mounts = mountedHostPaths(invocation);
    expect(
      mounts.filter((m) => m.includes("STATE_DIR")),
      `the bump container must not mount the deploy state dir; mounts: ${mounts.join(", ")}`,
    ).toEqual([]);
    // ...and the staged path must still be somewhere the container can actually write,
    // i.e. inside one of its own mounts, or the resolver writes into a vanished layer.
    const staged = verdictOutHostPath(invocation);
    expect(
      mounts.some((m) => staged.startsWith(m)),
      `--verdict-out (${staged}) is not inside any mount of the bump container`,
    ).toBe(true);
  });

  it("uses the same `organs` key in the route payload and the renderer", () => {
    // The panel's own test builds the payload object itself, so it proves the renderer
    // reads `heldBack` off a row but NOT that the route still calls the collection
    // `organs`. Rename it in index.ts and `info.organs` is undefined, `organRows` is [],
    // and the Constructors group vanishes from the panel entirely — with every
    // organVersions and admin.js test green, because each checks its own half against a
    // hand-made counterpart of the other. This is the one assertion spanning the two.
    const route = read(join(REPO_ROOT, "apps", "pythia", "src", "index.ts"));
    const panel = read(join(REPO_ROOT, "apps", "pythia", "public", "admin.js"));
    const consumed = /\(\s*info\.([A-Za-z_$][\w$]*)\s*\|\|\s*\[\]\s*\)\.map\(/.exec(panel);
    if (!consumed) {
      throw new Error("admin.js no longer renders rows from an `(info.<key> || []).map(` list");
    }
    const key = consumed[1];
    expect(
      new RegExp(`\\n\\s*${key},?\\s*\\n`).test(route) || route.includes(`${key}:`),
      `admin.js renders \`info.${key}\` but index.ts's version payload never sets \`${key}\``,
    ).toBe(true);
  });

  it("keeps the deployer's state dir the same subdir stateDir() derives", () => {
    // Writer and reader each build the path themselves — bash from `$SPOOL`, the panel
    // from `PYTHIA_DEPLOY_DIR` — so the shared `<base>/state` shape is the only thing
    // making them meet. Nothing else in either file would notice if one of them moved.
    expect(deployerStateSubdir(read(HOST_DEPLOYER))).toBe(READER_STATE_SUBDIR);
  });
});

describe("the drift guard actually bites", () => {
  // These feed the REAL file text, mutated, back through the SAME helpers the assertions
  // above use. Without them a weakened comparison (a subset check, a swallowed parse
  // error) would leave a guard that passes on every input, including the drift it exists
  // to catch — the failure mode consistency tests rot into.

  it("catches a typo'd organ name in the resolver", () => {
    const drifted = read(RESOLVER).replace("@ancientpantheon/codex", "@ancientpantheon/codexx");
    const organs = organPackagesIn(drifted);
    expect(organs).toContain("@ancientpantheon/codexx");
    expect(notDependedOn(organs, read(SERVICE_MANIFEST))).toEqual(["@ancientpantheon/codexx"]);
  });

  it("catches an organ added to the panel but not to the bumper", () => {
    const drifted = withExtraOrgan(
      read(PANEL),
      '\n  { key: "mnemosyne", pkg: "@ancientpantheon/mnemosyne", label: "Mnemosyne" },',
    );
    const expected = panelOrgansToBump(drifted, firstPartyPackages());
    expect(expected).toContain("@ancientpantheon/mnemosyne");
    expect(organPackagesIn(read(RESOLVER))).not.toEqual(expected);
  });

  it("catches an organ added to the bumper but not to the panel", () => {
    const drifted = withExtraOrgan(read(RESOLVER), '"@ancientpantheon/mnemosyne", ');
    const expected = panelOrgansToBump(read(PANEL), firstPartyPackages());
    expect(organPackagesIn(drifted)).not.toEqual(expected);
  });

  it("catches an organ install that drops the @latest tag entirely", () => {
    // The guard used to match only the literal `<organ>@latest`, i.e. the LAST incident's
    // exact spelling. An untagged `npm install @ancientpantheon/codex` is the same defect
    // — a second organ list in bash, installed atomically outside the ladder — and it
    // sailed straight past, because `includes("scripts/organ-bump.mjs")` stays true next
    // to it and nothing else looked.
    const drifted = read(HOST_DEPLOYER).replace(
      "node scripts/organ-bump.mjs",
      "npm install @ancientpantheon/codex",
    );
    expect(organInstallsIn(read(HOST_DEPLOYER))).toEqual([]);
    expect(organInstallsIn(drifted)).toEqual(["@ancientpantheon/codex"]);
  });

  it("catches an organ install pinned to an explicit range", () => {
    // The other way back in: a hand-pinned range. It is worse than `@latest`, because the
    // pin in bash then silently overrides whatever the resolver decided, and `npm i` is
    // the same command under a shorter name.
    const drifted = read(HOST_DEPLOYER).replace(
      "node scripts/organ-bump.mjs",
      "npm i @ancientpantheon/khronoton-core@^0.36.0",
    );
    expect(organInstallsIn(drifted)).toEqual(["@ancientpantheon/khronoton-core@^0.36.0"]);
  });

  it("catches the atomic organ install coming back to the host deployer", () => {
    const drifted = read(HOST_DEPLOYER).replace(
      "node scripts/organ-bump.mjs",
      "npm install @ancientpantheon/codex@latest @ancientpantheon/khronoton-core@latest",
    );
    expect(organInstallsIn(read(HOST_DEPLOYER))).toEqual([]);
    expect(organInstallsIn(drifted)).toEqual([
      "@ancientpantheon/codex@latest",
      "@ancientpantheon/khronoton-core@latest",
    ]);
  });
});

describe("DEPLOY.md tells the operator what a held-back organ means", () => {
  // The deploy is BEST-EFFORT about organs by design: it can succeed with an organ left
  // on its old pin. An operator who does not know that reads "deploy complete" and
  // assumes adoption — the exact round-trip the 2026-12-25 incident cost. These are the
  // four facts that make the deploy log readable; losing any of them silently is a
  // documentation regression with an operational price.
  const doc = read(DEPLOY_DOC);
  const lower = doc.toLowerCase();

  it("names the resolver that owns the organ list", () => {
    expect(doc).toContain("scripts/organ-bump.mjs");
  });

  it("says a successful deploy can leave an organ behind", () => {
    expect(lower).toContain("held back");
  });

  it("says where the per-organ verdict appears", () => {
    expect(doc).toContain("organ bump verdicts");
  });

  it("records that --force / --legacy-peer-deps is refused on purpose", () => {
    expect(doc).toContain("--force");
    expect(doc).toContain("--legacy-peer-deps");
  });
});
