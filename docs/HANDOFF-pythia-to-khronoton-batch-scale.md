PYTHIA -> KHRONOTON-CORE: sizing, chunking and TTL must be derived, not constants
2026-12-28 · Pythia v3.5.0 (shipped) · supersedes HANDOFF-pythia-to-khronoton-chunking.md

================================================================================
0 · SUMMARY OF ASKS
================================================================================
  (a) chunk by BYTES, not by count                                    [carried over]
  (b) do not retry a 413 unchanged                                    [carried over]
  (c) surface the server's error body, not just the status            [carried over]
  (d) derive and clamp the TTL — THE ONE THAT BLOCKS ADOPTERS TODAY   [changed]
  (e) refuse to build a batch over 25,000; expose a wave API          [new]
  (f) validate per-leg TTL client-side                                [new]

(d) is urgent: Pythia v3.5.0 now enforces a minimum signed TTL, and the current
auto-widening formula produces values BELOW it for every batch over ~1,400 legs.
The Ouronet Hub cannot run its evict until this changes.

================================================================================
1 · WHY THIS REPLACES THE EARLIER HANDOFF
================================================================================
The previous note treated the problem as transport sizing. Working out what
actually happens at 10,000 and 100,000 legs turned up a hard physical ceiling
that no amount of chunking, concurrency or body-limit raising can move, and it
changes what the library should expose.

Two measured numbers bound everything:

  (i)  Chain 0 absorbs ~0.73 legs/sec at the hub's step-0 gas profile and ~0.49
       at its step-12 profile. From the hub's instrumented evict: 753 legs in
       ~30 min at 57% block fullness = 0.418/sec, so 0.73 at full blocks.
       Cross-check: 2,000,000 gas / 79,000 per leg = ~25 legs/block; 25/0.73 =
       ~34 s/block, consistent with chainweb's ~30 s cadence.

  (ii) A signed TTL cannot exceed 172,800 s (48 h), and it lives INSIDE the
       signed payload — fixed at signing, unextendable by anyone downstream.

Drain scales with size; the budget is constant. They cross at ~85,000 legs:

        legs | drain@0.49 | drain@0.73
     --------|------------|------------
      10,000 |    5.7 h   |    3.8 h
      25,000 |   14.2 h   |    9.5 h
      85,000 |   48.2 h   |   32.3 h    <- break-even
     100,000 |   56.7 h   |   38.1 h    <- undeliverable as one batch

A 100,000-leg single batch is undeliverable by any gateway. The consequence for
your API, which is the point of this handoff:

  TTL STARTS AT SIGNING, NOT AT SUBMISSION.

  If a caller signs 100,000 legs up front and feeds them through in four
  batches, the fourth batch's legs have burned ~40 h of their 48 h budget before
  anyone offers them to a node. The batching layer cannot fix that — by the time
  it sees a cmd the clock is already running.

  So large work MUST be signed in waves, each wave signed when its turn comes.
  That is a property of the SIGNING loop, not the delivery loop, which is why it
  belongs in khronoton's surface rather than in each adopter's bespoke code.

================================================================================
2 · THE ASKS IN DETAIL
================================================================================

