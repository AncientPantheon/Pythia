import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeFakeDocument, type FakeElement } from "../src/landing/testDom.js";

/**
 * The BEHAVIOURAL half of the Mempool sub-view (docs/work/public-mempool-view).
 *
 * `tests/landing-wiring.test.ts` asserts the served SOURCE TEXT of `/app.js` — which
 * proves a guard is spelled correctly, never that it runs. This file runs it. The
 * landing bundle is hand-written vanilla DOM with no build step and no module exports,
 * so the mempool region is lifted out of the real `public/app.js` as source and
 * evaluated against the fake document from `src/landing/testDom.ts` — the same "no
 * jsdom" approach as `src/admin/organVersions.test.ts`, which does this for `verRow`.
 *
 * Every assertion here reads back `textContent`, so a render that stopped producing
 * text would fail even if it still produced elements.
 */

// ── lifting the real bundle ──────────────────────────────────────────────────

const APP_JS = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "app.js");
const SRC = readFileSync(APP_JS, "utf8");

/** Slice `[from, to)` out of the bundle, refusing to run against a stale anchor. */
function region(from: string, to: string): string {
  const start = SRC.indexOf(from);
  if (start === -1) throw new Error(`public/app.js no longer contains \`${from}\``);
  const end = SRC.indexOf(to, start + from.length);
  if (end <= start) throw new Error(`public/app.js: \`${to}\` does not follow \`${from}\``);
  return SRC.slice(start, end);
}

