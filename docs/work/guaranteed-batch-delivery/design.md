# guaranteed-batch-delivery — Design

## Problem

`broadcast()` (topic 1) is fire-and-forget: one HTTP request, best-effort placement,
and the moment it answers, Pythia forgets the original signed bytes — it keeps only
`{requestKey → which node took it}`. That's fine for a few hundred transactions, but
Elite-split traffic is expected to reach thousands of transactions a day per-cronoton,
plus bursts of hundreds per user as elite accounts grow toward 1,000 — and batches are
expected to keep growing well beyond what fits in one HTTP request or one node's
mempool at a time. Nothing today retains a transaction once Pythia hands it to a node,
so if that node dies before mining it, the transaction is simply lost — the caller
finds out only by noticing it never confirmed, and Pythia has no way to help, because
it no longer has a copy of what was sent.

## Approach

Pythia takes real custody of a batch from the moment it's received until every item in
it is either mined or provably unmineable (TTL expired before a slot was ever found).

1. **Durable `BatchStore`** (file-backed, atomic temp+rename — same pattern as
   `PlacementStore`): per batch, per item — index, the raw signed `cmd`, an optional
   caller-supplied **reference tag** (an opaque string Pythia stores and echoes back,
   never interprets — so a caller can correlate "reference `elite-split-X`" back to
   its own records without hunting through hashes), and a state:
   `queued → placed → mined`, or `queued → expired-undelivered`.
2. **Chunked ingestion**, new and separate from `broadcast()`:
   - `POST /stoachain/batch` → `{ batchId }`.
   - `POST /stoachain/batch/:id/append` — a chunk of `{cmds, referenceTags?}`, bounded
     by the same body-size sanity limit every other route already has. Callers with a
     million transactions call this many times; each call is small and independently
     retriable — losing one chunk's connection never costs the other 999.
   - `POST /stoachain/batch/:id/finalize` — "that's everything, N items total."
   - `GET /stoachain/batch/:id` — live status: counts of `queued`/`placed`/`mined`/
     `expired-undelivered`, plus the reference tag and index of every
     `expired-undelivered` item.
3. **`BatchFiller`** (new background tick, same `start()`/`stop()`/`tick()` shape as
   `MempoolObserver`/`TxTracker`): each tick, for every batch's still-`queued` items —
   - **TTL check first, before touching any node.** Every signed command carries its
     own `creationTime`/`ttl` (inside the signed hash — Pythia can't change it). If
     an item's own deadline has already passed, mark it `expired-undelivered`
     immediately. It is **never** submitted — not even once — because the chain would
     reject it and it would just waste a mempool slot.
   - Otherwise, pick a currently-reachable target from `resolveBroadcastTargets()`
     with estimated headroom (see Mempool capacity below), submit via the same
     per-target POST mechanics `broadcast.ts` already has (factored into a small
     shared helper so neither file duplicates chainweb request-building), and on a
     verified accept, mark the item `placed` and record it in `PlacementStore` exactly
     as `broadcast()` does today — this is the only point where `MempoolObserver`
     (topic 2, unmodified) picks it up for mined/pending/piling-up tracking.
   - When `MempoolObserver` reports a `placed` item's key as **mined**: `BatchStore`
     discards that item's stored signed bytes immediately — released per item, the
     moment it resolves, never held waiting for the rest of the batch.
   - When a `placed` item's node has dropped out of `resolveBroadcastTargets()`
     entirely, or the key has been `"piling-up"` (topic 2's status) well past the
     normal window: recycle the item back to `queued` so the SAME loop above places
     it on a different node next tick. **This is dead-node resubmission — not a
     separate mechanism, just the ordinary filler doing its ordinary job on an item
     that happens to need a second placement.**
4. **Two real chain constraints, verified against the actual chainweb-node source
   rather than assumed, both load-bearing for this design:**
   - **Mempool capacity is a pure COUNT, not a byte-size**: `maxNumPending = 10000`
     pending transactions per node (`Chainweb/Mempool/InMem.hs`) — and a node already
     at that ceiling **silently truncates** further inserts rather than erroring
     (`V.take (max 0 (maxNumPending - cnt))`). The filler must verify what a node
     *actually* accepted via its real returned key count — exactly the check
     `broadcast.ts` already performs — never trust its own headroom estimate blindly,
     since other senders may be using the same node concurrently.
   - **TTL is hard-capped at exactly 2 days, identically in Pact4 and Pact5**:
     `defaultMaxTTLSeconds = 2 * 24 * 60 * 60`, enforced at validation
     (`ttl <= defaultMaxTTLSeconds` — a longer TTL is rejected outright, not clamped).
     This is the real ceiling on how long any item can sit unplaced in the backlog:
     *max realistic batch size ≈ fleet throughput × (up to 2 days)*. The 2-day side is
     fixed by the chain; the throughput side depends on real fleet size, which isn't
     measured yet — so this design puts no artificial ceiling on batch size, but
     documents the relationship so callers size their own TTLs and batches sanely (see
     the companion handoff, `docs/HANDOFF-pythia-batch-delivery.md`).

### Alternatives considered

- **Retain the whole batch until every item mines** — rejected (owner's own call,
  2026-12-25): a mined item's signed bytes serve no further purpose; releasing each one
  the instant it resolves holds strictly less data with no loss of guarantee.
- **One unbounded HTTP request for arbitrarily large batches** — rejected: a
  multi-hundred-megabyte body is a fragile all-or-nothing transfer (one dropped
  connection loses everything); chunked ingestion isolates failure to one small chunk.
- **Making `/stoachain/broadcast` itself stateful** — rejected: keeps today's
  fire-and-forget contract intact for callers who don't need durable custody; this is
  a new, separate, opt-in surface for callers who do.

## Acceptance criteria

- [ ] A caller can register a batch, append it across many small chunks (no single
      request oversized), and finalize it.
- [ ] Every appended item survives a Pythia restart, undiminished, until it is either
      mined or marked expired-undelivered.
- [ ] A mined item's stored signed bytes are gone immediately on confirmation — not
      retained until the rest of the batch finishes.
- [ ] `GET /stoachain/batch/:id` reports queued/placed/mined/expired-undelivered counts,
      and names the reference tag + index of every expired-undelivered item.
- [ ] An item whose own TTL has already expired is marked expired-undelivered and is
      never submitted to any node, not even once.
- [ ] An item whose placed-on node goes unreachable or stalls is recycled and placed on
      a different currently-reachable node, with no caller action required.
- [ ] The filler only ever counts a submission as accepted when the target node's own
      response confirms it — never from Pythia's internal estimate alone.
- [ ] `npm test -w @ancientpantheon/pythia` stays green, including the
      keyless-invariant scanner — this mechanism still signs nothing, ever.

## Out of scope

- Changing how OuronetUI/Khronoton construct or re-sign a transaction — entirely their
  responsibility; Pythia only reports which items need a fresh, re-signed replacement.
- A hard maximum batch size — none is built in; the practical ceiling is fleet
  throughput × the chain's fixed 2-day TTL cap, not yet measured for this fleet.
- Rewarding non-admin nodes, fixing chainweb's F-2, and anything else already parked
  in `docs/work/fleet-broadcast/design.md`.
