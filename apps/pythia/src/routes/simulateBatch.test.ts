import { describe, it, expect, vi } from "vitest";
import { blake2b } from "@noble/hashes/blake2b";
import { Hono } from "hono";
import {
  registerSimulateBatch,
  MAX_SIMULATE_CMDS,
  MAX_SIMULATE_RESPONSE_BYTES,
  DEFAULT_SIMULATE_CONCURRENCY,
  type SimulateBatchDeps,
} from "./simulateBatch.js";
import { MAX_RELAY_BODY_BYTES } from "./relay.js";
// The weight the meter actually books off this route's attribution — imported so the
// ceiling tests below can state the pondus arithmetic instead of asserting a bare gas number.
import { pondus, CLASS_BASE } from "../pyth/pondus.js";
import { DEFAULT_READ_GAS_LIMIT, type SourceConfig } from "../config/index.js";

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

interface Harness {
  app: Hono;
  /** Whatever the route stashed for the per-command meter, read AFTER the route ran. */
  slots: () => Array<{ slotId: string; gasUsed: number; responseBytes: number; ok: boolean }> | undefined;
}

function appWith(
  fetchImpl: unknown,
  extra: Partial<SimulateBatchDeps> = {},
): Harness {
  const app = new Hono();
  let captured:
    | Array<{ slotId: string; gasUsed: number; responseBytes: number; ok: boolean }>
    | undefined;
  app.use("*", async (c, next) => {
    await next();
    captured = c.get("simulatedSlots");
  });
  registerSimulateBatch(app, {
    sources: { primary, fallback },
    fetchImpl: fetchImpl as never,
    ...extra,
  });
  return { app, slots: () => captured };
}

async function post(app: Hono, body: unknown): Promise<Response> {
  return app.request("/stoachain/simulate-batch", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** POST a RAW body string — for the malformed-body cases `post` cannot express. */
async function app_request(app: Hono, raw: string): Promise<Response> {
  return app.request("/stoachain/simulate-batch", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: raw,
  });
}

function nodeOk(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** Independently recompute the node's hash rule (same helper shape as read.test.ts). */
function expectedHash(cmd: string): string {
  return Buffer.from(blake2b(new TextEncoder().encode(cmd), { dkLen: 32 }))
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * A command string shaped like the ones OuronetUI actually builds: keys in
 * NON-alphabetical order, a unicode account name, and a space that canonical
 * `JSON.stringify` would not emit. Any parse-and-restringify round trip changes
 * these bytes, and the node checks `hash == blake2b(cmd)`.
 */
const UNICODE_CMD =
  '{"payload":{"exec":{"code":"(ouronet-ns.DALOS.URH_AccountCount)", "data":{"exec-code":[]}}},"nonce":"2026-12-27","signers":[{"pubKey":"ab12"}],"meta":{"gasLimit":40001,"chainId":"0","sender":"Ɀανδρέας-ⵔ"},"networkId":"stoa"}';

function envelope(cmd: string, sigs: unknown[] = []): Record<string, unknown> {
  return { cmd, hash: expectedHash(cmd), sigs };
}

describe("POST /stoachain/simulate-batch — the cmd must reach the node unchanged", () => {
  it("sends the caller's cmd string byte-for-byte, so blake2b(cmd) still matches the supplied hash", async () => {
    // Re-serialising `cmd` (JSON.parse + JSON.stringify) drops the embedded
    // whitespace and can reorder keys, after which the node rejects EVERY command
    // with a hash mismatch. This asserts on the bytes actually put on the wire.
    let sentBody: string | undefined;
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      sentBody = init?.body as string;
      return nodeOk({ gas: 47679, result: { status: "success" } });
    });

    const res = await post(appWith(fetchImpl).app, {
      chainId: 0,
      cmds: [envelope(UNICODE_CMD)],
    });

    expect(res.status).toBe(200);
    const sent = JSON.parse(sentBody!) as { cmd: string; hash: string; sigs: unknown[] };
    expect(sent.cmd).toBe(UNICODE_CMD);
    // The node's own rule, recomputed over what was actually sent.
    expect(sent.hash).toBe(expectedHash(sent.cmd));
    expect(sent.sigs).toEqual([]);
    // Byte-level: the exact serialised string appears verbatim inside the body.
    expect(sentBody).toContain(JSON.stringify(UNICODE_CMD));
  });

  it("posts to /local with BOTH preflight=false and signatureVerification=false", async () => {
    // dirtyRead's query params. Without them the node runs preflight and verifies
    // signatures, so an unsigned pre-signature gas probe would be refused — and
    // the whole point of this lane is probing BEFORE signing.
    let sentUrl: string | undefined;
    const fetchImpl = vi.fn(async (url: string) => {
      sentUrl = url;
      return nodeOk({ gas: 1, result: { status: "success" } });
    });

    const res = await post(appWith(fetchImpl).app, {
      chainId: 3,
      cmds: [envelope(UNICODE_CMD)],
    });

    expect(res.status).toBe(200);
    expect(sentUrl).toBe(
      "https://primary.example/chainweb/0.0/stoa/chain/3/pact/api/v1/local" +
        "?preflight=false&signatureVerification=false",
    );
  });
});

describe("POST /stoachain/simulate-batch — fan-out shape", () => {
  it("returns results in INPUT order even when later commands resolve first", async () => {
    // The caller maps result i onto transaction i. A fan-out that emits
    // completions in arrival order silently pairs gas figures with the wrong
    // commands — the worst possible failure, because it looks like success.
    const completed: number[] = [];
    const release: Array<() => void> = [];
    const gate = [0, 1, 2].map(
      (i) => new Promise<void>((resolve) => (release[i] = resolve)),
    );
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const sent = JSON.parse(init!.body as string) as { cmd: string };
      const i = Number(sent.cmd);
      await gate[i];
      completed.push(i);
      return nodeOk({ gas: 1000 + i, result: { status: "success", data: i } });
    });

    const { app } = appWith(fetchImpl, { maxConcurrency: 3 });
    const pending = post(app, {
      cmds: [envelope("0"), envelope("1"), envelope("2")],
    });
    // Let all three dials start, then finish them in REVERSE order.
    await new Promise((r) => setTimeout(r, 5));
    release[2]!();
    await new Promise((r) => setTimeout(r, 5));
    release[1]!();
    await new Promise((r) => setTimeout(r, 5));
    release[0]!();

    const res = await pending;
    expect(res.status).toBe(200);
    // Proves the overlap actually happened — otherwise "in order" is vacuous.
    expect(completed).toEqual([2, 1, 0]);
    const body = (await res.json()) as {
      results: Array<{ index: number; response: { gas: number } }>;
    };
    expect(body.results.map((r) => r.index)).toEqual([0, 1, 2]);
    // Each result carries ITS OWN command's reading, not a neighbour's.
    expect(body.results.map((r) => r.response.gas)).toEqual([1000, 1001, 1002]);
  });

  it("never exceeds maxConcurrency dials in flight, and still completes all 200 in order", async () => {
    // One node saturates near 1.9x, so an unbounded Promise.all over 200 mostly
    // manufactures timeouts. This observes a LIVE in-flight counter rather than
    // counting calls, so a Promise.all regression cannot pass it.
    let inFlight = 0;
    let peak = 0;
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      const sent = JSON.parse(init!.body as string) as { cmd: string };
      await new Promise((r) => setTimeout(r, 1));
      inFlight -= 1;
      return nodeOk({ gas: Number(sent.cmd), result: { status: "success" } });
    });

    const cmds = Array.from({ length: 200 }, (_, i) => envelope(String(i)));
    const res = await post(appWith(fetchImpl, { maxConcurrency: 4 }).app, { cmds });

    expect(res.status).toBe(200);
    expect(peak).toBe(4);
    const body = (await res.json()) as {
      results: Array<{ index: number; response: { gas: number } }>;
    };
    expect(body.results).toHaveLength(200);
    expect(body.results.map((r) => r.index)).toEqual(
      Array.from({ length: 200 }, (_, i) => i),
    );
    expect(body.results.map((r) => r.response.gas)).toEqual(
      Array.from({ length: 200 }, (_, i) => i),
    );
  });
});

