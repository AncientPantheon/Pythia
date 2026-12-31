import {
  assertChainId,
  dial,
  STOA_NETWORK,
  type FetchImpl,
  type DialNode,
} from "../dial/index.js";
import { readJson } from "./readJson.js";
import { PythiaUpstreamError } from "./errors.js";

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

/**
 * Per-request-key confirmation status. `blockHeight` is present once mined.
 *
 * `"expired"` is a THIRD status, not a flavour of `"pending"` (design D1): a tx
 * whose TTL elapsed while in no block can NEVER be mined, and the entire purpose
 * of reporting it is that callers STOP WAITING. Anything a waiting loop reads as
 * pending perpetuates the wait — which is how days of dead request keys came to be
 * re-polled every 15 s. Caller-facing: khronoton and the hub see this value too.
 */
export interface PollKeyResult {
  status: "pending" | "final" | "expired";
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

/**
 * Chainweb's `/poll` body: `{ "<requestKey>": CommandResult }`.
 *
 * The inclusion height is at `metaData.blockHeight`, NOT at the top level. Reading
 * it from the top level — which this type previously declared — makes every key
 * look unmined forever, with consequences far outside this file: see
 * {@link pollConfirmations}.
 */
type PollResponse = Record<string, PollRecord | undefined>;

/**
 * One FOUND poll record, as much of it as the confirmation read depends on.
 *
 * Since chainweb v3.3.0-stoa1 `metaData` ALSO carries `currentBlockHeight` (the
 * tip the answering node saw) and `confirmationDepth` (how far below that tip the
 * tx sits). Both are OPTIONAL here on purpose: an older node, or any shape we
 * have not observed, must degrade to the pre-3.3.0 `/cut` read rather than fail
 * — the adoption may only ever make this query cheaper, never less reliable.
 */
interface PollRecord {
  result?: { status?: unknown; error?: unknown } | null;
  metaData?: {
    blockHeight?: number;
    currentBlockHeight?: number;
    confirmationDepth?: number;
  } | null;
}

/** Accept a node-supplied number ONLY when it is a real finite number. A `null`,
 * a string, or a NaN from an unexpected shape must fall through to the existing
 * behaviour instead of poisoning an arithmetic comparison with NaN (`NaN >=
 * finalityDepth` is false forever, i.e. a permanently-pending key — the 2026-12-28
 * failure mode, reached by a different road). */
function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * The chain tip as reported BY THE NODE inside the poll response itself.
 *
 * Every record in one response is answered by one node against one cut, so the
 * first usable value is the response's tip. `undefined` means "not supplied" and
 * is the signal to fall back to the cut — never an error.
 */
function tipFromPollResponse(keyed: PollResponse): number | undefined {
  for (const record of Object.values(keyed)) {
    const tip = finiteNumber(record?.metaData?.currentBlockHeight);
    if (tip !== undefined) return tip;
  }
  return undefined;
}

/**
 * HOW one key's depth is to be answered. Stated ONCE and consumed twice: by the
 * decision to dial `/cut` and by the arithmetic that produces `depth`. Two
 * independent copies of this rule drift, and either drift is a defect — a
 * request whose answer nobody reads, or a depth computed from a height nobody
 * fetched.
 */
type DepthPlan =
  | { via: "unmined" }
  | { via: "subtraction"; blockHeight: number; tip: number }
  | { via: "nodeDepth"; depth: number }
  | { via: "cut"; blockHeight: number };

/**
 * Pick the evidence for one key's depth, strongest first.
 *
 * 1. No `blockHeight` → the tx is in NO block. Depth is 0, by definition, with no
 *    height involved: the dominant case, since ~7 legs mine per 15 s tick on chain
 *    0 and the observer polls 100 keys a chunk.
 * 2. `blockHeight` AND a tip — this record's `currentBlockHeight`, else the
 *    response's, since one node answered the whole response against one cut →
 *    SUBTRACT.
 * 3. `blockHeight` and `confirmationDepth` with no tip → the node's figure. This
 *    is the ONLY case in which that field earns its place: it answers a depth we
 *    would otherwise pay a `/cut` GET for.
 * 4. Otherwise → the cut. The pre-3.3.0 fail-safe, for an older node or a shape
 *    we have not observed (design D2); it must keep working forever.
 *
 * Why the SUBTRACTION outranks the node's own `confirmationDepth` (this ordering
 * was inverted on 2026-12-31, and the inversion is the point): where both heights
 * sit in the record, believing the node's figure saves NOTHING — no request is
 * avoided — while accepting one unvalidated number in place of two we can
 * cross-check. Both error directions are severe. Too low: `/poll` in 3.3.0 takes a
 * `confirmationDepth` QUERY PARAMETER, so a build that echoes it rather than
 * computing per record answers 0 on every record, and depth-always-0 means
 * never-`final`, which means the observer never marks a key mined, which is the
 * 2026-12-28 OOM link for link. Too high: nothing bounds the figure, so an absurd
 * one declares a one-block-old tx settled — the hub and khronoton are told a tx is
 * final and the filler's markMined DELETES the signed cmd of a leg that can still
 * be orphaned. Trust follows value, and here the value is zero.
 */
function planDepth(
  record: PollRecord | undefined,
  responseTip: number | undefined,
): DepthPlan {
  const metaData = record?.metaData;
  const blockHeight = finiteNumber(metaData?.blockHeight);
  if (blockHeight === undefined) return { via: "unmined" };

  const tip = finiteNumber(metaData?.currentBlockHeight) ?? responseTip;
  if (tip !== undefined) return { via: "subtraction", blockHeight, tip };

  const nodeDepth = finiteNumber(metaData?.confirmationDepth);
  if (nodeDepth !== undefined) return { via: "nodeDepth", depth: nodeDepth };

  return { via: "cut", blockHeight };
}

/**
 * The depth the plan yields, floored at 0 on EVERY branch.
 *
 * The floor has always guarded the subtraction (a stale cut or a reorg can put a
 * tx above the tip) and it guards the node's figure identically: a negative depth
 * is nonsense that would reach Pythia's own public `/poll` contract and every
 * consumer switching on it. No UPPER bound is applied to `nodeDepth`, because
 * nothing in the record can justify one — the only honest ceiling is a tip, and
 * when a tip exists the subtraction already wins. Inventing a constant ceiling
 * would risk pinning a genuinely deep tx below finality forever, which is the
 * never-`final` failure this file exists to prevent.
 *
 * `cutHeight` is `undefined` only when no key needed the cut, in which case no
 * plan is `"cut"`; should those two ever drift, this answers depth 0 — `pending`,
 * i.e. KEEP WAITING, the safe direction for a confirmation read.
 */
function depthFrom(plan: DepthPlan, cutHeight: number | undefined): number {
  switch (plan.via) {
    case "unmined":
      return 0;
    case "subtraction":
      return Math.max(0, plan.tip - plan.blockHeight);
    case "nodeDepth":
      return Math.max(0, plan.depth);
    case "cut":
      return cutHeight === undefined ? 0 : Math.max(0, cutHeight - plan.blockHeight);
  }
}

/** The HTTP status chainweb v3.3.0-stoa1 answers a `/poll` whose stored outputs
 * exceed the per-request cap (16 MiB by default) with. */
const POLL_TOO_LARGE_STATUS = 413;

/**
 * Raised when `/poll` refused the batch because its stored OUTPUTS exceed the
 * node's per-request cap — HTTP 413 `{"error":"poll outputs too large",
 * "maxOutputBytes":n,"reason":"..."}`.
 *
 * Typed, and distinguishable by `instanceof`, because this failure is
 * DETERMINISTIC: the identical chunk at the identical size will 413 forever. The
 * observer re-offers a failed chunk on the next tick, so an over-cap batch that
 * arrives as a generic upstream error becomes a permanent retry loop against the
 * node — the same shape of bug that OOM-killed a StoaChain node on 2026-12-28
 * (design R2). A caller MUST shrink the batch on this error and must never retry
 * at the same size; a 4xx/5xx that is NOT this type stays retryable as before.
 *
 * Extends {@link PythiaUpstreamError} so the existing route mapping still
 * classifies it (413 is a 4xx → client 400) without the route layer having to
 * learn a new type. `maxOutputBytes` is the node's own limit when the body
 * supplied it, and `undefined` when it did not — the STATUS identifies the
 * condition, the body only enriches it, so a proxy's HTML 413 is still typed. The
 * raw body is deliberately NOT embedded in the message: a gateway error page would
 * bloat every log line that carries this error.
 */
export class PollOutputsTooLargeError extends PythiaUpstreamError {
  readonly maxOutputBytes?: number;

