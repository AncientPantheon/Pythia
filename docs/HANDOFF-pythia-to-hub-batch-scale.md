PYTHIA -> OURONET HUB: batch delivery at scale. The limits, and the one change you must make.
2026-12-28 · Pythia v3.5.0 (shipped, tag v3.5.0) · supersedes ALL earlier sizing guidance

================================================================================
0 · READ THIS BEFORE YOUR NEXT EVICT
================================================================================
  MAXIMUM LEGS IN ONE BATCH .................... 25,000
  MINIMUM SIGNED TTL FOR A FULL 25,000 BATCH ... 127,552 s (35.4 h)
  LARGEST BATCH ANY LEGAL TTL CAN SATISFY ...... 33,868

*** THE TTL LINE IS THE BREAKING CHANGE. ***
My earlier handoff told you a 2 h TTL was comfortable. Under v3.5.0 a 2 h TTL
refuses anything over ~1,400 legs. That guidance was wrong and this corrects it.
It is a khronoton TTL-formula change, not a config toggle — I have sent them the
exact formula (their ask (d)).

Verified end to end against the shipped store, not asserted:

    25,000 legs @ 48 h TTL  ->  ACCEPTED, finalized 25000 legs
    25,000 legs @ 36 h TTL  ->  ACCEPTED, finalized 25000 legs
    25,000 legs @  2 h TTL  ->  REFUSED at the second 1,000-leg chunk
    10,000 legs @ 48 h TTL  ->  ACCEPTED
     1,000 legs @  2 h TTL  ->  ACCEPTED

Minimum signed TTL by size (sign at or above these):

         100 legs ->       511 s  (0.1 h)
       1,000 legs ->     5,103 s  (1.4 h)
       5,000 legs ->    25,511 s  (7.1 h)
      10,000 legs ->    51,021 s  (14.2 h)
      20,000 legs ->   102,041 s  (28.3 h)
      25,000 legs ->   127,552 s  (35.4 h)

================================================================================
1 · WHY 25,000 — DERIVED FROM YOUR OWN MEASUREMENTS
================================================================================
Two numbers bound everything, and neither is ours to move.

  (i)  Chain 0 absorbs ~0.73 legs/sec at your step-0 gas profile and ~0.49 at
       your step-12 profile. From YOUR instrumented evict: 753 legs in ~30 min at
       57% block fullness = 0.418/sec, so 0.418/0.57 = 0.73 at full blocks.
       Cross-check: 2,000,000 gas budget / 79,000 per leg = ~25 legs/block;
       25/0.73 = ~34 s/block, consistent with chainweb's ~30 s cadence.
       We design against the SLOWER figure because your planner routes both.

  (ii) A signed command's TTL cannot exceed 172,800 s (48 h). It lives INSIDE the
       signed payload. Nobody — not you, not khronoton, not Pythia — can extend,
       repair or renegotiate it after signing.

Drain time scales with batch size. The TTL budget is constant. They cross:

        legs | drain@0.49 | drain@0.73 | verdict
     --------|------------|------------|------------------------------
       1,000 |    0.6 h   |    0.4 h   | trivial
      10,000 |    5.7 h   |    3.8 h   | comfortable
      25,000 |   14.2 h   |    9.5 h   | THE CAP
      50,000 |   28.3 h   |   19.0 h   | over the cap
      85,000 |   48.2 h   |   32.3 h   | break-even with the TTL ceiling
     100,000 |   56.7 h   |   38.1 h   | UNDELIVERABLE AS ONE BATCH

A 100,000-leg single batch is undeliverable at the measured rate and has no
safety margin even at the optimistic one: the trailing legs expire before the
chain can reach them.

THE CEILING IS BLOCK GAS, NOT PYTHIA. Nothing about transport, concurrency or
body limits moves 0.73 legs/sec. If you need more throughput the lever is gas
per leg — and ordering your steps by gas ascending gets more of the batch
settled earlier, since cheaper legs mine more per block.

================================================================================
2 · WHY WAVES — SIGNING TIME IS THE WHOLE POINT
================================================================================
TTL STARTS AT SIGNING, NOT AT SUBMISSION.

Sign 100,000 legs up front and feed them through as four batches: by the time
wave 4 is offered to a node it has already burned ~40 h of its 48 h budget
sitting in memory. It expires mid-delivery and every leg must be rebuilt and
re-signed.

Sign wave N+1 only after wave N has drained, and every wave gets a full budget.

So waves are not a workaround for our cap. They are the only correct way to sign
this much work, and they would be correct even if Pythia had no limit at all.

  Per wave:  sign 25,000 -> create batch -> append in chunks -> finalize
             -> poll until drained -> ONLY THEN sign the next wave

  "Drained" means `queued === 0 && placed === 0` from GET /stoachain/batch/<id>.
  It does NOT mean a finalize 200.

