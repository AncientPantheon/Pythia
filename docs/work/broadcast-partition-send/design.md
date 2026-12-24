# broadcast-partition-send — Design

## Problem

`/stoachain/send` dials nodes with sequential failover (try A; only move to B
if A's *transport* fails) and only ever knows about the admin-curated Upload
Pool (2 nodes today). A batch of hundreds of signed commands therefore lands
entirely on whichever one node answers, never spread across the fleet, and
nothing records which node ended up with what. Callers (OuronetUI's Elite
Dispersal, the Hub's nightly evict) have no way to push a large batch across
multiple mempools at once.

## Approach

Add `broadcast()` as a new sibling to `send()` — same keyless relay model,
different delivery shape:

1. **Unified target list.** A new resolver merges the admin Upload Pool
   (`TxSenderStore.enabledNodes()`) and the non-admin Observation Pool (a new
   `NodePool.usableHubSlots()` accessor, returning the same live hub-slot list
   `pickReadPair()` already rotates across, instead of one pair at a time).
   Each target carries `{ id, url, pool: "upload" | "observation", gasLimit }`.
2. **Gas limit per target.** `TxSender` gains an optional `gasLimit?: number`.
   Admin-set via editing the existing Upload Pool config (file-edit for v1 —
   no new UI control yet, see Out of scope); defaults to `2,000,000` when
   absent. Observation Pool slots always default to `2,000,000` in v1 — no
   per-slot override exists for non-admin nodes, and none is being added here.

   **Correction (owner, 2026-12-25):** the original draft defaulted to
   `1,600,000`, taken from `@stoachain/stoa-core`'s `nodeFailover.d.ts`
   doc comment describing a `node1` (1.6M) / `node2` (2M) split. The owner
   confirmed this doesn't reflect the actual fleet: every node, admin and
   non-admin, is configured with the chain's real consensus block-gas limit
   of **2,000,000** — the same figure the chainweb audit document cites as
   `_versionMaxBlockGasLimit` for StoaChain. Block gas limit is a consensus
   parameter anyway (identical for every node by construction, not something
   an individual operator tunes), so a per-node split was never physically
   meaningful here; `stoa-core`'s doc comment is stale for this deployment.
   The per-target `gasLimit` field stays — as a defensive default for any
   future custom sender genuinely configured lower, and so `perSource` has
   something concrete to report — but it will rarely exclude anything in
   practice now that the default matches reality: a command the chain itself
   would accept fits every node identically.
3. **Partition, not replicate.** Commands are split round-robin across every
   *currently reachable* target, skipping a target for any individual command
   whose declared `meta.gasLimit` exceeds that target's limit (that exclusion
   is recorded, never surfaced as a failure).
4. **Parallel delivery, no failover semantics.** One POST per target, fired
   together (`Promise.allSettled`), not the existing sequential `dialNodes`
   loop — a node's failure doesn't block or skip to another node, it's just
   reported for that node's shard.
5. **Placement record.** Every accepted request key is written to a small
   file-backed store (new, modeled on `TxSenderStore`'s atomic temp+rename
   pattern) mapping `requestKey → target(s) that accepted it, timestamp`.
   This is the only piece the later `fleet-mempool-observer` and
   `mempool-reconciliation` topics depend on — nothing else here assumes they
   exist yet.

### Alternatives considered

- **Extend `/stoachain/send` in place** (a `mode` flag) — rejected: `send()`'s
  contract (`Promise<unknown>`, verbatim passthrough) is wire-compatible with
  existing consumers and shouldn't change shape; a new sibling keeps `send()`
  byte-identical and lets `broadcast()` return a real structured result
  (`requestKeys` + `perSource`) `send()` never could.
- **Auto-switch `send()` to broadcast behavior above a tx-count threshold** —
  rejected: Pythia doesn't gatekeep caller intent. A documented, exported
  `BROADCAST_RECOMMENDED_THRESHOLD = 50` constant in `pythia-client` is
  guidance for the caller to decide, not an enforced rule.

## Acceptance criteria

- [ ] `pythiaClient.broadcast({ chainId?, cmds })` exists as a method distinct
      from `send()`; `send()`'s own behavior and tests are unchanged.
- [ ] Broadcasting N commands across M currently-reachable targets places
      them round-robin (~N/M per target), not concentrated on one target.
- [ ] A command is never included in a target's shard when its declared
      `meta.gasLimit` exceeds that target's configured `gasLimit`; this shows
      up in `perSource` as an exclusion, not a failure.
- [ ] `perSource` reports, per target, accepted count and any failure reason;
      one target failing (transport or rejection) while others succeed does
      NOT make the overall `broadcast()` call reject — it resolves with the
      mixed result visible in `perSource`.
- [ ] Every returned `requestKey` corresponds to a command actually accepted
      by at least one target; a command rejected or gas-excluded by every
      reachable target is distinguishable in the result, never silently
      reported as if it were placed somewhere.
- [ ] A placement record exists after a successful call, mapping each
      accepted request key to the target(s) that accepted it — readable by a
      later topic, not yet exposed through any API or page here.
- [ ] `npm test -w @ancientpantheon/pythia` and
      `-w @ancientpantheon/pythia-client` stay green; the relay remains
      keyless (broadcast signs nothing, same as `send()`).

## Out of scope

- Any UI or API for viewing fleet/mempool state — that's
  `fleet-mempool-observer`.
- Detecting and resubmitting stuck or dead-node transactions — that's
  `mempool-reconciliation`.
- An admin UI control for setting a node's `gasLimit` — v1 ships with
  file-edit (same as today's Upload Pool curation workflow); a UI control is
  a small follow-up once there's real demand to tune it.
- Enforcing the 50-tx threshold — it's caller guidance, not a server rule.
