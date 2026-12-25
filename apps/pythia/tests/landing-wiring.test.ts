import { describe, it, expect } from "vitest";
import { app } from "../src/index.js";

// Smoke coverage for the additive wiring in src/index.ts: the static landing
// mount at `/` and the connectors route must both respond, and the pre-existing
// API/health routes must remain reachable (the static catch-all must not shadow them).

describe("landing wiring in the app", () => {
  it("serves the landing index.html at GET / (HTML, not JSON)", async () => {
    const res = await app.request("/");
    expect(res.status).toBe(200);
    const contentType = res.headers.get("content-type") ?? "";
    expect(contentType).toContain("text/html");
    const html = await res.text();
    // Pins that it is the Pythia landing shell, not an arbitrary 200. The shell
    // is the modular per-chain layout, so it carries the Chains section anchor
    // (the old flat `id="sources"` list was refactored into per-chain modules).
    expect(html).toContain("<title>Pythia");
    expect(html).toContain('data-panel="chains"');
  });

  it("serves the static app.js asset (the client script resolves)", async () => {
    const res = await app.request("/app.js");
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("createRefreshLoop");
  });

  it("responds to GET /api/v1/connectors with the { connectors } envelope", async () => {
    const res = await app.request("/api/v1/connectors");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { connectors: unknown[] };
    expect(Array.isArray(body.connectors)).toBe(true);
  });

  it("does NOT let the static mount shadow /healthz (API still reachable)", async () => {
    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { service: string; routing: string };
    expect(body.service).toBe("ok");
    expect(["primary", "fallback", "unreachable"]).toContain(body.routing);
  });

  it("keeps the read relay reachable — a KEYLESS POST /stoachain/read reaches the handler (public dirty-read lane)", async () => {
    // /{chain}/read is a keyless PUBLIC utility (public-dirty-read) — NO x-pythia-key
    // needed. An out-of-range chainId is rejected with 400 BEFORE any network attempt,
    // proving the read route handler ran (and the static `/` catch-all did not shadow
    // it — a shadow would 404). A 401 here would mean the read got wrongly gated.
    const res = await app.request("/stoachain/read", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chainId: 99, code: "(f)" }),
    });
    expect(res.status).toBe(400);
  });

  it("GATES the WRITE lane — a keyless POST /stoachain/send is 401 (read-gate-self-key)", async () => {
    const res = await app.request("/stoachain/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cmds: [] }),
    });
    expect(res.status).toBe(401);
  });
});

// ── the Mempool sub-view (docs/work/public-mempool-view) ─────────────────────
// Same approach as above: the browser bundle has no DOM to run in under the
// `node` vitest environment, so these assert the SERVED files — the real
// `/app.js` and `/index.html` bytes the browser gets. That makes them
// wiring-level, not behavioural: they pin that the guards/handles the design
// requires are present in the shipped source, not that a click produces them.
// The BEHAVIOUR those guards produce — the anonymous 401 rendering nothing, the
// key lookup's status branches, the idle-vs-busy message — is executed in
// tests/mempoolRender.test.ts, which lifts the same functions out of app.js and
// runs them against a fake document. Assert wiring here, behaviour there; an
// assertion about rendered OUTPUT belongs in the sibling file, not in this one.

/** Slice one top-level `function name(…) { … }` out of the served bundle.
 *  Top-level functions in app.js close on a column-0 `}`, so `\n}` cannot
 *  match a nested closer. */
function fnSource(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  expect(start, `function ${name}() is missing from the served app.js`).toBeGreaterThan(-1);
  const end = src.indexOf("\n}", start);
  expect(end, `function ${name}() is not closed at the top level`).toBeGreaterThan(start);
  return src.slice(start, end);
}

async function servedText(path: string): Promise<string> {
  const res = await app.request(path);
  expect(res.status).toBe(200);
  return res.text();
}

// Every function that makes up the mempool rendering path. `textContent`-only
// and "no error on the anonymous path" are asserted across this whole set, so a
// new helper added to the path must be listed here too.
const MEMPOOL_FNS = [
  "renderMempoolView",
  "buildMempoolFleet",
  "buildMempoolNodes",
  "lookupMempoolKey",
  "loadMempool",
  "loadMempoolAdmin",
  "renderMempoolAdmin",
];