describe("POST /stoachain/simulate-batch — a per-command failure is a RESULT", () => {
  it("degrades only its own command when both legs of that command's pair fail", async () => {
    // One unreachable node must not cost 219 good readings. A thrown batch here
    // is the regression the consumer most fears: it turns one dead host into a
    // total loss for the whole dispersal.
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const sent = JSON.parse(init!.body as string) as { cmd: string };
      if (sent.cmd === "1") throw new TypeError("fetch failed");
      return nodeOk({ gas: 500, result: { status: "success", data: sent.cmd } });
    });

    const res = await post(appWith(fetchImpl).app, {
      cmds: [envelope("0"), envelope("1"), envelope("2")],
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      results: Array<{
        index: number;
        error?: string;
        response?: { result: { data: string } };
      }>;
    };
    expect(body.results.map((r) => r.index)).toEqual([0, 1, 2]);
    expect(body.results[0]!.response!.result.data).toBe("0");
    expect(body.results[2]!.response!.result.data).toBe("2");
    expect(body.results[1]!.error).toContain("exhausted");
    expect(body.results[1]!.response).toBeUndefined();
  });

  it("emits {index,error} rather than throwing when a node answers with a non-JSON body", async () => {
    // A proxy in front of a node returns HTML on a 502. Parsing that would throw
    // inside the worker and, unguarded, reject the whole batch.
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const sent = JSON.parse(init!.body as string) as { cmd: string };
      if (sent.cmd === "1") {
        return new Response("<html>502 Bad Gateway</html>", {
          status: 502,
          headers: { "content-type": "text/html" },
        });
      }
      return nodeOk({ gas: 7, result: { status: "success" } });
    });

    const res = await post(appWith(fetchImpl).app, {
      cmds: [envelope("0"), envelope("1")],
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      results: Array<{ index: number; error?: string; response?: unknown }>;
    };
    expect(body.results[0]!.response).toEqual({ gas: 7, result: { status: "success" } });
    expect(typeof body.results[1]!.error).toBe("string");
    expect(body.results[1]!.response).toBeUndefined();
  });

  it("passes the node body through UNDECODED — a chain-refused simulation is a successful result", async () => {
    // The whole point of simulating before signing is learning that a tx WOULD
    // abort. Remapping the node's failure envelope to an error, or dropping
    // metaData/reqKey/logs/continuation, destroys that output.
    const nodeFailure = {
      gas: 0,
      result: {
        status: "failure",
        error: { message: "Insufficient funds", type: "TxFailure" },
      },
      reqKey: "9hX-zz",
      logs: "wsATyGqckuIvlm89hhd2j4t6RMkCrcwJe_oeCYr7Th8",
      metaData: { blockHeight: 5_123_456, blockTime: 1_767_000_000 },
      continuation: null,
      txId: null,
    };
    const fetchImpl = vi.fn(async () => nodeOk(nodeFailure));

    const res = await post(appWith(fetchImpl).app, { cmds: [envelope("0")] });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      results: Array<{ index: number; servedSlotId: string; response: unknown }>;
    };
    expect(body.results[0]!.response).toEqual(nodeFailure);
    expect(body.results[0]!.servedSlotId).toBe("stoachain-primary");
  });
});

