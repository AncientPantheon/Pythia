PYTHIA → OURONET HUB: answers for khronoton-core 0.37.0 batch adoption
Service version: v3.3.18 · 2026-12-26 · every value read from the shipped source

READ THIS FIRST — two of your six questions have answers that change the plan:

  Q1 is NOT a blocker. There are no per-route scopes in Pythia at all. Your existing
     linked connector key already works on every broadcast/batch route. Nothing to
     re-mint, nothing to grant.

  Q3's premise is wrong in BOTH directions, and the correction matters more than the
     number. "15s/tx" is not Pythia's pacing — 15s is the filler's TICK interval, and a
     tick drains as much of the backlog as the fleet has headroom for, not one item.
     But batch intake is also not parallel: it is ONE single-cmd HTTP request per leg,
     awaited sequentially, all aimed at ONE node. Measured, not inferred.
     Net: batch intake lands around 2-13 legs/sec depending on your node's round-trip
     time — well ABOVE your 0.41 legs/sec baseline, so not a regression. But see §3:
     your bottleneck is not intake at all.

Also: v3.3.18 (today) fixes two delivery defects found while answering you. Depend on
>= 3.3.18. Details in §7 — one of them re-offered every leg of a long drain repeatedly,
and it would have hit your 753-leg workload directly.

================================================================================
1. CONNECTOR SCOPE — your existing key is sufficient. Not a blocker.
================================================================================
  Source: connectors/auth/gateMiddleware.ts, stats/operational.ts

  Pythia has NO scope model. The gate does exactly one thing:

      const key = effectiveKey(c);
      const { consumer } = resolveConsumer(key);
      if (consumer === "direct") -> 401

  Any key that resolves to a recognised consumer — ephemeral, permanent or env —
  passes EVERY gated relay route. There is no per-route capability, no grant, no
  upgrade path, because there is nothing to upgrade.

  So: the same `x-pythia-key` you use today for /pyth/report works unchanged on
  broadcast, batch, append, finalize and the batch status GET. Your existing 401
  self-heal on "invalid or expired connector key" is exactly right and covers all
  of them — that string is emitted by the same middleware for all these paths.

  One consequence worth stating plainly: because there are no scopes, that key is
  as privileged on the relay lanes as any other key. Treat it accordingly.

================================================================================
2. baseUrl AND THE EXACT PATHS
================================================================================
  YES — same gateway, same origin as `pythiaGatewayUrl()`. It is one Hono app; the
  batch routes are registered on the same instance that serves /pyth/report. If
  /pyth/report is reachable, these are reachable.

  The five surfaces, byte-exact (routes/batch.ts, routes/broadcast.ts):

      POST /stoachain/broadcast
      POST /stoachain/batch
      POST /stoachain/batch/<batchId>/append
      POST /stoachain/batch/<batchId>/finalize
      GET  /stoachain/batch/<batchId>

  All five are gated by RELAY_WRITE_PATH:
      /^\/([^/]+)\/(broadcast|batch)(?:\/[^/]+(?:\/(?:append|finalize))?)?$/
  so all five require `x-pythia-key`, INCLUDING the status GET. "It's only a read"
  is the natural assumption and it is wrong here; only /stoachain/read is exempt.

  *** ONE THING TO CHECK ON YOUR SIDE ***
  `@ancientpantheon/pythia-client` (3.2.0) has NO batch methods — its surface is
  read/send/broadcast/poll only. So `withPythiaBatching`'s five methods are
  khronoton-core's own HTTP, not the SDK's. That means the SDK's 401 self-heal is
  NOT inherited: khronoton must implement the re-mint-and-retry-once itself for all
  five calls. Please verify that explicitly — a key that expires mid-batch would
  otherwise fail `append` and strand a half-built batch.

  *** CORRECTED 2026-12-27 (v3.4.2) — THIS SECTION WAS WRONG AND IT CAUSED AN
      OUTAGE. It said every route above was capped at 1 MB with a bare
      {"error":"Request body too large"}. True at the time, and wrong by design:
      a 498-leg append was rejected 1,494 times and a 753-leg evict hung for two
      hours. As of v3.4.2 the batch lane has its OWN ceiling of 8 MiB and a hard
      cap of 1000 cmds per append, and BOTH 413s name the observed value, the
      limit and the remedy, with code "pythia_validation". The other relay routes
      (send/broadcast/poll/read) remain at 1 MB with the bare message. ***

================================================================================
3. DELIVERY THROUGHPUT — the decisive answer, and it is not what you asked about
================================================================================
  Source: broadcast/batchFiller.ts (measured with a probe, not read off comments)

