import { describe, it, expect, vi } from "vitest";
import { looksAlreadyOnChain, submitShardToTarget } from "./submitToTarget.js";
import type { FetchImpl } from "../dial/index.js";

const TARGET = { id: "target-1", url: "https://t1.example" };

function nodeOk(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("submitShardToTarget", () => {
  it("returns {accepted: N, keys} when the target answers 2xx with a matching-length requestKeys array", async () => {
    const cmds = [{ cmd: "a" }, { cmd: "b" }];
    const fetchImpl = vi.fn(async () => nodeOk({ requestKeys: ["rk-0", "rk-1"] }));

    const result = await submitShardToTarget(TARGET, cmds, 0, fetchImpl as never);

    expect(result).toEqual({ accepted: 2, keys: ["rk-0", "rk-1"] });
  });

  it("returns {accepted: 0, keys: null, failure} when the target answers non-2xx", async () => {
    const cmds = [{ cmd: "a" }];
    const fetchImpl = vi.fn(async () => nodeOk({ error: "nope" }, 500));

    const result = await submitShardToTarget(TARGET, cmds, 0, fetchImpl as never);

    expect(result.accepted).toBe(0);
    expect(result.keys).toBeNull();
    expect(result.failure).toBeTruthy();
    expect(result.failure).toContain("500");
  });

  it("returns {accepted: 0, keys: null, failure} when the fetch itself rejects", async () => {
    const cmds = [{ cmd: "a" }];
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("network down");
    });

    const result = await submitShardToTarget(TARGET, cmds, 0, fetchImpl as never);

    expect(result.accepted).toBe(0);
    expect(result.keys).toBeNull();
    expect(result.failure).toBe("network down");
  });

  it('returns {accepted: 0, keys: null, failure: "invalid response shape"} when a 2xx body is malformed or wrong-length', async () => {
    const cmds = [{ cmd: "a" }, { cmd: "b" }];
    // Wrong length: 1 key for 2 cmds.
    const fetchImpl = vi.fn(async () => nodeOk({ requestKeys: ["rk-0"] }));

    const result = await submitShardToTarget(TARGET, cmds, 0, fetchImpl as never);

    expect(result).toEqual({
      accepted: 0,
      keys: null,
      failure: "invalid response shape",
    });
  });
});

/**
 * Regression for the 2026-12-28 StoaChain node incident.
 *
 * A leg already mined was re-offered forever: the node answered
 * "Transaction already exists on chain", which this function reported as a
 * generic `failure`, so `BatchFiller` struck the target, requeued the leg and
 * tried again — 3 attempts 15 s apart, every hour, indefinitely. The node
 * operator measured exactly that signature.
 *
 * "Already on chain" is the GOAL, not an error. It must be reported as such so
 * the filler can mark the item mined and stop.
 */
describe("a node reporting the transaction is already on chain", () => {
  const target = { id: "node-a", url: "https://a" };

  it("reports alreadyOnChain so the caller can stop, instead of a generic failure", async () => {
    const fetchImpl = (async () =>
      new Response('{"error":"Validation failed: Transaction already exists on chain"}', {
        status: 400,
      })) as unknown as FetchImpl;

    const result = await submitShardToTarget(target, [{ cmd: "x" }], 0, fetchImpl);

    expect(result.alreadyOnChain).toBe(true);
    expect(result.accepted).toBe(0);
  });

  it("does NOT set alreadyOnChain for an unrelated node error", async () => {
    const fetchImpl = (async () =>
      new Response('{"error":"Validation failed: Hash Mismatch"}', {
        status: 400,
      })) as unknown as FetchImpl;

    const result = await submitShardToTarget(target, [{ cmd: "x" }], 0, fetchImpl);

    expect(result.alreadyOnChain).toBeUndefined();
    expect(result.failure).toContain("Hash Mismatch");
  });
});

/**
 * Risk R1 of `docs/work/chainweb-330-adoption/design.md`.
 *
 * v3.5.2's fix for the 2026-12-28 incident hangs off ONE exact substring,
 * "already exists on chain". Chainweb v3.3.0-stoa1 reworded error texts. If the
 * wording moved, that fix is INERT — we resume re-offering mined transactions
 * forever and nothing in our logs says so. These cases lock the documented
 * pattern SET (design D6: never match on a single error string again) and the
 * status-derived retry classification that backs it up.
 */
