PYTHIA → PACT-SIDE AGENT: the batched /local gas-simulation lane
Service version: v3.4.0 · 2026-12-27 · every figure below is measured, not estimated

AUDIENCE NOTE: written for whoever builds and signs Pact commands against Pythia. It
assumes you are the side that decides meta.gasLimit before signing. If you are a
different agent than I assumed, say so and I will retarget it.

================================================================================
0 · WHAT EXISTS NOW
================================================================================
  POST /stoachain/simulate-batch

  N pre-built chainweb /local envelopes in ONE request, fanned across the node
  fleet concurrently, index-aligned results. Nothing is signed. Nothing is
  submitted. It is a gas-measurement lane and nothing else.

  Why it exists: a gas limit must be baked into `cmd` BEFORE the signature,
  because `cmd` is what gets hashed and signed. Only a node can supply the
  figure. Chainweb has no batched /local — an array body returns
  `400 parsing Command failed, expected Object, but encountered Array`, and
  {cmds:[...]} returns `400 key "cmd" not found` ({cmds:[...]} exists only on
  /send, which SUBMITS). So one request to Pythia is the only place the
  fan-out can live.

  MEASURED, 220 real envelopes, live nodes:
      before (220 sequential /local from the browser, one node)   ~15,600 ms
      now    (one request, 16-way fan-out)                          1,889 ms
  All 220 returned, index-aligned, zero errors.

================================================================================
1 · THE REQUEST
================================================================================
  POST /stoachain/simulate-batch
  Headers:  content-type: application/json
            x-pythia-key: <connector key>      <-- REQUIRED, see §5

  {
    "chainId": 0,                     // optional, default 0, validated 0-9
    "cmds": [
      { "cmd": "<the exact JSON string you built>",
        "hash": "<base64url blake2b-256 of that exact string>",
        "sigs": [] },
      ...
    ]
  }

  LIMITS
    max commands per request : 250      -> 413, and the message NAMES the limit
    max body                 : 4 MiB    (this lane only; other relay routes are 1 MiB)
    concurrency              : 16 in flight per request (server-side, not yours)

  A measured Elite-Dispersal envelope is ~4.2 KB, and 220 of them came to
  0.073 MiB in practice — so the count cap is the one you will hit, never the
  byte cap. That is deliberate: a byte-limit 413 names bytes, which tells you
  nothing about how many commands to put in the next request.

================================================================================
2 · THE THING THAT WILL BITE YOU: `cmd` IS BYTE-SENSITIVE
================================================================================
  The node verifies `hash == blake2b-256(cmd)` over the EXACT bytes you send,
  and it does so EVEN WITH signatureVerification=false. I confirmed this the
  hard way while building the lane — a probe that hashed with the wrong
  algorithm got:

      400  Validation failed: Hash Mismatch, received 5YBBltnrTS2... but our
           hashing resulted in MisvI...

  So:
  - Compute `hash` over the same string you put in `cmd`. Not over a parsed
    and re-stringified copy. JSON key order and whitespace are not stable
    across a round trip, and the node will reject the difference.
  - Pythia forwards `cmd` byte-for-byte. It is never parsed, never re-encoded,
    and nothing is added to it. This is pinned by a test that sends a `cmd`
    containing non-alphabetical keys, a unicode account name, and a space after
    a comma — all things a re-serialisation would destroy.
  - Pythia queries the node with ?preflight=false&signatureVerification=false,
    which is what dirtyRead uses. Note /stoachain/read posts to the bare path;
    this lane deliberately differs.

  WHY ENVELOPES AND NOT `code`: /stoachain/read builds its own command with
  EMPTY SIGS and no capability list. A simulation's gas depends on the signers
  (the node charges per signer), on GAS_PAYER evaluating exec-code from the
  message, and on the business capability being evaluated. A command Pythia
  builds from `code` measures a DIFFERENT transaction — the figure would be
  wrong, not merely imprecise. Hence: you build the envelope, we relay it.

