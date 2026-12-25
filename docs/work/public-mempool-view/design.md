# public-mempool-view — Design

## Problem

The mempool observer has existed since `fleet-mempool-observer` but is reachable only at
**Admin → Connectors → StoaChain → Mempool**, three levels deep behind an admin login. The
public surface has `GET /api/mempool` wired and live — and **nothing renders it**. So the
one question an operator or integrator actually wants answered from the outside —
*"how choked is the fleet right now?"* — has no answer anywhere public.

The requested framing is explicitly about **congestion, not contents**: how many unmined
transactions are sitting in the fleet, not which ones.

## What is already public, and therefore what is new exposure

This is the hinge of the whole design, so it is stated before the approach.

`GET /api/pools` deliberately publishes **counts and seed nodes only** — its own comment:
*"It never leaks the URLs of admin-added Upload senders or individual hub slots."* So today:

| Fact | Public? |
|---|---|
| Node counts (7 observation, 2 upload) | **yes** — on the landing page badge |
| Seed upload nodes' label + URL | **yes** — already public config |
| Admin-added upload senders' URLs | **no** |
| Individual hub slot URLs/ids | **no** |
| Which node holds which request key | **no** |
| Per-pool mempool totals | **yes** — `/api/mempool`, though unrendered |

The sharp edge: **`send` depends on exactly 2 upload nodes** (addendum 1 §A). A public map
of node identity plus live load would point directly at the fleet's delivery chokepoint.
That is the one thing this design refuses to publish.

## Approach

Three layers, with the boundary drawn at **identity**, not at data volume.

### Layer A — fleet congestion (public)
The direct answer to "how choked is it":
- `pending`, `mined`, `pilingUp` fleet-wide and per pool
- `capacity` = `NODE_MEMPOOL_CAPACITY (10,000) × target count`
- `utilisation` = pending / capacity

**Target count comes from `resolveBroadcastTargets()`, not from the snapshot.** This matters:
the observer's snapshot only contains keys it has *seen*, so a node with no activity does not
appear in it at all. Deriving node count from the snapshot would silently shrink the
denominator and overstate congestion exactly when the fleet is healthy.

### Layer A2 — anonymised per-node load (public)
Per-node bars so you can see whether load is *balanced* or one node is hot, **ranked by
unmined load descending and labelled by rank** (`Node 1…N`), carrying no id, no URL, no pool.

Each row publishes a **ratio, not counts**: `share` is the node's unmined key count as a
fraction of the busiest node's (so the hottest row is always exactly `1`), plus a `pilingUp`
boolean. Idle nodes are included as `share: 0` rows, or the distribution lies by omission.

**Correction — the first version of this design was wrong, and the review caught it.** It
claimed rank labels "deliberately cannot be followed across refreshes". They could. The rows
originally carried absolute `{pending, mined, pilingUp}` counts, and `mined` is monotonically
increasing *and never evicted*, so an anonymous client polling `/api/mempool` could match
triples across refreshes and build a per-node time series — including spotting a node that had
stopped mining while the others climbed. Worse, the same body ships the `upload`/`observation`
totals, so a `k`-sized jump in `upload.mined` identified the row whose `mined` moved by `k` as
an Upload-Pool node; combined with `/api/pools`' published seed URLs and a 2-node Upload Pool,
that reassembles exactly the identity-plus-load map this design refuses to publish. The error
was reasoning about a single snapshot instead of a *sequence* of them.

Publishing a ratio against a moving peak removes the stable fingerprint and the per-pool
differential, while keeping the only signal the view exists for — balanced vs one-hot-node.
Exact integers stay at fleet and per-pool level, where they were already public. Per-node
`mined` was never congestion data anyway: the question is about *unmined* transactions.

**This is proportionate, not absolute, and that is a deliberate choice.** `share` is driven by
`pending`, which churns as nodes mine, so short-window tracking is weakened rather than
eliminated. Closing the residual fully would mean making the per-node numbers too coarse to
answer the question the view exists for, and the residual is narrow: `/api/pools` already
publishes the seed Upload URLs, so seed identity was never secret. What remains unguessable is
correlating a row to an *admin-added* sender or an individual hub slot.

### Layer B — per-key lookup (public)
`GET /api/mempool/key/:requestKey` → `{ requestKey, status, placedAt, blockHeight? }`.

**Deliberately omits `targetId`, `url` AND `pool`.** Which *node* or even which *pool* relayed
a key is Pythia's topology, and is not needed to answer "is my transaction stuck".

**Correction — "this leaks nothing" was wrong.** The first version argued status and timing are
already derivable from the chain, and that 43-char hashes make the endpoint non-enumerable.
Both halves miss the actual exposure. A request key is published in the chain's own block
payloads, so an observer does not *enumerate* keys — they **harvest** them from recent blocks
and probe each one. And what a 200 confirms is precisely the thing the chain does *not* say:
that **this gateway** relayed that transaction. Iterated over harvested keys, ungated and
unthrottled, that yields a map of which on-chain accounts route through Pythia.

