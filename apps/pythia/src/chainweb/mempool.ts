import {
  assertChainId,
  dialNodes,
  STOA_NETWORK,
  type DialNode,
  type FetchImpl,
} from "../dial/index.js";
import { readJson } from "../reads/readJson.js";

/**
 * What THIS node says about THIS chain's mempool for one request key.
 *
 * - `pending`   — the node holds it and is waiting for a block.
 * - `badlisted` — the node dropped it because it FAILED while that node built a
 *   block (e.g. gas could not be bought) and will refuse it for up to 2 days.
 *   Only MINING nodes badlist, so a non-mining node never answers this.
 * - `unknown`   — none of the above. Critically, `unknown` INCLUDES **"already
 *   in a block"**, as well as never-received, expired, and no-room. `unknown`
 *   alone must therefore NEVER be read as "lost": for a key the node does not
 *   hold, `/poll` is what distinguishes mined from gone.
 */
export type MempoolMembership = "pending" | "badlisted" | "unknown";

/** A node's own report of its mempool occupancy, in TRANSACTION COUNTS (not
 * bytes) — the same unit as chainweb-node's `maxNumPending`. */
export interface MempoolStatusReading {
  pending: number;
  capacity: number;
}

/** Mirrors `PollDeps` field-for-field so a caller passes what it already holds. */
export interface MempoolDeps {
  primary: DialNode;
  fallback: DialNode;
  fetchImpl?: FetchImpl;
}

/**
 * The deps of a question only ONE node can answer: "are you holding this key", "how full
 * are you". See {@link mempoolStatusOnNode} for why this exists alongside
 * {@link MempoolDeps} rather than being expressed as `primary === fallback`.
 */
export interface MempoolNodeDeps {
  node: DialNode;
  fetchImpl?: FetchImpl;
}

/** The host list for a request: `[primary, fallback]` for the two-host lanes, a single
 * entry for the per-target ones. Both run through the same `dialNodes` loop, so the
 * parsing, error and fail-safe contracts below are shared by construction. */
function hostsOf(deps: MempoolDeps | MempoolNodeDeps): DialNode[] {
  return "node" in deps ? [deps.node] : [deps.primary, deps.fallback];
}

function memberPath(host: string, chainId: number): string {
  return `${host}/chainweb/0.0/${STOA_NETWORK}/chain/${chainId}/pact/api/v1/mempool/member`;
}

function statusPath(host: string, chainId: number): string {
  return `${host}/chainweb/0.0/${STOA_NETWORK}/chain/${chainId}/pact/api/v1/mempool/status`;
}

/** The documented membership values. Anything else — a future value, an older
 * node's boolean, a null — is NOT a parse error: it degrades to `"unknown"`,
 * which is the value that already means "we cannot tell you". */
function toMembership(value: unknown): MempoolMembership {
  return value === "pending" || value === "badlisted" ? value : "unknown";
}

