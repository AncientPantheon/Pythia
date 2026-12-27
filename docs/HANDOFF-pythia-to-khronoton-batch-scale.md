PYTHIA -> KHRONOTON-CORE: batch sizing, chunking and TTL must be derived, not constants
2026-12-28 · Pythia v3.5.0 (shipped) · supersedes HANDOFF-pythia-to-khronoton-chunking.md

================================================================================
0 · WHY THIS REPLACES THE EARLIER HANDOFF
================================================================================
The previous note asked you to chunk by bytes and stop retrying 413s blindly.
Both still stand (sections 2a and 2b). But it treated the problem as transport
sizing, and that was too small a frame. Working out what happens at 10,000 and
100,000 legs turned up a hard physical ceiling that no amount of chunking,
concurrency or body-limit raising can move, and it changes what the library
should expose.

================================================================================
1 · THE CEILING, AND WHY 100,000 LEGS IS NOT A BIG BATCH BUT AN IMPOSSIBLE ONE
================================================================================
Two measured numbers bound everything:

  (i)  Chain 0 absorbs ~0.73 legs/sec at the hub's step-0 gas profile and
       ~0.49 legs/sec at its step-12 profile. Derived from the hub's own
       instrumented evict: 753 legs in ~30 min at 57% block fullness =
       0.418/sec, so 0.418/0.57 = 0.73 at 100%. Cross-check: 2,000,000 gas
       budget / 79,000 per leg = ~25 legs/block, 25/0.73 = ~34 s per block,
       consistent with chainweb's ~30 s cadence.

  (ii) A signed command's TTL cannot exceed 172,800 s (48 h). It lives INSIDE
       the signed payload, fixed at signing time. Nobody downstream can extend,
       repair or renegotiate it.

Drain time scales linearly with batch size. The TTL budget is a constant. They
cross:

        legs | drain@0.49 | % of 48h | drain@0.73 | % of 48h
     --------|------------|----------|------------|----------
       1,000 |    0.6 h   |     1 %  |    0.4 h   |     1 %
      10,000 |    5.7 h   |    12 %  |    3.8 h   |     8 %
      25,000 |   14.2 h   |    30 %  |    9.5 h   |    20 %
      50,000 |   28.3 h   |    59 %  |   19.0 h   |    40 %
      85,000 |   48.2 h   |   100 %  |   32.3 h   |    67 %
     100,000 |   56.7 h   |   118 %  |   38.1 h   |    79 %

Break-even is 84,672 legs at the conservative rate, 126,144 at the optimistic
one. **A 100,000-leg single batch is undeliverable at the measured rate and has
no safety margin even at the optimistic one.** The trailing legs expire before
the chain can reach them.

This is not a Pythia limit, a khronoton limit or a hub limit. It is arithmetic
between a chain's absorption rate and its own TTL ceiling.

THE CONSEQUENCE FOR YOUR API, which is the whole point of this handoff:

  TTL STARTS AT SIGNING, NOT AT SUBMISSION.

  If a caller signs 100,000 legs up front and feeds them through in four
  batches, the fourth batch's legs have already burned ~40 h of their 48 h
  budget sitting in memory before anyone offers them to a node. The batching
  layer cannot fix that, because by the time it sees a cmd the clock is running.

  So large work MUST be signed in waves, each wave signed when its turn comes.
  That is a property of the SIGNING loop, not the delivery loop — which means it
  belongs in khronoton's surface, not in each adopter's bespoke orchestration.

================================================================================
2 · THE ASK
================================================================================

