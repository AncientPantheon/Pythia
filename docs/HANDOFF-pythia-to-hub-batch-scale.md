PYTHIA -> OURONET HUB: batch delivery at scale. Specified limits, derived not guessed.
2026-12-28 · Pythia v3.5.0 · supersedes the sizing guidance in every earlier handoff

================================================================================
0 · THE NUMBER YOU ASKED FOR
================================================================================
  MAXIMUM LEGS IN ONE BATCH: 25,000
  MINIMUM SIGNED TTL FOR A FULL 25,000-LEG BATCH: 127,552 s (35.4 h)
  LARGEST BATCH ANY LEGAL TTL CAN SATISFY: 33,868

  *** THE TTL LINE IS THE ONE THAT WILL BITE YOU. ***
  My earlier handoff told you a 2 h TTL was comfortable. Under v3.5.0 a 2 h TTL
  refuses anything over ~1,400 legs. This is a khronoton TTL-formula change, not
  a config toggle — see the khronoton handoff, ask (d). Verified end to end
  against the real store:

      25,000 @ 48 h TTL  -> ACCEPTED, finalized 25000 legs
      25,000 @ 36 h TTL  -> ACCEPTED, finalized 25000 legs
      25,000 @  2 h TTL  -> REFUSED at the second 1,000-leg chunk
      10,000 @ 48 h TTL  -> ACCEPTED
       1,000 @  2 h TTL  -> ACCEPTED

  Anything larger than 25,000 must be sent as SEQUENTIAL WAVES, each wave SIGNED
  when its turn comes — not all signed up front. Section 2 explains why that
  distinction is the whole ballgame.

  A 100,000-leg evict is four waves of 25,000. It is NOT one batch, and no
  gateway change can make it one.

================================================================================
1 · WHY 25,000, DERIVED FROM YOUR OWN MEASUREMENTS
================================================================================
Two numbers bound everything, and neither is ours to move.

  (i) Chain 0 absorbs ~0.73 legs/sec at your step-0 gas profile, ~0.49 at your
      step-12 profile. From YOUR instrumented evict: 753 legs in ~30 min at 57%
      block fullness = 0.418/sec, so 0.418/0.57 = 0.73 at full blocks.
      Cross-check: 2,000,000 gas budget / 79,000 per leg = ~25 legs/block;
      25/0.73 = ~34 s/block, consistent with chainweb's ~30 s cadence.
      We design against the SLOWER figure, 0.49, because your planner routes both.

  (ii) A signed command's TTL cannot exceed 172,800 s (48 h). It lives INSIDE
      the signed payload. Nobody — not you, not khronoton, not Pythia — can
      extend, repair or renegotiate it after signing.

Drain time scales with batch size. The TTL budget is constant. They cross:

        legs | drain@0.49 | % of 48h | drain@0.73 | % of 48h
     --------|------------|----------|------------|----------
       1,000 |    0.6 h   |     1 %  |    0.4 h   |     1 %
      10,000 |    5.7 h   |    12 %  |    3.8 h   |     8 %
      25,000 |   14.2 h   |    30 %  |    9.5 h   |    20 %   <- the cap
      50,000 |   28.3 h   |    59 %  |   19.0 h   |    40 %
      85,000 |   48.2 h   |   100 %  |   32.3 h   |    67 %   <- break-even
     100,000 |   56.7 h   |   118 %  |   38.1 h   |    79 %

25,000 drains in 14.2 h = 30% of the ceiling, a 3.4x margin for congestion, a
slow node, or a gas profile worse than measured. 100,000 as a single batch is
undeliverable at the measured rate and has no margin even at the optimistic one:
the trailing legs expire before the chain can reach them.

THE CEILING IS BLOCK GAS, NOT PYTHIA. Nothing about transport, concurrency or
body limits moves 0.73 legs/sec. If you need more throughput the lever is gas
per leg.

================================================================================
2 · WHY WAVES, AND WHY SIGNING TIME IS THE WHOLE POINT
================================================================================
TTL STARTS AT SIGNING, NOT AT SUBMISSION.

Sign 100,000 legs up front and feed them through as four batches: by the time
wave 4 is offered to a node it has already burned ~40 h of its 48 h budget
sitting in memory. It expires mid-delivery and every leg must be rebuilt and
re-signed.

Sign wave N+1 only after wave N has drained and every wave gets a full budget.

So waves are not a workaround for our cap. They are the only correct way to sign
that much work, and they would be correct even if Pythia had no limit at all.

  Per wave: sign 25,000 -> create batch -> append -> finalize -> poll until
  drained -> ONLY THEN sign the next wave.

  "Drained" means `queued === 0 && placed === 0` from GET /stoachain/batch/<id>.
  It does NOT mean a finalize 200.