/**
 * Ask ONE node whether it holds each of `requestKeys` in its mempool for ONE
 * chain (`POST .../mempool/member`). Returns a map from every REQUESTED key to
 * its membership — never positional: the node does not guarantee answer order,
 * so the result is built by looking each requested key up in the response.
 *
 * ## Why this endpoint exists for us
 *
 * It REPLACES (design D4 — does not supplement) the presumed-lost HEURISTIC: a
 * guess at whether a node still holds a placed transaction, which we rewrote
 * three times and whose third version convicted 10,000 healthy transactions in
 * a single tick. Every threshold in that heuristic stood in for a question only
 * the node can answer; this is that question.
 *
 * Read the result as: `badlisted` is terminal (stop re-offering — the node will
 * refuse it for up to 2 days); `pending` means leave it alone; `unknown` falls
 * back to the existing derived threshold, BECAUSE `unknown` explicitly includes
 * "already in a block" and "no room". `unknown` is not a verdict of loss.
 *
 * ## Failure contract — deliberately a THROW, not an empty map
 *
 * A failed request propagates the typed error from the shared machinery
 * (`PythiaPoolExhaustedError` when both hosts fail transport,
 * `PythiaUpstreamError` for a non-2xx or non-JSON body). It does NOT return an
 * empty or all-`unknown` map, because that would make "the node did not answer"
 * byte-identical to "the node answered, and said it is not holding these" —
 * and the caller must do different things with those two facts. On a throw the
 * caller must make NO membership-based decision for that chunk: keep today's
 * derived-threshold behaviour and re-offer nothing. Mistaking silence for "your
 * transaction is gone" is precisely the re-offering of healthy transactions that
 * OOM-killed a partner's node.
 *
 * That amnesty must be BOUNDED, though, and the caller owns the bound (see
 * `BatchFiller`'s `MEMBER_QUERY_SILENT_TICKS`). Because the lane is per-target —
 * nobody but this node can say what this node is holding — a node that never
 * answers would otherwise spare its legs forever, leaving them placed on a host
 * nobody can reach: silence read as "leave it alone" in perpetuity loses the
 * transaction just as surely as silence read as "it is gone" duplicates it. After
 * a short run of consecutive silent ticks the caller falls back to the threshold
 * verdict, i.e. to the behaviour this endpoint replaces.
 *
 * An EMPTY `requestKeys` array is short-circuited to an empty map with NO
 * request: zero unresolved keys is the healthy steady state of the caller's
 * loop, so it must not be an error path, and asking a node about nothing is a
 * guaranteed-400 round trip against a fleet whose request count we promised not
 * to raise. The map is therefore empty only for a question we never needed to
 * ask; a question we asked and could not get answered throws instead.
 *
 * `chainId` is validated (0-9) before any request, as everywhere else.
 */
export async function mempoolMember(
  requestKeys: string[],
  chainId: number,
  deps: MempoolDeps,
): Promise<Map<string, MempoolMembership>> {
  return memberOnHosts(requestKeys, chainId, hostsOf(deps), deps.fetchImpl);
}

/**
 * {@link mempoolMember} asked of ONE node, with NO failover — the per-target lane.
 *
 * Same parsing, same throw-on-failure contract, one host. See
 * {@link mempoolStatusOnNode} for why a single-host entry point exists at all.
 */
export async function mempoolMemberOnNode(
  requestKeys: string[],
  chainId: number,
  deps: MempoolNodeDeps,
): Promise<Map<string, MempoolMembership>> {
  return memberOnHosts(requestKeys, chainId, hostsOf(deps), deps.fetchImpl);
}

async function memberOnHosts(
  requestKeys: string[],
  chainId: number,
  nodes: DialNode[],
  fetchImpl: FetchImpl | undefined,
): Promise<Map<string, MempoolMembership>> {
  const chain = assertChainId(chainId);
  const memberships = new Map<string, MempoolMembership>();
  if (requestKeys.length === 0) return memberships;

  const response = await dialNodes(
    {
      chainId: chain,
      buildRequest: (host) => [
        memberPath(host, chain),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ requestKeys }),
        },
      ],
    },
    { nodes, fetchImpl },
  );

  const raw = await readJson(response, memberPath(nodes[0]?.url ?? "", chain));
  // A JSON `null` or scalar parses fine and would kill a naive property walk.
  const answered =
    raw !== null && typeof raw === "object"
      ? (raw as Record<string, unknown>)
      : {};

  for (const key of requestKeys) {
    // Keyed by request key, NEVER by position: the answer order is not
    // guaranteed, and a positional read hands one key another key's verdict.
    memberships.set(key, toMembership(answered[key]));
  }
  return memberships;
}

/** A transaction COUNT we are willing to do arithmetic with: a finite,
 * non-negative integer. A string, a NaN, a float or a negative is a shape we
 * have never observed and must not be coerced into headroom maths. */