(a) CHUNK BY BYTES, NOT BY COUNT.   [carried over, still open]

    `appendToBatch` chunks at `config.chunkSize ?? 1000`. A count cannot predict
    a body size: a bare transfer cmd is ~450 B, a real signed {cmd,hash,sigs}
    envelope is 4,244 B (measured), a multi-signer cmd is larger. At 450 B,
    chunkSize 1000 is 450 KB; at 4,244 B it is 4.05 MiB. Same setting, 9x
    difference.

    Accumulate serialised cmds until the next would exceed a byte budget, then
    flush. Keep chunkSize as a secondary upper bound.

        maxChunkBytes default: 4 MiB   (half of Pythia's 8 MiB ceiling)
        chunkSize     default: 1000    (unchanged; now secondary)

    A single leg that alone exceeds the budget should go as a chunk of one and
    be allowed to fail with the server's message, not be dropped or allowed to
    poison a chunk.

(b) DO NOT RETRY A 413 UNCHANGED.   [carried over, still open]

    The 2026-12-27 outage retried an identical oversized body three times per
    leg — 1,494 attempts, all deterministic failures. On 413: halve the chunk
    and retry once; if a chunk of one still 413s, fail fast with the server's
    message. Reserve blind retry for 5xx and transport errors.

(c) SURFACE THE SERVER'S ERROR BODY.   [carried over, still open]

    Pythia's refusals now carry `code: "pythia_validation"` and prose with real
    numbers in it. If the thrown error keeps only the status and a truncated
    body, an adopter cannot act on it.

(d) CLAMP THE TTL, AND DERIVE IT FROM THROUGHPUT RATHER THAN LEG COUNT.

    TTL is auto-widened to `legs x 15 s`. Two problems:

      - At 11,520 legs that is exactly 172,800 s, chainweb's hard ceiling. One
        leg more and EVERY command in the batch is rejected at admission. The
        failure is total and the cause is non-obvious.
      - At 10,000 legs it yields 41.7 h against a measured drain of 5.7 h — 7x
        more generous than needed while sitting at 87% of a cliff.

    Suggested: clamp hard at 172,800, and derive from absorption rather than a
    per-leg constant:

        ttl = min(172800, ceil((legs / 0.49) * 2.5))

    2.5 is not a safety factor I picked — it is (1 + LOST_FACTOR), the exact
    margin Pythia's admission check now enforces, because a lost leg needs
    1.5 x drain before it is even convicted and another 1.0 x to be re-placed
    and mined. Sign below it and the batch is refused at the door.

    *** CONCRETE REQUIRED MINIMUMS, verified end to end against the shipped store:
          1,000 legs ->   5,103 s (1.5 h)
         10,000 legs ->  51,021 s (14.2 h)
         25,000 legs -> 127,552 s (35.4 h)   <- the cap
        Largest batch ANY legal TTL can satisfy: 33,868 legs.
        (33,869 needs 172,801.02 s, just past chainweb's ceiling.)

(e) EXPOSE A WAVE API, AND REFUSE TO BUILD A BATCH LARGER THAN ONE WAVE.

    This is the new ask and the most important one.

    Pythia now caps a batch at MAX_BATCH_ITEMS = 25,000. At the conservative
    absorption rate that is a 14.2 h drain, and with the recovery window
    reserved it consumes 127,551 s = 74% of the 172,800 s TTL ceiling.
    Over that, `append` returns 413. Pythia ALSO refuses at `finalize` any batch
    whose projected drain — computed across the WHOLE undelivered backlog, not
    just that batch — exceeds the batch's own earliest leg expiry. So splitting
    100,000 into four concurrent 25,000-leg batches does not evade it, and
    should not: it would fail on chain instead, which is worse.

    What the library should do:

      - Refuse at BUILD time to assemble a batch over 25,000 legs, with an error
        naming the limit and pointing at the wave API. Failing locally beats a
        413 after N round trips.
      - Provide a wave helper that, for work larger than one wave, SIGNS AND
        SUBMITS wave N+1 only after wave N has drained. Each wave's legs then
        get a full TTL budget. Signing all waves up front defeats the entire
        purpose and is the single most likely way an adopter gets this wrong.
      - Treat "drained" as `queued === 0 && placed === 0` from `getBatchStatus`,
        never as a finalize 200.

    If you would rather not own wave orchestration, say so plainly and we will
    document it as the adopter's job — but then (e)'s first bullet (refuse to
    build an oversized batch) becomes essential, because the failure mode we are
    protecting against is silent and only manifests hours later as expired legs.

================================================================================
3 · PYTHIA'S CONTRACT AS OF v3.5.0
================================================================================
  POST /stoachain/batch/<id>/append
      max cmds per append : 1,000     -> 413 code pythia_validation
      max body            : 8 MiB     -> 413 code pythia_validation
      max items per BATCH : 25,000    -> 413 code pythia_validation
      every message names the observed value, the limit and the remedy

      THREE PER-LEG DOORS, each naming 0-based indices WITHIN THE CHUNK
      (capped at 10, then "and N more") -> 400 code pythia_validation:
        legs-unreadable-ttl   meta.creationTime/meta.ttl not numeric
                              (ttl as the STRING "3600" is the usual cause)
        legs-expiry-too-far   expiry beyond 172,800 s from now
                              (creationTime in MILLISECONDS is the usual cause)
        legs-already-expired  deadline already past

      Both of the first two were accidental cross-consumer DoS vectors before
      v3.5.0: such a leg is immune to the feasibility check at any size while
      still counting toward the projection that refuses every OTHER caller.
      If khronoton validates these client-side before sending, adopters never
      see them — which is the better outcome for everyone.

  POST /stoachain/batch/<id>/finalize
      refuses, WITHOUT finalizing, when the projected drain of the whole
      undelivered SAME-CHAIN backlog exceeds this batch's earliest leg expiry
                                      -> 400 code pythia_validation
      The same projection also runs on APPEND, because delivery begins at the
      first append (the filler has no `finalized` filter) — so an infeasible
      run is refused with zero legs in the system rather than 25,000.

  POST /stoachain/batch, status GET   : 8 MiB ceiling
  POST /stoachain/send, /broadcast    : 1 MiB, bare "Request body too large"
  POST /stoachain/poll, /read         : 1 MiB, bare message
  POST /stoachain/simulate-batch      : 4 MiB, max 250 cmds, named 413

  All require `x-pythia-key`. There are no per-route scopes.

  Delivery-side changes you do not have to do anything about, but should know:
    - placement now rotates across the fleet, so a fresh batch no longer lands
      entirely on one node at chainweb's maxNumPending
    - a tick places at most 500 legs and READS at most 500 rows, so memory is
      flat at any backlog size
    - the presumed-lost threshold is derived from the placed backlog
      (max(30 min, drain x 1.5)) instead of a fixed 30 min, which at 25,000 legs
      would otherwise have requeued every healthy leg forever

================================================================================
4 · ONE QUESTION BACK
================================================================================
Is `chunkSize` meant as a transport-sizing knob or as a semantic batch size? If
the former, (a) is squarely your layer. If you consider sizing the adopter's
responsibility, say so and we will document it as a required setting with a
measured byte budget — but please still take (b), (d) and (e), because those
three are about failing fast and locally instead of hours later on chain.
