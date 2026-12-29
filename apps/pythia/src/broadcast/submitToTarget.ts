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
}

/**
 * Chainweb's wording for "this is already mined". Matched loosely (case-
 * insensitive, substring) because it arrives inside a larger validation message
 * and we would rather catch a reworded variant than re-offer a mined
 * transaction forever.
 */
const ALREADY_ON_CHAIN = /already exists on chain/i;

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
        ...(ALREADY_ON_CHAIN.test(text) ? { alreadyOnChain: true } : {}),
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
    return {
      accepted: 0,
      keys: null,
      failure: err instanceof Error ? err.message : String(err),
    };
  }
}