describe("the Mempool activity sub-view wiring", () => {
  it("registers the Mempool tier-2 item beside Live Pulse / Statistics", async () => {
    // Regression guarded: the sub-tab silently disappearing from the header's
    // L3 row — renderTier2 builds its buttons from TIER2[name].items() alone,
    // so a missing item means an unreachable view with a live URL.
    const src = await servedText("/app.js");
    const activity = src.slice(src.indexOf("  activity: {", src.indexOf("const TIER2 = {")));
    expect(activity).toContain('{ key: "live-pulse", label: "Live Pulse" }');
    expect(activity).toContain('{ key: "mempool", label: "Mempool" }');
  });

  it("serves the hidden [data-activity-view=\"mempool\"] wrapper with its body, lookup field and admin slot", async () => {
    // Regression guarded: app.js renders by id into this markup. If the wrapper
    // or any of its hooks is dropped from index.html every render becomes a
    // silent no-op (each loader bails on a missing element).
    const html = await servedText("/");
    expect(html).toContain('data-activity-view="mempool" hidden');
    expect(html).toContain('id="mempool-body"');
    expect(html).toContain('id="mempool-key"');
    expect(html).toContain('id="mempool-key-result"');
    expect(html).toContain('id="mempool-admin"');
  });

  it("does NOT fire the /pyth loads when the mempool sub-view is selected", async () => {
    // Done-when 1. showActivitySubview used to call loadPyth()/startPythPulse()/
    // loadConsumerLanes() unconditionally for every sub. Mempool reads none of
    // them, so the calls must sit behind a sub-set guard that excludes it.
    const src = await servedText("/app.js");
    const decl = /const ACTIVITY_PYTH_SUBS = new Set\(\[([^\]]*)\]\)/.exec(src);
    expect(decl, "ACTIVITY_PYTH_SUBS guard set is missing").not.toBeNull();
    expect(decl![1]).toContain('"live-pulse"');
    expect(decl![1]).toContain('"statistics"');
    expect(decl![1]).not.toContain("mempool");

    const body = fnSource(src, "showActivitySubview");
    // The POLARITY, spelled out. "the guard is mentioned, and the calls come after
    // it" is satisfied exactly as well by `if (!ACTIVITY_PYTH_SUBS.has(key))` — the
    // precise inversion, under which Live Pulse and Statistics fire nothing at all
    // and Mempool fires all three /pyth reads. Positional assertions cannot see a
    // negation, so it is asserted literally.
    expect(body, "the /pyth guard is inverted — it must fire FOR the set, not against it").toContain(
      "if (ACTIVITY_PYTH_SUBS.has(key))",
    );
    const guardAt = body.indexOf("if (ACTIVITY_PYTH_SUBS.has(key))");
    // Every /pyth-touching call must come AFTER the guard — an occurrence before
    // it would be the unconditional call this test exists to forbid.
    for (const call of ["loadPyth()", "startPythPulse()", "loadConsumerLanes()"]) {
      const at = body.indexOf(call);
      expect(at, `${call} is missing from showActivitySubview`).toBeGreaterThan(-1);
      expect(at, `${call} is called before the ACTIVITY_PYTH_SUBS guard`).toBeGreaterThan(guardAt);
    }
  });

  it("LOADS the mempool view and arms its poll when the mempool sub is selected", async () => {
    // The arm nothing else asserted. Every other test here constrains what the
    // mempool sub must NOT do — skip /pyth, not error, not leak identity — all of
    // which an EMPTY `else if` branch satisfies perfectly. Delete
    // `loadMempool(); startMempoolRefresh();` and the panel is blank forever while
    // the whole file stays green.
    const src = await servedText("/app.js");
    const body = fnSource(src, "showActivitySubview");
    const armAt = body.indexOf('key === "mempool"');
    expect(armAt, "showActivitySubview no longer dispatches on the mempool sub").toBeGreaterThan(-1);
    for (const call of ["loadMempool()", "startMempoolRefresh()"]) {
      const at = body.indexOf(call);
      expect(at, `${call} is missing from showActivitySubview — the sub-view never loads`).toBeGreaterThan(-1);
      expect(at, `${call} is not inside the mempool arm`).toBeGreaterThan(armAt);
    }
    // ...and the starter must arm the handle the stopper clears. Pointed at any
    // other variable the interval survives every stop and polls forever.
    expect(fnSource(src, "startMempoolRefresh")).toContain("mempoolTimer = setInterval(");
  });

  it("stops the mempool refresh when its sub-view, or the whole section, goes off-screen", async () => {
    // Done-when 2. The pulse's own comment at showTab is "no polling while it's
    // off-screen"; the mempool poll must be held to it on BOTH exits — picking
    // another Activity sub, and leaving Activity entirely.
    const src = await servedText("/app.js");
    const sub = fnSource(src, "showActivitySubview");
    expect(sub).toContain("stopMempoolRefresh()");
    // Containment, not presence: `showTab` CONTAINS the call just as happily when
    // it is moved under `if (name === "activity")`, which leaves the 15s poll
    // running forever from every other section of the site. Slice the leave-the-
    // section block and assert the call is INSIDE it.
    const tab = fnSource(src, "showTab");
    const leaveAt = tab.indexOf('if (name !== "activity") {');
    expect(leaveAt, "showTab no longer has a leaving-Activity block").toBeGreaterThan(-1);
    const leaveEnd = tab.indexOf("\n  }", leaveAt);
    expect(leaveEnd, "the leaving-Activity block is not closed at its own indent").toBeGreaterThan(leaveAt);
    const leaving = tab.slice(leaveAt, leaveEnd);
    expect(leaving, "leaving Activity must stop the live pulse").toContain("stopPythPulse()");
    expect(leaving, "leaving Activity must stop the mempool poll").toContain("stopMempoolRefresh()");
    // The stopper must actually clear AND release the handle, or a later
    // start would leak the old interval.
    const stop = fnSource(src, "stopMempoolRefresh");
    expect(stop).toContain("clearInterval(mempoolTimer)");
    expect(stop).toContain("mempoolTimer = null");
  });

  it("treats a non-200 /admin/mempool as the normal anonymous case — no extra render, no error text", async () => {
    // Done-when 3. An anonymous visitor gets 401 here by design (design.md
    // "Layer C"): the server's 401 IS the admin check, so it must leave the
    // admin slot empty and must never print a failure the public page would
    // show to everyone.
    const src = await servedText("/app.js");
    const body = fnSource(src, "loadMempoolAdmin");
    // The non-200 branch remembers the refusal, empties the admin slot and stops —
    // it neither renders the layer nor leaves a stale one behind when a session
    // expires mid-view.
    expect(body).toMatch(/if \(!res\.ok\) \{ mempoolAdminRefused = true; host\.textContent = ""; return; \}/);
    expect(body.indexOf("!res.ok")).toBeLessThan(body.indexOf("renderMempoolAdmin("));
    // No user-facing failure wording anywhere on the admin path. The filter is
    // asserted non-empty first: renaming the admin functions would otherwise yield
    // `[]` and skip the loop body entirely, reporting a pass for zero checks.
    const adminFns = MEMPOOL_FNS.filter((f) => f.includes("Admin"));
    expect(adminFns, "MEMPOOL_FNS no longer names the admin-path functions").toEqual([
      "loadMempoolAdmin",
      "renderMempoolAdmin",
    ]);
    for (const fn of adminFns) {
      const text = fnSource(src, fn);
      expect(text, `${fn} must not name the refusal`).not.toMatch(/denied|forbidden|unauthori[sz]ed/i);
      // ANY string literal, not just a `textContent =` assignment: every
      // user-facing message in app.js is rendered via `el("p", "empty", "…")`, so
      // the regression this guards — an anonymous visitor shown the admin fetch's
      // 401 — would be written in a form an assignment-shaped regex cannot see.
      expect(
        text,
        `${fn} carries failure wording the anonymous visitor would be shown`,
      ).not.toMatch(/["'`][^"'`\n]*(error|failed|failure|denied|unauthori[sz]ed)/i);
    }
  });

  it("probes the GATED /admin/mempool once per view, and re-probes on re-entry", async () => {
    // The gate writes a `console.error("pythia admin: gate 401 …")` line per refusal,
    // and that line exists to surface credential probing — so an anonymous tab
    // probing every 15s buries a real probe in routine traffic. Two halves, both
    // asserted here because each alone is a different bug:
    const src = await servedText("/app.js");

    // (a) the public tick still reaches for the optional layer at all. Drop this call
    //     and layer C never appears for ANYONE; nothing else in this file notices.
    expect(fnSource(src, "loadMempool"), "loadMempool no longer attempts layer C").toContain(
      "loadMempoolAdmin()",
    );
    // (b) the probe state is cleared when the poll is re-armed. Without it,
    //     once-per-VIEW is really once-per-PROCESS: an admin who hits the sub-view
    //     anonymously, logs in and comes back would need a full reload to see the
    //     breakdown, and that suppression is invisible from the rendered output.
    expect(
      fnSource(src, "startMempoolRefresh"),
      "re-entering the sub-view must reset the admin probe, or layer C never returns",
    ).toContain("mempoolAdminRefused = false");
    // ...and the guard it resets must actually short-circuit the fetch.
    expect(fnSource(src, "loadMempoolAdmin")).toContain("if (mempoolAdminRefused) return;");
  });

  it("renders real node identity only in the admin layer", async () => {
    // Done-when 4 (wiring-level). targetId/url/pool may appear ONLY in the
    // admin renderer — their presence in the public builders would be the
    // identity leak the whole design is drawn to prevent.
    const src = await servedText("/app.js");
    const adminLayer = fnSource(src, "renderMempoolAdmin");
    expect(adminLayer).toContain("targetId");
    expect(adminLayer).toContain("url");
    for (const fn of ["buildMempoolFleet", "buildMempoolNodes"]) {
      const text = fnSource(src, fn);
      expect(text, `${fn} must not touch node identity`).not.toMatch(/targetId|\.url\b/);
    }
  });

  it("builds every mempool node with textContent, never innerHTML", async () => {
    // Done-when 5. `status`, and the admin layer's targetId/url, are
    // server-origin strings rendered on a public page — interpolating any of
    // them as markup is the injection this forbids.
    const src = await servedText("/app.js");
    for (const fn of MEMPOOL_FNS) {
      expect(fnSource(src, fn), `${fn} must not use innerHTML`).not.toContain("innerHTML");
    }
  });

  it("states an idle fleet explicitly rather than showing a bare 0%", async () => {
    // Done-when 6. Placements were never persisted before this release, so an
    // empty snapshot is the EXPECTED first state after deploy — it has to read
    // as intentional, not as a broken panel.
    const src = await servedText("/app.js");
    const view = fnSource(src, "renderMempoolView");
    expect(view).toContain("No broadcast activity yet");
  });
});
