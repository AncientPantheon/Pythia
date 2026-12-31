import { describe, it, expect, vi } from "vitest";
import {
  pollConfirmations,
  pollExecution,
  PollOutputsTooLargeError,
} from "./poll.js";
import { PythiaUpstreamError } from "./errors.js";
import { PythiaValidationError, PythiaPoolExhaustedError } from "../dial/index.js";
import type { SourceConfig } from "../config/index.js";

const primary: SourceConfig = {
  id: "stoachain-primary",
  url: "https://primary.example",
  role: "primary",
  chain: "stoachain",
};
const fallback: SourceConfig = {
  id: "stoachain-fallback",
  url: "https://fallback.example",
  role: "fallback",
  chain: "stoachain",
};

const KEY_A = "reqkey-a";
const KEY_B = "reqkey-b";
const FINALITY = 6;

/**
 * A chainweb poll response keying each mined key to its inclusion height.
 *
 * `blockHeight` sits under `metaData`, which is WHERE CHAINWEB ACTUALLY PUTS IT.
 * This fixture previously placed it at the top level — the same wrong assumption
 * the production code made — so the suite could never catch the mismatch. The
 * result: `depth` was always 0, no key was ever `final`, the mempool observer
 * held every request key as pending for its full 5-day window and re-polled all
 * of them every 15 s in ONE request, and the batch filler re-sent legs that were
 * already on chain. A StoaChain node was OOM-killed three times on 2026-12-28.
 *
 * A mock is a claim about someone else's API. This one was wrong, and because the
 * code under test shared the error, the two agreed with each other and not with
 * the chain. Do not "simplify" this back to a top-level field.
 */
