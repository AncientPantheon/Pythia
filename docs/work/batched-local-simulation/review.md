# batched-local-simulation — Review

Two lenses (security/money-path, correctness/test-quality). **10 findings, 0 refuted.**

## The one that mattered: a CRITICAL both lenses found independently

`simulateBatch.ts` extracted the node's `gas` field with no success check, while
`gasFromLocalResponse` exists in `pyth/meter.ts` for exactly that reason. Its header records why:

> A FAILED Pact `/local` reports the entire gas CEILING as consumed, not the trivial work a
> resolution error actually costs… success ≈ 10.8 pondus / failure ≈ 5,010.1 pondus ← **464×**,
> measured live… the Hub over-credited an operator, and **~33,000 Stoicism was over-minted on
> chain** before the minter was paused… a standing MINT-FARMING VECTOR.

This lane is strictly worse than the single read it mirrors, on three counts:
1. **`meta.gasLimit` is caller-chosen** — it lives inside the caller's `cmd`, which this lane
   forwards byte-for-byte and never inspects. The node accepts 100,000,000 on a `/local`.
2. **The lane is gated**, so all its traffic is keyed — i.e. the minting path.
3. **One request carries up to 250 of them.** ~1.25 M pondus per request against ~2,700 honest.

And it would have fired on *honest* traffic too: a chain-refused simulation is expected, useful
output here, so every one of those would have over-credited its operator by up to 464×.

The route's own test had **enshrined** the bug (`gasUsed: 1234` on a `status: "failure"` body).
Fixed by routing through `gasFromLocalResponse(text)`; the test now asserts `[0, 0, 47679]` for
failure/abort/success, and separately that the failure is still **returned to the caller verbatim**
— suppressing it would hide a transaction that would abort.

## All findings

| # | Sev | Finding | Disposition |
|---|---|---|---|
| 1 | **CRITICAL** | Failed simulation books its gas ceiling as pondus (mint-farming, ×250) | **Fixed** |
| 2 | HIGH | Every node body buffered with no cap; caller controls size | **Fixed** — `MAX_SIMULATE_RESPONSE_BYTES` 256 KiB, truncate + error |
| 3 | HIGH | Non-JSON error opaque; node status discarded | **Fixed** — `status` on every result, 200-char body snippet |
| 4 | MEDIUM | Concurrency bound is per-request, documented as if absolute | **Doc corrected + backlogged** (global budget) |
| 5 | MEDIUM | `servedSlotId` hidden on error results despite being known | **Fixed** |
| 6 | MEDIUM | "non-JSON still attributes" branch untested — deleting it stayed green | **Fixed** — asserted |
| 7 | LOW | Node 4xx/5xx booked as a successful slot read | **Fixed** — `ok` carried into `slot.usage.record` |
| 8 | LOW | `sigs` cast, never validated | **Fixed** — rejected, naming the index |
| 9 | LOW | `mapBounded` yields ZERO runners for a non-finite bound | **Fixed** — `usableBound()` |
| 10 | LOW | Three places still said 200 after the cap moved to 250 | **Fixed** — reference the constant |

## Cleared, with reasoning (as valuable as the findings)

- **Nothing can be submitted.** The URL is fully server-constructed; no caller field reaches the
  path, method is fixed `POST`, and there is no code path to `/send`, `/broadcast` or `batch`.
- **No SSRF.** `assertChainId` (integer 0-9) runs before any dial; `cmd`/`hash`/`sigs` only ever
  enter the body.
- **Gate is exact.** `/^\/([^/]+)\/simulate-batch$/` rejects `/x/simulate-batchfoo` and
  `/a/b/simulate-batch`; both 401 bodies come from the same shared block as the other lanes, so
  the SDK self-heal string cannot drift; `/stoachain/read`'s exemption is untouched.
- **`firstPartyKeyMiddleware` was correctly NOT extended** — had `SIMULATE_PATH` been added there,
  the forgeable `sec-fetch-site: same-origin` would have become a free bypass of this gate.
- **`servedBy`/`servedSlotId` is not new exposure.** `/healthz` — ungated — already publishes hub
  slot `id` and `url` via `active`/`sources`, and `/api/pools` already publishes `count: slots`.
- **`cmd` byte-identity holds.** No `JSON.parse(cmd)` anywhere on the path; the test asserts
  against whitespace a round trip would destroy, so it can actually fail.
- **Index alignment holds for every interleaving**, not just the tested one: `const index =
  cursor++` is synchronous before any await, so no two runners claim a slot.

## Verification
- Full suite **1119 passed**; typecheck at the 1 known pre-existing error; build clean.
- 220 real envelopes against live nodes: 1,889 ms at 16-way, all 220 OK and index-aligned.
