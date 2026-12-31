import { describe, it, expect, vi } from "vitest";
import {
  looksObservedAlreadyOnChain,
  looksPossiblyAlreadyOnChain,
  submitShardToTarget,
} from "./submitToTarget.js";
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
    expect(result.possiblyAlreadyOnChain).toBeUndefined();
    expect(result.failure).toContain("Hash Mismatch");
  });
});

/**
 * Risk R1 of `docs/work/chainweb-330-adoption/design.md`, split by EVIDENCE
 * STRENGTH after review.
 *
 * `alreadyOnChain` is not advisory: `BatchFiller` answers it with `markMined`,
 * which DELETEs the row and the signed command. So the two verdicts are tested
 * separately — the OBSERVED wording may destroy a row, a GUESSED one may only
 * stop the offering (design D6: a string match is paired with the HTTP status).
 */
describe("already-on-chain detection across reworded node texts", () => {
  const target = { id: "node-a", url: "https://a" };

  function nodeSays(text: string, status = 400): FetchImpl {
    return (async () => new Response(text, { status })) as unknown as FetchImpl;
  }

  it("sets alreadyOnChain — and NOT possibly — for the one OBSERVED wording on a 4xx", async () => {
    // v3.5.2's fix, locked. This is the only verdict strong enough for the filler
    // to delete the row, and it is reserved for the wording a real node actually
    // produced in the 2026-12-28 incident.
    const result = await submitShardToTarget(
      target,
      [{ cmd: "x" }],
      0,
      nodeSays('{"error":"Validation failed: Transaction already exists on chain"}'),
    );

    expect(result.alreadyOnChain).toBe(true);
    expect(result.possiblyAlreadyOnChain).toBeUndefined();
    expect(result.retryable).toBe(false);
  });

  // One case per entry in POSSIBLY_ALREADY_ON_CHAIN_PATTERNS. These wordings have
  // never been seen from a node; a wrong guess on the `alreadyOnChain` path costs
  // the transaction PERMANENTLY and silently, so a guess may only ever produce the
  // weaker verdict, which leaves the row queued.
  it.each([
    ["a shortened reword", "Validation failed: transaction is already on chain"],
    ["the mempool-member wording", "Validation failed: transaction is already in a block"],
    ["a mined-framed reword", "Validation failed: transaction has already been mined"],
  ])("sets only possiblyAlreadyOnChain for %s", async (_label, body) => {
    const result = await submitShardToTarget(target, [{ cmd: "x" }], 0, nodeSays(body));

    expect(result.possiblyAlreadyOnChain).toBe(true);
    expect(result.alreadyOnChain).toBeUndefined();
    expect(result.retryable).toBe(false);
  });

  it("never marks an undelivered leg mined when the node is describing its OWN MEMPOOL", async () => {
    // THE LOSS THIS PREVENTS. A requeued leg can be re-offered to the node that
    // still holds it: when the "prefer a different target" pool is empty the filler
    // falls back to every eligible target, the prior one included. That node answers
    // 400 "duplicate transaction (already in mempool)". Chainweb's pending map is in
    // MEMORY — a mempool duplicate is emphatically not a chain duplicate — so
    // `alreadyOnChain` here would DELETE the row and the signed command of a leg that
    // was never delivered, and tell the caller it mined. Unrecoverable.
    const result = await submitShardToTarget(
      target,
      [{ cmd: "x" }],
      0,
      nodeSays('{"error":"Validation failed: duplicate transaction (already in mempool)"}'),
    );

    expect(result.alreadyOnChain).toBeUndefined();
    expect(result.possiblyAlreadyOnChain).toBeUndefined();
    // Deterministic refusal: stop offering, keep the row. The hourly prune retries it.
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
    expect(result.possiblyAlreadyOnChain).toBeFalsy();
    expect(result.retryable).toBe(false);
    expect(result.status).toBe(400);
  });

  it("sets NEITHER flag on a 500 whose body carries the OBSERVED wording", async () => {
    // A 500 is "a real node problem" by their item 6 — the bytes were not reliably
    // adjudicated, whatever prose came back with it. Reading a mined verdict out of
    // a body the status already disowns would delete a row on the strength of an
    // error page. The flag is paired with the status or it is not set.
    const result = await submitShardToTarget(
      target,
      [{ cmd: "x" }],
      0,
      nodeSays("Transaction already exists on chain", 500),
    );

    expect(result.alreadyOnChain).toBeUndefined();
    expect(result.possiblyAlreadyOnChain).toBeUndefined();
    expect(result.retryable).toBe(true);
    expect(result.status).toBe(500);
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

  it("classifies a transport throw as retryable with no status and no verdict", async () => {
    // Nothing was adjudicated: the node never saw the bytes, so a later tick is
    // the right answer. `status` stays absent rather than being invented, and
    // neither already-on-chain verdict may be invented either.
    const fetchImpl = (async () => {
      throw new TypeError("network down");
    }) as unknown as FetchImpl;

    const result = await submitShardToTarget(target, [{ cmd: "x" }], 0, fetchImpl);

    expect(result.retryable).toBe(true);
    expect(result.status).toBeUndefined();
    expect(result.alreadyOnChain).toBeUndefined();
    expect(result.possiblyAlreadyOnChain).toBeUndefined();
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

describe("looksObservedAlreadyOnChain", () => {
  // The one wording a real node has produced. This predicate is the ONLY input to
  // a verdict that destroys a row, so it stays exactly as narrow as the evidence.
  it("matches the chainweb 3.2.1 phrase from the 2026-12-28 incident", () => {
    expect(looksObservedAlreadyOnChain("Validation failed: Transaction already exists on chain")).toBe(
      true,
    );
  });

  it.each([
    ["a shortened reword", "transaction is already on chain"],
    ["the mempool-member wording", "transaction is already in a block"],
    ["a mined-framed reword", "transaction has already been mined"],
    ["a node's own mempool duplicate", "duplicate transaction (already in mempool)"],
    ["a hash mismatch", "Validation failed: Hash Mismatch"],
    ["an empty body", ""],
  ])("does not match %s", (_label, text) => {
    expect(looksObservedAlreadyOnChain(text)).toBe(false);
  });
});

describe("looksPossiblyAlreadyOnChain", () => {
  // The guessed set is greppable in ONE place; these cases are what stop it from
  // being quietly narrowed back to a single phrase (R1) — or widened into the
  // destructive verdict.
  it.each([
    "transaction is already on chain",
    "transaction is already in a block",
    "transaction has already been mined",
  ])("matches %s", (text) => {
    expect(looksPossiblyAlreadyOnChain(text)).toBe(true);
  });

  it.each([
    ["an empty body", ""],
    ["a hash mismatch", "Validation failed: Hash Mismatch"],
    ["an expired transaction", "Validation failed: TxExpired"],
    ["insufficient gas", "Validation failed: Insufficient funds for gas"],
    ["a mempool rejection", "Transaction rejected: mempool is full"],
    ["a node's own mempool duplicate", "duplicate transaction (already in mempool)"],
    ["a bare duplicate", "Validation failed: duplicate transaction"],
  ])("does not match %s", (_label, text) => {
    // Even the weaker verdict must refuse every ordinary rejection: it exhausts the
    // item's strikes, so a false positive stops the offering for an hour. And
    // "duplicate" is what a node says about its OWN MEMPOOL, not about the chain —
    // it is not a reworded "already on chain" and is not guessed at here.
    expect(looksPossiblyAlreadyOnChain(text)).toBe(false);
  });
});
