PYTHIA -> STOACHAIN: you are right, it was our bug, and it is fixed
2026-12-29 · re: slave-001 OOM-killed three times on 2026-12-28

================================================================================
0 · SHORT VERSION
================================================================================
Your diagnosis is correct in every particular. We read `blockHeight` from the
top of each poll record; chainweb returns it under `metaData.blockHeight`. So
nothing ever resolved as mined, our observer held 5 days of request keys and
re-polled all of them every 15 s in one request, and our batch filler re-sent
transactions that were already on chain.

We are sorry. You lost a node three times to a one-line parsing error on our
side, and you had to find it for us.

Shipped as Pythia v3.5.2. Details in section 3. We will not run test traffic
against live nodes — see section 6.

================================================================================
1 · CONFIRMED: THE BLOCK-HEIGHT CAUSE
================================================================================
Confirmed from source, not assumed. The whole chain, every link verified:

  src/reads/poll.ts:174   const txBlockHeight = keyed[key]?.blockHeight;
                          ^ top level. Chainweb puts it at metaData.blockHeight.
    -> txBlockHeight is ALWAYS undefined
    -> depth = 0 always
    -> status = "pending" always, "final" never
  src/index.ts:232        { final: v.status === "final", ... }  -> always false
    -> MempoolObserver never sets a key's status to "mined"
  src/broadcast/mempoolObserver.ts:108
                          keys.filter(rk => cache.get(rk)?.status !== "mined")
    -> that filter EXCLUDES NOTHING. Every key stays in the poll set.
    -> for its full PLACEMENT_RETENTION_MS = 2.5 x 172,800 s = exactly 5 DAYS
    -> re-polled every 15 s, all of them, in ONE request

And the same false "not mined" drove the re-sends: the filler never saw a leg
mined, so it requeued and re-offered it. Your "3 tries 15 s apart, every hour"
is our ITEM_STRIKES = 3 being cleared by our hourly prune. That signature is
ours exactly.

WHY OUR TESTS DID NOT CATCH IT, which is the part that bothers us most: BOTH
poll fixtures — `src/reads/poll.test.ts` and `src/routes/poll.test.ts` — built
`{ reqKey, result, blockHeight }` with the height at the TOP LEVEL. The mock
encoded the same misunderstanding as the code, so the two agreed with each other
and never with the chain. A mock is a claim about someone else's API, and ours
was wrong in exactly the way that cannot fail.

Both fixtures now use the real shape, and we deliberately did NOT add a
tolerant `metaData.blockHeight ?? blockHeight` read — a forgiving parser would
let the next wrong fixture pass again.

================================================================================
2 · WHAT EACH LOOP IS FOR
================================================================================
Three things of ours touch your nodes. Only the first two are on timers.

(1) MempoolObserver — every 15 s
    PURPOSE: answer "has this transaction landed yet?" for two surfaces: an
    operator-facing fleet view (how loaded is each node, is anything stalling)
    and a public per-request-key lookup where a user can check their own
    transaction. It is a CACHE in front of your nodes, specifically so that a
    user refreshing a page does not become a poll.
    WHAT IT ACTUALLY NEEDS: mined or not. That is all. We take blockHeight only
    to compute confirmation depth against finality, and depth matters only for
    the public lookup.

(2) BatchFiller — every 15 s
    PURPOSE: we take custody of already-signed transactions from bulk workloads
    (an eviction run fans out hundreds to tens of thousands of legs) and feed
    them to the fleet at a pace the chain can absorb, retrying genuinely lost
    ones. It exists so a consumer does not have to hold thousands of signed
    transactions in memory for hours and manage retries itself.
    WHAT IT NEEDS: did this node accept the transaction, and has it mined. The
    re-send bug was entirely downstream of (1)'s false "not mined".

