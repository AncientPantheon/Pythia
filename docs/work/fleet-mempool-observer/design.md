# fleet-mempool-observer — Design

## Problem

`broadcast()` (topic 1, `v3.3.11`) records which target node accepted each request
key, but nothing ever looks at that record again. There is no way to see, fleet-wide,
which keys are sitting on which node, whether they've mined, or whether one is stuck —
not in Pythia's admin UI, not through any API. The only existing status check,
`POST /stoachain/poll`, answers "is this key confirmed yet" one-off, chain-wide — it has
no concept of per-node placement and nothing calls it proactively.

## Approach

A new, dedicated background observer — deliberately NOT a reuse of `TxTracker`
(`apps/pythia/src/pyth/txTracker.ts`), even though it also "polls until mined": `TxTracker`
is in-memory, deletes each key the moment it resolves, and tracks one gasLimit/consumer
per key for billing. The mempool viewer needs the opposite shape — durable, keeps
resolved history long enough to show on a page, and is organized by NODE, which
`TxTracker` has no concept of at all. Conflating the two would mix a billing concern into
an observability one.

1. **`PlacementStore` gains `all(): Record<string, PlacementEntry>`** (`apps/pythia/src/broadcast/placements.ts`)
   — the only gap preventing enumeration; `record()`/`get()` stay as-is.
2. **New `MempoolObserver`** (`apps/pythia/src/broadcast/mempoolObserver.ts`), same
   shape as `NodePool`'s/`TxTracker`'s own periodic-refresh pattern (`start()`/`stop()`/
   `tick()` on a `setInterval`, serve from an in-memory cache, never block a request on a
   live network call): each tick, calls `pollConfirmations` (the same primitive
   `POST /stoachain/poll` already uses) against every placement not yet marked final,
   and keeps a live snapshot per request key: `{ status: "pending" | "mined" | "piling-up", targetId, url, pool, placedAt, blockHeight? }`.
   `"piling-up"` = `pending` and older than 5 minutes (matching `TxTracker`'s own
   `DEFAULT_MAX_AGE_MS` — same chain, same expected mining cadence, already the
   project's working definition of "too long").
3. **`GET /admin/mempool`** (ancient-gated, mirrors `/admin/hub-nodes`'s existing
   pattern) — full per-node breakdown: every known key, its node, its status.
4. **`GET /api/mempool`** (public, mirrors `/api/pools`'s existing pattern of
   aggregate-only for the public surface — that route's own stated reason is it "never
   leaks the URLs of admin-added Upload senders or individual hub slots"): per-pool
   totals only — `{ upload: {pending, mined, pilingUp}, observation: {pending, mined, pilingUp} }` —
   no individual node URLs, no individual request keys.
5. **Admin UI**: a new "Mempool" entry in the existing chain-page sub-tab row
   (`apps/pythia/public/admin.js`'s `"Hub Feed | Observation Pool | Upload Pool | Routing"`
   tabs, built by `obs-pool-node-visibility`), fetching `/admin/mempool` and rendering one
   row per request key grouped by node — not a new standalone page.

### Alternatives considered

- **Extend `TxTracker` to also carry per-node placement** — rejected: it deletes keys on
  resolution (nothing to show after the fact) and was built for ledger billing: `broadcast()`
  traffic is explicitly never metered as usage (same invariant as the Upload Pool's
  existing sends), so routing it through the billing tracker would risk double-counting
  or require a parallel "don't bill this one" flag bolted onto a class that doesn't
  otherwise know about sources.
- **Compute status on-demand per page load (no background poller)** — rejected: every
  admin page view or `/api/mempool` call would re-poll chain state for every pending key
  live, redundant across requests and slow as the pending set grows. A periodic
  background tick serving a cached snapshot is the same shape `NodePool` already uses for
  the hub feed, for the same reason.

## Acceptance criteria

- [ ] `PlacementStore.all()` returns every recorded request key with its placement(s)
      and timestamp.
- [ ] After a `broadcast()` call, the mempool viewer's admin page shows each returned
      request key under the node that accepted it, initially `pending`.
- [ ] A key that chain-confirms is shown `mined` on the next observer tick, without a
      page reload needed to trigger the check.
- [ ] A key still `pending` after 5 minutes is shown distinctly as `piling-up`, not
      lumped in with freshly-placed pending keys.
- [ ] `GET /admin/mempool` is ancient-gated — 401 without a session, 403 for a
      non-ancient session.
- [ ] `GET /api/mempool` is public and returns only per-pool totals — no individual
      node URL, no individual request key, ever appears in its response.
- [ ] `npm test -w @ancientpantheon/pythia` stays green, including the keyless-invariant
      scanner (the observer reads chain state, signs nothing).

## Out of scope

- Resubmitting a stuck/piling-up transaction to a different node — that's
  `mempool-reconciliation`, the next topic; this one only observes and reports.
- Any change to `TxTracker` or the existing billing/ledger path.
- Historical/long-term persistence of mined keys past their usefulness on the page (no
  retention policy beyond what's already in `PlacementStore`'s file).