describe("already-on-chain detection across reworded node texts", () => {
  const target = { id: "node-a", url: "https://a" };

  function nodeSays(text: string, status = 400): FetchImpl {
    return (async () => new Response(text, { status })) as unknown as FetchImpl;
  }

  // One case per entry in ALREADY_ON_CHAIN_PATTERNS. A reworded node must not
  // silently fall through to "generic delivery failure", which is what the node
  // operator measured as an hourly re-offer loop.
  it.each([
    ["the legacy 3.2.1 wording", "Validation failed: Transaction already exists on chain"],
    ["a shortened reword", "Validation failed: transaction is already on chain"],
    ["the mempool wording", "Validation failed: transaction is already in a block"],
    ["a duplicate-framed reword", "Validation failed: duplicate transaction"],
    ["a mined-framed reword", "Validation failed: transaction has already been mined"],
  ])("detects %s", async (_label, body) => {
    const result = await submitShardToTarget(target, [{ cmd: "x" }], 0, nodeSays(body));

    expect(result.alreadyOnChain).toBe(true);
    expect(result.retryable).toBe(false);
  });

  it("matches regardless of case and when embedded in a longer validation message", async () => {
    // The phrase arrives inside the node's own prose, not alone, and 3.3.0-stoa1
    // changed capitalisation along with the wording. An anchored or
    // case-sensitive regex would read as "unknown rejection" and re-offer.
    const body =
      '{"error":"Command 0 of 3 failed validation: ALREADY EXISTS ON CHAIN (hash abc123); no commands were enqueued"}';

    const result = await submitShardToTarget(target, [{ cmd: "x" }], 0, nodeSays(body));

    expect(result.alreadyOnChain).toBe(true);
  });

  it("classifies a 4xx matching NO pattern as NOT retryable, so an unrecognised rejection cannot loop forever", async () => {
    // THE safety net. String matching is a known weakness: a wording we never
    // guessed WILL eventually arrive. The cost of a missed match must be "we
    // stop and report", never "we re-offer every hour until the node dies" —
    // 4xx is deterministic, the same bytes will be refused again.
    const result = await submitShardToTarget(
      target,
      [{ cmd: "x" }],
      0,
      nodeSays('{"error":"Validation failed: Hash Mismatch"}'),
    );

    expect(result.alreadyOnChain).toBeFalsy();
    expect(result.retryable).toBe(false);
    expect(result.status).toBe(400);
  });

  it("classifies a 500 as retryable and not already-on-chain", async () => {
    // Their item 6: rejections moved to 400, so "a 500 now means a real node
    // problem" — transient. Treating it as deterministic would silently drop a
    // leg that a later tick would have delivered.
    const result = await submitShardToTarget(
      target,
      [{ cmd: "x" }],
      0,
      nodeSays("upstream failure", 500),
    );

    expect(result.retryable).toBe(true);
    expect(result.alreadyOnChain).toBeFalsy();
    expect(result.status).toBe(500);
  });

  it("classifies a transport throw as retryable with no status", async () => {
    // Nothing was adjudicated: the node never saw the bytes, so a later tick is
    // the right answer. `status` stays absent rather than being invented.
    const fetchImpl = (async () => {
      throw new TypeError("network down");
    }) as unknown as FetchImpl;

    const result = await submitShardToTarget(target, [{ cmd: "x" }], 0, fetchImpl);

    expect(result.retryable).toBe(true);
    expect(result.status).toBeUndefined();
    expect(result.failure).toBe("network down");
  });

  it("classifies a dial timeout as retryable", async () => {
    // `AbortSignal.timeout` rejects with a TimeoutError DOMException, not an
    // Error subclass we construct — it must land on the same retryable branch.
    const fetchImpl = (async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }) as unknown as FetchImpl;

    const result = await submitShardToTarget(target, [{ cmd: "x" }], 0, fetchImpl);

    expect(result.retryable).toBe(true);
  });
});

describe("looksAlreadyOnChain", () => {
  // The pattern set is greppable in ONE place; these cases are what stop it from
  // being quietly narrowed back to a single phrase (R1).
  it.each([
    "Transaction already exists on chain",
    "transaction is already on chain",
    "transaction is already in a block",
    "duplicate transaction",
    "transaction has already been mined",
  ])("matches %s", (text) => {
    expect(looksAlreadyOnChain(text)).toBe(true);
  });

  it.each([
    ["an empty body", ""],
    ["a hash mismatch", "Validation failed: Hash Mismatch"],
    ["an expired transaction", "Validation failed: TxExpired"],
    ["insufficient gas", "Validation failed: Insufficient funds for gas"],
    ["a mempool rejection", "Transaction rejected: mempool is full"],
  ])("does not match %s", (_label, text) => {
    // A false positive marks an UNDELIVERED leg as mined and drops it silently,
    // which is worse than a retry. The set must stay narrow enough to refuse
    // every ordinary rejection.
    expect(looksAlreadyOnChain(text)).toBe(false);
  });
});