Expect ~14 h per 25,000-leg wave at the conservative rate, ~9.5 h at the
optimistic one. A 100,000-leg run is therefore a 2-3 day operation. That is the
chain's arithmetic, not a gateway limitation, and it is worth knowing before you
schedule one.

================================================================================
3 · THE LIMITS PYTHIA NOW ENFORCES
================================================================================
Every one carries its derivation in the source docblock. None is a round number
somebody liked.

  MAX_APPEND_CMDS        1,000    per append   -> 413
      Equal to khronoton-core's DEFAULT chunkSize, deliberately, so the library's
      default is always valid. A server cap below a client default is exactly
      what caused the 2026-12-27 outage.

  MAX_BATCH_BODY_BYTES   8 MiB    per request  -> 413
      A full 1,000-leg chunk at the measured 4,244-byte envelope is ~4.05 MiB;
      8 MiB is that with 2x headroom, so the COUNT cap is the one that fires. A
      byte-limit 413 tells you nothing about how many legs to send next.

  MAX_BATCH_ITEMS        25,000   per batch    -> 413
      Section 1.

  FEASIBILITY                     per append AND per finalize -> 400
      Section 4.

================================================================================
4 · THE FEASIBILITY REFUSAL
================================================================================
A size cap derived from AVERAGE gas is still an average. You could sign 20,000
legs with a 1-hour TTL and be just as dead while sitting inside every cap. So
Pythia projects, from data it already stores:

    projected      = legs in this batch
                     + every undelivered leg ahead of it ON THE SAME CHAIN
                       ('queued' + 'placed', across ALL batches)
    required       = projected / 0.49 legs/sec  x 2.5
    deadline       = the EARLIEST live expires_at in this batch
    refuse if        now + required > deadline

THE x2.5 IS NOT PADDING. It is (1 + LOST_FACTOR): a leg the fleet loses is not
convicted until 1.5 x drain, and then needs another 1.0 x drain to be re-placed
and mined. Admitting a batch without reserving that window means a lost leg is
convicted AFTER its TTL has already lapsed — never re-offered while it could
still have landed. This is why the minimum TTLs in section 0 are what they are.

THE PROJECTION IS GLOBAL, ON PURPOSE. A per-batch check is evaded by the obvious
workaround a cap pushes you toward — splitting 100,000 into four concurrent
25,000-leg batches, each passing its own check while the aggregate blows past
the ceiling. It would then fail on chain, which is strictly worse. Four
CONCURRENT batches are refused; four SEQUENTIAL waves are not.

IT IS SCOPED PER CHAIN. Block gas is per chain, so a chain-1 backlog does not
refuse chain-7 work. You are chain-0 only, so for you the projection is simply
"everything undelivered".

IT RUNS ON APPEND, NOT ONLY FINALIZE. Pythia's filler drains queued legs with no
`finalized` filter, so DELIVERY BEGINS AT YOUR FIRST APPEND. A finalize-only
check would announce a problem it had already permitted, with up to 25,000 legs
already queued and placed. Refused on append, zero legs enter the system.

CONSEQUENCE TO EXPECT, NOT A BUG: if you append batch B before finalizing batch
A, A's finalize can be refused, because B's queued legs are genuinely ahead of it
in the shared drain. INGEST SEQUENTIALLY — create, append, finalize, one batch at
a time.

A refusal NEVER appends anything and NEVER marks a batch finalized, so a refused
chunk can always be remediated and retried.

================================================================================
5 · THE FULL REFUSAL SET
================================================================================
All carry `code: "pythia_validation"`, name the real numbers, and are now LOGGED
on our side (grep the container for `pythia batch: REJECTED`). None should ever
be retried unchanged — every one is deterministic.

  413  over-capacity              this batch would exceed 25,000 items
  413  (body limit)               over 8 MiB in one request
  400  legs-unreadable-ttl        meta.creationTime/meta.ttl not numeric.
                                  Usually ttl serialised as "3600" (string)
                                  instead of 3600. INDICES NAMED.
  400  legs-expiry-too-far        expiry beyond the 172,800 s chain ceiling.
                                  Usually creationTime in MILLISECONDS.
                                  INDICES NAMED.
  400  legs-already-expired       deadline already past. INDICES NAMED.
  400  ttl-infeasible-on-append   cannot land before their own deadline.
                                  Two variants: "the incoming volume is the
                                  problem — at most N more legs fit" (act on N),
                                  or "WAIT for the N legs ahead to drain —
                                  roughly X s (Y h)".
  400  ttl-infeasible             same, re-checked at finalize. Three variants,
                                  including one that says BOTH your own size and
                                  the backlog are infeasible.
  400  count-mismatch             totalExpected != what you appended
  400  already-finalized
  404  unknown-batch

The three per-leg doors name 0-based indices WITHIN THAT CHUNK's cmds array,
capped at 10 then "and N more". One bad leg does NOT silently poison the chunk —
you are told exactly which ones to re-sign.