/** One top-level `function name(…) {…}` — top-level closers sit at column 0. */
function fnSource(name: string): string {
  return `${region(`function ${name}(`, "\n}")}\n}`;
}

interface StubResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

interface MempoolModule {
  renderMempoolView(body: FakeElement, snap: unknown): void;
  buildMempoolNodes(nodeLoad: unknown): FakeElement;
  loadMempool(): Promise<void>;
  loadMempoolAdmin(): Promise<void>;
  lookupMempoolKey(): Promise<void>;
  /** Re-arms the 15s poll — and, with it, resets the once-per-view admin probe. */
  startMempoolRefresh(): void;
}

/** The seam each test drives: the elements rendered into, and the fetch it answers with. */
interface HarnessState {
  /** The elements `app.js` renders into, by the id it looks them up under. */
  ids: Record<string, FakeElement>;
  /** Every URL fetched, in order — the "did it even call out?" assertion. */
  calls: string[];
  /** The response (or thrower) the next fetch resolves to. */
  reply: (url: string) => Promise<StubResponse>;
}

interface Harness extends HarnessState, MempoolModule {}

const MEMPOOL_IDS = ["mempool-body", "mempool-admin", "mempool-key", "mempool-key-result"];

/**
 * Evaluate the real mempool source against a fake document.
 *
 * `el` and `fmtInt` are lifted too rather than re-implemented: `el()` is the single
 * place the bundle decides `textContent` over `innerHTML`, so a hand-written copy would
 * quietly keep these tests green through exactly the regression they exist to catch.
 *
 * Every element's `innerHTML` setter THROWS, which makes each render test an incidental
 * proof that the path never assigns markup — `status`, and the admin layer's `targetId`
 * and `url`, are server-origin strings painted onto a PUBLIC page.
 */
function harness(): Harness {
  const doc = makeFakeDocument();
  const createElement = (tag: string): FakeElement => {
    const node = doc.createElement(tag);
    Object.defineProperty(node, "innerHTML", {
      set: () => {
        throw new Error(`the mempool path assigned innerHTML on <${tag}> — it must be textContent`);
      },
      configurable: true,
    });
    return node;
  };

  const ids: Record<string, FakeElement> = {};
  for (const id of MEMPOOL_IDS) ids[id] = createElement("div");

  const calls: string[] = [];
  const state: HarnessState = {
    ids,
    calls,
    reply: async () => {
      throw new Error("no fetch reply configured for this test");
    },
  };

  const code = [
    fnSource("el"),
    fnSource("fmtInt"),
    // The whole sub-view: constants, builders, renderMempoolView, the two loaders,
    // the admin renderer, the key lookup and the refresh timer helpers. It has to
    // reach past `wireMempoolLookup` (addEventListener plumbing, defined but never
    // called here) because `startMempoolRefresh` carries the admin probe's reset.
    region("const MEMPOOL_INTERVAL_MS", "// ── top-level tabs"),
    "return { renderMempoolView, buildMempoolNodes, loadMempool, loadMempoolAdmin, renderMempoolAdmin, lookupMempoolKey, startMempoolRefresh };",
  ].join("\n\n");

  const built = new Function(
    "document",
    "fetch",
    "setInterval",
    "clearInterval",
    code,
  )(
    { createElement, getElementById: (id: string) => ids[id] ?? null },
    (url: string) => {
      calls.push(url);
      // Read through `state` on every call so a test can swap the reply mid-flight.
      return state.reply(url);
    },
    // Stubbed so `startMempoolRefresh()` can be called for its RESET without arming
    // a real 15s timer that would outlive the test file.
    () => 1,
    () => undefined,
  ) as MempoolModule;

  return Object.assign(state, built);
}

/** Collect every element carrying `className`, depth-first. `FakeElement.querySelectorAll`
 *  matches tags and `[data-*]` only, and the bars are addressed by class. */
function byClass(root: FakeElement, className: string): FakeElement[] {
  const hit: FakeElement[] = [];
  const walk = (node: FakeElement): void => {
    for (const child of node.children) {
      if ((child as unknown as { className?: string }).className === className) hit.push(child);
      walk(child);
    }
  };
  walk(root);
  return hit;
}

/** A response stub. `body` is only read when the caller actually parses it. */
const respond = (status: number, body: unknown = {}): ((url: string) => Promise<StubResponse>) =>
  async () => ({ ok: status >= 200 && status < 300, status, json: async () => body });

/** The wording an anonymous visitor must NEVER be shown on a 401-by-design path. */
const FAILURE_WORDING = /error|failed|failure|denied|forbidden|unauthori[sz]ed|not authori[sz]ed/i;

const ADMIN_SNAPSHOT = {
  keys: [
    {
      requestKey: "rk-aaa",
      status: "mined",
      targetId: "node-7",
      url: "https://node7.example",
      pool: "upload",
      placedAt: "2026-06-01T10:00:00Z",
    },
  ],
};

/** A fleet with traffic in it — the inverse of IDLE_SNAPSHOT for every polarity test. */
const BUSY_SNAPSHOT = {
  fleet: { nodes: 9, capacity: 90000, pending: 1200, mined: 340, pilingUp: 12, utilisation: 0.0133 },
  upload: { pending: 400, mined: 100, pilingUp: 12 },
  observation: { pending: 800, mined: 240, pilingUp: 0 },
  nodeLoad: [
    { share: 1, pilingUp: true },
    { share: 0.45, pilingUp: false },
    { share: 0, pilingUp: false },
  ],
};

/** The EXPECTED first state after deploy: nothing has been relayed yet. */
const IDLE_SNAPSHOT = {
  fleet: { nodes: 9, capacity: 90000, pending: 0, mined: 0, pilingUp: 0, utilisation: 0 },
  upload: { pending: 0, mined: 0, pilingUp: 0 },
  observation: { pending: 0, mined: 0, pilingUp: 0 },
  nodeLoad: [{ share: 0, pilingUp: false }],
};

// ── Layer C — the progressive-enhancement contract ───────────────────────────

describe("loadMempoolAdmin — the fetch every anonymous visitor makes", () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it("renders NOTHING and says nothing when /admin/mempool is 401 (the anonymous default)", async () => {
    // This is the path EVERY anonymous visitor takes on EVERY page load, and
    // design.md "Layer C" makes the server's 401 the admin check itself — so a 401 is
    // the normal case, not a failure. The regression guarded is the ordinary one: a
    // `catch`/non-ok branch that paints "Admin fetch failed" onto a page whose every
    // visitor is, by design, not an admin.
    h.reply = respond(401);
    await h.loadMempoolAdmin();

    expect(h.calls).toEqual(["/admin/mempool"]);
    const slot = h.ids["mempool-admin"];
    expect(slot.textContent).toBe("");
    expect(slot.children).toHaveLength(0);
    expect(slot.textContent).not.toMatch(FAILURE_WORDING);
  });

  it("DOES render the full breakdown on 200, so the empty-on-401 assertion is not vacuous", async () => {
    // Without this, "the slot is empty" would also pass for a renderer that is simply
    // broken for everyone, admin included — which is the failure mode an assertion
    // about absence cannot see on its own.
    h.reply = respond(200, ADMIN_SNAPSHOT);
    await h.loadMempoolAdmin();

    const text = h.ids["mempool-admin"].textContent;
    expect(text).toContain("Full breakdown");
    expect(text).toContain("node-7"); // real identity — admin layer only
    expect(text).toContain("https://node7.example");
    expect(text).toContain("rk-aaa");
  });

  it("clears a previously rendered breakdown when the session expires mid-view", async () => {
    // Sessions expire while a page sits open and the view re-polls every 15s. Leaving
    // the last admin render on screen would show node identity to a browser the server
    // has since stopped trusting — stale authorisation rendered as current.
    h.reply = respond(200, ADMIN_SNAPSHOT);
    await h.loadMempoolAdmin();
    expect(h.ids["mempool-admin"].textContent).toContain("node-7");

    h.reply = respond(401);
    await h.loadMempoolAdmin();
    expect(h.ids["mempool-admin"].textContent).toBe("");
    expect(h.ids["mempool-admin"].textContent).not.toMatch(FAILURE_WORDING);
  });

  it("swallows a thrown fetch the same way — the public layers stand alone", async () => {
    // Offline/CORS/aborted-navigation all reject rather than resolve non-ok. A throw
    // escaping here would abort `loadMempool`'s caller mid-tick and take the public
    // layers down with the optional one.
    h.reply = async () => {
      throw new Error("network down");
    };
    await expect(h.loadMempoolAdmin()).resolves.toBeUndefined();
    expect(h.ids["mempool-admin"].textContent).toBe("");
  });

  it("leaves the PUBLIC layers rendered when the admin layer is refused", async () => {
    // The end-to-end shape of the contract, through `loadMempool`: /api/mempool 200 +
    // /admin/mempool 401 is what an anonymous visitor actually gets, and the page must
    // read as a complete congestion view rather than as a half-loaded one.
    h.reply = async (url) =>
      url === "/api/mempool"
        ? { ok: true, status: 200, json: async () => BUSY_SNAPSHOT }
        : { ok: false, status: 401, json: async () => ({}) };
    await h.loadMempool();

    expect(h.calls).toEqual(["/api/mempool", "/admin/mempool"]);
    expect(h.ids["mempool-body"].textContent).toContain("Fleet mempool");
    expect(h.ids["mempool-body"].textContent).not.toMatch(FAILURE_WORDING);
    expect(h.ids["mempool-admin"].textContent).toBe("");
  });
});