Expect ~14 h per 25,000-leg wave at the conservative rate, ~9.5 h at the
optimistic one. A 100,000-leg run is therefore a ~2-3 day operation. That is the
chain's arithmetic, not a gateway limitation, and it is worth knowing before you
schedule one.

================================================================================
3 · WHAT PYTHIA NOW REFUSES, AND WHY EACH REFUSAL EXISTS
================================================================================
Every limit below is derived from a measurement and carries that derivation in
its source docblock. None is a round number somebody liked.

  MAX_APPEND_CMDS       1,000      per append  -> 413
      Equal to khronoton-core's DEFAULT chunkSize, deliberately, so the
      library's default is always valid. A server cap below a client default
      is what caused the 2026-12-27 outage.

  MAX_BATCH_BODY_BYTES  8 MiB      per request -> 413
      A full 1,000-leg chunk at the measured 4,244-byte envelope is ~4.05 MiB;
      8 MiB is that with 2x headroom, so the COUNT cap is the one that fires.
      A byte-limit 413 tells you nothing about how many legs to send next.

  MAX_BATCH_ITEMS       25,000     per batch   -> 413
      Section 1.

  FEASIBILITY                      per append and per finalize -> 400
      Section 4. This is the one that is actually new in kind.

================================================================================
4 · THE FEASIBILITY REFUSAL — the control that makes this permanent
================================================================================
A size cap derived from AVERAGE gas is still an average. You could sign 20,000
legs with a 1-hour TTL and be just as dead while sitting inside every cap.

So Pythia projects, from data it already stores:

    projected      = legs in this batch + every undelivered leg ahead of it
                     ('queued' + 'placed', across ALL batches)
    required_drain = projected / 0.49 legs per sec
    deadline       = the EARLIEST expires_at in this batch
    refuse if  now + required_drain > deadline

THE PROJECTION IS GLOBAL ON PURPOSE. A per-batch check would be evaded by the
obvious workaround — splitting 100,000 into four concurrent 25,000-leg batches —
and each would pass its own 14.2 h check while the aggregate blew past the
ceiling. It would fail on chain instead, which is strictly worse. Four
concurrent batches are refused; four sequential waves are not.

IT RUNS ON APPEND AS WELL AS FINALIZE, and that matters. Pythia's filler drains
queued legs with no `finalized` filter, so DELIVERY BEGINS AT YOUR FIRST APPEND,
not at finalize. A finalize-only check would announce a problem it had already
permitted — by then up to 25,000 legs are queued and being placed. Refused on
append, zero legs enter the system.

Consequence you should expect and not treat as a bug: if you append batch B
before finalizing batch A, A's finalize can be refused because B's queued legs
are genuinely ahead of it in the shared drain. INGEST SEQUENTIALLY —
create -> append -> finalize, one batch at a time.

The refusal never marks the batch finalized, so you can always remediate.

================================================================================
5 · DELIVERY-SIDE FIXES YOU GET FOR FREE
================================================================================
Three bugs that only appear at scale, all found by calculating rather than
reading, all fixed:

  A FRESH BATCH USED TO LAND ENTIRELY ON ONE NODE. Placement prefers "a target
  other than the item's prior target", and a never-placed leg has no prior
  target — so every leg of a fresh batch resolved to the same first eligible
  node. At 10,000 legs that is EXACTLY chainweb's maxNumPending, past which it
  SILENTLY TRUNCATES. A truncated insert still returns a request key, so those
  legs would have read as placed, never mined, and been indistinguishable from
  slow ones until TTL. Placement now rotates across the fleet.

  A TICK USED TO READ THE WHOLE BACKLOG. Up to 80,000 rows, each a ~4.2 KB
  signed command, JSON-parsed, then dialled sequentially — ~105 MB and ~17 min
  in one tick at 25,000 legs. A tick now reads and places at most 500,
  so memory is FLAT at any backlog size. 500/tick is ~33 legs/sec against a
  chain that drains ~0.73/sec: a 45x margin, so the bound costs you nothing.

  THE "PRESUMED LOST" THRESHOLD WAS A FIXED 30 MINUTES. A placed leg is
  requeued when it is piling-up (= not mined after 5 min) and older than that.
  But at 25,000 legs the drain is 14.2 HOURS, so EVERY healthy leg crosses 30
  minutes, gets requeued and re-offered — the batch never converges. The
  threshold is now max(30 min, drain x 1.5): ~38 min at your 753-leg evict,
  ~21 h at 25,000, unchanged below ~588 placed legs.

  (That last constant had already been raised 5 min -> 30 min once. Raising it
  again would have been the same mistake a third time.)

