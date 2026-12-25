PYTHIA TRANSACTION INTAKE — VERIFICATION SPECIFICATION
Service version: v3.3.17 · Generated 2026-12-25, reconfirmed 2026-12-26 from the shipped source
Audience: the OuronetUI agent and the Khronoton Core agent

PURPOSE
  This is a VERIFICATION document, not a migration guide. Every value below is read from
  Pythia's shipped source, with the file that defines it named, so you can diff your
  sender against it and prove conformance rather than assume it. Where a string is quoted,
  it is byte-exact.

  If your implementation disagrees with anything here, this document is right and your
  code is wrong — unless the service version above is older than what you are calling, in
  which case ask for a regenerated spec.

================================================================================
0. WHAT CHANGED, AND WHEN
================================================================================
  v3.3.14  broadcast + all batch routes became GATED (§2). Previously ungated.
  v3.3.15  referenceTags element types validated (§5.2). Previously: object/boolean
           caused an opaque 500, a number was silently stored as a number.
  v3.3.16  organ-version adoption on deploy. NO consumer-visible contract change.
  v3.3.17  public mempool view (`GET /api/mempool`, `GET /api/mempool/key/:requestKey`).
           NO consumer-visible contract change to ANY route in this spec — §1-§11 are
           unchanged and reconfirmed against the shipped source at this version. The two
           new endpoints are read-only observability, ungated, and are NOT part of the
           intake path; you do not need to call them. If you want them:
             GET /api/mempool  -> {fleet:{pending,mined,pilingUp,capacity,nodes,utilisation},
                                   upload:{...}, observation:{...},
                                   nodeLoad:[{share,pilingUp}]}   // anonymised, no node identity
             GET /api/mempool/key/<requestKey>
                               -> 200 {requestKey,status,placedAt,blockHeight?}
                                  404 {"code":"pythia_validation","error":"unknown request key"}
           `status` is one of "pending" | "mined" | "piling-up" ("piling-up" = still unmined
           after 5 minutes). This is a convenience view, NOT a substitute for §9.2: for batch
           work poll GET /stoachain/batch/<batchId>, and note the mempool observer evicts a
           key after 5 days (PLACEMENT_RETENTION_MS), so it is not a durable record.

  If you integrated before v3.3.14, items 1 and 2 are BREAKING for you.

================================================================================
1. TRANSPORT
================================================================================
  Base path segment is literally "stoachain" on every route below. Network id is
  "stoa" (dial/dial.ts). All ouronet-ns traffic is chain 0.

  Content-Type: application/json on every POST.
  Body limit:   1 MB (1048576 bytes) on EVERY route in this spec.
                Source: routes/relay.ts  MAX_RELAY_BODY_BYTES = 1024 * 1024
                Exceeded -> 413 {"error":"Request body too large"}
                NOTE: this body has NO "code" field. Do not match on code here.

================================================================================
2. AUTHENTICATION — header, exact failures, exact coverage
================================================================================
  Header:  x-pythia-key: <connector key>
  Source:  stats/operational.ts  CONSUMER_HEADER = "x-pythia-key"

2.1 GATED PATHS (key required)
  Source: stats/operational.ts  RELAY_WRITE_PATH
    /^\/([^/]+)\/(broadcast|batch)(?:\/[^/]+(?:\/(?:append|finalize))?)?$/
  Source: stats/operational.ts  OPERATIONAL_PATH
    /^\/([^/]+)\/(read|send|poll)$/   (read is exempt, see 2.3)

  Requires x-pythia-key:
    POST /stoachain/send
    POST /stoachain/poll
    POST /stoachain/broadcast
    POST /stoachain/batch
    POST /stoachain/batch/<batchId>/append
    POST /stoachain/batch/<batchId>/finalize
    GET  /stoachain/batch/<batchId>          <-- YES. The status read is gated too.

  THE MOST COMMON INTEGRATION BUG: omitting the key on the status GET because it
  "is only a read". It is not exempt. Only /stoachain/read is.

