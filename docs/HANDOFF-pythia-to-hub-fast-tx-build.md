PYTHIA -> OURONET HUB: wiring the cronotons to build transactions ~8x faster
2026-12-28 · Pythia v3.5.1 · every Pythia-side fact below is read from the shipped source

================================================================================
0 · WHAT IS ACTUALLY SLOW, AND WHY
================================================================================
There are TWO per-transaction round trips in a cronoton run, and both have a
batched replacement on Pythia that you are almost certainly not using yet.

  (1) GAS SIMULATION — the big one.
      A gas limit must be baked into `cmd` BEFORE the signature, because `cmd`
      is what gets hashed and signed. Only a node can supply the figure, so
      every transaction needs a `/local` call first. khronoton's `ChainClient`
      exposes this as `preflightRead`, and it is ONE call PER TRANSACTION.
      At ~71 ms each that is 53 s for a 753-leg step before a single byte is
      signed — pure serial latency, not chain work.

  (2) CONFIRMATION POLLING.
      `POST /stoachain/poll` takes `{ chainId, requestKeys: [...] }` — an ARRAY.
      One request can carry thousands of keys. If a cronoton polls one key per
      request, that is N round trips where 1 would do.

Chainweb has no batched `/local` at all — an array body returns
`400 parsing Command failed, expected Object, but encountered Array`, and
`{cmds:[...]}` exists only on `/send`, which SUBMITS. Pythia is the only place
the fan-out can live, which is why we built it.

MEASURED, 220 real envelopes against the live nodes:

    before (220 sequential /local, one node)   ~15,600 ms
    after  (ONE simulate-batch request)          1,889 ms

Projected onto your real workloads from that measurement:

       tx | sequential | batched                | speedup
   -------|------------|------------------------|--------
      220 |    15.6 s  | 1 request      2.1 s   |  7.3x
      753 |    53.5 s  | 4 requests     8.6 s   |  6.2x
    1,201 |    85.3 s  | 5 requests    10.7 s   |  7.9x
   25,000 |  1,775.0 s | 100 requests  214.7 s  |  8.3x

For a 25,000-leg wave that is ~30 minutes of pure build latency becoming ~3.5.
These are projections from a measurement taken on a workstation — the real
figure depends on where Pythia sits relative to the fleet. Measure one step.

================================================================================
1 · WHAT I COULD NOT CHECK, STATED UP FRONT
================================================================================
khronoton-core is not installed in Pythia's dev tree, so I CANNOT read its
internals from here. I therefore cannot tell you which khronoton hook to
override, or whether `withPythiaBatching` already has a seam for this.