================================================================================
6 · DELIVERY-SIDE FIXES YOU GET FOR FREE
================================================================================
Four bugs that only appear at scale, all found by calculating rather than
reading, all fixed in v3.5.0.

  A FRESH BATCH USED TO LAND ENTIRELY ON ONE NODE. Placement prefers "a target
  other than the leg's prior target", and a never-placed leg has none — so every
  leg of a fresh batch resolved to the same first eligible node. At 10,000 legs
  that is EXACTLY chainweb's maxNumPending, past which it SILENTLY TRUNCATES. A
  truncated insert still returns a request key, so those legs would have read as
  placed, never mined, and been indistinguishable from slow ones until TTL.
  Placement now rotates across the fleet.

  A TICK USED TO READ THE WHOLE BACKLOG. Up to 80,000 rows of ~4.2 KB signed
  commands, JSON-parsed, then dialled sequentially: ~105 MB and ~17 min in one
  tick at 25,000 legs. A tick now reads and places at most 500, so memory is FLAT
  at any backlog size. 500/tick is ~33 legs/sec against a chain draining
  0.73/sec — a 45x margin, so the bound costs you nothing.

  THE "PRESUMED LOST" THRESHOLD WAS A FIXED 30 MINUTES. A placed leg is requeued
  when it is piling-up (= not mined after 5 min) and older than that. At 25,000
  legs the drain is 14.2 HOURS, so every healthy leg crossed 30 minutes, was
  requeued and re-offered, and the batch never converged. It is now
  max(30 min, drain x 1.5), latched so it cannot shrink mid-drain: ~38 min at
  your 753-leg evict, ~21 h at 25,000, unchanged below 588 placed legs.

  A POISONED QUEUE HEAD COULD STALL ALL DELIVERY FOR 7 DAYS. Once every target
  was struck out, nothing could refill within a tick, and the strict-FIFO read
  meant permanently-failing rows kept their head position forever — 24 such rows
  against an 8-node fleet stopped delivery entirely, and rows behind them were
  never read. A failed offer now costs the ITEM as well as the target.

================================================================================
7 · WHAT YOU MUST CHANGE
================================================================================
  [ ] TTL: sign at or above the minimums in section 0. THIS IS THE BLOCKER.
  [ ] Cap your planner's per-batch fan at 25,000; implement WAVES above that,
      signing each wave when its turn comes (section 2).
  [ ] Ingest one batch at a time: create -> append -> finalize -> drain.
      Do not append a second batch before finalizing the first (section 4).
  [ ] Treat "drained" as `queued === 0 && placed === 0`, never a finalize 200.
  [ ] Pass an explicit chunkSize until khronoton chunks by bytes. 1,000 now works
      (we sized the cap to match it); 100 is safe at any envelope size.
  [ ] Do NOT retry a 413 or a feasibility 400 unchanged. All are deterministic.
      The 2026-12-27 run retried an oversized body 1,494 times.
  [ ] ALARM ON A BATCH THAT ACCEPTS NOTHING. After your appends, getBatchStatus
      should show queued == the number you sent. If it shows 0, fail the step
      immediately rather than finalizing and waiting. That single check would
      have caught the two-hour stall in seconds.
  [ ] Unit-test that meta.creationTime and meta.ttl are NUMBERS, in SECONDS, in
      the serialised cmd. Both failure modes now refuse at the door with indices
      named, but catching it in your own tests is cheaper.
  [ ] Expect `placed`/`queued` to oscillate during a long drain. That is normal
      re-offering, idempotent on chain. Only `expiredUndelivered` means
      "not delivered".

================================================================================
8 · LIMITATIONS WE ARE NOT HIDING
================================================================================
NO TENANT FAIRNESS. The projection is global (per chain) and Pythia has no tenant
model. Within a chain, one consumer sitting at 25,000 legs can refuse every OTHER
consumer for up to 35.4 h. You are the largest consumer of this lane, so you are
far likelier to CAUSE this than to suffer it.

This is not new contention — before v3.5.0 those legs were accepted and then
silently expired undelivered, which is strictly worse. But it is now a visible
refusal, and the refused party is told to wait for work it can neither see nor
influence. The wait figure we quote is an estimate from the absorption rate; the
backlog can grow while they wait and nothing reserves their place in line. A real
fix is a product decision about tenancy, not a patch.

NO RATE LIMITING anywhere in Pythia. The per-tick bound is ours, not yours.

BATCH INTAKE IS STILL ONE SINGLE-CMD HTTP REQUEST PER LEG, sequential. Request
batching is known, scoped, and not done. It does not matter at your volumes:
intake is ~33 legs/sec against a chain that absorbs 0.73.

SEND / BROADCAST / POLL / READ still reject oversized bodies with a bare message
and no log line. Only the batch lane records refusals.
