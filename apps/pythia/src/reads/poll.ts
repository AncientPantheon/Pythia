import {
  assertChainId,
  dial,
  STOA_NETWORK,
  type FetchImpl,
  type DialNode,
} from "../dial/index.js";
import { readJson } from "./readJson.js";

export interface PollInput {
  /** The request keys to resolve. Must be a non-empty array. */
  requestKeys: string[];
  /** Chainweb chain the txs live on (0-9, default 0). */
  chainId?: number;
  /** Confirmation depth at which a tx is considered final (from config). */
  finalityDepth: number;
}

export interface PollDeps {
  primary: DialNode;
  fallback: DialNode;
  fetchImpl?: FetchImpl;
}

/** Per-request-key confirmation status. `blockHeight` is present once mined. */
export interface PollKeyResult {
  status: "pending" | "final";
  depth: number;
  blockHeight?: number;
}

export interface PollResults {
  chainId: number;
  finalityDepth: number;
  results: Record<string, PollKeyResult>;
}

function pollPath(host: string, chainId: number): string {
  return `${host}/chainweb/0.0/${STOA_NETWORK}/chain/${chainId}/pact/api/v1/poll`;
}

function cutPath(host: string): string {
  return `${host}/chainweb/0.0/${STOA_NETWORK}/cut`;
}

/** Shape of the chainweb poll response: request-key-keyed inclusion records. */
/**
 * Chainweb's `/poll` body: `{ "<requestKey>": CommandResult }`.
 *
 * The inclusion height is at `metaData.blockHeight`, NOT at the top level. Reading
 * it from the top level — which this type previously declared — makes every key
 * look unmined forever, with consequences far outside this file: see
 * {@link pollConfirmations}.
 */
type PollResponse = Record<
  string,
  { metaData?: { blockHeight?: number } | null } | undefined
>;

/** Shape of the chainweb cut response we read the per-chain height from. */
interface CutResponse {
  hashes?: Record<string, { height?: number } | undefined>;
}

/**
 * POST the chainweb poll read for a batch of request keys over the shared
 * dial(). Returns the raw keyed record so the caller can look up each key's
 * inclusion block height; keys the node did not include (unmined) are simply
 * absent from the record. This is a plain fetch over Pythia's own failover loop
 * — it never touches any broadcast/signing client.
 */
async function pollKeys(
  requestKeys: string[],
  chainId: number,
  deps: PollDeps,
): Promise<PollResponse> {
  const response = await dial(
    {
      chainId,
      buildRequest: (host) => [
        pollPath(host, chainId),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ requestKeys }),
        },
      ],
    },
    { primary: deps.primary, fallback: deps.fallback, fetchImpl: deps.fetchImpl },
  );

  return (await readJson(
    response,
    pollPath(deps.primary.url, chainId),
  )) as PollResponse;
}

/** Execution outcome of a MINED tx: whether the Pact command succeeded and the
 * ACTUAL gas it burned. */
export interface ExecutionOutcome {
  success: boolean;
  gas: number;
}

/**
 * Poll a batch of request keys for their EXECUTION outcome (not just inclusion).
 * The chainweb poll record carries each mined tx's `result.status`
 * ("success"/"failure") and actual `gas`; an unmined key is absent from the
 * response — and so from the returned map. A plain read over Pythia's dial() —
 * keyless, never a broadcast/signing client. Used by the tx-outcome tracker.
 */
export async function pollExecution(
  requestKeys: string[],
  chainId: number,
  deps: PollDeps,
): Promise<Map<string, ExecutionOutcome>> {
  const response = await dial(
    {
      chainId,
      buildRequest: (host) => [
        pollPath(host, chainId),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ requestKeys }),
        },
      ],
    },
    { primary: deps.primary, fallback: deps.fallback, fetchImpl: deps.fetchImpl },
  );
  const raw = (await readJson(response, pollPath(deps.primary.url, chainId))) as Record<
    string,
    { result?: { status?: unknown }; gas?: unknown } | undefined
  >;
  const out = new Map<string, ExecutionOutcome>();
  for (const [rk, rec] of Object.entries(raw)) {
    if (!rec || typeof rec !== "object") continue;
    const status = rec.result?.status;
    if (status === "success" || status === "failure") {
      const gas = typeof rec.gas === "number" && Number.isFinite(rec.gas) ? rec.gas : 0;
      out.set(rk, { success: status === "success", gas });
    }
  }
  return out;
}

/** Read the current height of `chainId` from the chainweb cut over dial(). */
async function currentHeight(chainId: number, deps: PollDeps): Promise<number> {
  const response = await dial(
    {
      chainId,
      buildRequest: (host) => [cutPath(host), { method: "GET" }],
    },
    { primary: deps.primary, fallback: deps.fallback, fetchImpl: deps.fetchImpl },
  );

  const cut = (await readJson(response, cutPath(deps.primary.url))) as CutResponse;
  return cut.hashes?.[String(chainId)]?.height ?? 0;
}

/**
 * Resolve the confirmation status of a batch of request keys over Pythia's own
 * dial() failover loop. Two plain reads — the chainweb poll (for each key's
 * inclusion block height) and the cut (for the current chain height) — yield,
 * per key, `depth = currentHeight − txBlockHeight` (clamped at 0). A key is
 * `"final"` when `depth >= finalityDepth`, else `"pending"`. An unmined key
 * (absent from the poll result) is a legitimate `pending` at depth 0, not an
 * error. A both-hosts-down read on either fetch propagates
 * PythiaPoolExhaustedError from dial(). `chainId` is validated (0-9, default 0)
 * — the caller validates the non-empty `requestKeys` array BEFORE calling.
 */
export async function pollConfirmations(
  input: PollInput,
  deps: PollDeps,
): Promise<PollResults> {
  const chainId = assertChainId(input.chainId);

  const [keyed, height] = await Promise.all([
    pollKeys(input.requestKeys, chainId, deps),
    currentHeight(chainId, deps),
  ]);

  const results: Record<string, PollKeyResult> = {};
  for (const key of input.requestKeys) {
    // `metaData.blockHeight`, not a top-level `blockHeight`. Getting this wrong
    // is not a cosmetic parsing slip: it silently turns every mined key into a
    // permanently-pending one, and three separate loops are built on the answer.
    // On 2026-12-28 it kept 5 days of request keys in a 15-second re-poll and
    // OOM-killed a StoaChain node three times. See the fixture note in
    // poll.test.ts.
    const txBlockHeight = keyed[key]?.metaData?.blockHeight;
    const depth =
      txBlockHeight === undefined ? 0 : Math.max(0, height - txBlockHeight);
    const status = depth >= input.finalityDepth ? "final" : "pending";
    const keyResult: PollKeyResult = { status, depth };
    if (txBlockHeight !== undefined) {
      keyResult.blockHeight = txBlockHeight;
    }
    results[key] = keyResult;
  }

  return { chainId, finalityDepth: input.finalityDepth, results };
}