(a) CHUNK BY BYTES, NOT BY COUNT.

    `appendToBatch` chunks at `config.chunkSize ?? 1000`. A count cannot predict
    a body size: a bare transfer cmd is ~450 B, a real signed {cmd,hash,sigs}
    envelope is 4,244 B (measured), a multi-signer cmd is larger. At 450 B,
    chunkSize 1000 is 450 KB; at 4,244 B it is 4.05 MiB. Same setting, 9x
    difference — and the 1 MiB version of that gap is what caused the
    2026-12-27 outage.

    Accumulate serialised cmds until the next would exceed a byte budget, then
    flush. Keep chunkSize as a secondary upper bound.

        maxChunkBytes default: 4 MiB   (half of Pythia's 8 MiB ceiling)
        chunkSize     default: 1000    (unchanged; now secondary)

    A single leg that alone exceeds the budget should go as a chunk of one and
    fail with the server's message, not be dropped or poison a chunk.

(b) DO NOT RETRY A 413 UNCHANGED.

    The outage retried an identical oversized body three times per leg — 1,494
    attempts, all deterministic failures. On 413: halve the chunk and retry once;
    if a chunk of one still 413s, fail fast with the server's message. Reserve
    blind retry for 5xx and transport errors. The same applies to every 400 in
    section 3 — all are deterministic.

(c) SURFACE THE SERVER'S ERROR BODY.

    Pythia's refusals carry `code: "pythia_validation"` and prose containing the
    real numbers, the offending leg INDICES, and the remedy. If the thrown error
    keeps only the status and a truncated body, the adopter cannot act on it.

(d) DERIVE AND CLAMP THE TTL.  *** BLOCKING ***

    TTL is auto-widened to `legs x 15 s`. Three problems, the third now fatal:

      - At 11,520 legs that is exactly 172,800 s, chainweb's hard ceiling. One
        leg more and EVERY command is rejected at admission.
      - At 10,000 legs it yields 41.7 h against a 5.7 h drain — 7x more generous
        than needed while sitting at 87% of a cliff.
      - IT IS NOW TOO SMALL where it matters. Pythia v3.5.0 refuses a batch whose
        projected drain plus recovery window exceeds its earliest leg expiry.
        At 1,400 legs `legs x 15 s` happens to clear it; above that it does not.

    Use instead:

        ttl = min(172800, ceil((legs / 0.49) * 2.5))

    2.5 is not a safety factor I picked. It is (1 + LOST_FACTOR), the exact
    margin Pythia's admission enforces: a lost leg is not convicted until
    1.5 x drain and then needs another 1.0 x drain to be re-placed and mined.
    Sign below it and the batch is refused at the door.

    REQUIRED MINIMUMS, verified end to end against the shipped store:

           100 legs ->       511 s  (0.1 h)
         1,000 legs ->     5,103 s  (1.4 h)
         5,000 legs ->    25,511 s  (7.1 h)
        10,000 legs ->    51,021 s  (14.2 h)
        20,000 legs ->   102,041 s  (28.3 h)
        25,000 legs ->   127,552 s  (35.4 h)   <- the cap

    Largest batch ANY legal TTL can satisfy: 33,868 legs. 33,869 needs 172,802 s,
    past the ceiling. Clamp hard at 172,800 regardless.

(e) REFUSE TO BUILD A BATCH OVER 25,000, AND EXPOSE A WAVE API.

    Pythia caps a batch at MAX_BATCH_ITEMS = 25,000 (14.2 h drain; with the
    recovery window reserved that is 127,551 s = 74% of the TTL ceiling). It also
    refuses at append AND finalize any batch whose projected drain — computed
    across the whole undelivered SAME-CHAIN backlog, not just that batch —
    exceeds the batch's earliest leg expiry. So splitting 100,000 into four
    CONCURRENT 25,000-leg batches does not evade it, and should not: it would
    fail on chain instead, which is worse.

    What the library should do:

      - Refuse at BUILD time to assemble a batch over 25,000 legs, naming the
        limit and pointing at the wave API. Failing locally beats a 413 after N
        round trips.
      - Provide a wave helper that SIGNS AND SUBMITS wave N+1 only after wave N
        has drained, so each wave gets a full TTL budget. Signing all waves up
        front defeats the entire purpose and is the single most likely way an
        adopter gets this wrong.
      - Treat "drained" as `queued === 0 && placed === 0` from `getBatchStatus`,
        never as a finalize 200.
      - Ingest one batch at a time. Because the projection spans the backlog,
        appending batch B before finalizing batch A can cause A's finalize to be
        refused — correctly, since B's legs are genuinely ahead of it.

    If you would rather not own wave orchestration, say so plainly and we will
    document it as the adopter's job — but then the first bullet becomes
    essential, because the failure it prevents is silent and only manifests
    hours later as expired legs.

(f) VALIDATE PER-LEG TTL CLIENT-SIDE.

    Pythia now has three per-leg doors (section 3). Two of them were accidental
    cross-consumer denial-of-service vectors before v3.5.0: a leg whose TTL
    cannot be read, or whose expiry is beyond the chain ceiling, was immune to
    the feasibility check at any size while still counting toward the projection
    that refuses every OTHER consumer of the shared gateway.

    Both are ordinary serialisation bugs:
        meta.ttl as the STRING "3600" instead of the number 3600
        meta.creationTime in MILLISECONDS (Date.now()) instead of seconds

    If khronoton asserts numeric, second-valued `meta.creationTime` and
    `meta.ttl` within the ceiling before sending, adopters never see these
    refusals at all. That is the better outcome for everyone, and it is a cheap
    check on your side.

================================================================================
3 · PYTHIA'S CONTRACT AS OF v3.5.0
================================================================================
  POST /stoachain/batch/<id>/append
      max cmds per append  : 1,000    -> 413
      max body             : 8 MiB    -> 413
      max items per BATCH  : 25,000   -> 413
      feasibility                     -> 400 (see below)

      THREE PER-LEG DOORS, each naming 0-based indices WITHIN THE CHUNK
      (capped at 10, then "and N more"), all 400:
        legs-unreadable-ttl    meta.creationTime/meta.ttl not numeric
        legs-expiry-too-far    expiry beyond 172,800 s from now
        legs-already-expired   deadline already past

  POST /stoachain/batch/<id>/finalize
      refuses WITHOUT finalizing when the projected drain of the whole
      undelivered same-chain backlog exceeds this batch's earliest leg
      expiry                          -> 400

  The same projection runs on APPEND, because delivery begins at the first
  append (the filler has no `finalized` filter) — so an infeasible run is
  refused with zero legs in the system rather than 25,000.

  Reason codes (all with `code: "pythia_validation"`):
      over-capacity 413 · legs-unreadable-ttl 400 · legs-expiry-too-far 400 ·
      legs-already-expired 400 · ttl-infeasible-on-append 400 ·
      ttl-infeasible 400 · count-mismatch 400 · already-finalized 400 ·
      unknown-batch 404

  A refusal appends nothing and finalizes nothing, so a refused chunk is always
  safely retryable once corrected.

  Other lanes, for contrast:
      POST /stoachain/send, /broadcast  : 1 MiB, bare "Request body too large"
      POST /stoachain/poll, /read       : 1 MiB, bare message
      POST /stoachain/simulate-batch    : 4 MiB, max 250 cmds, named 413

  All require `x-pythia-key`. There are no per-route scopes.

  Note the asymmetry deliberately: `broadcast` is still 1 MiB. Your 50-leg
  broadcast/batch cut is safe there (50 x 4.2 KB = 210 KB), but if that cut ever
  rises, broadcast will hit the same wall batch did.

================================================================================
4 · DELIVERY-SIDE CHANGES — NOTHING REQUIRED OF YOU
================================================================================
  - Placement rotates across the fleet, so a fresh batch no longer lands
    entirely on one node at chainweb's maxNumPending (where it silently
    truncates while still returning request keys).
  - A tick places at most 500 legs and READS at most 500 rows, so Pythia's
    memory is flat at any backlog size.
  - The presumed-lost threshold is derived from the placed backlog,
    max(30 min, drain x 1.5), latched so it cannot shrink mid-drain. At 25,000
    legs a fixed 30 min would have requeued every healthy leg forever.
  - A failed offer now costs the ITEM as well as the target, so a permanently
    failing row at the head of the FIFO can no longer stall all delivery.
  - Every refusal on the batch surface is logged.

================================================================================
5 · QUESTIONS BACK
================================================================================
  1. Is `chunkSize` intended as a transport-sizing knob or a semantic batch
     size? If the former, (a) is squarely your layer and the default should be
     byte-derived.

  2. Will you own wave orchestration (e)? If not, say so and we will document it
     as the adopter's responsibility — but please still take the build-time
     refusal, (b), (d) and (f), because those four are about failing fast and
     locally instead of hours later on chain.

  3. Is 0.49 legs/sec the right constant to bake into your TTL formula? It is
     chain 0 at the Ouronet Hub's step-12 gas profile. A deployment on a
     different chain or a different gas profile has a different rate, so you may
     want it injectable with that as the default rather than hardcoded.