// ── Layer B — the per-key lookup ─────────────────────────────────────────────

/** The lookup field is an `<input>`; `FakeElement` models no `value`, so set it here. */
function typeKey(h: Harness, value: string): void {
  (h.ids["mempool-key"] as unknown as { value: string }).value = value;
}

describe("lookupMempoolKey — one key's status", () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
    typeKey(h, "");
  });

  const result = (): string => h.ids["mempool-key-result"].textContent;

  it("tells an unknown key apart from a broken endpoint — 404 is answered, not reported", async () => {
    // The ordering this pins is load-bearing and invisible: production checks
    // `res.status === 404` BEFORE `!res.ok`, and a 404 is ALSO `!res.ok`. Swapping the
    // two — a plausible tidy-up, since the `!res.ok` branch looks like the general case
    // — turns every unknown key, the single most common lookup outcome, into
    // "Lookup unavailable (HTTP 404)": a correct answer rendered as a server fault.
    typeKey(h, "rk-unknown");
    h.reply = respond(404);
    await h.lookupMempoolKey();

    expect(result()).toContain("Unknown request key");
    expect(result()).not.toContain("404");
    expect(result()).not.toMatch(/unavailable/i);
  });

  it("reports a genuine server fault with its status, so 500 is not read as 'unknown key'", async () => {
    // The inverse of the above: collapsing both branches into the key-specific message
    // would tell an operator their key was never tracked while the observer is down.
    typeKey(h, "rk-aaa");
    h.reply = respond(500);
    await h.lookupMempoolKey();

    expect(result()).toBe("Lookup unavailable (HTTP 500).");
    expect(result()).not.toContain("Unknown request key");
  });

  it("formats a tracked key as status, placement time and block height", async () => {
    // The success path, which neither status test exercises — without it both branches
    // above could be reached for a 200 and nothing would notice.
    typeKey(h, "rk-aaa");
    h.reply = respond(200, {
      requestKey: "rk-aaa",
      status: "mined",
      placedAt: "2026-06-01T10:00:00Z",
      blockHeight: 1234567,
    });
    await h.lookupMempoolKey();

    // The timestamp is rendered with toLocaleString, so it is asserted structurally
    // rather than literally — the test must not depend on the runner's timezone.
    expect(result()).toMatch(/^mined · placed .+ · block 1,234,567$/);
  });

  it("omits the block clause for a key that is not yet mined", async () => {
    // `blockHeight` is absent until the transaction lands (design.md "Layer B" makes it
    // optional). Rendering it unguarded would print "· block 0" or "· block NaN" beside
    // a pending key and assert it was mined into a block that does not exist.
    typeKey(h, "rk-aaa");
    h.reply = respond(200, { requestKey: "rk-aaa", status: "pending", placedAt: "2026-06-01T10:00:00Z" });
    await h.lookupMempoolKey();

    expect(result()).toMatch(/^pending · placed .+$/);
    expect(result()).not.toContain("block");
  });

  it("asks for a key instead of fetching when the field is blank or whitespace", async () => {
    // The default state of the field on every page load. An unguarded empty key would
    // fetch `/api/mempool/key/` — a different route — on every stray click, and render
    // whatever that answers as if it were a key's status.
    typeKey(h, "   ");
    await h.lookupMempoolKey();

    expect(result()).toBe("Paste a request key to look up its status.");
    expect(h.calls).toEqual([]);
  });

  it("encodes a pasted value into the path instead of letting it steer the request", async () => {
    // Request keys are 43-char base64url hashes, but the field takes whatever is
    // pasted. Unencoded, a value containing `../` or `?` re-points the fetch at another
    // endpoint and the panel renders that response as a key status.
    typeKey(h, "../../admin/mempool?x=1");
    h.reply = respond(404);
    await h.lookupMempoolKey();

    expect(h.calls).toEqual(["/api/mempool/key/..%2F..%2Fadmin%2Fmempool%3Fx%3D1"]);
  });

  it("stays quiet about the lookup failing when the fetch itself rejects", async () => {
    // Offline or aborted navigation rejects rather than resolving non-ok; the panel
    // must land on a message rather than leave "looking up…" on screen forever.
    typeKey(h, "rk-aaa");
    h.reply = async () => {
      throw new Error("network down");
    };
    await expect(h.lookupMempoolKey()).resolves.toBeUndefined();
    expect(result()).toBe("Lookup unavailable.");
  });
});

