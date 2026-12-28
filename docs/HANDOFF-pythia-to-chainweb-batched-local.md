PYTHIA -> CHAINWEB 4.0: a batched /local, and why the gateway workaround is the wrong layer
2026-12-28 · from the Pythia read-gateway team · all figures below are measured, method stated

================================================================================
0 · THE ASK IN ONE LINE
================================================================================
Add a BATCHED form of `/local` — N commands in one request, index-aligned
results — with the node choosing its own internal concurrency.

Everything else in this document is evidence for why, and a concrete proposal
for how to do it without turning one request into a node-flooding weapon.

We are not asking for batched `/poll`. `/poll` already takes
`{ requestKeys: [...] }` and that is sufficient; no change needed there.

================================================================================
1 · WHAT WE KNOW, AND HOW WE KNOW IT
================================================================================
Stated up front so you can weigh it: WE HAVE NOT READ CHAINWEB-NODE'S SOURCE.
Everything below is black-box measurement against live nodes, plus one figure
(`maxNumPending = 10,000`) we carry as a citation to `Chainweb/Mempool/InMem.hs`
in our own comments rather than from reading it ourselves. Correct us freely.

Probed by the OuronetUI team, verbatim responses:

    POST .../api/v1/local   [cmd, cmd]      -> 400  Error in $: parsing Command
                                                    failed, expected Object, but
                                                    encountered Array
    POST .../api/v1/local   {cmds:[...]}    -> 400  Error in $: key "cmd" not found

Probed by us:

  - `/local` accepts `?preflight=false&signatureVerification=false`, which is
    what a gas-estimation caller wants.
  - EVEN WITH `signatureVerification=false`, the node still validates
    `hash == blake2b-256(cmd)`. We found this the hard way — a probe that hashed
    differently got `400 Validation failed: Hash Mismatch`. We think this is
    CORRECT and we are not asking you to relax it; we flag it because any
    batched form must preserve it, and because it forces every relay in the path
    to forward `cmd` byte-for-byte rather than re-serialising.

================================================================================
2 · WHY THIS MATTERS MORE THAN A NORMAL READ
================================================================================
A Pact transaction's gas limit lives INSIDE the signed payload. So a caller
cannot sign until it knows the gas, and it cannot know the gas without asking a
node. `/local` is therefore MANDATORY and STRICTLY PER-TRANSACTION on the path
to every single signed transaction.

That makes it structurally different from an ordinary read. A workload of N
transactions needs N `/local` calls BEFORE any of them can be signed, and no
amount of client cleverness removes that — it is a property of where the gas
limit sits in the protocol.

For context on scale: one of our consumers evicts ~750 transactions per step and
is moving toward 25,000-transaction waves. At a measured ~36 ms per sequential
`/local`, 25,000 transactions is ~15 minutes of pure pre-signing latency, during
which the chain is doing nothing.

`/send` ALREADY accepts `{cmds: [...]}`. So the batched envelope shape, its
parsing, and its index semantics all exist in your API surface today — just on
the submit path. That is the main reason we think this ask is small: we are
asking for an existing shape to be available on a path where it is arguably
needed more, because unlike `/send` this one blocks the client from proceeding.

================================================================================
3 · WHAT WE BUILT INSTEAD, AND WHY IT IS THE WRONG LAYER
================================================================================
Because chainweb has no batched `/local`, we added one to our gateway:
`POST /stoachain/simulate-batch` takes up to 250 pre-built `/local` envelopes
and fans them across our node fleet at a fixed 16-way concurrency.

It works — 220 envelopes went from ~15.6 s to 1.9 s. But the measurements that
make it work are also the argument that it belongs in the node.

ONE NODE, 220 real /local calls, varying client concurrency:

      concurrency |  ms/cmd |  speedup | efficiency
      ------------|---------|----------|------------
                1 |    36.4 |     1.0x |       100%
                8 |     9.2 |     4.0x |        49%
               16 |     8.6 |     4.2x |        26%
               32 |     9.2 |     4.0x |        12%

Read the efficiency column. Sixteen concurrent sockets buy 4.2x. Thirty-two buy
LESS than sixteen. The node is plainly serialising most of this work already —
we are just making it queue on 16 TCP connections instead of queueing explicitly
on one request, and paying 16x the connection and header overhead to do it.

It is also unstable across nodes. Same probe, 32 calls, two nodes in the same
fleet:

      node1:  sequential 41.2 ms/cmd   16-way  9.2 ms/cmd
      node2:  sequential 68.2 ms/cmd   16-way 25.8 ms/cmd

node2 is 1.66x slower sequentially but 2.80x slower under load — THE GAP WIDENS.
So the "right" client concurrency is per-node, varies with the node's hardware
and its current load, and cannot be known by the client at all. We picked 16 by
measuring one node on one afternoon. Every other client that wants this
throughput will pick a different number by measuring a different node, and all
of them will be wrong some of the time.

That is the core argument: THE ONLY PARTY THAT KNOWS A NODE'S CAPACITY IS THE
NODE. Client-side fan-out is every caller guessing, independently, forever.

================================================================================
4 · "WOULD A DIRECT LINE TO THE NODE BE BETTER?"  — yes and no, precisely
================================================================================
MECHANICALLY, YES. A node-native batch endpoint beats any gateway fan-out:

  - one TLS handshake, one set of headers, one connection, instead of N
  - the node schedules against its REAL capacity instead of N clients guessing
  - it can apply backpressure coherently (one 429 for the batch) rather than
    partially failing 16 sockets with no shared view
  - shared setup: one request can reuse Pact evaluation context, caches and
    block state across the batch instead of re-establishing per call
  - the node can order or defer work inside the batch; a client cannot