What I CAN tell you with certainty, from Pythia's own source:

  - `@ancientpantheon/pythia-client` has NO simulate-batch method. Its entire
    surface is read / send / broadcast / poll. So this is raw HTTP, exactly as
    khronoton already does for the batch surfaces — and the SDK's 401 self-heal
    is NOT inherited, so the caller must implement re-mint-and-retry-once.
  - khronoton's `ChainClient` is `{ dirtyRead, submit, listen, preflightRead,
    getBlockGasLimit }` — all per-transaction. Nothing in that shape is batched,
    which strongly suggests the speedup cannot be had by configuration alone and
    needs either a khronoton change or a bypass at your layer (section 4).

If khronoton has no seam, ask them for one; I have a separate handoff open with
them already.

================================================================================
2 · THE SURFACE
================================================================================
  POST /stoachain/simulate-batch
  Headers:  content-type: application/json
            x-pythia-key: <your connector key>      <-- REQUIRED

  {
    "chainId": 0,
    "cmds": [ { "cmd": "<exact JSON string>", "hash": "<blake2b-256 b64url>", "sigs": [] }, ... ]
  }

  LIMITS   max 250 cmds per request (-> 413, names the limit)
           max 4 MiB body
           16 concurrent dials per request, server-side, not yours to set

  RESPONSE 200
  {
    "results": [
      { "index": 0, "servedSlotId": "...", "status": 200, "response": { ...node /local body verbatim... } },
      { "index": 1, "servedSlotId": "...", "status": 400, "error": "node returned a non-JSON body (HTTP 400): ..." },
      { "index": 2, "error": "PythiaPoolExhaustedError..." }
    ],
    "servedBy": { "<slotId>": 112, "<slotId>": 108 }
  }

  INDEX-ALIGNED AND NEVER REORDERED. results[i] is always your cmds[i], for
  every completion interleaving. A per-command failure is a RESULT, not a thrown
  batch — one unreachable node costs its own commands only and the HTTP status
  is still 200.

  Read the gas at  results[i].response.gas  — note the nesting.

================================================================================
3 · THE FIVE THINGS THAT WILL BITE YOU
================================================================================

(a) IT IS GATED. Send `x-pythia-key`. "Keyless" in Pythia has only ever meant
    Pythia holds no SIGNING keys; it never meant unauthenticated. One request
    here becomes up to 250 concurrent round trips against operator hardware, and
    per-slot usage only EARNS on keyed traffic — ungated, your 250 simulations
    would spend an operator's hardware and pay them nothing. Costs you nothing:
    your submit path already sends the header.

(b) `cmd` IS BYTE-SENSITIVE. The node verifies `hash == blake2b-256(cmd)` over
    the EXACT bytes you send, and it does so EVEN WITH
    `signatureVerification=false`. I confirmed this the hard way while building
    the lane — a probe that hashed differently got
    `400 Validation failed: Hash Mismatch`.
    So: compute `hash` over the same string you put in `cmd`. Never over a
    parsed-and-re-stringified copy; JSON key order and whitespace are not stable
    across a round trip. Pythia forwards `cmd` byte-for-byte and never touches
    it (pinned by a test using a cmd with non-alphabetical keys, a unicode
    account and a space after a comma).

(c) YOU MUST REBUILD THE CMD AFTER SIMULATING, AND THAT IS NOT A WORKAROUND.
    The gas limit lives INSIDE the signed payload. So the flow is necessarily:

        build cmd at a SENTINEL gas limit  (not signed yet)
          -> simulate-batch  -> read response.gas per index
          -> REBUILD each cmd with the real gas limit  (bytes change, hash changes)
          -> sign
          -> submit

    The envelope you simulate is never the envelope you submit. Any design that
    tries to simulate the already-signed command is impossible, not merely
    inconvenient.

(d) `response.gas` IS ONLY A MEASUREMENT WHEN THE PACT CALL SUCCEEDED.
    A FAILED Pact `/local` reports the ENTIRE declared gasLimit as consumed, not
    the trivial work the abort actually did. This is chainweb behaviour, and it
    has already caused a real incident here: it once over-credited an operator
    and ~33,000 Stoicism was over-minted on chain. Measured ratio at the time:
    a successful read ~10.8, a failed one ~5,010.1 — 464x.

        if (r.response?.result?.status !== "success") -> NOT a gas figure.
        It is your own sentinel ceiling echoed back. Baking it into the next
        attempt sets the limit TO the ceiling, the opposite of measuring.

    Pythia already refuses to let a failed simulation EARN (the metering path
    runs gas through a success guard), so you do not have to do anything for
    billing. This is about your own arithmetic.

    A failing simulation is still worth sending: it costs no chain gas and is
    the cheapest possible way to learn a transaction would abort before signing.

(e) BRANCH ON SHAPE, NOT POSITION. `error` present -> that index yielded no
    reading. `response` present -> read `response.gas`. `status` is the node's
    own HTTP status and is present whenever a node answered at all. A node
    answering `503 {"error":"syncing"}` gives you a `response` with no `gas` —
    read `response.gas` blindly and you bake `undefined` into a gas limit.

================================================================================
4 · THE WIRING, CONCRETELY
================================================================================
Per cronoton step, replacing N preflightRead calls:

  1. Build every leg's cmd at a sentinel gas limit. Do NOT sign yet.
  2. Chunk the envelopes at 250.
  3. For each chunk, POST /stoachain/simulate-batch with `x-pythia-key`.
  4. For each index: if `response.result.status === "success"`, take
     `response.gas`; otherwise mark that leg "would abort" and surface it to the
     operator rather than signing it.
  5. Rebuild each surviving cmd with its real gas limit (plus your headroom),
     then sign.
  6. Submit via the batch surface for >50 legs, broadcast for 2..50.

  CAUTION ON CONCURRENCY: the 16-way bound is PER REQUEST. Firing 10 chunks at
  once puts 160 concurrent dials on the fleet, and Pythia has no rate limiter.
  At 250 legs per ~2 s, serial chunking already gives you the numbers in
  section 0 — two or three in flight is plenty. Do not fan all 100 chunks of a
  25,000-leg wave at once; you will degrade every other consumer's reads,
  including Pythia's own health checks.

For confirmation, replace per-key polling with ONE call:

  POST /stoachain/poll  { "chainId": 0, "requestKeys": [ ...many... ] }

  The only bound is the 1 MiB body, so at ~43 bytes per key that is roughly
  20,000 keys per request. Use the pythia-client's `poll` — it exists, it is
  already in your dependency, and it inherits the SDK's 401 self-heal.

  BUT: for legs submitted through the BATCH surface, do NOT poll per key at all.
  Use `GET /stoachain/batch/<batchId>` — one gated request reporting
  queued/placed/mined/expiredUndelivered for the whole batch. Per-key poll is
  the right tool for send/broadcast, the wrong one for custody.

================================================================================
5 · ONE CAVEAT TO DECIDE ON DELIBERATELY
================================================================================
Fanning out means different commands may be answered at DIFFERENT BLOCK
HEIGHTS. For a GAS reading that is fine — gas does not depend on height.

It is NOT automatically fine if you ever reuse this lane for DATA reads where
cross-row consistency matters. That is why the node's full body is returned
rather than a picked subset: `results[i].response.metaData.blockHeight` tells
you which height answered. Pythia will not stop you and will not silently paper
over it.

================================================================================
6 · CHECKLIST
================================================================================
  [ ] `x-pythia-key` sent on simulate-batch; a 401 whose body is exactly
      "invalid or expired connector key" (and ONLY that) triggers one re-mint
      and retry. The SDK's self-heal is NOT inherited here — this is raw HTTP.
  [ ] `hash` is blake2b-256 base64url over the EXACT `cmd` string sent.
      Unit-test it; the node's rejection is a 400, not a silent wrong answer,
      but you want to catch it before 250 of them.
  [ ] You read `results[i].response.gas`, not `results[i].gas`.
  [ ] You treat it as a measurement ONLY when
      `response.result.status === "success"`.
  [ ] You rebuild and re-hash the cmd with the real gas limit BEFORE signing.
  [ ] You chunk at 250 and do not guess.
  [ ] You cap concurrent chunks at 2-3, not 100.
  [ ] Confirmation uses ONE poll with many keys, or the batch status endpoint
      for custody legs — never one request per key.
  [ ] A chain-refused simulation is surfaced, not swallowed. It is the cheapest
      abort warning available and costs no chain gas.
  [ ] `/healthz` reports `fleet: { slots: n }` if you want the live fleet size
      rather than assuming it.

================================================================================
7 · QUESTION BACK
================================================================================
Which of the two is actually dominating your cronoton wall clock — the
pre-signing gas simulation, or the post-submit confirmation polling? They have
completely different fixes and I have described both because I cannot see your
timings from here.

If you can report (a) time spent before the first signature, (b) time spent
polling after the last submit, and (c) the node round-trip time you observe, I
can tell you precisely which lever is worth pulling first, and whether request
batching on our side (many cmds per POST on the SUBMIT path, which is backlogged
and NOT done) would move your number at all.