  constructor(args: { source: string; maxOutputBytes?: number }) {
    super({
      status: POLL_TOO_LARGE_STATUS,
      message:
        args.maxOutputBytes === undefined
          ? "poll outputs too large"
          : `poll outputs too large (node cap ${args.maxOutputBytes} bytes)`,
      source: args.source,
    });
    this.name = "PollOutputsTooLargeError";
    this.maxOutputBytes = args.maxOutputBytes;
  }
}

/**
 * Decode a `/poll` response, intercepting the over-cap 413 BEFORE the shared
 * {@link readJson} folds every non-ok status into one generic upstream error.
 * Every other status — including a 4xx from a malformed request key and a
 * retryable 5xx — keeps flowing through `readJson` exactly as it did.
 */
async function readPollJson(
  response: Response,
  sourceUrl: string,
): Promise<unknown> {
  if (response.status === POLL_TOO_LARGE_STATUS) {
    const body = await response.text().catch(() => "");
    let maxOutputBytes: number | undefined;
    try {
      const parsed: unknown = JSON.parse(body);
      if (parsed && typeof parsed === "object") {
        maxOutputBytes = finiteNumber((parsed as { maxOutputBytes?: unknown }).maxOutputBytes);
      }
    } catch {
      // An unparseable body (a proxy's HTML page) does not change WHAT happened:
      // the node refused this batch for its size. Swallowing the decode keeps the
      // condition identifiable, which is the whole point of the typed error.
    }
    throw new PollOutputsTooLargeError({ source: sourceUrl, maxOutputBytes });
  }
  return readJson(response, sourceUrl);
}

/** The chainweb error TYPE for "TTL elapsed, in no block, can never be mined".
 * The token is the contract; the human message beside it is not — the node owner
 * reworded error texts in this very release (design D6), so matching the prose
 * "time-to-live has elapsed" would be a regression waiting to happen. */
const TX_EXPIRED_TYPE = "TxExpired";

/**
 * Did the node tell us this record is a FAILURE because the tx expired?
 *
 * Tolerant by design: the documented shape is `result.error = {type, message}`,
 * but a bare string `error` is accepted too and searched for the type token. Only
 * the token is matched, never the sentence. A non-failure, an absent error, or
 * any other error type answers false, so an unrecognised shape degrades to the
 * pre-3.3.0 pending/final classification rather than to a wrong terminal verdict.
 */
function isTxExpired(record: PollRecord | undefined): boolean {
  if (record?.result?.status !== "failure") return false;
  const error = record.result.error;
  if (typeof error === "string") return error.includes(TX_EXPIRED_TYPE);
  if (error && typeof error === "object") {
    return (error as { type?: unknown }).type === TX_EXPIRED_TYPE;
  }
  return false;
}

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