function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * Read ONE node's own mempool occupancy for ONE chain
 * (`GET .../mempool/status`). Returns `null` — never throws, never a partially
 * parsed object — on ANY failure or unexpected shape.
 *
 * ## Why this endpoint exists for us
 *
 * It replaces a blind `NODE_MEMPOOL_CAPACITY = 10_000` constant from which we
 * subtract only OUR OWN placements. That makes today's headroom an UPPER BOUND
 * that can be arbitrarily wrong: it is blind to every other client on the node,
 * so we can believe a node has 9,000 free slots while it is actually full and
 * silently truncating our inserts.
 *
 * ## Fail-safe contract (design D5 — status is ADVISORY)
 *
 * `null` is returned for: a non-2xx, an unparseable body, a non-object body,
 * missing fields, non-numeric or fractional or negative fields, a `capacity` of
 * 0, and a both-hosts-down transport failure (`PythiaPoolExhaustedError` is
 * swallowed here by design). The caller falls back to the existing constant, so
 * headroom NEVER becomes a hard dependency on a reachable node. A partially
 * parsed object would be worse than no answer at all: a `NaN` or `undefined`
 * capacity poisons every downstream comparison, placing either nothing or
 * everything depending on which comparison it lands in.
 *
 * The one thing that DOES throw is an out-of-range `chainId` — our own bug, not
 * node behaviour — surfaced as `PythiaValidationError` before any request is
 * built, exactly as in the rest of the repo.
 */
export async function mempoolStatus(
  chainId: number,
  deps: MempoolDeps,
): Promise<MempoolStatusReading | null> {
  return statusOnHosts(chainId, hostsOf(deps), deps.fetchImpl);
}

/**
 * {@link mempoolStatus} asked of ONE node, with NO failover — the per-target lane.
 *
 * ## Why a single-host entry point exists
 *
 * Both of this module's questions are about THIS node's own mempool, so there is nothing
 * to fail over TO: another host's answer would be another node's answer, and for
 * membership that means manufacturing `unknown` — the one verdict the caller must never
 * manufacture. The composition root used to express that by passing the same target as
 * primary AND fallback, which `dial` reads as a two-entry list and WALKS TWICE.
 *
 * That doubling is free against a node that answers and against a node that refuses the
 * connection. It is ruinous against the case that actually matters: a node that ACCEPTS
 * the connection and never responds, the shape of a node under memory pressure. Every
 * attempt then burns the dial's full `DEFAULT_DIAL_TIMEOUT_MS` before being classified as
 * a transport failure, so the budgeted T status GETs become 2T, the member budget becomes
 * 10 POSTs, and the SEQUENTIAL member path adds 5 chunks x 2 attempts x 10 s = 100 s to
 * one tick — all of it aimed at the node already struggling. A hung target is asked
 * exactly once.
 *
 * The two-host {@link mempoolStatus}/{@link mempoolMember} signatures are unchanged and
 * still fail over, for any caller that genuinely has two interchangeable hosts.
 */
export async function mempoolStatusOnNode(
  chainId: number,
  deps: MempoolNodeDeps,
): Promise<MempoolStatusReading | null> {
  return statusOnHosts(chainId, hostsOf(deps), deps.fetchImpl);
}

async function statusOnHosts(
  chainId: number,
  nodes: DialNode[],
  fetchImpl: FetchImpl | undefined,
): Promise<MempoolStatusReading | null> {
  const chain = assertChainId(chainId);

  try {
    const response = await dialNodes(
      {
        chainId: chain,
        buildRequest: (host) => [statusPath(host, chain), { method: "GET" }],
      },
      { nodes, fetchImpl },
    );

    const raw = await readJson(response, statusPath(nodes[0]?.url ?? "", chain));
    if (raw === null || typeof raw !== "object") return null;

    const { pending, capacity } = raw as {
      pending?: unknown;
      capacity?: unknown;
    };
    if (!isCount(pending) || !isCount(capacity)) return null;
    // A capacity of 0 cannot be divided into or subtracted from meaningfully —
    // it is either a node that holds nothing or a shape we misread. Either way
    // the constant is the safer answer than "no room, ever".
    if (capacity === 0) return null;

    return { pending, capacity };
  } catch {
    // Advisory by design: a dead node, a gateway HTML page or a reworded error
    // body all mean "use the constant", never "fail the tick".
    return null;
  }
}
