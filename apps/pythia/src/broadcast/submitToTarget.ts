import { DEFAULT_DIAL_TIMEOUT_MS, STOA_NETWORK, type FetchImpl } from "../dial/index.js";

/** Build the chainweb /send path for a host + chain. Mirrors `send.ts`'s private
 * `sendPath` helper — kept local rather than imported so this module stays a
 * sibling of `send.ts`, not a dependent. */
function sendPath(host: string, chainId: number): string {
  return `${host}/chainweb/0.0/${STOA_NETWORK}/chain/${chainId}/pact/api/v1/send`;
}

/** The outcome of submitting one target's shard of cmds. `keys === null` means
 * the whole shard failed (nothing was accepted); otherwise `keys.length ===
 * cmds.length`, index-aligned to the `cmds` passed in. */
export interface TargetSubmitResult {
  accepted: number;
  keys: string[] | null;
  failure?: string;
  /**
   * The node refused because the transaction is ALREADY ON CHAIN.
   *
   * Distinguished from every other failure because it is not one: the leg has
   * arrived, which is the entire goal. Reported as a plain `failure` it looked
   * like a delivery error, so `BatchFiller` struck the target, requeued the leg
   * and re-offered it — 3 attempts 15 s apart, every hour, forever. A StoaChain
   * node operator measured exactly that signature on 2026-12-28.
   */
  alreadyOnChain?: boolean;
  /**
   * The HTTP status the node answered with, when there was one. Absent for a
   * transport-level failure (nothing was adjudicated) and for every 2xx path,
   * whose shape is deliberately unchanged.
   *
   * Exposed so a caller classifies without re-parsing `failure`, which is a
   * human-readable string and is not a contract.
   */
  status?: number;
  /**
   * Whether re-offering the SAME bytes later could plausibly succeed.
   *
   * A boolean, not a union of reason codes, because the caller has exactly one
   * binary decision to make — leave the item queued for another tick, or stop
   * offering it — and a richer type would only invite callers to branch on
   * distinctions they cannot act on. The reason stays in `failure`/`status`.
   *
   * Chainweb v3.3.0-stoa1 semantics (announcement item 6):
   *   - 4xx  => false. `/send` rejections moved from a bare 500 to 400 with the
   *     reason in the body; a 400 is deterministic, the same bytes will be
   *     refused again. This holds even when no `ALREADY_ON_CHAIN_PATTERNS`
   *     entry matched (see `looksAlreadyOnChain`).
   *   - 5xx  => true. "A 500 now means a real node problem" — transient.
   *   - transport error / dial timeout => true. The node never adjudicated the
   *     bytes, so a later tick is the right answer.
   *   - any other non-2xx (a 3xx we do not follow, say) => false, same as a
   *     4xx. A response we do not understand is never re-offered on a timer.
   *
   * ABSENT means "not classified" — the malformed-2xx path — and callers must
   * read that as today's behaviour, not as a licence to retry forever.
   */
  retryable?: boolean;
}

/**
 * The documented SET of node wordings that mean "this transaction is already
 * mined". Matched loosely (case-insensitive, substring) because the phrase
 * arrives inside a larger validation message.
 *
 * Provenance is stated per entry, and a GUESS is labelled as a guess. Only the
 * first has ever been observed from a real node; the rest are plausible
 * rewordings kept because the cost of a missed match (re-offering a mined
 * transaction forever) is far higher than the cost of a pattern that never
 * fires. They are deliberately narrow — a FALSE positive marks an undelivered
 * leg as mined and drops it silently — so nothing here matches a bare "already
 * exists" or "duplicate".
 */
export const ALREADY_ON_CHAIN_PATTERNS: readonly RegExp[] = [
  // OBSERVED. Chainweb v3.2.1, reproduced in the 2026-12-28 StoaChain incident
  // ("Validation failed: Transaction already exists on chain"). This entry is
  // v3.5.2's original fix and must never be removed while any 3.2.x node runs.
  /already exists on chain/i,
  // GUESS. The shortened form of the same sentence; not a substring of the
  // entry above ("exists" sits between the two halves), so it needs its own
  // pattern. Covers "transaction is already on chain".
  /already on chain/i,
  // DOCUMENTED ELSEWHERE, GUESS HERE. The v3.3.0-stoa1 announcement uses
  // "already in a block" when describing what `mempool/member`'s `unknown`
  // covers (design D4). We have never seen /send emit it; it is included
  // because it is the node owner's own current vocabulary for this state.
  /already in a block/i,
  // GUESS. A duplicate-framed reword. Requires "transaction" alongside
  // "duplicate" so that an unrelated "duplicate key"/"duplicate signer"
  // validation error cannot be mistaken for a mined transaction.
  /duplicate transaction/i,
  // GUESS. A mining-framed reword, e.g. "transaction has already been mined".
  /already (been )?mined/i,
];