**Accepted, with the exposure stated rather than denied — but it is genuinely incremental, and
the first attempt to wave it away as "nothing new" was also too loose.** `GET /pyth` is ungated
and already publishes `byConsumer()` — which named consumers route through Pythia and in what
volume — so Pythia's traffic *in aggregate* is public. What the lookup adds is a different axis:
it confirms **individual** transactions, and therefore newly links a specific on-chain account
to this gateway, which `/pyth` does not do. That is a real increment, not a restatement.

It is accepted because confirming your own transaction is the entire point of the feature — it
is what makes this an *explorer* rather than a dashboard — and because what comes back is
read-only status with no topology, no amount and no counterparty. The exposure scales with how
many keys an observer is willing to harvest and probe, so the mitigation if it ever matters is a
budget, not a redesign: scope the lookup to keys the caller's own connector key placed, or rate-
limit it per IP. Deleting the feature is the wrong trade.

### Layer C — full breakdown (ancient admin only)
Real node identity, URL, pool and the complete key list. This already exists as
`GET /admin/mempool`; nothing new is built. The public page simply *attempts* that fetch —
the admin session is a signed same-origin cookie, so it is sent automatically — and renders
the extra layer when it returns 200. Anonymous visitors get a 401 and see layers A/A2/B only.

No new endpoint, no new gate, no client-side notion of "am I admin" that could drift from the
server's actual answer: the server's 401 *is* the check.

## Acceptance criteria

- [ ] A third tier-2 sub-view, **Mempool**, sits beside Live Pulse / Statistics under
      StoaChain Activity, and is reachable by URL like the other two.
- [ ] It shows fleet utilisation (pending / capacity, as a percentage), per-pool totals, and
      per-node load bars including idle nodes.
- [ ] Node bars are labelled by rank and carry **no** id, URL or pool, verified by asserting
      the public payload contains no node identifier.
- [ ] A request-key lookup returns status/placedAt/blockHeight and **nothing** identifying.
- [ ] With an admin session, the view additionally renders real node identities and the key
      list; without one it renders the public layers and does not error.
- [ ] `GET /api/pools`' existing exposure is unchanged — this topic adds no node URL or id to
      any public response.
- [ ] Capacity uses the live target count, so an idle fleet reads 0% rather than undefined.
- [ ] Per-node rows publish a **ratio**, not absolute counts — no monotonically increasing
      per-node value is published, so a row cannot be followed across refreshes, and no
      per-node value can be differenced against the per-pool totals to attribute a row to a pool.
- [ ] An anonymous visitor's browser probes `/admin/mempool` **at most once per view**, not once
      per refresh tick, and re-arms on re-entry so an admin who logs in and returns sees layer C.
- [ ] The observer cache is bounded by `PLACEMENT_RETENTION_MS`, and neither public endpoint
      materialises the full key-view array per request.
- [ ] Full suite green; keyless-invariant green.

## Out of scope

- Changing what `/admin/mempool` returns. Layer C is a rendering of the existing endpoint.
- Historical/time-series congestion. This is an instantaneous view; a graph is its own topic.
- Rate limiting the lookup. It reads an in-memory snapshot — but see the note below.
- Per-consumer attribution of mempool contents. The observer has no consumer concept and
  giving it one is a billing-adjacent change, not an observability one.

## Risks accepted, stated plainly

- **Utilisation is a throughput signal.** Publishing "the fleet is at 80%" tells an observer
  something about load. The Live Pulse already publishes a transaction counter publicly, so
  this is a refinement of something already visible, not a new category.
- **The anonymous 401.** An anonymous visitor's browser logs one failed `/admin/mempool`
  request **per view** — and that bound is load-bearing, not cosmetic. The first implementation
  probed on every 15s refresh tick, so a parked anonymous tab wrote four `gate 401` audit lines
  a minute forever; that line exists to surface real credential probing, and routine public
  traffic must not become its dominant source. The probe is therefore cached per view and
  re-armed only on re-entry to the sub-view. The alternative — a session-probe endpoint — is
  more surface for less honesty.
- **Lookup must be O(1).** `snapshot().keys` is an array; scanning it per lookup is O(N) and
  N grows with fleet traffic. The lookup indexes by key via `MempoolObserver.lookup()`; a
  per-request `Map` build is *not* O(1) and does not satisfy this. `/api/mempool` likewise uses
  a rollup method rather than materialising every key view per anonymous request.
- **The observer cache must be bounded.** It originally never evicted, so every ungated,
  unthrottled request cost allocations that grew with total historical traffic — cheap
  amplification against the gateway that also serves `send`. Entries are now dropped past
  `PLACEMENT_RETENTION_MS`, the same window the placement store prunes on, so the observer
  never outlives its own source data.
