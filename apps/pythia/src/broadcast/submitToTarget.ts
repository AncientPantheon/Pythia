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
   * The node refused because the transaction is ALREADY ON CHAIN, on evidence
   * strong enough to ACT ON: the one OBSERVED wording, on a 4xx.
   *
   * Distinguished from every other failure because it is not one: the leg has
   * arrived, which is the entire goal. Reported as a plain `failure` it looked
   * like a delivery error, so `BatchFiller` struck the target, requeued the leg
   * and re-offered it — 3 attempts 15 s apart, every hour, forever. A StoaChain
   * node operator measured exactly that signature on 2026-12-28.
   *
   * THIS FLAG DESTROYS DATA. `BatchFiller` answers it with `markMined`, which
   * runs `DELETE FROM batch_items …` and increments `mined_count`: the row and
   * the signed command are gone and the caller is told the leg mined. It is
   * therefore set ONLY from {@link looksObservedAlreadyOnChain} and ONLY on a
   * 4xx — never on a 5xx, never on a transport failure, never on a guess (see
   * {@link possiblyAlreadyOnChain}).
   */
  alreadyOnChain?: boolean;
  /**
   * The node MIGHT mean "already on chain": one of the GUESSED wordings, on a
   * 4xx. Never observed from a real node.
   *
   * Deliberately a second flag rather than a widening of `alreadyOnChain`,
   * because the two verdicts license different actions. This one is NOT
   * sufficient to destroy a row: the caller treats it as what it provably is —
   * a deterministic non-retryable rejection — and leaves the item queued, so a
   * wrong guess costs one offer per hour until the hourly prune instead of the
   * transaction. Mutually exclusive with `alreadyOnChain`.
   */
  possiblyAlreadyOnChain?: boolean;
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
   *     refused again. This holds whether no pattern matched at all or only a
   *     guessed one did (see {@link looksPossiblyAlreadyOnChain}): both are
   *     "stop offering these bytes", which is what a 4xx means.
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
 * The one wording that has ACTUALLY been seen from a node: chainweb v3.2.1,
 * reproduced in the 2026-12-28 StoaChain incident ("Validation failed:
 * Transaction already exists on chain"). This is v3.5.2's original fix and must
 * never be removed while any 3.2.x node runs.
 *
 * It is kept apart from the guessed set because it is the only evidence strong
 * enough to DELETE a row (see {@link TargetSubmitResult.alreadyOnChain}).
 * Matched loosely (case-insensitive, substring) because the phrase arrives
 * inside a larger validation message.
 */
export const OBSERVED_ALREADY_ON_CHAIN_PATTERN = /already exists on chain/i;

/**
 * Wordings we GUESS could mean "already on chain". Not one of these has ever
 * been seen from a node; they are plausible rewordings of the observed phrase,
 * kept because a missed match is cheap and a stopped offer is not a loss.
 *
 * Provenance per entry. Nothing here may ever set `alreadyOnChain` — a match
 * yields only `possiblyAlreadyOnChain`, which stops the offering and keeps the
 * row.
 */
export const POSSIBLY_ALREADY_ON_CHAIN_PATTERNS: readonly RegExp[] = [
  // GUESS. The shortened form of the observed sentence; not a substring of it
  // ("exists" sits between the two halves), so it needs its own pattern.
  // Covers "transaction is already on chain".
  /already on chain/i,
  // DOCUMENTED ELSEWHERE, GUESS HERE. The v3.3.0-stoa1 announcement uses
  // "already in a block" when describing what `mempool/member`'s `unknown`
  // covers (design D4). We have never seen /send emit it; it is included
  // because it is the node owner's own current vocabulary for this state.
  /already in a block/i,
  // GUESS. A mining-framed reword, e.g. "transaction has already been mined".
  /already (been )?mined/i,
  // REMOVED, 2026-12-31 review: /duplicate transaction/i. "Duplicate" is what a
  // node says about its OWN MEMPOOL — "Validation failed: duplicate transaction
  // (already in mempool)" — and chainweb's pending map is in MEMORY, so a
  // mempool duplicate is emphatically not a chain duplicate. The filler can
  // re-offer a requeued leg to the node that still holds it (when the "prefer a
  // different target" pool is empty it falls back to every eligible target,
  // the prior one included), which made this pattern's most likely real-world
  // match an UNDELIVERED leg. Under the split verdict it could only ever have
  // produced `possiblyAlreadyOnChain`, whose effect is identical to an
  // unmatched 4xx — so it bought nothing while standing ready to become a
  // permanent, silent loss the moment anyone promoted the guessed set.
];

/**
 * Does this node error text carry the one OBSERVED "already on chain" wording?
 *
 * The ONLY input to a verdict that deletes a row, which is why it is a single
 * pattern and not a set. Pair it with the HTTP status at the call site (design
 * D6): a body is never read as a mined verdict on a status that disowns it.
 */
export function looksObservedAlreadyOnChain(text: string): boolean {
  return OBSERVED_ALREADY_ON_CHAIN_PATTERN.test(text);
}

/**
 * Might this node error text mean "already on chain"?
 *
 * KNOWN WEAKNESS, stated plainly: this is string matching against a set of
 * which NOT ONE entry has ever been observed (see
 * {@link POSSIBLY_ALREADY_ON_CHAIN_PATTERNS}). Chainweb v3.3.0-stoa1 reworded
 * error texts and the node owner's advice was "if you match on exact error
 * strings, check them again; match on the HTTP status where you can". The
 * status alone cannot separate "already on chain" from a genuine validation
 * refusal — both are now 400 — so a string match is still required here, and it
 * WILL eventually miss a wording we did not guess.
 *
 * THE COST ASYMMETRY, WHICH RUNS THE OPPOSITE WAY TO WHAT THIS FILE USED TO SAY:
 *
 *   - a MISSED match costs ONE OFFER PER HOUR. A 4xx that matches nothing is
 *     reported as non-retryable, which exhausts the item's strikes at once; the
 *     hourly prune clears that map, so the leg is re-offered once an hour until
 *     it is resolved or the 7-day prune reclaims it. Bounded, visible, cheap.
 *   - a FALSE match on the `alreadyOnChain` path costs THE TRANSACTION,
 *     permanently and silently. `markMined` DELETEs the row and the signed
 *     command and reports success. There is nothing left to retry and nothing
 *     in the ledger that says a leg was lost.
 *
 * That asymmetry — not symmetry, and not the other direction — is the whole
 * reason the verdict is split: only the observed wording may destroy a row, and
 * a guess may only stop the offering. Widening this set is therefore safe;
 * promoting any of it to `alreadyOnChain` is not.
 *
 * The structural fallback — asking the node what actually happened to the key
 * (`POST mempool/member`, design item 1 / D4) instead of reading its prose —
 * is what retires the guessing. Until then these functions are the whole of the
 * check, which is why both sets live in one greppable place with their tests.
 */
export function looksPossiblyAlreadyOnChain(text: string): boolean {
  return POSSIBLY_ALREADY_ON_CHAIN_PATTERNS.some((pattern) => pattern.test(text));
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
      // An already-on-chain verdict is only ever read out of a 4xx body. A 5xx is
      // "a real node problem" (their item 6) — the bytes were not reliably
      // adjudicated, whatever prose came back with them — so a matching phrase in
      // a 500 body is an error page, not a verdict, and must not delete a row.
      const deterministic = response.status >= 400 && response.status < 500;
      const observed = deterministic && looksObservedAlreadyOnChain(text);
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
        // Exactly one of the two, never both: the observed wording is the strong
        // verdict, a guess is the weak one, and the caller's actions differ.
        ...(observed
          ? { alreadyOnChain: true }
          : deterministic && looksPossiblyAlreadyOnChain(text)
            ? { possiblyAlreadyOnChain: true }
            : {}),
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
