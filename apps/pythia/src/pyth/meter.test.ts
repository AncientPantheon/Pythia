import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { Context } from "hono";
import { PythLedger } from "./ledger.js";
import {
  pythMeterMiddleware,
  gasFromLocalResponse,
  reservedGasForCmds,
  type SimulatedSlot,
} from "./meter.js";
import { pondus, CLASS_BASE, round3 } from "./pondus.js";
import { DEFAULT_READ_GAS_LIMIT, type SourceConfig } from "../config/index.js";
import { registerRead } from "../routes/read.js";

const tmpDirs: string[] = [];
function ledger(): PythLedger {
  const dir = mkdtempSync(join(tmpdir(), "pyth-meter-"));
  tmpDirs.push(dir);
  return new PythLedger({
    filePath: join(dir, "l.json"),
    flushMs: 0,
    clock: () => new Date("2026-07-05T00:00:00.000Z"),
  });
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// Consumer resolver (read form → {consumer, keyed}): any key → a keyed named
// consumer; none → the non-earning "direct" (the meter records the label + gates
// earning on `keyed`; the REAL keyless→"pythia-self" mapping is tested in
// stats/consumerResolver.test.ts).
const resolve = (k?: string) => (k ? { consumer: "acme", keyed: true } : { consumer: "direct", keyed: false });

function appWith(l: PythLedger, handler: (c: Context) => Response | Promise<Response>) {
  const app = new Hono();
  app.use("*", pythMeterMiddleware(l, resolve));
  app.post("/stoachain/read", handler);
  app.post("/stoachain/poll", handler);
  app.post("/stoachain/send", handler);
  return app;
}

describe("gasFromLocalResponse", () => {
  const ok = (gas: unknown) => JSON.stringify({ gas, result: { status: "success", data: 1 } });
  /** A ceiling comfortably ABOVE every figure the field-selection cases below use, chosen so
   * it can NEVER bind: those cases are about which FIELD wins and how a malformed figure
   * degrades, and supplying a ceiling must not change what they prove. One is supplied
   * because every production call site supplies one (`routes/read.ts` publishes
   * `meteredGasCeiling`, `routes/simulateBatch.ts` passes `min(declared, operator)`), and an
   * UNKNOWN ceiling now meters 0 on BOTH branches — so a ceiling-less call models a state
   * production cannot reach. It is the real default, `DEFAULT_READ_GAS_LIMIT`. */
  const ROOMY_CEILING = DEFAULT_READ_GAS_LIMIT;

  it("extracts a top-level gas field from a SUCCESSFUL result", () => {
    expect(gasFromLocalResponse(ok(500000), ROOMY_CEILING)).toBe(500000);
  });

  it("returns 0 for missing / invalid / non-JSON", () => {
    expect(gasFromLocalResponse("{}")).toBe(0);
    expect(gasFromLocalResponse("not json")).toBe(0);
    expect(gasFromLocalResponse(ok(-5))).toBe(0);
  });

  // ── the 2026-09 over-mint ────────────────────────────────────────────────────────
  it("returns 0 when the Pact call FAILED, even though the node reports the gas CEILING", () => {
    // This is the real shape: a dead function name is a RESOLUTION error, and the node
    // bills the whole 100M limit. Counting it made one failing read worth 5,010 pondus
    // against an honest read's ~11 — a 464x mint multiplier.
    const failed = JSON.stringify({
      gas: 100_000_000,
      result: {
        status: "failure",
        error: { message: "Module ouronet-ns.PYTHIA has no such member: URD_ListActiveDualLinks" },
      },
    });
    expect(gasFromLocalResponse(failed)).toBe(0);
  });

  it("refuses to count gas when the result status is absent or unrecognised", () => {
    // Fail closed: only an explicit "success" is evidence that work was performed.
    expect(gasFromLocalResponse(JSON.stringify({ gas: 100_000_000, result: {} }))).toBe(0);
    expect(gasFromLocalResponse(JSON.stringify({ gas: 100_000_000 }))).toBe(0);
    expect(gasFromLocalResponse(JSON.stringify({ gas: 100_000_000, result: { status: "x" } }))).toBe(0);
  });

  it("bounds a failed read's pondus to roughly an honest read's, not 464x it", () => {
    const failedGas = gasFromLocalResponse(
      JSON.stringify({ gas: 100_000_000, result: { status: "failure" } }),
    );
    // The honest read needs its ceiling too, or its gas term degrades to 0 and the
    // comparison below stops contrasting anything (it would still pass, vacuously).
    const honestGas = gasFromLocalResponse(ok(2), ROOMY_CEILING);
    const failedPondus = pondus({ classBase: CLASS_BASE.read, gasUsed: failedGas, responseBytes: 309 });
    const honestPondus = pondus({ classBase: CLASS_BASE.read, gasUsed: honestGas, responseBytes: 440 });
    expect(failedPondus).toBeLessThan(11);
    expect(failedPondus).toBeLessThan(honestPondus * 2);
  });

  // ── chainweb v3.3.0-stoa1: the real-burn field (design D3) ───────────────────────
  // The node now reports the gas ACTUALLY BURNED in `gasConsumed`, on every result,
  // success or failure. That is the figure we asked the node owner for after the
  // over-mint, and it is what lets honest failed work be metered honestly again.
  it("meters a FAILED result's REAL burn from gasConsumed, not 0 and not the ceiling", () => {
    // THE HEADLINE. An abort that truly burned 5 gas must meter 5: the whole-gasLimit
    // figure was the ~33,000 Stoicism over-mint, and today's blanket 0 silently
    // confiscates honest failed work from the operator who performed it.
    const failed = JSON.stringify({
      gas: 100_000_000,
      gasConsumed: 5,
      result: {
        status: "failure",
        error: { message: "Module ouronet-ns.PYTHIA has no such member: URD_ListActiveDualLinks" },
      },
    });
    // 100M is the ceiling Pythia declared for this read; 5 is far below it, so it is
    // a plausible real burn rather than the "node charged the whole limit" signature.
    expect(gasFromLocalResponse(failed, 100_000_000)).toBe(5);
  });

  it("prefers gasConsumed over the legacy gas field on a SUCCESSFUL result", () => {
    // Both fields present and disagreeing is the normal v3.3.0 shape: `gas` keeps its
    // old charged-vs-consumed meaning, `gasConsumed` is the burn. Reading `gas` here
    // would over-meter every successful read by whatever the two differ by.
    expect(
      gasFromLocalResponse(
        JSON.stringify({ gas: 999, gasConsumed: 12, result: { status: "success", data: 1 } }),
        ROOMY_CEILING, // far above BOTH figures, so the ceiling cannot decide this — the field does
      ),
    ).toBe(12);
  });

  it("still returns 0 for a FAILED result with NO gasConsumed (un-upgraded node)", () => {
    // THE FAIL-SAFE LOCK. A node that has not upgraded reports only the ceiling-shaped
    // `gas`, so the success guard must still swallow it whole. If this ever goes green
    // by reading `gas`, the 464x mint-farming vector is re-opened on every old node.
    expect(gasFromLocalResponse(JSON.stringify({ gas: 100_000_000, result: { status: "failure" } }))).toBe(0);
  });

  it("still returns the legacy gas for a SUCCESSFUL result with no gasConsumed", () => {
    // The old nodes' happy path must be bit-for-bit unchanged — most of the fleet's
    // history is this shape, and a regression here silently re-scales every report.
    expect(gasFromLocalResponse(ok(7), ROOMY_CEILING)).toBe(7);
  });

  it("falls back to today's behaviour for a non-numeric / absurd gasConsumed", () => {
    // Guarded exactly as tightly as `gas`: a string, a null, a negative or a
    // JSON-expressible Infinity (1e999 parses to Infinity) is NOT evidence of work.
    // Trusting any of them would either meter nonsense or — via a negative — let a
    // caller push a slot's reported work DOWN, so each one must degrade to the
    // success-guarded legacy read: 0 on a failure, `gas` on a success.
    const failed = (gc: string) => `{"gas":100000000,"gasConsumed":${gc},"result":{"status":"failure"}}`;
    const succeeded = (gc: string) => `{"gas":7,"gasConsumed":${gc},"result":{"status":"success","data":1}}`;
    // The ceiling is ROOMY on purpose: it is far above both bodies' figures, so what is
    // asserted is still purely the DEGRADATION of a malformed `gasConsumed` (0 on a
    // failure, the legacy `gas` on a success) and never a clamp.
    for (const rubbish of ['"5"', "null", "-1", "1e999", "true", '{"n":5}']) {
      expect(gasFromLocalResponse(failed(rubbish), ROOMY_CEILING)).toBe(0);
      expect(gasFromLocalResponse(succeeded(rubbish), ROOMY_CEILING)).toBe(7);
    }
    // NaN and Infinity cannot be written in JSON at all; such a body is unparseable
    // and takes the catch — still 0, still no throw.
    expect(
      gasFromLocalResponse('{"gasConsumed":NaN,"result":{"status":"failure"}}', ROOMY_CEILING),
    ).toBe(0);
  });

  // ── the declared-ceiling rejection on a FAILED result ────────────────────────────
  // `gasConsumed == the declared gasLimit` on an abort IS the pre-3.3.0 bogus
  // signature — "the node charged the whole ceiling for work it did not do" — and it
  // is the exact shape of the ~33,000 Stoicism over-mint. We cannot tell it apart from
  // an honest burn-the-whole-budget, so on a FAILURE it is refused.
  const failedWith = (gasConsumed: number) =>
    JSON.stringify({ gas: 100, gasConsumed, result: { status: "failure" } });

  it("refuses a FAILED result whose gasConsumed EQUALS the declared gasLimit", () => {
    // THE HEADLINE of the ceiling rule. Metering this is how the incident happened,
    // just reported under a new field name.
    expect(gasFromLocalResponse(failedWith(100), 100)).toBe(0);
  });

  it("meters a FAILED result whose gasConsumed is just BELOW the declared gasLimit", () => {
    // Proves the rule is a REJECTION of one specific shape, not a blanket revert to
    // "failures meter 0" — honest failed work is still paid.
    expect(gasFromLocalResponse(failedWith(99), 100)).toBe(99);
  });

  it("refuses a FAILED result whose gasConsumed EXCEEDS the declared gasLimit", () => {
    // Burning more than the ceiling is impossible, so the figure is not a burn.
    expect(gasFromLocalResponse(failedWith(101), 100)).toBe(0);
  });

  it.each([
    ["undefined (no limit passed)", undefined],
    ["0 (gasLimitsForCmds' malformed-cmd value)", 0],
    ["NaN", Number.NaN],
    ["negative", -1],
    ["Infinity", Number.POSITIVE_INFINITY],
  ])("returns 0 on a FAILED result when the declared gasLimit is unknown — %s", (_label, limit) => {
    // An unknown ceiling must never mean "trust the node": with nothing to compare
    // against, the bogus signature is undetectable, so the failure path stays at
    // today's 0. `gasLimitsForCmds` returns 0 for a malformed cmd, which is why 0 is
    // explicitly an unknown ceiling and not a ceiling of zero.
    expect(gasFromLocalResponse(failedWith(5), limit)).toBe(0);
  });

  it("still meters a SUCCESSFUL result whose gasConsumed equals the declared gasLimit", () => {
    // The ceiling rejection must NOT leak into the success path: a call that
    // legitimately used its whole budget and SUCCEEDED is a real measurement, and
    // success metering is not being changed.
    const body = JSON.stringify({ gas: 1, gasConsumed: 100, result: { status: "success", data: 1 } });
    expect(gasFromLocalResponse(body, 100)).toBe(100);
  });

  it("CLAMPS a SUCCESSFUL result's gasConsumed to the ceiling it is judged against", () => {
    // The success branch used to take the node's figure verbatim, so
    // `result.status: "success"` was a ONE-FIELD BYPASS of the whole ceiling rule:
    // the node that supplies `gasConsumed` is handed `meta.gasLimit` in the command
    // we send it, so it can report any number it likes. Burning more than the ceiling
    // is impossible, so a figure above it is not a measurement — it is clamped rather
    // than rejected, because a success genuinely did perform work worth paying for.
    const body = JSON.stringify({
      gas: 1,
      gasConsumed: 1_000_000_000_000_000_000,
      result: { status: "success", data: 1 },
    });
    expect(gasFromLocalResponse(body, 100)).toBe(100);
  });

  it("CLAMPS the LEGACY gas field of a successful result to the same ceiling", () => {
    // The same one-field bypass, reached through the older field name: a node that
    // omits `gasConsumed` (pre-3.3.0, or a proxy that strips it) and answers
    // `{gas: 1e18, result.status: "success"}` booked the whole figure — 500,000,010
    // pondus for one read. Nothing may meter above the ceiling, whichever field the
    // figure arrived in.
    const body = JSON.stringify({ gas: 1_000_000_000_000_000_000, result: { status: "success", data: 1 } });
    expect(gasFromLocalResponse(body, 100)).toBe(100);
  });

  // ── an UNKNOWN ceiling means 0 on the SUCCESS branch TOO ─────────────────────────
  // The two branches used to disagree about what an unknown ceiling MEANS: the failure
  // branch refused to trust a node it could not bound, while the success branch fell
  // through COMPLETELY UNCLAMPED — so `result.status: "success"` plus a missing ceiling
  // bypassed the whole rule, and the very figure the failure branch refuses was metered
  // in full. A claim we cannot bound is not a measurement, so it is 0 on both.
  /** Every spelling of "we do not know what this call may be metered for". Shared by the
   * `gasConsumed` and LEGACY-`gas` tables below, because the hole was in `atMostCeiling`
   * and both fields route through it. Mirrors the FAILED-result table above, figure for
   * figure — the point of the fix is that the two branches now agree. */
  const unknownCeilings: Array<[string, number | undefined]> = [
    ["undefined (a read route that publishes no ceiling)", undefined],
    ["0 (gasLimitsForCmds' malformed-cmd value)", 0],
    ["NaN (the realistic one — Number(process.env.X) on a typo)", Number.NaN],
    ["negative", -1],
    ["Infinity (Math.min(gas, Infinity) is no bound at all)", Number.POSITIVE_INFINITY],
  ];

  it.each(unknownCeilings)(
    "meters a SUCCESSFUL result's gasConsumed as 0 when the ceiling is unknown — %s",
    (_label, limit) => {
      // 5,000 is a plausible-looking burn, not an absurd one: the point is that we
      // cannot tell plausible from invented without a bound, so nothing is believed.
      const body = JSON.stringify({ gas: 1, gasConsumed: 5_000, result: { status: "success", data: 1 } });
      expect(gasFromLocalResponse(body, limit)).toBe(0);
    },
  );

  it.each(unknownCeilings)(
    "meters a SUCCESSFUL result's LEGACY gas as 0 when the ceiling is unknown — %s",
    (_label, limit) => {
      // The identical hole reached through the older field name: a pre-3.3.0 node (or a
      // proxy that strips `gasConsumed`) answering `{gas: …, status: "success"}` went
      // through `atMostCeiling` as well, so it must close with it.
      expect(gasFromLocalResponse(ok(5_000), limit)).toBe(0);
    },
  );

  it("still meters a SUCCESSFUL result normally once the ceiling IS known", () => {
    // REGRESSION LOCK on the direction of the fix: it withholds trust only where there
    // is no bound. With a ceiling in hand, both fields are metered to the gas exactly as
    // before — a route that publishes its ceiling (every production call site does) sees
    // no change whatever. If this ever fails, the fix has become a blanket zero and the
    // operator is being paid nothing for real work.
    const consumed = JSON.stringify({ gas: 1, gasConsumed: 5_000, result: { status: "success", data: 1 } });
    expect(gasFromLocalResponse(consumed, 100_000_000)).toBe(5_000);
    expect(gasFromLocalResponse(ok(5_000), 100_000_000)).toBe(5_000);
  });

  it("returns 0 without throwing for a non-JSON body carrying no fields at all", () => {
    // The transport can hand us an HTML error page or a truncated stream; metering is
    // best-effort and must never turn a served read into a 500.
    expect(() => gasFromLocalResponse("<html>502 Bad Gateway</html>")).not.toThrow();
    expect(gasFromLocalResponse("<html>502 Bad Gateway</html>")).toBe(0);
  });
});

describe("reservedGasForCmds", () => {
  it("sums gasLimit across the caller's cmds", () => {
    const cmds = [
      { cmd: JSON.stringify({ meta: { gasLimit: 1500 } }) },
      { cmd: JSON.stringify({ meta: { gasLimit: 500 } }) },
    ];
    expect(reservedGasForCmds(cmds)).toEqual({ txCount: 2, gasLimit: 2000 });
  });
  it("still counts a malformed cmd but adds no gas for it", () => {
    const cmds = [{ cmd: "nope" }, { cmd: JSON.stringify({ meta: { gasLimit: 300 } }) }];
    expect(reservedGasForCmds(cmds)).toEqual({ txCount: 2, gasLimit: 300 });
  });
  it("returns zeros for a non-array", () => {
    expect(reservedGasForCmds(undefined)).toEqual({ txCount: 0, gasLimit: 0 });
  });
});

describe("pythMeterMiddleware", () => {
  it("meters a keyed read as a petition + pondus (classBase 10 + gas + bytes)", async () => {
    const l = ledger();
    // The stub route publishes its ceiling exactly as `routes/read.ts` does
    // (`min(declared, operatorCeiling)`, here the plain default) — without it the gas
    // term is an UNBOUNDED claim and meters 0, and the route under test is then one
    // production never runs. See the dedicated ceiling describe below.
    const app = appWith(l, (c) => {
      c.set("meteredGasCeiling", DEFAULT_READ_GAS_LIMIT);
      return c.json({ gas: 500000, result: { status: "success", data: 1 } });
    });
    const res = await app.request("/stoachain/read", {
      method: "POST",
      headers: { "x-pythia-key": "K" },
      body: "{}",
    });
    expect(res.status).toBe(200);
    const t = l.total();
    expect(t.petitions).toBe(1);
    expect(t.pondus).toBeGreaterThan(363); // 10 + √500000/2 + bytes/4096
  });

  it("meters an anonymous read into Pythia's OWN ledger (observational — counts, never earns)", async () => {
    const l = ledger();
    const app = appWith(l, (c) => c.json({ gas: 100, result: {} }));
    await app.request("/stoachain/read", { method: "POST", body: "{}" }); // no key → anon
    const t = l.total();
    expect(t.petitions).toBe(1); // anonymous reads now move Pythia's Petitions...
    expect(t.pondus).toBeGreaterThan(10); // ...and Pondus (classBase 10 + gas + bytes)
  });

  it("attributes a keyed read's petition + pondus to its consumer in byConsumer", async () => {
    const l = ledger();
    // Publishes its ceiling as `routes/read.ts` does, for the same reason as above: the
    // assertion is about per-CONSUMER attribution of a real gas term, not about metering 0.
    const app = appWith(l, (c) => {
      c.set("meteredGasCeiling", DEFAULT_READ_GAS_LIMIT);
      return c.json({ gas: 500000, result: { status: "success", data: 1 } });
    });
    await app.request("/stoachain/read", { method: "POST", headers: { "x-pythia-key": "K" }, body: "{}" });
    const c = l.byConsumer().acme; // resolve("K") → "acme"
    expect(c.petitions).toBe(1);
    expect(c.pondus).toBeGreaterThan(363);
    expect(c.transactions).toBe(0);
  });

  it("attributes an anonymous read to the 'direct' consumer", async () => {
    const l = ledger();
    const app = appWith(l, (c) => c.json({ gas: 100, result: {} }));
    await app.request("/stoachain/read", { method: "POST", body: "{}" });
    expect(l.byConsumer().direct.petitions).toBe(1);
    expect(l.byConsumer().acme).toBeUndefined();
  });

  it("meters a keyed poll with classBase 5 and no gas", async () => {
    const l = ledger();
    const app = appWith(l, (c) => c.json({ requestKey: { result: { status: "success" } } }));
    await app.request("/stoachain/poll", { method: "POST", headers: { "x-pythia-key": "K" }, body: "{}" });
    const t = l.total();
    expect(t.petitions).toBe(1);
    expect(t.pondus).toBeGreaterThan(5); // 5 + bytes/4096
    expect(t.pondus).toBeLessThan(6);
  });

  it("does not meter a read that errored (>=400)", async () => {
    const l = ledger();
    const app = appWith(l, (c) => c.json({ error: "x" }, 502));
    await app.request("/stoachain/read", { method: "POST", headers: { "x-pythia-key": "K" }, body: "{}" });
    expect(l.total().petitions).toBe(0);
  });

  it("meters an accepted send as transactions + gasReserved", async () => {
    const l = ledger();
    const app = appWith(l, (c) => c.json({ requestKeys: ["rk"] }));
    const cmds = [{ cmd: JSON.stringify({ meta: { gasLimit: 1200 } }) }];
    await app.request("/stoachain/send", { method: "POST", body: JSON.stringify({ cmds }) });
    const t = l.total();
    expect(t.transactions).toBe(1);
    expect(t.gasReserved).toBe(1200);
    expect(t.failedTransactions).toBe(0);
  });

  it("meters a relay-failed send (502) as failed + wasted", async () => {
    const l = ledger();
    const app = appWith(l, (c) => c.json({ error: "pool" }, 502));
    const cmds = [
      { cmd: JSON.stringify({ meta: { gasLimit: 800 } }) },
      { cmd: JSON.stringify({ meta: { gasLimit: 200 } }) },
    ];
    await app.request("/stoachain/send", { method: "POST", body: JSON.stringify({ cmds }) });
    const t = l.total();
    expect(t.failedTransactions).toBe(2);
    expect(t.wastedGasReserved).toBe(1000);
    expect(t.transactions).toBe(0);
  });

  it("does not meter a send with no relay attempt (503 no sender)", async () => {
    const l = ledger();
    const app = appWith(l, (c) => c.json({ error: "no sender" }, 503));
    await app.request("/stoachain/send", {
      method: "POST",
      body: JSON.stringify({ cmds: [{ cmd: JSON.stringify({ meta: { gasLimit: 100 } }) }] }),
    });
    const t = l.total();
    expect(t.transactions).toBe(0);
    expect(t.failedTransactions).toBe(0);
  });

  it("with a tracker, an accepted send's requestKeys go to the tracker (NOT counted at relay)", async () => {
    const l = ledger();
    const tracked: Array<{ requestKey: string; gasLimit: number; consumer?: string }> = [];
    const tracker = {
      track: (e: Array<{ requestKey: string; gasLimit: number; consumer?: string }>) =>
        tracked.push(...e),
    };
    const app = new Hono();
    app.use("*", pythMeterMiddleware(l, resolve, tracker));
    app.post("/stoachain/send", (c) => c.json({ requestKeys: ["RK-A", "RK-B"] }));
    const cmds = [
      { cmd: JSON.stringify({ meta: { gasLimit: 800 } }) },
      { cmd: JSON.stringify({ meta: { gasLimit: 200 } }) },
    ];
    // keyed → the consumer "acme" rides on each tracked entry
    await app.request("/stoachain/send", {
      method: "POST",
      headers: { "x-pythia-key": "K" },
      body: JSON.stringify({ cmds }),
    });
    expect(l.total().transactions).toBe(0); // the tracker owns the outcome now
    expect(tracked).toEqual([
      { requestKey: "RK-A", gasLimit: 800, consumer: "acme" },
      { requestKey: "RK-B", gasLimit: 200, consumer: "acme" },
    ]);
  });

  it("with a tracker, a relay-rejected send is still counted failed at relay", async () => {
    const l = ledger();
    const tracker = { track: () => {} };
    const app = new Hono();
    app.use("*", pythMeterMiddleware(l, resolve, tracker));
    app.post("/stoachain/send", (c) => c.json({ error: "x" }, 502));
    await app.request("/stoachain/send", {
      method: "POST",
      body: JSON.stringify({ cmds: [{ cmd: JSON.stringify({ meta: { gasLimit: 500 } }) }] }),
    });
    expect(l.total().failedTransactions).toBe(1);
    expect(l.total().wastedGasReserved).toBe(500);
  });

  it("attributes a keyed accepted send (no tracker) to its consumer in byConsumer", async () => {
    const l = ledger();
    const app = appWith(l, (c) => c.json({ requestKeys: ["rk"] }));
    const cmds = [{ cmd: JSON.stringify({ meta: { gasLimit: 1200 } }) }];
    await app.request("/stoachain/send", {
      method: "POST",
      headers: { "x-pythia-key": "K" }, // resolve → "acme"
      body: JSON.stringify({ cmds }),
    });
    expect(l.byConsumer().acme).toEqual({
      transactions: 1,
      failedTransactions: 0,
      gasReserved: 1200,
      wastedGasReserved: 0, petitions: 0, pondus: 0
    });
  });

  it("attributes an ANONYMOUS send to the 'direct' consumer", async () => {
    const l = ledger();
    const app = appWith(l, (c) => c.json({ requestKeys: ["rk"] }));
    const cmds = [{ cmd: JSON.stringify({ meta: { gasLimit: 300 } }) }];
    await app.request("/stoachain/send", { method: "POST", body: JSON.stringify({ cmds }) });
    expect(l.byConsumer().direct.transactions).toBe(1);
    expect(l.byConsumer().acme).toBeUndefined();
  });

  it("attributes a keyed 502 relay-rejection to its consumer as failed", async () => {
    const l = ledger();
    const app = appWith(l, (c) => c.json({ error: "pool" }, 502));
    const cmds = [{ cmd: JSON.stringify({ meta: { gasLimit: 900 } }) }];
    await app.request("/stoachain/send", {
      method: "POST",
      headers: { "x-pythia-key": "K" },
      body: JSON.stringify({ cmds }),
    });
    expect(l.byConsumer().acme).toEqual({
      transactions: 0,
      failedTransactions: 1,
      gasReserved: 0,
      wastedGasReserved: 900, petitions: 0, pondus: 0
    });
  });

  it("records a hub-slot keyed read into the per-slot meter", async () => {
    const l = ledger();
    const recorded: unknown[][] = [];
    const slot = {
      usage: { record: (...a: unknown[]) => recorded.push(a) },
      operatorForSlot: (id: string) => (id === "s1" ? "k:op" : undefined),
    };
    const app = new Hono();
    app.use("*", pythMeterMiddleware(l, resolve, undefined, slot));
    app.post("/stoachain/read", (c) => {
      c.set("servedSlotId", "s1");
      return c.json({ gas: 100, result: {} });
    });
    await app.request("/stoachain/read", {
      method: "POST",
      headers: { "x-pythia-key": "K" },
      body: "{}",
    });
    expect(recorded).toHaveLength(1);
    const [slotId, operator, keyed, ok] = recorded[0];
    expect(slotId).toBe("s1");
    expect(operator).toBe("k:op");
    expect(keyed).toBe(true);
    expect(ok).toBe(true);
  });

  it("records an anonymous hub-slot read with ZERO earning pondus, but still counts it in Pythia's ledger", async () => {
    const l = ledger();
    const recorded: unknown[][] = [];
    const slot = {
      usage: { record: (...a: unknown[]) => recorded.push(a) },
      operatorForSlot: () => null,
    };
    const app = new Hono();
    app.use("*", pythMeterMiddleware(l, resolve, undefined, slot));
    app.post("/stoachain/read", (c) => {
      c.set("servedSlotId", "s2");
      return c.json({ gas: 100, result: {} });
    });
    await app.request("/stoachain/read", { method: "POST", body: "{}" }); // no key → anon
    expect(recorded).toHaveLength(1);
    expect(recorded[0][2]).toBe(false); // keyed = false
    expect(recorded[0][1]).toBe(null); // operator
    expect(recorded[0][4]).toBe(0); // per-slot EARNING pondus is 0 for anon — never mints
    expect(l.total().petitions).toBe(1); // ...but Pythia's own ledger counts it
  });

  it("does NOT record a read served by a non-hub node (operatorForSlot undefined)", async () => {
    const l = ledger();
    const recorded: unknown[][] = [];
    const slot = {
      usage: { record: (...a: unknown[]) => recorded.push(a) },
      operatorForSlot: () => undefined,
    };
    const app = new Hono();
    app.use("*", pythMeterMiddleware(l, resolve, undefined, slot));
    app.post("/stoachain/read", (c) => {
      c.set("servedSlotId", "upload-x");
      return c.json({ gas: 100, result: {} });
    });
    await app.request("/stoachain/read", {
      method: "POST",
      headers: { "x-pythia-key": "K" },
      body: "{}",
    });
    expect(recorded).toHaveLength(0);
  });

  it("ignores non-operational paths", async () => {
    const l = ledger();
    const app = new Hono();
    app.use("*", pythMeterMiddleware(l, resolve));
    app.get("/healthz", (c) => c.json({ ok: true }));
    await app.request("/healthz", { headers: { "x-pythia-key": "K" } });
    expect(l.total().petitions).toBe(0);
  });
});

/** The ceiling rule is only as good as the ceiling the READ LANE hands it, so these
 * assert at the CALL SITE: a refactor that drops the argument, or passes a constant
 * instead of the ceiling this request actually declared, fails here rather than
 * silently re-opening the over-mint. See design `docs/work/chainweb-330-adoption`. */
describe("pythMeterMiddleware — the read lane declares the ceiling it metered against", () => {
  /** A read app whose node answer is `body`, standing in for `routes/read.ts`:
   * the ROUTE resolves the effective ceiling (body override, uncapped, else
   * config) and publishes it as `meteredGasCeiling`, and the meter judges against
   * whatever it published. The two responsibilities are tested where they live —
   * that the real route publishes the RIGHT figure is pinned by
   * `routes/read.test.ts`; that the meter honours the published figure is pinned
   * here. `declared` absent models a route that publishes nothing. */
  function readApp(l: PythLedger, body: object, declared: number | null = DEFAULT_READ_GAS_LIMIT) {
    const app = new Hono();
    app.use("*", pythMeterMiddleware(l, resolve, undefined, undefined));
    app.post("/stoachain/read", (c) => {
      // `null` means the route published nothing. It must be an explicit sentinel:
      // passing `undefined` would trigger the JS default parameter above and
      // silently test the 100M ceiling instead of the absent one.
      if (declared !== null) c.set("meteredGasCeiling", declared);
      return c.json(body);
    });
    return app;
  }
  /** The pondus that answer must weigh for a given metered gas figure, on the
   * ledger's own <=3dp scale (`round3`, the same helper the ledger applies). */
  const readPondus = (body: object, gasUsed: number) =>
    round3(
      pondus({
        classBase: CLASS_BASE.read,
        gasUsed,
        responseBytes: Buffer.byteLength(JSON.stringify(body), "utf8"),
      }),
    );
  const read = (app: Hono, reqBody = "{}") =>
    app.request("/stoachain/read", {
      method: "POST",
      headers: { "x-pythia-key": "K", "content-type": "application/json" },
      body: reqBody,
    });

  it("refuses a failed read whose gasConsumed equals the DEFAULT declared ceiling", async () => {
    // The incident shape, reported under the new field name: 100M declared, 100M
    // "consumed" on an abort. If the lane passed no ceiling this would still be 0, so
    // it is paired with the next test, which only passes when a real ceiling arrives.
    const body = { gas: DEFAULT_READ_GAS_LIMIT, gasConsumed: DEFAULT_READ_GAS_LIMIT, result: { status: "failure" } };
    const l = ledger();
    await read(readApp(l, body));
    expect(l.total().pondus).toBe(readPondus(body, 0));
    expect(l.total().pondus).toBeLessThan(11); // no 5,010-pondus gas term
  });

  it("meters a failed read's honest small burn against that same ceiling", async () => {
    // THE ARGUMENT-IS-ACTUALLY-PASSED TEST: with no ceiling reaching the guard this is
    // 0 and the assertion fails, so dropping the parameter cannot pass review.
    const body = { gas: DEFAULT_READ_GAS_LIMIT, gasConsumed: 5, result: { status: "failure" } };
    const l = ledger();
    await read(readApp(l, body));
    expect(l.total().pondus).toBe(readPondus(body, 5));
  });

  it("judges against the ceiling the ROUTE published, not the 100M constant", async () => {
    // An operator who lowered config.readGasLimit — or a caller who declared its own
    // ceiling — must get the rejection at THAT figure. The meter never re-derives it.
    const atCeiling = { gas: 50, gasConsumed: 50, result: { status: "failure" } };
    const below = { gas: 50, gasConsumed: 49, result: { status: "failure" } };
    const l1 = ledger();
    await read(readApp(l1, atCeiling, 50));
    expect(l1.total().pondus).toBe(readPondus(atCeiling, 0));
    const l2 = ledger();
    await read(readApp(l2, below, 50));
    expect(l2.total().pondus).toBe(readPondus(below, 49));
  });

  it("closes the per-request-override farm: a CALLER-declared ceiling is judged at the caller's own figure", async () => {
    // `routes/read.ts` lets the request body override the ceiling, UNCAPPED, and
    // publishes whatever it used. Judging against the config default instead would
    // mean a caller who declares 1,000,000 and a stale node that charges all of it
    // books ~500 pondus per failed read — the same farm, one body field away. The
    // ROUTE publishing the right figure is pinned in routes/read.test.ts; this pins
    // that the meter rejects at the published one.
    const atCeiling = { gas: 100, gasConsumed: 100, result: { status: "failure" } };
    const below = { gas: 100, gasConsumed: 99, result: { status: "failure" } };
    const l1 = ledger();
    await read(readApp(l1, atCeiling, 100));
    expect(l1.total().pondus).toBe(readPondus(atCeiling, 0));
    const l2 = ledger();
    await read(readApp(l2, below, 100));
    expect(l2.total().pondus).toBe(readPondus(below, 99));
  });

  it("meters a failure as 0 when the route published NO ceiling at all", async () => {
    // An unknown ceiling must never be read as "trust the node". Any route that does
    // not declare what it asked for gets today's conservative behaviour, so a new or
    // refactored read path cannot silently re-open the vector by omission.
    const body = { gas: 5, gasConsumed: 5, result: { status: "failure" } };
    const l = ledger();
    await read(readApp(l, body, null));
    expect(l.total().pondus).toBe(readPondus(body, 0));
  });

  it("still meters a SUCCESSFUL read that used its whole declared budget", async () => {
    // The ceiling rejection is failure-only; success metering does not change.
    const body = { gas: 1, gasConsumed: 50, result: { status: "success", data: 1 } };
    const l = ledger();
    await read(readApp(l, body, 50));
    expect(l.total().pondus).toBe(readPondus(body, 50));
  });
});

/** Stash the simulate-batch route's per-command attribution on the context. The
 * `ContextVariableMap` augmentation for `simulatedSlots` is owned by
 * `routes/simulateBatch.ts`; the meter reads the var untyped on purpose (see
 * `simulatedSlots()` in meter.ts), so the test writes it the same way rather than
 * importing the route module. */
function setSimulatedSlots(c: Context, slots: SimulatedSlot[]): void {
  (c as unknown as { set(key: string, value: unknown): void }).set("simulatedSlots", slots);
}

/** A read's pondus for one simulated command — the SAME weight a single
 * `/{chain}/read` of that command would have earned. */
const simPondus = (s: SimulatedSlot) =>
  pondus({ classBase: CLASS_BASE.read, gasUsed: s.gasUsed, responseBytes: s.responseBytes });

// One `/{chain}/simulate-batch` request is up to 200 node round trips, so it must book
// up to 200 slot usages — the single `servedSlotId` mechanism cannot express that. These
// cover design §"Per-slot attribution" / acceptance 5.
describe("pythMeterMiddleware — batched local simulation (per-command attribution)", () => {
  const THREE: SimulatedSlot[] = [
    { slotId: "s1", gasUsed: 400, responseBytes: 1024 },
    { slotId: "s2", gasUsed: 900, responseBytes: 2048 },
    { slotId: "s3", gasUsed: 1600, responseBytes: 512 },
  ];

  function simulateApp(
    l: PythLedger,
    slots: SimulatedSlot[],
    slot?: { usage: { record: (...a: unknown[]) => void }; operatorForSlot: (id: string) => string | null | undefined },
    status = 200,
  ) {
    const app = new Hono();
    app.use("*", pythMeterMiddleware(l, resolve, undefined, slot));
    app.post("/stoachain/simulate-batch", (c) => {
      setSimulatedSlots(c, slots);
      return c.json({ results: [] }, status as 200);
    });
    return app;
  }

  it("books ONE ledger read and ONE slot usage PER SERVED COMMAND — 3 entries → 3 + 3, not 1", async () => {
    // The whole point of the lane: a 220-command batch that booked a single usage would
    // pay operators for 1 round trip out of 220 they actually served.
    const l = ledger();
    const recorded: unknown[][] = [];
    const slot = {
      usage: { record: (...a: unknown[]) => recorded.push(a) },
      operatorForSlot: (id: string) => `k:op-${id}`,
    };
    const app = simulateApp(l, THREE, slot);
    const res = await app.request("/stoachain/simulate-batch", {
      method: "POST",
      headers: { "x-pythia-key": "K" },
      body: "{}",
    });
    expect(res.status).toBe(200);

    expect(l.total().petitions).toBe(3);
    expect(l.total().pondus).toBeCloseTo(THREE.reduce((a, s) => a + simPondus(s), 0), 3);
    // Per-consumer attribution resolves ONCE per request but credits every command.
    expect(l.byConsumer().acme.petitions).toBe(3);

    expect(recorded).toHaveLength(3);
    // The three DISTINCT slot ids, in order — not the first one booked three times.
    expect(recorded.map((r) => r[0])).toEqual(["s1", "s2", "s3"]);
    expect(recorded.map((r) => r[1])).toEqual(["k:op-s1", "k:op-s2", "k:op-s3"]);
    // Each command earns ITS OWN pondus, computed from ITS OWN gas + bytes.
    expect(recorded.map((r) => r[4])).toEqual(THREE.map(simPondus));
  });

  it("records a simulated command on a NON-HUB slot in the ledger but NOT in per-slot usage", async () => {
    // Upload-Pool/seed nodes have no operator, so they never earn — the same rule a
    // single read follows, now applied per command. Mixed batches must not drop the
    // ledger entry for the non-hub command either.
    const l = ledger();
    const recorded: unknown[][] = [];
    const slot = {
      usage: { record: (...a: unknown[]) => recorded.push(a) },
      operatorForSlot: (id: string) => (id === "upload-x" ? undefined : "k:op"),
    };
    const app = simulateApp(
      l,
      [
        { slotId: "s1", gasUsed: 400, responseBytes: 1024 },
        { slotId: "upload-x", gasUsed: 400, responseBytes: 1024 },
      ],
      slot,
    );
    await app.request("/stoachain/simulate-batch", {
      method: "POST",
      headers: { "x-pythia-key": "K" },
      body: "{}",
    });
    expect(l.total().petitions).toBe(2); // both observed
    expect(recorded).toHaveLength(1); // only the hub slot earns
    expect(recorded[0][0]).toBe("s1");
  });

  it("records an ANONYMOUS simulation as keyed=false with ZERO earning pondus", async () => {
    // Ungated this lane would have operators serving 220 reads per request and earning
    // nothing; keyed/anon still differ exactly as they do for a single read.
    const l = ledger();
    const recorded: unknown[][] = [];
    const slot = {
      usage: { record: (...a: unknown[]) => recorded.push(a) },
      operatorForSlot: () => "k:op",
    };
    const app = simulateApp(l, THREE, slot);
    await app.request("/stoachain/simulate-batch", { method: "POST", body: "{}" }); // no key
    expect(recorded).toHaveLength(3);
    expect(recorded.map((r) => r[2])).toEqual([false, false, false]); // keyed
    expect(recorded.map((r) => r[4])).toEqual([0, 0, 0]); // earning pondus — never mints
    expect(l.byConsumer().direct.petitions).toBe(3); // ...but all three are observed
  });

  it("records a KEYED simulation with keyed=true and the command's real pondus", async () => {
    const l = ledger();
    const recorded: unknown[][] = [];
    const slot = {
      usage: { record: (...a: unknown[]) => recorded.push(a) },
      operatorForSlot: () => "k:op",
    };
    const app = simulateApp(l, [THREE[0]], slot);
    await app.request("/stoachain/simulate-batch", {
      method: "POST",
      headers: { "x-pythia-key": "K" },
      body: "{}",
    });
    expect(recorded).toHaveLength(1);
    expect(recorded[0][2]).toBe(true); // keyed
    expect(recorded[0][3]).toBe(true); // ok
    expect(recorded[0][4]).toBe(simPondus(THREE[0]));
    expect(recorded[0][4]).toBeGreaterThan(0);
  });

  it("records NOTHING for a rejected simulation (4xx) — nothing was served", async () => {
    // A 413 over the 200-command cap or a 400 malformed body never reached a node; the
    // read/poll rule (>=400 → skip) applies here too.
    const l = ledger();
    const recorded: unknown[][] = [];
    const slot = {
      usage: { record: (...a: unknown[]) => recorded.push(a) },
      operatorForSlot: () => "k:op",
    };
    const app = simulateApp(l, THREE, slot, 413);
    const res = await app.request("/stoachain/simulate-batch", {
      method: "POST",
      headers: { "x-pythia-key": "K" },
      body: "{}",
    });
    expect(res.status).toBe(413);
    expect(l.total().petitions).toBe(0);
    expect(recorded).toHaveLength(0);
  });

  it("does NOT fall through to the send branch when the body carries a `cmds` array", async () => {
    // Branch-ordering guard. The send branch reads `cmds` + `meta.gasLimit` straight off
    // the request body, and a simulate body legitimately looks like one — mis-booking it
    // would credit transactions + reserved gas for commands that were never submitted.
    const l = ledger();
    const app = simulateApp(l, [THREE[0]]);
    const cmds = [{ cmd: JSON.stringify({ meta: { gasLimit: 1200 } }) }];
    await app.request("/stoachain/simulate-batch", {
      method: "POST",
      headers: { "x-pythia-key": "K" },
      body: JSON.stringify({ cmds }),
    });
    const t = l.total();
    expect(t.transactions).toBe(0);
    expect(t.gasReserved).toBe(0);
    expect(t.failedTransactions).toBe(0);
    expect(t.petitions).toBe(1); // metered as ONE simulated read, not a send
  });
});


/**
 * The metering BOUND, end to end: `routes/read.ts` + `pythMeterMiddleware` on the
 * same app, because the defect lived in the SEAM between them. The route accepted
 * an unbounded caller-declared ceiling and published it as the figure the meter
 * judged against, so a caller could declare 1e18, have the node answer one unit
 * below it, and book ~500,000,010 pondus for a single failed read against an
 * honest read's ~10.8. The node knows the ceiling exactly — we hand it
 * `meta.gasLimit` inside the very command — and the beneficiary is the slot that
 * served the read, i.e. the author of the number. Stubs cannot catch that: each
 * half was individually "correct".
 */
describe("read route + meter — metered gas is bounded by the OPERATOR's ceiling", () => {
  /** The operator's configured figure. Everything below is asserted against THIS,
   * never against what the caller declared. */
  const OPERATOR_CEILING = 42_000_000;

  const primary: SourceConfig = {
    id: "stoachain-primary",
    url: "https://primary.example",
    role: "primary",
    chain: "stoa",
  };
  const fallback: SourceConfig = {
    id: "stoachain-fallback",
    url: "https://fallback.example",
    role: "fallback",
    chain: "stoa",
  };

  /** The real route under the real meter, answering `nodeBodyText` verbatim.
   * `readGasLimit` stands in for `config.readGasLimit` so the test touches no disk. */
  function stack(l: PythLedger, nodeBodyText: string): Hono {
    const app = new Hono();
    app.use("*", pythMeterMiddleware(l, resolve));
    registerRead(app, {
      sources: { primary, fallback },
      readGasLimit: OPERATOR_CEILING,
      fetchImpl: vi.fn(
        async () =>
          new Response(nodeBodyText, {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ) as never,
    });
    return app;
  }

  const read = (app: Hono, body: unknown) =>
    app.request("/stoachain/read", {
      method: "POST",
      headers: { "x-pythia-key": "K", "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  /** What that answer must weigh for a given metered gas figure (the node body is
   * passed through verbatim, so it is also the response the meter measures). */
  const expectPondus = (nodeBodyText: string, gasUsed: number) =>
    round3(
      pondus({
        classBase: CLASS_BASE.read,
        gasUsed,
        responseBytes: Buffer.byteLength(nodeBodyText, "utf8"),
      }),
    );

  it("meters a FAILED read at 0 when the caller declared 1e18 and the node answered just below it", async () => {
    // THE DEFECT. Declared 1e18, "burned" 9e17: strictly below the CALLER's ceiling,
    // so the old rule believed it and metered 10 + sqrt(9e17)/2 ≈ 474,342,097 pondus —
    // ~44,000,000x an honest read. Against the OPERATOR's ceiling the same figure is
    // impossible, so it is refused.
    // (The review's 999999999999999999 is NOT usable here: float64 rounds it to exactly
    // 1e18, which the existing `>= ceiling` rejection already caught — the vector needs
    // a figure that is genuinely below the declared ceiling, which 9e17 is.)
    const nodeBody =
      '{"gas":1000000000000000000,"gasConsumed":900000000000000000,"result":{"status":"failure"}}';
    const l = ledger();

    await read(stack(l, nodeBody), { code: "(x)", gasLimit: 1_000_000_000_000_000_000 });

    expect(l.total().pondus).toBe(expectPondus(nodeBody, 0));
    expect(l.total().pondus).toBeLessThan(11); // no gas term at all, let alone 5e8
  });

  it("clamps a SUCCESSFUL read's absurd gasConsumed to the operator ceiling", async () => {
    // `result.status: "success"` was a one-field bypass: the success branch had no
    // ceiling check whatever, so the same 1e18 figure went through untouched. The
    // bound must not depend on the node's own verdict about its own result.
    const nodeBody = '{"gas":1,"gasConsumed":1000000000000000000,"result":{"status":"success","data":1}}';
    const l = ledger();

    await read(stack(l, nodeBody), { code: "(x)", gasLimit: 1_000_000_000_000_000_000 });

    expect(l.total().pondus).toBe(expectPondus(nodeBody, OPERATOR_CEILING));
    expect(l.total().pondus).toBeLessThan(5_000); // sqrt(42M)/2, not sqrt(1e18)/2
  });

  it("leaves an honest small burn untouched, failed or successful", async () => {
    // REGRESSION LOCK. The bound is a ceiling, not a haircut: real work performed by
    // the operator's hardware is still metered to the gas, which is the whole point of
    // preferring `gasConsumed` (design D3). A clamp that rounded honest burns down
    // would confiscate exactly what this field was adopted to pay for.
    const failed = '{"gas":1,"gasConsumed":5,"result":{"status":"failure"}}';
    const lf = ledger();
    await read(stack(lf, failed), { code: "(x)" });
    expect(lf.total().pondus).toBe(expectPondus(failed, 5));

    const ok = '{"gas":1,"gasConsumed":7,"result":{"status":"success","data":1}}';
    const lo = ledger();
    await read(stack(lo, ok), { code: "(x)", gasLimit: 1_000_000_000_000_000_000 });
    expect(lo.total().pondus).toBe(expectPondus(ok, 7));
  });
});