ARCHITECTURALLY FOR US, NO — we still want our gateway in the path, and this is
not territorialism:

  - our fleet's node operators are PAID per request served, attributed by slot.
    A client dialling nodes directly is invisible to that accounting, and the
    operators who bought the hardware stop getting paid for it.
  - the gateway is where the API key gate lives. Nodes have no concept of our
    consumers.
  - the gateway rotates across a heterogeneous fleet and handles a dead node;
    a direct client would need to reimplement all of that.

So the outcome we want is not "bypass the gateway". It is: YOU ADD THE PRIMITIVE,
AND THE GATEWAY MAKES 1 UPSTREAM REQUEST INSTEAD OF N. The relay stays; the
amplification disappears. Our 250-envelope request becomes one upstream call to
one node, and the 16-socket fan-out we currently need is deleted.

If you would rather not add it, say so plainly and we will keep the workaround —
it functions. But every other chainweb consumer with a bulk-signing workload
will build the same thing, badly, against a concurrency number they guessed.

================================================================================
5 · PROPOSED SHAPE
================================================================================
Deliberately mirrors `/send`, so it introduces no new concepts.

  POST /chainweb/0.0/<version>/chain/<id>/pact/api/v1/local/batch
       ?preflight=false&signatureVerification=false     (applied to ALL entries)

  { "cmds": [ { "cmd": "<string>", "hash": "<b64url>", "sigs": [] }, ... ] }

  200 { "results": [ <normal /local body>, { "error": "..." }, ... ] }

  INDEX-ALIGNED, never reordered. A per-command failure is a RESULT, not a
  failed batch — one bad command must not cost the other 249. We learned that
  the hard way at our own layer and it is the single most important property.

Notes on the shape:
  - The existing query flags apply to the whole batch. Per-entry flags would let
    a caller mix cheap and expensive modes in one request and make your cost
    accounting much harder; we do not want them.
  - Preserve the `hash == blake2b-256(cmd)` check per entry. See section 1.
  - Keep it strictly READ-ONLY. No mempool interaction, so it can never be used
    to inflate `maxNumPending` or as a submission side-channel.

================================================================================
6 · HOW TO STOP IT BECOMING A FLOODING TOOL
================================================================================
This is the part we would most want you to get right, and the part we cannot
solve at our layer. Five controls, in the order we think they matter:

(1) BOUND BY GAS, NOT BY COUNT. This is the one that actually matters. The cost
    of a batch is Pact execution, not HTTP, and commands differ by orders of
    magnitude. Sum the DECLARED `meta.gasLimit` across the batch and refuse
    above a configured ceiling, naming both numbers. A 250-command batch of
    trivial reads and a 250-command batch of 100,000,000-gas monsters are not
    remotely the same request, and a count cap cannot tell them apart.

    (Context: we verified a node accepts `meta.gasLimit: 100000000` on a single
    `/local` today. On a batched endpoint that is a much sharper edge.)

(2) THE NODE CHOOSES THE CONCURRENCY, NOT THE CLIENT. Do not accept a
    concurrency parameter, however tempting. Section 3 is the evidence: clients
    cannot know the right value, it differs per node, and it changes with load.
    Derive it from the node's own configuration and current pressure.

(3) A DECLARED, DISCOVERABLE CAP ON ENTRIES. Secondary to the gas bound, but it
    bounds memory and parse cost. Please make the limit DISCOVERABLE (a config
    endpoint, or at minimum a 413 that names the limit) so clients can chunk
    correctly instead of binary-searching it in production. Our own 413s name
    the limit for exactly this reason.

(4) REAL BACKPRESSURE, NOT SILENT DEGRADATION. Under load, prefer either a 429
    with `Retry-After`, or a 200 whose unattempted indices carry an explicit
    "not attempted" marker. What we would most like to avoid is a node that
    accepts everything and gets slower, because that is indistinguishable from
    a network problem at the client and causes retry storms.

(5) IT MUST NOT SHARE A QUEUE WITH BLOCK PRODUCTION OR `/send`. A batched read
    endpoint that can starve mining or submission would be worse than no
    endpoint. We assume you would do this anyway; stating it because it is the
    failure mode that would make us stop using the feature.

What we are NOT asking for: streaming, long-poll, websockets, partial-result
pagination, or any change to `/local` itself. A new sibling path leaves every
existing caller untouched.

================================================================================
7 · WHAT WE WILL DO IF YOU SHIP IT
================================================================================
  - Replace our 16-way fan-out with a single upstream request per chunk, and
    delete the concurrency constant we guessed.
  - Keep the gateway's own cap and gating (section 4's accounting reasons).
  - Re-run the measurement in section 3 and send you the numbers, including
    whatever the efficiency column looks like when the node is scheduling
    instead of us. We would expect that to be the interesting result for you.

================================================================================
8 · QUESTIONS WE CANNOT ANSWER FROM OUTSIDE
================================================================================
  1. Is `/local`'s serialisation (section 3: 16x concurrency -> 4.2x throughput)
     a deliberate global lock, a per-chain lock, or incidental contention? That
     determines whether a batched endpoint can do materially better than our
     fan-out or merely the same work with less overhead. If it is a hard global
     serialisation, the honest answer may be that batching only saves the HTTP
     cost — still worth having, but we would want to know before we claim a
     speedup to our consumers.
  2. Is there an existing internal facility for "evaluate N commands against one
     block state" that this could be built on cheaply?
  3. Is the `hash == blake2b-256(cmd)` check under `signatureVerification=false`
     intentional? We believe it is right and have built around it, but we would
     rather have that confirmed than depend on an accident.
