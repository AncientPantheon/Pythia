# Fleet broadcast — Design

## Problem

OuronetUI and the Hub need to push large batches (500-1,200+ signed Pact
commands — Elite Dispersal, nightly evict) onto StoaChain. Today `/stoachain/send`
dials the admin-curated Upload Pool (2 nodes) with **sequential failover**: it
tries node A, and only moves to node B if A's *transport* fails — an arrived
response, even an error status, stops the loop. So an entire batch lands on
whichever one node answers first. A single node's mempool doesn't present
enough of the population to its miner to fill a 2,000,000-gas block quickly,
and nobody — not Pythia, not the caller — can see which node has what, or
whether a submitted transaction is sitting un-mined.

Pythia separately already discovers and health-checks a wider fleet (the
hub-fed Observation Pool, currently 7 non-admin, third-party-operated nodes)
for reads, but sends never touch it.

## Approach

Three subsystems, built in this order (each independently shippable, each
topic shaped on its own turn):

1. **`broadcast-partition-send`** — a new `broadcast()` sibling to `send()`
   that PARTITIONS a batch across every eligible node in a unified target
   list — the admin Upload Pool plus the non-admin Observation Pool — instead
   of replicating to all of them. Gas-aware: a node never receives a command
   whose declared gas exceeds that node's own limit.
2. **`fleet-mempool-observer`** — the federated **mempool viewer**: per-node,
   per-request-key mempool/confirmation tracking, exposed as a public API and
   as a page in Pythia's admin UI showing which keys are on which node,
   pending vs. mined vs. piling up, fleet-wide. Builds on (1)'s placement
   records.
3. **`mempool-reconciliation`** — a watch loop over (2)'s tracked state that
   detects a transaction stuck on a dead or unresponsive node and resubmits
   it elsewhere automatically, without caller intervention.

### Alternatives considered

- **Full replication to every node** (the original external handoff's
  proposal) — rejected for scale: at 10+ nodes and 700-1,200-tx batches this
  is thousands of redundant submissions to nodes Pythia doesn't operate, and
  every individual payout would be visible early to the *entire* fleet rather
  than just its assigned node (see Risk below). Partitioning is both cheaper
  and narrower.
- **Static per-shard redundancy** (send each shard to 2 nodes instead of 1) —
  rejected in favor of (3)'s dynamic monitor-and-resubmit: cheaper when
  nothing fails, and chain confirmation is hash-keyed and safe to duplicate on
  demand (see Correctness below), so redundancy can be applied reactively
  instead of paid for upfront on every tx.

### Correctness: duplicate placement is safe

A Pact request key is the signed command's own hash. Chain consensus is keyed
by that hash — once any block confirms a transaction, every later attempt by
anyone to mine the same hash again is rejected at block validation
(`checkUnique`'s cross-block check, which is NOT part of the known chainweb
defect below). So the same signed command sitting in two honest nodes'
mempools at once, or being resubmitted to a second node after the first goes
dark, cannot result in double execution. This is also why (3) can safely
resubmit on failure rather than needing to pre-replicate.

### Risk accepted: chainweb audit finding F-2 (owner decision, 2026-12-24)

An internal, unpublished chainweb/pact-5 audit
(`StoaChain/_infra/stoa-chain/docs/stoa/_private/upstream-audit-findings.md`,
finding F-2, CRITICAL, confirmed by two independent reviewers, reported to and
confirmed by the Kadena team, **still unfixed upstream**) documents a
different, narrower defect: a block producer who is, or colludes with, the
*payee* of a transfer they receive before it is confirmed can paste N
byte-identical copies of that ONE transaction into the ONE block they mine —
each copy validates and executes, so one signed transfer debits the sender N
times. StoaChain's own 2,000,000 block-gas ceiling makes this worse than
mainnet's (~7,800x amplification vs. mainnet's ~700x). This is NOT the
"same tx in two mempools gets mined twice" scenario — that case is correctly
prevented by chainweb's cross-block dedup. It requires early, pre-confirmation
visibility into a signed transfer *and* being or colluding with its miner.

Routing dispersal/evict traffic (transfers to payees) through the non-admin
Observation Pool widens who gets that early visibility. **Decision, made by
the project owner with this finding in view:** proceed anyway. The Observation
Pool's non-admin operators are two known, non-technical individuals who run
their nodes unattended and have no visibility into what the nodes do — the
collusion precondition is judged negligible today. The owner intends to
personally remediate the full upstream audit (all findings, F-2 included)
after this implementation lands, independent of this feature. **Revisit this
acceptance if the non-admin fleet grows beyond known, vetted operators.**

## Acceptance criteria

- [ ] A caller can submit a single batch of 500+ signed commands and have them
      partitioned across every currently-reachable broadcast target (admin +
      non-admin), not concentrated on one node.
- [ ] A command is never offered to a node whose configured gas limit is below
      the command's declared `meta.gasLimit`; this is recorded, not surfaced
      as an error.
- [ ] Pythia tracks, per request key, which target node(s) it was placed on.
- [ ] The whole fleet's mempool state (which keys are where, pending vs.
      mined vs. piling up) is visible in Pythia's admin UI and via a public
      API other apps can consume.
- [ ] A transaction stuck on a node that has gone unreachable, or that shows
      no sign of being mined after a defined window, is automatically
      resubmitted to a different live node without caller action.
- [ ] `send()` and `/stoachain/send` behave identically to today — this is a
      new, additive path, not a modification of the existing one.

## Out of scope

- **Rewarding non-admin nodes for relaying writes.** PythXP/rewards are
  computed Hub-side from Pythia's usage reports; crediting write-relay is a
  cross-org decision, not something Pythia can implement unilaterally. Parked
  as a future Hub-coordinated handoff, written once the mechanics below are
  real and there's something concrete to report.
- **Fixing chainweb/pact-5 audit finding F-2 itself.** That is the owner's own
  planned remediation of the upstream fork, tracked separately from this
  feature.
- **Public disclosure of F-2** — the audit document's own header is explicit
  that disclosure is private-only and owner-gated; nothing here changes that.

## Topics

1. `broadcast-partition-send` — partitioned, gas-aware fan-out send path:
   `pythia-client.broadcast()` + `POST /stoachain/broadcast`, drawing on a
   unified admin+non-admin target list, recording per-key placement.
2. `fleet-mempool-observer` — the mempool viewer: per-node, per-key
   mempool/confirmation state, admin page + public API, built on (1)'s
   placement records.
3. `guaranteed-batch-delivery` — **redefined from the original
   `mempool-reconciliation` scope** (2026-12-25, owner conversation): what
   started as "detect a stuck node and resubmit elsewhere" grew into Pythia
   taking full custody of a submitted batch — durable per-transaction storage
   until mined, chunked ingestion for batches too large for one request
   (thousands to, eventually, millions of transactions), and a capacity-aware
   filler that keeps every reachable node's mempool topped up from the
   backlog as room frees. Dead-node resubmission is now a special case of
   this filler, not a separate mechanism. See
   `docs/work/guaranteed-batch-delivery/design.md` and the consumer-facing
   `docs/HANDOFF-pythia-batch-delivery.md` (for OuronetUI/Khronoton, who must
   change how they construct and poll batches to use this).
