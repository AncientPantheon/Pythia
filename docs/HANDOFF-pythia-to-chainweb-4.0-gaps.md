PYTHIA -> CHAINWEB 4.0: everything we found missing, with the evidence and the workaround
2026-12-28 · from the Pythia read-gateway / relay team
Supersedes HANDOFF-pythia-to-chainweb-batched-local.md (now section B here)

================================================================================
0 · HOW TO READ THIS
================================================================================
Ten asks, ordered by what they cost US, not by how hard they look to build. Each
carries the evidence that produced it and what we built to live without it.

WE HAVE NOT READ CHAINWEB-NODE'S SOURCE. Everything here is black-box behaviour
measured against live nodes, plus `maxNumPending = 10,000` which we carry as a
citation to `Chainweb/Mempool/InMem.hs` in our own comments rather than from
reading it. Where we are inferring, we say so. Correct us freely — several of
these may already exist in a form we did not find.

  A. Gas reported on a FAILED /local            [caused a real on-chain incident]
  B. Batched /local                             [throughput; the original ask]
  C. Mempool membership query                   [we built a heuristic subsystem]
  D. Silent truncation past maxNumPending       [silent, unattributable loss]
  E. Current chain height in the /poll response [one line; saves a round trip]
  F. Mempool occupancy / remaining capacity     [we guess blind]
  G. Batch-consistent block height for reads
  H. Expiry status in /poll
  I. A standard load / backpressure signal
  J. An ordering primitive                      [hardest; may be out of scope]

Quick summary of the three we would pick if you only took three: A, C, E.
A is a correctness and security issue. C removes an entire guesswork subsystem.
E is probably a one-line change with an immediate, universal payoff.

================================================================================
A · A FAILED /local REPORTS THE ENTIRE gasLimit AS CONSUMED
================================================================================
SEVERITY: this one has already cost real money on chain.

A successful `/local` reports single-digit gas. A FAILED one reports the whole
declared `meta.gasLimit` as consumed, not the trivial work the abort actually
performed. Measured on our own traffic, with `gasLimit = 100,000,000`:

    success:  gas ≈ 2            -> pondus ≈     10.8
    failure:  gas = 100,000,000  -> pondus ≈  5,010.1      <- 464x, measured live

WHAT IT COST: on ~2026-09-23 a module redeploy (`URD_*` -> `URH_*`) made four
of our frontend reads start failing. Reported work jumped ~93x per request
(7.3M/day -> 8,563M/day), our Hub over-credited a node operator, and
**~33,000 Stoicism was over-minted on chain** before we paused the minter.

Beyond that incident it is a standing MINT-FARMING VECTOR for anyone who meters
on gas: a consumer can issue deliberately-failing reads — free, since `/local`
costs no chain gas — and book 464x the work of an honest read. We now discard
gas whenever `result.status !== "success"`, which is safe but throws away the
real figure along with the bogus one.

THE ASK: report the gas ACTUALLY BURNED before the abort. If the charged-vs-
consumed distinction is load-bearing for on-chain accounting, then keep `gas`
as-is and add a second field — `gasConsumed`, `gasActual`, whatever you like —
so a caller can tell "this cost nothing and failed" from "this cost a fortune".

WHY IT MATTERS BEYOND US: gas is the only work signal `/local` emits. Any
indexer, gateway, metering layer or cost dashboard built on it inherits this
exact bug, and the failure mode is silent over-counting rather than an error.
We only found it because the number got absurd.

================================================================================
B · BATCHED /local
================================================================================
A Pact transaction's gas limit lives INSIDE the signed payload, so a caller
cannot sign until a node has told it the gas. `/local` is therefore MANDATORY
and STRICTLY PER-TRANSACTION on the path to every signed transaction. N
transactions = N blocking round trips before any of them can be signed.

Today there is no batched form. Probed verbatim:

    POST .../api/v1/local   [cmd, cmd]     -> 400  Error in $: parsing Command
                                                   failed, expected Object, but
                                                   encountered Array
    POST .../api/v1/local   {cmds:[...]}   -> 400  Error in $: key "cmd" not found

`/send` ALREADY accepts `{cmds: [...]}`, so the envelope shape, its parsing and
its index semantics exist in your API — just on the path that does NOT block the
client. That is why we think this ask is small.

