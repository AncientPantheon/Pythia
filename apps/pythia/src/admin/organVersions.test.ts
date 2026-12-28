import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FetchImpl } from "../dial/index.js";
import {
  ORGAN_PACKAGES,
  readInstalledOrganVersion,
  fetchLatestOrganVersion,
  collectOrganVersions,
} from "./organVersions.js";

// A fetch stub returning a fixed npm packument (or a failure) — no network in tests.
function npmStub(distTagLatest: string | null, ok = true): FetchImpl {
  return (async () =>
    ({
      ok,
      status: ok ? 200 : 500,
      json: async () => ({ "dist-tags": distTagLatest ? { latest: distTagLatest } : {} }),
    }) as unknown as Response) as FetchImpl;
}

/**
 * A scratch deploy spool + the verdict fixtures, shared by the data half and the panel
 * half of this file: the C3 wire test renders a REAL `collectOrganVersions` result, so it
 * needs the same verdict file the data tests build.
 */
const made: string[] = [];

/** A scratch spool whose `state/` holds exactly the given verdict-file body. */
function spool(body: string | null): NodeJS.ProcessEnv {
  const base = mkdtempSync(join(tmpdir(), "organ-verdicts-"));
  made.push(base);
  mkdirSync(join(base, "state"), { recursive: true });
  if (body !== null) writeFileSync(join(base, "state", "organ-verdicts.json"), body);
  return { PYTHIA_DEPLOY_DIR: base };
}

const verdictFile = (verdicts: unknown[]): string =>
  JSON.stringify({ deployId: "abcdef12-0000-4000-8000-000000000000", writtenAt: "2026-12-25T00:00:00Z", verdicts });

const HELD_CODEX = {
  pkg: "@ancientpantheon/codex",
  from: "1.13.0",
  to: null,
  target: "999.0.0",
  outcome: "held-back",
  note: 'blocked by peer @ouronet/ouronet-core@">=5.4.2"',
};

afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("organ version reporting", () => {
  it("lists the three automaton organs in the fixed, canonical cross-Pantheon order — Pythia, Codex, Khronoton (automaton/05 §1e)", () => {
    expect(ORGAN_PACKAGES.map((o) => o.key)).toEqual(["pythia-client", "codex", "khronoton"]);
    expect(ORGAN_PACKAGES.map((o) => o.pkg)).toEqual([
      "@ancientpantheon/pythia-client",
      "@ancientpantheon/codex",
      "@ancientpantheon/khronoton-core",
    ]);
  });

  it("reads the real installed version from node_modules (a dotted semver, not 'unknown')", () => {
    const v = readInstalledOrganVersion("@ancientpantheon/codex");
    expect(v).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("reads the real installed version of pythia-client, now that it's a declared dependency", () => {
    const v = readInstalledOrganVersion("@ancientpantheon/pythia-client");
    expect(v).toMatch(/^\d+\.\d+\.\d+/);
    expect(v).not.toBe("unknown");
  });

  it("returns 'unknown' for a package that isn't installed", () => {
    expect(readInstalledOrganVersion("@ancientpantheon/does-not-exist")).toBe("unknown");
  });

  it("reads dist-tags.latest from the registry, null on failure", async () => {
    expect(await fetchLatestOrganVersion("x", { fetchImpl: npmStub("9.9.9") })).toBe("9.9.9");
    expect(await fetchLatestOrganVersion("x", { fetchImpl: npmStub(null, false) })).toBeNull();
  });

  it("collectOrganVersions flags updateAvailable only when the registry is strictly newer", async () => {
    // Force a huge available version so both organs read as update-available.
    const organs = await collectOrganVersions({ fetchImpl: npmStub("999.0.0") });
    expect(organs).toHaveLength(3);
    for (const o of organs) {
      expect(o.installed).toMatch(/^\d+\.\d+\.\d+/);
      expect(o.available).toBe("999.0.0");
      expect(o.updateAvailable).toBe(true);
      expect(typeof o.label).toBe("string");
      expect(o.pkg).toMatch(/^@ancientpantheon\//);
    }
    // Registry unreachable → available null, never an update.
    const offline = await collectOrganVersions({ fetchImpl: npmStub(null, false) });
    expect(offline.every((o) => o.available === null && o.updateAvailable === false)).toBe(true);
  });

  it("collectOrganVersions returns exactly 3 entries, in ORGAN_PACKAGES order, pythia-client first", async () => {
    const organs = await collectOrganVersions({ fetchImpl: npmStub("1.0.0") });
    expect(organs).toHaveLength(3);
    expect(organs.map((o) => o.key)).toEqual(["pythia-client", "codex", "khronoton"]);
    expect(organs[0].pkg).toBe("@ancientpantheon/pythia-client");
    expect(organs[0].label).toBe("Pythia");
  });
});

/**
 * The deploy's per-organ verdicts, written by the HOST deployer into the root-owned
 * `state/` dir (`deploy/host/pythia-deploy.sh`) and read here best-effort so the panel
 * can answer the operator's actual question — "why didn't this update?" — instead of
 * advertising `v1.13.0 → v1.14.0` forever for a release that is deliberately unreachable.
 */
describe("collectOrganVersions — held-back verdicts from the deployer", () => {
  const organsWith = async (env: NodeJS.ProcessEnv) =>
    collectOrganVersions({ fetchImpl: npmStub("999.0.0"), env });

  it("attaches the reason and the refused version to the held-back organ only", async () => {
    // The whole point of the topic: the panel must say WHY. Without this the operator
    // reads the same "update available" that cost a full diagnostic round-trip, and the
    // deploy log that explains it is thousands of build lines away on the box.
    const organs = await organsWith(spool(verdictFile([HELD_CODEX])));
    const codex = organs.find((o) => o.key === "codex");
    expect(codex?.heldBack).toEqual({
      // `kind` distinguishes a RESOLVER refusal (this case) from an adoption the image
      // build rolled back — see the "an adoption the build rolled back" suite below.
      kind: "held-back",
      target: "999.0.0",
      reason: 'blocked by peer @ouronet/ouronet-core@">=5.4.2"',
    });
    // Every other row is untouched — one organ's conflict explains one organ.
    expect(organs.filter((o) => o.heldBack !== null)).toHaveLength(1);
  });

  it("degrades to null when NO deploy has ever run (dev box, fresh box)", async () => {
    // This is the state of every dev machine (no PYTHIA_DEPLOY_DIR at all) and of every
    // freshly provisioned box until its first deploy. If the panel threw here, the
    // version readout would be dead on exactly the boxes nobody has looked at yet.
    const dev = await collectOrganVersions({ fetchImpl: npmStub("999.0.0"), env: {} });
    expect(dev).toHaveLength(3);
    expect(dev.every((o) => o.heldBack === null)).toBe(true);

    const neverDeployed = await organsWith(spool(null)); // spool exists, file does not
    expect(neverDeployed.every((o) => o.heldBack === null)).toBe(true);
  });

  it("degrades to null on a malformed or truncated verdict file", async () => {
    // The file is written by a separate process on the host; a half-written or
    // hand-edited file must cost the panel its explanation, never its readout.
    for (const body of ['{"verdicts":[{"pkg":"@ancientpa', "not json at all", "", "null", '{"verdicts":"nope"}']) {
      const organs = await organsWith(spool(body));
      expect(organs).toHaveLength(3);
      expect(organs.every((o) => o.heldBack === null)).toBe(true);
    }
  });

  it("does not report an organ as held back when the verdict says it reached the installed version", async () => {
    // A verdict whose `to` IS what is installed describes a successful adoption. Reading
    // it as "held back" would tell the operator a version is unreachable while they are
    // looking at the row that runs it.
    const installed = (await organsWith(spool(null))).find((o) => o.key === "codex")?.installed;
    expect(installed).toMatch(/^\d+\.\d+\.\d+/);
    const organs = await organsWith(
      spool(verdictFile([{ ...HELD_CODEX, to: installed, outcome: "held-back" }])),
    );
    expect(organs.find((o) => o.key === "codex")?.heldBack).toBeNull();
  });

  it("ignores a verdict naming an organ the panel no longer carries", async () => {
    // Organs come and go; a stale verdict for a dropped organ must not invent a row (or
    // leak its reason onto a neighbour, which is what a positional match would do).
    const organs = await organsWith(
      spool(verdictFile([{ ...HELD_CODEX, pkg: "@ancientpantheon/retired-organ" }, HELD_CODEX])),
    );
    expect(organs).toHaveLength(3);
    expect(organs.map((o) => o.key)).toEqual(["pythia-client", "codex", "khronoton"]);
    expect(organs.filter((o) => o.heldBack !== null).map((o) => o.key)).toEqual(["codex"]);
  });

  it("leaves an adopted or already-current organ unexplained — there is nothing to explain", async () => {
    // A "⚠ held back" chip on an organ that moved would train the operator to ignore the
    // one row that matters.
    const organs = await organsWith(
      spool(
        verdictFile([
          { ...HELD_CODEX, to: "1.14.0", outcome: "adopted", note: "resolved at @latest" },
          {
            pkg: "@ancientpantheon/khronoton-core",
            from: "0.36.0",
            to: "0.36.0",
            outcome: "already-current",
            note: "resolved at @latest",
          },
        ]),
      ),
    );
    expect(organs.every((o) => o.heldBack === null)).toBe(true);
  });

  it("does NOT attribute the recorded reason to a release the deploy never evaluated", async () => {
    // The incident this guards: Codex is held back with `blocked by peer
    // ouronet-core >=5.4.2`, recorded when latest was 1.14.0. npm then publishes a newer
    // release — which may well RELAX that very peer — and the row would render
    // "v999.0.0 not adopted on purpose — blocked by peer ..." about a version no deploy
    // has ever attempted. A reason that names the wrong release is worse than no reason:
    // the plain arrow is at least true.
    const organs = await organsWith(
      spool(verdictFile([{ ...HELD_CODEX, target: "1.14.0" }])), // registry says 999.0.0
    );
    const codex = organs.find((o) => o.key === "codex");
    expect(codex?.updateAvailable).toBe(true);
    expect(codex?.heldBack).toBeNull();
  });

  it("cannot tie a verdict with no recorded target to the advertised release", async () => {
    // A verdict file written before `target` was persisted. The reason is real but
    // unattributable: nothing in it says WHICH version was refused, so hanging it on the
    // live `available` is the same false statement by another route. Degrades, never throws.
    const legacy = { ...HELD_CODEX };
    delete (legacy as { target?: unknown }).target;
    const organs = await organsWith(spool(verdictFile([legacy])));
    expect(organs).toHaveLength(3);
    expect(organs.find((o) => o.key === "codex")?.heldBack).toBeNull();
  });

  /**
   * `reason` is raw npm stderr that crosses root → verdict file → container → EVERY
   * `/admin/version-info` response → the operator's DOM. `textContent` stops markup; it
   * does not stop presentation, and nothing stops size. Both are fixed here, server side,
   * before the string leaves the process — not in the renderer, which is one consumer of
   * several and the furthest point from the source.
   */
  const reasonOf = async (note: string): Promise<string | undefined> => {
    const organs = await organsWith(spool(verdictFile([{ ...HELD_CODEX, note }])));
    return organs.find((o) => o.key === "codex")?.heldBack?.reason;
  };

  it("flattens a multi-line npm error into the row's single sentence", async () => {
    // npm's ERESOLVE output is a block, not a line. Dropped verbatim into a one-line
    // badge the newlines collapse into nothing and the words run together
    // ("...core@>=5.4.2"Fix the upstream..."), which is how an explanation becomes noise.
    expect(await reasonOf("blocked by peer\n\tourone t-core\r\n  >=5.4.2   now")).toBe(
      "blocked by peer ourone t-core >=5.4.2 now",
    );
  });

  it("strips control characters and bidi overrides that rewrite the sentence around them", async () => {
    // U+202E (RTL override) re-orders every character that FOLLOWS it — including the
    // rest of the panel's own sentence, which the reason is interpolated into. A reason
    // is third-party text; it may describe the hold-back, never re-render the row.
    const reason = await reasonOf("peer \u202Eouronet\u2066-core\u200F 5.4.2\u0007\u009B[31m");
    expect(reason).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/);
    expect(reason).toContain("ouronet");
    expect(reason).toContain("5.4.2");
  });

  it("caps a runaway reason with a visible ellipsis instead of re-serializing it forever", async () => {
    // Unbounded, this string is embedded in every single version-info response for as
    // long as the organ stays held back — one pathological npm error line taxes every
    // panel load. The cap is visible so the operator knows the text was cut, not lost.
    const reason = await reasonOf(`blocked by peer ${"x".repeat(2000)} END`);
    expect(reason?.length).toBeLessThanOrEqual(300);
    expect(reason?.startsWith("blocked by peer xxxx")).toBe(true);
    expect(reason?.endsWith("…")).toBe(true);
    expect(reason).not.toContain("END");
  });

  it("cleans the recorded target it forwards when the registry is unreachable", async () => {
    // Offline is the ONE path that passes a target through from the file instead of
    // comparing it away against the live registry value, so it is the one path where a
    // version string out of the verdict file reaches the response verbatim. It gets the
    // same treatment as the reason — same file, same writer, same destination.
    const organs = await collectOrganVersions({
      fetchImpl: npmStub(null, false),
      env: spool(verdictFile([{ ...HELD_CODEX, target: "1.14.0\u202E\u0007 " }])),
    });
    expect(organs.find((o) => o.key === "codex")?.heldBack?.target).toBe("1.14.0");
  });

  it("still explains a held-back organ when the registry is unreachable", async () => {
    // Offline, `available` is null and the row reads "latest: unreachable" — but the
    // recorded reason is local and still the best answer the panel has.
    const organs = await collectOrganVersions({
      fetchImpl: npmStub(null, false),
      env: spool(verdictFile([HELD_CODEX])),
    });
    const codex = organs.find((o) => o.key === "codex");
    expect(codex?.available).toBeNull();
    expect(codex?.heldBack?.reason).toContain("@ouronet/ouronet-core");
    expect(codex?.heldBack?.target).toBe("999.0.0");
  });
});

/**
 * The panel half of the same answer. `public/admin.js` is hand-written vanilla DOM with
 * no build step and no module exports, so `verRow` is lifted out of the file as source
 * and evaluated against a minimal fake document — the same "no jsdom" approach as
 * `src/landing/testDom.ts`, which is why this lives next to the data it renders.
 */
describe("admin.js verRow — the rendered version row", () => {
  interface FakeEl {
    tag: string;
    className: string;
    own: string;
    children: FakeEl[];
    textContent: string;
    appendChild(child: FakeEl): FakeEl;
    append(...kids: FakeEl[]): void;
  }

  /**
   * Minimal element. `innerHTML` THROWS on purpose: the held-back reason is raw npm
   * output reaching the browser, so the day someone renders it as HTML instead of text
   * this test is what fails instead of a user.
   */
  function createElement(tag: string): FakeEl {
    const el = {
      tag,
      className: "",
      own: "",
      children: [] as FakeEl[],
      appendChild(child: FakeEl): FakeEl {
        el.children.push(child);
        return child;
      },
      append(...kids: FakeEl[]): void {
        el.children.push(...kids);
      },
    } as FakeEl;
    Object.defineProperty(el, "textContent", {
      get: (): string => [el.own, ...el.children.map((c) => c.textContent)].join(" "),
      set: (value: string) => {
        el.children.length = 0;
        el.own = value;
      },
    });
    Object.defineProperty(el, "innerHTML", {
      set: () => {
        throw new Error("verRow must never assign innerHTML — the reason is untrusted npm text");
      },
    });
    return el;
  }

  type VerRow = (
    label: string,
    sub: string,
    installed: string,
    available: string | null,
    updateAvailable: boolean,
    // Mirrors `OrganHeldBack`: `kind` distinguishes a resolver refusal from an
    // adoption the image build rolled back, and the renderer must word them differently.
    heldBack?: {
      kind?: "held-back" | "reverted";
      target: string | null;
      reason: string;
    } | null,
  ) => FakeEl;

  type RenderVersionNetwork = (container: FakeEl, info: Record<string, unknown>) => void;

  /**
   * The whole version-readout renderer — `verBadge`, `verRow`, `verGroup` AND
   * `renderVersionNetwork` — lifted verbatim out of the real `public/admin.js`.
   *
   * The slice deliberately reaches past `verRow` to its CALL SITE. Testing `verRow`
   * alone leaves the one line that decides whether `heldBack` is ever passed at all
   * unexecuted: drop the 6th argument and every `verRow` test still passes against a
   * hand-made `heldBack`, while the real panel renders a bare arrow forever.
   */
  const { verRow, renderVersionNetwork } = ((): {
    verRow: VerRow;
    renderVersionNetwork: RenderVersionNetwork;
  } => {
    const file = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "public", "admin.js");
    const src = readFileSync(file, "utf8");
    const from = src.indexOf("function verBadge(");
    const to = src.indexOf("async function loadDeployStatus(");
    if (from === -1 || to === -1 || to < from) {
      throw new Error("could not locate verBadge…renderVersionNetwork in public/admin.js");
    }
    return new Function(
      "document",
      `${src.slice(from, to)}\nreturn { verRow, renderVersionNetwork };`,
    )({ createElement }) as { verRow: VerRow; renderVersionNetwork: RenderVersionNetwork };
  })();

  const HELD = {
    target: "1.14.0",
    reason: 'blocked by peer @ouronet/ouronet-core@">=5.4.2"',
  };

  const REVERTED = {
    kind: "reverted" as const,
    target: "1.14.0",
    reason: "no space left on device",
  };

  it("says ROLLED BACK for a reverted adoption and never calls it deliberate", () => {
    // A `reverted` verdict means the organ RESOLVED and INSTALLED fine and the image
    // build then failed, so the deploy restored the committed pin. On this box that has
    // been intermittent — one deploy adopted khronoton, the next did not — which points
    // at the build host, not the release. Rendering it as "not adopted on purpose" sends
    // the operator to the constructor team for a disk-full build. That cost a diagnostic
    // round-trip on 2026-12-28.
    const text = verRow("Codex", "@a/codex", "1.8.1", "1.14.0", true, REVERTED).textContent;
    expect(text).toContain("ROLLED BACK");
    expect(text).toContain("no space left on device");
    expect(text).toContain("1.14.0");
    expect(text).not.toMatch(/on purpose/i);
    expect(text).not.toContain("→");
  });

  it("still calls a genuine resolver hold-back deliberate", () => {
    const text = verRow("Codex", "@a/codex", "1.13.0", "1.14.0", true, {
      kind: "held-back" as const,
      ...HELD,
    }).textContent;
    expect(text).toMatch(/not adopted on purpose/i);
    expect(text).not.toContain("ROLLED BACK");
  });

  it("keeps the three pre-existing states untouched when nothing is held back", () => {
    // The verdict file does NOT exist on a dev box or on any box that has never
    // deployed, so `heldBack` is absent far more often than it is present. The readout
    // operators use every day must render exactly as it did before this feature.
    expect(verRow("Codex", "@a/codex", "1.13.0", "1.13.0", false).textContent).toContain(
      "up to date",
    );
    const update = verRow("Codex", "@a/codex", "1.13.0", "1.14.0", true).textContent;
    expect(update).toContain("→");
    expect(update).toContain("v1.14.0");
    expect(verRow("Codex", "@a/codex", "1.13.0", null, false).textContent).toContain(
      "latest: unreachable",
    );
  });

  it("replaces the bare arrow with the deliberate-hold-back reason", () => {
    // The symptom the whole topic exists to end: `Codex v1.13.0 → v1.14.0` rendered
    // forever, with nothing saying 1.14.0 is unreachable BY DESIGN until Khronoton
    // accepts ouronet-core 5.x. An arrow alone reads as "a deploy will fix this".
    const text = verRow("Codex", "@a/codex", "1.13.0", "1.14.0", true, HELD).textContent;
    expect(text).toContain("v1.13.0");
    expect(text).toContain("1.14.0");
    expect(text).toMatch(/not adopted/i);
    expect(text).toContain('@ouronet/ouronet-core@">=5.4.2"');
    // The arrow chip is what it REPLACES — leaving both would say two opposite things.
    expect(text).not.toContain("→");
  });

  it("still reads 'up to date' when a stale verdict disagrees with the registry", () => {
    // Verdicts are from the last deploy; npm is live. If the organ has since been
    // adopted (no update available), the row must not contradict itself by explaining
    // why the version it is already running was refused.
    const text = verRow("Codex", "@a/codex", "1.14.0", "1.14.0", false, HELD).textContent;
    expect(text).toContain("up to date");
    expect(text).not.toMatch(/not adopted/i);
  });

  it("renders a reason that looks like markup as TEXT, never as HTML", () => {
    // The reason is npm/registry output verbatim. `verRow` is textContent-only by
    // convention; this pins the convention instead of trusting it.
    const nasty = '<img src=x onerror="alert(1)">';
    const text = verRow("Codex", "@a/codex", "1.13.0", "1.14.0", true, {
      target: "1.14.0",
      reason: nasty,
    }).textContent;
    expect(text).toContain(nasty);
  });

  it("renders 'installed version unreadable' ahead of any hold-back reason", () => {
    // `readInstalledOrganVersion` returns "unknown" as a NORMAL outcome (nested vs
    // hoisted node_modules layouts), so this branch is reachable in production, and a
    // reordering that let the hold-back branch win first would render "vunknown not
    // adopted on purpose — …": a claim about a version while admitting we cannot read
    // which version is running. Pins the order, not just the branch.
    const text = verRow("Codex", "@a/codex", "unknown", "1.14.0", true, HELD).textContent;
    expect(text).toContain("installed version unreadable");
    expect(text).not.toMatch(/not adopted/i);
  });

  it("passes a REAL collectOrganVersions row through renderVersionNetwork to the DOM", async () => {
    // The producer→renderer wire, asserted once instead of two mirrors: every other test
    // here checks `verRow` against a hand-made `heldBack` and every data test checks
    // `collectOrganVersions` against nothing rendered. Between them sits the single line
    // that forwards the 6th argument — drop it, or rename `organs`, and the panel is back
    // to "Codex v1.13.0 → v999.0.0" forever with no explanation, which is the exact
    // defect this topic exists to remove.
    const organs = await collectOrganVersions({
      fetchImpl: npmStub("999.0.0"),
      env: spool(verdictFile([HELD_CODEX])),
    });
    const container = createElement("div");
    renderVersionNetwork(container, {
      installed: "3.3.15",
      available: "3.3.15",
      updateAvailable: false,
      organs,
    });
    const text = container.textContent;
    expect(text).toContain("Constructors");
    expect(text).toContain("Codex");
    expect(text).toMatch(/not adopted/i);
    expect(text).toContain('blocked by peer @ouronet/ouronet-core@">=5.4.2"');
    // The organs that were NOT held back keep their ordinary readout.
    expect(text).toContain("Khronoton");
    expect(text).toContain("→");
  });
});

/**
 * Regression suite for the 2026-12-28 "organs never update and nothing says why".
 *
 * The deploy's revert path (build fails with newly adopted pins -> `git reset --hard
 * origin/main` -> rebuild) used to DISCARD the staged verdicts. The intent was honest —
 * never publish "adopted v1.14.0" for pins the build threw away — but the effect was that
 * a reverted adoption is indistinguishable on the panel from "no deploy has ever run": a
 * bare `v1.8.1 -> v1.14.0` arrow with no explanation.
 *
 * The deployer now rewrites each `adopted` verdict as `reverted` and publishes it. These
 * tests pin the reporting half.
 */
describe("collectOrganVersions — an adoption the build rolled back", () => {
  const REVERTED_CODEX = {
    pkg: "@ancientpantheon/codex",
    from: "1.8.1",
    to: "1.8.1",
    target: "1.14.0",
    outcome: "reverted",
    note: "no space left on device",
  };

  it("reports a reverted adoption instead of showing a bare arrow with no reason", async () => {
    const rows = await collectOrganVersions({
      env: spool(verdictFile([REVERTED_CODEX])),
      fetchImpl: (async () =>
        new Response(JSON.stringify({ "dist-tags": { latest: "1.14.0" } }), {
          status: 200,
        })) as unknown as typeof fetch,
    });
    const codex = rows.find((r) => r.pkg === "@ancientpantheon/codex")!;
    expect(codex.heldBack).not.toBeNull();
    expect(codex.heldBack!.target).toBe("1.14.0");
    expect(codex.heldBack!.reason).toContain("no space left on device");
  });

  it("marks it as REVERTED, not held-back — the two have different causes and different fixes", async () => {
    const rows = await collectOrganVersions({
      env: spool(verdictFile([REVERTED_CODEX])),
      fetchImpl: (async () =>
        new Response(JSON.stringify({ "dist-tags": { latest: "1.14.0" } }), {
          status: 200,
        })) as unknown as typeof fetch,
    });
    const codex = rows.find((r) => r.pkg === "@ancientpantheon/codex")!;
    // "held-back" means the RESOLVER refused it before the build ran — a real
    // incompatibility the constructor must fix. "reverted" means it resolved and
    // installed fine and the IMAGE BUILD then failed, which on this box has been
    // intermittent (one deploy adopted khronoton, the next did not). Telling an
    // operator "not adopted on purpose" for a disk-full build is a false diagnosis.
    expect(codex.heldBack!.kind).toBe("reverted");
  });

  it("still reports a genuine resolver hold-back as held-back", async () => {
    const rows = await collectOrganVersions({
      env: spool(verdictFile([{ ...HELD_CODEX, target: "1.14.0" }])),
      fetchImpl: (async () =>
        new Response(JSON.stringify({ "dist-tags": { latest: "1.14.0" } }), {
          status: 200,
        })) as unknown as typeof fetch,
    });
    const codex = rows.find((r) => r.pkg === "@ancientpantheon/codex")!;
    expect(codex.heldBack!.kind).toBe("held-back");
  });

  it("does NOT report a revert whose target is not the version the row advertises", async () => {
    // Same rule the held-back path already follows: a reason recorded for 1.14.0 says
    // nothing about 1.15.0, and asserting it would be a flat falsehood about a release
    // no deploy has attempted.
    const rows = await collectOrganVersions({
      env: spool(verdictFile([REVERTED_CODEX])),
      fetchImpl: (async () =>
        new Response(JSON.stringify({ "dist-tags": { latest: "1.15.0" } }), {
          status: 200,
        })) as unknown as typeof fetch,
    });
    expect(rows.find((r) => r.pkg === "@ancientpantheon/codex")!.heldBack).toBeNull();
  });
});
