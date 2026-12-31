# Adopting Chainweb v3.3.0-stoa1

Source: StoaChain owner's announcement, 2026-12-31. Live on the whole fleet NOW;
the API changes do not wait for the fork at block 877,800.

## The governing rule

**No change may increase the number of requests a node sees, and every new field
or endpoint must be FAIL-SAFE.** If a field is absent or an endpoint errors, we
fall back to today's behaviour. We have already OOM-killed one node this week; a
capability adoption that adds load, or that hard-depends on a shape we have never
observed, is not acceptable.

Corollary: **we do not probe the live fleet to discover shapes.** Everything is
implemented tolerantly against the documented shapes and verified with unit
tests. This holds the commitment made in the incident reply.

## What changed, and what we do about it

| # | Node change | Our response | Traffic effect |
|---|---|---|---|
| 1 | `POST mempool/member` | replaces the presumed-lost GUESS | neutral (replaces guessing, not polling) |
| 2 | `GET mempool/status` | replaces blind `NODE_MEMPOOL_CAPACITY` | +1 GET per target per tick, fail-safe |
| 3 | `/local` `gasConsumed` | meter the REAL burn, not 0-or-ceiling | none |
| 4 | `confirmationDepth`, `currentBlockHeight`, `TxExpired` | read the cut ON DEMAND; stop waiting on expired | 1 request in the dominant case, 2 worst case (was always 2) |
| 5 | `/poll` 413 `poll outputs too large` | halve the chunk; never retry same size | prevents a permanent 413 loop |
| 6 | `/send` 400 not 500 | classify deterministic vs transient | fewer pointless retries |
| 9 | error texts reworded | stop depending on one exact substring | prevents silent regression |

## Risk register (what could brick a node)

1. **R1 — the reworded-string regression.** `submitToTarget.ts` detects "already
   on chain" by one exact substring. Item 9 says texts were reworded. If that
   string moved, v3.5.2's second fix is INERT and we resume re-offering mined
   transactions forever — the exact behaviour the operator complained about,
   with nothing in our logs saying so. Highest priority.
2. **R2 — a permanent 413 loop.** The observer retries a failed chunk at the SAME
   size next tick. A chunk over the 16 MiB output cap is a deterministic failure
   retried forever: the incident's bug class, reintroduced by their item 5.
3. **R3 — new endpoints become new load.** `mempool/member` and `mempool/status`
   must be bounded per tick and must never be called in a loop that can grow with
   backlog size. Budgeted explicitly below.
4. **R4 — a third poll status is caller-facing.** Adding `"expired"` changes
   Pythia's own `/poll` contract for khronoton and the hub. Needs a changelog
   line and a handoff note, not a silent ship.

## Decisions

- **D1 — `status: "expired"` is a THIRD value**, not a flag on `pending`. The
  entire point is that callers stop waiting; anything that still reads as
  `pending` perpetuates the wait. Breaking-ish, so it is announced (R4).
- **D2 (AMENDED after review) — read `/cut` only when a key actually NEEDS a
  height.** The first cut of this rule skipped the cut when any found record
  carried `currentBlockHeight`, and claimed that halved the request count. It did
  not: a chunk whose keys are ALL UNMINED comes back `{}`, so no tip is found and
  the cut was dialled — yet `height` is only ever read for a MINED key, so the
  answer was fetched and discarded. At ~0.49 legs/sec only ~7 legs mine per
  15-second tick, so that was the dominant case, and it is exactly the defect
  class a partner team had just written to us about: a question whose answer
  nobody reads.
  The rule is now stated ONCE, as a per-key plan, and consumed twice — by the cut
  decision and by the depth computation — so the two cannot disagree.
