import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { subset } from "semver";
import { ORGAN_PACKAGES } from "../../../../scripts/organ-bump.mjs";

// WHY THIS GUARD EXISTS — the 2026-12-31 incident, in one sentence:
//
//   `apps/pythia` declared `@ouronet/ouronet-core: "^4.6.0"` for a package NOTHING in
//   our source imports. Codex 1.14.0 raised its peer to `>=5.4.2`. `^4.6.0` cannot reach
//   5.x, so every Codex from 1.14.0 on became uninstallable and the organ sat at its pin
//   floor (1.8.1) for SEVEN releases while Khronoton adopted normally — Khronoton's own
//   peer is `^4.6.0 || >=5.4.2`, which is exactly why it was never blocked.
//
// The pin protected nothing. We never call that library, so we have no basis for a
// compatibility bound on it — and no import can ever break to remind anyone the bound is
// stale. It was a CEILING ON WHAT THE ORGANS ARE ALLOWED TO REQUIRE, which is backwards:
// the consumer declares its own bounds. We mirror; we do not invent.
//
// THE INVARIANT: for a dependency our source never imports, our declared range must
// ADMIT EVERY VERSION every installed organ's peer range admits. Formally, each organ's
// peer range must be a SUBSET of ours. If it is not, we can lock that organ out.
//
// Why a subset check and not "must be a floor": a bare `>=` is not automatically right.
// Codex pins `@noble/curves` to the EXACT version `1.9.7` while the registry's latest is
// 2.5.2, so `>=1.9.7` would drag a major we never call into the image (npm nests, so
// Codex would still get 1.9.7 — we would simply carry both). Mirroring the consumer's own
// range is both narrower and more honest.
//
// This guard is deliberately NOT a check that today's tree resolves — npm already
// guarantees that, which is why a green suite said nothing for seven Codex releases. It
// asserts that no bound OF OURS can lock an organ out. Run against the state before the
// fix it is red on `^4.6.0` for Codex 1.8.1's `>=4.6.0` peer, i.e. it would have failed
// YEARS before the release that actually bit.

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

/**
 * The text of every non-test source file, for import detection.
 *
 * Tests are excluded on purpose: a package named only by a test fixture is not a package
 * the service calls. `ouronet-core`'s only source matches were fixtures quoting the very
 * ERESOLVE error above.
 */
function sourceText(): string {
  const files: string[] = [];
  (function walk(dir: string): void {
    for (const entry of readdirSync(dir)) {
      const p = join(dir, entry);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) files.push(p);
    }
  })(join(root, "apps", "pythia", "src"));
  return files.map((f) => readFileSync(f, "utf8")).join("\n");
}

/**
 * Matches BOTH `from "pkg"` and `await import("pkg")`, bare or subpath.
 *
 * The dynamic form is not an edge case: the first draft of this detector matched only
 * `from "` and wrongly flagged `@ouronet/dalos-crypto`, which
 * `connectors/verify/apolloVerify.ts` loads as `await import(".../registry")`. A guard
 * that false-positives on a real import gets suppressed rather than fixed.
 */
function isImported(pkg: string, src: string): boolean {
  const escaped = pkg.replace(/[.*+?^${}()|[\]\\/@-]/g, "\\$&");
  return new RegExp(`(?:from|import\\()\\s*["']${escaped}(?:/|["'])`).test(src);
}

/** Every peer requirement declared by the organs AS INSTALLED — read off disk, never copied. */
function organPeers(): Map<string, { organ: string; range: string }[]> {
  const peers = new Map<string, { organ: string; range: string }[]>();
  for (const organ of ORGAN_PACKAGES) {
    const manifest = join(root, "node_modules", ...organ.split("/"), "package.json");
    const pkg = JSON.parse(readFileSync(manifest, "utf8")) as {
      peerDependencies?: Record<string, string>;
    };
    for (const [dep, range] of Object.entries(pkg.peerDependencies ?? {})) {
      peers.set(dep, [...(peers.get(dep) ?? []), { organ, range }]);
    }
  }
  return peers;
}

// THE ROOT MANIFEST IS COVERED TOO, AND BY A STRICTER RULE. npm resolves a workspace
// tree as one problem, so a bound in the root manifest constrains what `apps/pythia` can
// install — the design doc for the ladder records exactly that, as the mechanism that
// held `ouronet-core` at 4.6.0 for the hoisted organ. But the root ships NO code: it is a
// hoisting convenience. A bound there can therefore only ever restrict an organ, never
// protect a call site, so the import exemption does not apply to it at all.
describe("peer-only pins — a range of ours must never lock an organ out", () => {
  const declared = (
    JSON.parse(readFileSync(join(root, "apps", "pythia", "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    }
  ).dependencies;
  const src = sourceText();
  const peers = organPeers();

  it("reads the organs' real peer requirements off disk, so the check cannot be vacuous", () => {
    // Without this the main assertion passes by finding nothing to check — the half a
    // green suite cannot vouch for.
    expect(peers.size).toBeGreaterThan(0);
    expect(peers.has("@ouronet/ouronet-core")).toBe(true);
  });

  it("still recognises a DYNAMICALLY imported dependency as imported", () => {
    // The false positive this detector shipped with on its first draft.
    expect(isImported("@ouronet/dalos-crypto", src)).toBe(true);
    expect(isImported("@ouronet/ouronet-core", src)).toBe(false);
  });

  it("would have been RED on the pin that caused the incident", () => {
    // `^4.6.0` against Codex 1.8.1's own `>=4.6.0` peer — the state of the repo for the
    // whole time the organ was stuck. Pins that this guard catches the real shape, not a
    // shape invented after the fact.
    expect(subset(">=4.6.0", "^4.6.0")).toBe(false);
    expect(subset(">=5.4.2", "^4.6.0")).toBe(false);
  });

  /** Every organ peer range this manifest narrows. */
  function lockouts(label: string, ranges: Record<string, string>, exemptImported: boolean): string[] {
    const offenders: string[] = [];
    for (const [pkg, ours] of Object.entries(ranges)) {
      // We call it: our bound is a real claim about OUR call sites, and the honest answer
      // to an organ outgrowing it is to update our code, not to widen in silence.
      if (exemptImported && isImported(pkg, src)) continue;
      const requirements = peers.get(pkg);
      if (!requirements) continue; // no organ peers it: our bound cannot lock anyone out
      for (const { organ, range } of requirements) {
        if (!subset(range, ours)) {
          offenders.push(`${label} ${pkg}: ours "${ours}" does NOT admit ${organ}'s "${range}"`);
        }
      }
    }
    return offenders;
  }

  it("admits every version every organ peer admits, for each dependency we never call", () => {
    expect(lockouts("apps/pythia", declared, true)).toEqual([]);
  });

  it("does not let the ROOT manifest narrow what the service may install", () => {
    const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect([
      ...lockouts("root.dependencies", rootPkg.dependencies ?? {}, false),
      ...lockouts("root.devDependencies", rootPkg.devDependencies ?? {}, false),
    ]).toEqual([]);
  });
});