  return (await readPollJson(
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
  const raw = (await readPollJson(response, pollPath(deps.primary.url, chainId))) as Record<
    string,
    { result?: { status?: unknown }; gas?: unknown; gasConsumed?: unknown } | undefined
  >;
  const out = new Map<string, ExecutionOutcome>();
  for (const [rk, rec] of Object.entries(raw)) {
    if (!rec || typeof rec !== "object") continue;
    const status = rec.result?.status;
    if (status === "success" || status === "failure") {
      // `gasConsumed` (chainweb v3.3.0-stoa1) is the gas the tx REALLY burned;
      // `gas` can read as the whole gasLimit on a failed call. Metering the limit
      // instead of the burn is what produced the ~33,000-Stoicism over-mint, so the
      // real figure wins whenever the node supplies it — and only then, so an older
      // node keeps metering exactly as before (design D3).
      const gas = finiteNumber(rec.gasConsumed) ?? finiteNumber(rec.gas) ?? 0;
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
 * dial() failover loop. Per key, `depth = currentHeight − txBlockHeight` (clamped
 * at 0); a key is `"final"` when `depth >= finalityDepth`, else `"pending"`. An
 * unmined key (absent from the poll result) is a legitimate `pending` at depth 0,
 * not an error. A both-hosts-down read on either fetch propagates
 * PythiaPoolExhaustedError from dial(). `chainId` is validated (0-9, default 0)
 * — the caller validates the non-empty `requestKeys` array BEFORE calling.
 *
 * ONE read, or TWO when a key forces it — never more. The `/cut` GET is
 * DEMAND-DRIVEN: it is dialled only when some requested key needs a depth the
 * response itself cannot answer, i.e. a MINED key carrying neither a tip
 * (`metaData.currentBlockHeight`, chainweb v3.3.0-stoa1) nor a
 * `confirmationDepth`. An all-unmined chunk and a chunk whose records carry their
 * own depths therefore cost ONE request; the fail-safe pre-3.3.0 chunk costs two.
 * See {@link planDepth} for the single statement of that rule.
 *
 * The earlier version of this docblock claimed the adoption "halves" the read by
 * skipping the cut whenever a record supplied the tip. It did not: in the dominant
 * case — a 100-key chunk in which nothing mined, which is most chunks at ~7 legs
 * per 15 s tick on chain 0 — the response is `{}`, no record supplies a tip, and
 * the cut was fetched and then never read, because every key in it answers depth 0
 * without a height. One wasted whole-graph GET per chunk per tick, against the
 * fleet we OOM-killed on 2026-12-28. Ask only questions whose answers are read: do
 * not restore an unconditional `Promise.all([poll, cut])`, and do not reintroduce
 * a cut keyed on "did the response supply a tip" instead of "does a key need one".
 */
export async function pollConfirmations(
  input: PollInput,
  deps: PollDeps,
): Promise<PollResults> {
  const chainId = assertChainId(input.chainId);

  const keyed = await pollKeys(input.requestKeys, chainId, deps);
  const responseTip = tipFromPollResponse(keyed);
  const plans = new Map(
    input.requestKeys.map((key) => [key, planDepth(keyed[key], responseTip)] as const),
  );
  // Ask for the cut ONLY when some key's depth genuinely depends on it, and then
  // ONCE for the whole batch — one node answered this response against one cut, so
  // a per-key dial would ask the same question N times. Sequential on purpose: the
  // second request has to be skippable, which a Promise.all could never be.
  const cutHeight = [...plans.values()].some((plan) => plan.via === "cut")
    ? await currentHeight(chainId, deps)
    : undefined;

  const results: Record<string, PollKeyResult> = {};
  // Iterating the plans, not the input array: every requested key has exactly one
  // plan, in request order, so no key can reach the loop without the rule having
  // been applied to it.
  for (const [key, plan] of plans) {
    // `metaData.blockHeight`, not a top-level `blockHeight`. Getting this wrong
    // is not a cosmetic parsing slip: it silently turns every mined key into a
    // permanently-pending one, and three separate loops are built on the answer.
    // On 2026-12-28 it kept 5 days of request keys in a 15-second re-poll and
    // OOM-killed a StoaChain node three times. See the fixture note in
    // poll.test.ts.
    const record = keyed[key];
    const txBlockHeight = finiteNumber(record?.metaData?.blockHeight);
    // Expiry is only ever read for a key that is in NO block. An inclusion height
    // outranks any error type: a tx that is on chain IS on chain, whatever the
    // node calls its outcome, and inclusion height is the authority this file
    // learned the hard way to trust.
    if (txBlockHeight === undefined && isTxExpired(record)) {
      results[key] = { status: "expired", depth: 0 };
      continue;
    }
    // The same plan the cut decision was made from, so the two cannot disagree.
    const depth = depthFrom(plan, cutHeight);
    const status = depth >= input.finalityDepth ? "final" : "pending";
    const keyResult: PollKeyResult = { status, depth };
    if (txBlockHeight !== undefined) {
      keyResult.blockHeight = txBlockHeight;
    }
    results[key] = keyResult;
  }

  return { chainId, finalityDepth: input.finalityDepth, results };
}