================================================================================
6 · WHAT YOU MUST CHANGE
================================================================================
  [ ] Cap your planner's per-batch fan at 25,000 and implement WAVES for
      anything larger. Sign each wave when its turn comes (section 2).
  [ ] Ingest one batch at a time: create -> append -> finalize -> drain.
      Do not append a second batch before finalizing the first (section 4).
  [ ] Treat "drained" as `queued === 0 && placed === 0`, never a finalize 200.
  [ ] Pass an explicit chunkSize until khronoton chunks by bytes — 100 is safe
      at any realistic envelope size. 1,000 now works too, but only because we
      sized the server cap to match it.
  [ ] Do NOT retry a 413 or a feasibility 400 unchanged. Both are deterministic:
      the identical request will be refused every time. The 2026-12-27 run
      retried an oversized body 1,494 times. Re-chunk, or wait for the backlog,
      or fail loudly.
  [ ] ALARM ON A BATCH THAT ACCEPTS NOTHING. After your appends, getBatchStatus
      should show queued == the number you sent. If it shows 0, fail the step
      immediately rather than finalizing and waiting. That one check would have
      caught the two-hour stall in seconds.
  [ ] Expect `placed`/`queued` to oscillate during a long drain. That is normal
      re-offering and is idempotent on chain. Only `expiredUndelivered` means
      "not delivered".

================================================================================
7 · WHAT WE STILL DO NOT DO
================================================================================
  - No rate limiting anywhere in Pythia. The per-tick bound is ours, not yours;
    nothing stops a key from opening many batches at once. The feasibility
    projection now makes that mostly self-defeating rather than merely
    expensive, but it is not a rate limiter and is not a substitute for one.
  - Batch intake is still ONE single-cmd HTTP request per leg, sequential.
    Request batching (many cmds per POST, as /broadcast already does) is known,
    scoped, and NOT done. It does not matter at your volumes: intake is ~33
    legs/sec against a chain that absorbs 0.73.
  - send / broadcast / poll / read still reject oversized bodies SILENTLY, with
    a bare message and no log line. Only the batch lane records refusals.

================================================================================
8 · THE FULL REFUSAL SET, AND WHAT EACH MEANS
================================================================================
Every one carries `code: "pythia_validation"`, names the real numbers, and is now
LOGGED on our side (grep `pythia batch: REJECTED`). None should ever be retried
unchanged — all are deterministic.

  413 over-capacity            this batch would exceed 25,000 items
  413 (body)                   over 8 MiB in one request
  400 legs-unreadable-ttl      a leg's meta.creationTime/meta.ttl could not be
                               read. Usually ttl serialised as "3600" (string)
                               instead of 3600 (number). Indices named.
  400 legs-expiry-too-far      a leg expires beyond chainweb's 172,800 s ceiling.
                               Usually creationTime in MILLISECONDS. Indices named.
  400 legs-already-expired     a leg's deadline is already past. Indices named.
  400 ttl-infeasible-on-append these legs cannot land before their own deadline.
                               Two variants: "the incoming volume is the problem,
                               at most N more legs fit" (act on N), or "WAIT for
                               the N legs ahead to drain — roughly X s (Y h)".
  400 ttl-infeasible           same, re-checked at finalize. Three variants,
                               including one that says BOTH your size and the
                               backlog are infeasible.
  400 count-mismatch           totalExpected != what you appended
  404 unknown-batch

A refusal NEVER appends anything and NEVER marks a batch finalized, so a refused
chunk can always be remediated and retried. The three per-leg doors name 0-based
indices WITHIN THAT CHUNK's cmds array, capped at 10 with "and N more".

================================================================================
9 · ONE LIMITATION WE ARE NOT HIDING
================================================================================
THE PROJECTION IS GLOBAL AND PYTHIA HAS NO TENANT MODEL.

It is scoped per chain (block gas is per chain), but within a chain one consumer
sitting at 25,000 legs can refuse every OTHER consumer for up to 35.4 h. You are
the largest consumer of this lane, so you are far more likely to CAUSE this than
to suffer it.

This is not new contention — before v3.5.0 those legs were accepted and then
silently expired undelivered, which is strictly worse. But it is now a visible
refusal, and the refused party is told to wait for work it can neither see nor
influence. The wait figure we quote is an estimate from the absorption rate; the
backlog can grow while they wait and nothing reserves their place in line.

A real fix is a product decision about tenancy, not a patch. Flagging it because
you are the consumer whose evict will trigger it.