/**
 * Does this node error text mean "already on chain"?
 *
 * KNOWN WEAKNESS, stated plainly: this is string matching against a set of
 * which exactly one entry has ever been observed (see
 * `ALREADY_ON_CHAIN_PATTERNS`). Chainweb v3.3.0-stoa1 reworded error texts and
 * the node owner's advice was "if you match on exact error strings, check them
 * again; match on the HTTP status where you can". The status alone cannot
 * separate "already on chain" from a genuine validation refusal — both are now
 * 400 — so a string match is still required here, and it WILL eventually miss a
 * wording we did not guess.
 *
 * That is survivable only because of how a miss is handled: a 4xx that matches
 * NO pattern is reported as NOT retryable, so the worst case is "we stop and
 * report an unrecognised rejection", never "we re-offer the transaction every
 * hour until the node is OOM-killed". The cost of a missed match must stay on
 * that side of the line.
 *
 * The structural fallback — asking the node what actually happened to the key
 * (`POST mempool/member`, design item 1 / D4) instead of reading its prose —
 * lands in a later wave. Until then this function is the whole of the check,
 * which is why the set lives in one greppable place with its tests.
 */
export function looksAlreadyOnChain(text: string): boolean {
  return ALREADY_ON_CHAIN_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Submit a shard of already-caller-signed `cmds` to one chainweb target's
 * `/send` endpoint, via the same mechanics `broadcast()` and `BatchFiller`
 * both need: build the per-target send path, POST with a bounded dial
 * timeout, and verify the node's own returned key count rather than trusting
 * an internal estimate (see `docs/work/guaranteed-batch-delivery/design.md`
 * step 4). A non-2xx response, a thrown/rejected fetch, and a malformed or
 * wrong-length 2xx body are all reported as a whole-shard failure
 * (`keys: null`) rather than thrown — callers aggregate failures across
 * targets without one target's trouble aborting another's.
 */
export async function submitShardToTarget(
  target: { id: string; url: string },
  cmds: unknown[],
  chainId: number,
  fetchImpl: FetchImpl,
): Promise<TargetSubmitResult> {
  const url = sendPath(target.url, chainId);
  const body = JSON.stringify({ cmds });

  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(DEFAULT_DIAL_TIMEOUT_MS),
    });

    if (response.status < 200 || response.status >= 300) {
      const text = await response.text().catch(() => "");
      return {
        accepted: 0,
        keys: null,
        failure: `status ${response.status}: ${text}`,
        status: response.status,
        // 4xx is deterministic (their item 6: rejections are now 400 with the
        // reason in the body), 5xx is a real node problem and worth another
        // tick. Derived from the status, NOT from the matched text, so an
        // unrecognised 400 is still non-retryable.
        retryable: response.status >= 500,
        ...(looksAlreadyOnChain(text) ? { alreadyOnChain: true } : {}),
      };
    }

    const text = await response.text();
    let keys: unknown;
    try {
      keys = (JSON.parse(text) as { requestKeys?: unknown }).requestKeys;
    } catch {
      keys = undefined;
    }
    if (
      !Array.isArray(keys) ||
      keys.length !== cmds.length ||
      !keys.every((k) => typeof k === "string")
    ) {
      return { accepted: 0, keys: null, failure: "invalid response shape" };
    }

    return { accepted: cmds.length, keys: keys as string[] };
  } catch (err) {
    // Transport error or dial timeout: the node never adjudicated these bytes,
    // so a later tick is the right answer. No `status` is invented.
    return {
      accepted: 0,
      keys: null,
      failure: err instanceof Error ? err.message : String(err),
      retryable: true,
    };
  }
}
