import { describe, it, expect, afterEach } from "vitest";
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
import { pondus, CLASS_BASE } from "./pondus.js";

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

  it("extracts a top-level gas field from a SUCCESSFUL result", () => {
    expect(gasFromLocalResponse(ok(500000))).toBe(500000);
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
    const honestGas = gasFromLocalResponse(ok(2));
    const failedPondus = pondus({ classBase: CLASS_BASE.read, gasUsed: failedGas, responseBytes: 309 });
    const honestPondus = pondus({ classBase: CLASS_BASE.read, gasUsed: honestGas, responseBytes: 440 });
    expect(failedPondus).toBeLessThan(11);
    expect(failedPondus).toBeLessThan(honestPondus * 2);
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
    const app = appWith(l, (c) => c.json({ gas: 500000, result: { status: "success", data: 1 } }));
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
    const app = appWith(l, (c) => c.json({ gas: 500000, result: { status: "success", data: 1 } }));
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
