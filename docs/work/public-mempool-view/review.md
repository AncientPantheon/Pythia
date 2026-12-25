# public-mempool-view — Review

Three lenses (security, test quality, plus the orchestrator's own verification), every finding
validated against the cited code before any fix. **16 findings, 0 refuted.**

## Headline: the design's core safety claim was false, and the review caught it

Layer A2 claimed rank labels "deliberately cannot be followed across refreshes". They could.
The rows carried absolute `{pending, mined, pilingUp}`, and `mined` is monotonically increasing
*and the observer cache never evicted*, so a poller could match triples across refreshes and
build a per-node time series; the sibling per-pool totals then attributed a row to the Upload
Pool by differencing `upload.mined`, and `/api/pools` already publishes the seed Upload URLs.
The error was reasoning about a single snapshot rather than a sequence of them.

Fixed by publishing a **ratio, not counts** (`{ share, pilingUp }`). See `design.md` Layer A2 for
the corrected reasoning, including the explicit statement that this is proportionate, not
absolute.

## Findings and disposition

### Security (5)
| # | Finding | Disposition |
|---|---|---|
| S1 | `nodeLoad`'s monotone `mined` + per-pool differential defeats the anonymisation | **Fixed** — rows are now `{ share, pilingUp }`, no absolute per-node integer |
| S2 | The key lookup is an ungated confirmation oracle; "leaks nothing" was wrong | **Accepted, reasoning corrected** — see below |
| S3 | Unbounded cache + O(N) allocation per anonymous request on both endpoints | **Fixed** — `lookup()` (direct index), `load()` (rollup only), eviction at `PLACEMENT_RETENTION_MS` |
| S4 | Anonymous visitors polled gated `/admin/mempool` every 15s, flooding the gate-401 audit log | **Fixed** — probe once per view, re-armed on re-entry |
| S5 | `/admin/mempool` carried no `Cache-Control: no-store` while sibling sensitive routes do | **Fixed** — set inside `createAdminGate`, so every gated route gets it |

**S2 was accepted twice over, and the justification was wrong both times.** First: "status and
timing are already derivable from the chain, so this leaks nothing" — wrong, because keys are
published in block payloads, so an observer *harvests* rather than enumerates, and a 200 confirms
the one thing the chain does not say: that *this gateway* relayed the transaction. Second
attempt: "`/pyth` already publishes consumer attribution, so this is granularity on an existing
category" — also too loose, because `/pyth` publishes which *named consumers* use Pythia and in
what volume, whereas the lookup links a specific *on-chain account* to this gateway. That is a
different axis. The feature stands (looking up your own transaction is its entire point, and the
response carries no topology, amount or counterparty), with the exposure stated plainly and a
backlog entry naming the mitigation: a per-IP budget or scoping to the caller's own key.

### Test quality (10)
The lens's framing was correct: every gap sat at a seam between files. One **HIGH** — nothing
asserted the sub-view ever *loads* (deleting `loadMempool(); startMempoolRefresh();` left a
permanently blank panel with all 14 tests green). Several guards were asserted by *position*
rather than *polarity*: `if (!ACTIVITY_PYTH_SUBS.has(key))` satisfied every assertion while
inverting the behaviour exactly. All 10 fixed, each proven by mutation (16 mutations total).

One mutation **resisted** and was reported rather than papered over: moving the admin render above
the `!res.ok` guard stays green, correctly — the guard clears the host immediately afterwards, so
nothing is ever visible. A wasted render, not a leak. No assertion was contorted to catch it.

### Orchestrator's own verification (1)
**`share` rounded a live node to exactly `0`, which the panel renders as the word "idle".** One key
against a 300-key peak is 0.0033 → 0 at 2dp. `fmtUtilisation` in the same feature already refuses
precisely this lie at fleet level (`<0.1%` rather than a flat 0%), so the per-node readout
contradicted its own sibling. Fixed with a 0.01 floor for any node that holds something, so `0`
means "holds nothing" and only that. Note the first fixture (a 200-key peak) passed by luck —
0.005 rounds half-up to 0.01 — which is recorded in the test comment so the next reader does not
weaken it back.

## Verification
- Full suite **1065 passed (115 files)**, green on 6 consecutive runs.
- `typecheck`: exactly the 1 known pre-existing error (`meteredRuntime.test.ts(138,28) TS2352`).
- `build` clean; `grep -c innerHTML public/app.js` unchanged at 5.
- Independent orchestrator probe: planted a fake admin-sender id + URL and a hub-slot id in the
  rollup, then grepped the **serialized response bytes** — no identity token, and `nodeLoad`
  contains no absolute count. Key lookup returns `{requestKey, status, placedAt}` only.
- Independent render probe against a fake DOM whose `innerHTML` setter **throws** — so the render
  is also behavioural proof that this path never touches `innerHTML`.

## Known, recorded, not fixed here
- The key-lookup budget (backlog) — Pythia has no rate limiter anywhere today.
- One unexplained full-suite failure, unreproducible in 6 attempts (backlog).
- `apps/pythia/src/index.ts` has exactly one test importing it (backlog, pre-existing).