WHAT WE BUILT: a gateway endpoint taking 250 envelopes and fanning them across
our fleet at 16-way concurrency. 220 envelopes: 15.6 s -> 1.9 s. It works, and
the numbers that make it work are the argument it belongs in the node:

    ONE NODE, 220 real /local calls
      concurrency |  ms/cmd |  speedup | efficiency
      ------------|---------|----------|------------
                1 |    36.4 |     1.0x |       100%
                8 |     9.2 |     4.0x |        49%
               16 |     8.6 |     4.2x |        26%
               32 |     9.2 |     4.0x |        12%

16 sockets buy 4.2x; 32 buy LESS than 16. The node is already serialising most
of this. We are making it queue across 16 TCP connections instead of once,
explicitly, inside one request — and paying 16x the connection overhead for it.

It is also not portable. Same probe, two nodes in the same fleet:

      node1:  sequential 41.2 ms/cmd   16-way  9.2 ms/cmd
      node2:  sequential 68.2 ms/cmd   16-way 25.8 ms/cmd

node2 is 1.66x slower sequentially but 2.80x slower under load — the gap WIDENS.
So the correct client concurrency is per-node, varies with load, and cannot be
known by the client. We picked 16 by measuring one node on one afternoon.

THE ASK:
    POST .../pact/api/v1/local/batch?preflight=false&signatureVerification=false
    { "cmds": [ { "cmd": "...", "hash": "...", "sigs": [] }, ... ] }
    200 { "results": [ <normal /local body> | { "error": "..." }, ... ] }

  - INDEX-ALIGNED, never reordered. A per-command failure is a RESULT, not a
    failed batch — one bad command must not cost the other 249. This is the
    single most important property and we learned it the hard way.
  - Query flags apply to the whole batch; per-entry flags would wreck your own
    cost accounting and we do not want them.
  - Strictly READ-ONLY: no mempool interaction, so it can never become a
    submission side-channel.
  - Preserve the per-entry `hash == blake2b-256(cmd)` check (see section K).

================================================================================
C · NO WAY TO ASK A NODE "DO YOU HOLD THIS TRANSACTION?"
================================================================================
SEVERITY: we built an entire subsystem to guess at this.

`/poll` answers "is it mined". An unmined key is simply ABSENT, and that single
absence covers at least four completely different situations:

    1. the node holds it and it is waiting its turn       (healthy)
    2. the node accepted it and later EVICTED it          (lost)
    3. the node never really accepted it (truncation, D)  (lost)
    4. its TTL lapsed and no node will ever mine it       (dead)

Our own code states the consequence plainly: *"An unmined key (absent from the
poll result) is a legitimate `pending` at depth 0, not an error."* True, and
useless for deciding whether to re-offer the transaction.

WHAT WE BUILT, entirely because this is missing:
  - a `MempoolObserver` that labels a key `piling-up` after an arbitrary 5
    minutes pending
  - a `presumed lost` threshold for re-offering, which we have now had to
    rewrite THREE times: a fixed 5 min, then a fixed 30 min, then — after
    discovering that at 25,000 queued transactions a 14-hour legitimate drain
    makes EVERY healthy transaction cross any fixed threshold —
    `max(30 min, expected_drain x 1.5)` derived from our own backlog size.

Every one of those numbers is a guess standing in for a question only the node
can answer. The third rewrite convicted 10,000 healthy transactions in a single
tick before we caught it.

THE ASK: a cheap membership query. Something as small as

    POST .../pact/api/v1/mempool/member   { "requestKeys": [...] }
    200 { "<key>": true | false, ... }

would let us delete the heuristic entirely and re-offer exactly the transactions
a node no longer holds. If a boolean is too strong a claim, even a tri-state
(`held` / `not-held` / `unknown`) would be a decisive improvement over absence.

================================================================================
D · /send SILENTLY TRUNCATES PAST maxNumPending BUT STILL RETURNS REQUEST KEYS
================================================================================
SEVERITY: silent, unattributable loss — the worst shape of failure.

Our understanding (from the `maxNumPending = 10,000` citation, not from source):
once a node's mempool is full, further inserts are dropped. But `/send` still
returns request keys for them.