describe("POST /stoachain/simulate-batch — validation and caps, BEFORE any dial", () => {
  const neverCalled = vi.fn(async () => nodeOk({ gas: 1 }));

  it("rejects a body that is not a JSON object", async () => {
    const fetchImpl = vi.fn(async () => nodeOk({ gas: 1 }));
    const res = await app_request(appWith(fetchImpl).app, '"just-a-string"');

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      code: "pythia_validation",
      error: "Request body must be a JSON object",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", {}],
    ["not an array", { cmds: { cmd: "x" } }],
    ["empty", { cmds: [] }],
  ])("rejects cmds that is %s with the same wording /stoachain/batch uses", async (_label, body) => {
    // The consumer SDK branches on `code` and surfaces `error`; the two batch
    // lanes must not disagree about what "no commands" is called.
    const fetchImpl = vi.fn(async () => nodeOk({ gas: 1 }));
    const res = await post(appWith(fetchImpl).app, body);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      code: "pythia_validation",
      error: "cmds is required and must be a non-empty array",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ["not an object", "nope"],
    ["missing cmd", { hash: "h" }],
    ["an empty cmd", { cmd: "   ", hash: "h" }],
    ["missing hash", { cmd: "{}" }],
    ["an empty hash", { cmd: "{}", hash: "" }],
  ])("names the offending index when an element is %s", async (_label, bad) => {
    // Without the index the caller cannot tell WHICH of 200 envelopes it built
    // wrong, which makes the 400 unactionable.
    const fetchImpl = vi.fn(async () => nodeOk({ gas: 1 }));
    const res = await post(appWith(fetchImpl).app, {
      cmds: [envelope("0"), envelope("1"), bad],
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string; error: string };
    expect(body.code).toBe("pythia_validation");
    expect(body.error).toContain("cmds[2]");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns 413 NAMING the limit when the count cap is exceeded", async () => {
    // The UI chunks against this number. A 413 that does not state it forces the
    // caller to guess, which is exactly what the handoff asked us to prevent.
    const fetchImpl = vi.fn(async () => nodeOk({ gas: 1 }));
    const cmds = Array.from({ length: MAX_SIMULATE_CMDS + 1 }, (_, i) =>
      envelope(String(i)),
    );
    const res = await post(appWith(fetchImpl).app, { cmds });

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      code: "pythia_validation",
      error: `too many commands: ${MAX_SIMULATE_CMDS + 1} (max ${MAX_SIMULATE_CMDS} per request)`,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fits the consumer's flagship 220-command dispersal in ONE request", async () => {
    // OuronetUI's Elite Dispersal is 220 envelopes. A cap below that turns the
    // headline case into two round trips for no reason the caller can see, and
    // the handoff explicitly asked for a figure rather than a guess.
    const fetchImpl = vi.fn(async () => nodeOk({ gas: 1 }));
    const cmds = Array.from({ length: 220 }, (_, i) => envelope(String(i)));
    const res = await post(appWith(fetchImpl).app, { cmds });

    expect(res.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(220);
  });

  it("lets the COUNT cap bind before the byte cap, even for a fat envelope", async () => {
    // The whole point of having a count cap is that it is the one that fires:
    // a byte-limit 413 names bytes, which tells a caller nothing about how to
    // chunk. The measured envelope is ~4.2 KB, but envelope size is
    // caller-controlled (account strings and capability lists vary), so the
    // body ceiling has to clear cap x a realistically FAT envelope. At 8 KB —
    // ~2x measured — a full batch must still be accepted on size.
    const fat = "x".repeat(8 * 1024);
    const cmds = Array.from({ length: MAX_SIMULATE_CMDS }, (_, i) => envelope(`${i}-${fat}`));
    const bytes = Buffer.byteLength(JSON.stringify({ cmds }), "utf8");
    expect(bytes).toBeGreaterThan(MAX_RELAY_BODY_BYTES); // would 413 on the shared ceiling

    const fetchImpl = vi.fn(async () => nodeOk({ gas: 1 }));
    const res = await post(appWith(fetchImpl).app, { cmds });

    expect(res.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(MAX_SIMULATE_CMDS);
  });

  it("accepts exactly the cap", async () => {
    // Off-by-one at the boundary would make the documented limit a lie.
    const fetchImpl = vi.fn(async () => nodeOk({ gas: 1 }));
    const cmds = Array.from({ length: MAX_SIMULATE_CMDS }, (_, i) => envelope(String(i)));
    const res = await post(appWith(fetchImpl).app, { cmds });

    expect(res.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(MAX_SIMULATE_CMDS);
  });

  it("rejects an out-of-range chainId through the shared assertChainId 400", async () => {
    const fetchImpl = vi.fn(async () => nodeOk({ gas: 1 }));
    const res = await post(appWith(fetchImpl).app, {
      chainId: 42,
      cmds: [envelope("0")],
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string; error: string };
    expect(body.code).toBe("pythia_validation");
    expect(body.error).toContain("chainId must be an integer 0-9");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns 503 pythia_no_read_node, worded as /stoachain/read does, when the pool has nothing", async () => {
    // Hub feed down AND an empty Upload Pool. The consumer distinguishes "no node
    // to ask" (retry later) from "your request was wrong" (fix it) by this code.
    const { app } = appWith(neverCalled, {
      sources: undefined,
      pool: { pickReadPair: () => null } as never,
    });
    const res = await post(app, { cmds: [envelope("0")] });

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      code: "pythia_no_read_node",
      error:
        "no read node available — the hub feed is off/down and the Upload Pool is empty",
    });
    expect(neverCalled).not.toHaveBeenCalled();
  });
});

describe("POST /stoachain/simulate-batch — one read pair PER COMMAND", () => {
  /** A pool that hands out a different hub primary on every call, like the real
   * `pickReadPair()` rotation does. */
  function rotatingPool(hosts: number): {
    pool: { pickReadPair: () => { primary: { id: string; url: string }; fallback: { id: string; url: string } } };
    calls: () => number;
  } {
    let calls = 0;
    return {
      pool: {
        pickReadPair: () => {
          const i = calls++ % hosts;
          return {
            primary: { id: `slot-${i}`, url: `https://host${i}.example` },
            fallback: { id: "upload-a", url: "https://upload.example" },
          };
        },
      },
      calls: () => calls,
    };
  }

  it("picks a pair per command so the dials spread across the fleet, and tallies servedBy per slot", async () => {
    // Resolving ONE pair for the whole batch is the quiet regression that makes
    // this lane pointless: 200 commands would hammer a single node, which
    // saturates near 1.9x. Rotation is the entire speedup.
    const { pool, calls } = rotatingPool(3);
    const dialled: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      dialled.push(new URL(url).host);
      return nodeOk({ gas: 10, result: { status: "success" } });
    });

    const { app } = appWith(fetchImpl, { sources: undefined, pool: pool as never });
    const cmds = Array.from({ length: 6 }, (_, i) => envelope(String(i)));
    const res = await post(app, { cmds });

    expect(res.status).toBe(200);
    // Exactly one pick per command — not one per request, not two.
    expect(calls()).toBe(6);
    expect(new Set(dialled).size).toBe(3);
    const body = (await res.json()) as { servedBy: Record<string, number> };
    expect(body.servedBy).toEqual({ "slot-0": 2, "slot-1": 2, "slot-2": 2 });
    expect(Object.values(body.servedBy).reduce((a, b) => a + b, 0)).toBe(6);
  });

  it("counts only SERVED commands in servedBy", async () => {
    // A command whose pair was unreachable never cost an operator anything, so
    // counting it would overstate the fleet's work.
    const { pool } = rotatingPool(2);
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const sent = JSON.parse(init!.body as string) as { cmd: string };
      if (sent.cmd === "1") throw new TypeError("fetch failed");
      return nodeOk({ gas: 10, result: { status: "success" } });
    });

    const { app } = appWith(fetchImpl, { sources: undefined, pool: pool as never });
    const res = await post(app, {
      cmds: [envelope("0"), envelope("1"), envelope("2")],
    });

    const body = (await res.json()) as { servedBy: Record<string, number> };
    expect(Object.values(body.servedBy).reduce((a, b) => a + b, 0)).toBe(2);
  });
});