2.2 EXACT FAILURE BODIES (connectors/auth/gateMiddleware.ts)
  No key presented at all:
    401 {"error":"a valid connector API key is required"}
  Key presented but unknown / expired / orphaned:
    401 {"error":"invalid or expired connector key"}

  These two strings are DIFFERENT ON PURPOSE and you must branch on them:
    - The second string is what the official client SDK's 401 self-heal matches
      (transport.ts INVALID_KEY_ERROR). A refreshable key source should invalidate,
      re-mint, and retry ONCE on this string.
    - The first means there is nothing to self-heal. Do not retry; fix your config.
  Neither 401 body carries a "code" field.

2.3 NOT GATED
    POST /stoachain/read     keyless public dirty read (Pact /local), still metered
    GET  /healthz
    /api/*
  Do not send a key where it is not needed; it changes usage attribution.

================================================================================
3. ERROR ENVELOPE
================================================================================
  Source: routes/errorEnvelope.ts
  Pythia's OWN errors carry a stable "code" discriminator alongside "error":
    pythia_validation          400 (and 404, see §5.3/5.4) — your request is malformed
    pythia_unsupported_chain   chain not served
    pythia_upstream            node error wrapped by Pythia
    pythia_pool_exhausted      no usable node (502 on poll)
    pythia_no_broadcast_target 503, broadcast only (§4.2)

  A node's own error body is forwarded VERBATIM and carries NO "code".
  Branch on the presence of "code" to tell "Pythia rejected me" from "the chain
  rejected me". Do not sniff the human-readable message to make that distinction.

  Exceptions that carry no code (match on status instead):
    413 Request body too large
    401 both auth bodies

================================================================================
4. CHOOSING A LANE
================================================================================
  1 transaction         -> POST /stoachain/send
  2..~50                -> POST /stoachain/broadcast
  more than ~50         -> the batch API (§5)

  These are guidance, not enforcement. The hard constraints are the 1 MB body
  limit and §7.

4.1 POST /stoachain/send          (routes/send.ts)
  Request:   { "chainId": <0-9, optional, default 0>, "cmds": [ <signed cmd>, ... ] }
  Behaviour: relays { cmds } VERBATIM to one Upload-Pool node, tried one after the
             other on failure. Returns the node's response VERBATIM.
  cmds must be a non-empty array or -> 400 pythia_validation (§6.1).

4.2 POST /stoachain/broadcast     (routes/broadcast.ts)
  Request:   { "chainId": <0-9, optional, default 0>, "cmds": [ <signed cmd>, ... ] }
  Behaviour: splits cmds ROUND-ROBIN across every currently reachable target
             (Upload Pool + Observation Pool) and fires all shards in PARALLEL.
             One target failing never fails the call.
  Success -> 200:
    {
      "chainId": 0,
      "requestKeys": ["<key>", null, "<key>", ...],   // INDEX-ALIGNED to your cmds
      "excludedByGas": [3, 7],                        // indexes into your cmds
      "perSource": [
        { "sourceId":"node-a", "url":"https://...", "pool":"upload",
          "shardSize":12, "accepted":12 },
        { "sourceId":"node-b", "url":"https://...", "pool":"observation",
          "shardSize":11, "accepted":0, "failure":"status 503: ..." }
      ]
    }
  VERIFY THESE THREE THINGS:
    (a) requestKeys is index-aligned to the cmds you sent and MAY CONTAIN null.
        A null means that cmd's shard failed. It was NOT accepted. Treat null as
        "not delivered", never as "pending".
    (b) excludedByGas lists cmd indexes whose declared meta.gasLimit exceeded every
        reachable target's gasLimit. Those were never offered to any node.
        Pythia reads meta.gasLimit best-effort; an unparseable cmd is treated as
        gasLimit 0 and is never excluded on gas grounds.
    (c) perSource[].failure is present only on failure. "accepted" is per target.
  No reachable target at all -> 503:
    { "code":"pythia_no_broadcast_target",
      "error":"no broadcast target available — the Upload Pool and Observation Pool are both empty" }

================================================================================
5. THE BATCH API — full contract
================================================================================
  Source: routes/batch.ts, broadcast/batchStore.ts

  Lifecycle:  create -> append (xN) -> finalize -> poll status until done.
  Once finalized, Pythia owns delivery: it drip-feeds your commands onto whichever
  fleet nodes have mempool headroom, retries elsewhere when a node dies or stalls,
  and keeps each signed command on disk until that transaction is mined.

5.1 POST /stoachain/batch
  Request:  { "chainId": <0-9, optional, default 0> }
  Success:  201 { "batchId": "<uuid>", "chainId": 0 }
  PERSIST batchId IMMEDIATELY. It is the only handle to the batch. There is no
  "list my batches" endpoint.

5.2 POST /stoachain/batch/<batchId>/append
  Request:  { "cmds": [ <signed cmd>, ... ],
              "referenceTags": [ "<tag>" | null, ... ]   // optional
            }
  Success:  200 { "accepted": <number of cmds stored in THIS call> }

  cmds rules:
    - required, array, NON-EMPTY
    - each element is stored as-is and echoed to the node verbatim (§6)

  referenceTags rules (ALL enforced, in this order):
    - if present, must be an array                -> else 400 "referenceTags must be an array"
    - length must equal cmds.length               -> else 400 "referenceTags must be the same length as cmds"
    - EVERY element must be a string, OR null, OR undefined
                                                  -> else 400 "referenceTags entries must be strings"
    - null / undefined are HOLES, meaning "this cmd has no tag". Partial tagging is
      explicitly supported: ["ref-a", null, "ref-c"] is VALID and returns 200.
    - a NUMBER is REJECTED. If you tag with numeric ids you must convert: String(id).
      Before v3.3.15 a number was accepted and stored as a number; it is now a 400.
    - the tag is opaque. Pythia stores it, echoes it back in expiredUndelivered, and
      never interprets it.

  CHUNKING: 1 MB per request. A signed command is ~400-500 bytes, so the ceiling is
  roughly 2000 per call. USE ~1000 for headroom. Call append repeatedly against the
  same batchId. Do not send everything in one request even if it would fit — one
  dropped connection then costs the whole submission.

5.3 POST /stoachain/batch/<batchId>/finalize
  Request:  { "totalExpected": <number> }
  Success:  200 { "ok": true, "total": <number> }

  totalExpected must be a number -> else 400
      {"code":"pythia_validation","error":"totalExpected is required and must be a number"}
  It is CROSS-CHECKED against what actually arrived. Mismatch -> 400
      {"code":"pythia_validation",
       "error":"totalExpected <N> does not match <M> items appended so far"}
  This check is your guard against a silently lost chunk. Always pass the true count
  you intended to send, never store.appended-as-you-go.

5.4 GET /stoachain/batch/<batchId>          (REQUIRES x-pythia-key, see §2.1)
  Success:  200
    {
      "batchId": "...",
      "chainId": 0,
      "total": 4237,            // null until finalize() has SUCCEEDED
      "finalized": true,
      "queued": 120,            // held by Pythia, not yet offered to a node
      "placed": 48,             // accepted by a node, awaiting mining
      "mined": 4069,            // confirmed; the item row is deleted, the count persists
      "expiredUndelivered": [ { "index": 17, "referenceTag": "..." } ]
    }
  referenceTag is omitted from an entry that was never tagged.

5.5 ERROR STRINGS — EXACT, AND THE 404/400 SPLIT
  append and finalize resolve the status code by whether the batch exists:
    batch does not exist      -> 404 {"code":"pythia_validation","error":"unknown batchId: <id>"}
    exists, already finalized -> 400 {"code":"pythia_validation","error":"batch already finalized: <id>"}
    exists, count mismatch    -> 400 (string in §5.3)

  *** The status GET uses a DIFFERENT string for the same condition: ***
    GET unknown batch         -> 404 {"code":"pythia_validation","error":"unknown batch id"}
                                                                          ^ spaces, no id
  If you string-match instead of status-matching, you must handle BOTH spellings.
  Preferred: match on HTTP status + "code", never on the message.

  Shared by every route in §4 and §5:
    body is not a JSON object -> 400 {"code":"pythia_validation",
                                      "error":"Request body must be a JSON object"}
    bad chainId               -> 400 {"code":"pythia_validation",
                                      "error":"chainId must be an integer 0-9 (got <json-of-input>)"}
                                 chainId accepts a number OR a numeric string; absent or
                                 null defaults to 0. (dial/chain.ts, MIN 0 / MAX 9)
    cmds missing or empty     -> 400 {"code":"pythia_validation",
                                      "error":"cmds is required and must be a non-empty array"}

================================================================================
6. WHAT A "cmd" MUST BE
================================================================================
  Pythia NEVER signs, never reshapes, and never adds to your payload. It forwards
  { "cmds": [...] } to the node's
    <host>/chainweb/0.0/stoa/chain/<chainId>/pact/api/v1/send
  with your cmds byte-identical. (broadcast/submitToTarget.ts)

  So each element must already be a complete chainweb command envelope:
    { "hash": "<base64url>", "sigs": [{ "sig": "<hex>" }], "cmd": "<JSON STRING>" }

  The "cmd" field is a STRING containing serialized JSON. Pythia parses it ONLY to
  read two things, both best-effort:
    meta.gasLimit        -> broadcast gas-aware target exclusion (§4.2b)
    meta.creationTime
    meta.ttl             -> expiry (§7)
  If "cmd" is not a parseable JSON string, or meta is missing, or either field is
  non-numeric, Pythia degrades silently: gasLimit becomes 0 and the item is treated
  as having NO KNOWN EXPIRY. It is still delivered. See §7.4 for why that matters.

6.1 Acceptance accounting
  Pythia verifies the node's OWN returned requestKeys count rather than trusting an
  internal estimate. If a node returns 2xx with a malformed body, or a key count that
  does not equal the cmds sent, the WHOLE shard is recorded as failed (accepted: 0).
  You will never be told something was accepted on a node's unverified say-so.

================================================================================
7. TTL — the rules that strand transactions
================================================================================
  creationTime and ttl live INSIDE the signed payload. Pythia cannot extend, repair,
  or renegotiate them.

7.1 Hard ceiling
  MAX TTL = 172800 seconds (2 days). Source: broadcast/db.ts MAX_CHAIN_TTL_SECONDS.
  Chainweb rejects anything larger at admission.

7.2 Expiry predicate — exact
  Source: broadcast/ttl.ts  isExpired()
    expired  <=>  nowSeconds > creationTime + ttl
  Strictly greater. At exactly creationTime + ttl the item is NOT yet expired.

7.3 SIZE TTL TO DRAIN TIME, NOT TO TRANSACTION TIME
  A batch's TTL must cover how long the WHOLE BATCH takes to drain, not how long one
  transaction takes to mine. A 10-minute TTL on a 5000-item batch strands most of it.
  See §8 for what drain time actually is.

7.4 An item with NO PARSEABLE TTL is never swept
  Pythia's expiry sweep only touches rows whose expiry it could parse. An item whose
  TTL it cannot read is never marked expired and is re-offered on every tick
  indefinitely. It will also never appear in expiredUndelivered. If your sender can
  emit a cmd whose meta is missing or non-numeric, you will get a silent permanent
  queue resident, not an error. VERIFY YOUR SERIALIZER EMITS NUMERIC
  meta.creationTime AND meta.ttl.

7.5 AN EXPIRED TRANSACTION MUST BE REBUILT, NOT RESENT
  creationTime and ttl are covered by the signature. "Resend with more time" does not
  exist. Recovery is always a BRAND-NEW transaction: new creationTime, new ttl, new
  hash, re-signed, submitted in a NEW batch. Pythia holds no signing keys and cannot
  do any part of this for you.
  When expiredUndelivered is non-empty: map each entry back to your own work item via
  referenceTag (that is what the field is for), rebuild, re-sign, resubmit.

================================================================================
8. THROUGHPUT — design around this, it is the real ceiling
================================================================================
  Mempool capacity  10000 pending transactions per node per chain. A hard chainweb
                    count, not bytes. Source: broadcast/batchFiller.ts
                    NODE_MEMPOOL_CAPACITY. Fleet capacity = 10000 x nodes.
  Filler cycle      every 15000 ms. Source: batchFiller.ts DEFAULT_INTERVAL_MS.
  Read bound        per tick, Pythia reads no more queued items than the fleet's
                    summed free headroom.

  *** THE CURRENT BOTTLENECK ***
  The filler issues ONE HTTP REQUEST PER TRANSACTION, AWAITED SEQUENTIALLY, inside
  each 15-second cycle. This is today's real throughput limit — not storage, not
  mempool space. Batching those requests is known, scoped future work and is NOT in
  v3.3.17.

  Practical consequences you must design for:
    - A few thousand transactions drain steadily.
    - Tens of thousands take materially longer than you would assume. Set TTLs
      generously (§7.3) and show batch progress rather than implying settlement.
    - Do not stack large submissions in the same window. They queue behind each
      other and every waiting transaction is burning its own TTL. Prefer ONE larger
      batch over several simultaneous ones — Pythia drains a single backlog FIFO,
      which is far easier to reason about.

================================================================================
9. COMPLETION AND RETENTION
================================================================================
9.1 Completion predicate
    done  <=>  queued == 0 AND placed == 0
    then      mined + expiredUndelivered.length == total

  finalize returning 200 means PYTHIA ACCEPTED CUSTODY. It does NOT mean anything
  mined. Never close a run as successful on a finalize 200.

9.2 Poll the batch, not the keys
  For batch-sized work poll GET /stoachain/batch/<batchId>. Per-key /stoachain/poll
  still works and is correct for send/broadcast, but tracking thousands of keys
  through it is the wrong tool.

9.3 Retention — how long answers survive
  Source: broadcast/db.ts constants, broadcast/batchStore.ts prune()
    Placement history     PLACEMENT_RETENTION_MS     = 2.5 x MAX TTL  = 5 days
    Completed batch rows  BATCH_SUMMARY_RETENTION_MS = 30 days
    Incomplete batches    ABANDONED_BATCH_TTL_MS     = 3.5 x MAX TTL  = 7 days

  A batch is marked COMPLETE only when it is finalized AND has no queued or placed
  items left. From that moment its summary — the counters and the expiredUndelivered
  list — is readable for 30 days, then GET returns 404.

  *** READ THIS ONE CAREFULLY ***
  The 7-day rule is keyed on `completed_at IS NULL AND created_at < cutoff`. It does
  NOT check `finalized`. So it deletes ANY batch that has not reached completion
  within 7 DAYS OF CREATION — including one you finalized correctly and which is
  still draining, or stuck. The batch row AND its items go, taking the
  expiredUndelivered list with them. GET then returns 404 and you have no record of
  what was or was not delivered.

  In practice drain time alone will not reach 7 days at the volumes in §8, but these
  WILL:
    - a batch holding an item with an unparseable TTL (§7.4) — that item never
      resolves, so the batch never completes, so it is deleted at day 7;
    - a batch finalized while the fleet is down or saturated for a long period.
  Treat "batch still incomplete after several days" as an alarm condition in your
  own system, not something to leave to Pythia. Read expiredUndelivered well inside
  30 days for completed batches, and inside 7 days for anything still in flight.

================================================================================
10. WHAT PYTHIA DOES NOT DO
================================================================================
  - It does not sign. It holds no signing keys. ("Keyless" in Pythia's own docs
    means this, and ONLY this — it never meant unauthenticated.)
  - It does not modify, reorder, or re-serialize your cmds.
  - It does not set, extend, or validate your TTL.
  - It does not rebuild expired transactions.
  - It does not deduplicate. Submit the same signed cmd twice and it is offered
    twice; the chain decides.
  - It does not chunk for you. There is no SDK chunk helper yet; hand-roll the loop.
  - It does not notify. There is no webhook or callback. You poll.

================================================================================
11. VERIFICATION CHECKLIST — assert these against a running Pythia
================================================================================
  AUTH
  [ ] Every broadcast/batch call, INCLUDING the status GET, sends x-pythia-key.
  [ ] Omitting the key yields 401 and the body is exactly
      {"error":"a valid connector API key is required"}
  [ ] A bad key yields 401 with exactly
      {"error":"invalid or expired connector key"}
      and your client retries ONCE after re-minting on this string only.
  [ ] You do NOT send the key to /stoachain/read.

  VALIDATION
  [ ] referenceTags carries only strings / null / undefined; numeric ids are
      String()-converted. Send [1,2] and assert 400 "referenceTags entries must be
      strings".
  [ ] Send ["a", null] with 2 cmds and assert 200 — partial tagging is supported.
  [ ] referenceTags length always equals cmds length.
  [ ] You branch on HTTP status + the "code" field, never on the message text.
  [ ] You handle BOTH "unknown batchId: <id>" (append/finalize, 404) and
      "unknown batch id" (status GET, 404).

  SHAPE
  [ ] Each cmd is {hash, sigs, cmd} with cmd a JSON STRING.
  [ ] meta.creationTime and meta.ttl are NUMBERS in that serialized string.
      (Assert this in a unit test — §7.4 fails silently, not loudly.)
  [ ] ttl <= 172800.
  [ ] Chunks are <= ~1000 cmds and comfortably under 1 MB.

  BROADCAST
  [ ] You treat a null in requestKeys as NOT DELIVERED, not as pending.
  [ ] You read excludedByGas and surface/retry those cmds.
  [ ] You handle 503 pythia_no_broadcast_target.

  LIFECYCLE
  [ ] batchId is persisted before the first append.
  [ ] finalize passes the TRUE intended total, and a mismatch is treated as a lost
      chunk, not retried blindly.
  [ ] Completion is queued == 0 && placed == 0, NOT a finalize 200.
  [ ] There is an explicit code path that reads expiredUndelivered after a run and
      rebuilds + re-signs. For an unattended sender (a cronoton) this must not
      depend on a human noticing.
  [ ] expiredUndelivered is consumed within 30 days of COMPLETION, and within 7 days
      of CREATION for any batch still in flight (§9.3 — an incomplete batch is deleted
      at day 7 regardless of finalize, taking its expired list with it).
  [ ] "batch still incomplete after several days" raises an alarm in YOUR system.

  SCALE
  [ ] TTL covers whole-batch drain time (§7.3, §8).
  [ ] Large submissions are spread out, not stacked in one window.
  [ ] Progress is surfaced rather than implying instant settlement.

================================================================================
12. SOURCE MAP — where to check me
================================================================================
  routes/batch.ts                 batch endpoints, referenceTags validation
  routes/broadcast.ts             broadcast endpoint, gas exclusion, perSource
  routes/send.ts                  send endpoint
  routes/poll.ts                  poll endpoint
  routes/relay.ts                 MAX_RELAY_BODY_BYTES
  routes/errorEnvelope.ts         the "code" discriminators
  connectors/auth/gateMiddleware.ts   the two 401 bodies
  stats/operational.ts            RELAY_WRITE_PATH, OPERATIONAL_PATH, CONSUMER_HEADER
  dial/chain.ts                   chainId bounds
  broadcast/ttl.ts                isExpired
  broadcast/db.ts                 MAX_CHAIN_TTL_SECONDS + retention windows
  broadcast/batchFiller.ts        NODE_MEMPOOL_CAPACITY, tick interval
  broadcast/batchStore.ts         BatchStatus / BatchItem, store error strings
  broadcast/submitToTarget.ts     what is POSTed to a node, key-count verification
  DEPLOY.md                       operator-side notes

OPEN QUESTION BACK TO BOTH TEAMS
  What is your realistic worst-case burst — the largest number of transactions one
  user action (OuronetUI) or one scheduled fire (Khronoton) can emit — and your
  expected daily total? Those two numbers decide how urgently the fleet grows and
  how hard we prioritise removing the per-transaction request ceiling in §8.