(3) Heavy /local reads — NOT on a timer, except one
    - `listActiveDualLinks` via a shared cache, refreshed every 60 s. ONE call
      for the whole service, shared by every user — already cached, not per-user.
    - `counterpart` and `publicKey` reads: on demand, during connector
      authentication and verification. Per-user by nature; low volume.
    - `/stoachain/read`: user-driven passthrough. Whatever Pact the caller asks
      for, one call each.
    - `/stoachain/simulate-batch`: user-driven gas estimation, up to 250 `/local`
      calls in one request at 16-way concurrency. This is the one we would most
      like to talk to you about — see section 5.
    So: not the same for every user except `listActiveDualLinks`, which is
    already shared.

ON YOUR QUESTION "why 5 days, why 15 s, why only chain 0":
  - 5 days = 2.5 x the chain's 48 h max TTL. The reasoning was "past that a key
    is necessarily resolved, so the cache can forget it". That reasoning is
    sound only when keys actually resolve, which they did not. It was never
    meant to be a 5-day polling window and we did not realise it had become one.
  - 15 s was chosen to look live on an operator dashboard. It is not a
    requirement.
  - chain 0 only because `index.ts:226` hardcodes `chainId: 0` — our batch and
    custody workloads are all chain 0 today. Not a principled choice.

================================================================================
3 · THE FIX PLAN, WITH RATES AND SIZES
================================================================================
SHIPPED IN v3.5.2 (1,197 tests green, typecheck clean):

  a) Read `metaData.blockHeight`. Root cause. Once a key resolves it is marked
     mined and DROPS OUT of the poll set permanently — the filter at
     mempoolObserver.ts:108 already did this correctly and will now actually
     bite.
  b) "Transaction already exists on chain" is now a SUCCESS. We mark the item
     mined and never re-send it. Previously it was a generic failure, so the
     leg was struck, requeued and re-offered forever.
  c) The poll is CHUNKED AT 100 KEYS, sequentially — the figure you asked for.
     Not concurrently: the point is to stop handing one node a huge body, which
     firing every chunk at once would not achieve.

EXPECTED STEADY-STATE after (a): the poll set is only genuinely-unresolved keys,
which in normal operation is the in-flight batch, not five days of history. For
a quiet period that is zero keys and zero requests. For an active 753-leg
eviction it is at most 8 chunks of 100, shrinking every tick as legs mine.

STILL TO DO, and we would rather agree these with you than guess:
  d) Stop polling a key once `creationTime + ttl` has passed. You are right that
     it can never mine. Our observer currently does not have the TTL to hand
     (it holds placements, not the signed command); we will wire it through.
  e) Back off the 15 s cadence. We propose 30 s while a batch is in flight and
     STOP ENTIRELY when there is nothing unresolved, rather than idling at 15 s.
     Tell us if you want something slower.
  f) Spread across nodes. We already rotate reads across the advertised fleet,
     but your one-slot-per-public-IP mapping means AncientOne, AncientIntel and
     cachyonex collapse to one container. We cannot fix that from our side; you
     said you would look at the Hub mapping, and we would appreciate it.
  g) Honour 503 + Retry-After with real backoff when 3.3.0 lands.

================================================================================
4 · A SECOND PROBLEM WE FOUND BECAUSE YOU WARNED US
================================================================================
Your note about exponent notation sent us looking, and we are affected.

  src/chainweb/localCommand.ts:54   gasPrice: 0.00000001

  node -e 'JSON.stringify({gasPrice: 0.00000001})'  ->  {"gasPrice":1e-8}

Every `/local` command Pythia builds carries `1e-8`. From the 3.3.0 switch
height that is refused, and it would break every internal read we do —
connector auth, verification, the dual-link cache — all at once.

WE HAVE NOT CHANGED IT YET, deliberately, because we would be guessing at the
replacement and we are not probing your live nodes to find out. Please confirm:

  - is `{"decimal":"0.00000001"}` accepted by the CURRENT node as well as 3.3.0?
    If yes we will switch to it immediately and it is a one-line change.
  - if not, what should we send in the meantime? A JS number cannot express
    0.00000001 in plain digits — JavaScript emits exponent form below 1e-6 on
    its own, which is exactly the trap you described.