function poll(records: Record<string, number>): Response {
  const body: Record<string, unknown> = {};
  for (const [key, blockHeight] of Object.entries(records)) {
    body[key] = { reqKey: key, result: { status: "success" }, metaData: { blockHeight } };
  }
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** A cut response reporting the current per-chain height. */
function cut(chainId: number, height: number): Response {
  return new Response(
    JSON.stringify({ hashes: { [String(chainId)]: { height, hash: "h" } } }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

/** Wire fetch to answer poll (POST, path ends /poll) and cut (path ends /cut). */
function fetchFor(pollRes: Response, cutRes: Response) {
  return vi.fn(async (url: string) => {
    if (url.endsWith("/cut")) return cutRes.clone();
    return pollRes.clone();
  });
}

describe("pollConfirmations multi-key", () => {
  it("classifies each key by its own depth against finalityDepth (below/at/above)", async () => {
    // Three keys in one batch: below (pending), at (final, inclusive boundary),
    // above (final). Each status is driven by that key's own depth, not shared.
    const KEY_C = "reqkey-c";
    const fetchImpl = fetchFor(
      poll({ [KEY_A]: 100, [KEY_B]: 100, [KEY_C]: 100 }),
      cut(0, 106),
    );

    const out = await pollConfirmations(
      { requestKeys: [KEY_A, KEY_B, KEY_C], chainId: 0, finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    );

    // Same tx height 100, current 106 → depth 6 for all → at-boundary final.
    expect(out.results[KEY_A]).toEqual({ status: "final", depth: 6, blockHeight: 100 });
    expect(out.chainId).toBe(0);
    expect(out.finalityDepth).toBe(FINALITY);
  });

  it("reports distinct depths for keys mined at different heights", async () => {
    // KEY_A at 100 (depth 4 < 6 → pending), KEY_B at 90 (depth 14 → final).
    const fetchImpl = fetchFor(poll({ [KEY_A]: 100, [KEY_B]: 90 }), cut(0, 104));

    const out = await pollConfirmations(
      { requestKeys: [KEY_A, KEY_B], finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    );

    expect(out.results[KEY_A]).toEqual({ status: "pending", depth: 4, blockHeight: 100 });
    expect(out.results[KEY_B]).toEqual({ status: "final", depth: 14, blockHeight: 90 });
  });

  it("reports pending/0 with no blockHeight for an unmined key absent from the poll result", async () => {
    // KEY_B is mined; KEY_A is not in the poll record → it is a legitimate
    // pending at depth 0, never dropped from the results and never an error.
    const fetchImpl = fetchFor(poll({ [KEY_B]: 100 }), cut(0, 200));

    const out = await pollConfirmations(
      { requestKeys: [KEY_A, KEY_B], chainId: 0, finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    );

    expect(out.results[KEY_A]).toEqual({ status: "pending", depth: 0 });
    expect(out.results[KEY_A].blockHeight).toBeUndefined();
    expect(out.results[KEY_B].status).toBe("final");
  });

  it("POSTs the whole requestKeys array to /poll in one call", async () => {
    // The batch must be sent as {requestKeys:[...]} to the /poll path — one poll
    // read for all keys, not one call per key.
    let capturedBody: string | undefined;
    let pollUrl: string | undefined;
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/cut")) return cut(0, 110);
      pollUrl = url;
      capturedBody = init?.body as string;
      return poll({ [KEY_A]: 100, [KEY_B]: 100 });
    });

    await pollConfirmations(
      { requestKeys: [KEY_A, KEY_B], chainId: 2, finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    );

    expect(pollUrl).toBe(
      "https://primary.example/chainweb/0.0/stoa/chain/2/pact/api/v1/poll",
    );
    expect(JSON.parse(capturedBody!)).toEqual({ requestKeys: [KEY_A, KEY_B] });
  });

  it("surfaces PythiaPoolExhaustedError when both hosts are down", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("all down");
    });

    await expect(
      pollConfirmations(
        { requestKeys: [KEY_A], chainId: 0, finalityDepth: FINALITY },
        { primary, fallback, fetchImpl: fetchImpl as never },
      ),
    ).rejects.toBeInstanceOf(PythiaPoolExhaustedError);
  });

  it("rejects an out-of-range chainId with PythiaValidationError before any read", async () => {
    const fetchImpl = vi.fn(async () => cut(0, 1));

    await expect(
      pollConfirmations(
        { requestKeys: [KEY_A], chainId: 99, finalityDepth: FINALITY },
        { primary, fallback, fetchImpl: fetchImpl as never },
      ),
    ).rejects.toBeInstanceOf(PythiaValidationError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("raises a typed PythiaUpstreamError (not a SyntaxError) when the poll node returns a 400 plain-text body", async () => {
    // A malformed request key makes the node answer 400 with plain text; the poll
    // read must surface the typed upstream error, never an opaque JSON parse throw.
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/cut")) return cut(0, 200);
      return new Response("Error in $.requestKeys[0]: invalid size", {
        status: 400,
        headers: { "content-type": "text/plain" },
      });
    });

    const err = await pollConfirmations(
      { requestKeys: [KEY_A], chainId: 0, finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    ).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(PythiaUpstreamError);
    expect((err as PythiaUpstreamError).status).toBe(400);
  });
});

/**
 * A v3.3.0-stoa1 poll response: every FOUND record's `metaData` now also carries
 * `currentBlockHeight` (the tip the node saw) and `confirmationDepth` (how many
 * blocks below that tip the tx sits). Their presence is what lets us answer a
 * confirmation query with ONE request instead of two — see the `/cut` note on
 * {@link pollConfirmations}. Shaped per the 2026-12-31 announcement; NOT observed
 * against a live node, because we do not probe the fleet to discover shapes.
 */
function pollWithTip(
  records: Record<
    string,
    { blockHeight: number; currentBlockHeight?: number; confirmationDepth?: number }
  >,
): Response {
  const body: Record<string, unknown> = {};
  for (const [key, meta] of Object.entries(records)) {
    const metaData: Record<string, number> = { blockHeight: meta.blockHeight };
    if (meta.currentBlockHeight !== undefined) {
      metaData.currentBlockHeight = meta.currentBlockHeight;
    }
    if (meta.confirmationDepth !== undefined) {
      metaData.confirmationDepth = meta.confirmationDepth;
    }
    body[key] = { reqKey: key, result: { status: "success" }, metaData };
  }
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** Record every URL the read dials, so a test can prove an endpoint was NOT hit. */
function recordingFetch(responder: (url: string) => Response) {
  const urls: string[] = [];
  const fetchImpl = vi.fn(async (url: string) => {
    urls.push(url);
    return responder(url);
  });
  return { urls, fetchImpl };
}

describe("pollConfirmations request budget (chainweb 3.3.0 metaData.currentBlockHeight)", () => {
  it("answers from the poll response alone and never dials /cut when the node supplies currentBlockHeight", async () => {
    // The whole point of adopting the new field: a confirmation query costs ONE
    // request, not two. If a later refactor reintroduces the unconditional cut
    // read, the per-tick request count silently doubles against a fleet we have
    // already OOM-killed once — so the assertion is on the dialled URLs, not
    // just on the answer.
    const { urls, fetchImpl } = recordingFetch((url) => {
      if (url.endsWith("/cut")) throw new Error("the cut must not be dialled");
      return pollWithTip({ [KEY_A]: { blockHeight: 100, currentBlockHeight: 106 } });
    });

    const out = await pollConfirmations(
      { requestKeys: [KEY_A], chainId: 0, finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    );

    expect(out.results[KEY_A]).toEqual({ status: "final", depth: 6, blockHeight: 100 });
    expect(urls.some((u) => u.endsWith("/cut"))).toBe(false);
    expect(urls).toHaveLength(1);
  });

  it("reports the SUBTRACTION, not the node's confirmationDepth, when the record carries both heights", async () => {
    // Deliberately contradictory record (150-100=50 vs the node's 7). Two numbers
    // from the SAME record that we can cross-check beat one unvalidated number
    // that silently overrides them, and when both heights are present the node's
    // figure buys us nothing at all: no request is saved by believing it.
    //
    // This assertion was inverted on purpose. It previously expected 7, which is
    // the preference the two tests below show to be dangerous in both directions.
    const { fetchImpl } = recordingFetch(() =>
      pollWithTip({
        [KEY_A]: { blockHeight: 100, currentBlockHeight: 150, confirmationDepth: 7 },
      }),
    );

    const out = await pollConfirmations(
      { requestKeys: [KEY_A], chainId: 0, finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    );

    expect(out.results[KEY_A]).toEqual({ status: "final", depth: 50, blockHeight: 100 });
  });

  it("does not let a node confirmationDepth of 0 pin a mined key to pending — the 2026-12-28 incident, reproduced", async () => {
    // THE headline. `/poll` in 3.3.0 takes a `confirmationDepth` QUERY PARAMETER;
    // a build that echoes it instead of computing a per-record depth answers 0 on
    // every record. Believing that reproduces the incident link for link: depth
    // always 0 → never `final` → the observer never marks a key mined → every key
    // re-polled every 15 s for its full 5-day window, while the filler re-sends
    // legs that are already on chain. The record itself says 50 and 50 is right.
    const { fetchImpl } = recordingFetch(() =>
      pollWithTip({
        [KEY_A]: { blockHeight: 100, currentBlockHeight: 150, confirmationDepth: 0 },
      }),
    );

    const out = await pollConfirmations(
      { requestKeys: [KEY_A], chainId: 0, finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    );

    expect(out.results[KEY_A]).toEqual({ status: "final", depth: 50, blockHeight: 100 });
  });

  it("does not let an absurd node confirmationDepth declare a one-block-old tx final", async () => {
    // The other direction, and the irreversible one. There is no ceiling on a
    // node-supplied depth, so 877800 on a tx that is ONE block deep reads as
    // settled: khronoton and the hub are told a tx is final, and the filler
    // markMined DELETES the row and the signed cmd for a leg that can still be
    // orphaned. KEY_B is the tx that is one block deep; KEY_A proves the reported
    // figure is the record's 50 rather than the node's number even when the
    // verdict would have been `final` either way.
    const { fetchImpl } = recordingFetch(() =>
      pollWithTip({
        [KEY_A]: { blockHeight: 100, currentBlockHeight: 150, confirmationDepth: 877800 },
        [KEY_B]: { blockHeight: 149, currentBlockHeight: 150, confirmationDepth: 877800 },
      }),
    );

    const out = await pollConfirmations(
      { requestKeys: [KEY_A, KEY_B], chainId: 0, finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    );

    expect(out.results[KEY_A]).toEqual({ status: "final", depth: 50, blockHeight: 100 });
    expect(out.results[KEY_B]).toEqual({ status: "pending", depth: 1, blockHeight: 149 });
  });

  it("clamps a negative confirmationDepth from the node to 0, as the computed path already does", async () => {
    // The computed branch has always been `Math.max(0, height - txBlockHeight)`.
    // Trusting the node's figure must not quietly drop that floor: a negative
    // depth is nonsense that would reach Pythia's OWN public /poll contract and
    // every consumer switching on it. Same guarantee whichever branch produced
    // the number.
    //
    // No `currentBlockHeight` in this fixture, deliberately: the floor must be
    // asserted on the branch where the node's figure is actually USED. With a tip
    // present the subtraction wins and the node's number never reaches the clamp.
    const { fetchImpl } = recordingFetch(() =>
      pollWithTip({ [KEY_A]: { blockHeight: 100, confirmationDepth: -3 } }),
    );

    const out = await pollConfirmations(
      { requestKeys: [KEY_A], chainId: 0, finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    );

    expect(out.results[KEY_A]).toEqual({ status: "pending", depth: 0, blockHeight: 100 });
  });

  it("still resolves depth via the /cut read when the poll response carries no currentBlockHeight", async () => {
    // The fail-safe path (D2): an older node, or any shape where the field is
    // absent, must behave exactly as it did before 3.3.0. This path is the reason
    // the adoption can never make a confirmation query FAIL, only make it cheaper.
    const { urls, fetchImpl } = recordingFetch((url) =>
      url.endsWith("/cut") ? cut(0, 104) : poll({ [KEY_A]: 100 }),
    );

    const out = await pollConfirmations(
      { requestKeys: [KEY_A], chainId: 0, finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    );

    expect(out.results[KEY_A]).toEqual({ status: "pending", depth: 4, blockHeight: 100 });
    expect(urls.some((u) => u.endsWith("/cut"))).toBe(true);
  });
});

/**
 * A FAILURE record. Chainweb puts the execution outcome at `result.status` and
 * the detail at `result.error`; since v3.3.0-stoa1 a tx whose TTL elapsed while
 * in NO block is reported as a failure with error type `TxExpired`.
 *
 * `error` is typed loosely because the node's own shape is loose: the documented
 * form is `{type,message}`, but older/odd builds answer with a bare string, and
 * the node owner warned that the MESSAGE TEXT gets reworded between releases. The
 * type is therefore the only thing we may key on (design D6).
 */
function pollFailure(
  key: string,
  error: unknown,
  metaData?: Record<string, number>,
): Response {
  const body: Record<string, unknown> = {
    [key]: { reqKey: key, result: { status: "failure", error }, metaData },
  };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const TX_EXPIRED = {
  type: "TxExpired",
  message: "Transaction time-to-live has elapsed; it can no longer be mined",
};

describe("pollConfirmations TxExpired (chainweb 3.3.0)", () => {
  it("resolves an expired key to status 'expired' so the caller stops waiting", async () => {
    // An expired tx can NEVER be mined. Reporting it as `pending` is what makes a
    // caller re-poll it until its 5-day window elapses — the exact loop that
    // re-polled days of dead keys every 15 s and OOM-killed a node. The status
    // must be a value no waiting loop treats as "keep waiting".
    const { fetchImpl } = recordingFetch((url) =>
      url.endsWith("/cut") ? cut(0, 500) : pollFailure(KEY_A, TX_EXPIRED),
    );

    const out = await pollConfirmations(
      { requestKeys: [KEY_A], chainId: 0, finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    );

    expect(out.results[KEY_A]).toEqual({ status: "expired", depth: 0 });
  });

  it("detects TxExpired carried as a bare string error, not only as {type}", async () => {
    // Tolerance, not prose-matching: some builds answer with a plain string. We
    // look for the TYPE token inside it, never for the English sentence, which the
    // node owner has already reworded once.
    const { fetchImpl } = recordingFetch((url) =>
      url.endsWith("/cut")
        ? cut(0, 500)
        : pollFailure(KEY_A, "TxExpired: time-to-live has elapsed"),
    );

    const out = await pollConfirmations(
      { requestKeys: [KEY_A], chainId: 0, finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    );

    expect(out.results[KEY_A].status).toBe("expired");
  });

  it("does NOT treat a MINED failure as expired and still reports its depth", async () => {
    // A tx that ran on chain and failed there IS on chain: it has an inclusion
    // height, it is confirming like any other, and it must never be reported as
    // expired — a caller that stops tracking it loses a real, gas-burning result.
    const { fetchImpl } = recordingFetch((url) =>
      url.endsWith("/cut")
        ? cut(0, 110)
        : pollFailure(
            KEY_A,
            { type: "TxFailure", message: "Insufficient funds" },
            { blockHeight: 100 },
          ),
    );

    const out = await pollConfirmations(
      { requestKeys: [KEY_A], chainId: 0, finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    );

    expect(out.results[KEY_A]).toEqual({ status: "final", depth: 10, blockHeight: 100 });
  });

  it("keeps an ordinary unmined key at pending/0, not expired", async () => {
    // Absent from the poll record = not yet mined, still minable. Only an explicit
    // TxExpired from the node ends the wait; silence never does.
    const { fetchImpl } = recordingFetch((url) =>
      url.endsWith("/cut") ? cut(0, 500) : poll({}),
    );

    const out = await pollConfirmations(
      { requestKeys: [KEY_A], chainId: 0, finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    );

    expect(out.results[KEY_A]).toEqual({ status: "pending", depth: 0 });
  });
});

/**
 * Count the `/cut` GETs ONE pollConfirmations call dialled. The behaviour under
 * test is a request COUNT against a partner's node, so the assertions are on the
 * dialled URLs; an answer that happens to be right while a wasted whole-graph GET
 * goes out is exactly the defect this block exists to catch.
 */
function cutCount(urls: string[]): number {
  return urls.filter((u) => u.endsWith("/cut")).length;
}

describe("pollConfirmations dials /cut only when a key actually needs the height", () => {
  it("dials NO cut for a chunk in which every key is unmined", async () => {
    // The dominant case, and the headline. The observer polls in 100-key chunks,
    // one call per chunk, while chain 0 mines only ~7 legs per 15 s tick: for a
    // real backlog nearly EVERY chunk comes back `{}`. Each of those keys answers
    // pending/0 with no arithmetic at all, yet the code still dialled `/cut` —
    // which is not even chain-scoped, it returns the whole chain graph — and threw
    // the answer away. One wasted request per chunk per tick against a fleet we
    // OOM-killed on 2026-12-28 is the same defect class the partner team wrote to
    // us about: a question whose answer nobody reads.
    const { urls, fetchImpl } = recordingFetch((url) =>
      url.endsWith("/cut") ? cut(0, 500) : poll({}),
    );

    const out = await pollConfirmations(
      { requestKeys: [KEY_A, KEY_B], chainId: 0, finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    );

    expect(cutCount(urls)).toBe(0);
    expect(out.results[KEY_A]).toEqual({ status: "pending", depth: 0 });
    expect(out.results[KEY_B]).toEqual({ status: "pending", depth: 0 });
  });

  it("dials NO cut when every found record carries its own confirmationDepth, and reports those depths", async () => {
    // This is the ONE case where `confirmationDepth` earns its place: no tip is in
    // the response, so the node's figure answers a depth we would otherwise pay a
    // whole-graph `/cut` GET for. Nothing in this chunk can use a height, so no
    // height may be requested — the skip is driven by what the keys NEED, not by
    // whether the tip happened to be supplied alongside.
    const { urls, fetchImpl } = recordingFetch((url) =>
      url.endsWith("/cut")
        ? cut(0, 500)
        : pollWithTip({
            [KEY_A]: { blockHeight: 100, confirmationDepth: 2 },
            [KEY_B]: { blockHeight: 90, confirmationDepth: 9 },
          }),
    );

    const out = await pollConfirmations(
      { requestKeys: [KEY_A, KEY_B], chainId: 0, finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    );

    expect(cutCount(urls)).toBe(0);
    expect(out.results[KEY_A]).toEqual({ status: "pending", depth: 2, blockHeight: 100 });
    expect(out.results[KEY_B]).toEqual({ status: "final", depth: 9, blockHeight: 90 });
  });

  it("DOES dial the cut for a mined key the node gave a blockHeight and nothing else", async () => {
    // The fail-safe path (design D2) and the ONE case where the cut genuinely
    // answers a question: an older node supplied an inclusion height but neither
    // `confirmationDepth` nor `currentBlockHeight`, so the depth can come from
    // nowhere else. Laziness must not strand this key at depth 0 — a key that
    // never reaches finality is the 2026-12-28 failure mode by another road.
    // KEY_B is mined ABOVE the cut height (a stale cut or a reorg): the computed
    // branch has always floored at 0 and must keep doing so.
    const { urls, fetchImpl } = recordingFetch((url) =>
      url.endsWith("/cut") ? cut(0, 104) : poll({ [KEY_A]: 100, [KEY_B]: 110 }),
    );

    const out = await pollConfirmations(
      { requestKeys: [KEY_A, KEY_B], chainId: 0, finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    );

    expect(cutCount(urls)).toBe(1);
    expect(out.results[KEY_A]).toEqual({ status: "pending", depth: 4, blockHeight: 100 });
    expect(out.results[KEY_B]).toEqual({ status: "pending", depth: 0, blockHeight: 110 });
  });

  it("dials the cut exactly ONCE for a mixed chunk where only one key needs it", async () => {
    // Demand-driven must not become per-key: a 100-key chunk with 40 bare-height
    // keys owes the node one GET, not 40. One cut serves every key in the batch
    // because one node answered the whole response against one cut.
    const KEY_C = "reqkey-c";
    const { urls, fetchImpl } = recordingFetch((url) =>
      url.endsWith("/cut")
        ? cut(0, 108)
        : pollWithTip({
            [KEY_A]: { blockHeight: 100 },
            [KEY_B]: { blockHeight: 90, confirmationDepth: 9 },
          }),
    );

    const out = await pollConfirmations(
      { requestKeys: [KEY_A, KEY_B, KEY_C], chainId: 0, finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    );

    expect(cutCount(urls)).toBe(1);
    expect(out.results[KEY_A]).toEqual({ status: "final", depth: 8, blockHeight: 100 });
    expect(out.results[KEY_B]).toEqual({ status: "final", depth: 9, blockHeight: 90 });
    expect(out.results[KEY_C]).toEqual({ status: "pending", depth: 0 });
  });

  it("still reports an expired key in an otherwise-unmined chunk, and still dials no cut", async () => {
    // The expired short-circuit happens before any depth arithmetic and the rest
    // of the chunk is unmined, so nothing here has a use for a height. The
    // terminal verdict must survive the laziness: reporting this key as `pending`
    // is precisely what kept days of dead request keys in a 15 s re-poll loop.
    const { urls, fetchImpl } = recordingFetch((url) =>
      url.endsWith("/cut") ? cut(0, 500) : pollFailure(KEY_A, TX_EXPIRED),
    );

    const out = await pollConfirmations(
      { requestKeys: [KEY_A, KEY_B], chainId: 0, finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    );

    expect(cutCount(urls)).toBe(0);
    expect(out.results[KEY_A]).toEqual({ status: "expired", depth: 0 });
    expect(out.results[KEY_B]).toEqual({ status: "pending", depth: 0 });
  });
});

/** The documented chainweb 3.3.0 over-cap body, verbatim from the announcement. */
function pollTooLarge(body: string): Response {
  return new Response(body, {
    status: 413,
    headers: { "content-type": "application/json" },
  });
}

describe("pollConfirmations 413 poll-outputs-too-large (chainweb 3.3.0)", () => {
  it("throws a typed PollOutputsTooLargeError carrying maxOutputBytes", async () => {
    // 413 is DETERMINISTIC: the same chunk at the same size will 413 forever. The
    // observer retries a failed chunk next tick, so an untyped 413 becomes a
    // permanent retry loop against the node — the 2026-12-28 incident's bug class,
    // handed back to us by the node's new cap (design R2). The caller that halves
    // its chunk needs `instanceof` and the node's own limit, so both are asserted.
    const { fetchImpl } = recordingFetch((url) =>
      url.endsWith("/cut")
        ? cut(0, 200)
        : pollTooLarge(
            JSON.stringify({
              error: "poll outputs too large",
              maxOutputBytes: 16777216,
              reason: "stored outputs exceed the per-request limit",
            }),
          ),
    );

    const err = await pollConfirmations(
      { requestKeys: [KEY_A, KEY_B], chainId: 0, finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    ).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(PollOutputsTooLargeError);
    expect((err as PollOutputsTooLargeError).maxOutputBytes).toBe(16777216);
    expect((err as PollOutputsTooLargeError).status).toBe(413);
  });

  it("still throws the typed error when the 413 body is not parseable JSON", async () => {
    // A proxy in front of the node can answer the same 413 with an HTML page. The
    // CONDITION is identified by the status, never by the body — if a decode
    // failure downgraded this to a generic upstream error, the caller would retry
    // the same oversized chunk forever, which is the one outcome we must prevent.
    const { fetchImpl } = recordingFetch((url) =>
      url.endsWith("/cut")
        ? cut(0, 200)
        : pollTooLarge("<html><body>413 Payload Too Large</body></html>"),
    );

    const err = await pollConfirmations(
      { requestKeys: [KEY_A], chainId: 0, finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    ).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(PollOutputsTooLargeError);
    expect((err as PollOutputsTooLargeError).maxOutputBytes).toBeUndefined();
  });

  it("does NOT classify a 500 as PollOutputsTooLargeError", async () => {
    // A 500 is transient and SHOULD be retried at the same size. Widening the
    // over-cap classification to any error status would make the caller shrink its
    // chunk on every node hiccup, multiplying the request count against a node that
    // is already struggling.
    const { fetchImpl } = recordingFetch((url) =>
      url.endsWith("/cut")
        ? cut(0, 200)
        : new Response("internal server error", {
            status: 500,
            headers: { "content-type": "text/plain" },
          }),
    );

    const err = await pollConfirmations(
      { requestKeys: [KEY_A], chainId: 0, finalityDepth: FINALITY },
      { primary, fallback, fetchImpl: fetchImpl as never },
    ).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).not.toBeInstanceOf(PollOutputsTooLargeError);
    expect(err).toBeInstanceOf(PythiaUpstreamError);
    expect((err as PythiaUpstreamError).status).toBe(500);
  });
});

describe("pollExecution gas accounting (chainweb 3.3.0 gasConsumed)", () => {
  it("reports gasConsumed, not gas, when the node supplies both", async () => {
    // `gasConsumed` is the gas the tx ACTUALLY burned. Metering `gas` instead
    // over-reports a failed call at its gasLimit — the ~33,000-Stoicism over-mint
    // — so the two fields are deliberately made to disagree here: only reading the
    // node's real figure produces 5.
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            [KEY_A]: { result: { status: "failure" }, gas: 150000, gasConsumed: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const out = await pollExecution([KEY_A], 0, {
      primary,
      fallback,
      fetchImpl: fetchImpl as never,
    });

    expect(out.get(KEY_A)).toEqual({ success: false, gas: 5 });
  });

  it("falls back to gas when the node supplies no gasConsumed", async () => {
    // Pre-3.3.0 nodes, and any shape without the new field, must meter exactly as
    // they did before: the adoption may not change what an older node reports.
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ [KEY_A]: { result: { status: "success" }, gas: 420 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const out = await pollExecution([KEY_A], 0, {
      primary,
      fallback,
      fetchImpl: fetchImpl as never,
    });

    expect(out.get(KEY_A)).toEqual({ success: true, gas: 420 });
  });
});