describe("POST /stoachain/simulate-batch — per-command slot attribution", () => {
  it("stashes one simulatedSlots entry per SERVED command, with that node's gas and byte count", async () => {
    // A 220-command batch must book 220 usages across slots; a single
    // `servedSlotId` cannot express that, and the fleet's earnings go wrong by
    // a factor of N if this is a per-REQUEST figure.
    // Each cmd declares a real `meta.gasLimit`, because `gasLimitsForCmds` is what
    // supplies THIS lane's metering ceiling — a cmd carrying none is an UNKNOWN ceiling
    // and meters 0, a state production never produces (every signed cmd carries a
    // gasLimit, and the operator's figure is injected below rather than read off disk).
    // The declaration is DEFAULT_READ_GAS_LIMIT, far above the 47,679 the node reports,
    // so the ceiling can never bind: this test is about ONE ENTRY PER SERVED COMMAND
    // with that node's own gas and bytes, not about the bound.
    const declaring = (nonce: string) =>
      JSON.stringify({ nonce, meta: { gasLimit: DEFAULT_READ_GAS_LIMIT, chainId: "0", sender: "" } });
    const served = declaring("0");
    const unreachable = declaring("1");
    const failedCmd = declaring("2");
    const bodies: Record<string, unknown> = {
      [served]: { gas: 47679, result: { status: "success" } },
      [failedCmd]: { gas: 1234, result: { status: "failure" } },
    };
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const sent = JSON.parse(init!.body as string) as { cmd: string };
      if (sent.cmd === unreachable) throw new TypeError("fetch failed");
      return nodeOk(bodies[sent.cmd]!);
    });

    const harness = appWith(fetchImpl, { readGasLimit: DEFAULT_READ_GAS_LIMIT });
    const res = await post(harness.app, {
      cmds: [envelope(served), envelope(unreachable), envelope(failedCmd)],
    });

    expect(res.status).toBe(200);
    // Index 1 never reached a node → it contributes NO entry.
    expect(harness.slots()).toEqual([
      {
        slotId: "stoachain-primary",
        gasUsed: 47679,
        responseBytes: Buffer.byteLength(JSON.stringify(bodies[served]), "utf8"),
        ok: true,
      },
      {
        slotId: "stoachain-primary",
        // FAILED Pact result -> 0, never the reported figure. See the dedicated
        // test below: a failed /local reports the whole gas CEILING as consumed.
        gasUsed: 0,
        responseBytes: Buffer.byteLength(JSON.stringify(bodies[failedCmd]), "utf8"),
        ok: true,
      },
    ]);
  });

  it("rejects a failed command's gasConsumed at ITS OWN declared gasLimit, command by command", async () => {
    // The ceiling here is CALLER-chosen and lives inside each signed cmd, so it must be
    // read PER COMMAND and paired positionally. The two commands below get the SAME
    // `gasConsumed: 500` from the node and must be metered differently: 500 is an
    // honest burn under a 40,001 ceiling, and the pre-3.3.0 "charged the whole limit"
    // signature under a 500 ceiling. A constant, a swapped index or a dropped argument
    // all fail this.
    const cmdWithLimit = (gasLimit: number, nonce: string) =>
      JSON.stringify({ nonce, meta: { gasLimit, chainId: "0", sender: "" } });
    const roomy = cmdWithLimit(40001, "roomy");
    const tight = cmdWithLimit(500, "tight");
    const nodeBody = { gas: 40001, gasConsumed: 500, result: { status: "failure" } };
    const fetchImpl = vi.fn(async () => nodeOk(nodeBody));

    const harness = appWith(fetchImpl);
    const res = await post(harness.app, { cmds: [envelope(roomy), envelope(tight)] });

    expect(res.status).toBe(200);
    expect(harness.slots()!.map((s) => s.gasUsed)).toEqual([500, 0]);
  });

  it("meters a SUCCESSFUL command that used its whole declared gasLimit", async () => {
    // Failure-only rule: a success that spent its full budget is a real measurement.
    const cmd = JSON.stringify({ nonce: "s", meta: { gasLimit: 500, chainId: "0", sender: "" } });
    const fetchImpl = vi.fn(async () =>
      nodeOk({ gas: 1, gasConsumed: 500, result: { status: "success" } }),
    );
    const harness = appWith(fetchImpl);
    await post(harness.app, { cmds: [envelope(cmd)] });
    expect(harness.slots()!.map((s) => s.gasUsed)).toEqual([500]);
  });

  it("carries the node's HTTP status and a body snippet on an unparseable answer, and still attributes it", async () => {
    // The lane's own headline failure mode is a hash mismatch, which chainweb
    // answers as PLAIN TEXT `400 Validation failed: Hash Mismatch`. Collapsing
    // that to "non-JSON body" throws away the one diagnostic that identifies
    // the bug, and leaves it indistinguishable from a 502 proxy page.
    const fetchImpl = vi.fn(async (_u: string, init?: RequestInit) => {
      const sent = JSON.parse(init!.body as string) as { cmd: string };
      return sent.cmd === "0"
        ? new Response("Validation failed: Hash Mismatch, received abc but our hashing resulted in xyz", {
            status: 400,
            headers: { "content-type": "text/plain" },
          })
        : nodeOk({ gas: 7, result: { status: "success" } });
    });

    const harness = appWith(fetchImpl);
    const res = await post(harness.app, { cmds: [envelope("0"), envelope("1")] });
    const body = (await res.json()) as {
      results: Array<{ index: number; status?: number; error?: string; servedSlotId?: string }>;
      servedBy: Record<string, number>;
    };

    expect(body.results[0]!.error).toContain("Hash Mismatch");
    expect(body.results[0]!.status).toBe(400);
    // The node DID the work, so it is identifiable in the results, not only in
    // the servedBy tally — otherwise a node answering HTML to everything is
    // credited while being invisible per-index.
    expect(body.results[0]!.servedSlotId).toBe("stoachain-primary");
    // Attribution follows ARRIVAL: both commands reached a node.
    expect(Object.values(body.servedBy).reduce((a, b) => a + b, 0)).toBe(2);
    expect(harness.slots()).toHaveLength(2);
    expect(harness.slots()![0]).toMatchObject({ gasUsed: 0 });
  });

  it("marks a node 4xx/5xx as NOT ok for slot usage, so a sick slot shows up in the report", async () => {
    // `SlotUsageRow.ok` is the COUNT OF SUCCESSFUL READS reported to the hub.
    // Booking a 500 as ok flattens the one signal that would reveal a bad slot.
    const fetchImpl = vi.fn(async (_u: string, init?: RequestInit) => {
      const sent = JSON.parse(init!.body as string) as { cmd: string };
      return sent.cmd === "0"
        ? new Response(JSON.stringify({ error: "node is syncing" }), {
            status: 503,
            headers: { "content-type": "application/json" },
          })
        : nodeOk({ gas: 7, result: { status: "success" } });
    });

    const harness = appWith(fetchImpl);
    await post(harness.app, { cmds: [envelope("0"), envelope("1")] });

    expect(harness.slots()!.map((e) => e.ok)).toEqual([false, true]);
  });

  it("truncates a huge node answer rather than buffering it, and attributes the capped size", async () => {
    // Up to MAX_SIMULATE_CMDS bodies are held in memory at once, and the caller
    // controls how large each one is (`/local` costs no chain gas, so a Pact
    // expression returning a large payload is free to construct).
    const huge = "z".repeat(MAX_SIMULATE_RESPONSE_BYTES + 5_000);
    const fetchImpl = vi.fn(async () => nodeOk({ gas: 7, result: { status: "success", data: huge } }));

    const harness = appWith(fetchImpl);
    const res = await post(harness.app, { cmds: [envelope("0")] });
    const body = (await res.json()) as { results: Array<{ error?: string }> };

    expect(body.results[0]!.error).toContain("exceeded");
    expect(harness.slots()![0]!.responseBytes).toBeLessThanOrEqual(MAX_SIMULATE_RESPONSE_BYTES);
  });

  it("rejects a non-array sigs, naming the index like the other envelope checks", async () => {
    const fetchImpl = vi.fn(async () => nodeOk({ gas: 1 }));
    const bad = { ...envelope("1"), sigs: "oops" };
    const res = await post(appWith(fetchImpl).app, { cmds: [envelope("0"), bad] });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("cmds[1]");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("falls back to the default bound when maxConcurrency is not a usable number", async () => {
    // The dep is public and the obvious next step is Number(process.env.X),
    // which is NaN for any typo. Math.max(1, Math.min(NaN, n)) is NaN, and
    // Array.from({length: NaN}) is [] — zero runners, nothing dialled.
    const fetchImpl = vi.fn(async () => nodeOk({ gas: 1 }));
    const res = await post(
      appWith(fetchImpl, { maxConcurrency: Number("oops") }).app,
      { cmds: [envelope("0"), envelope("1")] },
    );

    expect(res.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("books ZERO gas for a FAILED simulation, so a deliberate abort cannot mint", async () => {
    // A failed Pact `/local` reports the entire gas CEILING as consumed, not the
    // trivial work a resolution error actually costs. `pyth/meter.ts`'s own
    // header records what that cost: ~33,000 Stoicism over-minted on chain
    // before the minter was paused, and a standing 464x mint-farming vector.
    //
    // This lane is strictly WORSE than the single read it mirrors, which is why
    // it gets its own test: `meta.gasLimit` lives INSIDE the caller's `cmd`,
    // which is forwarded byte-for-byte and never inspected, so the ceiling is
    // CALLER-chosen (the node accepts 100,000,000 on a /local) — and one gated
    // request carries up to MAX_SIMULATE_CMDS of them.
    const CEILING = 100_000_000;
    // The caller DECLARES that ceiling inside its own signed cmd — which is exactly the
    // point above, made literal: `gasLimitsForCmds` reads `meta.gasLimit` out of the
    // forwarded cmd and that figure (capped at the operator's, injected below) is the
    // only bound this lane has. The success at 47,679 sits far below it, so the three
    // assertions stay about the FAILED-vs-SUCCESS verdict, not about any clamp.
    const declaring = (nonce: string) =>
      JSON.stringify({ nonce, meta: { gasLimit: CEILING, chainId: "0", sender: "" } });
    const failedCmd = declaring("0");
    const abortedCmd = declaring("1");
    const okCmd = declaring("2");
    const failed = { gas: CEILING, result: { status: "failure" } };
    const aborted = { gas: CEILING, result: { status: "abort" } };
    const ok = { gas: 47_679, result: { status: "success" } };
    const bodies: Record<string, unknown> = {
      [failedCmd]: failed,
      [abortedCmd]: aborted,
      [okCmd]: ok,
    };
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const sent = JSON.parse(init!.body as string) as { cmd: string };
      return nodeOk(bodies[sent.cmd]!);
    });

    const harness = appWith(fetchImpl, { readGasLimit: CEILING });
    const res = await post(harness.app, {
      cmds: [envelope(failedCmd), envelope(abortedCmd), envelope(okCmd)],
    });

    expect(res.status).toBe(200);
    expect(harness.slots()?.map((s) => s.gasUsed)).toEqual([0, 0, 47_679]);
    // The failure is still RETURNED to the caller verbatim — it is useful
    // output, and suppressing it would hide a transaction that would abort.
    const body = (await res.json()) as { results: Array<{ response?: { gas?: number } }> };
    expect(body.results[0]?.response?.gas).toBe(CEILING);
  });

  it("books gasUsed 0 when the node body carries no numeric gas", async () => {
    // Pact can answer without a `gas` field; coercing `undefined` into the meter
    // would make the pondus arithmetic NaN and poison the whole report.
    const fetchImpl = vi.fn(async () => nodeOk({ result: { status: "success" } }));

    const harness = appWith(fetchImpl);
    await post(harness.app, { cmds: [envelope("0")] });

    expect(harness.slots()).toEqual([
      {
        slotId: "stoachain-primary",
        gasUsed: 0,
        responseBytes: Buffer.byteLength(
          JSON.stringify({ result: { status: "success" } }),
          "utf8",
        ),
        ok: true,
      },
    ]);
  });
});

describe("POST /stoachain/simulate-batch — the default concurrency", () => {
  it("bounds in-flight dials at DEFAULT_SIMULATE_CONCURRENCY when deps name no figure", async () => {
    // Regression guard on the shipped default: raising it to 200 would reproduce
    // exactly the unbounded fan-out the measurements rule out.
    let inFlight = 0;
    let peak = 0;
    const fetchImpl = vi.fn(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight -= 1;
      return nodeOk({ gas: 1, result: { status: "success" } });
    });

    const cmds = Array.from({ length: 60 }, (_, i) => envelope(String(i)));
    const res = await post(appWith(fetchImpl).app, { cmds });

    expect(res.status).toBe(200);
    expect(peak).toBe(DEFAULT_SIMULATE_CONCURRENCY);
  });
});