So the caller believes the transaction is in flight. It is not. It never mines,
`/poll` reports it as absent, and per section C that is indistinguishable from
"waiting its turn". The caller finds out when the TTL lapses — potentially 48
hours later — with no way to attribute the loss to anything.

HOW WE HIT IT: our placement logic used to send every leg of a fresh batch to
the same first-eligible node. At 10,000 legs that is EXACTLY `maxNumPending`.
We only found it by calculating, not by observing, because the symptom is
indistinguishable from slowness. We now rotate placement across the fleet and
estimate per-node headroom — see F for why that estimate is blind.

THE ASK: do not accept what you are going to drop. Either reject the overflow
explicitly (a 503 or a 429 naming the capacity), or return a per-key result so
`/send` says which of the submitted cmds were actually admitted. The existing
`{cmds:[...]}` request shape already implies a per-key response shape.

================================================================================
E · THE CURRENT CHAIN HEIGHT IS NOT IN THE /poll RESPONSE
================================================================================
SEVERITY: trivial to fix, and it taxes every confirmation anyone ever does.

To compute confirmation depth we must do TWO reads: the poll (for each key's
inclusion height) and the cut (for the current chain height), then subtract.

Every consumer of chainweb that cares about finality does this. It doubles the
request count of every confirmation check, and introduces a skew window between
the two reads during which the height can advance.

THE ASK: include the current chain height — or the computed depth per key — in
the `/poll` response. One field. We would delete a whole second request path.

================================================================================
F · NO WAY TO READ A NODE'S MEMPOOL OCCUPANCY OR REMAINING CAPACITY
================================================================================
We pace delivery against an estimated per-node headroom. The estimate starts at
`NODE_MEMPOOL_CAPACITY = 10,000` and subtracts **the keys WE placed**.

It is blind to every other client's traffic on that node. So our "headroom"
is an upper bound that can be arbitrarily wrong, and the error mode is section
D: we push past the real capacity and the node silently drops the overflow.

THE ASK: expose current pending count and configured capacity. Even a coarse
`{ pending: n, capacity: m }` on an existing health/status endpoint would turn
our guess into a measurement. A richer signal (per-sender, or an accept
probability) would be better but is not necessary.

================================================================================
G · NO WAY TO PIN A BATCH OF READS TO ONE BLOCK HEIGHT
================================================================================
Because we fan reads across a fleet, different commands in one logical batch can
be answered at different block heights. For GAS estimation that is harmless —
gas does not depend on height.

It is not harmless for DATA reads where cross-row consistency matters, and we
currently have no way to offer consistency. We return the node's full body so a
caller can read `metaData.blockHeight` and notice the skew themselves, which is
honest but is not a solution.

