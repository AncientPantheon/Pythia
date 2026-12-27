# Batch delivery at scale — derived limits, not arbitrary caps

Status: design · 2026-12-27 · supersedes the ad-hoc caps added in v3.4.2/3.4.3

## The problem with what we have

Three releases in a row raised a number after something broke:

- v3.4.2 raised the append body cap 1 MiB → 8 MiB after a 498-leg chunk was refused 1,494 times.
- v3.4.3 spread placement across the fleet after discovering a 10,000-leg fan landed entirely
  on one node, exactly at chainweb's `maxNumPending`.

Both fixes are correct. Neither answers "what is the largest batch this system can deliver?",
so the next size up finds the next wall. This design replaces guessing with a derivation, and
states the limit up front.

## The physics, measured

Two numbers bound everything, and neither is ours to change.

**1. Chain 0 absorbs ~0.73 legs/sec at the hub's step-0 gas profile.**
Derived from the hub's own instrumented evict (2026-12-23): 753 legs in ~30 min = 0.418 legs/sec
at 57% block fullness, so 0.418 / 0.57 = 0.73 at 100%. Cross-checked against gas:
2,000,000 block budget / 79,000 avg per leg = ~25 legs/block, and 25 / 0.73 = ~34s per block,
consistent with chainweb's ~30s cadence.

At the step-12 profile (119k avg gas) the same arithmetic gives **~0.49 legs/sec**. We design
against the slower figure, because a planner may route either.

**2. A signed command's TTL cannot exceed 172,800 seconds (48 h).**
That is chainweb's admission ceiling. Critically, TTL lives INSIDE the signed payload: it is
fixed at signing time and Pythia cannot extend, repair or renegotiate it. A leg that has not
mined by `creationTime + ttl` is dead, permanently, and must be rebuilt and re-signed.

## The consequence nobody had written down

Drain time scales linearly with batch size while the TTL budget is a constant. They cross:

| legs | drain @ 0.49/sec | vs the 48 h TTL ceiling |
|---|---|---|
| 1,000 | 34 min | 1.2 % |
| 10,000 | 5.7 h | 12 % |
| 25,000 | 14.2 h | 30 % |
| 50,000 | 28.3 h | 59 % |
| 85,000 | 48.2 h | **100 % — undeliverable** |
| 100,000 | 56.7 h | **118 % — undeliverable** |

**A 100,000-leg single batch cannot be delivered by any gateway.** The last legs expire before
the chain can reach them. This is not a Pythia limit, a khronoton limit or a hub limit — it is
arithmetic between the chain's absorption rate and its own TTL ceiling. Raising a body cap or
adding concurrency cannot move it, because the bottleneck is block gas, not transport.

So the honest answer to "make 100k work" is: **100k works as sequential waves, never as one
batch** — and the reason is the thing that matters. TTL starts at SIGNING. If all 100k are
signed up front, wave 4's legs have already burned 40 h of their 48 h budget before anyone
offers them to a node. If each wave is signed when its turn comes, every wave gets a full
budget. Waves are not a workaround for a cap; they are the only correct way to sign this much
work.

## The limit, derived

    MAX_BATCH_ITEMS = 25,000

25,000 legs drain in 14.2 h at the conservative 0.49 legs/sec — **30 % of the TTL ceiling,
leaving a 3.4x margin** for congestion, a slow node, or a gas profile worse than measured.
It is also comfortably under the fleet's aggregate mempool capacity (8 nodes x 10,000).

Choosing the next power of ten (100,000) would be undeliverable; choosing 10,000 would reject
work the chain can comfortably absorb. 25,000 is where a 3x+ safety margin against a hard,
unrecoverable failure still leaves generous capacity.

## But a static cap is not the real fix

A cap derived from average gas is still an average. A caller can sign 20,000 legs with a
1-hour TTL and be just as dead, while sitting well inside the cap.

**So the load-bearing control is a feasibility check, not a count.** Pythia already computes
and stores `expires_at` per item at append time (`expiryOf(cmd)` in `batchStore.append`). At
`finalize` it therefore knows everything needed.

### The check must be global, not per batch

First draft of this design made it per batch, and that version is decorative. A caller who
hits `MAX_BATCH_ITEMS` will do the obvious thing — split into four concurrent batches of
25,000 — and each one passes its own 14.2 h check while the aggregate is 100,000 legs draining
in 56.7 h, past the ceiling. The control would be evaded by the exact workaround the cap
pushes people toward.

`BatchFiller` drains every batch from ONE shared queue (`allQueuedAcrossBatches` is global),
so the backlog, not the batch, is the real queue. The projection must say so:

    pending_elsewhere = items across ALL batches in state 'queued' OR 'placed',
                        excluding the batch being finalized
    projected         = pending_elsewhere + this_batch_item_count
    required_drain    = projected / CHAIN_ABSORPTION_LEGS_PER_SEC
    deadline          = MIN(expires_at) over this batch's items (non-NULL only)
    if now + required_drain > deadline  ->  refuse, naming all five numbers