describe("POST /stoachain/simulate-batch — the metering ceiling is bounded by the OPERATOR", () => {
  /** The operator's own figure, injected so no test touches disk. Production
   * resolves it from `config.readGasLimit` exactly as `/stoachain/read` does. */
  const OPERATOR_CEILING = 42_000_000;

  /** A caller-signed cmd declaring `gasLimit`. The route forwards this STRING
   * byte-for-byte and only READS the figure out of it. */
  const cmdDeclaring = (gasLimit: number, nonce: string): string =>
    JSON.stringify({ nonce, meta: { gasLimit, chainId: "0", sender: "" } });

  /** What the meter would weigh this command at, from the gas the route attributed. */
  const weigh = (slot: { gasUsed: number; responseBytes: number }): number =>
    pondus({
      classBase: CLASS_BASE.read,
      gasUsed: slot.gasUsed,
      responseBytes: slot.responseBytes,
    });

  it("refuses a FAILED command's gasConsumed once it reaches the OPERATOR's ceiling, not merely the caller's", async () => {
    // THE HOLE THIS CLOSES. `meta.gasLimit` lives inside the caller's own signed
    // cmd, so before this bound the ONLY ceiling a failed result was judged
    // against was a number the caller chose — and this lane is gated, i.e. all of
    // its traffic is KEYED, the minting path, up to MAX_SIMULATE_CMDS per request.
    //
    // Both figures are SAFE INTEGERS on purpose: 999999999999999999 parses to 1e18
    // and a node echoing "the whole limit" would then compare EQUAL to the
    // declaration and be caught by the existing `>= declared` rejection, testing
    // nothing. REPORTED sits strictly BELOW DECLARED, so the old rejection cannot
    // fire and only the operator bound stands between it and the ledger.
    const DECLARED = 1_000_000_000_000;
    const REPORTED = 999_999_999_999;
    expect(Number.isSafeInteger(DECLARED)).toBe(true);
    expect(Number.isSafeInteger(REPORTED)).toBe(true);
    expect(REPORTED).toBeLessThan(DECLARED);
    expect(DECLARED).toBeGreaterThan(OPERATOR_CEILING);

    const body = { gas: DECLARED, gasConsumed: REPORTED, result: { status: "failure" } };
    const fetchImpl = vi.fn(async () => nodeOk(body));
    const harness = appWith(fetchImpl, { readGasLimit: OPERATOR_CEILING });

    const res = await post(harness.app, {
      cmds: [envelope(cmdDeclaring(DECLARED, "farm"))],
    });

    expect(res.status).toBe(200);
    const slot = harness.slots()![0]!;
    // min(1e12, 42,000,000) = 42,000,000, and 999,999,999,999 >= that — the
    // "node charged the whole limit" signature, refused on the failure branch.
    expect(slot.gasUsed).toBe(0);
    expect(slot.gasUsed).toBeLessThanOrEqual(OPERATOR_CEILING);

    // The pondus arithmetic, explicitly:
    //   unbounded (what the caller's own figure admitted):
    //     10 + sqrt(999,999,999,999)/2 + bytes/4096  ≈ 500,010.0  pondus
    //   bounded by the operator, worst case an honest burn can reach:
    //     10 + sqrt(42,000,000)/2      + bytes/4096  ≈   3,250.4  pondus
    //   actual, refused:
    //     10 + sqrt(0)/2              + bytes/4096  ≈      10.0  pondus
    const bytes = slot.responseBytes;
    const unbounded = 10 + Math.sqrt(REPORTED) / 2 + bytes / 4096;
    const operatorWorstCase = 10 + Math.sqrt(OPERATOR_CEILING) / 2 + bytes / 4096;
    expect(weigh(slot)).toBeCloseTo(10 + bytes / 4096, 6);
    expect(weigh(slot)).toBeLessThanOrEqual(operatorWorstCase);
    // The gap this test exercises: ~500,010 pondus for ONE failed command, times
    // up to 250 commands in a single request, against an honest read's ~10.8.
    expect(unbounded).toBeGreaterThan(500_000);
  });

  it("clamps a SUCCESSFUL command's absurd gasConsumed to the OPERATOR's ceiling", async () => {
    // `result.status: "success"` must not be a one-field bypass of the bound: a
    // success cannot be REJECTED the way a failure is (spending a whole budget and
    // still succeeding is a real measurement), so it is clamped instead. Without
    // the operator bound the clamp was to the caller's own 1e12 — no clamp at all.
    const DECLARED = 1_000_000_000_000;
    const REPORTED = 999_999_999_999;
    const fetchImpl = vi.fn(async () =>
      nodeOk({ gas: 1, gasConsumed: REPORTED, result: { status: "success" } }),
    );
    const harness = appWith(fetchImpl, { readGasLimit: OPERATOR_CEILING });

    await post(harness.app, { cmds: [envelope(cmdDeclaring(DECLARED, "ok"))] });

    const slot = harness.slots()![0]!;
    expect(slot.gasUsed).toBe(OPERATOR_CEILING);
    // 10 + sqrt(42,000,000)/2 + bytes/4096 ≈ 3,250.4 pondus, where the caller's
    // own ceiling would have booked 10 + sqrt(999,999,999,999)/2 ≈ 500,010.
    expect(weigh(slot)).toBeCloseTo(
      10 + Math.sqrt(OPERATOR_CEILING) / 2 + slot.responseBytes / 4096,
      6,
    );
  });

  it("leaves an honest small burn under a modest declared ceiling untouched", async () => {
    // REGRESSION LOCK on the deliberate direction of this rule: the bound may only
    // remove over-count. 500 gas burned under a 40,001 ceiling is honest work by
    // the operator's own hardware and must still be paid for in full — clamping or
    // zeroing it would confiscate exactly the work `gasConsumed` exists to credit.
    const fetchImpl = vi.fn(async () =>
      nodeOk({ gas: 40_001, gasConsumed: 500, result: { status: "failure" } }),
    );
    const harness = appWith(fetchImpl, { readGasLimit: OPERATOR_CEILING });

    await post(harness.app, { cmds: [envelope(cmdDeclaring(40_001, "honest"))] });

    const slot = harness.slots()![0]!;
    expect(slot.gasUsed).toBe(500);
    // 10 + sqrt(500)/2 + bytes/4096 ≈ 21.2 pondus — the scale of honest traffic,
    // unchanged by this bound, so pondus_version does not move.
    expect(weigh(slot)).toBeCloseTo(10 + Math.sqrt(500) / 2 + slot.responseBytes / 4096, 6);
  });

  it("judges each command in ONE request against its OWN min(declared, operator), positionally", async () => {
    // One request carries up to MAX_SIMULATE_CMDS ceilings, all caller-chosen and
    // all different. The two below are judged by DIFFERENT halves of the min():
    //   [0] tight  — its own 1,000,000 declaration is BELOW the operator's figure,
    //                so its own figure binds and a 5,000,000 burn is the
    //                "charged more than the limit" shape → refused.
    //   [1] greedy — its 1e12 declaration is ABOVE the operator's figure, so the
    //                operator's binds and the success is clamped to 42,000,000.
    // A CONSTANT ceiling (the operator's figure for everyone) books [0] at
    // 5,000,000; a SWAPPED index books [0] at 5,000,000 and [1] at 1,000,000; a
    // SINGLE SHARED ceiling cannot be both <= 5,000,000 (for [0]) and 42,000,000
    // (for [1]); the caller's own uncapped figure books [1] at 999,999,999,999.
    const tight = cmdDeclaring(1_000_000, "tight");
    const greedy = cmdDeclaring(1_000_000_000_000, "greedy");
    const bodies: Record<string, unknown> = {
      [tight]: { gas: 1, gasConsumed: 5_000_000, result: { status: "failure" } },
      [greedy]: { gas: 1, gasConsumed: 999_999_999_999, result: { status: "success" } },
    };
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const sent = JSON.parse(init!.body as string) as { cmd: string };
      return nodeOk(bodies[sent.cmd]!);
    });
    const harness = appWith(fetchImpl, { readGasLimit: OPERATOR_CEILING });

    const res = await post(harness.app, {
      cmds: [envelope(tight), envelope(greedy)],
    });

    expect(res.status).toBe(200);
    expect(harness.slots()!.map((s) => s.gasUsed)).toEqual([0, OPERATOR_CEILING]);
  });

  it("still meters a cmd with no parseable gasLimit as an UNKNOWN ceiling, not as the operator's", async () => {
    // `gasLimitsForCmds` yields 0 for a cmd carrying no `meta.gasLimit`, and 0 is
    // UNKNOWN — min(0, operator) must stay 0. Substituting the operator's figure
    // for the unknown would start BELIEVING a failed result on a command that
    // never declared anything, which is the trust direction this whole rule denies.
    const fetchImpl = vi.fn(async () =>
      nodeOk({ gas: 1, gasConsumed: 5, result: { status: "failure" } }),
    );
    const harness = appWith(fetchImpl, { readGasLimit: OPERATOR_CEILING });

    await post(harness.app, { cmds: [envelope("no-json-here")] });

    expect(harness.slots()!.map((s) => s.gasUsed)).toEqual([0]);
  });
});