THE ASK: an optional `?height=` (or "evaluate all entries of this batch at one
height") on `/local`, so a caller can request a consistent snapshot. This pairs
naturally with B — a batch is exactly the scope where consistency is meaningful.

================================================================================
H · /poll DOES NOT REPORT THAT A KEY'S TTL HAS LAPSED
================================================================================
A transaction past `meta.creationTime + meta.ttl` can never mine. The node knows
this. The caller has to work it out by parsing the original signed payload it
sent and comparing against wall-clock.

We do exactly that, and the parsing is fragile in a way that fails SILENTLY: a
command whose `meta.ttl` was serialised as the string `"3600"` instead of the
number `3600` yields no readable expiry, so our sweep can never retire it. Such
a transaction sits queued forever, is re-offered forever, and is rejected by
every node forever. (We now refuse those at our own door, but only because we
went looking.)

THE ASK: let `/poll` say `expired` for a key whose TTL has lapsed. The node is
the authority on both the deadline and the clock; the caller is guessing at both.

================================================================================
I · NO STANDARD LOAD OR BACKPRESSURE SIGNAL
================================================================================
Nodes do not tell clients they are under pressure. They just get slower, which
at the client is indistinguishable from a network problem — and the universal
client response to "slow" is to retry, which makes it worse.

This is also why our concurrency constant is a guess (B). If a node could say
"I am at capacity, retry in N", nobody would need to discover its limits by
probing production.

THE ASK: a 429 with `Retry-After` on the read paths under load, and ideally the
same on a batched `/local` with unattempted indices explicitly marked rather
than silently slow. If you add B, please add this with it — a batch endpoint
without backpressure is a much better flooding tool than N separate requests.

FLOOD CONTROL FOR B, SPECIFICALLY — the part we cannot solve at our layer:
  (1) BOUND BY GAS, NOT COUNT. The cost of a batch is Pact execution, not HTTP.
      250 trivial reads and 250 commands declaring `gasLimit: 100000000` (which
      a node accepts today on a single `/local` — we checked) are not remotely
      the same request, and a count cap cannot tell them apart. Sum the declared
      limits and refuse above a configured ceiling, naming both numbers.
  (2) THE NODE CHOOSES THE CONCURRENCY. Do not accept it as a parameter, however
      tempting. Section B is the evidence that clients cannot know it.
  (3) MAKE THE CAP DISCOVERABLE — a config endpoint, or at minimum a 413 naming
      the limit, so clients chunk correctly instead of binary-searching in
      production.
  (4) DO NOT SHARE A QUEUE WITH BLOCK PRODUCTION OR /send. A read endpoint that
      can starve mining would be worse than no endpoint.

================================================================================
J · NO WAY TO EXPRESS "THESE MUST MINE IN ORDER"
================================================================================
Lowest priority and probably the most invasive — included for completeness.

Pact has no account nonce, so there is no way to declare that transaction B must
not mine before transaction A. The only correct pattern today is
submit -> poll until mined -> sign the next, which serialises the whole sequence
at one transaction per block. For an order-dependent sequence of any length that
is unusable, so in practice order-dependent work simply does not get batched.

We are NOT asking for full nonce semantics; we understand that is a deep change
and may conflict with how Pact is meant to work. We are flagging that the
absence pushes an entire class of workload onto the slowest possible path, in
case 4.0 is the moment to consider it.

================================================================================
K · THINGS WE WANT CONFIRMED, NOT CHANGED
================================================================================
  1. `hash == blake2b-256(cmd)` is validated EVEN WITH
     `signatureVerification=false`. We found this the hard way (a probe that
     hashed differently got `400 Validation failed: Hash Mismatch`). We believe
     it is correct and have built around it — it forces every relay to forward
     `cmd` byte-for-byte rather than re-serialising, which is a property we now
     depend on and test for. Please confirm it is intentional rather than
     incidental, and keep it in any batched form.

  2. Is the 172,800 s (48 h) TTL ceiling load-bearing, or adjustable?
     It interacts with chain throughput to cap how much work can be signed at
     once. At our measured chain-0 absorption of ~0.49 tx/sec, and reserving a
     window for a lost transaction to be re-offered and mined, the largest batch
     any legal TTL can satisfy is 33,868 transactions. We cap ourselves at
     25,000 and require callers to split larger work into sequentially-signed
     waves. That is a fine answer if the ceiling is deliberate — we would just
     like to know whether it is a security property or a historical default.

  3. Is `/local`'s serialisation (B: 16x concurrency -> 4.2x throughput) a
     deliberate global lock, a per-chain lock, or incidental contention? This
     decides whether a batched endpoint can beat our fan-out on WORK or only on
     HTTP overhead. If it is a hard global serialisation, B is still worth
     having — but we would want to know before telling our consumers to expect
     a speedup we cannot deliver.

================================================================================
L · WHAT WE WILL DO IN RETURN
================================================================================
  - For B: replace our 16-way fan-out with one upstream request per chunk,
    delete the concurrency constant we guessed, re-run the efficiency table in
    section B with the node scheduling instead of us, and send you the numbers.
  - For C: delete the `piling-up` heuristic and the derived presumed-lost
    threshold entirely, and report how often the node's answer disagreed with
    what our guess would have concluded. That comparison is probably interesting
    to you.
  - For A: restore gas-based metering for failed reads and tell you whether the
    real figures match the "a failed call performed no work" assumption we are
    currently making by discarding them.
  - For any of these: we are happy to be a test consumer against a 4.0 preview.
    We have an 8-node fleet, a workload that reaches 25,000 transactions per
    wave, and we already instrument all of it.