// ── Layer A/A2 — the congestion view itself ──────────────────────────────────

describe("renderMempoolView — fleet congestion", () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  const body = (): FakeElement => h.ids["mempool-body"];

  it("says the fleet is idle when nothing has been relayed", async () => {
    // Placements were never persisted before this release, so an all-zero snapshot is
    // the EXPECTED first state after every deploy. A bare 0% with nothing beside it
    // reads as a broken panel rather than a calm one.
    h.renderMempoolView(body(), IDLE_SNAPSHOT);
    expect(body().textContent).toContain("No broadcast activity yet");
    expect(body().textContent).toContain("0.0%");
  });

  it("does NOT say the fleet is idle when it is carrying traffic", async () => {
    // The polarity assertion. "The idle message is present for zeros" is satisfied just
    // as well by a renderer that prints it UNCONDITIONALLY — under which a congested
    // fleet reads "the fleet is idle" next to 1,200 pending keys, which is the single
    // most misleading thing this panel could say.
    h.renderMempoolView(body(), BUSY_SNAPSHOT);
    expect(body().textContent).not.toContain("No broadcast activity yet");
    expect(body().textContent).toContain("1,200");
  });

  it("is not idle when every pending key has already been mined", async () => {
    // `pending` alone is the tempting condition, and it is wrong: a gateway that
    // relayed all day and had everything mined has zero pending and is the opposite of
    // idle. The emptiness test is all three counters, not the headline one.
    h.renderMempoolView(body(), {
      fleet: { nodes: 9, capacity: 90000, pending: 0, mined: 500, pilingUp: 0, utilisation: 0 },
      nodeLoad: [{ share: 0, pilingUp: false }],
    });
    expect(body().textContent).not.toContain("No broadcast activity yet");
    expect(body().textContent).toContain("500");
  });

  it("reads a live-but-tiny load as <0.1% rather than rounding it into the idle 0%", async () => {
    // `fmtUtilisation`'s whole reason to exist: one pending key against a 90,000-key
    // capacity is 0.001%, and `toFixed(1)` alone renders that as "0.0%" —
    // indistinguishable from an idle fleet on the one number the panel leads with.
    h.renderMempoolView(body(), {
      fleet: { nodes: 9, capacity: 90000, pending: 1, mined: 0, pilingUp: 0, utilisation: 1 / 90000 },
      nodeLoad: [{ share: 1, pilingUp: false }],
    });
    expect(body().textContent).toContain("<0.1%");
    expect(body().textContent).not.toContain("No broadcast activity yet");
  });

  it("labels every node by rank and leaks no identity, even when the payload carries some", async () => {
    // design.md "Layer A2": the label is a POSITION IN A SORTED LIST, not a handle, and
    // that is the entire anonymisation. The rows are fed `targetId`/`url`/`pool` here
    // precisely because the public payload should not have them — if the server ever
    // starts sending them, the renderer must still refuse to paint them rather than
    // pass through the fleet's delivery chokepoint (design.md, "the one thing this
    // design refuses to publish").
    h.renderMempoolView(body(), {
      fleet: { nodes: 2, capacity: 20000, pending: 9, mined: 0, pilingUp: 0, utilisation: 0.00045 },
      nodeLoad: [
        { share: 1, pilingUp: false, targetId: "node-7", url: "https://node7.example", pool: "upload" },
        { share: 0, pilingUp: false, targetId: "node-2", url: "https://node2.example", pool: "observation" },
      ],
    });
    const text = body().textContent;
    expect(text).toContain("Node 1");
    expect(text).toContain("Node 2"); // the idle node is still a row, or the shape lies
    expect(text).not.toContain("node-7");
    expect(text).not.toContain("node7.example");
    expect(text).not.toContain("node-2");
  });

  it("replaces the previous render instead of appending a second copy every 15s", async () => {
    // The view re-polls on a 15s interval for as long as it is on screen. Appending
    // would grow the panel without bound and leave the stalest numbers at the top.
    h.renderMempoolView(body(), BUSY_SNAPSHOT);
    const first = body().textContent;
    h.renderMempoolView(body(), BUSY_SNAPSHOT);
    expect(body().textContent).toBe(first);
    expect(body().dataset.rendered).toBe("1");
  });

  it("keeps the last good render when /api/mempool stops answering", async () => {
    // A transient 502 mid-poll must not blank a panel that was showing correct numbers
    // a moment ago — `dataset.rendered` is the flag that distinguishes "never rendered"
    // from "rendered, then the fetch blipped".
    h.reply = async (url) =>
      url === "/api/mempool"
        ? { ok: true, status: 200, json: async () => BUSY_SNAPSHOT }
        : { ok: false, status: 401, json: async () => ({}) };
    await h.loadMempool();
    expect(body().textContent).toContain("1,200");

    h.reply = respond(502);
    await h.loadMempool();
    expect(body().textContent).toContain("1,200");
    expect(body().textContent).not.toContain("Mempool view unavailable");
  });

  it("says so plainly when the FIRST load fails and there is nothing to keep", async () => {
    // The inverse: with no prior render there is no last-good state, so the panel must
    // admit it instead of sitting permanently blank with no explanation.
    h.reply = respond(502);
    await h.loadMempool();
    expect(body().textContent).toBe("Mempool view unavailable.");
  });
});