`placed` counts as well as `queued`: a placed-but-unmined leg still occupies chain absorption
capacity ahead of this batch, which is what the projection measures.

The refusal must distinguish the two causes — this batch being too big, versus the queue ahead
of it being too long — because they have different remedies.

This refuses an undeliverable batch *at the moment of finalize*, before a single leg is
offered, instead of discovering it hours later as a pile of expired legs. It holds for any
batch size, any TTL, and any future change to the caps. It is the permanent fix; the count cap
is a cheap early guard in front of it.

Finalize is the right place: it is the first moment the batch is complete, so it is the first
moment the true count is known.

## Bounding per-tick work, independent of backlog size

Today a tick reads `min(totalHeadroom, queued)` rows — with an 8-node fleet that is up to
80,000 rows, each carrying a ~4.2 KB signed command, JSON-parsed. It then dials them
SEQUENTIALLY, one HTTP request per leg. At 25,000 legs that is a single tick holding ~105 MB
and running for ~17 minutes.

    MAX_PLACEMENTS_PER_TICK = 500

Derivation: the job of placement is to keep the mempool stocked FASTER than the chain drains
it, not to empty the queue instantly. The chain consumes ~0.73 legs/sec = ~11 legs per 15 s
tick. 500 per tick is ~33 legs/sec — a 45x margin over the drain rate — while bounding a tick
to ~20 s of dialling and ~2 MB of parsed rows **at any backlog size**. Stocking a full 25,000
takes 50 ticks (~12 min) against a 14 h drain: irrelevant.

The reentrancy guard added in v3.3.18 already prevents a long tick from overlapping the next.

## The cap and the recovery factor are coupled — neither is independently tunable

Worth recording because it is not obvious and a future change to either number can silently
break the other.

A genuinely lost leg is recovered only after `presumed_lost_ms`, and then has to be re-placed
and mined. The worst case is a full re-drain:

    total recovery = (placed / rate) * 1.5   +   (placed / rate)

At the 25,000 cap: 21.3 h + 14.2 h = **35.4 h, inside the 48 h TTL ceiling with 12.6 h spare.**
At 50,000 it would be 42.5 h + 28.3 h = 70.8 h, well past the ceiling — a lost leg could never
be recovered in time.

So `MAX_BATCH_ITEMS = 25,000` is not only a drain-time budget; it is also what keeps
`LOST_FACTOR = 1.5` safe. Raising the cap without lowering the factor (or vice versa) breaks
recovery for lost legs silently — they would simply expire. Any change to one must be
re-checked against this inequality:

    (N / rate) * (1 + LOST_FACTOR)  <  MAX_CHAIN_TTL_SECONDS

## Delivery begins at APPEND, not at finalize — so the check must run on both

`QUEUED_ACROSS_BATCHES_SQL` selects `batch_items.state = 'queued'` across all batches with
**no `finalized` filter**. The filler therefore starts placing legs from the first append
onward, long before `finalize` is called.

Two consequences, and the original design documented neither — it defines finalize only as
"that's everything, N items total", a completeness declaration, so early delivery is an
unstated side effect rather than a decision.

**It makes the global projection correct.** Legs in an unfinalized batch really are drained by
the shared filler, so they genuinely consume absorption capacity ahead of anyone else. Counting
them is right.

**It makes a finalize-only check advisory rather than preventive.** By the time finalize runs,
up to `MAX_BATCH_ITEMS` legs are already queued and being placed. Refusing to mark the batch
finalized does not stop any of that; the control announces a problem it has already permitted.

So the same projection runs on the APPEND path too. At append time the batch is incomplete, so
this cannot detect infeasibility caused by the batch's eventual full size — that is genuinely
unknowable and is not claimed. What it does catch, on the FIRST append rather than after
twenty-five, is the case that bites at scale: the backlog ahead is already long enough that
these legs cannot land in time. Refusing there means zero legs enter the system instead of
25,000.

Early delivery is kept, not removed. For an eviction it is desirable — legs reach the chain
sooner — and making finalize a start signal would delay every batch for no benefit. It is now
a documented decision rather than an accident.

## The presumed-lost threshold must also be derived

`PLACEMENT_PRESUMED_LOST_MS = 30 * 60_000` is the last hardcoded constant on this path, and at
batch scale it is wrong by more than an order of magnitude.

A placed leg is requeued when it is `piling-up` AND older than that constant. But `piling-up`
only means "placed and not observed mined after 5 minutes" — it is the NORMAL state of a leg
waiting its turn, not evidence of loss. At 25,000 legs the drain is 14.2 h, so EVERY leg
crosses 30 minutes while sitting healthily in a node's mempool. The whole batch is requeued
and re-offered, repeatedly, competing with fresh legs for the per-tick budget. A large batch
never converges.