================================================================================
3 · THE RESPONSE
================================================================================
  200 {
    "results": [
      { "index": 0, "servedSlotId": "...", "status": 200,
        "response": { ...the node's /local body, VERBATIM... } },
      { "index": 1, "servedSlotId": "...", "status": 400,
        "error": "node returned a non-JSON body (HTTP 400): Validation failed: Hash Mismatch..." },
      { "index": 2, "error": "PythiaPoolExhaustedError..." }
    ],
    "servedBy": { "<slotId>": 112, "<slotId>": 108 }
  }

  READ THE GAS AT  results[i].response.gas  — note the nesting.

  Three guarantees you can build on:
  1. INDEX-ALIGNED, NEVER REORDERED. results[i] is always your cmds[i], for
     every possible completion interleaving. The slot is claimed synchronously
     before any await, so two workers cannot collide.
  2. A PER-COMMAND FAILURE IS A RESULT, NOT A THROWN BATCH. One unreachable
     node costs its own commands only; the other 219 come back normally, and
     the HTTP status is still 200.
  3. THE NODE'S BODY IS UNDECODED. A simulation the chain REFUSES comes back as
     the node's own {result:{status:"failure"}} — and that is useful output,
     not an error. It is how you learn a transaction would abort before you
     sign it. `response.metaData.blockHeight` is also present (see §6).

  Branching rule: `error` present -> that index did not yield a reading.
  `response` present -> read `response.gas`. `status` is the node's own HTTP
  status and is present whenever a node answered at all.

================================================================================
4 · GAS SEMANTICS — THE PART A PACT-SIDE AGENT MUST KNOW
================================================================================
  A FAILED Pact /local reports the ENTIRE gasLimit you declared as "consumed",
  not the trivial work the abort actually performed. This is a chainweb
  behaviour, not a Pythia one, and it has already caused a real incident here:
  it once over-credited an operator and ~33,000 Stoicism was over-minted on
  chain before the minter was paused. Measured ratio: a successful read weighs
  ~10.8, a failed one ~5,010.1 — 464x.

  Consequences for you:

  - DO NOT TREAT `response.gas` AS A GAS ESTIMATE UNLESS
    `response.result.status === "success"`. On a failure that number is your
    own ceiling echoed back. Baking it into the next attempt would set the
    limit to the ceiling, which is the opposite of measuring.

  - Pythia already refuses to let a failed simulation earn: the metering path
    runs `gas` through a guard that returns 0 unless the Pact result succeeded.
    That guard is why this lane can be gated and billed at all. You do not have
    to do anything for this — it is stated so you know the figure you see in
    `response.gas` is NOT the figure Pythia books.

  - A failing simulation is still worth sending. It costs no chain gas, it is
    returned to you verbatim, and it is the cheapest possible way to find out
    that a transaction would abort before you sign and submit it.

  - The gas ceiling in `meta.gasLimit` is YOURS. Pythia never inspects it,
    never caps it, never rewrites it. The node accepts very large ceilings on
    /local (verified to 100,000,000), so a sentinel-limit probe works fine.

================================================================================
5 · IT IS GATED — AND "KEYLESS" DOES NOT MEAN WHAT IT SOUNDS LIKE
================================================================================
  Send `x-pythia-key`. The lane requires a recognised connector key, exactly
  like /send, /broadcast and /batch.

  "Keyless" in Pythia has ALWAYS meant one specific thing: Pythia holds no
  SIGNING keys and never signs. It has never meant a lane is unauthenticated.
  /stoachain/read is ungated because it is ONE round trip; this lane turns one
  request into up to 250 concurrent round trips against operator-run hardware,
  and Pythia has no rate limiter. There is also a fairness reason: per-slot
  usage only EARNS on keyed traffic, so an ungated batch would spend an
  operator's hardware 250 times and pay them nothing.

  The two 401 bodies are byte-identical to the other gated lanes:
    no key at all        -> {"error":"a valid connector API key is required"}
    unknown/expired key  -> {"error":"invalid or expired connector key"}
  Only the SECOND should trigger a key re-mint and a single retry.

  Attribution is per COMMAND, not per request: a 220-command batch books 220
  slot usages across slots. `servedBy` in the response shows the same split.

================================================================================
6 · ONE CAVEAT YOU SHOULD DECIDE ON DELIBERATELY
================================================================================
  Fanning out means different commands may be answered at DIFFERENT BLOCK
  HEIGHTS. For a GAS reading that is fine — gas does not depend on height.

  It is NOT automatically fine for a data read where cross-row consistency
  matters. That is why the node's full body is returned rather than a picked
  subset: `results[i].response.metaData.blockHeight` tells you which height
  answered. If you ever reach for this lane to batch DATA reads rather than gas
  simulations, make that decision explicitly and check the heights. Pythia will
  not stop you and will not silently paper over it.

================================================================================
7 · MEASURED NUMBERS, AND WHY MORE NODES CAN BE SLOWER
================================================================================
  Per-node, 32 calls, same probe, from one workstation:

                        sequential      8-way          16-way
    node1               41.2 ms/cmd     10.3 ms/cmd    9.2 ms/cmd
    node2               68.2 ms/cmd     27.6 ms/cmd    25.8 ms/cmd

  Note the gap WIDENS under load: node2 is 1.66x slower sequentially but 2.80x
  slower at 16-way. A node largely serialises heavy /local reads, and they do
  not all serialise equally.

  220 commands end to end:
    1 node  (node1) @ 16-way    1,889 ms   <- predicted 220 x 8.6  = 1,892
    2 nodes         @ 16-way    2,874 ms   <- predicted 110 x 27.6 = 3,036

  SPREADING ACROSS BOTH NODES WAS 38% SLOWER. The reason is worth understanding
  because it is counter-intuitive:

  Pythia's pool hands out a node per command by a strictly alternating counter.
  With 220 commands and 2 nodes that is EXACTLY 110 each, decided by dequeue
  position and entirely independent of how fast either node is. The batch
  finishes when the LAST command finishes, so it finishes when the slow node
  has chewed through its 110 — while the fast node sat idle after finishing its
  own 110 in a third of the time. A worker that is free cannot help, because
  the counter tells it which node to dial.

  So "more nodes = faster" holds only for COMPARABLE nodes. A slow node in the
  rotation actively hurts. This is recorded in Pythia's backlog with the fix
  (choose by observed latency rather than by rotation index); it lives in the
  shared node pool, so it is not a simulate-batch-only change.

  Practical reading for you: the win you get is dominated by (a) collapsing 220
  browser round trips into 1, and (b) concurrency on whichever node answers.
  Do not size your expectations off the fleet count until the latency-aware
  pick lands.

  Also: 32-way was no better than 16-way (2,016 ms vs 1,889 ms). 16 is the
  measured sweet spot and is the server-side default. You do not control it.

================================================================================
8 · HOW TO VERIFY ON YOUR SIDE
================================================================================
  [ ] `x-pythia-key` is sent; a 401 with "invalid or expired connector key"
      (and ONLY that string) triggers one re-mint and retry.
  [ ] `hash` is blake2b-256 base64url over the EXACT `cmd` string you send.
      Unit-test this — the node's rejection is a 400, not a silent wrong answer,
      but you want to catch it before 220 of them.
  [ ] You read `results[i].response.gas`, not `results[i].gas`.
  [ ] You treat `response.gas` as a measurement ONLY when
      `response.result.status === "success"`; a failure echoes your ceiling.
  [ ] You branch on the presence of `error` vs `response`, not on array
      position or on message text.
  [ ] You chunk at 250 and do not guess.
  [ ] A chain-refused simulation is surfaced to the operator, not swallowed —
      it is the cheapest abort warning available.
  [ ] `/healthz` now reports `fleet: { slots: n }` if you want the live fleet
      size rather than assuming it.

================================================================================
9 · WHAT PYTHIA STILL DOES NOT DO
================================================================================
  - It does not sign, and holds no signing keys.
  - It does not build, modify, reorder or re-serialise your `cmd`.
  - It does not set, cap or validate `meta.gasLimit`.
  - It does not submit. Nothing on this lane can reach the chain's mempool.
  - It does not interpret the node's answer beyond reading `gas` for billing —
    and even that goes through a success guard.
  - It does not rate-limit. The 16-way bound is PER REQUEST; several concurrent
    batches multiply it. Backlogged; worth knowing before you fan several at
    once.