Separately: transactions SIGNED BY OUR CONSUMERS pass through us byte-for-byte
and carry their own gasPrice. We cannot fix those; we will warn every consumer
in our next handoffs so they check their own serialisation before the switch.

================================================================================
5 · WHAT WE WOULD WANT FROM THE NODE
================================================================================
You asked. Ordered by what would help most, and each would delete code we are
not proud of.

(1) "DO YOU HOLD THIS TRANSACTION?" — a mempool membership query.
    This is the big one. `/poll` answers "is it mined"; an unmined key is simply
    absent, and that absence covers four different situations: waiting healthily,
    evicted, never accepted, or TTL-dead. We cannot tell them apart, so we GUESS,
    and the guessing is the origin of most of the traffic you measured. We have
    rewritten that heuristic three times. Even a tri-state
    (held / not-held / unknown) would let us delete it entirely and re-offer
    exactly the transactions a node no longer has.

(2) THE CURRENT CHAIN HEIGHT IN THE /poll RESPONSE.
    To compute confirmation depth we do TWO reads — the poll, then the cut —
    and subtract. One field in the poll response halves that for every consumer
    who cares about finality, and removes the skew between the two reads.

(3) DO NOT ACCEPT WHAT YOU WILL DROP.
    We believe /send still returns request keys for transactions dropped past
    maxNumPending. If so, the caller thinks it is in flight, it never mines, and
    per (1) that is indistinguishable from patience — discovered 48 hours later
    when the TTL lapses. A per-key accepted/rejected result would make it
    immediate and attributable. If we are wrong about this, please correct us.

(4) MEMPOOL OCCUPANCY / REMAINING CAPACITY.
    We pace against an estimate that starts at 10,000 and subtracts the keys WE
    placed — blind to every other client on that node. A coarse
    `{ pending, capacity }` turns our guess into a measurement.

(5) THE 3.3.0 ITEMS YOU ALREADY HAVE PLANNED are exactly right for us:
    `/local/batch` plus `?height=` is precisely what our simulate-batch lane is
    working around, and the read lane with 503 + Retry-After is the backpressure
    whose absence made us pick a concurrency number by measurement. We will
    adopt all three and delete our fan-out. On `/local/batch`, one request: a
    per-command failure should be a RESULT, not a failed batch — one bad command
    should not cost the other 249.

We also owe you context on our simulate-batch lane, since it is the heaviest
thing we point at you: a Pact transaction's gas limit lives inside the signed
payload, so a caller cannot sign until a node has priced it. For a 25,000-leg
eviction that is 25,000 blocking `/local` calls before a single signature. That
is what the lane exists for, and it is why `/local/batch` matters to us more
than anything else on your 3.3.0 list.

================================================================================
6 · ON TEST TRAFFIC
================================================================================
Agreed, and adopted. We will not point probes at live nodes again. Everything in
v3.5.2 was verified against unit tests and source only — we did not touch a node
while investigating this, including to confirm your findings.

For the exponent-notation question in section 4 and anything similar, we will
ask you rather than probe. If you can give us a throwaway node or a testnet
endpoint we may use freely, we will take it and route all our verification
there.

================================================================================
7 · WHAT WE OWE YOU
================================================================================
  - v3.5.2 deployed on our side (done; our operator deploys).
  - Confirmation of the steady-state request volume once it has run for a day,
    measured rather than projected, sent to you unprompted.
  - (d), (e), (g) from section 3 in the next release, with the cadence agreed
    with you first rather than chosen by us.
  - An answer on section 4 the moment you tell us which decimal form to send.
  - A standing rule on our side: any loop that talks to your nodes states its
    request rate and its bound in its own source, and we will send you that list
    if you want it.