- **D2b (NEW after review) — when the record carries both heights, the
  SUBTRACTION wins over the node's `confirmationDepth`.** The original preference
  was mine and was under-defended. `confirmationDepth: 0` reproduces the
  2026-12-28 incident link for link (depth always 0 -> never `final` -> never
  mined -> re-poll forever AND re-send mined legs), and an absurdly HIGH value
  makes a one-block-old tx read `final`, which makes the filler `markMined` — a
  DELETE — on a leg that can still be orphaned. The real prize in 3.3.0 is
  `currentBlockHeight`, because it removes a round trip; `confirmationDepth` buys
  nothing extra when both heights are already in hand, so it is used only when it
  saves a request. Trust surface follows value.
  Deliberately NOT added: an upper bound on a node-supplied `confirmationDepth`.
  Nothing in the record can justify a ceiling, and a constant one risks pinning a
  genuinely deep tx below finality forever — which is the never-`final` failure
  mode itself. Where a tip exists the subtraction already closes the high
  direction.
- **D3 — prefer `gasConsumed` over `gas` wherever gas is read**, including on
  FAILED results. This is what closes the 464x mint-farming vector honestly: a
  failed call that truly burned 5 gas meters 5, instead of either the whole
  gasLimit (the ~33,000 Stoicism over-mint) or today's 0. When `gasConsumed` is
  absent, today's success-guarded behaviour is unchanged.
- **D4 — `mempool/member` REPLACES the presumed-lost heuristic, it does not
  supplement it.** We only ask about keys we would otherwise have guessed about,
  chunked exactly as the poll is, once per tick. `badlisted` is terminal (stop
  re-offering); `unknown` falls back to the existing derived threshold, because
  `unknown` explicitly includes "already in a block" and "no room".
- **D5 — `mempool/status` is advisory.** On any error or unexpected shape, the
  existing `NODE_MEMPOOL_CAPACITY` constant is used. Headroom must never become
  a hard dependency on a reachable node.
- **D6 — never match on a single error string again.** Where a string match is
  unavoidable, it is one of a documented set, it is paired with the HTTP status,
  and the fallback is a STRUCTURAL check (ask the node what happened) rather
  than a blind retry.

## Per-tick request budget (R3)

AMENDED after review — the first version of this table was written before the
caps existed and still had two terms growing with K. Re-derived from the shipped
code, with T targets, K unresolved keys and C threshold convictions:

    OBSERVER tick (15s)
      poll     ceil(min(K, 500) / 100) POSTs          = 5     (capped + rotated)
      413 split  <= max(2, ceil(min(K,500)/100))      = 5     (shared tick budget)
      /cut     <= one GET per poll call, and ONLY for a mined key whose node gave
                 neither currentBlockHeight nor confirmationDepth (pre-3.3.0 path)
    FILLER tick (15s)
      status   T GETs                                 = 6     (0 when nothing queued)
      member   <= floor(500/100)                      = 5     (0 when C = 0)

So against a 3.3.0 fleet an observer tick is 5 POSTs and NO cut; against a
pre-3.3.0 node the worst case is 10 POSTs + 10 GETs. NOTHING ADDED SCALES WITH
THE BACKLOG — that was the point, and it is the claim to re-check if anyone
retunes a constant.

Two honest notes. The 11 requests this adoption adds are dwarfed by the 500
pre-existing `/send` POSTs a full filler tick already issues; nothing here
addresses those. And `pollConfirmations` drops from 2 requests to 1 only when no
key needs the cut — the first version of this doc claimed it "halves" the count
unconditionally, which was false in the dominant case (see D2).

## Out of scope

- `/local/batch` and `?height=` — promised for 3.3.0 in the earlier note but NOT
  in this announcement. Blocked on confirmation that they shipped.
- `gasPrice: 1e-8` exponent notation (`localCommand.ts:54`) — blocked on whether
  the fix is accepted by TODAY's nodes, and whether exponent form is actually
  refused at the fork. Shipping early breaks reads now; shipping late breaks
  them at 877,800.
- SPV (item 8) — Pythia does not call `/spv`, `/spv2` or `/spv/eth`.