// ── Layer A2 — the per-node rows, after the correlation fix ──────────────────
//
// `nodeLoad` rows used to carry `{pending, mined, pilingUp}` counts, and `mined`
// only ever grows and is never evicted — so the triple was a stable per-node
// FINGERPRINT that could be followed across refreshes, which is precisely what
// rank-labelling exists to prevent. The server now sends `{share, pilingUp}`:
// unmined load as a fraction of the busiest node's, 2dp. These tests pin that the
// renderer consumes the relative payload and paints no absolute count from it.

describe("buildMempoolNodes — relative load, never a per-node fingerprint", () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  const widths = (wrap: FakeElement): string[] =>
    byClass(wrap, "free-lane-bar-fill").map((f) => f.style.width);

  it("scales each bar to the SERVER's share, with the hottest node at full width", () => {
    // The bars no longer derive their own peak: the server normalises, so the
    // renderer must read `share` straight through. The regression this catches is the
    // deleted local `reduce` coming back (or never leaving) — reading `r.pending` off
    // rows that no longer have it yields `0` for every node, i.e. a fleet under load
    // drawn as entirely idle while the percentages beside the bars still read right.
    const wrap = h.buildMempoolNodes(BUSY_SNAPSHOT.nodeLoad);

    expect(widths(wrap)).toEqual(["100%", "45%", "0%"]);
    expect(wrap.textContent).toContain("100% of peak load");
    expect(wrap.textContent).toContain("45% of peak load");

    // ...and these rows really do come from the throwing-innerHTML factory, so the
    // guard covers this path rather than silently passing because the builder started
    // creating elements some other way.
    const fill = byClass(wrap, "free-lane-bar-fill")[0];
    expect(() => {
      (fill as unknown as { innerHTML: string }).innerHTML = "<b>x</b>";
    }).toThrow(/innerHTML/);
  });

  it("clamps a share outside 0..1 instead of drawing a bar past its track", () => {
    // `share` is a server-computed ratio; a divide-by-a-stale-peak bug there would
    // send >1 and the bar would render wider than its own track (or negative, which
    // some engines drop entirely). The clamp keeps a server bug cosmetic.
    expect(widths(h.buildMempoolNodes([{ share: 1.8, pilingUp: false }, { share: -0.5, pilingUp: false }]))).toEqual([
      "100%",
      "0%",
    ]);
  });

  it("reads a node with no load as 'idle' rather than as a bare 0%", () => {
    // An idle fleet is the EXPECTED state on a quiet gateway (design.md: idle nodes
    // are included as zero-load entries or the distribution lies by omission). A row
    // reading "0% of peak load" next to an empty bar reads as a broken panel; the
    // word says the panel is working and the node simply has nothing to do.
    const wrap = h.buildMempoolNodes([{ share: 0, pilingUp: false }]);

    expect(wrap.textContent).toContain("idle");
    expect(wrap.textContent).not.toContain("0% of peak load");
  });

  it("surfaces keys piling up on the row holding them, and ONLY on that row", () => {
    // `pilingUp` is the one operational signal left per node now that counts are
    // gone — dropping it makes a stalled node indistinguishable from a busy one.
    // The polarity half matters just as much: printed unconditionally, every row
    // claims a stall and the flag stops meaning anything.
    const wrap = h.buildMempoolNodes([
      { share: 1, pilingUp: true },
      { share: 0.5, pilingUp: false },
    ]);
    const vals = byClass(wrap, "mempool-node-val").map((v) => v.textContent);

    expect(vals[0]).toContain("piling up");
    expect(vals[1]).not.toContain("piling up");
  });

  it("paints NO absolute key count, even when the payload still carries one", () => {
    // The fix itself. Rows are fed the retired count fields here exactly as the
    // identity test feeds `targetId`/`url`: if the server regresses to sending them,
    // the renderer must still refuse to paint them, because an absolute count — above
    // all the monotonic `mined` — is the fingerprint that let an observer follow one
    // row across refreshes. The sub-label is inside this subtree too, so a stale
    // "ranked by pending" is caught by the same assertion.
    const wrap = h.buildMempoolNodes([
      { share: 1, pilingUp: true, pending: 900, mined: 200 },
      { share: 0.45, pilingUp: false, pending: 300, mined: 140 },
    ]);
    const text = wrap.textContent;

    expect(text).not.toMatch(/pending|mined/i);
    for (const count of ["900", "200", "300", "140"]) {
      expect(text, `the node rows leak the absolute count ${count}`).not.toContain(count);
    }
    // The anonymisation promise itself stays on the label, unchanged.
    expect(text).toContain("never by identity");
  });

  it("still gives a node with no load a row of its own", () => {
    // design.md "Layer A2": idle nodes are included as zero-load entries, or the
    // distribution lies by omission — a 9-node fleet with one hot node must not read
    // as a 1-node fleet that is entirely saturated.
    const wrap = h.buildMempoolNodes(BUSY_SNAPSHOT.nodeLoad);

    expect(byClass(wrap, "mempool-node")).toHaveLength(3);
    expect(wrap.textContent).toContain("Node 3");
  });
});