This constant was already raised 5 min -> 30 min in v3.4.1. Raising it again would be the
same mistake a third time, so it is derived instead:

    expected_drain_ms = (placed_count / CHAIN_ABSORPTION_LEGS_PER_SEC) * 1000
    presumed_lost_ms  = max(PLACEMENT_PRESUMED_LOST_FLOOR_MS, expected_drain_ms * 1.5)

`placed_count` comes from `allPlacedAcrossBatches()`, which step 5 already calls and which
does not parse `cmd` — so the derivation is free. Placed legs are exactly the population whose
queue wait is being judged.

At 753 placed legs the threshold is ~38 min; at 25,000 it is ~21 h, correctly longer than the
14.2 h the batch legitimately needs; at a handful of legs the floor governs and today's
behaviour is preserved. The two target-based requeue conditions (`targetId` absent, or the
target has left the fleet) are unaffected — a stranded leg has nothing to do with waiting time.

## Three corrections the adversarial review forced

All three were found by review, not by the tests, and two of them were defects in this
design rather than in its implementation.

**The derived threshold must not shrink (my error).** First draft derived it from the CURRENT
placed count. That count falls as legs mine while leg age rises, so the two cross: for a
25,000-leg batch, `P(t) = 25000 - 0.49t` and `threshold(t) = 3.0612 * P(t)` meet at
t = 8.5 h with P = 10,000 — convicting all 10,000 remaining legs in a single tick, then 4,000,
then 1,600, decaying by `1/(1 + LOST_FACTOR)` to roughly 16,700 spurious re-offers per batch.
It converged, which is why it looked fine; it converged to two thirds of the batch wasted.
The threshold is now latched to a high-water mark that resets only when the system fully
drains.

**A poisoned queue head could stall delivery for 7 days (pre-existing).** Once every target is
struck out, `eligible` cannot refill within a tick — headroom only falls and strikes only
rise. The read is strict FIFO on `seq` and `requeue` does not change `seq`, so permanently
failing rows keep their head position: 3 x fleet-size such rows stand the whole fleet down
every tick, forever, and rows behind them are never read. Reachable with legs whose
`meta.ttl` will not parse — `expires_at` is NULL so the sweep cannot retire them, `isExpired`
returns false so they are offered, and every node rejects them. Escape was only via the
7-day abandoned-batch prune. A failed offer now costs the ITEM (`ITEM_STRIKES = 3`,
cleared hourly by the prune) as well as the target.

**Admission must reserve the recovery window conviction depends on.** `finalize` admitted at
slack >= 0 while the filler will not convict a lost leg until `1.5 x drain`, after which the
leg needs another `1.0 x drain` to re-place and mine. A 5,000-leg batch expiring at
`now + 11,000 s` was admitted with 796 s to spare and its silently-truncated legs convicted
4,306 s AFTER their TTL had lapsed. Admission now requires
`now + drain * (1 + LOST_FACTOR) <= deadline` — which is simply the coupling inequality
already stated above, finally enforced where it is decided.

Consequence worth stating: `LOST_FACTOR` now appears on both sides of one inequality, so it
has exactly ONE definition (`batchStore.ts`) and `batchFiller.ts` imports it. Two copies
drifting apart would break the coupling silently, with no test able to notice.

## Acceptance criteria

1. `append` refuses to take a batch past `MAX_BATCH_ITEMS`, counting items ALREADY appended,
   with a 413 naming the running total, the incoming count and the limit.
2. The cap is enforced in `BatchStore.append` (the invariant), not only in the route.
3. `finalize` refuses a batch whose projected drain exceeds its earliest leg expiry, where the
   projection spans the WHOLE undelivered backlog ('queued' + 'placed' across all batches),
   naming this batch's count, the backlog ahead of it, the projected total, the required drain
   and the deadline/shortfall. The batch is NOT marked finalized, so the caller can remediate.
9. Two batches that each pass in isolation are refused when finalized back-to-back with the
   first still undelivered — the concurrent-batch evasion is closed.
4. A batch with no parseable expiry on any item is NOT refused by (3) — an absent TTL is
   already a separate known defect and must not be silently converted into a finalize failure.
5. A tick places at most `MAX_PLACEMENTS_PER_TICK` items and reads at most that many rows,
   regardless of backlog or fleet headroom.
6. Per-tick bounding does not change placement distribution (v3.4.3) or the strike rule
   (v3.4.1); a multi-tick backlog still drains completely across successive ticks.
7. Every new refusal reaches the `onRejected` sink added in v3.4.2.
8. All limits are exported constants with their derivation in the docblock, so the next person
   can recompute rather than re-guess.
11. `append` refuses, appending nothing, when the backlog ahead already makes the incoming
    legs undeliverable — evaluated against the earliest expiry among stored AND incoming
    items. The capacity refusal (413) takes precedence over this one (400).
10. The presumed-lost threshold scales with the placed backlog: a leg piling-up for 45 min
    behind a 25,000-leg backlog is NOT requeued, the same leg behind a 10-leg backlog IS, and
    a leg past the derived threshold at large scale still is.
