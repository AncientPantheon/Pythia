import { describe, it, expect, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Types come from the hand-maintained sidecar `scripts/organ-bump.d.mts` — the resolver
// itself must stay plain ESM (it runs in a throwaway `node:22-alpine` container BEFORE the
// image build, when no `dist/` exists and nothing can compile TypeScript).
import type { OrganVerdict } from "../../../../scripts/organ-bump.d.mts";
import {
  parseBlockingPeer,
  candidateVersions,
  bumpOrgan,
  formatVerdicts,
  installedVersionOf,
  formatHeldBackLine,
  repoRoot,
  isDeclaredDependency,
  installArgs,
  npmBinary,
  ORGAN_WORKSPACE,
  ORGAN_PACKAGES,
  VERDICT_TAG,
  HELD_BACK_TAG,
  main,
} from "../../../../scripts/organ-bump.mjs";

/**
 * Captured VERBATIM from reproducing the 2026-12-25 incident (codex@1.14.0 against
 * khronoton-core's `ouronet-core ^4.6.0`). Kept byte-for-byte rather than trimmed to
 * the "interesting" lines, because the whole point of this parse is surviving the
 * noise npm actually prints.
 */
const ERESOLVE_REAL = `npm ERR! code ERESOLVE
npm ERR! ERESOLVE unable to resolve dependency tree
npm ERR!
npm ERR! While resolving: @ancientpantheon/pythia@3.3.15
npm ERR! Found: @ouronet/ouronet-core@4.6.0
npm ERR! node_modules/@ouronet/ouronet-core
npm ERR!   @ouronet/ouronet-core@"^4.6.0" from @ancientpantheon/pythia@3.3.15
npm ERR!   apps/pythia
npm ERR!     @ancientpantheon/pythia@3.3.9
npm ERR!     node_modules/@ancientpantheon/pythia
npm ERR!       workspace apps/pythia from the root project
npm ERR!
npm ERR! Could not resolve dependency:
npm ERR! peer @ouronet/ouronet-core@">=5.4.2" from @ancientpantheon/codex@1.14.0
npm ERR! node_modules/@ancientpantheon/codex
npm ERR!   @ancientpantheon/codex@"1.14.0" from @ancientpantheon/pythia@3.3.15
npm ERR!   apps/pythia
npm ERR!     @ancientpantheon/pythia@3.3.9
npm ERR!     node_modules/@ancientpantheon/pythia
npm ERR!       workspace apps/pythia from the root project
npm ERR!
npm ERR! Fix the upstream dependency conflict, or retry
npm ERR! this command with --force or --legacy-peer-deps
npm ERR! to accept an incorrect (and potentially broken) dependency resolution.
`;

describe("parseBlockingPeer — the blocking requirement, not the current one", () => {
  it("extracts the unsatisfied peer from the real captured ERESOLVE text", () => {
    // Regression this catches: the `Found:` block names the SAME package at
    // `^4.6.0` (what is installed today). A parse that grabs the first
    // `@ouronet/ouronet-core@"..."` it sees returns `^4.6.0`, which makes rung 2
    // re-install the version already present — a no-op that reports success while
    // changing nothing. That is precisely the silent failure mode of the incident.
    expect(parseBlockingPeer(ERESOLVE_REAL)).toEqual({
      pkg: "@ouronet/ouronet-core",
      range: ">=5.4.2",
    });
  });

  it("ignores a `peer` line that sits in the Found block rather than the conflict", () => {
    // Synthesized (not a capture) from npm's real output shape: when the installed
    // dependency is itself there to satisfy somebody's peer, npm prints a `peer`
    // line inside `Found:` too. Requiring only the word `peer` is therefore not
    // enough — the answer must come from under `Could not resolve dependency:`.
    const text = `npm ERR! code ERESOLVE
npm ERR! Found: @ouronet/ouronet-core@4.6.0
npm ERR! node_modules/@ouronet/ouronet-core
npm ERR!   peer @ouronet/ouronet-core@">=4.0.0" from @ancientpantheon/khronoton-core@0.36.0
npm ERR!
npm ERR! Could not resolve dependency:
npm ERR! peer @ouronet/ouronet-core@">=5.4.2" from @ancientpantheon/codex@1.14.0
`;
    expect(parseBlockingPeer(text)).toEqual({
      pkg: "@ouronet/ouronet-core",
      range: ">=5.4.2",
    });
  });

  it("returns null for a non-ERESOLVE failure", () => {
    // A registry hiccup must fall through to the version walk rather than have a
    // garbage peer spec appended to the next install attempt.
    expect(
      parseBlockingPeer(`npm ERR! code E404
npm ERR! 404 Not Found - GET https://registry.npmjs.org/@ancientpantheon/codex
`),
    ).toBeNull();
  });

  it("returns null for empty or absent input", () => {
    expect(parseBlockingPeer("")).toBeNull();
    expect(parseBlockingPeer(undefined)).toBeNull();
  });
});

/**
 * The real published Codex tail at the time of the incident, newest last as the
 * registry returns it. Pinned to real data because the ladder's correct answer on this
 * repo today — 1.13.0, the last Codex peering `ouronet-core >=4.6.0` — only exists in
 * real version numbers.
 */
const CODEX_PUBLISHED = [
  "1.9.0",
  "1.9.1",
  "1.10.0",
  "1.10.1",
  "1.11.0",
  "1.12.0",
  "1.13.0",
  "1.14.0",
];

describe("candidateVersions — the walk-back list, newest first and never backward", () => {
  it("orders the real Codex tail numerically, not lexically", () => {
    // Regression this catches: a plain string sort ranks "1.9.1" above "1.13.0", so the
    // walk would try 1.9.1 first and adopt five releases less than it could have. The
    // whole value of rung 3 is landing on the NEWEST resolvable release.
    expect(
      candidateVersions({
        published: CODEX_PUBLISHED,
        installed: "1.8.1",
        latest: "1.14.0",
        max: 10,
      }),
    ).toEqual(["1.13.0", "1.12.0", "1.11.0", "1.10.1", "1.10.0", "1.9.1", "1.9.0"]);
  });

  it("never offers a version at or below the installed one", () => {
    // The ladder may move an organ forward or leave it alone — never backward. A
    // downgrade would silently undo a working pin during an ordinary deploy.
    const out = candidateVersions({
      published: CODEX_PUBLISHED,
      installed: "1.12.0",
      latest: "1.14.0",
      max: 10,
    });
    expect(out).toEqual(["1.13.0"]);
    expect(out).not.toContain("1.12.0");
  });

  it("excludes `latest`, which rung 1 already attempted", () => {
    expect(
      candidateVersions({
        published: CODEX_PUBLISHED,
        installed: "1.8.1",
        latest: "1.14.0",
        max: 10,
      }),
    ).not.toContain("1.14.0");
  });

  it("caps the list at `max` so a pathological package cannot stall a deploy", () => {
    // Each candidate costs a real `npm install` attempt; an organ with hundreds of
    // published versions must not turn one deploy into an afternoon.
    expect(
      candidateVersions({
        published: CODEX_PUBLISHED,
        installed: "1.8.1",
        latest: "1.14.0",
        max: 2,
      }),
    ).toEqual(["1.13.0", "1.12.0"]);
  });

  it("drops prereleases and unparseable entries", () => {
    // `2.0.0-rc.1` outranks every stable release numerically, so an un-filtered walk
    // would adopt a release candidate into production on the very first attempt.
    expect(
      candidateVersions({
        published: ["1.9.0", "2.0.0-rc.1", "1.13.0", "nightly", "1.14.0"],
        installed: "1.8.1",
        latest: "1.14.0",
        max: 10,
      }),
    ).toEqual(["1.13.0", "1.9.0"]);
  });

  it("returns an empty list when the registry lookup produced nothing", () => {
    // listVersions is best-effort; no published list must mean "no rung 3", not a throw.
    expect(candidateVersions({ published: [], installed: "1.8.1", latest: null, max: 10 })).toEqual(
      [],
    );
  });
});

const CODEX = "@ancientpantheon/codex";

/** A fake install runner that records every attempt. `verdict` decides each one. */
function fakeRun(
  verdict: (specs: readonly string[], attempt: number) => { code: number; stderr: string },
) {
  const calls: (readonly string[])[] = [];
  const run = async (specs: readonly string[]) => {
    calls.push(specs);
    return verdict(specs, calls.length);
  };
  return { run, calls };
}

const codexVersions = async () => ({ published: CODEX_PUBLISHED, latest: "1.14.0" });

describe("bumpOrgan rung 1 — @latest, the happy path", () => {
  it("adopts @latest on success with exactly one install attempt", async () => {
    // Each attempt is a real `npm install` in a deploy's critical path. A speculative
    // extra probe after a success would add minutes to every healthy deploy.
    const { run, calls } = fakeRun(() => ({ code: 0, stderr: "" }));
    const v = await bumpOrgan({
      pkg: CODEX,
      run,
      listVersions: codexVersions,
      installedVersion: "1.8.1",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([`${CODEX}@latest`]);
    expect(v).toMatchObject({ pkg: CODEX, from: "1.8.1", to: "1.14.0", outcome: "adopted" });
  });

  it("reports `already-current` rather than a phantom adoption", async () => {
    // The host deployer sets BUMPED iff an organ actually moved, and BUMPED is what arms
    // the revert-and-rebuild-once path. Claiming "adopted" for a deploy that changed
    // nothing arms that path against a tree identical to origin/main.
    const { run } = fakeRun(() => ({ code: 0, stderr: "" }));
    const v = await bumpOrgan({
      pkg: CODEX,
      run,
      listVersions: codexVersions,
      installedVersion: "1.14.0",
    });
    expect(v.outcome).toBe("already-current");
  });
});

describe("bumpOrgan rung 2 — @latest plus the blocking peer", () => {
  it("retries with the blocking peer bumped and names it in the verdict", async () => {
    // "Pull whatever dependencies are needed": the attempt that will matter for the
    // NEXT conflict, where bumping a shared dependency genuinely is the answer.
    const { run, calls } = fakeRun((specs: readonly string[]) =>
      specs.some((s: string) => s.startsWith("@ouronet/ouronet-core@"))
        ? { code: 0, stderr: "" }
        : { code: 1, stderr: ERESOLVE_REAL },
    );
    const v = await bumpOrgan({
      pkg: CODEX,
      run,
      listVersions: codexVersions,
      installedVersion: "1.8.1",
      // Injected rather than left to the default, which reads this repo's real manifests:
      // the rung-2 guard ("only move a peer the manifests already declare") has its own
      // tests below, and this one is about the retry itself.
      isKnownDependency: () => true,
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain(`${CODEX}@latest`);
    expect(calls[1]).toContain('@ouronet/ouronet-core@>=5.4.2');
    expect(v).toMatchObject({ to: "1.14.0", outcome: "adopted" });
    expect(v.note).toContain("@ouronet/ouronet-core");
    expect(v.note).toContain(">=5.4.2");
  });

  it("falls through to the walk when the failure has no parseable peer", async () => {
    // A registry 404 must not cause a second attempt carrying a guessed peer spec.
    const { run, calls } = fakeRun((specs: readonly string[]) =>
      specs[0] === `${CODEX}@1.13.0`
        ? { code: 0, stderr: "" }
        : { code: 1, stderr: "npm ERR! code E404\nnpm ERR! 404 Not Found\n" },
    );
    const v = await bumpOrgan({
      pkg: CODEX,
      run,
      listVersions: codexVersions,
      installedVersion: "1.8.1",
    });
    expect(calls[1]).toEqual([`${CODEX}@1.13.0`]);
    expect(v).toMatchObject({ to: "1.13.0", outcome: "adopted" });
  });
});

describe("bumpOrgan rung 3 — walk back to the newest resolvable release", () => {
  it("adopts 1.13.0 when 1.14.0 is unresolvable — the incident's real answer", async () => {
    // THE acceptance criterion of the whole topic. Codex 1.14.0 peers
    // `ouronet-core >=5.4.2`, which no published Khronoton accepts; 1.13.0 peers
    // `>=4.6.0` and resolves cleanly (verified by experiment). The old deploy adopted
    // nothing here and said "success".
    const { run, calls } = fakeRun((specs: readonly string[]) =>
      specs.length === 1 && specs[0] === `${CODEX}@1.13.0`
        ? { code: 0, stderr: "" }
        : { code: 1, stderr: ERESOLVE_REAL },
    );
    const v = await bumpOrgan({
      pkg: CODEX,
      run,
      listVersions: codexVersions,
      installedVersion: "1.8.1",
    });
    expect(v.to).toBe("1.13.0");
    expect(v.outcome).toBe("adopted");
    expect(v.from).toBe("1.8.1");
    // Newest-first: it must not have tried 1.12.0 or anything older before 1.13.0.
    expect(calls.flat()).not.toContain(`${CODEX}@1.12.0`);
  });
});

describe("bumpOrgan exhaustion — held back, loudly, and bounded", () => {
  it("returns held-back naming the blocking requirement, within the attempt budget", async () => {
    // Silence is what made the incident cost a full round-trip to diagnose: the deploy
    // said success, the panel still advertised an update, and nothing said which organ
    // was stuck or why. The verdict must carry the blocking requirement itself.
    const { run, calls } = fakeRun(() => ({ code: 1, stderr: ERESOLVE_REAL }));
    const v = await bumpOrgan({
      pkg: CODEX,
      run,
      listVersions: codexVersions,
      installedVersion: "1.8.1",
      max: 2,
    });
    expect(v.outcome).toBe("held-back");
    expect(v.from).toBe("1.8.1");
    expect(v.to).toBeNull();
    expect(v.note).toContain("@ouronet/ouronet-core");
    expect(v.note).toContain(">=5.4.2");
    // rung 1 + rung 2 + at most `max` walk-back attempts, with 8 published versions.
    expect(calls).toHaveLength(4);
  });

  it("never throws, so one organ's conflict cannot abort the whole run", async () => {
    // The combined install is gone precisely so Khronoton is not taken down by Codex.
    // A throw out of here would reintroduce that coupling at the JavaScript level.
    const { run } = fakeRun(() => ({ code: 1, stderr: ERESOLVE_REAL }));
    const exploding = async () => {
      throw new Error("registry unreachable");
    };
    const v = await bumpOrgan({
      pkg: CODEX,
      run,
      listVersions: exploding,
      installedVersion: "1.8.1",
    });
    expect(v.outcome).toBe("held-back");
    expect(v.pkg).toBe(CODEX);
  });

  it("never throws when the runner itself rejects", async () => {
    const run = async () => {
      throw new Error("npm not on PATH");
    };
    const v = await bumpOrgan({
      pkg: CODEX,
      run,
      listVersions: codexVersions,
      installedVersion: "1.8.1",
    });
    expect(v.outcome).toBe("held-back");
    expect(v.note).toBeTruthy();
  });
});

describe("formatVerdicts — the operator summary that ends the silence", () => {
  const verdicts: OrganVerdict[] = [
    { pkg: CODEX, from: "1.8.1", target: "1.14.0", to: null, outcome: "held-back", note: 'blocked by peer @ouronet/ouronet-core@">=5.4.2"' },
    { pkg: "@ancientpantheon/khronoton-core", from: "0.31.0", target: "0.36.0", to: "0.36.0", outcome: "adopted", note: "resolved at @latest" },
  ];

  it("shows every organ with its transition and reason", () => {
    // The incident's third defect was silence: deploy said success, the panel still
    // said "update available", and nothing told the operator WHICH organ was held back
    // or WHY. Each organ must appear with its own outcome and, when stuck, the blocking
    // requirement in the text the operator reads.
    const table = formatVerdicts(verdicts);
    expect(table).toContain(CODEX);
    expect(table).toContain("held-back");
    expect(table).toContain('@ouronet/ouronet-core@">=5.4.2"');
    expect(table).toContain("@ancientpantheon/khronoton-core");
    expect(table).toContain("0.31.0");
    expect(table).toContain("0.36.0");
  });

  it("renders a held-back organ on its own line, not merged into a neighbour", () => {
    // The deployer greps/echoes this table; two organs collapsed onto one line would
    // make a held-back Codex unreadable next to an adopted Khronoton.
    const lines = formatVerdicts(verdicts).split("\n").filter((l: string) => l.includes("@ancientpantheon/"));
    expect(lines).toHaveLength(2);
    expect(lines.filter((l: string) => l.includes(CODEX))).toHaveLength(1);
  });

  it("survives an empty verdict list without throwing", () => {
    expect(() => formatVerdicts([])).not.toThrow();
  });
});

describe("installedVersionOf — the floor the ladder must never go below", () => {
  const made: string[] = [];
  const workspace = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "organ-bump-"));
    made.push(dir);
    mkdirSync(join(dir, "apps", "pythia"), { recursive: true });
    writeFileSync(
      join(dir, "apps", "pythia", "package.json"),
      JSON.stringify({ dependencies: { [CODEX]: "^1.8.1" } }),
    );
    return dir;
  };

  afterEach(() => {
    for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("reads the real installed version out of node_modules", () => {
    const dir = workspace();
    mkdirSync(join(dir, "node_modules", CODEX), { recursive: true });
    writeFileSync(join(dir, "node_modules", CODEX, "package.json"), JSON.stringify({ version: "1.8.1" }));
    expect(installedVersionOf(CODEX, dir)).toBe("1.8.1");
  });

  it("falls back to the declared range floor when node_modules is absent", () => {
    // The host bumps pins in a THROWAWAY container against a freshly `git reset` tree,
    // where node_modules may not exist at all. Returning null there would empty the
    // rung-3 candidate list (every candidate is filtered against an unknown floor) and
    // silently reinstate the exact non-adoption this topic exists to fix — in the one
    // environment that actually matters.
    expect(installedVersionOf(CODEX, workspace())).toBe("1.8.1");
  });

  it("prefers the workspace's own copy over the root one when a package is nested at both", () => {
    // Found by running the real ladder end-to-end: after rung 2 installs the blocking peer
    // for `-w @ancientpantheon/pythia`, npm NESTS it under `apps/pythia/node_modules`
    // while the root keeps the version another organ needs — that nesting is exactly what
    // lets Codex (>=5.4.2) and Khronoton (^4.6.0) coexist. Reading root-first answers the
    // wrong question: node resolving FROM the workspace checks `apps/pythia/node_modules`
    // first and only then walks up. The observable symptom was a re-pin attempt against
    // the root's stale version, which fails and leaves the operator reading
    // `re-pinning it to "^4.6.0" failed` for a dependency just installed at 5.5.0.
    const dir = workspace();
    const peer = "@ouronet/ouronet-core";
    for (const [base, version] of [
      [dir, "4.6.0"],
      [join(dir, "apps", "pythia"), "5.5.0"],
    ] as const) {
      mkdirSync(join(base, "node_modules", peer), { recursive: true });
      writeFileSync(
        join(base, "node_modules", peer, "package.json"),
        JSON.stringify({ version }),
      );
    }
    expect(installedVersionOf(peer, dir)).toBe("5.5.0");
  });

  it("returns null for a package the workspace does not depend on", () => {
    expect(installedVersionOf("@ancientpantheon/not-an-organ", workspace())).toBeNull();
  });
});

describe("formatHeldBackLine — the flat line bash reads instead of parsing JSON", () => {
  const held: OrganVerdict = {
    pkg: CODEX,
    from: "1.13.0",
    target: "1.14.0",
    to: null,
    outcome: "held-back",
    note: 'blocked by peer @ouronet/ouronet-core@">=5.4.2"',
  };

  it("emits a tab-separated line: tag, package, installed version, reason", () => {
    // The deployer's closing held-back warning is the operator's ONLY no-scroll signal
    // that an organ did not advance. It used to be recovered by sed-ing the
    // `ORGAN-VERDICT {json}` line on the assumption that `note` is the LAST key of the
    // verdict object — so reordering the keys in `bumpOrgan` (a change no test would
    // have caught) silently restored the incident's silence. This flat line is the
    // contract instead, so the field order itself is what gets pinned here.
    const fields = formatHeldBackLine(held)?.split("\t");
    expect(fields).toEqual([
      "ORGAN-HELDBACK",
      CODEX,
      "1.13.0",
      'blocked by peer @ouronet/ouronet-core@">=5.4.2"',
    ]);
  });

  it("flattens a multi-line or tab-bearing note onto ONE line", () => {
    // The reason is raw npm output. A newline in it would split the record in two and
    // the bash `while IFS=$'\t' read` would emit a mangled half-line as its own organ;
    // a stray tab would shift every field right of it. Both are plausible from npm's
    // ERESOLVE text, so the flattening is part of the contract, not cosmetics.
    const line = formatHeldBackLine({
      ...held,
      note: "line one\nline two\twith a tab",
    });
    expect(line?.includes("\n")).toBe(false);
    expect(line?.split("\t")).toHaveLength(4);
    expect(line?.split("\t")[3]).toBe("line one line two with a tab");
  });

  it("reports an unknown installed version rather than an empty field", () => {
    // An empty field would collapse the line to three tabs and shift the reason into
    // the version column — the bash reader has no way to tell that apart from a valid
    // record, so it would print a version where the reason belongs.
    const fields = formatHeldBackLine({ ...held, from: null })?.split("\t");
    expect(fields?.[2]).toBe("unknown");
    expect(fields).toHaveLength(4);
  });

  it("returns null for any verdict that is not held back", () => {
    // Adopted and already-current organs must not reach the warning: a deploy that
    // moved both organs printing "organ(s) held back" would teach the operator to
    // ignore the warning entirely.
    expect(formatHeldBackLine({ ...held, outcome: "adopted", to: "1.14.0" })).toBeNull();
    expect(formatHeldBackLine({ ...held, outcome: "already-current", to: "1.13.0" })).toBeNull();
  });
});

describe("the host deployer consumes the flat line, not the verdict JSON", () => {
  const deployer = readFileSync(
    join(repoRoot(), "deploy", "host", "pythia-deploy.sh"),
    "utf8",
  );

  it("reads ORGAN-HELDBACK and no longer sed-parses the verdict JSON", () => {
    // This is the drift guard the JSON-sed approach never had: the emitter lives in
    // `.mjs` and the consumer in bash, so only a test that reads BOTH files can fail
    // when they stop agreeing.
    expect(deployer).toContain("ORGAN-HELDBACK");
    expect(deployer).not.toContain('"outcome":"held-back"');
  });

  it("matches a line the resolver actually emits, on the real incident verdict", () => {
    // Pins the two halves to one string rather than to each other's description: the
    // literal bash pattern, applied to the literal formatter output.
    const line = formatHeldBackLine({
      pkg: CODEX,
      from: "1.13.0",
      target: "1.14.0",
      to: null,
      outcome: "held-back",
      note: 'blocked by peer @ouronet/ouronet-core@">=5.4.2"',
    });
    // The bash is `grep "^ORGAN-HELDBACK"$'\t'` — line-anchored AND requiring an
    // IMMEDIATE tab. The old assertion here was `/ORGAN-HELDBACK\b/`, which is looser
    // than the thing it claims to pin: indent the emitted line (`console.log(\`  ${line}\`)`)
    // to match the `→ ${pkg}` lines above it and bash would match nothing at all while
    // this test stayed green — the incident's silence, restored.
    const pattern = /^ORGAN-HELDBACK\t/m;
    expect(deployer).toContain('grep "^ORGAN-HELDBACK"$\'\\t\'');
    expect(line).not.toBeNull();
    expect(pattern.test(line as string)).toBe(true);
    expect(HELD_BACK_TAG).toBe("ORGAN-HELDBACK");
  });
});

describe("the verdict records the version that was actually evaluated", () => {
  it("names the refused target on a held-back verdict", async () => {
    // Regression this catches: a held-back verdict used to carry `to: null` and drop
    // `latest` entirely, so the panel fell back to the LIVE `available` version. When
    // 1.15.0 is published the panel then reads "v1.15.0 not adopted — blocked by peer
    // @ouronet/ouronet-core@'>=5.4.2'" — a version no deploy ever attempted, with a
    // reason belonging to a different release. `target` is what lets the panel tell
    // whether its stored reason still applies to the version on screen.
    const { run } = fakeRun(() => ({ code: 1, stderr: ERESOLVE_REAL }));
    const v = await bumpOrgan({
      pkg: CODEX,
      run,
      listVersions: codexVersions,
      installedVersion: "1.8.1",
      max: 1,
    });
    expect(v.outcome).toBe("held-back");
    expect(v.to).toBeNull();
    expect(v.target).toBe("1.14.0");
  });

  it("distinguishes the target from what the ladder actually took", async () => {
    // Rung 3 lands BELOW latest by design. `to` is 1.13.0 (what is installed) while
    // `target` stays 1.14.0 (what @latest offered and the ladder refused) — collapsing
    // the two would make the panel unable to say why latest is still advertised.
    const { run } = fakeRun((specs: readonly string[]) =>
      specs.length === 1 && specs[0] === `${CODEX}@1.13.0`
        ? { code: 0, stderr: "" }
        : { code: 1, stderr: ERESOLVE_REAL },
    );
    const v = await bumpOrgan({
      pkg: CODEX,
      run,
      listVersions: codexVersions,
      installedVersion: "1.8.1",
    });
    expect(v.to).toBe("1.13.0");
    expect(v.target).toBe("1.14.0");
  });
});

describe("the never-backward floor applies to rung 1, not only rung 3", () => {
  it("refuses a @latest dist-tag that is not newer than the installed version", async () => {
    // Regression this catches: a rollback after a bad publish moves `dist-tags.latest`
    // BACKWARD. Rungs 1 and 2 never compared `latest` with `from`, so the deploy
    // installed the older release and reported `adopted` — and because the panel then
    // sees installed === available, the downgrade of a working pin is invisible.
    const { run, calls } = fakeRun(() => ({ code: 0, stderr: "" }));
    const v = await bumpOrgan({
      pkg: CODEX,
      run,
      listVersions: async () => ({ published: ["1.7.0", "1.8.1"], latest: "1.7.0" }),
      installedVersion: "1.8.1",
    });
    expect(calls.flat()).not.toContain(`${CODEX}@latest`);
    expect(v.to).toBeNull();
    expect(v.outcome).toBe("held-back");
    expect(v.note).toContain("1.7.0");
  });

  it("never installs a prerelease tagged latest, but still adopts the newest stable", async () => {
    // `parts()` has always claimed "prerelease: never adopted by an unattended deploy",
    // but that only ever governed rung 3's candidate list — a prerelease sitting on the
    // `latest` dist-tag was installed by rung 1 without a second thought. A release
    // candidate must never reach a service holding signing custody unattended, while the
    // newest STABLE release must still be adopted.
    const { run, calls } = fakeRun((specs: readonly string[]) =>
      specs.length === 1 && specs[0] === `${CODEX}@1.14.0`
        ? { code: 0, stderr: "" }
        : { code: 1, stderr: ERESOLVE_REAL },
    );
    const v = await bumpOrgan({
      pkg: CODEX,
      run,
      listVersions: async () => ({
        published: ["1.13.0", "1.14.0", "2.0.0-rc.1"],
        latest: "2.0.0-rc.1",
      }),
      installedVersion: "1.13.0",
    });
    expect(calls.flat()).not.toContain(`${CODEX}@latest`);
    expect(calls.flat()).not.toContain(`${CODEX}@2.0.0-rc.1`);
    expect(v.to).toBe("1.14.0");
    expect(v.outcome).toBe("adopted");
  });
});

describe("a registry failure must not fabricate an adoption", () => {
  /** `npm view` is down (a 429 an install would survive); the install itself succeeds. */
  const registryDown = async (): Promise<never> => {
    throw new Error("npm view exited with 1");
  };

  it("takes the adopted version from what is installed, not from dist-tags", async () => {
    // Regression this catches: `latest` is null whenever `npm view` fails, and rung 1
    // returned `adopted(null, ...)` — which `formatVerdicts` renders as
    // "1.8.1 (unchanged) [adopted]": a claim of adoption and of no movement in the same
    // line, with no version an operator or the panel could act on. The install DID
    // happen, so the truth is readable from the tree.
    const { run } = fakeRun(() => ({ code: 0, stderr: "" }));
    const v = await bumpOrgan({
      pkg: CODEX,
      run,
      listVersions: registryDown,
      installedVersion: "1.8.1",
      readInstalled: () => "1.14.0",
    });
    expect(v).toMatchObject({ from: "1.8.1", to: "1.14.0", outcome: "adopted" });
    expect(v.note).toContain("registry");
  });

  it("stays `already-current` when the successful install moved nothing", async () => {
    // The sharper half of the same defect: the `already-current` discriminator is
    // `to !== null && to === from`, so with `latest === null` an organ that was ALREADY
    // CURRENT was classed `adopted` — `main` exits 0, the deployer sets BUMPED=1, and
    // the build-failure revert path is armed against a tree identical to origin/main.
    const { run } = fakeRun(() => ({ code: 0, stderr: "" }));
    const v = await bumpOrgan({
      pkg: CODEX,
      run,
      listVersions: registryDown,
      installedVersion: "1.8.1",
      readInstalled: () => "1.8.1",
    });
    expect(v.outcome).toBe("already-current");
    expect(v.to).toBe("1.8.1");
  });
});

describe("`to` is read from the tree, never taken from dist-tags", () => {
  it("reports the version npm really left behind when it differs from latest", async () => {
    // `dist-tags.latest` is a claim made BEFORE the install; the tree is the fact after
    // it. They can disagree — a tag moved between `npm view` and the install, or the
    // lockfile constrained the resolution — and when they do, a verdict that repeats the
    // tag tells the panel (and the operator reading "1.8.1 → 1.14.0") that a version is
    // running which is not installed anywhere.
    const { run } = fakeRun(() => ({ code: 0, stderr: "" }));
    const v = await bumpOrgan({
      pkg: CODEX,
      run,
      listVersions: codexVersions, // latest: 1.14.0
      installedVersion: "1.8.1",
      readInstalled: () => "1.13.0", // what npm actually left in the tree
    });
    expect(v.to).toBe("1.13.0");
    expect(v.target).toBe("1.14.0");
  });

  it("stays `already-current` when the tree did not move, whatever latest says", async () => {
    // The same divergence in its dangerous direction: reporting `adopted` here sets
    // BUMPED=1 and arms the deployer's revert-and-rebuild path against a tree identical
    // to origin/main.
    const { run } = fakeRun(() => ({ code: 0, stderr: "" }));
    const v = await bumpOrgan({
      pkg: CODEX,
      run,
      listVersions: codexVersions, // latest: 1.14.0
      installedVersion: "1.8.1",
      readInstalled: () => "1.8.1", // the install succeeded and changed nothing
    });
    expect(v.outcome).toBe("already-current");
    expect(v.to).toBe("1.8.1");
  });
});

describe("installedVersionOf — the declared-optional root must actually be optional", () => {
  it("defaults to this repo's own root when called with one argument", () => {
    // Verified by hand before the fix: `installedVersionOf(pkg)` threw
    // `TypeError [ERR_INVALID_ARG_TYPE]` from `join(undefined, "apps", "pythia")`, which
    // sits OUTSIDE any try — so in `main` the throw escaped per-organ isolation into the
    // CLI catch-all and exited 1, the outcome the deployer handles worst (it keeps the
    // pins on main and warns). The sidecar `.d.mts` has always declared `root?`.
    expect(() => installedVersionOf(CODEX)).not.toThrow();
    // Either node_modules or the `^1.8.1` floor declared in apps/pythia/package.json.
    expect(installedVersionOf(CODEX)).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

const PEER = "@ouronet/ouronet-core";

describe("rung 2 never persists an unvalidated package+range out of npm's error text", () => {
  /** rung 1 fails with the real ERESOLVE; anything carrying the peer resolves. */
  const peerUnblocks = (specs: readonly string[]) =>
    specs.some((s: string) => s.startsWith(`${PEER}@`))
      ? { code: 0, stderr: "" }
      : { code: 1, stderr: ERESOLVE_REAL };

  it("refuses to add a package the manifests do not already declare", async () => {
    // Regression this catches: `attempt([pkg@latest, blocking.pkg@blocking.range])` under
    // `-w @ancientpantheon/pythia` ADDS that package as a direct dependency of the
    // workspace, with a package NAME taken from parsed npm error text. Nothing about the
    // ERESOLVE block is trustworthy enough to grow the dependency surface of a service
    // holding signing custody, so an undeclared peer must fall through to the walk.
    const { run, calls } = fakeRun(peerUnblocks);
    const v = await bumpOrgan({
      pkg: CODEX,
      run,
      listVersions: codexVersions,
      installedVersion: "1.8.1",
      isKnownDependency: () => false,
      max: 1,
    });
    expect(calls.flat().filter((s: string) => s.startsWith(`${PEER}@`))).toEqual([]);
    // Fell through to rung 3 instead: rung 1 + one capped walk attempt.
    expect(calls).toEqual([[`${CODEX}@latest`], [`${CODEX}@1.13.0`]]);
    expect(v.outcome).toBe("held-back");
  });

  it("re-pins the peer to a bounded range around the version npm installed", async () => {
    // Regression this catches: rung 2 saved npm's RAW requirement — rewriting a curated
    // `^4.6.0` into an unbounded `">=5.4.2"`. On the host `git reset --hard` discards
    // that, but `devUpdate.ts` runs this same resolver against a developer's real
    // checkout, where the rewritten manifest survives and gets committed — after which
    // @ouronet/ouronet-core 6.x and beyond are accepted for a service holding signing
    // custody. A legitimately declared `^3` or `<=1.2.3` would pin a shared dependency
    // DOWNWARD into the production image for the same reason.
    const { run, calls } = fakeRun(peerUnblocks);
    const v = await bumpOrgan({
      pkg: CODEX,
      run,
      listVersions: codexVersions,
      installedVersion: "1.8.1",
      isKnownDependency: () => true,
      readInstalled: (p: string) => (p === PEER ? "5.5.0" : "1.14.0"),
    });
    expect(calls[1]).toEqual([`${CODEX}@latest`, `${PEER}@>=5.4.2`]);
    expect(calls[2]).toEqual([`${PEER}@^5.5.0`]);
    expect(v).toMatchObject({ to: "1.14.0", outcome: "adopted" });
    expect(v.note).toContain("^5.5.0");
  });
});

describe("isDeclaredDependency — the guard rung 2 asks before installing a peer", () => {
  const made: string[] = [];
  const tree = (root: unknown, workspace: unknown): string => {
    const dir = mkdtempSync(join(tmpdir(), "organ-declared-"));
    made.push(dir);
    mkdirSync(join(dir, "apps", "pythia"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify(root));
    writeFileSync(join(dir, "apps", "pythia", "package.json"), JSON.stringify(workspace));
    return dir;
  };

  afterEach(() => {
    for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("accepts a peer declared by the workspace or by the root manifest", () => {
    // Both halves matter: the organs' peer (@ouronet/ouronet-core) is a dependency of
    // apps/pythia AND a devDependency of the root — and it is the root pin that holds
    // 4.6.0 at the top of the tree for the hoisted Khronoton.
    const dir = tree(
      { devDependencies: { [PEER]: "^4.6.0" } },
      { dependencies: { [CODEX]: "^1.8.1" } },
    );
    expect(isDeclaredDependency(PEER, dir)).toBe(true);
    expect(isDeclaredDependency(CODEX, dir)).toBe(true);
  });

  it("rejects a package neither manifest mentions", () => {
    const dir = tree({ devDependencies: {} }, { dependencies: { [CODEX]: "^1.8.1" } });
    expect(isDeclaredDependency("@attacker/from-error-text", dir)).toBe(false);
  });
});

describe("installArgs — the workspace scope the whole nesting rests on", () => {
  it("pins the exact argument vector, `-w @ancientpantheon/pythia` included", () => {
    // This is the invariant the design rests on and the ONE thing nothing asserted. The
    // nesting that lets Codex 1.14.0 and Khronoton 0.36.0 coexist — @ouronet/ouronet-core
    // 5.5.0 under apps/pythia, 4.6.0 at the root — works only because the bump is
    // WORKSPACE-scoped while the root manifest keeps `^4.6.0`. Drop or change `-w` and
    // the install moves the root pin instead, the nesting collapses, and Khronoton loses
    // the version it declares support for — invisible to the suite, to `tsc` and to the
    // /healthz gate, which is exactly how the original incident stayed quiet.
    expect(installArgs([`${CODEX}@latest`])).toEqual([
      "install",
      `${CODEX}@latest`,
      "-w",
      "@ancientpantheon/pythia",
      "--no-audit",
      "--no-fund",
    ]);
  });

  it("keeps every spec in front of the flags, with -w immediately before the workspace", () => {
    // Rung 2 passes two specs. npm reads positional specs before flags, and `-w` takes
    // the NEXT argument as its value — a spec appended after `-w` would silently become
    // the workspace name.
    const args = installArgs([`${CODEX}@latest`, `${PEER}@>=5.4.2`]);
    expect(args.slice(0, 3)).toEqual(["install", `${CODEX}@latest`, `${PEER}@>=5.4.2`]);
    expect(args[args.indexOf("-w") + 1]).toBe(ORGAN_WORKSPACE);
  });
});

describe("npm is spawned without a shell, so a registry range cannot become a redirect", () => {
  it("names the Windows binary explicitly instead of asking for a shell", () => {
    // `spawnSync` used `shell: process.platform === "win32"` only because npm is npm.cmd
    // there — but Node does not quote individual args under `shell: true`. Rung 2's real
    // range is `>=5.4.2`: on a Windows dev box `>` is a redirect operator, so the attempt
    // created a file named `=5.4.2` and mangled the rest of the command line. The range
    // is `[^"]+`, so it can equally carry `&`, `|` or `&&`.
    expect(npmBinary("win32")).toBe("npm.cmd");
    expect(npmBinary("linux")).toBe("npm");
    expect(npmBinary("darwin")).toBe("npm");
  });

  it("passes no `shell` option to spawnSync anywhere in the resolver", () => {
    // The binary name alone does not fix it — `shell: true` has to be GONE, and nothing
    // about the resolver's behaviour on Linux would ever reveal its return. Asserting
    // against the source is the only guard that fails when someone puts it back.
    const source = readFileSync(join(repoRoot(), "scripts", "organ-bump.mjs"), "utf8");
    // Comments stripped first: the doc comment on `npmBinary` quotes the removed option
    // by name on purpose, and the assertion is about executable code.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toMatch(/shell\s*:/);
    expect(code).toContain("npmBinary()");
  });
});

/**
 * `main` with every real effect injected. The overrides exist because `main` used to
 * hardcode `run`/`listVersions`, so its exit-code contract — the thing the deployer
 * branches on and arms its revert path with — could not be exercised without firing real
 * `npm install`s against this repo.
 */
interface MainOverrides {
  run?: (specs: readonly string[]) => Promise<{ code: number; stderr: string }>;
  listVersions?: (pkg: string) => Promise<{ published: string[]; latest: string | null }>;
  installedVersion?: (pkg: string) => string | null;
  isKnownDependency?: (pkg: string) => boolean;
  verdictOut?: string | null;
}

/** Run `main`, capturing everything it prints so the flat lines bash greps are assertable. */
async function captureMain(
  argv: string[],
  overrides: MainOverrides,
): Promise<{ code: number; stdout: string }> {
  const out: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    out.push(args.map((a) => String(a)).join(" "));
  });
  try {
    const code = await main(argv, overrides);
    return { code, stdout: out.join("\n") };
  } finally {
    spy.mockRestore();
  }
}

/** A tree that genuinely changes when the install succeeds, as npm's really does. */
function movingTree(before: string, after: string) {
  const installed = new Map<string, string>(ORGAN_PACKAGES.map((p: string) => [p, before]));
  const run = async (specs: readonly string[]) => {
    for (const spec of specs) {
      const pkg = spec.slice(0, spec.lastIndexOf("@"));
      if (installed.has(pkg)) installed.set(pkg, after);
    }
    return { code: 0, stderr: "" };
  };
  return { run, installedVersion: (pkg: string) => installed.get(pkg) ?? null };
}

describe("main's exit-code contract — what arms the deployer's revert path", () => {
  it("exits 0 when at least one organ actually moved", async () => {
    // 0 is what sets BUMPED=1 in the deployer, which is what arms the
    // revert-and-rebuild-once path. It must mean "the tree changed", nothing looser.
    const { run, installedVersion } = movingTree("1.8.1", "1.14.0");
    const { code } = await captureMain([], {
      run,
      installedVersion,
      listVersions: async () => ({ published: ["1.8.1", "1.14.0"], latest: "1.14.0" }),
    });
    expect(code).toBe(0);
  });

  it("exits 3 when every organ was already current", async () => {
    // NOT a failure, and specifically not 0: the tree is identical to origin/main, so
    // BUMPED must stay 0 and the revert path must have nothing to revert.
    const { code } = await captureMain([], {
      run: async () => ({ code: 0, stderr: "" }),
      installedVersion: () => "1.14.0",
      listVersions: async () => ({ published: ["1.8.1", "1.14.0"], latest: "1.14.0" }),
    });
    expect(code).toBe(3);
  });

  it("exits 3 when every organ was held back", async () => {
    // A held-back organ is still a successful deploy — never exit 1, which the deployer
    // reports as "organ bump could not run".
    const { code, stdout } = await captureMain([], {
      run: async () => ({ code: 1, stderr: ERESOLVE_REAL }),
      installedVersion: () => "1.8.1",
      listVersions: async () => ({ published: ["1.8.1", "1.14.0"], latest: "1.14.0" }),
      isKnownDependency: () => false,
    });
    expect(code).toBe(3);
    expect(stdout).toMatch(/^ORGAN-HELDBACK\t/m);
  });

  it("emits the flat held-back line line-anchored and tab-led, exactly as bash greps it", async () => {
    // The pattern is `grep "^ORGAN-HELDBACK"$'\t'`: anchored, with an IMMEDIATE tab. The
    // emitting `console.log` is what has to satisfy it, so this asserts the real stdout
    // of a real held-back run rather than the formatter in isolation — indenting the line
    // to match the `→ ${pkg}` lines above it would break bash and nothing else.
    const { stdout } = await captureMain([], {
      run: async () => ({ code: 1, stderr: ERESOLVE_REAL }),
      installedVersion: () => "1.8.1",
      listVersions: async () => ({ published: ["1.8.1", "1.14.0"], latest: "1.14.0" }),
      isKnownDependency: () => false,
    });
    const line = stdout.split("\n").find((l: string) => l.includes(HELD_BACK_TAG) && l.includes("\t"));
    expect(line?.startsWith(`${HELD_BACK_TAG}\t`)).toBe(true);
    expect(line?.split("\t")).toHaveLength(4);
    expect(stdout).toMatch(new RegExp(`^${VERDICT_TAG} \\{`, "m"));
  });
});

describe("--verdict-out — the resolver writes the panel's file itself", () => {
  const dirs: string[] = [];
  const outPath = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "organ-verdict-out-"));
    dirs.push(dir);
    return join(dir, "organ-verdicts.json");
  };

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("writes the verdict JSON for a run that adopted nothing", async () => {
    // The whole point: bash used to recover this structure with
    // `sed -n 's/^ORGAN-VERDICT //p'` from a stream that ALSO carries npm's raw stdout
    // verbatim, so a package postinstall line starting with that prefix was concatenated
    // into the panel's file and broke `JSON.parse` — after which the panel silently stops
    // explaining held-back organs forever. And a held-back-only run is exactly the run
    // that MUST still produce an explanation.
    const path = outPath();
    const { code } = await captureMain(["--verdict-out", path], {
      run: async () => ({ code: 1, stderr: ERESOLVE_REAL }),
      installedVersion: () => "1.8.1",
      listVersions: async () => ({ published: ["1.8.1", "1.14.0"], latest: "1.14.0" }),
      isKnownDependency: () => false,
    });
    expect(code).toBe(3);
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { verdicts: OrganVerdict[] };
    expect(parsed.verdicts.map((v: OrganVerdict) => v.pkg)).toEqual([...ORGAN_PACKAGES]);
    expect(parsed.verdicts[0]).toMatchObject({
      from: "1.8.1",
      to: null,
      target: "1.14.0",
      outcome: "held-back",
    });
    expect(parsed.verdicts[0].note).toContain("@ouronet/ouronet-core");
    // temp+rename, so a reader never sees a partial file and no scratch file is left.
    expect(existsSync(`${path}.tmp`)).toBe(false);
  });

  it("does not treat the path as an organ name", async () => {
    // `main` selects organs with `argv.filter((a) => !a.startsWith("-"))`, and a path does
    // not start with `-`: unparsed, `--verdict-out /path` would make "/path" the one and
    // only organ the deploy attempts, bumping nothing at all.
    const path = outPath();
    const { run, installedVersion } = movingTree("1.8.1", "1.14.0");
    await captureMain(["--verdict-out", path], {
      run,
      installedVersion,
      listVersions: async () => ({ published: ["1.8.1", "1.14.0"], latest: "1.14.0" }),
    });
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { verdicts: OrganVerdict[] };
    expect(parsed.verdicts.map((v: OrganVerdict) => v.pkg)).toEqual([...ORGAN_PACKAGES]);
  });

  it("never reports `could not run` just because the file could not be written", async () => {
    // Exit 1 tells the deployer the pins are untouched and makes it keep main's versions.
    // A pins-were-bumped run whose verdict file failed to write is NOT that case, and
    // saying so would leave the built image and the reported state disagreeing.
    const { run, installedVersion } = movingTree("1.8.1", "1.14.0");
    const unwritable = join(tmpdir(), "organ-verdict-missing-dir", "verdicts.json");
    const { code } = await captureMain([], {
      run,
      installedVersion,
      listVersions: async () => ({ published: ["1.8.1", "1.14.0"], latest: "1.14.0" }),
      verdictOut: unwritable,
    });
    expect(code).toBe(0);
    expect(existsSync(unwritable)).toBe(false);
  });
});