3.1 What batch delivery actually does
  Per 15s tick: sweep expired -> estimate per-target headroom (10,000 pending per
  node, chainweb's own `maxNumPending`) -> read at most that many queued legs ->
  then, for each leg:

      await submitFn(target, [item.cmd], chainId, fetch)   // ONE leg per request

  Sequential. One leg per HTTP request. And because placement prefers a target
  other than the leg's own PRIOR target, and a never-placed leg has none, every leg
  of a fresh batch resolves to the same first eligible target.

  Measured on a simulated 9-target fleet with 753 queued legs:
      TOTAL REQUESTS: 753
      PER TARGET:     [["upload-a", 753]]
  i.e. 753 sequential requests, all to one node, zero to the other eight.

  So the honest intake model is:
      time to place N legs  ~=  N x (round-trip time to that one node)
  At 100ms RTT that is ~75s for 753 legs (10 legs/sec). At 500ms, ~6.3 min
  (2 legs/sec). I cannot measure your node's RTT from here — plug in your own.

  Either way it is 5-25x your current 0.41 legs/sec. **Batch is not an intake
  regression.** The "15s/tx" figure in the 0.37.0 handoff does not correspond to
  anything in Pythia; please correct it there.

3.2 Why none of that is your bottleneck — derived from YOUR numbers
  You measured step 0 at 753 legs / ~30 min = 0.418 legs/sec, with blocks averaging
  57% of the 2M gas budget. Those two facts together give the ceiling:

      at 57% fullness you achieved   0.418 legs/sec
      at 100% fullness that implies  0.418 / 0.57  =  ~0.73 legs/sec
      cross-check: 2,000,000 / 79,000 avg = ~25 legs per block
                   25 legs / 0.73 per sec = ~34s per block  <- consistent with a
                   ~30s chainweb cadence, so the arithmetic hangs together

  So chain 0 can absorb roughly **0.73 legs/sec at step-0 gas** (79k avg) and
  roughly **0.49 legs/sec at step-12 gas** (119k avg; 2M/119k = ~17 legs/block).

  Your intake (0.41) and your throughput (0.418) being nearly identical is the
  tell: **intake was the limiter, which is exactly why your blocks were only 57%
  full.** You were feeding the mempool at about the rate it drained, so every
  block that could have been fuller, wasn't.

  Expected effect of routing through Pythia, either lane: the mempool stays
  continuously stocked, block fullness moves toward your measured 99% peak, and
  step 0 goes from ~30 min toward **~17-18 min**. 1201 legs end-to-end goes from
  58.2 min toward ~27-30 min. These are projections from your data, not promises.

  THE CEILING IS GAS, NOT PYTHIA. No transport change beats ~0.73 legs/sec on
  chain 0 at your gas profile. If you need better than that, the lever is gas per
  leg, not delivery.

3.3 broadcast vs batch for a 753-leg fan — they are not the same mechanism
  `broadcast` shards your cmds round-robin across every reachable target and fires
  the shards in PARALLEL (`Promise.allSettled`), and each shard is ONE request
  carrying MANY cmds. 753 legs across 9 targets = 9 parallel requests of ~84 cmds.
  That is sub-second intake, versus minutes for batch.

  It is still probably not what you want for the evictor:
      broadcast -> fire-and-forget. No durability, no retry. A failed shard gives
                   you `null` in that slot of `requestKeys`, index-aligned, and
                   retrying it is YOUR job. Also 753 x ~450B = ~340KB, which does
                   fit under the 1 MB limit, so one call is physically possible.
      batch     -> on disk, survives restart, re-offered until mined or TTL. Keys
                   are never returned to you; you read the batch status instead.

  Recommendation: **keep batch for the 753-leg steps.** Its intake (2-13 legs/sec)
  already exceeds the chain ceiling (0.73) by 3-18x, so you pay nothing for the
  durability. Use broadcast for the small 2..50 steps, where its parallel single
  round-trip is a genuine latency win and losing custody costs little.

================================================================================
4. SINGLE-CHAIN PACING (chain 0)
================================================================================
  - There is NO chain-0-specific pacing, and no per-chain concurrency control. The
    chainId is per-batch; the filler reads queued legs across ALL batches each tick
    and does not partition by chain.
  - There is NO nonce ordering, because Pact has no account nonce. Batch preserves
    SUBMISSION order (FIFO by sequence) and makes **no mining-order guarantee**.
    If any eviction legs are order-dependent, batch will not serialise them — see
    §C of addendum 1 (submit -> poll until mined -> sign the next).
  - Headroom is counted per node against 10,000 pending. For 753 legs on one node
    that is 7.5% of one node's capacity, so capacity is a non-issue for you.
  - Will blocks be fuller than your direct path? Yes, for the reason in §3.2: the
    limiter was your intake rate, and Pythia's is higher. Pythia does not "pace"
    toward fullness deliberately — it simply offers legs as fast as it can until
    headroom runs out, which is what keeps the mempool stocked.
  - Batch delivery does NOT gas-filter. `broadcast` skips a target whose gasLimit
    is below a cmd's declared `meta.gasLimit` and reports it in `excludedByGas`;
    the batch filler has no such check, so an over-limit leg is offered and
    rejected by the node. Your max leg is 183k against a 2M budget, so this cannot
    bite you — stated only so you do not go looking for `excludedByGas` on batch.

================================================================================
5. EXPIRY RATE AND RECONCILER CADENCE
================================================================================
  Mechanics (broadcast/batchStore.ts, broadcast/ttl.ts):
  - TTL lives INSIDE your signed payload. Pythia cannot extend or repair it.
    expired <=> nowSeconds > creationTime + ttl (strictly greater).
    Hard ceiling: 172800s (2 days).
  - `sweepExpired` flips only `state = 'queued'` rows whose `expires_at` has passed,
    in one indexed UPDATE, BEFORE anything is offered to a node. A leg past its TTL
    never reaches a node, not even once.
  - A PLACED leg is not swept directly. It becomes `piling-up` after 5 minutes
    pending, the filler requeues it, and the sweep catches it on the next tick.
  - A leg whose `meta.creationTime`/`meta.ttl` are not numeric gets
    `expires_at IS NULL` and is NEVER swept — it sits queued forever and never
    appears in `expiredUndelivered`. Assert numeric meta in a unit test on your
    serialiser; this fails silently, not loudly.

  Expected expiry rate for your workload: **approximately zero**, provided TTL
  comfortably exceeds drain time. At ~18-25 min drain and a 2h+ TTL you have ~5x
  headroom. Expiry becomes real only if the fleet is down or chain 0 is congested
  for longer than your TTL.

  Recommended reconciler cadence:
  - Poll `GET /stoachain/batch/<batchId>` every **60s** while a batch is in flight.
    The filler ticks at 15s and `piling-up` needs 5 min, so nothing meaningful
    changes faster than that. 60s over a 20-min drain is ~20 gated requests.
  - Stop when `queued === 0 && placed === 0`. Completion is NOT a finalize 200.
  - Run `reconcileExpiredBatchLegs` on COMPLETION rather than on a timer. There is
    nothing to reconcile before the batch settles, and `expiredUndelivered` is
    final only once it has.
  - Do NOT poll per-key /stoachain/poll for batch work. Correct for send/broadcast,
    wrong tool for 753 keys.

  *** TWO RETENTION TRAPS ***
  - A completed batch's summary (counters + `expiredUndelivered`) is readable for
    **30 days**, then GET returns 404.
  - An INCOMPLETE batch is deleted **7 days after CREATION**, and that rule keys on
    `completed_at IS NULL AND created_at < cutoff` — it does NOT check `finalized`.
    So a correctly finalized batch that is still draining, or stuck, is deleted at
    day 7 along with its items and its expired list. At your volumes drain time
    cannot reach 7 days, but a leg with unparseable meta (above) means the batch
    NEVER completes and is deleted at day 7. Treat "batch still incomplete after
    several days" as an alarm in YOUR system.

  *** EXPECT RE-OFFER CHURN, IT IS NORMAL ***
  A leg placed but unmined for >5 min is marked `piling-up`, requeued, and offered
  again. With a 15-25 min drain, most legs will cycle placed -> queued -> placed
  several times. This is idempotent on chain (same signed cmd = same hash = same
  request key, so chainweb dedups) and costs only round-trips, but your status
  polling WILL show `queued` and `placed` oscillating. Do not treat that as an
  error, and do not rebuild those legs — only `expiredUndelivered` means "not
  delivered".

================================================================================
6. WHAT TO SET DIFFERENTLY FROM 0.37.0 DEFAULTS
================================================================================
  chunkSize 1000 -> SAFE as of v3.4.2. Previously this entry read
      "1000 x ~450B = ~450KB, comfortably under 1 MB". THE 450B WAS INVENTED and
      it is ~9x too small: a real signed {cmd,hash,sigs} envelope is 4,244 bytes
      (measured). 1000 legs is therefore ~4.05 MiB, which the then-1 MB cap
      rejected — this single wrong number is what stalled the 2026-12-27 evict.
      v3.4.2 raises the batch ceiling to 8 MiB and caps appends at 1000 cmds,
      chosen to EQUAL khronoton's default so the default is always valid.
      Against a pre-3.4.2 Pythia, pass chunkSize: 100 explicitly.

  broadcast/batch cut at 50 -> KEEP. It is well chosen, for a better reason than
      size: below the cut, broadcast's parallel multi-cmd shards are a real latency
      win; above it, you want the custody. See §3.3.

  TTL -> your auto-widening is over-generous but safe. 753 x 15s = 3.1 h against a
      drain of ~20 min. Harmless. BUT the formula breaks at scale: 11,520 legs x
      15s = 172,800s = exactly the 2-day chain ceiling, and anything larger
      computes a TTL chainweb will reject at admission. Clamp it to
      MAX_CHAIN_TTL_SECONDS (172800) in khronoton, and consider deriving it from
      the real ceiling instead: legs / 0.73 per sec x a 4-6x safety factor gives
      ~2-3 h for 753 legs, which is both honest and well clear of the ceiling.

  Per-leg gas spread (79k-183k) -> no action. Nothing in the batch path gas-filters
      (§4), and every value is far under the 2M budget. Worth knowing only that
      your step-12 profile (119k avg) has a ~33% lower chain ceiling than step 0's,
      so expect step 12 to take proportionally longer per leg.

  One genuine suggestion: **order your steps by gas ascending** if the planner
      allows it. At a fixed block-gas budget, cheaper legs mine more per block, so
      front-loading them gets more of the batch settled earlier and shortens the
      window in which anything can expire.

================================================================================
7. WHAT v3.3.18 CHANGED (depend on >= 3.3.18)
================================================================================
  Both found by measuring the filler while answering you, both would have hit your
  753-leg workload.

  (a) Overlapping ticks re-offered every leg they had not yet reached.
      `tick()` awaits one round-trip per leg, so a long drain outlives the 15s
      interval — and setInterval does not wait. The next tick read the same rows
      the in-flight tick had not reached (still `queued` until it gets to them) and
      offered them again. Measured before the fix: two overlapping ticks offered 20
      legs 40 times, interleaved one-for-one. A 753-leg drain spans enough ticks for
      each leg to be re-offered many times over. Nothing executed twice on chain
      (hash dedup), but the duplicate round-trips compounded against the single node
      the backlog was already pointed at. `tick()` is now reentrant-safe.

  (b) One dead-but-listed node could absorb an entire batch, indefinitely.
      Because every leg of a fresh batch resolves to the same first eligible target
      (§3.1), an unreachable-but-still-enabled target consumed the whole backlog one
      failed round-trip at a time, left every leg queued, and repeated it every tick
      forever. Verified: 3 legs, 2 targets, first one dead -> all 3 went to the dead
      node. A target whose delivery attempt fails is now skipped for the rest of
      that tick and retried on the next one.

  Neither fix changes the intake RATE. Batch is still one single-cmd request per
  leg, sequential, concentrated on one node. Request batching (many cmds per POST,
  as broadcast already does) plus bounded concurrency is known, scoped future work
  and is NOT in 3.3.18.

================================================================================
8. CHECKLIST BEFORE YOU SHIP THE WIRING
================================================================================
  [ ] `x-pythia-key` is sent on all five surfaces, INCLUDING the status GET.
  [ ] khronoton implements its own 401 re-mint-and-retry-once on all five — the
      pythia-client self-heal is NOT inherited (§2).
  [ ] Pythia version >= 3.3.18.
  [ ] chunkSize validated against a measured leg size, not assumed (§6).
  [ ] TTL clamped to 172800s (§6).
  [ ] Completion tested as `queued === 0 && placed === 0`, never as a finalize 200.
  [ ] `finalizeBatch` passes the TRUE intended count; a mismatch 400 is treated as a
      lost chunk, not retried blindly.
  [ ] Status poll at ~60s, not tighter; reconcile on completion, not on a timer.
  [ ] `placed`/`queued` oscillation is NOT treated as failure (§5).
  [ ] Unit test asserts `meta.creationTime` and `meta.ttl` are NUMBERS in the
      serialised cmd string — this one fails silently (§5).
  [ ] "Batch incomplete after N days" raises an alarm in the hub, not in Pythia.
  [ ] Any order-dependent legs are NOT routed through batch (§4).

================================================================================
9. OPEN QUESTION BACK TO YOU
================================================================================
  Your 57% block fullness and your 0.41 legs/sec intake being nearly identical to
  your 0.418 legs/sec throughput is the most informative number in your handoff: it
  says the chain was waiting on you. Before you flag-gate batch off for the big fan
  on throughput grounds, it is worth measuring ONE 753-leg step through batch and
  reporting back (a) wall clock from finalize to all-mined, (b) observed block
  fullness, (c) the node round-trip time you see. That turns every projection in
  §3.2 into a measurement, and it tells us whether request batching is worth
  prioritising on our side.