// ── Layer C — probing the gated route at most once per view ──────────────────
//
// `loadMempool` runs every MEMPOOL_INTERVAL_MS for as long as the sub-view is on
// screen, and it calls `loadMempoolAdmin` on each tick. Against the GATED
// `/admin/mempool`, an anonymous browser therefore made the gate write a
// `console.error("pythia admin: gate 401 …")` line four times a minute, forever.
// That line exists to surface real credential probing; routine public traffic
// drowning it out is the finding. design.md accepted ONE failed request per view
// as cosmetic — these pin it to exactly that.

/** Let the optional admin layer settle: `loadMempool` deliberately does NOT await it,
 *  so its non-ok branch runs a turn after the tick resolves. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function tick(h: Harness): Promise<void> {
  await h.loadMempool();
  await settle();
}

const countOf = (h: Harness, url: string): number => h.calls.filter((u) => u === url).length;

/** 200 on the public read, `adminStatus` on the gated one — the whole seam these tests drive. */
const publicOkAdmin = (adminStatus: number): ((url: string) => Promise<StubResponse>) =>
  async (url) =>
    url === "/api/mempool"
      ? { ok: true, status: 200, json: async () => BUSY_SNAPSHOT }
      : { ok: adminStatus === 200, status: adminStatus, json: async () => ADMIN_SNAPSHOT };

describe("the admin probe is made once per view, not once per 15s tick", () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it("asks the GATED route ONCE across three public refreshes when it is refused", async () => {
    // The finding itself. The public read must keep refreshing — that is the whole
    // sub-view — while the gated probe stops after its single 401, so a parked
    // anonymous tab stops writing a gate-401 audit line every 15 seconds.
    h.reply = publicOkAdmin(401);
    await tick(h);
    await tick(h);
    await tick(h);

    expect(countOf(h, "/api/mempool")).toBe(3);
    expect(countOf(h, "/admin/mempool")).toBe(1);
    // ...and the refusal still leaves nothing behind for the anonymous visitor.
    expect(h.ids["mempool-admin"].textContent).toBe("");
    expect(h.ids["mempool-admin"].children).toHaveLength(0);
    expect(h.ids["mempool-body"].textContent).toContain("Fleet mempool");
  });

  it("KEEPS asking on every tick while the session is good", async () => {
    // The polarity half, and the reason the flag is only set on a refusal: an
    // authenticated request writes no 401 line, so remembering a SUCCESS would freeze
    // layer C's node identities and key list at whatever the first tick returned
    // while the public layers above them kept moving.
    h.reply = publicOkAdmin(200);
    await tick(h);
    await tick(h);
    await tick(h);

    expect(countOf(h, "/admin/mempool")).toBe(3);
    expect(h.ids["mempool-admin"].textContent).toContain("Full breakdown");
  });

  it("re-probes once the poll is re-armed, so logging in and coming back reveals layer C", async () => {
    // Without the reset in `startMempoolRefresh`, once-per-view silently becomes
    // once-per-PROCESS: an admin who hits the sub-view anonymously, logs in, and
    // returns would never see the full breakdown again without a full page reload,
    // because the refusal outlives every re-entry.
    h.reply = publicOkAdmin(401);
    await tick(h);
    await tick(h);
    expect(countOf(h, "/admin/mempool")).toBe(1);

    // A session now exists — but the remembered refusal still suppresses the probe.
    h.reply = publicOkAdmin(200);
    await tick(h);
    expect(countOf(h, "/admin/mempool")).toBe(1);
    expect(h.ids["mempool-admin"].textContent).toBe("");

    // Re-entering the sub-view re-arms the poll, which clears the refusal.
    h.startMempoolRefresh();
    await tick(h);
    expect(countOf(h, "/admin/mempool")).toBe(2);
    expect(h.ids["mempool-admin"].textContent).toContain("node-7");
  });

  it("stops probing after a thrown fetch too, not just a non-200", async () => {
    // An unreachable origin rejects rather than resolving 401. The gate logs nothing
    // for a request that never arrived, but the tab still retries four times a minute
    // against a host that is not answering; one attempt per view is enough.
    let adminCalls = 0;
    h.reply = async (url) => {
      if (url === "/api/mempool") return { ok: true, status: 200, json: async () => BUSY_SNAPSHOT };
      adminCalls += 1;
      throw new Error("network down");
    };
    await tick(h);
    await tick(h);

    expect(adminCalls).toBe(1);
    expect(h.ids["mempool-admin"].textContent).toBe("");
  });
});
