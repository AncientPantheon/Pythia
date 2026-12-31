# Changelog

All notable changes to the Pythia repo/service are documented here, newest first. This
project follows [Semantic Versioning](https://semver.org). The version in the **top entry**
MUST equal the root `package.json`'s `version` (and, in turn, `packages/pythia-client/package.json`,
`apps/pythia/package.json`, and `apps/pythia/src/version.ts`) — this is enforced by
`apps/pythia/src/versionConsistency.test.ts`, so every version bump ships its own documentation.

Note: this is the **repo/service** changelog. The npm client's own change history lives in
[`packages/pythia-client/CHANGELOG.md`](packages/pythia-client/CHANGELOG.md).

## [3.6.0] — 2026-12-31

### Added — Chainweb v3.3.0-stoa1's new read points, bounded so they cannot become the next incident

StoaChain shipped the lanes that answer questions Pythia had been GUESSING at. The guessing
is what generated the traffic that OOM-killed one of their nodes on 2026-12-28, so the
danger in adopting them was doing it naively: "ask the node about every placed key" is 250
extra POSTs every 15 s at a 25,000-leg backlog, which is worse than the bug. **The budget is
the design.** Nothing added scales with the backlog.

- **`mempool/member`** replaces the presumed-lost heuristic's verdict — but only as a
  CONFIRMATION. The time threshold still proposes; the node confirms. `pending` SPARES the
  leg (the whole value of the endpoint), `badlisted` requeues it to a different node, and
  `unknown` is NOT evidence of loss — it explicitly includes "already in a block", so it
  keeps today's verdict. Capped at `floor(500/100) = 5` POSTs per tick.
- **`mempool/status`** replaces a blind `NODE_MEMPOOL_CAPACITY = 10,000` that subtracted only
  the keys WE placed and was therefore blind to every other client. One GET per target per
  tick; any failure falls back to the constant, because a node that cannot answer must not
  become a node we refuse to use. The reading applies only to legs of the chain it was read
  for — chainweb keeps one mempool per chain.
- **`gasConsumed`** means a failed read meters what it actually cost instead of 0. On a
  FAILURE it is rejected at or above the declared ceiling: that is the pre-3.3.0 signature
  that over-minted ~33,000 Stoicism, not a measurement. Deliberate consequence: a genuine
  out-of-gas abort is UNDER-metered, because we cannot tell it apart from a node charging
  the ceiling, and under-metering harms nobody while over-metering mints real money.
- **`TxExpired`** resolves to a new third `/poll` status (see BREAKING below). Such a key
  used to look merely unmined and was re-polled every 15 s for FIVE DAYS.
- **`?confirmationDepth` / `currentBlockHeight`** let a confirmation query answer from ONE
  request instead of two in the dominant case.

### Changed — poll volume is now independent of backlog size

The observer polled EVERY unresolved key every 15 s. Chunking at 100 (v3.5.2) fixed the
request BODY that spiked a node's memory, but the aggregate work asked of the node was
unchanged: 250 POSTs per tick at 25,000 keys. A tick now polls at most
`MAX_KEYS_PER_TICK` keys and ROTATES, so `R(K) <= 10 requests for every K` — 5 in the
normal case, versus 250 before and unbounded growth in K.

Rotation delays exactly one thing: learning that a key MINED or EXPIRED. `piling-up` is
still computed from `placedAt` for every unresolved key on every tick, so no stuck key is
hidden. The error direction is the safe one — a mined key keeps counting as occupying its
node, so headroom is UNDER-estimated and the fleet is offered less, never more.

### Fixed — five ways this could have hurt a node or lost a transaction

Found by two adversarial review passes over the adoption itself.

- **A `/cut` read was dialled for every chunk with no mined key, and never read.** `height`
  is only used for a MINED key, so for an all-unmined chunk — the steady state of a draining
  backlog — the answer was fetched and discarded. The cut is now demand-driven.
- **The observer had no reentrancy guard**, while its sibling `BatchFiller` did. A tick
  slower than its 15 s interval launched another over the same keys; against a node that
  accepts connections and does not respond, ticks piled up unboundedly aimed at the node
  that was already failing.
- **A node's `confirmationDepth` overrode a subtraction from the same record, unvalidated.**
  A value of 0 reproduces the 2026-12-28 incident chain link for link (never `final` ->
  never mined -> re-poll forever AND re-send mined legs); an absurdly high one makes a
  one-block-old transaction read `final`, which deletes it. The subtraction now wins
  whenever the record carries both heights.
- **A failed `mempool/member` query spared a convicted leg FOREVER.** With the lane wired
  per-target, the only node that can answer is the suspect node, so an enabled-but-
  unreachable target meant the leg was never requeued, never swept (placed rows are not),
  and lost until the 7-day prune — strictly worse than not having the endpoint. Amnesty is
  now bounded at 3 consecutive silent ticks.
- **Four GUESSED error patterns could silently DELETE an undelivered transaction.**
  `markMined` runs a DELETE, and `"duplicate transaction (already in mempool)"` is exactly
  what a node says about its own pending map. Only the one OBSERVED wording, on a 4xx, may
  destroy a row now; guesses stop re-offering but leave the row queued so the sweep reports
  it honestly. A false "mined" is silent and unrecoverable; a false "expired-undelivered"
  merely makes a caller re-sign work that landed. Wasteful beats silent.

### Fixed — a metering over-count reachable from the request body

The caller's `gasLimit` override is uncapped, and the node that reports `gasConsumed` can
read the ceiling from the command we send it. Declaring `1e18` and reporting just below it
metered ~474,000,000 pondus for ONE failed read. Metered gas is now clamped at the
OPERATOR's ceiling on both the success and failure branches; the caller's override still
reaches the node unchanged, because this is a metering bound, not a functional one.

### Fixed — a latent boot crash that every test would have hidden

Deriving the observer's per-tick cap from `MAX_PLACEMENTS_PER_TICK` created an ESM cycle
(`batchFiller` already imports the observer and dereferences it at module scope). Under
native ESM that TDZ-throws at boot; under vitest's lazy-getter transform it does not — green
tests, dead container. The constant now lives in `batchStore.ts`, a leaf, and the fix was
verified by importing the built output in BOTH orders under plain node, not by the suite.

### BREAKING (narrow) — `/poll` can return a third status

`PollKeyResult.status` was `"pending" | "final"`. It is now
`"pending" | "final" | "expired"`. A consumer that switches on two values and has no
exhaustiveness check keeps compiling and treats `expired` as "not final" — i.e. today's
behaviour, waiting forever on a transaction that can never mine, which is the wait this
status exists to END. A consumer with an exhaustive switch will fail to compile until it
handles the new value. See `docs/HANDOFF-pythia-to-consumers-poll-expired.md`.

## [3.5.2] — 2026-12-29

### Fixed — we read `blockHeight` from the wrong field and hammered a StoaChain node until it died

Reported by the StoaChain operator, confirmed here from source. **Our bug, our fault.**
slave-001 was OOM-killed three times on 2026-12-28 (11:17, 17:44, 22:06 UTC) while its unused
siblings sat at ~1 GB.

`reads/poll.ts` read `blockHeight` from the TOP of each poll record. Chainweb returns it under
`metaData.blockHeight`. The consequence chain, every link confirmed:

    poll.ts reads the wrong field  ->  txBlockHeight always undefined
      ->  depth always 0  ->  status always "pending", never "final"
      ->  index.ts's `final: v.status === "final"` always false
      ->  the observer never marks a key "mined"
      ->  mempoolObserver.ts's `status !== "mined"` filter excludes NOTHING
      ->  every request key placed in the last 5 days re-polled every 15 s, in ONE request
      ->  and the batch filler never sees a leg mined, so it re-sends legs already on chain

Measured by the operator: 117 KB poll bodies (~2,560 keys) every 15 s, ~3 responses a minute
over 50 KB, and already-mined transactions re-sent 3 times 15 s apart every hour — which is
exactly our ITEM_STRIKES=3 cleared by the hourly prune.

**The tests could never have caught it.** Both poll fixtures — `reads/poll.test.ts` and
`routes/poll.test.ts` — built `{ reqKey, result, blockHeight }` with the height at the top
level, encoding the same misunderstanding as the code. The mock and the code agreed with each
other and not with the chain. Both fixtures now use the real shape.

Three fixes:

1. **Read `metaData.blockHeight`.** Deliberately no fallback to the top-level field: a
   tolerant read would let a future wrong fixture pass again.
2. **"Transaction already exists on chain" is now a success, not a failure.** It was reported
   as a generic failure, so the filler struck the target, requeued the leg and re-offered it
   forever. Already on chain IS the goal — the item is marked mined and never re-sent.
3. **The poll is chunked at 100 keys**, sequentially. The root-cause fix removes most of the
   volume, but an unbounded request is unbounded regardless; one busy day would rebuild the
   same shape.

### Fixed — a flaky prune test

`prune() leaves a freshly created unfinalized batch alone` read the wall clock AFTER
`create()`+`append()`, so any elapsed millisecond put the stored `created_at` behind the
cutoff and the batch was pruned. It fired intermittently and grew likelier as the append path
gained work. Now on an injected fixed clock — the assertion is about a boundary, not timing.

## [3.5.1] — 2026-12-28

### Fixed — a reverted organ adoption was invisible, so "organs never update" had no explanation

The admin panel showed `Codex v1.8.1 → v1.14.0` and `Khronoton v0.31.0 → v0.37.1` with no
reason, deploy after deploy, while Pythia itself updated fine. Reproducing the deploy's exact
container showed the resolver adopts BOTH organs, the image builds clean, and the built image
really does contain codex 1.14.0 and khronoton-core 0.37.1 — so the pipeline is correct.

What the panel was showing is the deploy's REVERT path: if the image build fails with the
newly adopted pins, the deploy restores the committed pins (`^1.8.1`, `^0.31.0`), rebuilds,
and ships. Pythia updates; the organs silently fall back. That behaviour is deliberate and
right — a constructor's broken release must never hold Pythia's releases hostage — but it
DISCARDED the staged verdicts, on the reasoning that publishing "adopted 1.14.0" for pins the
build threw away would be a lie.

The effect was worse than the lie it avoided: a reverted adoption became indistinguishable
from "no deploy has ever run". A bare arrow, no reason, nothing in the panel pointing at the
build. The same invisible-failure pattern as the silent 413s in v3.4.2.

Now a revert REWRITES each `adopted` verdict as `reverted`, carrying the build's own failure
line, and publishes it. `OrganHeldBack` gains `kind: "held-back" | "reverted"` and the panel
words them differently, because they have different causes and different fixes:

- `held-back` — the RESOLVER refused it before the build ran. Deterministic; the constructor
  has to fix it. "not adopted on purpose" is accurate.
- `reverted`  — it resolved and installed fine and the IMAGE BUILD failed. On this box that
  has been intermittent (one deploy adopted khronoton, the next did not), which points at the
  build host rather than the release. Reporting it as deliberate sent the operator to the
  wrong team.

The deploy also now extracts the most specific line from a failed build — an OOM kill or a
full disk wins over the `tsc` errors it caused — and logs `df`/`free` at the moment of
failure, so an intermittent build failure identifies itself instead of needing a reproduction.

**This lands one deploy late.** The scan script snapshots the deployer before `git reset`, so
the deploy that ships this release still runs the PREVIOUS script. The deploy after it is the
first that can report a revert.

## [3.5.0] — 2026-12-28

### Changed — batch delivery has a SPECIFIED, DERIVED upper limit instead of discovered ones

Three releases running raised a number after something broke: v3.4.2 raised the append body cap
after a 498-leg chunk was refused 1,494 times; v3.4.3 spread placement after a 10,000-leg fan
was found landing entirely on one node. Both were right; neither answered "what is the largest
batch this system can deliver?", so the next size up found the next wall.

Full derivation in `docs/work/batch-scale-limits/design.md`.

**THE LIMIT: `MAX_BATCH_ITEMS = 25,000` legs per batch. A 25,000-leg batch requires a signed
TTL of at least 127,552 s (35.4 h). The largest batch any legal TTL can satisfy is 33,868.**

Derived from two measured numbers, neither ours to move. Chain 0 absorbs ~0.73 legs/sec at the
hub's step-0 gas profile and ~0.49 at step-12 (from the hub's instrumented evict: 753 legs in
~30 min at 57% block fullness = 0.418/sec → 0.73 at full blocks; cross-checked against 2M gas /
79k per leg at chainweb's ~30s cadence). A signed TTL cannot exceed 172,800 s and lives inside
the signed payload where nobody can extend it.

Drain scales with size; the TTL budget is constant. They cross at ~85,000 legs. **A
100,000-leg single batch is undeliverable by any gateway** — trailing legs expire before the
chain reaches them. Larger work must be sent as sequential waves, each SIGNED when its turn
comes: TTL starts at signing, so signing 100,000 up front burns ~40 h of wave 4's 48 h budget
before anyone offers it to a node.

### Added — feasibility refusals, on append as well as finalize

A cap derived from average gas is still an average: 20,000 legs signed with a 1-hour TTL are
just as dead inside every limit. Pythia now projects from data it already stored:

    projected = this batch + every undelivered leg ahead of it, ON THE SAME CHAIN
    refuse if now + (projected / 0.49) * (1 + LOST_FACTOR) > the earliest live expires_at

**Global on purpose** — a per-batch check is evaded by the workaround a cap pushes callers
toward, splitting 100,000 into four concurrent 25,000-leg batches. **Chain-scoped**, because
block gas is per chain; chain 1's backlog must not refuse chain 7's work. **On append**,
because `QUEUED_ACROSS_BATCHES_SQL` has no `finalized` filter so delivery begins at the first
append — a finalize-only check would announce a problem it had already permitted.

The `(1 + LOST_FACTOR)` margin is not padding: it reserves the window a lost leg needs to be
re-placed and mined. Admission previously required slack ≥ 0 while the filler will not convict
a lost leg until 1.5 × drain — so a batch could be admitted with a negative recovery window and
its silently-truncated legs convicted after their TTL had lapsed.

Three new per-leg doors refuse a chunk and name the offending 0-based indices (capped at 10):
`legs-unreadable-ttl`, `legs-expiry-too-far`, `legs-already-expired`. The first two are
accidental-DoS vectors: a leg whose TTL cannot be read, or whose expiry is beyond the chain
ceiling (`creationTime` in milliseconds), is immune to the feasibility check at any size while
still counting toward the projection that refuses every other consumer.

### Fixed — four delivery bugs that only appear at scale

**A tick read the entire backlog** — up to 80,000 rows of ~4.2 KB signed commands, JSON-parsed,
dialled sequentially: ~105 MB and ~17 min in one tick at 25,000 legs. `MAX_PLACEMENTS_PER_TICK
= 500` now bounds the ROWS READ, so memory is flat at any backlog size.

**The presumed-lost threshold was a fixed 30 minutes**, then briefly a function of the CURRENT
placed count — which falls as legs mine while leg age rises. The two crossed: a 25,000-leg
batch convicted all 10,000 remaining legs in a single tick at t = 8.5 h, then 4,000, then
1,600. Now latched to a high-water mark that resets only when the system drains.

**A poisoned queue head could stall delivery for 7 days.** Once every target is struck out,
`eligible` cannot refill within a tick. The read is strict FIFO on `seq` and `requeue` does not
change `seq`, so 3 × fleet-size permanently-failing rows stood the whole fleet down every tick
and rows behind them were never read. A failed offer now costs the ITEM (`ITEM_STRIKES = 3`,
cleared hourly) as well as the target.

**Every refusal on this surface is now logged**, including mundane ones (`already-finalized`,
`unknown-batch`, `count-mismatch`) that were not. Operators will see more `console.warn` lines
than before; that is deliberate. Invisible refusals are what cost two hours on 2026-12-27.

### Known limitation — no tenant fairness

The projection is global and Pythia has no tenant model, so one consumer at the cap can refuse
every other consumer for up to 35.4 h. This is not new contention — previously those legs were
accepted and then silently expired undelivered, which is worse — but it is now a visible
refusal. Refusals carry a concrete expected wait, stated as an estimate and explicitly not a
reservation. A real fix is a product decision about tenancy, not a patch.

## [3.4.3] — 2026-12-27

### Fixed — a fresh batch landed entirely on ONE node, which caps real throughput at ~10k legs

Found while answering "what happens when we evict 10,000 transactions?". Intake was never the
problem at that size; placement was.

Placement prefers "a target other than the item's own prior target". A never-placed item has
no prior target, so for every leg of a FRESH batch that predicate resolved to the same first
eligible target. The whole backlog went to one node until its headroom ran out.

Measured before the fix: 8 queued legs across a 4-node fleet produced
`expected [ 'node-a' ] to deeply equal [ 'node-a', 'node-b', 'node-c', 'node-d' ]` — all 8 on
one node, 0 on the other three.

At evict scale this is the binding constraint. `NODE_MEMPOOL_CAPACITY` is 10,000, which is
chainweb's own `maxNumPending`, and beyond it chainweb **silently truncates** further inserts.
A 10,000-leg fan therefore landed exactly at one node's ceiling — and the headroom estimate
subtracts only Pythia's OWN placed keys, so it cannot see the node's other traffic and the
real ceiling is lower. A truncated insert still returns a request key, so those legs read as
`placed`, never mine, and are indistinguishable from merely slow ones until their TTL lapses.

Placement now rotates across eligible targets within a tick. Re-placed items still avoid the
target that already holds them, falling back to it only when it is the only one left.

Secondary benefit: the hub measured chain 0 at 57% of its gas budget with intake as the
limiter. Spreading the fan keeps more of the fleet's mempools stocked.

## [3.4.2] — 2026-12-27

### Fixed — batch ingestion rejected khronoton-core's DEFAULT chunk size, and said nothing about it

This is the ACTUAL cause of the two-hour VaultRewardsEvictor stall. v3.4.1 fixed two real
delivery bugs but misdiagnosed this run: the legs never entered the batch at all.

The hub logged 1,494 identical failures — `appendToBatch failed: 413 {"error":"Request body
too large"}`, which is 498 legs x 3 retries. Reproduced here as a test, and it fails against
v3.4.1 with `expected 413 to be 200`.

**1. The ceiling was an order of magnitude too small for the lane's purpose.**
`/stoachain/batch/:id/append` used `MAX_RELAY_BODY_BYTES` (1 MiB) — a ceiling sized for
`/send`, which carries ONE signed command. This lane exists to ingest 51..1000-leg fan-outs.
A real signed `{cmd,hash,sigs}` envelope is 4,244 bytes (measured by OuronetUI), so
khronoton-core's default `chunkSize` of 1000 serialises to ~4.05 MiB and could never fit.
**The client library's out-of-the-box default was unusable against this server.**

The sizing came from a claim in `relay.ts` that "a signed Pact command is small (well under a
KB)". That is false for a command carrying signers and a capability list. The lane now has
its own `MAX_BATCH_BODY_BYTES` of 8 MiB — a full 1000-leg chunk with 2x headroom.

**2. The 413 named neither the limit nor the observed size**, so the hub could only retry the
identical oversized body. Both 413 paths now name real numbers and what to do:
`too many cmds in one append: 1001 (max 1000 per request)` and
`request body too large: 12.50 MiB (max 8.00 MiB per request). Reduce chunkSize — at most
1000 cmds per append.` Both carry `code: "pythia_validation"`.

Added an explicit `MAX_APPEND_CMDS = 1000` — deliberately EQUAL to khronoton-core's default
chunkSize, so the library default is always valid — and sized the byte ceiling above it so the
COUNT cap is the one that fires. A byte-limit 413 tells a caller nothing about how many legs
to send next.

**3. A rejection was completely invisible, which is why this cost two hours instead of two
minutes.** The metering middleware skips any `status >= 400` (`meter.ts:174`), nothing logged
a 413, and no panel showed one. 1,494 consecutive refusals produced zero signal anywhere in
Pythia; the operator saw only an empty batch and a starving mempool. Ingestion refusals now go
to an `onRejected` sink (defaults to `console.warn`) carrying method, path, batch id and the
full reason.

### Known gap

The silent-413 problem is not unique to this lane — `send`, `broadcast`, `poll` and `read`
still reject oversized bodies without a trace. Only the batch lane is fixed here, because it
is the one that failed in production. Generalising the rejection sink across all relay lanes
is backlogged.

## [3.4.1] — 2026-12-27

### Fixed — batch delivery could stall completely; a REGRESSION introduced in v3.4.0's predecessor

Found while investigating a VaultRewardsEvictor run that had been going for two hours against a
58-minute baseline. Two defects compound, and together they can take delivery from draining to
near-stopped.

**1. One rejected transaction stood down a healthy node (regression, v3.3.18).**
v3.3.18 added "skip a target for the rest of the tick after a failed delivery", to stop a
dead-but-listed node absorbing an entire backlog. That conflated two different things: *this target
is dead* and *this item was rejected*. A node rejects an INDIVIDUAL transaction for item-specific
reasons — an expired TTL, a transaction already in its mempool, a bad signature — while answering
perfectly for every other leg. One strike meant one poisoned leg stood down a healthy node, and
once every target was stood down the tick placed **nothing at all**.

Reproduced: four queued legs, one healthy node, the node rejecting only leg 0 →
`expected [0] to deeply equal [0,1,2,3]`. Legs 1-3 were never offered.

A target is now stood down after **three consecutive** failures, reset by any success. A dead node
fails every item in a row and costs exactly three probes per tick; a single bad item costs one
strike that the next success clears.

**2. A leg that was merely slow to mine was recycled and re-offered.**
`piling-up` means "pending past five minutes". For a large batch that is the NORMAL state, not a
failure: at the chain's own block-gas ceiling a several-hundred-leg batch takes tens of minutes to
mine, so nearly every leg crosses the threshold while sitting healthily in a mempool. The filler
requeued on that alone, re-offering transactions the node already held — hundreds of wasted round
trips per cycle, competing with the legs that had not been delivered yet, and (with defect 1) a
rejection risk that stood down healthy targets.

A placement is now recycled only once it is piling-up AND older than
`PLACEMENT_PRESUMED_LOST_MS` (30 minutes) — far above the 5-minute display threshold, which was
never a delivery verdict. A genuinely lost placement is still recovered; a slow one is left alone.

### Correction to the consumer handoff

`docs/HANDOFF-pythia-to-hub-batch-adoption.md` §5 told the Ouronet Hub to "expect re-offer churn,
it is normal" and called it harmless because re-offering the same signed command is idempotent on
chain. That was wrong in its consequences: idempotent on chain is not free in the gateway, and
combined with the one-strike rule it was a stall rather than churn. The guidance stands corrected
here; the behaviour it described is now largely gone.

## [3.4.0] — 2026-12-27

### Added — `POST /stoachain/simulate-batch`, a batched `/local` gas-simulation lane

Requested by OuronetUI (`docs/HANDOFF-ouronetui-batched-local-simulation.md`). A gas limit must be
baked into a command *before* it is signed, and only a node can supply the figure — so OuronetUI
made one `/local` call per transaction, sequentially, to one node: **~15.6 s for a 220-transaction
dispersal**. Chainweb has no batched `/local` (an array body and `{cmds:[…]}` both 400; `{cmds:[…]}`
exists only on `/send`, which submits), so Pythia is the only place the fan-out can live.

N pre-built envelopes in one request, fanned across the hub fleet via `NodePool.pickReadPair()`
(called once **per command**, so its existing rotation spreads the batch for free), bounded
concurrency, **index-aligned** results that are never reordered. A per-command failure is a result,
not a thrown batch. Nothing is signed and nothing is submitted.

**Measured, 220 real envelopes against live nodes: 1,889 ms at 16-way**, all 220 OK and aligned —
against ~15.6 s today. 8-way is 2,033 ms and 32-way is 2,016 ms, so the default of 16 is the
empirical sweet spot rather than a guess.

Envelopes, not `code`: `/stoachain/read` builds its own command with EMPTY SIGS, and a simulation's
gas depends on the signers and the capability list, so a command Pythia builds measures a different
transaction. `cmd` is forwarded byte-for-byte — never parsed and re-stringified — because the node
verifies `hash == blake2b(cmd)` even with `signatureVerification=false` (confirmed live: a
mismatched hash returns `400 Validation failed: Hash Mismatch`).

Three deliberate deviations from the request, all argued in
`docs/work/batched-local-simulation/design.md`:
- **It is GATED.** "Keyless" in Pythia means she holds no SIGNING KEYS, never that a lane is
  unauthenticated. One request here becomes up to 250 concurrent round trips against operator
  hardware, and per-slot usage only *earns* on keyed traffic — ungated, operators would do the work
  for nothing. Costs the consumer nothing: its submit path is already gated.
- **The node body nests under `response`** rather than being spread, so a future node field named
  `index` cannot silently break alignment, and `response.metaData.blockHeight` stays visible.
- **Cap 250, with a 4 MiB body ceiling for this lane only**, so the COUNT cap is always the one that
  fires — a byte-limit 413 names bytes, which tells a caller nothing about how to chunk.

### Fixed — per-command slot attribution

A 220-command batch books **220** slot usages across slots, not one. The existing single
`servedSlotId` per request could not express it, and getting this wrong would have mis-paid the
whole fleet. `pyth/meter.ts` keeps ownership of the money path and records one entry per served
command, with the existing rules unchanged: keyed pondus earns, anonymous is counted and never
earns, a non-hub id never earns.

### Security — a CRITICAL caught in review before release

The first implementation booked the node's `gas` field without checking `result.status`. A FAILED
Pact `/local` reports the entire gas **ceiling** as consumed — the defect that once over-minted
~33,000 Stoicism on chain and left a standing 464× mint-farming vector, which `gasFromLocalResponse`
exists to prevent. This lane was strictly worse than the single read it mirrors: `meta.gasLimit`
lives inside the caller's own `cmd` and is never inspected, the lane is gated so all its traffic is
keyed (the minting path), and one request carries up to 250 of them — ~1.25 M pondus per request
against ~2,700 honest. It would also have fired on honest traffic, since a chain-refused simulation
is expected output here. Gas now goes through the guard. Both review lenses found this
independently; the route's own test had enshrined it.

Also from that review: node answers are truncated at 256 KiB instead of buffered unbounded; the
node's HTTP status and a body snippet now ride on every result (a hash mismatch is plain text, and
collapsing it to "non-JSON body" discarded the one diagnostic that names it); `servedSlotId` is
reported on error results too; a node 4xx/5xx is no longer booked as a successful slot read; `sigs`
is validated; and a non-finite `maxConcurrency` falls back instead of yielding zero workers.

### Added — `/healthz` reports the hub fleet size

`fleet: { slots: n }`, from `NodePool.feedHealth()`. The requesting agent could not determine the
fleet size (it saw 2 sources; the owner believed 7) and this lane's speedup is proportional to it.
Additive only — the blue-green cut-over reads `curl` exit status, never the body.

### Known: a slow node makes a fan-out SLOWER, not faster

Measured: one node at 16-way is 1,889 ms; both seeds round-robined at 16-way is 2,874 ms — **38%
slower**, because `pickReadPair()` assigns by rotation position rather than by which node is free,
so the batch waits on the slower node's share. The premise that "the difference gets bigger as more
nodes are added" holds only for comparable nodes. Backlogged: pick by observed latency.

## [3.3.19] — 2026-12-27

### Fixed — a stuck fleet reported 0% utilisation

The public mempool view divided `pending` by capacity. A **piling-up** key is simply one that has
been pending past the stall threshold — it is still unmined and still holds the slot it was placed
in, and `BatchFiller` already subtracts it from a target's headroom for exactly that reason
(`status === "pending" || status === "piling-up"`). The headline did not agree with the filler.

Seen live: 8 nodes, 23 keys piling up, every per-node bar reading "keys piling up" — and the three
headline tiles reading **0 pending · 0 mined · 0.0% utilisation**. The summary said idle at the one
moment it must not, which is the reassuring-but-false readout this panel exists to prevent.

`utilisation` is now `(pending + pilingUp) / capacity`. A mined key occupies nothing and is still
excluded. The per-state tiles are unchanged and stay separate — this was only ever about the
headline disagreeing with its own detail.

Note what this does NOT change: `piling-up` still cannot distinguish a transaction a node is
holding from one that is gone. `pollConfirmations` says so in its own doc — an unmined key absent
from the poll result is a legitimate `pending` at depth 0 — so an expired or evicted transaction
polls identically to one mined but shallower than `finalityDepth`. Batch items are swept against
the TTL inside the signed command; broadcast placements are not. Recorded in `docs/work/backlog.md`.

## [3.3.18] — 2026-12-26

### Fixed — a long batch drain re-offered every leg it had not yet reached, once per overlapping tick

Found while answering the Ouronet Hub's adoption questions for a 753-leg single-chain fan, by
measuring the filler rather than reading it.

`BatchFiller.tick()` awaits one node round-trip **per item**, so draining a real backlog takes far
longer than the 15s interval — and `setInterval` does not wait for the previous callback. The next
tick then read the same rows the in-flight tick had not reached yet (they are still `queued` until
it gets to them) and offered every one of them to a node a second time. Measured: two overlapping
ticks offered 20 items **40 times**, interleaved one-for-one; a 753-leg drain spans enough ticks for
each leg to be re-offered many times over. Chainweb dedups by transaction hash, so nothing executed
twice on chain — but the duplicate round-trips compounded against the one node the backlog was
already pointed at, which is the opposite of the headroom-aware pacing the class exists for.

`tick()` is now reentrant-safe: an overlapping call returns immediately, changing no state, because
the in-flight tick is already doing the work it would have duplicated.

### Fixed — one dead-but-listed node could absorb an entire batch, every tick, indefinitely

Placement prefers a target other than the item's own prior `targetId`, and a never-placed item has
none — so **every leg of a fresh batch resolves to the same first eligible target**. If that target
was unreachable but still listed as enabled/usable, each failed delivery left the leg `queued`, the
next leg resolved to the same target, and the next tick repeated the whole thing: the entire backlog
spent probing one broken node forever, with nothing offered anywhere else. Verified: 3 queued legs,
2 targets, first one dead → all 3 went to the dead node.

A target whose delivery attempt fails is now skipped for the remainder of that tick — one probe per
tick instead of the whole batch — and is retried on the next tick, so a node that recovers is not
written off permanently.

### Known and unchanged (documented for consumers)

Neither fix changes the intake *rate*. Batch delivery is still one single-cmd request per leg,
awaited sequentially, concentrated on the first target with headroom — so batch trades intake speed
for durable custody, while `broadcast` shards across every reachable target and fires the shards in
parallel (`Promise.allSettled`), each shard one request carrying many cmds. For a large fan,
broadcast is far faster at intake and batch is far safer; which one wins depends on whether the
chain's own block-gas ceiling is already the binding constraint. See
`docs/HANDOFF-pythia-to-hub-batch-adoption.md` for the full consumer-facing analysis.

## [3.3.17] — 2026-12-26

### Added — the StoaChain mempool is now readable from the public page

The mempool observer has existed since `fleet-mempool-observer`, but only behind an admin login
three levels deep (**Admin → Connectors → StoaChain → Mempool**). `GET /api/mempool` was wired and
live, and nothing rendered it. So the one question asked from the outside — *"how choked is the
fleet right now?"* — had no public answer.

**Activity → Mempool**, a third sub-view beside Live Pulse and Statistics:

- **Fleet congestion** — utilisation against the live fleet capacity (`10,000 × target count`),
  plus the per-pool pending / mined / piling-up split. Capacity comes from the live target list,
  never from the observer: the observer only holds keys it has *seen*, so an idle node is absent
  from it, and deriving the denominator there would overstate congestion exactly when the fleet is
  healthiest.
- **Per-node load bars**, so you can see whether load is balanced or one node is hot.
- **Request-key lookup** — paste a key, get its status and placement time.
- **Full breakdown on admin login** — real node identity and the tracked key list, revealed by
  attempting `/admin/mempool`. The session is a signed same-origin cookie, so the server's 401
  *is* the check; there is no client-side notion of "am I admin" that could drift from it.

#### Node rows publish a ratio, not counts — and the first design of this was wrong

The per-node rows carry `{ share, pilingUp }`: share of the busiest node's **unmined** load, and a
flag. No absolute per-node integer, no id, no URL, no pool.

The first implementation shipped absolute `{pending, mined, pilingUp}` counts and claimed the rank
labels "cannot be followed across refreshes". The security review falsified that. `mined` only ever
increases and the observer cache never evicted, so matching triples across refreshes rebuilt a
per-node time series — and because the same body carries the per-pool totals, a row whose `mined`
moved in step with `upload.mined` identified an Upload-Pool node, whose seed URLs `/api/pools`
already publishes. A ratio against a *moving* peak is not an identifier and carries no differential.
Stated plainly in `docs/work/public-mempool-view/design.md`: this is proportionate, not absolute.

A node that holds anything is floored at `share: 0.01`, because the panel renders `0` as the word
"idle" — one key against a 300-key peak rounds to 0 at two decimals, and "idle" has to mean "holds
nothing" and only that. The fleet utilisation already refused the same lie (`<0.1%` rather than a
flat 0%).

### Fixed — the observer cache grew forever, on two ungated endpoints

`MempoolObserver` never evicted anything, and `snapshot()` materialises a seven-field view per
cached key. Both public endpoints are anonymous and unthrottled, so each request cost allocations
that scaled with the gateway's entire history.

- `lookup(requestKey)` — a direct index hit; the key route no longer builds a `Map` per request.
- `load()` — one pass producing only the rollup, never the key views. `MempoolPublicDeps` is
  narrowed to these two, so `snapshot()` is structurally unreachable from a public request.
- Entries are evicted past `PLACEMENT_RETENTION_MS`, the same window `PlacementStore.prune` uses,
  so the observer never outlives its own source rows.

### Fixed — anonymous visitors flooded the admin gate's 401 audit log

The public page probes `/admin/mempool` to decide whether to reveal the admin layer. That probe ran
on every 15-second refresh tick, so a parked anonymous tab wrote four `pythia admin: gate 401` lines
a minute, forever. That line exists to surface real credential probing; routine public traffic must
not become its dominant source. The probe is now cached per view and re-armed on re-entry, so an
admin who logs in and comes back still sees the full breakdown.

### Security

- `createAdminGate` now sets `Cache-Control: no-store` and `Vary: Cookie`, so **every** gated route
  carries them — not just the two that set them by hand. This change makes anonymous browsers
  request `/admin/mempool` for the first time, and its payload is full topology plus every tracked
  request key.
- The per-key lookup's threat model is corrected in the code and the design rather than restated:
  request keys are published in the chain's own block payloads, so an observer harvests rather than
  enumerates them, and a 200 confirms the one thing the chain does not say — that *this* gateway
  relayed that transaction. Accepted (it is the feature's entire point, and the response carries no
  topology, amount or counterparty) with the mitigation recorded in the backlog: a per-IP budget, or
  scoping the lookup to keys the caller's own connector key placed.

### Tests

1018 → 1065. Every public-payload assertion greps the **serialized response bytes**, not the parsed
object, so a derived or smuggled identifier cannot pass a key-set check. The renderer is executed
against a fake DOM whose `innerHTML` setter throws, with `el()` and `fmtInt()` lifted from the real
`public/app.js` rather than hand-written — a convenient stub would have stayed green through the
exact regression the throwing setter exists to catch. 16 mutations were used to prove the new
assertions bite; one that resisted is documented rather than papered over.

## [3.3.16] — 2026-12-25

### Fixed — a deploy could report success while BOTH constructor organs silently stayed behind

`v3.3.15` deployed cleanly and neither Codex nor Khronoton moved. Three defects compounded, and
the third is why it cost a diagnosis round-trip instead of being readable off the deploy log:

1. **One npm command for both organs.** npm treats a multi-package install as all-or-nothing, so
   Codex's peer conflict aborted the whole command and took Khronoton down with it. Khronoton
   installed cleanly on its own the entire time — five of its releases were lost to another
   package's problem, including 0.35.0's bounded-concurrent leg delivery.
2. **All-or-nothing `@latest`.** When `@latest` would not resolve, the bump adopted *nothing*
   rather than the newest release that does.
3. **Silence.** `success`, the panel still advertising an update, and nothing saying which organ
   was held back or why.

Each organ is now attempted **independently** on a three-rung ladder — `@latest`, then `@latest`
plus the blocking peer read out of npm's `ERESOLVE` output, then a walk back to the newest
resolvable release, floored at the installed version so an organ can only move forward. One shared
resolver (`scripts/organ-bump.mjs`) replaces the organ list that previously lived twice, in bash
and in TypeScript, with no test tying the copies together.

**Both organs now reach latest: Codex `1.8.1 → 1.14.0`, Khronoton `0.31.0 → 0.36.0`** — verified
end-to-end, not asserted. The two peer `@ouronet/ouronet-core` incompatibly (`>=5.4.2` vs `^4.6.0`),
which looks unsatisfiable until you stop assuming one version for the whole tree: rung 2 lets npm
nest 5.5.0 under `apps/pythia` for Codex while the root keeps 4.6.0 for Khronoton, so **both
resolve a version they declare support for**. `npm ci` reproduces that tree, the build is clean and
the suite is green on it. This is also exactly why `--force`/`--legacy-peer-deps` is refused: it
would produce a tree a package declares it does NOT support, into a service holding custody of third
parties' signed transactions.

### Added — the panel answers "why didn't this update?"

The deployer publishes per-organ verdicts to the root-owned deploy state dir (container reads, never
writes — the same mechanism as the deploy log), and the Update & Deploy panel renders the blocking
requirement in npm's own words instead of pointing an arrow at a version it will never adopt. The
verdicts are published only **after** the build settles, so an adoption reverted by the
build-failure path is never recorded as an adoption. A held-back verdict records the version it
actually refused, so a stale reason is never attributed to a release no deploy evaluated.

### Notes

- The deploy log ends with a per-organ verdict table, and held-back organs are repeated in the
  closing summary. **A successful deploy can legitimately leave an organ behind** — see
  `DEPLOY.md`, "Organ adoption on deploy".
- Retired: the deployer no longer installs organs itself and contains no organ names;
  `apps/pythia/tests/organConsistency.test.ts` fails if a second copy of the list reappears, or if
  the verdict writer and reader drift apart.
- Review: 3 lenses, 18 findings, all fixed — `docs/work/organ-version-adoption/review.md`.

## [3.3.15] — 2026-12-25

### Changed — broadcast custody moves from JSON files to SQLite (measured 677× less disk writing)

`BatchStore` and `PlacementStore` serialized their **entire** state to a JSON file on
**every** mutation. Since the filler marks each item placed and then mined individually,
draining a batch cost O(N) full rewrites of an O(N) file. Measured, not estimated:

| Batch | JSON before | SQLite after |
|---|---|---|
| 250 | 58 MB | 4.2 MB |
| 500 | 233 MB | 4.4 MB |
| 1,000 | 930 MB | 4.8 MB |
| 2,000 | **3,722 MB** | **5.5 MB** |

Doubling the batch used to quadruple the writes (4.0×); it is now 1.16×, so the quadratic
is gone and per-item cost *falls* as batches grow. Extrapolated, a 10,000-item batch would
have cost ~93 GB of writes to move ~4 MB of data. `scripts/bench-broadcast-store.mjs` is
committed with hard gates (N=2000 under 50 MB, ratio under 2.5×) so this cannot regress.

Both stores now share one `better-sqlite3` database (`PYTHIA_BROADCAST_DIR=/data/broadcast`,
WAL + `synchronous = FULL`), following the existing Khronoton `db.ts` pattern. One shared
connection is what makes marking an item placed and recording its placement **atomic** —
previously two independent JSON writes that could diverge on a crash. A mined item's row is
`DELETE`d while a `mined_count` column keeps `status()` accurate, so finished batches report
correct totals at constant storage. Public method signatures are unchanged, so the routes,
`MempoolObserver` and the existing tests all carry over as the proof behavior did not shift.

Retention now exists at all: placements are pruned at 2.5× the chain's hard 2-day max TTL,
completed batch summaries at 30 days, and abandoned (never-finalized) batches at 7 days.
`BATCH_FILE` and `BROADCAST_PLACEMENTS_FILE` are retired in favour of `PYTHIA_BROADCAST_DIR`.

### Fixed — `referenceTags` elements are validated instead of reaching the SQLite binder

A non-string entry in `referenceTags` was bound straight into SQLite. An object produced a
`RangeError` and a boolean a `TypeError`, both escaping as an opaque **500**; a number bound
silently and was stored as a number, violating the declared `referenceTag?: string`. Entries
must now be strings (or `null`/`undefined` to leave one untagged, so partial tagging still
works); anything else returns `400 {"code":"pythia_validation"}`. **Consumer-visible** —
callers tagging with numeric IDs must send `String(id)`.

### Fixed — the drain opened one `synchronous = FULL` fsync per item

`BatchFiller`'s reconcile loop called `markMined`/`requeue` per row, each opening its own
transaction, so a tick retiring 10,000 mined keys forced 10,000 fsyncs — far beyond the 15s
interval, and `setInterval` does not wait, so ticks overlapped and compounded. The loop now
commits once per tick (skipped entirely when there is nothing placed, so an idle fleet does
not open an empty transaction every 15 seconds). Step 4 remains per-item by necessity:
`better-sqlite3` rejects an async transaction function outright, and step 4 awaits a node
round-trip per item.

### Fixed — admin menu was unusable on mobile

The admin sidebar collapsed to a horizontally scrolling strip under 820px, putting most
sections off-screen behind a sideways scroll with no affordance. It now stacks as a
full-width vertical list above the pane with 12px tap targets, matching OuronetUI's admin
menu.

### Internal — review round

Five parallel review lenses produced 24 deduplicated findings; each was adversarially
validated in a fresh context. 14 confirmed and fixed, 1 refuted, 11 ruled stylistic and
deferred. Beyond the headline items above: the bounded queued read now genuinely bounds
work (it ordered across a join with no usable index, so SQLite built a temp B-tree over
every queued row before applying `LIMIT` — confirmed by `EXPLAIN QUERY PLAN`); append index
assignment no longer runs `COUNT(*)` per chunk; the reconcile read no longer parses every
placed item's unused signed command; a redundant index was dropped; and the custody-boundary
notes in `Dockerfile`/`DEPLOY.md` were corrected — they still claimed the image "holds no
keys and reaches no broadcast/signing surface" while `/data` now holds third parties'
signed, mineable commands in plaintext until mined. Full record in
`docs/work/batch-storage-engine/review.md`.

Known and deliberately out of scope: `BatchFiller` still issues one HTTP delivery attempt
per transaction, sequentially. That is now the dominant throughput ceiling — not storage —
and is its own topic. Both consumer handoffs state it explicitly.

## [3.3.14] — 2026-12-25

### Fixed — the two new durable stores were never pinned to the `/data` volume (deploy blocker)

`BROADCAST_PLACEMENTS_FILE` (added 3.3.11) and `BATCH_FILE` (added 3.3.13) were the only
path-shaped env vars in the service without a matching `ENV …=/data/…` line in the
`Dockerfile`, so in the container both fell back to their relative dev defaults under
`WORKDIR /app`. That directory is created as root with mode `0755` while the long-lived
process runs as the non-root `pythia` user (uid 1001) — `COPY --chown` sets ownership on
the files it copies, never on the directory itself — so `/app` is not merely
non-persistent, it is **not writable at all**. Since `persist()` throws rather than
swallowing, the practical effect was:

- `POST /stoachain/batch` returned **HTTP 500 on the first call** (`create()` → `persist()`
  → `EACCES`), making guaranteed batch delivery entirely non-functional in the image.
- `POST /stoachain/broadcast` returned **HTTP 200 while under-reporting delivery**: the
  `placements.record()` throw landed inside the `Promise.allSettled` callback, which
  nothing inspects, aborting the per-shard `forEach` partway. Callers saw mostly-`null`
  `requestKeys` and a missing `perSource` entry for transactions the node had in fact
  **accepted** — inviting a resubmit of already-submitted commands.

The whole test suite passed throughout, because vitest runs as a normal user in a
writable repo. Fixed by pinning both under `/data` and adding an invariant test
(`apps/pythia/tests/dockerEnvConsistency.test.ts`) that cross-checks every
`process.env.*_FILE`/`*_DIR` the source reads against the `Dockerfile`'s `ENV` lines, so
a future store cannot ship unpersisted. Documented both in `DEPLOY.md`'s env table.

### Fixed — `/stoachain/broadcast` and `/stoachain/batch*` were completely un-gated

The connector gate keys off `OPERATIONAL_PATH`, `/^\/([^/]+)\/(read|send|poll)$/`. Neither
`/{chain}/broadcast` (3.3.11) nor the `/{chain}/batch…` family (3.3.13) matches it, so both
shipped outside the gate entirely — verified against a running container: `POST
/stoachain/send` with no key returns **401**, while `POST /stoachain/broadcast` returned
**200** and `POST /stoachain/batch` returned **201**. Anyone could relay signed commands
through the whole node fleet without a connector key, and `batch` additionally let an
anonymous caller write unbounded data to the `/data` volume that also holds the Khronoton
SQLite db, the sealed vault, and the Pyth ledger.

This was an oversight, not a decision: neither `docs/work/fleet-broadcast/design.md` nor
`docs/work/guaranteed-batch-delivery/design.md` discusses authorization at all. The word
"keyless" throughout those designs means *Pythia holds no signing keys* — it was never a
statement about API-key gating, and the two got conflated during the build.

Both lanes now gate exactly like `send`, via a new `RELAY_WRITE_PATH` kept deliberately
separate from `OPERATIONAL_PATH` (the latter also drives the stats + Pyth meters, whose
per-request accounting assumes a single-command response shape). First-party same-origin
injection was extended to the new lanes too, so Pythia's own surfaces keep working without
an explicit key. **Consumer-visible change:** OuronetUI/Khronoton must now send
`x-pythia-key` on broadcast and all batch calls — see `docs/HANDOFF-pythia-batch-delivery.md`.

Known follow-up, deliberately not in this release: these lanes are still **unmetered** —
`statsMiddleware` and `pythMeterMiddleware` share the `OPERATIONAL_PATH` regex, so
broadcast/batch traffic earns nothing and is attributed nowhere. Metering multi-command
lanes correctly needs its own design pass rather than a regex widening.

### Fixed — a throwing background tick could crash-loop the process

`BatchFiller.start()` and `MempoolObserver.start()` both scheduled work as a bare
`void this.tick()`. Under Node's default `--unhandled-rejections=throw`, any throw inside a
tick (a persist failing on a full or read-only volume, a malformed snapshot) became an
unhandled rejection that terminates the process — a crash-loop on a 15-second timer. Both
now swallow a failed tick and retry on the next one, while `tick()` itself still rejects so
direct callers keep seeing real errors. The three older loops (`txTracker`,
`usageReporter`, `selfConnectorLoop`) share the bare-`void` pattern and are untouched here.

## [3.3.13] — 2026-12-25

### Added — guaranteed batch delivery (topic 3/3 of `fleet-broadcast` — project complete)

Final topic of the `fleet-broadcast` project (`docs/work/guaranteed-batch-delivery/design.md`).
Started as "detect a stuck node and resubmit elsewhere," redefined mid-build into real
custody: Pythia now holds a submitted batch's signed transactions — durably, surviving a
restart — until each one is either mined or provably expired, and keeps every reachable
node's mempool topped up from the backlog as room frees.

- New `POST /stoachain/batch` → `{batchId}`, `POST /stoachain/batch/:id/append` (chunked —
  no single request need carry a whole million-transaction batch),
  `POST /stoachain/batch/:id/finalize`, `GET /stoachain/batch/:id` (live
  queued/placed/mined/expired-undelivered counts, with caller-supplied reference tags
  for correlating failures back to the original intent).
- New `BatchStore`: per-item durable custody, releasing a transaction's stored bytes the
  instant *it* mines — not the whole batch.
- New `BatchFiller`: a capacity-aware drip-feed loop. Checks each queued item's own TTL
  before ever touching a node (an item past its deadline is marked
  `expired-undelivered` and never submitted, not even once); estimates per-node
  headroom against chainweb-node's real `maxNumPending = 10,000` mempool cap (verified
  against the actual chainweb-node source, not assumed); recycles an item whose node died
  or stalled back into the backlog for placement elsewhere — dead-node resubmission as an
  ordinary case of the same loop, not separate code.
- `submitShardToTarget()` extracted from `broadcast.ts` into its own module so both the
  route and the filler share one chainweb-submission implementation — the one deliberate,
  in-project modification to a topic-1 file this release makes (`send.ts` remains
  untouched throughout, confirmed by diff).
- New companion handoff for consumers: `docs/HANDOFF-pythia-batch-delivery.md` — what
  OuronetUI and Khronoton Core must change (chunking, TTL sizing relative to batch size
  and the chain's hard 2-day TTL ceiling, reference tags, rebuilding rather than resending
  an expired item).

Caught during build: the keyless-invariant scanner correctly flagged a field literally
named `submit` (chainweb's own banned write-client method name) — renamed to `submitFn`
throughout; not a security issue, just a naming collision the scanner is supposed to catch.

## [3.3.12] — 2026-12-25

### Added — the federated mempool viewer

Checkpoint of topic 2 (`fleet-mempool-observer`) of the `fleet-broadcast` project
(`docs/work/fleet-mempool-observer/design.md`). `broadcast()` (v3.3.11) recorded which
target node accepted each request key, but nothing ever looked at that record again —
no way to see, fleet-wide, which keys are pending, mined, or stuck.

- New `MempoolObserver` (`broadcast/mempoolObserver.ts`): a periodic background tick
  (mirrors `TxTracker`'s own pattern, deliberately not reusing it — `TxTracker` is
  billing-shaped, deletes on resolution, and has no per-node concept) that polls every
  unresolved placement via the existing `pollConfirmations` primitive and keeps a live
  per-key status: `pending`, `mined`, or `piling-up` (still pending after 5 minutes,
  matching `TxTracker`'s own timeout constant).
- New `GET /admin/mempool` (ancient-gated) — the full per-node breakdown — and a new
  "Mempool" sub-tab on the StoaChain connectors admin page, auto-refreshing every 15s.
- New `GET /api/mempool` (public) — aggregate per-pool totals only, mirroring `/api/pools`'s
  existing convention of never leaking an individual node URL or request key.

`PlacementStore` gains `all()` to enumerate every recorded key. No change to `send()`,
`broadcast()`, or any topic-1 file — confirmed by diff. `pythia-client` is untouched this
release (no client-side change).

## [3.3.11] — 2026-12-25

### Added — `POST /stoachain/broadcast`: partitioned, gas-aware fan-out across the whole node fleet

Checkpoint of topic 1 (`broadcast-partition-send`) of the `fleet-broadcast` project
(`docs/work/fleet-broadcast/design.md`). `/stoachain/send` dials nodes with sequential
failover and only ever knows about the 2-node admin Upload Pool, so a large batch (Elite
Dispersal, nightly evict) always lands entirely on whichever one node answers first. The
new, additive `/stoachain/broadcast` route instead:

- Merges the admin Upload Pool and the non-admin Observation Pool into one unified,
  gas-tagged target list (`resolveBroadcastTargets`, `broadcast/targets.ts`) — every
  target defaults to the real chain-wide consensus block-gas limit, **2,000,000**
  (corrected from an earlier, stale 1.6M assumption; see the design doc's note).
- Partitions (never replicates) the batch round-robin across every reachable target,
  gas-aware per command, delivered in parallel (`Promise.allSettled`) rather than
  sequential failover.
- Records per-request-key placement (`broadcast/placements.ts`, `PlacementStore`) — the
  foundation the next two topics (the fleet mempool viewer, and stuck-tx reconciliation)
  build on.
- Never returns 502 for partial failure — a mixed per-target outcome is visible in the
  response's `perSource`, never surfaced as an overall error.

`pythia-client@3.2.0` adds the matching `broadcast()` method + types
(`BroadcastInput`/`BroadcastResult`/`BroadcastPerSource`,
`BROADCAST_RECOMMENDED_THRESHOLD`). `send()`/`/stoachain/send` are untouched — confirmed
byte-identical to the prior release.

Risk note, recorded in the design doc: broadcasting to the non-admin Observation Pool
widens who gets early sight of a not-yet-confirmed transfer, which is the precondition
for an unrelated, unfixed chainweb/pact-5 audit finding (F-2, duplicate-tx-in-one-block
by a colluding block producer). Accepted as a deliberate, recorded owner decision given
the current non-admin operators are two known, non-technical individuals — not a Pythia
code gap.

## [3.3.10] — 2026-12-24

### Changed — `@ouronet/talos-registry` `^2.26.0` → `^2.27.0`

Registry's `2.27.0` release (PureV80, 2026-12-24) deletes/renames entrypoints and adds
`AQP-STAKE` — but Pythia's only real import from this package is the `surfaceHash` string
constant (`src/pact/surface.ts`, reported at `/healthz` for cross-consumer surface-identity
comparison). Confirmed unchanged export shape in the published `2.27.0` tarball
(`surfaceHash: string`, same name/type). Pythia's reader-name resolution is intentionally
**not** sourced from this package at all (`src/pact/names.ts`'s boot-time existence check
verifies every name directly against the deployed module) — so this bump carries zero
behavioral risk; it only moves `/healthz`'s `pactSurface.talosVersion`/`talosSurfaceHash`
off the stale pre-V80 snapshot.

## [3.3.9] — 2026-12-21

### Fixed — the Daily Pyth Flush wedged forever after a landed-but-timed-out fire

`A_Flush` is all-or-nothing and the contract rejects any update to a day already **sealed**
on-chain. The flush builder (`PythLedger.beginFlush`) sent every local day-bucket and only
drained a day after a *confirmed* success (`commitFlush`). So when a flush tx **landed on
chain but its confirmation never arrived** — a 504 gateway timeout on 2026-12-16 sealed day
137 (2026-12-15) on-chain, but Pythia saw the fire as failed — the sealed day was never
drained locally. Every subsequent flush re-sent it with `iz-complete: true`, the contract
rejected the whole batch (`"Pyth flush batch invalid or exceeds max 1000 entries per tx"`),
nothing drained, and the flush self-wedged: 6 days of metering (Dec-16 → Dec-21) piled up
behind one stale day with no way to self-heal.

- **New seal reconciler** (`pyth/sealReconciler.ts`): a keyless `/local` read of the on-chain
  `last-day` + each flushable local day's `iz-sealed` flag, which prunes any already-sealed
  day from the ledger (`PythLedger.pruneSealedDays`). `beginFlush` then only ever sends
  unsealed/absent days, so the batch is always valid.
- **Wired at boot + a 30-min timer** (composition root, chained after the epoch read). Boot
  clears any existing wedge the moment a fixed build comes up; the timer means a future
  landed-but-unconfirmed flush self-heals before the next daily fire. Reads only, best-effort
  — matches `pyth/epochReader.ts`'s dial/failover plumbing. The handoff
  (`docs/HANDOFF-pythia-khronoton-flush.md`) always specified reading `last-day`/`iz-sealed`
  to skip sealed days; this implements it.

Pruning a sealed day loses nothing recoverable: the day is closed on-chain for good, and new
reads only ever land on today's bucket. No over-mint, no double-count — purely the local
flush-queue reconciling to on-chain truth.

## [3.3.8] — 2026-12-13

### Fixed — the Codex console's "Blockchain Accounts" was blank (no seed/key surface)

The embedded Codex UI (`codex-ui/CodexShell.tsx`) mounted a bare `<CodexTabs/>`. Since the
codex 1.x "Class-IA" restructure, Seed Words / Pure Key Pairs / Stoa Accounts are no longer
top-level tabs — they live under `ChainwebPanel`, which the consumer must inject into Class 2
via `foreignChains` + `foreignChainPanels`. With nothing injected, the "Blockchain Accounts"
tab rendered `ForeignChainsTab`'s "No foreign chains." empty state and exposed **no** key/seed
management at all — so there was no way to inspect which signing keys the codex actually holds.

- Wire the Stoa-Chainweb panel into `CodexTabs` (`foreignChains: ["chainweb"]`,
  `foreignChainPanels: { chainweb: ChainwebPanel }`, label "Stoa-Chainweb") — mirrors the Hub's
  `CodexDropIn`. Deliberately **not** `CodexTabsWired` (which also mounts `ArweavePanel`, needing
  Arweave provider/gateway seams Pythia doesn't wire). Blockchain Accounts now lists the codex's
  seeds, pure keypairs, and Stoa accounts.

Island UI only — no server/engine change. (Known follow-up: the OuronetUI codex also surfaces
dedicated "Codex ID" and "Secret Health" top-level views, which the package assembles from
separate primitives — not yet mirrored here.)

## [3.3.7] — 2026-12-12

### Fixed — the `/admin/khronoton` chained editor opened blank and cramped

Two defects in the v3.3.6 chained-authoring migration, both in the island host
(`khronoton-ui/KhronotonApp.tsx`), surfaced while trying to inspect the stuck
`Daily Pyth Flush` cronoton:

- **Editing an existing cronoton showed an empty Step 0** — no Pact code, no server
  resolver — even though the list clearly renders the cronoton's operation. Root cause
  was a mount-timing race, not the projection (which was correct): `ChainedBuilder`
  seeds its state from `initialDocument` in a **one-shot `useState` initializer**
  (khronoton-core 0.31.0) — it reads the prop once at mount and ignores later changes.
  The host mounted the builder immediately and fetched the chain-JSON afterward, so the
  builder seeded **empty** and the document that arrived a tick later was dropped. Fix:
  in edit mode the builder no longer mounts until `initialDocument` has loaded
  (fetch-then-mount, mirroring the Hub's `KhronotonEditLoader`); New mode still mounts
  immediately. Once seeded from the loaded document, both the step's Pact code and the
  `serverResolver` (e.g. `pyth-flush`) populate — the builder already maps them.
- **The builder opened cramped next to the admin menu** instead of taking the screen.
  It now mounts as a full-page `position: fixed; inset: 0` overlay above the admin shell
  (the nav is hidden; a Back control is the way out), with the package's per-pane cap
  widened (`paneMaxWidth = 1200`) and the Pact-editor `.cm-theme` fill-height override —
  matching the Hub's `PackagedChainBuilder` surface.

No server/engine or on-chain behaviour changed — island UI only.

## [3.3.6] — 2026-12-10

### Added — the `/admin/khronoton` operator console migrated to the packaged chained-authoring surface

The console was still on the single-step `khronoton-core` UI components (`Builder`/
`CronotonList`/`Detail`) integrated back at khronoton-core 0.6.0 — Pythia has run
khronoton-core 0.31.0 server-side for weeks without the console adopting any of what it
now ships: the canonical chain-JSON model, `ChainedBuilder`, a Raw-JSON/download detail
view, per-step/per-leg run history, and an Import Raw Cronoton path. The concrete gap
this closes: there was no way to export a stuck cronoton's exact definition as JSON for
an independent review — exactly what this week's `pyth-flush` incident needed.

- **Backend**: `admin.ts` now mounts the package's chained handlers (create, simulate,
  step-simulate, run/run-leg history) plus a hand-rolled in-place chained edit (branches
  single-tx vs. a real multi-step chain, reusing the existing classic edit path for the
  former rather than duplicating it) and a hand-rolled NDJSON streaming simulate route
  (no package handler covers streaming) — all behind the same ancient-session gate every
  other route already uses, never the package's open/trusted-tenant shortcut. A new
  chain-JSON projection module (`chainJsonProjection.ts`) turns a persisted cronoton (and
  its step rows, if any) into the canonical `ChainCommitBody`, since the package doesn't
  ship one. A new `GET /export-all` streams a ZIP of every cronoton's JSON (`archiver`,
  new dependency).
- **Frontend**: `ChainedBuilder` replaces the classic `Builder` (mounted in a
  bounded-height wrapper — the package's documented #1 mount gotcha), a new `Detail`
  component adds a Raw JSON panel with Copy/Download, paged fire-history export, and
  (for a chained cronoton) run history grouped by step with per-leg status — the actual
  "which leg is stuck" diagnostic this topic exists for — and a new Import Raw Cronoton
  modal (paste/upload → shape-check → signer-key resolution against Pythia's own codex →
  confirm-gated commit). `CronotonList` is deliberately kept — nothing about it was
  single-tx-specific.
- None of Pythia's existing cronotons (`pyth-flush`, `dual-link-activate`,
  `dual-link-break`) are chained today; this ships the capability, it doesn't restructure
  existing automation.

Full design/plan/build history: `docs/work/khronoton-ui-chained-migration/`.

Verified: full suite green in the real deploy environment (`node:22-alpine`, npm
10.9.8) — 729 tests (apps/pythia) + 109 (pythia-client), clean build, clean typecheck.
**Not yet verified**: an actual live-browser click-through of the new builder/detail/
import flows — every acceptance criterion a server-side test or careful code trace could
reach is covered, but nobody has exercised this against a live admin session yet. Do
that first after this deploys.

## [3.3.5] — 2026-12-09

### Fixed — `A_Flush` rejected every fire: "the argument is list but the expected type is string"

The real on-chain root cause, found by reading the deployed Pact source directly (not
through any admin UI): `PythiaLedgerV4.A_Flush` / `TS01-C4.PYTHIA|A_Flush` gained a
required `executor:string` parameter — now the *first* argument, ahead of `entries` —
as part of the 2026-09-22 "patron/executor canon 2.2" migration. The deployed signature
is `(executor:string entries:[object{...}])`; Pythia's resolver has only ever supplied
`entries`, so the chain bound the entries LIST to the `executor` STRING parameter and
rejected every single call with a type-check error. This is a different failure from
(and sits downstream of) 3.3.4's `preflightRead` fix — that one let the fire actually
reach the chain; this is why it still failed once it did.

Per the deployed module's own doc comment: the cronoton's keyset guard
(`PYTHIA|CRONOTON`) proves no particular account, by design, so `executor` is proven
SEPARATELY via `DALOS.CAP_EnforceAccountOwnership` — it must be a real Ouronet account
whose guard the cronoton's signers can satisfy, not an arbitrary string.

`pythFlushResolver.ts` now supplies `executor: pythiaSelfConsumer()` — Pythia's own
self dual-link standard account, the same identity `meterChainRuntime` already
attributes her own fires to. **This still requires an operator-side change the code
cannot make**: the cronoton's stored Pact code must be updated to accept and pass the
new `executor` key (e.g. `(ouronet-ns.TS01-C4.PYTHIA|A_Flush (read-msg "executor")
(read-msg "entries"))`), and its signers may need an additional capability proving
ownership of that account. **Simulate before Execute Now** — an account/guard mismatch
is a different on-chain rejection than this one, and worth confirming with chain/Pact
ownership before firing for real again.

## [3.3.4] — 2026-12-09

### Fixed — the Khronoton metering wrapper silently broke every AUTO-gas cronoton fire

The root cause of the `pyth-flush` backlog (`unflushedDays` growing by one every day for
months, confirmed live via the "Daily Pyth Flush" cronoton's own Execute Now): the automaton's
`createClient` metering wrapper (`automaton/khronoton/meteredRuntime.ts`) rebuilt the chain
client from scratch with exactly three named properties (`dirtyRead`/`submit`/`listen`),
silently dropping every other `ChainClient` capability the real client provides — including
`preflightRead` and `getBlockGasLimit`. `executor.ts`'s AUTO-gas path hard-refuses the instant
`client.preflightRead` is missing ("ChainRuntime.preflightRead is required to auto-size gas for
an AUTO-gas transaction..."), so any cronoton configured for AUTO-gas has refused on **every
single fire attempt** through this wrapper — independent of khronoton-core's own version, which
has correctly provided both capabilities since 0.11.0. `pyth-flush` is one; `dual-link-activate`
is presumably another.

Fixed by spreading the real client first, then overriding only `submit` (the thing that
actually needs metering) — every present and future optional `ChainClient` capability now rides
through untouched. New regression test reproduces the exact gap.

### Fixed — `khronoton-core` bump exposed a silent npm-hoisting break that would have killed the whole automaton

Adopting any `khronoton-core` release past the long-stale committed `^0.11.0` pin (needed to
get the fix above) produced a working build but a broken `node_modules` layout:
`@stoachain/kadena-stoic-legacy`, `@stoachain/stoa-core`, and `@ouronet/ouronet-core` landed
somewhere `khronoton-core`'s own `/blockchain/stoachain` adapter couldn't resolve them from —
confirmed to throw `Cannot find package '@stoachain/kadena-stoic-legacy'` inside
`createStoachainRuntime()`, which `startPythiaKhronotonEngine()` swallows and logs, silently
killing the entire Khronoton tick loop (every cronoton, not just the flush). Verified against
the real deploy environment (`node:22-alpine`, npm 10.9.8). Fixed by declaring the three
packages as explicit root-level `devDependencies` so npm hoists them alongside
`khronoton-core`. Committed pin bumped `^0.11.0` → `^0.31.0`.

### Fixed — `codex@latest` ERESOLVE-failed on every deploy, silently dragging `khronoton-core` down with it

`codex@1.8.1`'s `@ouronet/talos-registry@^2.3.0` peer requirement conflicted with Pythia's
stale `^1.1.0` pin, failing the deploy script's combined best-effort `npm install
codex@latest khronoton-core@latest` every time — meaning neither constructor had actually
advanced past its committed pin in months, regardless of what the admin panel advertised as
available. Checked Codex's own peer-dependency rationale first: the `^2.3.0` floor is a
deliberate, confirmed-safe entrypoint rename Pythia never calls, not a Codex-side bug. Pythia's
own entire usage of `talos-registry` anywhere in the codebase is importing the `surfaceHash`
string constant for `/healthz` reporting — unchanged across both versions. Bumped the
committed pins to match (`codex` `^0.10.0` → `^1.8.1`, `talos-registry` `^1.1.0` → `^2.26.0`).

Fallout from the codex bump, found and fixed by actually building in the real deploy
environment rather than trusting typecheck alone: `codex@1.8.1` pulled in `arbundles`
(Arweave permaweb backup) for the codex-island UI, whose web/ESM build reaches for bare Node
`crypto`/`stream`/`events` that the codex-island bundler didn't shim. Reused the existing
khronoton-island crypto/stream aliases for the codex-island build too, extended the shared
crypto shim with `createSign`/`createVerify`/`constants`, and added `events` as a real
devDependency.

## [3.3.3] — 2026-09-27

### Fixed — SECURITY/METERING: a FAILED read billed 464x an honest one, over-minting on chain

A failed Pact `/local` reports the entire gas **ceiling** as consumed rather than the trivial work
a resolution error actually costs. Pythia sends `DEFAULT_READ_GAS_LIMIT = 100_000_000`, and
`gasFromLocalResponse` trusted the node's number without checking whether the call succeeded.
Since `pondus = classBase + sqrt(gasUsed)/2 + responseBytes/4096`, measured live against the
production gateway:

| read | node `gas` | pondus |
|---|---|---|
| success (`UR_PythCurrentDay`) | `2` | **10.8** |
| failure (dead `URD_ListActiveDualLinks`) | `100000000` | **5010.1** |

**Impact.** On ~2026-09-23 `ouronet-ns.PYTHIA` was redeployed, renaming `URD_*` → `URH_*`, and
four of Pythia's own frontend reads started failing. Those are same-origin, so the self key is
injected and they meter as **keyed** — the path that flows to the hub report and **mints**.
Reported `keyed_pondus` went 7.3M/day → 8,563M/day, the Hub over-credited an operator, and
~33,000 Stoicism was over-minted on chain before the minter was paused. The Hub's own arithmetic
(~10x requests × ~93x pondus-per-request ≈ ~930x) matches: the ~93x is this bug, and the ~10x is
consumers retrying reads that the same redeploy had broken.

**This was also a standing mint-farming vector, independent of the incident.** A keyed consumer
could issue deliberately-failing reads — free, since `/local` costs nothing — and earn ~464x the
pondus of an honest read. Gas is evidence of work performed; a failed call performed none.

`gasFromLocalResponse` now counts gas **only** when `result.status === "success"`, and fails
closed on an absent or unrecognised status. Failed reads are still metered at class base +
response bytes, so abuse stays visible as petitions — they simply cannot mint.

**`pondus_version` does NOT move.** This restores the intended scale rather than redefining it;
honest traffic is billed exactly as before. Projected at Sep-24 volume: 8,563M/day →
**17.5M/day** from this fix alone, and **~9.2M/day** (the 7–9M baseline) once request volume
normalises as consumers' dead names are fixed — Pythia's own four are fixed in v3.3.0.

## [3.3.2] — 2026-09-27

### Fixed — a breaking constructor release could block EVERY Pythia deploy

`codex@0.11.0` is **internally inconsistent**: it widened `SeedType` with a fourth member,
`"stoic"`, but left `StoaChainSeedType` — the union its own headless resolver consumes — at the
original three. Both types live in Codex, in two different emitted modules:

```ts
// codex 0.11.0 · dist/entities-*.d.ts:34
type SeedType          = "koala" | "chainweaver" | "eckowallet" | "stoic";
// codex 0.11.0 · dist/headlessResolver-*.d.ts:30   (feeds SnapshotSlice)
type StoaChainSeedType = "koala" | "chainweaver" | "eckowallet";
```

So Codex's own `CodexSnapshot` is no longer assignable to Codex's own `SnapshotSlice`, and any
consumer of `createHeadlessKadenaResolver` fails to typecheck. In Pythia that is
`keyResolver.ts:88`, which runs inside the image build — so the deploy died at "Building image"
**every time**, including deploys carrying Pythia's own unrelated fixes.

Measured across the matrix — `khronoton-core`'s version has **no effect**; the only variable is Codex:

| codex | khronoton-core | build |
|---|---|---|
| 0.10.0 | 0.10.0 | ✅ |
| **0.11.0** | 0.10.0 | ❌ |
| 0.10.0 | 0.11.0 | ✅ |
| **0.11.0** | 0.11.0 | ❌ |

Two changes:

- **`deploy/host/pythia-deploy.sh` now falls back.** Step 1's `@latest` constructor bump was
  always documented as best-effort, but only a *registry* failure was handled — an *incompatible
  release* still killed the deploy. If the build fails and the pins were bumped, the deployer now
  restores the pins committed on `main` and rebuilds **once**; only a failure on *both* is a real
  deploy failure. A constructor's breaking release can no longer hold Pythia's releases hostage,
  and the log says plainly which pins the image was actually built from.
- **Committed pins moved to a verified-good pair** — `codex ^0.10.0` + `khronoton-core ^0.11.0` —
  so the fallback target is current. The `^0.10.0` is the load-bearing one: in 0.x a caret does not
  cross the minor, so it cannot drift onto the broken `0.11.0`.

**Owned elsewhere:** the fix belongs to **Codex** — reconcile `StoaChainSeedType` with `SeedType`
(and handle `"stoic"` wherever the union is switched on) and publish `0.11.1`/`0.12.0`. Until then
`codex@latest` is unusable here and the deployer will log that it fell back.

> **Correction:** an earlier revision of this entry attributed the drift to `khronoton-core`
> failing to mirror Codex's type. That was wrong — both unions are Codex's own, and the original
> matrix that appeared to implicate Khronoton was a faulty measurement. Recorded rather than
> silently edited, because acting on it would have sent the fix to the wrong repo.

## [3.3.1] — 2026-09-27

### Fixed — the deploy leaked a dangling image on EVERY run and filled the disk

`docker build -t pythia:latest` **untags** the previous image rather than deleting it, so every
blue/green deploy left one orphaned `<none>` layer set behind — and nothing ever pruned them.
Roughly **250 dangling images (~179 GB)** accumulated one per deploy and filled the 232 GB SSD to
100% on 2026-09-27. journald died with `No space left on device`, the OOM killer took
`chainweb-node` (7 GB RSS), the box wedged, and **Pythia — the fleet chokepoint — went dark for a
day**. Every deploy had been leaking silently since blue/green was introduced.

`deploy/host/pythia-deploy.sh` is now self-cleaning. After cutover it runs
`docker image prune -f` plus an age-capped `docker builder prune`. Placement is load-bearing in
two ways, both commented at the call site:

- **After the old container is removed** — Docker refuses to prune an image a container still
  references, so pruning any earlier would have reclaimed precisely nothing.
- **Only on the success path** — `fail()` exits, so a failed or rolled-back deploy still keeps the
  prior image intact and re-runnable.

Only dangling `<none>` images are removed; both live tagged images (`pythia:latest` and the
chainweb node's `stoa-node:latest`) are never candidates. Build cache is capped by age rather than
wiped, so the next deploy still gets a warm `npm ci` / `better-sqlite3` layer. The whole step is
best-effort — a cleanup failure never fails an otherwise-good deploy — and logs free space before
and after.

### Added — a weekly prune timer as the second line of defence

`deploy/host/pythia-docker-prune.{service,timer}`, installed and enabled by
`install-host-deployer.sh`. Catches what the deploy path cannot: rolled-back deploys, manual
builds, and the chainweb node's `:latest` re-pulls (a separate leak owned by the hub's
fleet-upgrade tooling).

Uses `docker image prune -af --filter until=24h` rather than a bare `-af` deliberately: `-a` also
removes tagged images no container currently uses, and there is a real window during a deploy where
the freshly-built `pythia:latest` is tagged but its container has not started yet — a bare `-af`
firing then would delete the image mid-deploy. The 24h floor keeps the breadth of `-a` while making
that race impossible. Volumes are never touched (`pythia-data` holds the Pyth ledger, the ephemeral
connector keys and `khronoton.db`).

## [3.3.0] — 2026-09-26

### Fixed — four DEAD Pact names were breaking the Connectors panel in production

`ouronet-ns.PYTHIA` was redeployed between 2026-09-11 and 2026-09-26, renaming the whole `URD_`
reader family to `URH_`. `public/app.js` still called the old spellings, so four live call paths
were returning `Module ouronet-ns.PYTHIA has no such member` and rendering as an empty world:

| call site | was | now |
|---|---|---|
| Connectors → dual-link list (active filter) | `URD_ListActiveDualLinks` | `URH_ListActiveDualLinks` |
| Connectors → dual-link list (inactive filter) | `URD_ListInactiveDualLinks` | `URH_ListInactiveDualLinks` |
| Connectors → dual-link list (all) + Activity lane pills | `URD_ListAllDualLinks` | `URH_ListAllDualLinks` |
| Connectors → Apollo halves list | `URD_ListAllApiKeys` | `URH_ListAllApiKeys` |

Evidence for the redeploy date: `URD_ListAllDualLinks` returned 6 rows on 2026-09-11 and returns
`has no such member` today. This was the **third** round of the same failure — after v3.0.2's
`UR_ActiveDualLinkSet` (never existed) and its fix's `URD_ListActiveDualLinks` (also not a member),
both of which took fleet-wide auth down silently.

### Added — one Pact name inventory, and a boot-time existence check against the deployed module

A Pact call naming a function that does not exist is a **resolution** error: `try` cannot catch it,
nothing throws at the call site, and a fail-closed cache turns it into *"nobody is authorised"*
rather than *"this read is broken"*. Care was never the missing ingredient — a source of truth was.

- **`src/pact/names.ts`** is now the only place a Pact module or function name is spelled. It carries
  every name Pythia calls (backend and frontend) with its arity and call site. Callers ask for a key;
  `pythiaRead()` builds the expression and **refuses a short call**, which Pact would otherwise
  partially apply into a closure rather than reject. This replaced three separate
  `const PYTHIA_NS = "ouronet-ns"` aliases — the exact shape that hid the four dead names from a
  literal-only scan.
- **`src/pact/existenceCheck.ts`** runs at boot: ONE `describe-module` settles all names, and any
  that are absent are logged as an error **naming the dead symbol and its call site**. Non-blocking
  and non-fatal — an unreachable node is *not* a dead name and must never take the service down.
- **`/healthz` gained `pactSurface`**: the installed `@ouronet/talos-registry` version (read from
  `node_modules` on disk so it cannot lie), its `surfaceHash`, the **deployed `ouronet-ns.PYTHIA`
  module hash** (this changes on *any* redeploy — the signal that would have caught all three
  rounds), and `namesStatus` (`ok` / `dead-names` / `unverified` / `pending`).
- Tests walk every inventory key, **ban the `URD_` family and `UR_ActiveDualLinkSet` by name**,
  assert the frontend mirror (`public/pact-names.js`) has not drifted from the TypeScript inventory,
  and assert no source file outside `src/pact/` spells the namespace. The next rename fails the
  suite instead of the fleet's authentication.

### Dependencies — five pre-existing bumps included in this release

These were sitting **uncommitted in the working tree** before this change (so `origin/main`, and
therefore every deployed image, was still building the older set) and are committed here rather than
left to ship invisibly:

| package | was | now |
|---|---|---|
| `@ancientpantheon/codex` | `^0.8.0` | `^0.10.0` |
| `@ouronet/dalos-crypto` | `^4.0.3` | `^4.5.1` |
| `@ouronet/ouronet-core` | `^4.4.0` | `^4.6.0` |
| `@stoachain/kadena-stoic-legacy` | `^4.3.6` | `^4.4.0` |
| `@stoachain/stoa-core` | `^4.3.6` | `^4.4.0` |

The full suite (705 tests) and typecheck pass against the installed set. Note these are pre-1.0 /
minor moves on packages the **Khronoton signing path** depends on (`codex` 0.8 → 0.10 spans two
minors, and in 0.x a minor may break), so the first deploy of this version is worth watching for
automaton fires specifically. `@ouronet/ouronet-core` is deliberately left on `^4.x`: 5.0.0 is a
breaking release that adds a required argument to six transaction builders.

### Added — `@ouronet/talos-registry@^1.1.0` as a dependency

A plain `dependency` (not a peer): Pythia is a deployed service, so it owns its tree and its version.
Its version and `surfaceHash` are reported in health.

**Deliberate deviation from the adoption brief, recorded because it matters:** the brief asked for the
boot check to validate names via `tryGetEntrypoint`. It cannot. The registry carries the
transaction-callable surface — 423 entrypoints over 12 Talos modules and **zero reader functions**
(`keys matching /\.(UR|URH|URD|URC)_/ === 0`, `keys starting "PYTHIA." === 0`). Measured:
`tryGetEntrypoint("PYTHIA.URH_ListActiveDualLinks")` is `undefined` exactly as the broken `URD_`
spelling is, and `resolveByName("ListActiveDualLinks")` *throws* rather than offering `URH_` — so it
cannot tell a dead name from a live one, and a check built on it would have rejected every name
Pythia calls and refused to boot a healthy service. The chain is the source of truth that actually
covers this surface. See `docs/work/talos-registry-migration/design.md`.

No shim was added. Pythia is the chokepoint, and rewriting other consumers' stale names at the
transport would hide every consumer's staleness from every host. Diagnose, never rewrite.

## [3.2.1] — 2026-08-10

### Added — Live Pulse "Public (free) reads" monitor (free-lane abuse watch)

The Live Pulse now shows a free-vs-metered monitor above the per-consumer list: the public/free reads
(the keyless `/{chain}/read` `"direct"` bucket — counted in Pythia's stats, never earning) against the
metered (keyed) total — free petitions, its **% share of served reads**, the metered count, and a
proportion bar (cyan free share over the gold metered remainder). So the operator can watch how much of
the served load is the free lane and spot abuse at a glance. Clarifies the model: keyed reads (from
apps with API keys) still meter + earn per consumer; only the free lane is non-earning. Frontend-only
(`apps/pythia/public/{app.js,styles.css}`); client stays `3.1.0`.

## [3.2.0] — 2026-08-10

### Changed — `/{chain}/read` is now a FREE, keyless PUBLIC dirty-read lane (send/poll stay gated)

The read verb is **un-gated**: any agent or explorer (OuronetUI, an Ouronet Pact agent, StoaExplorer,
ad-hoc tools) can `POST /{chain}/read` a Pact `/local` dirty read — **no connector key, no gas, no
signature** — to query chain/table data directly, exactly as Pythia's own website does. The
**write/relay lane (`/{chain}/send`, `/{chain}/poll`) stays gated** behind a recognized `x-pythia-key`
(the metered, earning path). One-line change in `connectorGateMiddleware` (skip the gate for
`match[2] === "read"`). This deliberately reverses the `read-gate-self-key` hardening **for the read
lane only**; the intents it protected still hold — no keyless caller can masquerade as `pythia-self`
(external keyless reads resolve to the public bucket, not Pythia), and the earning `send` face stays
keyed. See `docs/work/public-dirty-read/design.md`.

Attribution: external keyless reads are metered under the `"direct"` bucket, **relabelled "Public
reads"** in Activity (counted, never earning) — an intentional public lane now, not a misattribution.
Same-origin website reads still → `pythia-self`; keyed consumer reads still → their Apollo.

Docs: the **For-Developers page** now documents `/{chain}/read` as a free keyless dirty read with a
worked `curl` example + response shape; the stale "keyless surface" / "keyless broadcast" wording on
the For-Developers page and the Chains endpoints panel is corrected (read = keyless · send/poll =
keyed). Frontend + one middleware line; npm client unchanged (stays `3.1.0`).

## [3.1.5] — 2026-08-10

### Changed — deploy progress is now a per-phase step list (Explorer-style), not the pacman heartbeat

The admin Update & Deploy progress display is redesigned into a **per-phase step list** driven by the
deployer's own `N/5 · <title>` phase markers: `Pulling source` / `Building image` / `Starting container`
/ `Verifying health` / `Cutting over`, each rendered **done ●** (with its measured duration) / **active**
(a spinning gold ring, live-ticking its own time) / **pending ○**. A header shows the title
(`Running…` → `Deployed in 2m 41s` / `<status> after …`) + **total elapsed**; a failed deploy turns the
active step **✕ red** and leaves later steps pending, so which phase failed is obvious. The raw build
log moved under a collapsed **`▸ Full log`** `<details>`. Replaces the status-chip + `Step N/M` +
full-width "pacman" heartbeat; the always-moving guarantee is now the active-step spinner + its live
timer. The stall watchdog (>20s silent) still reddens the panel. Frontend-only
(`apps/pythia/public/{admin.html,admin.js,styles.css}`); pattern documented in Pantheon
`automaton/05-deploy-panel-and-progress.md` §5. Client stays `3.1.0`.

## [3.1.4] — 2026-08-09

### Changed — Pythia's OWN activity unifies under her self dual-link Apollo (her keyed API), not a separate "pythia-self" bucket

Pythia has her own 24h self-connector (a dual-link API key) precisely so she is a first-class KEYED
consumer of herself. But her own traffic was splitting across two rows: `"pythia-self"` (her same-origin
website reads via the injected self secret/marker, + her Khronoton fires via `meterChainRuntime`) and her
self dual-link Apollo `₱.…` ("Pythia" lane, reads that resolved via the ephemeral store). Now unified:

- **Self identity is a dynamic getter** → `selfApolloVault.standardAccount()` (her self dual-link
  Standard Apollo), falling back to `"pythia-self"` only until her dual-link-key is pasted.
- **Reads** (`consumerResolver`): the `selfLabel` dep is now a getter — her injected self-secret reads
  and the same-origin marker reads both attribute to her Apollo.
- **Fires** (`meterChainRuntime`): a new settable seam (`setPythiaSelfConsumer` / `pythiaSelfConsumer`),
  installed by the composition root at boot, routes her `A_Link`/`A_Flush`/… submits to the same Apollo.

Result: ALL of Pythia's own activity — reads and fires — lands in ONE keyed bucket, her dual-link API
key (the "Pythia" lane row). No metering change; purely which consumer the counters attribute to. The
historical `"pythia-self"` numbers are folded into her Apollo row via a one-time ledger merge (operator
jq, out-of-band). Client unchanged (3.1.0).

## [3.1.3] — 2026-08-09

### Fixed — ephemeral keys persist across redeploys + restore the client's 401 self-heal

Two connected gateway defects that left consumers orphaned:

1. **`EPHEMERAL_KEYS_FILE` was not on the `/data` volume.** The store fell back to a
   container-local path, so **every redeploy wiped all minted `pk_eph_` keys** — exactly what
   `index.ts` warns against. Set `ENV EPHEMERAL_KEYS_FILE=/data/ephemeral-keys.json` in the
   Dockerfile (alongside `CONNECTORS_FILE` et al.) so keys survive restarts/redeploys.

2. **The v3.1.0 hard-gate broke the client SDK's 401 self-heal.** It returned
   `"a valid connector API key is required"` for *every* rejection, but the client only
   re-mints when the 401 body is exactly `"invalid or expired connector key"`
   (`pythia-client` `transport.ts` `INVALID_KEY_ERROR`). So an orphaned/expired key no longer
   triggered a re-mint — even for correctly-wired (`asKeySource()`) consumers. The gate now
   returns `"invalid or expired connector key"` when a key **was presented** but didn't resolve
   (stale/unknown), and keeps `"a valid connector API key is required"` only when **no key** was
   sent (nothing to self-heal). Restores auto-recovery for refreshable-key consumers.

Together: minted keys now outlive deploys, and any consumer on a self-healing key auto-recovers
from an orphaned key. (A consumer wired with the non-refreshable `keyProvider()` still won't
self-heal — that's a consumer-side wiring choice; use `asKeySource()`.) Client unchanged (3.1.0).

## [3.1.2] — 2026-08-09

### Fixed — daily activity chart discards all-zero on-chain day rows

After an admin repair zeroes a mis-flushed day on-chain (row kept, but all counters set to 0
and left open for its real date), the daily reader (`loadPythChain`) now **discards any on-chain
day row whose parsed metrics are all zero** (`isAllZeroMetrics`). So a zeroed day no longer renders
as an empty 0-height bar or leaves a gap in the axis — it's simply dismissed. The "written on-chain
through day N" footer now tracks `lastRealDay` (the newest day that actually carries data) instead
of the raw `last-day` pointer. Frontend-only; client stays `3.1.0`.

## [3.1.1] — 2026-08-09

### Fixed — ledger epoch fallback corrected to 2026-08-01 (day-ordinal alignment)

`PYTH_LEDGER_EPOCH_MS` was `2026-07-21`, which no longer matches the intended on-chain ledger
anchor. With the on-chain `UR_PythLedgerEpochStart` set to `2026-08-01` (day 1 = Aug 1), the
hardcoded FALLBACK must agree, or a boot where the chain read hasn't landed yet (or fails) would
compute day ordinals ~11 too high (e.g. today flushing as day 18/19 instead of 7/8). Corrected the
constant to `Date.UTC(2026, 7, 1)` = `2026-08-01T00:00:00Z`.

Note: the gateway reads the epoch from chain (`UR_PythLedgerEpochStart`) and that value WINS over
this constant; this fix only aligns the fallback for the pre-first-read window. The chain anchor is
authoritative — it must read `2026-08-01`. (Root cause of the observed day-18/19 flush was the
on-chain anchor being set to the wrong start date; the resolver + clock were correct.)

Test dates in `ledger.test.ts` / `pythFlushResolver.test.ts` shifted +11 days in lockstep so every
day-ordinal assertion is preserved. Frontend/client unchanged (client stays `3.1.0`).

## [3.1.0] — 2026-08-08

### Changed — read face HARD-GATED; Pythia's own reads go through her self key (no more "Anonymous")

The read/send/poll face now requires a **recognized key** — the old behaviour where a *keyless*
request fell straight through (served, and mis-attributed to `pythia-self`) is gone. Two defects it
fixed (see `docs/work/read-gate-self-key/design.md`):
- `consumerResolver`'s `no-key → pythia-self` shortcut let any external keyless caller free-ride AND
  masquerade as Pythia. Removed — an absent key is now `"direct"` (unrecognized).
- The gate only rejected a *present-but-invalid* key; an absent key passed. Now it rejects **both**
  (`consumer === "direct"` → `401`), and it runs **before** the stats/pyth meters, so a rejected
  request is never counted — the `"direct"`/"Anonymous" bucket can no longer appear.

Pythia's own website keeps reading `/stoachain/read` keyless with **no frontend change**: a new
middleware injects her effective key server-side for **same-origin** requests (`Sec-Fetch-Site:
same-origin`, which cross-site page script can't forge) — her self secret when active (→
`pythia-self`, keyed), else a random per-process marker that resolves to `pythia-self` unkeyed so her
site stays readable in the brief windows the self secret is absent (e.g. right after a deploy). The
secret never reaches the browser; the automaton (which reads via `dial()` server-side) is untouched.
Valid-key policy is **any recognized key** (ephemeral dual-link, permanent `pk_live_`, or env), so
the live fleet keeps working. New: `stats/operational.ts`, `connectors/auth/effectiveKey.ts`.

**Operators:** existing `"direct"` values already on disk are historical — purge them out-of-band
(pyth-ledger `byConsumer.direct` + stats `|direct|` buckets); nothing new will ever write `"direct"`.

### Added — Activity tab: StoaChain / Foreign tiers + paginated pulse with consumer lanes

Restructured the Activity tab (see `docs/work/activity-tab-restructure/design.md`):
- **Tier-1 "StoaChain Activity"** with **Tier-2 "Live Pulse"** (the pulse cards + the per-API-key
  consumer list) and **Tier-2 "Statistics"** (the Stone/Air totals + Daily Petitions graph, lifted
  out from under the list so it's never buried).
- **Tier-1 "Foreign Blockchain Activity"** with a **Tier-2 "Arweave"** "coming soon" placeholder.
- The consumer list now **paginates at 10/page** (prev/next + page indicator; the live 4s refresh
  keeps your page), and each row shows its **consumer lane** (joined from the on-chain dual-link
  roster `URD_ListAllDualLinks`).

Frontend-only for the Activity work; npm client stays `3.1.0`.

## [3.0.8] — 2026-08-08

### Fixed — a just-activated dual link settles into ACTIVE on its own (no manual page refresh)

After "API Link" activation, the selected row stayed stuck on **"Activated — refreshing…"** and only
flipped to `ACTIVE` after a manual page refresh.

`verify/status` reports `"activated"` the moment Pythia's activation tracker CONFIRMS `A_LinkDualApiKey`
on-chain — but the connector list read (`URD_List…DualLinks`) lags a few seconds behind that
confirmation. `loadDlActivation` did a single `loadDualLinks()` on `"activated"` and stopped; that one
reload still saw the row as `iz-active:false`, so the transient label never cleared until a later manual
read caught up.

The list now **reloads until the pair's row actually flips `iz-active`** (bounded: ~10 tries at a 3s
cadence — ample for chain-read lag), then drops the transient phase so the row settles into its `ACTIVE`
state (Deactivate/API Break affordance) on its own. Selecting another row cancels an in-flight settle
loop. Frontend-only (`apps/pythia/public/app.js`); npm client stays `3.1.0`.

_(Not a bug: the **"Anonymous"** row in Activity-by-consumer is the `"direct"` bucket — keyless public
reads that carry no connector API key. Metered/counted but never earning, read-only, so `0 TX`.)_

## [3.0.7] — 2026-08-08

### Fixed — "API Link" activation from the API-keys list survives the verifier round-trip

Activating an inactive dual link via **"Verify & Activate (API Link)"** from `#connectors` (the
API-keys list) dumped the operator on `#connectors/register` after verification, with no visible
outcome — reported as "the page moved to register and no transaction fired."

Root cause was frontend-only. `resumePendingVerify()` (the post-verifier return handler) was hardcoded
to the **register** flow: it always `goTo("#connectors/register")` and ran the register-only
reselection. The dual-link flow's `onDone` callback (`loadDlActivation`) lived in an in-memory closure
that the same-tab verifier navigation destroys, so the activation-phase polling never resumed. The
`A_LinkDualApiKey` transaction *did* fire — `verify/start` and the verifier callback have no
linked-state guard (only Apollo-format checks), so a pre-linked-INACTIVE pair takes the exact same
autonomous-activation path as the register flow — but the UI had abandoned the API-keys context, so the
operator never saw the row flip `active`.

The verify flow now **persists which flow it belongs to** (`{ standard, smart, flow }` in
`sessionStorage`), so the return handler recovers it without the lost closure:
- `flow: "dual-link"` → return to `#connectors/apikeys`, reselect the pair's row, and poll the live
  activation phase in place (`firing A_Link… → Activated`).
- `flow: "register"` → the existing two-unlinked-halves reselection, unchanged.

Frontend-only (`apps/pythia/public/app.js`). No client, server, or on-chain change — the npm client
stays `3.1.0`.

## [3.0.6] — 2026-08-08

### Added — activate/deactivate a dual link from the Connectors list (the frontend)

Completes the connector activate/deactivate feature. On `#connectors` (full API keys) the rows are now
**selectable**; the selected row reveals a context action by its state + the viewer's role:
- **Inactive link → "Verify & Activate (API Link)"** — available to ANY viewer (logged in or not,
  login-agnostic like the register flow). Drives the existing verify flow seeded with that row's two
  halves (`verify/start` → a verifier's `/apollo-verify` → `verify/status`); on both-proven, Pythia
  autonomously fires `A_LinkDualApiKey`. The row shows pending → activating → activated live, then flips
  ACTIVE.
- **Active link → "Deactivate (API Break)"** — shown ONLY to the ancient admin; confirm → `POST
  /admin/connectors/break` (x-pythia-confirmed) → the `dual-link-break` cronoton fires `A_RevokeLink`.
  Non-ancient viewers see "only the ancient admin can deactivate." Clear messages for the 401/403/503/400
  cases.

`openVerifyPopup` was generalized to accept an explicit pair (register flow untouched — it still passes
its picked halves). Frontend only (`public/app.js` + `styles.css`); server side shipped in 3.0.4/3.0.5.
Service-only — client stays 3.1.0.

## [3.0.5] — 2026-08-08

### Fixed — `dual-link-break` was un-selectable in the Khronoton Builder's Server Resolver dropdown

The resolver was registered and working server-side (`listServerResolvers()` returns it), but the
Builder's dropdown is populated from a HARDCODED `SERVER_RESOLVER_OPTIONS` list in `khronoton-ui/
KhronotonApp.tsx` (deliberately, not auto-discovered) that had `pyth-flush` + `dual-link-activate` but
not the new `dual-link-break`. Added it: **"Dual-Link Break (A_RevokeLink)"**, with the pact code hint
`(ouronet-ns.TS01-C4.PYTHIA|A_RevokeLink (read-msg "dualAPI"))`. So the operator can now pick it when
creating the deactivation cronoton. Service-only — client stays 3.1.0.

## [3.0.4] — 2026-08-08

### Added — dual-link DEACTIVATION ("API Break") backend: resolver + ancient-gated route

The server half of the connector deactivate feature. New **`dual-link-break` server resolver**
(`dualLinkBreakResolver.ts`, evented/scheduleless) that drains an operator-queued composite
`dual-link-key` from a new **`PendingBreakTracker`** into the on-chain revoke tx —
`(ouronet-ns.TS01-C4.PYTHIA|A_RevokeLink (read-msg "dualAPI"))`. Registered in the engine (so a cronoton
can bind to it) and added to the evented registry. New **ancient-gated `POST /admin/connectors/break`**
(same gate + `x-pythia-confirmed` + audit triad as force-delete) records the target link and fires the
`dual-link-break` cronoton via `executeNow`; if the operator hasn't created that cronoton yet, the break
is queued and a clear `503 break_resolver_unregistered` is returned (it fires the moment the cronoton
exists). The route lives under `automaton/` (the keyed sovereign boundary — it drives on-chain signing),
per the keyless-invariant scanner. Operator adds the `dual-link-break` cronoton (pact code above) to
light it up. Service-only — client stays 3.1.0.

> Remaining for this feature: the FRONTEND (row selection + "API Link" activate for inactive links +
> ancient-only "API Break" button on active links) — next.

## [3.0.3] — 2026-08-08

### Added — client 401 self-heal (ships `pythia-client` 3.1.0)

The shared client now recovers automatically from an orphaned gated key. `PythiaConnector.invalidate()` /
`DualLinkConnector.invalidate()` drop the cached secret; `connector.asKeySource()` returns a
`RefreshablePythiaKey` (`{ get, invalidate }`). Wire `new PythiaClient({ pythiaKey: connector.asKeySource() })`
and, on a gated `401 { error: "invalid or expired connector key" }`, the client invalidates → re-mints →
**retries once** (bounded; concurrent 401s collapse to one re-mint via the connector's existing refresh
dedup). Backward compatible — a string / `keyProvider()` `pythiaKey` still works (no self-heal). This is
the **client self-heal (3a)** from the OuronetUI incident handoff, complementing 3.0.1's server-side
persistence: persistence covers restarts transparently, self-heal covers everything else (lost volume,
TTL edge, revocation) — the two are redundant by design.

**This is a CLIENT-line change:** `@ancientpantheon/pythia-client` bumps to **3.1.0** (new capability,
backward-compatible) and publishes; the SERVICE bumps to **3.0.3** as the release vehicle (its image now
bundles the self-healing client). Consumers opt in with `pythiaKey: connector.asKeySource()`.

## [3.0.2] — 2026-08-08

### Fixed (CRITICAL) — gateway read a nonexistent on-chain function → fleet-wide activation dead

The activation cache read `(ouronet-ns.PYTHIA.UR_ActiveDualLinkSet)`, which **does not exist** on the
deployed `PYTHIA` module (`"Module ouronet-ns.PYTHIA has no such member: UR_ActiveDualLinkSet"`). Because
`DualLinkCache` fails closed, every poll failed → the active-set stayed EMPTY → every account read as
inactive → every `/verify` returned `202 pending` → **no consumer could mint an `x-pythia-key`**, so all
traffic ran unmetered (anonymous). `/healthz` + keyless `/read` stayed green, so it was invisible to
health checks. Fix: repoint `readActiveDualLinkAccounts()` to the LIVE `URD_ListActiveDualLinks` (the
same function the landing page already uses), taking both `standard-apollo`/`smart-apollo` halves of each
active row (skipping malformed / `iz-active:false` rows). Verified against the live chain: the read now
returns `success`. Consumers converge with **no human re-link** — the next connector tick sees the
account active and mints a key. (Gateway-code ↔ on-chain-contract mismatch; the contract was fine, the
gateway called a stale name.)

**Service-only release** — client stays `3.0.0`.

## [3.0.1] — 2026-08-08

### Fixed — ephemeral connector keys no longer orphaned on gateway restart (deploy incident)

Every gated write from a daimon (OuronetUI, …) 401'd with "invalid or expired connector key" after a
deploy, while the client still showed the key active — because `EphemeralKeyStore` was **in-memory only**,
so a gateway restart wiped every minted `pk_eph_` key (the permanent `pk_live_` `ConnectorStore` already
persisted). `EphemeralKeyStore` is now **volume-backed** exactly like `ConnectorStore`: hash-only,
atomic (tmp+rename) write on mint/sweep, drops already-expired entries on load, best-effort (a disk
failure warns once and never breaks minting). Set `EPHEMERAL_KEYS_FILE` to the mounted-volume path in
prod (same volume as `CONNECTORS_FILE`). So a restart/deploy no longer orphans live keys — consumers keep
working with **no client change required**. (Keys minted BEFORE this deploy are already gone and recover
on each consumer's next natural re-mint near expiry; a follow-up client self-heal will make that instant.)

**First SERVICE-ONLY release under the decoupled versioning (v3.0.0):** the client package is untouched
and stays at `3.0.0` — its npm publish is skipped; only the service image bumps.

## [3.0.0] — 2026-08-08

### Changed (BREAKING, versioning) — the client version is now INDEPENDENT of the service

The SERVICE (this gateway/website image) and the CLIENT (`@ancientpantheon/pythia-client`) are now two
**independent** version lines, baselined together at `3.0.0` and diverging from here. Previously every
service release bumped and **republished the client in lockstep**, even when its source was unchanged —
of the ~15 recent releases only one (v2.7.31, the `pondus()` export) was a real client change; the rest
were identical republishes. From now on: **a service-only release bumps the SERVICE only; the client
version stays put and is not republished. The client bumps ONLY when its own source changes.**

Mechanics: `versionConsistency.test.ts` now enforces the service quartet (root + app + `version.ts` +
root CHANGELOG) internally and the client trio (its package.json + CHANGELOG + README) internally, but
**no longer requires client == service**. `publish.yml` reads the client's OWN version, checks the
client's docs against it, and publishes idempotently — so it **skips** the client publish on a
service-only release and only publishes when the client version actually moved. `image.yml` is unchanged
(tag == service). Full rule + procedure in `docs/RELEASING.md`. No runtime/behavior change to the
service or the client — this is purely how the two are versioned and released.

> Consumers of the SDK: pin `^3.0.0`. The client rests at `3.0.0` and moves on its own cadence.

## [2.7.33] — 2026-08-08

### Fixed — "Pythia (self)" STILL showed 0 petitions (v2.7.32 was incomplete)

v2.7.32 only mapped keyless reads → "pythia-self" *when her self-connector secret was active*. On the
live deployment it isn't, so her frontend reads kept resolving to **"direct"** (the "Anonymous" row) and
"Pythia (self)" stayed at 0 petitions. Root cause confirmed against live `/pyth`: a `direct` row held her
reads while `pythia-self` had only her fires. Fix: a **keyless read on Pythia's gateway is ALWAYS Pythia
serving herself → `"pythia-self"`**, independent of the self-connector — so her reads and fires unify
under one row. **Economics preserved:** the resolver now returns `{ consumer, keyed }` — a keyless read
still only EARNS (keyed) when her self-connector is active; otherwise it's labelled "pythia-self" but
counts as observation-only (exactly the prior earning behavior). Unknown/expired keys → "direct"
(non-earning). Refactored `stats/consumerResolver.ts` to return the pair and the meter to consume it;
+1 resolver test, 654 total.

> Note: only the **label** changed for keyless-while-self-inactive (was "direct", now "pythia-self").
> If you want Pythia's own reads to also EARN, activate her self-connector. Historical reads already
> under "direct"/her Apollo account stay there (cumulative) until a ledger nuke.

## [2.7.32] — 2026-08-07

### Fixed — "Pythia (self)" showed 0 petitions despite constant frontend reads

Her own activity was split across two identities: her automaton FIRES were labelled `"pythia-self"` (by
`meterChainRuntime`), but her keyless frontend READS resolved — via `resolveConsumer`'s self-connector
default — to her raw self-connector **Apollo account**, landing under a separate `₱.` row. So the
"Pythia (self)" pulse row carried only her transactions (0 petitions), while her reads hid inside an
account row that looked like just another consumer. Fixed by unifying: `resolveConsumer` now returns
`PYTHIA_SELF_CONSUMER` ("pythia-self") whenever the effective key IS Pythia's own self-connector secret
(keyless reads, or a caller presenting her self key), so her reads and fires share one "Pythia (self)"
identity. Earning is unchanged (still keyed). Also extracted the resolver into a pure, unit-tested
`stats/consumerResolver.ts` (it had regressed before — v2.7.27) with 7 precedence tests. +7 tests (654).
Note: historical reads already recorded under her Apollo account stay there (cumulative) until a ledger
nuke; new reads accrue to "Pythia (self)".

## [2.7.31] — 2026-08-06

### Added — Hub report-metering prerequisites: per-key petitions/pondus + a metering-report ingress

Everything Pythia needs for the AncientHub (Dalos Automaton) to migrate without round trips, per
`websites/Pantheon/docs/pantheonic-architecture/HANDOFF-ancienthub-automaton-migration.md`:

- **Shared `pondus()`.** The pure per-request weight formula (`pondus()` + `CLASS_BASE`) moved into
  `@ancientpantheon/pythia-client` (a real new export — this client bump is legitimate), re-exported from
  `apps/pythia`. An entity with its own direct node access imports it to weigh reads identically for local
  PythXP attribution — no round trip to Pythia.
- **Per-consumer READ attribution (was missing).** The ledger's `byConsumer` gained `petitions` + `pondus`
  and `recordRead(pondus, consumer?)`; the gateway meter attributes every keyed read (anon → `"direct"`).
  This is the long-requested **per-API-key petitions/pondus** surface — it now shows on `/pyth` and the
  live Activity pulse for every consumer, alongside transactions.
- **`POST /pyth/report` metering-report ingress.** An authorization-gated (env `PYTHIA_REPORTERS`
  allow-list; closed by default), keyed endpoint accepting a batched report of transactions AND reads an
  entity performed against its own nodes. Pythia recomputes read pondus from the raw gas/bytes (a reporter
  can't inflate weight), validates/bounds the whole batch (all-or-nothing), and records into the
  **fleet ledger only** (`byConsumer[reporter]`) — never the per-slot usage report (so PythXP never
  round-trips back). Not an operational path → the gateway meter never double-counts it.
- Live pulse now renders per-consumer petitions/pondus/transactions (long Apollo-account names
  ellipsized). Backend +17 tests (647 total); frontend `public/app.js` + `styles.css`. Design + plan under
  `docs/work/pythia-hub-report-metering/`. `organs/06 §6b` documents the three-path metering model.

## [2.7.30] — 2026-08-05

### Added — per-consumer transaction attribution + a live Activity "pulse"

**Per-key transaction metering.** The send meter now resolves each relayed send's consumer (the name
from its `x-pythia-key`, `"direct"` for anonymous, `"pythia-self"` for Pythia's own automaton fires) and
credits a per-consumer transaction tally when the tx resolves (mine → transaction, timeout/502 → failed),
threaded through `txTracker` so it lands at the same resolution point as the aggregate. The ledger gains a
persisted `byConsumer` map (cumulative, display-only — not flushed on-chain, not earning; cleared only by
Nuke), and `GET /pyth` exposes it as `byConsumer` alongside the unchanged `total`/`daily`. Reads keep
their existing per-slot hub attribution; this is transactions-only.

**Live pulse.** With the Activity view open, the page polls the real-time fleet ledger (`/pyth`) every 4s
and bumps the displayed Petitions/Pondus/Transactions UP as activity arrives — a count-up + highlight
animation, a visible heartbeat — plus a live per-consumer transaction breakdown. The poll starts on
entering a live Activity chain and stops on leaving the section (no off-screen polling). The on-chain
stone/air view and chart are unchanged; the pulse is a live layer above them. Respects
`prefers-reduced-motion`. Backend fully covered (+17 tests, 630 total); frontend is `public/app.js` +
`public/styles.css`.

## [2.7.29] — 2026-08-05

### Added — Connectors: copy the dual API link key straight from each on-chain link

Each row in the Connectors → full API keys list now has a small copy button at its start that puts the
row's **dual API link key** — the composite table key `standard-apollo || "|" || smart-apollo`, the exact
string an operator pastes into a consumer (Explorer, OuronetUI, Pythia herself) — on the clipboard, with
a brief ✓ confirmation. No more opening the consumer and hand-searching for the key. Reconstructed
client-side from the row's two halves (identical to `splitDualLinkKey`'s 162 + `|` + 162 = 325-char
form); a row with an unlinked/missing half shows no button. Frontend-only (`public/app.js` +
`public/styles.css`); the gateway, meter, and package surface are untouched.

## [2.7.28] — 2026-08-04

### Fixed — Activity tab showed stone = 0 despite a real flush (a gap day killed the on-chain read)

The on-chain Pyth ledger IS written (`UR_PythTotal` returns `last-day:3, petitions:66, pondus:11789`),
but the Activity tab showed all-zero stone + "nothing written on-chain yet". Root cause: `loadPythChain`
read the daily rows with the batch helper `URD_ListPythDaily(1, last-day)`, which maps a plain `read`
over EVERY day in the range and **throws on the first gap** — day 1 (the ledger epoch, never flushed)
has no row, so it errored `"No value found … for key: 1"`. That throw was in the same function as the
(successful) total read, so it discarded the total too → stone rendered 0. Now the total is read first
and always kept, and the daily chart window is read **per-day** (`UR_PythDay d`), skipping days with no
on-chain row — so a gap no longer wipes the stone totals. Verified against the live chain.
`apps/pythia/public/app.js`.

## [2.7.27] — 2026-08-04

### Fixed — keyed reads (ephemeral x-pythia-key) were miscounted as anon → nothing reached the hub

The connector protocol's `x-pythia-key` is an EPHEMERAL secret (minted on proof-of-ownership, TTL'd).
The gate middleware resolved it (via the ephemeral store) so gated access worked — but the METER's
`resolveConsumer` only checked the permanent `connectorStore` + env map, NEVER the ephemeral store. So
every real keyed read (Mnemosyne's, Pythia's own self-connector's, any `DualLinkConnector`'s) resolved
to `"direct"` (anon) at the meter, never earned, and never appeared in the hub's per-slot keyed usage —
Fleet Petitions/Pondus stayed 0 no matter how much keyed traffic flowed. `resolveConsumer` now resolves
the ephemeral store first (secret → the Apollo account that minted it), then permanent + env. AND a
KEYLESS gateway read now defaults to Pythia's own live self-connector key (when active) — "everything
not claimed by another consumer's key goes through Pythia's own key" — so Pythia's frontend display
reads count as hers instead of falling into the anon bucket. `apps/pythia/src/index.ts`.

## [2.7.26] — 2026-08-04

### Added — the Activity tab now reads the ON-CHAIN Pyth ledger (stone) alongside the local backlog (air)

Now that `A_Flush` writes the Pyth ledger on-chain, the landing's Activity tab reads it back and shows
two states in two colours: **STONE** — data written on-chain (read via `UR_PythTotal` + `URD_ListPythDaily`
through Pythia's own gateway), solid gold; and **AIR** — Pythia's local unflushed backlog (`/pyth`),
translucent cyan, awaiting the next flush. The four metric cards (petitions/pondus/transactions/gas) show
the on-chain total large with a "+ N in air" pending annotation; the daily chart stacks a gold stone bar
(on-chain, at the base) under a cyan air bar (backlog) per day; a legend + footnote ("written on-chain
through day N") explain the two. Each source degrades independently — chain slow/down shows air only,
local down shows stone only. A `coercePactNum` helper handles the chainweb `/local` value shapes
(`number` | `{int}` | `{decimal}` | string). `apps/pythia/public/{app.js,styles.css}`.

## [2.7.25] — 2026-08-04

### Fixed — the automaton's OWN dirty reads must NOT count as petitions (v2.7.24 over-reached)

The metering rule for `petitions`/`pondus` is: count reads Pythia **serves to a client** (any client —
her own frontend displaying chain data, OuronetUI, StoaExplorer, Mnemosyne, via the `/read` gateway),
and **NOT** Pythia's own internal dirty reads (the automaton's pre-fire safety-simulates, gas
calibration, etc.). v2.7.24's `meterChainRuntime` wrongly also did `dirtyRead → recordRead`, so Pythia's
own machinery reads started inflating petitions. Reverted: `dirtyRead` now passes through **unmetered**;
`meterChainRuntime` meters **only** `submit → recordSend` (the automaton's transactions — the correct,
still-wanted part). So petitions again reflect only client-served reads (as before v2.7.24), and
automaton TRANSACTIONS still count in the fleet ledger. Pantheon architecture `organs/06 §6` corrected
to state the two-counter rule precisely (served-reads-count / own-dirty-reads-don't; all sends count).

## [2.7.24] — 2026-08-04

### Fixed — Pythia's OWN automaton on-chain activity now counts in the Pyth ledger

Pythia is the Pantheon's on-chain meter, but her OWN automaton fires (Khronoton cronotons — `A_Link`,
`A_Flush`, …) submitted **straight to a node** through khronoton-core's chain runtime, **bypassing the
Pyth ledger entirely** — so the automaton's transactions never appeared (petitions ticked from gateway
reads, but TRANSACTIONS stuck at 0 even after real on-chain fires). The Khronoton chain runtime is now
wrapped (`meterChainRuntime`, `apps/pythia/src/automaton/khronoton/meteredRuntime.ts`): every `submit`
→ `recordSend` (a transaction, +gas reserved; a rejected/thrown submit → +failed/+wasted) and every
`dirtyRead` → `recordRead` (a petition). It's applied once at the shared context
(`getKhronotonContext`, wired from the composition root at engine start), so the tick loop, the
event-driven fire, AND admin Execute Now all meter through it. So Pythia's own automaton activity — and
anything else firing through her Khronoton — is metered like all other traffic, which is the entire
point of Pythia as the meter.

Note: this also counts the automaton's on-chain READS (safety simulates, gas calibration, and admin
Simulate previews) as petitions — every on-chain read through Pythia counts, by design.

## [2.7.23] — 2026-08-03

### Fixed — connector panel's status line froze on "Checking status…" after activation landed

The register panel's status line (`#reg-status`) was written once on the Link-button click ("…Checking
status…") and never re-touched, so after the autonomous activation actually landed on-chain the top
selection line correctly flipped to "API link active ✓ — Pythia fired A_LinkDualApiKey" while the bottom
line stayed frozen on "Checking status…" — the two disagreed. Now `#reg-status` is synced to the SAME
live activation phase on every poll (`setRegActivationStatus`, called from `updateActionBar`), so it
tracks `pending → activating → activated` and settles on "API link active — Pythia's automaton fired
A_LinkDualApiKey." The Link button just forces a re-check (no stuck message). `apps/pythia/public/app.js`.

_Milestone: the end-to-end verify → autonomous `A_Link` activation flow is confirmed working on-chain
(fires succeed; the pair shows linked). The remaining Khronoton detail-page "Schedule" label for an
evented cronoton is a bundled `@ancientpantheon/khronoton-core` Builder gap — tracked in the handoff._

## [2.7.22] — 2026-08-03

### Changed — adopt khronoton-core 0.7.0 + register `dual-link-activate` as `evented` (native scheduleless)

Pythia was pinned to `@ancientpantheon/khronoton-core@^0.4.2` while the deploy ran `@latest` (0.7.0) — so
the running Builder was newer than the version Pythia built/tested against. Bumped the pin to `^0.7.0`
(typecheck + full suite green: 608 pythia, 96 client) and adopted its native event-driven support:

- **`dual-link-activate` is now registered with `evented: true`.** khronoton-core 0.7.0 reads that flag to
  force the cronoton scheduleless on **commit AND edit** (`next_fire_at = NULL`), render it "Evented", and
  drive the Builder's schedule-control disabling — the native version of Pythia's earlier consumer-side
  stopgaps (which remain as harmless belt-and-suspenders + the boot repair for pre-0.7.0 rows).
- **Exposed the resolver roster** `GET /admin/khronoton/resolvers` (0.7.0's `{name,kind,evented}` registry)
  so the admin can see which server resolvers exist / are consumed.
- 0.7.0 also natively enforces one-resolver-one-cronoton in the store ("already bound — delete it first").

Remaining Khronoton-UI gaps (delete-with-warning — 0.7.0 still hard-blocks system deletes; the detail/edit
schedule rendering; a roster VIEW; engine-UI internal routing) are tracked in
`docs/HANDOFF-khronoton-evented-resolver-scheduleless.md` (status vs 0.7.0 noted at the top).

## [2.7.21] — 2026-08-03

### Fixed — migrate a pre-existing evented cronoton off its stale schedule + system-cronoton override delete

A `dual-link-activate` cronoton created before the scheduleless enforcement (≤ v2.7.18) still carried a
real `next_fire_at` and showed a misleading "next fire in N hours" — and couldn't be fixed: it's a
server-resolver ("system") row so khronoton-core refuses to delete it, and the edit handler can't flip
`externalFireable`. Pythia now **repairs its own evented system cronotons at engine boot**
(`repairEventedScheduleless`, `apps/pythia/src/automaton/khronoton/eventedScheduleRepair.ts`): a direct,
idempotent, guarded `UPDATE` forces `external_fireable = 1` + `next_fire_at = NULL` for any still-scheduled
evented row, so a redeploy clears the stale schedule (it becomes scheduleless — the tick skips it).

Also added an **override delete** escape hatch for a system cronoton (`POST /admin/khronoton/:id/force-delete`,
ancient-gated + confirm-required + audited; calls the store delete directly) — needed to clean up a
wrong/duplicate system cronoton, which the normal delete refuses. khronoton-core-side asks (editable
`externalFireable`, a confirm-gated force delete in the bundled Builder, the "Evented" next-fire display)
are in `docs/HANDOFF-khronoton-evented-resolver-scheduleless.md`.

## [2.7.20] — 2026-08-03

### Added — enforce one-resolver-one-cronoton (a server resolver binds exactly one cronoton)

A server-resolver name may bind only ONE cronoton: the fire lookup
(`findCodexCronotonIdByServerResolver`) keys off the name and returns the most-recently-created match, so
a second cronoton on the same resolver silently shadows the first (the wrong template fires). Pythia's
Khronoton admin now rejects a COMMIT that reuses an already-bound server resolver (`409` — delete the
existing one first), via `commitServerResolver` + a `findCodexCronotonIdByServerResolver` check in
`admin.ts`. The server-resolver rules (the `serverResolver` name IS the binding tag; one resolver ↔ one
cronoton; evented ⇒ scheduleless ⇒ "Evented" next-fire) are written down in the Pantheonic architecture
(`organs/05-khronoton-engine-wire-in.md §6`) and `docs/work/pythia-event-driven-activation/design.md`.
Store-level uniqueness enforcement + the "Evented" next-fire display are added to
`docs/HANDOFF-khronoton-evented-resolver-scheduleless.md` (khronoton-core).

## [2.7.19] — 2026-08-03

### Changed — picking an EVENT-DRIVEN server resolver turns scheduling off (enforced)

Follow-up to v2.7.18's event-driven activation: the system now KNOWS `dual-link-activate` is
event-driven and forces its cronoton scheduleless. Pythia owns the set of evented resolver names
(`EVENTED_SERVER_RESOLVERS`, `apps/pythia/src/automaton/khronoton/eventedResolvers.ts`) and, on a
cronoton COMMIT whose picked `serverResolver` is evented, forces `externalFireable = true` — so
khronoton-core stores `next_fire_at = NULL` and the scheduler's `next_fire_at IS NOT NULL` due-query
skips it. An evented-resolver cronoton can no longer be committed with a schedule (it can't auto-tick
and double-fire alongside the event). `pyth-flush` is explicitly NOT evented — it stays schedule-driven.
The live Builder-UI grey-out (schedule controls disabling the moment you pick an evented resolver) needs
the bundled khronoton-core Builder to read resolver metadata — written up in
`docs/HANDOFF-khronoton-evented-resolver-scheduleless.md`.

## [2.7.18] — 2026-08-03

### Fixed — dual-link activation is now TRULY event-driven (scheduleless)

Activation fired only on the `dual-link-activate` cronoton's Khronoton **schedule tick**, not on the
link event — so a verified pair sat until the schedule came due (and manual Fire is a one-off). What
was event-driven was only the *payload* (the resolver pulls the ready pair at fire time); the *trigger*
was left on the scheduler. Now the **link event itself** fires it: `PendingActivationTracker` gains an
`onPairReady` hook (invoked the instant a pair becomes fully proven) + a pure `hasReadyPair()`; a new
`dualLinkActivateTrigger` subscribes and fires `A_LinkDualApiKey` immediately, in-process, via the same
`executeNow` path (resolve → safety-simulate → submit → settle). A single-flight drain loop drains every
ready pair one-by-one, never fires a blank tx when the queue is empty, and stops on the first non-success
(the pair stays ready, retried on the next event). The cronoton is now **scheduleless** — it exists only
as the on-chain template; the event triggers it, no timer. Keyless preserved: the request path only
records the proof and never imports the automaton core. See `docs/work/pythia-event-driven-activation/`.

> Operator note: leave the `dual-link-activate` cronoton **scheduleless** (no recurring interval).
> Verifying a pair now fires it on the spot.

## [2.7.17] — 2026-08-03

Pythia's first end-to-end **automaton self-test**: verify a consumer's two Apollo halves against a
registered verifier, and Pythia **autonomously** activates their dual API link — plus a live liveness
indicator, deeper URL routing, and the verifier onboarding standard.

### Added — verify → autonomous activation, wired end-to-end

The browser connector-verify flow now bridges into the activation pipeline: once BOTH Apollo halves of
a pair prove ownership in a session, Pythia records the pair into its `pendingActivationTracker`, and
the `dual-link-activate` Khronoton cronoton fires `A_LinkDualApiKey` on its next tick — no operator
click, no key held (`A_LinkDualApiKey` is C_Link-optional/idempotent, so no prior on-chain link is
required). `GET /api/connectors/verify/status` now reports the live per-pair activation phase
(`pending` → `activating` → `activated`), derived from the tracker's authoritative per-pair state (a
pair is only `activated` once its on-chain activation is CONFIRMED via `commitActivation` — never
inferred from two independent per-account proofs, so a cross-pair the operator never verified together
can't be mis-reported). The register UI surfaces the phase live and the old "Link trigger not wired
yet" stub is replaced with the honest autonomous-activation state. See
`docs/work/pythia-automaton-activation/`.

### Added — automaton liveness "green check"

`GET /healthz` now carries an `automaton` block: `live` (the green check — Khronoton tick running AND
the activation pipeline wired AND Pythia's own dual API link online) plus the individual capability
flags and the count of registered verifiers. Each flag is a truthful runtime read, computed in the
composition root (the keyless request path never imports the automaton core). The landing (under the
chain medallions) and the admin header show a green/amber liveness badge, distinct from StoaChain node
reachability.

### Added — Tier-3 URL routing for admin sub-tabs

The admin StoaChain connector page's sub-tabs (Hub Feed / Observation Pool / Upload Pool / Routing
Rules) are now each their own addressable URL (`#connectors/stoachain/upload`), routed from the hash
like every other view — deep-linkable and Back-navigable, no longer flipped in memory behind a static
URL. Landing (Tier-1/Tier-2) and admin sidebar (Tier-1) already conformed. The Pantheonic architecture
routing standard (§3.7/§5.1) was extended to make Tier-3 addressability explicit.

### Docs

New Pantheonic architecture standard `identity/how-an-entity-becomes-a-pythia-verifier.md` — what an
entity must run and register to act as a Pythia verifier (Apollo key custody + `/apollo-verify` +
admin registration), naming Mnemosyne and OuronetUI as the first two supported verifier entities.

## [2.7.16] — 2026-08-03

### Fixed — Pyth Flush cronoton: encode entry numbers as explicit Pact values (`{int}`/`{decimal}`)

The Pyth Flush cronoton's simulate failed a Pact type check — the `entries` the `pyth-flush` resolver
sent didn't match the on-chain `object{…PythFlushEntry}` schema. Root cause: the resolver put RAW JS
numbers in the payload, but Kadena rejects a bare number in a command (`Type 'number' is not allowed …
Use { decimal: … } or { int: … }`), and `pondus` (the schema's only `decimal`) can't be represented as
a bare number at all — a whole value serializes as an integer and fails the `decimal` field. Because
the flush fire simulates before submitting, this blocked the flush entirely. The resolver now encodes
each entry's numbers into their Pact-value form (`{ int }` for `day` + the six integer counters,
`{ decimal }` for `pondus`; `iz-complete` stays a bool) — the admin Pyth Flush panel's own data
(`beginFlush`/`previewEntries`) is untouched. See `docs/work/pyth-flush-pact-value-encoding/design.md`.

## [2.7.15] — 2026-08-03

### Changed — Khronoton signing DELEGATES to Codex's resolver (no more hand-rolled key derivation)

The proper fix behind the v2.7.13 seedType stopgap: Pythia's Khronoton `KeyResolver`
(`keyResolver.ts`) no longer reimplements any key derivation. It now delegates entirely to Codex's
own canonical, seedType-complete headless resolver (`createHeadlessKadenaResolver` from
`@ancientpantheon/codex/ouronet` 0.8.0 — the Topic-1 enablement) — so koala / chainweaver /
eckowallet seeds all resolve through the ONE implementation Codex uses to record the keys, and the
whole class of "each consumer hand-rolls a partial resolver" bug is removed at the root. Pythia keeps
only the Kadena-only public-key filter (Apollo accounts never enter the signer list) and a thin
non-derivation ouro-account fallback; Codex's own wrong-key refusal guard propagates unchanged. See
`docs/work/khronoton-keyresolver-delegation/{design,review}.md`. (Mnemosyne carries the same latent
bug and gets the same delegation via handoff.) (This entry was cut as 2.7.14 but never published —
its CI caught an unhandled rejection in `listCodexPubs`: `loadSnapshot` throws synchronously on an
uninitialized codex, and doing that inside a `Promise.all` alongside the delegate's call orphaned the
delegate promise; the read is now sequential. 2.7.15 is that fix folded in.)

## [2.7.13] — 2026-08-03

### Fixed — Khronoton can now sign with a chainweaver/eckowallet seed (the simulate signing failure)

With v2.7.12 surfacing the real error, the Khronoton simulate failed with `seed "Pythia" derived a
different key at index 0 than the codex recorded — refusing to sign`. Root cause: the Khronoton
`KeyResolver`'s `fromSeedAccount` re-derived every seed with the koala SLIP-10 path only, ignoring
`seedType` — but Codex records a `chainweaver`/`eckowallet` seed's public key with Chainweaver's
BIP32-Ed25519 (WASM) derivation. So a chainweaver "Pythia" seed re-derived a different key and the
safety guard (correctly) refused to sign. `fromSeedAccount` is now seedType-aware — `koala` uses the
SLIP-10 path (unchanged), `chainweaver`/`eckowallet` use Chainweaver's derivation (matching how Codex
recorded it) — so the operator's existing seed signs with no re-setup. The wrong-key guard still
fires on a genuine mismatch. See `docs/work/khronoton-seedtype-derivation/design.md`.

## [2.7.12] — 2026-08-02

### Fixed — the Khronoton simulate's REAL error now shows in the UI (not "network error")

When a simulate fails server-side, khronoton-core's `withConfirm`→`mapStoreError` catches the throw
and RETURNS a structured 500 (the throw never escapes the handler), which the UI's fetch adapter can
only render as a generic "Simulation failed — network error." with the real reason invisible and
unlogged. v2.7.9 only caught throws that ESCAPE the handler, so it never saw this shape. Pythia's
`/admin/khronoton` dispatch now also unwraps a 5xx RETURNED by an execution route (simulate/execute/
trigger): it logs the real error server-side (`[khronoton] handler … → 500: …`) and re-emits it as
the 200 `{ ok:false, error }` shape the UI renders as "Simulation failed — <real error>". See
`docs/work/khronoton-admin-error-surfacing/design.md`.

## [2.7.11] — 2026-08-02

### Fixed — HOTFIX: the Khronoton admin page white-screened with any cronoton present

khronoton-core 0.6.0 (auto-adopted on deploy via `@latest`) crashes rendering the cronoton list:
`CronotonList` reads `row.pact_code` and calls `.replace` on it, but the list SQL projection never
returns `pact_code`, so the whole page threw "Cannot read properties of undefined (reading
'replace')" the moment the list had ≥1 cronoton. Pythia can't patch the package component, but it
owns the adapter — so `KhronotonApp` now wraps the adapter's `list()` to default `pact_code` to `""`
on every row (the preview reads "(empty)" instead of crashing; forward-compatible with a fixed
package via `?? ""`). This was NOT the v2.7.10 Back button (which is in the Builder branch, never
rendered on the list). Real fix handed off for khronoton-core 0.6.1
(`docs/HANDOFF-khronoton-cronotonlist-crash.md`). See
`docs/work/khronoton-cronotonlist-crash-workaround/design.md`.

## [2.7.10] — 2026-08-02

### Fixed — Khronoton Builder: added a Back button (editing a cronoton no longer strands you)

khronoton-core's `<Builder>` only leaves its screen via a successful Commit — it ships no cancel/back
of its own, so opening it to edit an existing cronoton left an admin with no way out but to save.
Pythia's `KhronotonApp` now renders a Back control above the Builder that returns to the cronoton's
detail (or the list, for a new one), discarding unsaved edits. Note: "Save" was never missing — it's
the package's Commit button on the Builder's Execute tab (the last tab). See
`docs/work/khronoton-builder-back-button/design.md`.

## [2.7.9] — 2026-08-02

### Fixed — Khronoton admin: a handler that throws now surfaces the REAL error, not "network error"

An operator wiring up the first live Khronoton cronoton hit "Simulation failed — network error." —
which is the Builder UI's generic label for a server-side failure, not a diagnosis. Pythia's
`/admin/khronoton` dispatch didn't wrap the handler call in a try/catch, so any exception (e.g. the
simulate's chain dirty-read failing, or a missing gas-payer key) fell through to an unstructured 500
that the UI could only render as an opaque transport error, with the real reason nowhere visible.
The dispatch now catches handler throws: logs the real error server-side (findable in `docker
logs`), returns it in the body at HTTP 200 as `{ ok:false, error }` for the execution routes
(simulate/execute/trigger) so the Builder shows "Simulation failed — <real error>", and a structured
500 `{ error }` for the rest. See `docs/work/khronoton-admin-error-surfacing/design.md`.

## [2.7.8] — 2026-08-02

### Fixed — Apollo keys STILL leaked into the Kadena signing-key picker (v2.7.7's metadata filter didn't hold)

v2.7.7 filtered the Khronoton signing-key list on Codex's `originCurve` metadata (`!== "apollo"`),
but real Codex-generated Apollo accounts in the field don't reliably carry that field set — so the
same Apollo keys (`9G.…`) still showed up in the `DALOS.GAS_PAYER` picker and the Signatures tab's
"Add Signer" list. Replaced the metadata check with a key-FORMAT check: a Kadena ed25519 public key
is always exactly 64 hex chars; an Apollo key is the `<len>.<xy>` format and can never match. This is
the actual on-chain requirement and is independent of any optional metadata. Applied at all three
`keyResolver.ts` call sites (both pickers + the signing path); regression test covers an
Apollo-format account with no `originCurve` field — the exact case the old filter missed. See
`docs/work/khronoton-resolver-picker-and-kadena-filter/design.md`.

## [2.7.7] — 2026-08-02

### Fixed — Khronoton admin: the Server Resolver dropdown had no options; the Kadena signing-key picker listed Apollo-curve keys

Investigating how to configure the on-chain `A_LinkDualApiKey` activation cronoton surfaced that its
already-registered `dual-link-activate` server resolver was genuinely un-selectable in the Builder —
the "Server Resolver" dropdown is populated from a `serverResolverOptions` prop Pythia's own
`KhronotonApp.tsx` never passed, so it always showed only "None (ordinary cronoton)." Both
already-registered resolvers (`pyth-flush`, `dual-link-activate`) are now selectable.

Also fixed, reported live: the `DALOS.GAS_PAYER` Kadena signing-key picker (and the signatures
picker) listed Apollo-curve Codex accounts alongside real Kadena keys — `keyResolver.ts` iterated
`ouroAccounts` with no filter on `originCurve`, even though Codex's own type already distinguishes
them. Now filtered to Kadena-curve accounts only, including the actual signing path (not just the
picker) as defense-in-depth. See
`docs/work/khronoton-resolver-picker-and-kadena-filter/design.md`, which also documents that no
Khronoton engine change is needed for event-style firing — the existing 30-second-tick
server-resolver poll-for-readiness pattern already covers it.

## [2.7.6] — 2026-08-02

### Changed — Self Connector panel: seconds-ticking countdown + a normal (not square) Link button

Reported live: the countdown text ("expires in 23h 59m") only visibly changed once a minute — the
operator's own bar for trusting the panel is genuinely live is watching the seconds tick down.
`formatCountdown` now always includes seconds, at every magnitude ("23h 58m 41s" / "42m 10s" /
"17s"). Also fixed: the Link button rendered squarish because `.conn-actions`'s flex row stretched
it to match its taller label+input sibling's full height. `align-items: flex-end` fixes it at the
shared rule (also benefits the other admin forms using the same pattern). See
`docs/work/self-connector-countdown-and-button/design.md`.

## [2.7.5] — 2026-08-02

### Fixed — Self Connector panel: layout collision + false "Not linked" after every redeploy

Reported live: the account address text visually overlapped the state chip (a long, unbreakable
162-char string with no `overflow`/`text-overflow` handling bled out past its shrunk container),
and both halves showed "Not linked" after a redeploy even though the dual-link-key was still
sealed and valid. Each half now renders in its own bordered "zone" (mirroring the Codex tab's own
account-box treatment) with the address ellipsis-truncated to fit its available width instead of
colliding with the chip. `SelfConnectorLoop.start()` now fires an immediate tick in addition to its
periodic one — a bare `setInterval` alone only fires its first tick after a full `intervalMs` (24h
for Pythia), so every fresh boot left an already-linked pair looking falsely "not-linked" for up to
a day. No re-linking needed — the next deploy self-heals on boot. See
`docs/work/self-connector-boot-tick-and-layout/design.md`.

## [2.7.4] — 2026-08-02

### Fixed — a Nuke could be silently undone by an in-flight blue-green deploy

The admin "Nuke" button (`PythLedger.nuke()`) could be silently reversed: the blue-green deploy
script starts the incoming container and lets it boot — loading the ledger file into its own
process memory — up to ~60s before Caddy cuts traffic over to it. A Nuke click landing in that
window hit the still-live outgoing container correctly, but the incoming container's own stale,
pre-nuke in-memory snapshot survived; its first `persist()` after cutover (a request, its 30s
timer, or its shutdown flush) silently overwrote the just-nuked file with the old data, resurrecting
it. `PythLedger` now tracks a generation counter bumped only by `nuke()`; every `persist()` first
checks the on-disk generation and self-heals (reloads) instead of writing over a newer reset it
doesn't know about yet. See `docs/work/pyth-ledger-nuke-race/design.md`.

## [2.7.3] — 2026-08-01

### Changed — Self Connector panel redesigned around a single consolidated ephemeral key

The admin Self Connector panel previously showed two independent-looking masked ephemeral secrets,
one per Apollo half — misleading, since `DualLinkConnector.status()` (the SDK class Pythia's own
self-connector already wraps) has always computed exactly ONE consolidated `secret`/`expiresAt`
(standard-preferred, smart-fallback) as the sole value ever used for real `x-pythia-key` gating.
`SelfConnectorLoop.status()` and `admin/routes.ts`'s `SelfConnectorStatus` now surface that single
top-level `maskedSecret`/`expiresAt` pair; each half's own view is reduced to just its linkage state
(`not-linked` / `pending` / `active`).

The panel itself is also rebuilt around the same `.deploy-card`/`.deploy-row`/`.deploy-chip` framed
visual language the Update & Deploy tab already uses, instead of its prior ad-hoc layout: a
diagnostic row per half (account + state chip, three visually distinct tones), and one ephemeral-key
card showing the masked secret alongside a new depleting timer bar (`.ttl-bar`/`.ttl-bar-fill`) and
countdown, shown only while a secret is actually active.

`websites/Pantheon/docs/pantheonic-architecture/organs/06-pythia-client-wire-in.md` is corrected to
describe this single-consolidated-secret pattern as the reference implementation, replacing its
earlier (incorrect) per-half guidance.

## [2.7.2] — 2026-08-01

### Fixed — pasting a dual-link-key into the Self Connector panel now checks the chain immediately

`POST /admin/self-connector/link` previously only saved the pasted key — nothing actually attempted
a connection until the next scheduled background tick, which for Pythia's own self-connector is up
to 24h away. An admin who pasted an already-active dual-link-key would see "Not linked" indefinitely
with no way to force an immediate check. `link()` now drives an immediate `tick()` right after
saving the key, so the panel reflects the real, current chain state within the same request instead
of a stale placeholder.

## [2.7.1] — 2026-08-01

### Fixed — flaky CI in `selfConnectorLoop.test.ts`'s real-timer tests

`v2.7.0`'s tag push failed both `publish.yml` and `image.yml` at the test gate (never reached the
actual publish/push step — confirmed neither artifact was published) — two different tests in
`SelfConnectorLoop — start()/stop()` each under-counted verify calls by exactly one, in two
separate CI runs. Root cause: those tests deliberately use real timers + a real Codex-backed sign
round trip (not stubbed), and `vi.waitFor`'s default 1000ms timeout didn't leave enough margin for
two genuine `smartDecrypt` KDF calls to complete on a slower/shared CI runner — a timing-budget gap,
not a logic bug (passed reliably, repeatedly, locally). Fixed by giving every `vi.waitFor` in that
describe block an explicit, generous `{ timeout: 5000 }`. No production code changed.

## [2.7.0] — 2026-08-01

### Changed — Pythia's self-connector signing now routes through her own Codex, never generates locally

Pythia no longer generates or holds her own Apollo private key material anywhere in her own code.
The admin generates + activates her Standard+Smart Apollo pair using Pythia's own embedded Codex
admin tab (proper seed-word/confirmation UX, unchanged — a pre-existing Codex feature). Ongoing
unattended signing is delegated to Codex's own `autoSignApolloChallenge`
(`@ancientpantheon/codex/ouronet`, bumped to `^0.7.0`), which decrypts the account's key material
from Codex's own already-sealed snapshot and signs — zero human interaction after initial Codex
setup, the same "re-read fresh every call, never cached" discipline Khronoton's Kadena signing
already uses.

- **Removed:** the Self Connector panel's "Generate" button and its `POST
  /admin/self-connector/generate` route — local key generation is gone entirely. Only the
  paste-a-dual-link-key field remains.
- **Removed:** the `self-apollo-standard`/`self-apollo-smart` sealed vault entries — Pythia's vault
  now holds only the pasted dual-link-key (public data); no private key material of her own.
- **Added:** `apps/pythia/src/automaton/codexApolloSigner.ts` — a Codex-backed `ApolloSigner`,
  validating a pasted dual-link-key's two halves are actually held by Codex's current snapshot
  before accepting it.
- **Changed:** `SelfConnectorLoop`'s own tick/refresh interval is now 24h (matching Pythia's own
  24h ephemeral-secret TTL, shipped in v2.6.0) — distinct from the published `DualLinkConnector`'s
  own 3h default, which every other consumer still uses unchanged.
- **Retired:** `SelfConnectorLoop`'s ability to prove ownership of a not-yet-linked pair (the
  pre-link ownership-proof flow feeding `PendingActivationTracker`) for Pythia's OWN identity
  specifically — she no longer has any account knowledge independent of an explicitly pasted key.
  The generic mechanism remains fully intact and tested for real external consumers.

See `docs/work/self-connector-codex-signing/{design,plan,review}.md` for the full rationale.

## [2.6.0] — 2026-08-01

### Added — Pythia's Self Connector gains a paste-in Link control, and a differentiated ephemeral-secret TTL

Pythia's own self-connector identity now composes the published `DualLinkConnector`
(`@ancientpantheon/pythia-client`) instead of a private, duplicate per-half tick loop — the same
mechanism any future consumer with an active dual-link-key uses. See
`docs/work/self-connector-dual-link/{design,plan}.md` for the full rationale.

- **Differentiated ephemeral-secret TTL.** `EphemeralKeyStore.issue()` now takes an optional TTL:
  6h by default (up from a flat 3h) for any verified consumer, 24h specifically for Pythia's own
  self-connector identity (`connectorAuth.ts`'s verify handler resolves which TTL to pass via a new
  `isSelfAccount` predicate checked against the composition root's own known accounts).
- **Self Connector admin panel gains a "Link" control.** An operator can paste an already-active
  on-chain dual-link-key; it's validated immediately against Pythia's own held accounts (rejecting
  a key that doesn't match), then stored and used to drive the same `DualLinkConnector` mechanism.
  Once active, the panel displays each half's ephemeral secret masked (`first7...last7`, via the
  newly-published `maskSecret`) plus a live countdown to expiry.
- **Internal consolidation.** `SelfConnectorLoop` now composes `DualLinkConnector` directly,
  self-deriving its own dual-link-key from its two known accounts and proving ownership toward
  on-chain activation the moment both halves exist — the pasted key is a confirmation/validation
  action, not a functional prerequisite for the underlying proof loop.

No breaking changes to any published contract — the reshaped `SelfConnectorStatus` admin type is
Pythia's own internal admin contract, not a published API.

## [2.5.0] — 2026-08-01

### Added — `@ancientpantheon/pythia-client` gains `splitDualLinkKey` + `DualLinkConnector`

A consumer that already has a dual-Apollo pair active on-chain (via Codex + either a raw `C_Link`
or Pythia's own browser Link-verify flow) has, in hand, exactly one thing worth pasting into a
settings field: the on-chain `dual-link-key` (`<standard-apollo>|<smart-apollo>`, the literal
`PYTHIA|T|DualLinks` table key, 325 chars). Splitting it and orchestrating the resulting two
`PythiaConnector`s into one usable, displayable thing existed only as private code inside the
Pythia service itself — every other consumer was left to reimplement this from scratch, which
already went wrong once when another consumer tried. See
`docs/work/pythia-client-dual-link-sdk/{design,plan}.md` for the full rationale.

- **`splitDualLinkKey(dualLinkKey)`** — validates and splits the composite key into its
  `standardApollo`/`smartApollo` halves, throwing `PythiaConnectorValidationError` with a message
  naming the specific problem (wrong length, missing/misplaced separator, a half not shaped like a
  valid Apollo account) rather than silently slicing malformed input.
- **`DualLinkConnector`** — a reusable class that, given a `dualLinkKey` plus one `ApolloSigner` per
  half, drives both halves' proof/refresh round trips on a schedule (with per-half error isolation)
  and reports one unified `status()`: both halves' individual state, plus a single live
  `secret`/`expiresAt` a consumer can use directly. Also exposes `keyProvider()` for direct
  `PythiaClientOptions.pythiaKey` wiring — the reusable primitive any consumer needs to actually USE
  an already-active on-chain dual-Apollo identity, without re-deriving this logic from scratch.

No removals, no breaking changes to any existing export.

## [2.4.3] — 2026-08-01

### Fixed — the actual on-box deploy failure: `Dockerfile`'s runtime stage silently dropped two organs

This is the real fix for the deploy failure reported after v2.4.2 shipped. Two distinct, stacked
bugs in `Dockerfile`'s runtime stage, both newly exposed by `apps/pythia` depending on
`@ancientpantheon/pythia-client` directly for the first time (v2.4.0) — confirmed by actually
building the image locally with Docker and running the container, not just re-checking CI:

1. **`packages/pythia-client` itself was never copied into the runtime stage.** npm workspaces
   hoist it to `node_modules/@ancientpantheon/pythia-client` as a *symlink* to
   `../../packages/pythia-client` — the runtime stage's `COPY .../node_modules` carried the symlink,
   but never its target, so it dangled and crashed the server at boot (`PythiaConnector` is a real
   class import, not just a type). Fixed: the runtime stage now also copies
   `packages/pythia-client/dist` + its `package.json`.
2. **The bigger one:** adding `pythia-client` as a new dependency shifted npm's hoisting decision
   for the *whole* tree — `@ancientpantheon/codex` and `@ancientpantheon/khronoton-core` now nest
   under `apps/pythia/node_modules/` instead of the monorepo root, and the runtime stage only ever
   copied the root `node_modules`. This is the documented "layout trap"
   (`docs/pantheonic-architecture/automaton/05` §1d) — npm can flip this on any install, unrelated
   to any code change. Fixed: the builder stage now guarantees `apps/pythia/node_modules` always
   exists (even empty), and the runtime stage copies it unconditionally alongside the root one, so
   the image is correct regardless of which way hoisting goes on a given build.

The build-time sanity probe (already present, catches this class of bug at build time instead of
crashing a live container mid-deploy) now actually resolves every `@ancientpantheon/*` subpath
`apps/pythia` imports — `pythia-client`, `codex/ouronet`, `khronoton-core/server`,
`khronoton-core/blockchain/stoachain` — run from `apps/pythia/`'s own directory (not `/app`), since
Node's module resolution only walks *up* from the importing file's location; probing from the
wrong directory silently skips exactly the nested-layout case this guard exists to catch (caught
this exact mistake on an earlier draft of the fix, before landing here).

Verified end-to-end locally: `docker build` succeeds, the container boots cleanly (Khronoton's tick
loop starts, no crash), and `GET /healthz` responds `200` — not just a green CI run.

## [2.4.2] — 2026-07-31

### Fixed — `SealedStore.rotateMasterKey` could leave a mixed-key vault on a failure mid-rotation

Master-key rotation re-seals every vault entry under the new key. The previous implementation
wrote-then-immediately-renamed each entry in one pass — if sealing/writing a LATER entry failed
(disk full, permission error, killed process), any EARLIER entries in that same call had already
been renamed into place under the new key, leaving the vault permanently split between two keys
with no way to fully unlock it under either one.

Rewritten as three phases, each safe to abort into the one before it: **PLAN** unseals every entry
under the old key (read-only — a failure touches nothing); **STAGE** seals each entry under the new
key into a `.tmp` sibling only (a failure here still leaves every entry readable under the old key,
unchanged); **COMMIT** renames every staged file into place only once every entry staged
successfully (pure filesystem renames, carrying none of STAGE's failure modes). A new regression
test sabotages one entry's staging step and confirms an earlier, already-staged entry's live file
is never renamed — the vault stays fully readable under the original key, not mixed.

No behavior change for the success path; `rotateMasterKey` is not yet wired into any admin route,
so this ships as hardening ahead of that wiring, not a fix to a reachable production bug.

## [2.4.1] — 2026-07-31

### Fixed — `image.yml`'s test gate ran before building `pythia-client`, breaking the ghcr image build

v2.4.0's own image build failed: `apps/pythia` now depends on `@ancientpantheon/pythia-client`
directly (the self-connector identity) for the first time, and that package's `exports` map points
at a `dist/` build artifact that doesn't exist until it's built. `.github/workflows/publish.yml`
already ran `typecheck && build && test` in that order (so it built `pythia-client` before testing
— confirmed: v2.4.0 published to npm successfully), but `.github/workflows/image.yml`'s gate ran a
bare `npm test` with nothing built first, so `apps/pythia`'s own test run failed to resolve the
package it now imports. Fixed by mirroring `publish.yml`'s gate: `npm run build` (which the root
script already scopes to `pythia-client` then `apps/pythia`, in that order) now runs before `npm
test` in `image.yml` too. No functional/behavioral change — CI-only fix, verified locally by
deleting `packages/pythia-client/dist/` and reproducing the exact failure, then confirming the
build step resolves it.

## [2.4.0] — 2026-07-31

### Added — Pythia becomes a complete automaton: her own dual-Apollo self-connector identity

Every Pantheon automaton is `Codex (keys+signing) + Pythia (reads) + Khronoton (scheduling) +
logic`. Pythia already had her own Khronoton engine and sealed key storage, but had never gone
through her own connector protocol (shipped in v2.3.0) — no dual-Apollo identity of her own, no
`PythiaConnector`, no dependency on `@ancientpantheon/pythia-client`. This release closes that gap,
with one deliberate carve-out: the actual data movement never leaves the process.

- **Her own dual-Apollo identity.** `apps/pythia/src/automaton/selfApollo.ts` — Pythia can now
  generate (idempotently, admin-triggered) two independent Apollo keypairs (a Standard `₱.` half
  and a Smart `Π.` half — two unrelated random keys, exactly like any other consumer's pair, never
  one key's two address encodings), sealed at rest in her existing vault, and sign challenges with
  them via the same `@ouronet/dalos-crypto` primitive her verify-side code already used read-only.
  This is new, deliberately scoped key-generation/signing capability inside `src/automaton/` — the
  one directory Pythia's own "keyless gateway" invariant scanner (`invariants/keylessScanner.ts`)
  has always exempted as the keyed sovereign half (Codex/Khronoton signing already lived there).
- **The in-process transport shortcut.** `apps/pythia/src/connectors/self/inProcessFetch.ts` —
  when Pythia talks to her OWN gateway, the request dispatches directly through her real Hono
  router in-process (no DNS/TLS/socket) instead of hairpinning out over the public internet to
  reach herself. The full connector-auth protocol logic still runs for real — only the literal
  network hop is skipped. Requires zero changes to the published `pythia-client` SDK; uses its
  existing `fetchImpl` injection seam.
- **The periodic self-connector loop.** `apps/pythia/src/automaton/selfConnectorLoop.ts` — drives
  both of her own accounts' challenge→sign→verify round trips on a schedule, feeding Topic 2's
  existing (unmodified) pairing/activation mechanism — proven end-to-end in this release's own
  integration test to pick up Pythia's own self-proofs with zero self-case branching anywhere in
  the connector-auth/activation code.
- **A third organ.** `@ancientpantheon/pythia-client` is now a real runtime dependency of
  `apps/pythia`, and her own Update & Deploy panel recognizes it as a third `CONSTRUCTORS` row
  (`admin/organVersions.ts`), alongside Codex and Khronoton — the trio
  `organs/05-khronoton-engine-wire-in.md`'s staged-integration gate was written for.
  `admin/routes.ts` + a small `admin.html`/`admin.js` panel expose the resulting status (public
  account strings + per-half state) so the operator can find what to manually register on-chain.
- **What stays manual, by design:** the actual on-chain `C_DeployApolloPythiaApiKey` (×2, 500 STOA
  each) and `C_LinkDualApiKey` transactions — real money, submitted by the operator, using the
  public account strings the new admin panel displays. Everything from proof onward is automatic.

Design: `docs/work/pythia-self-consumer/{design,plan,review}.md`.

## [2.3.0] — 2026-07-31

### Added — the connector protocol (Pythia's second sovereign automaton action)

Pythia can now autonomously activate a consumer's on-chain dual-Apollo API key —
the second of the two sovereign automaton actions (the first, the ledger flush, has
shipped since v2.1.0). Three topics, all part of this release:

- **`connector-auth-core`** — a new headless (non-browser-cookie) challenge/verify
  round trip (`POST /connectors/auth/challenge`, `POST /connectors/auth/verify`),
  parallel to the existing browser Link-verify flow. A verified caller whose Apollo
  account is part of an active on-chain `DualLink` receives a 3-hour ephemeral
  secret; real request gating now enforces it on `x-pythia-key` (a present-but-
  invalid/expired key is rejected with `401`; no key at all falls through to the
  existing unattributed access, unchanged). Backed by a new on-chain active-dual-link
  cache mirror (`DualLinkCache`), an ephemeral-secret TTL store, and a per-account
  nonce store — all reading their trust-anchor chain state from the operator's own
  Upload-Pool nodes, never the untrusted hub-fed pool.
- **`connector-activation-resolver`** — pairs the two independent per-half headless
  ownership proofs (one from each of a Standard/Smart Apollo pair) into one
  ready-to-activate `DualLink`, and a new Khronoton server resolver
  (`dual-link-activate`, mirroring the proven `pyth-flush` resolver's shape exactly)
  that signs and submits `A_LinkDualApiKey` on-chain — Pythia's own Codex key,
  Cronoton-gated, the same signing path already proven live for the ledger flush.
  Going live is gated purely on the `pythia-cronoton-keyset` on-chain re-pointing (a
  chain governance action, not code); the resolver fails cleanly (no crash) until
  then, per the Khronoton executor's "never throws" contract.
- **`pythia-client-connector-sdk`** — the actual integration surface: the published
  `@ancientpantheon/pythia-client` package gains `PythiaConnector`, the consumer-side
  orchestrator for the full challenge → sign → verify → store round trip against an
  injected `ApolloSigner` (the consumer's own signing capability) and `SecretStorage`
  (the consumer's own persistence). `PythiaClientOptions` gains `pythiaKey` (a static
  string or a live supplier — `connector.keyProvider()` — resolved fresh on every
  request) so a consumer automaton can wire a real, auto-refreshing ephemeral secret
  straight into `read`/`send`/`poll` as `x-pythia-key`. See
  `packages/pythia-client/CHANGELOG.md` for the SDK's own change entry.

Design: `docs/work/pythia-connector-protocol/design.md` (umbrella, covers Topic 1's
design directly), `docs/work/connector-auth-core/{plan,review}.md`,
`docs/work/connector-activation-resolver/{design,plan,review}.md`,
`docs/work/pythia-client-connector-sdk/{design,plan}.md`.

## [2.2.3] — 2026-07-23

### Changed
- **Deploy build time cut substantially.** Profiling the deploy log showed the docker build was
  **11m10s of an 11m20s deploy (98%)** — the blue-green machinery (source refresh, container
  start, health check, Caddy cutover, retiring the old container) costs ~10s total. The build
  cost was **not** a native compile as first assumed: `better-sqlite3` publishes a
  `linuxmusl-x64` prebuild for Node 22 and the log shows no `node-gyp` output at all. It is
  filesystem I/O over a ~1000-package tree on a slow disk, written repeatedly:
  - **`COPY --chown` replaces a trailing `chown -R pythia:pythia /app /data`** — the single most
    expensive step at a measured **168s**, because it walked and rewrote metadata for every file
    in `node_modules`. Ownership is now set as the files land, deleting that whole extra pass.
    (The non-root user is created *before* the copies so `--chown` can name it.)
- **Not done (yet):** an npm cache mount would also help — the version bump invalidates the
  `npm ci` layer every release, so npm re-downloads ~1000 packages each time — but it requires
  BuildKit, and this host has **no buildx plugin** (the deployer has always fallen back to the
  legacy builder, which cannot parse `--mount=type=cache`). The Dockerfile stays
  legacy-compatible; revisit once `docker-buildx-plugin` is installed on the box.

## [2.2.2] — 2026-07-23

### Fixed
- **The constructor `@latest` bump no longer aborts the deploy.** 2.2.1 ran `npm install` on the
  host to adopt newly published organs — but this box is deliberately minimal (Docker only, no
  Node/npm), so every deploy died at step 1/5 with `npm: command not found`. It now runs npm in a
  throwaway `node:22-alpine` container against the checkout, and the bump is **best-effort**: a
  registry hiccup logs a warning and the deploy continues with the pins committed on main, rather
  than failing an otherwise-good build. (The failure was safe — it aborted before touching any
  container, so the live site was never at risk.)
- **An unreadable installed version no longer claims to be current.** A constructor whose version
  could not be read rendered as `vunknown · up to date`, which looks healthy while saying nothing
  about what is actually running. It now reads `installed version unreadable`, with npm's latest
  for context.

## [2.2.1] — 2026-07-22

### Fixed
- **A deploy can now actually adopt a newly published constructor.** The image builds with
  `npm ci`, which installs the lockfile *exactly*, and the deployer never bumped the pins —
  so no deploy could ever pick up a new Codex/Khronoton release, however long it ran, no
  matter that the panel advertised one as available. The deployer now bumps
  `@ancientpantheon/codex@latest` + `@ancientpantheon/khronoton-core@latest` before building
  (the model the Mnemosyne deployer already used), so Deploy adopts published organs.
- **Organ versions no longer read as `unknown` when npm nests them.** The installed-version
  reader walked up only from `process.cwd()`, which in the container is the workspace root
  (`/app`) — so a dependency npm left nested at `/app/apps/pythia/node_modules/...` instead
  of hoisting was never found. It now walks up from the module's own location first, which
  covers both layouts.

### Added
- **Deploy works on localhost.** A dev box has no docker/reverse-proxy, so Deploy used to be
  a dead, disabled button. In `dev` mode it now pulls the constructors at `@latest` and
  rebuilds, writing the same log/status contract as the host deployer — so the whole progress
  display (heartbeat, pacman, timer, auto-reload) drives it locally too.

### Changed
- Constructor pins bumped to **Codex 0.6.1** and **Khronoton 0.4.2**.
- **Declared `@ouronet/ouronet-core` explicitly.** Codex 0.6.1 renamed its required peers
  (`@stoachain/*` → `@ouronet/*`); this one was satisfied only by npm auto-peer-install, which
  breaks under pnpm-strict or `--legacy-peer-deps`. Now declared, per the organ dependency
  contract (`organs/ORGAN-DEPENDENCY-CONTRACT.md` R1).

## [2.2.0] — 2026-07-21

### Added
- **Always-moving deploy progress** (the canonical rule: something must always be moving
  while a deploy runs, so a slow-but-working deploy never reads as stuck):
  - The host deployer now **heartbeats a log line every ~6s** for the whole run, so the
    streamed terminal always grows even during a long silent `docker build` step. If the
    heartbeat stops, the deployer itself has died.
  - The **Update & Deploy** panel gained a live progress display: a ticking elapsed timer,
    the current build **Step N/M**, and a **pacman heartbeat** animation. On completion it
    shows the total time (*"finished in Xm YYs"*); a >20s output silence flags a stalled
    host in red.
  - The panel **auto-attaches** to a deploy already in flight — even one this browser didn't
    trigger (another operator, or an agent via the spool) — via a new `active` field on the
    deploy-status endpoint. See `docs/work/deploy-progress/canonical-rule.md` (to be promoted
    to the Pantheonic Architecture deploy standard).
  - On a successful deploy the panel **auto-reloads the page** (short countdown) so the
    operator lands on the freshly-deployed version without a manual refresh (as Mnemosyne does).

## [2.1.0] — 2026-07-21

### Fixed
- **Deploy confirm no longer shows on its own.** The inline confirm's `display:flex` class
  was defeating its `hidden` attribute, so the Yes/Cancel card was always visible. Added the
  `[hidden]` override (as the rest of the admin does) so it appears only when Deploy is
  clicked — now a bit below the button (kept visible) instead of flush against it.

### Added
- **On-chain Pyth-ledger flush (Khronoton drain model).** Pythia can now feed her local
  per-UTC-day ledger to the on-chain `PYTHIA|A_Flush(entries)` transaction via a Khronoton
  cronoton, with no sealed-day tracking:
  - The ledger builds flush entries in the exact Pact `PythFlushEntry` shape — integer
    `day` ordinal (epoch `2026-07-21`), `iz-complete` derived (past day = sealed, today =
    open), kebab-case keys, `pondus` ≤3dp — oldest-first, capped at 1000/tx.
  - A **`pyth-flush` single-tx server resolver** fills the cronoton's `entries` payload at
    fire time and **drains** the sent buckets only on confirmed on-chain success (a failed
    or unfired flush retries next tick; traffic arriving mid-flush is preserved).
  - The **ledger epoch (day-1 anchor)** is read once from chain
    (`PYTHIA.UR_PythLedgerEpochStart`) at boot and cached on `/data` — the day ordinals use
    the on-chain truth, not a hardcoded constant (which remains the fallback until the read
    lands / if the read gateway is down).
  - A new **Pyth Flush** admin panel is a live monitor of the per-UTC-day backlog — the
    exact `entries[]` the next `A_Flush` would send (day ordinal, date, open/complete
    status, the six counters), plus the resolved epoch + its source (read from chain /
    cached / hardcoded default). Auto-refreshes every 10s while open, and warns when more
    than two day-buckets are unflushed (a stuck daily flush).
  - Operators wire the flush as a cronoton in the Khronoton console — see
    `docs/work/pyth-flush/design.md` and the cronoton setup guide.

## [2.0.4] — 2026-07-21

### Changed
- **Deploy confirmation is now inline, not a popup** (matches Mnemosyne). Clicking Deploy
  swaps the button for a "Yes, deploy / Cancel" confirm row in the same card; Cancel swaps
  back. No modal dialog.
- **Breathing room above the Deploy button** — the on-box deploy controls gained top spacing
  so the button no longer crowds the note above it.
- **Readable content links.** Links inside admin notes (e.g. the "Blockchain Connectors →
  StoaChain → Observation Pool" cross-reference) used the browser-default violet, unreadable
  on the dark panel; they now render in the gold accent with an underline.

## [2.0.3] — 2026-07-21

### Changed
- **Codex top-bar Download / Load buttons now stack vertically** (one below the other),
  matching Mnemosyne's codex layout, instead of sitting side-by-side.

## [2.0.2] — 2026-07-21

### Changed
- **Update & Deploy now matches the canonical Pantheon deploy window (Mnemosyne-style).**
  The whole view lives in one framed card instead of free-floating text: the version
  readout is grouped into **Pythia** and **Constructors**, each as a framed row showing
  the name + package and installed → available version chips (an update chip when newer,
  "up to date" when equal); the on-box deploy status, Deploy button, and the streaming
  build terminal sit in the same card. The version payload now carries each organ's npm
  package name so the rows can show `Codex · @ancientpantheon/codex`.

## [2.0.1] — 2026-07-21

### Fixed
- **Codex UI, aligned to the canonical Pantheon codex layout + no more silent unlock
  failures.** Three fixes to the admin Codex console:
  - Removed the redundant **Lock/Unlock** button from the top bar — the single lock/unlock
    control now lives only in the CODEXID identity row (matching Mnemosyne / the codex spec:
    Download + Load up top, lock/unlock in the identity row).
  - Fixed the **auto-lock debouncer positioning** — the top-bar actions and the debouncer
    now sit centered on one row and no longer wrap/misalign.
  - When the admin session has lapsed, the Codex now shows a clear **"session expired —
    reload and sign in again"** banner instead of silently staying Locked with a dead unlock
    button, and it no longer retries the unlock endpoint in a loop. With a valid session the
    codex auto-unlocks as before.

## [2.0.0] — 2026-07-20

**Pythia becomes a sovereign Pantheonic Automaton.** She keeps her keyless read/relay
face for clients — now named **Pythiaeyes** — and gains a keyed sovereign core that can
hold keys and sign her own on-chain transactions. The client-facing guarantee is
unchanged: Pythiaeyes never holds a key and never signs.

### Added
- **Codex organ.** Pythia's own sealed key vault with the full Mnemosyne Codex UI baked
  in (add keys to an empty codex, load an existing codex, download it re-encrypted under
  a chosen password, reload it re-sealed under the key Pythia holds). Server-custody
  adapter under `/admin/codex`; the React console mounts in the admin (Codex tile).
- **Khronoton organ.** Scheduled autonomous signing. The tick engine boots dormant with
  the app (better-sqlite3 cronoton store, the StoaChain runtime, and a codex-backed key
  resolver that unseals the exact signing key per pubkey and refuses the wrong/unknown
  key). Ancient-gated admin API under `/admin/khronoton` plus the full Cronoton console
  (list / detail / builder) in the admin (Khronoton tile) — set the cronotons Pythia
  fires on-chain, with the gas paid by the Ouronet gas station (she signs only).
- **Sealed-credential store** upgraded to a directory of per-entry `<name>.sealed`
  entries, sealing the hub HMAC secret AND Pythia's operator codex (password + backup)
  at rest under a single `PYTHIA_MASTER_KEY` — the same libsodium scheme as the hub and
  Mnemosyne. Auto-unlock at boot; locked (reads only, no signing) when the key is absent.
- **Multi-version readout.** The Update & Deploy panel now shows the entity plus each
  automaton organ — Pythia, Codex, Khronoton — installed→available with per-organ update
  badges (Mnemosyne-style).

### Changed
- **The keyless invariant is reframed, not dropped.** It now guarantees the **Pythiaeyes
  constructor face** (the client request path) holds no keys, enforced by the keyless
  scanner PLUS a hard isolation boundary: no module outside `src/automaton/` may import
  the keyed core (`scanForAutomatonImports`). A client request can never reach the Codex
  or a signature.
- **Container.** The image now builds the native `better-sqlite3` addon and both React
  admin islands; the sealed store and cronoton store live on the `/data` volume
  (`PYTHIA_VAULT_DIR=/data/vault`, `PYTHIA_KHRONOTON_DIR=/data/khronoton`), replacing the
  single-file `VAULT_FILE`.

### Operator notes (cutover)
- Generate a base64 32-byte `PYTHIA_MASTER_KEY` on the box and supply it to the
  container; without it Pythia serves reads but cannot unseal the vault or sign.
- The vault moved from a single JSON file to a directory store, so the hub HMAC secret
  must be re-pasted once after the cutover (Security panel).

## [1.13.1] — 2026-07-19

### Fixed
- **The Pyth ledger now survives redeploys.** `PYTH_LEDGER_FILE` was never set, so the
  Activity/Earnings ledger (Petitions/Pondus + Transactions/Gas) defaulted to the ephemeral
  container filesystem — every deploy or restart started a fresh container with an empty
  ledger, so accumulated reads vanished. The Dockerfile now bakes
  `PYTH_LEDGER_FILE=/data/pyth-ledger.json`, co-located with the other `/data` stores, so
  the counts persist across deploys. (Unrelated to the 1.13.0 deep-link change.)

## [1.13.0] — 2026-07-19

### Changed
- **Every landing view now has its own URL** (Pantheonic Architecture §3.7). The landing's
  Tier-1 sections and Tier-2 sub-views are addressable, deep-linkable, and back-navigable —
  `#chains`, `#activity/arweave`, `#connectors/register`, etc. The URL hash is the source of
  truth: the shown view is derived from it on load and on every `hashchange` (Back/forward
  and programmatic nav), instead of flipping panels in memory behind a single opaque URL. A
  bare section (`#connectors`) resolves deterministically to its first sub-view, so the same
  URL always renders the same view. (The admin already followed this model.)

## [1.12.2] — 2026-07-19

### Changed
- **Anonymous reads now count in Pythia's own ledger.** Every served read/poll — including
  anonymous (non-Pythia-keyed) ones — now moves Pythia's **Petitions + Pondus** (her own
  service volume, observational). The **minting path is unchanged**: only *keyed* reads
  served by *hub* nodes contribute earning Pondus to the per-slot hub report, so an
  anonymous read counts for Pythia but earns no operator any PythXP. Sends remain
  Transactions/Gas and never mint. (Previously anonymous reads were served but not metered
  at all, so a plain dirty read left the ledger at zero.)

## [1.12.1] — 2026-07-18

### Changed
- **StoaChain connectors: a dedicated "Hub Feed" tab.** The hub base URL + HMAC secret
  form now lives in its own first sub-tab (**Hub Feed · Observation Pool · Upload Pool ·
  Routing Rules**), so connecting to the hub is separated from observing the fleet.
  Observation Pool is now purely the hub-fleet node table.

## [1.12.0] — 2026-07-18

### Added
- **Update & Deploy shows installed → available.** The panel now reads the version
  running vs. the version a deploy would build (the repo's `main`, read from public
  GitHub), Mnemosyne-style: `Installed v1.11.0 → v1.12.0 · update available`, or "up to
  date" when equal, or "latest: unreachable" if the repo can't be read. Served by a new
  ancient-gated `GET /admin/version-info`.

### Fixed
- **Observation Pool node row no longer overflows on a long operator.** The hub is
  currently sending a garbled/over-long `operator` value; the row now truncates it (with
  the full value on hover) instead of letting it overflow and overlap the node's IP.

## [1.11.0] — 2026-07-18

### Added
- **Observation Pool now shows the whole hub fleet.** The admin Observation Pool renders
  one row per advertised hub node — IP, server URL, operator, at-tip — each with a
  **reachability dot probed from Pythia's own vantage** (`GET <url>/info`, HTTPS, 3s,
  cert-validated) and, when red, the **reason** (`refused` / `timeout` / `dns` / `cert` /
  `http <status>`) so a dead node is diagnosable at a glance instead of an opaque red dot.
  Per-node **earnings** (operator PythXP/level + the slot's stoicism/rewarded-requests)
  render when the hub returns them and degrade to "awaiting hub" until it does. Served by a
  new ancient-gated `GET /admin/hub-nodes`; the feed now retains the full advertised slot
  list (not just a count).

### Changed
- **Update & Deploy is version + deploy only.** The per-node reachability rows moved to the
  Observation Pool (their proper home); Update & Deploy keeps the live Version readout and
  the Deploy controls, and its stale "reports only the two config seed nodes" note is
  corrected.

## [1.10.1] — 2026-07-18

### Fixed
- **Sealed vault now persists across deploys.** `VAULT_FILE` was unset, so the vault
  defaulted to the ephemeral container filesystem (`/app/pythia-vault.json`) while
  settings live on the `/data` volume — the boot migration stripped the plaintext hub
  secret from persistent settings and sealed it into a file that a redeploy would wipe.
  The Dockerfile now bakes `VAULT_FILE=/data/vault.json`, co-located with
  `SETTINGS_FILE`, so the sealed credential survives redeploys.

## [1.10.0] — 2026-07-18

### Added
- **Sealed credential vault.** The bearer credentials Pythia must *use* — chiefly the
  hub M2M HMAC secret — are now **encrypted at rest** (AES-256-GCM) under a master key
  taken from the deploy env (`PYTHIA_MASTER_KEY`), which lives off the data volume. A
  leaked volume/backup no longer exposes the secret; you also need the master key. The
  key auto-unlocks the vault on boot, so the hub feed keeps signing across restarts with
  no human present — the admin login gates *management*, not decryption. Any pre-existing
  plaintext secret is migrated into the vault and stripped on first load. With no master
  key set (dev), the store transparently keeps the old plaintext behavior, surfaced in
  the UI so it is never silent. Master-key rotation is a tested `rotateMasterKey` op +
  a documented procedure ([`docs/OPS-master-key.md`](docs/OPS-master-key.md)) — never a
  browser field.
- **"Security" admin tab** (ancient-gated): the vault status (Sealed / Plaintext-fallback
  / Locked), the master-key fingerprint, the sealed credentials listed by name (masked —
  never the value), and a themed-confirm **Clear vault** decommission action.

## [1.9.1] — 2026-07-18

### Changed
- **Pool robustness.** `/healthz` is now **pool-aware** — it reports the nodes actually
  serving reads (the live hub pair or the Upload Pool), not just the two config seed
  nodes, so its status can't contradict the real read path. The node pool now **honors
  the hub feed's `refreshAfter`** (a self-rescheduling poll, clamped 15s–5m) instead of
  a fixed 60s cadence, and **drops stale hub slots after a TTL** (3m) so a de-listed
  node stops receiving reads after an outage (reads fall back to the Upload Pool).
- **In-theme confirmations everywhere.** Every destructive/confirm action (Deploy,
  Nuke the Pyth ledger, remove verifier/upload-pool node) now uses the site's themed
  modal instead of the browser's `window.confirm`.

### Removed
- ~396 lines of dead hub/txsender code in the landing's `app.js` (superseded by the
  `/admin` dashboard); two stale code comments corrected.

## [1.9.0] — 2026-07-18

### Added
- **Hub usage reporting (the minting feed).** Pythia now reports her served reads to
  the AncientHub so node operators actually mint — the outbound half of the Pyth
  economy. Every ~60s she drains a **per-slot** window (`keyedRequests` /
  `anonRequests` / `ok` + `keyedPondus`, attributed to each hub node by slot id) and
  POSTs a signed report to `POST /api/pythia/usage/`. Only **keyed reads served by
  hub-pool nodes** earn; Upload-Pool/seed reads, sends, and polls never do.
  - **Execution-accurate weight.** The report carries `keyedPondus` (PONDUS_V1) +
    `pondusVersion: 1`, so heavier reads earn more, from row one.
  - **Money-path safety.** Windows are contiguous, non-overlapping, and immutable; a
    failed POST is retried unchanged (idempotent, first-write-wins on the hub); empty
    windows are skipped.
  - **Honours the Report-to-hub toggle** (StoaChain Earnings): OFF keeps counting
    locally but reports nothing — that span never mints — while Pythia's own fleet
    ledger keeps accruing.

### Changed
- `dial()` gains an optional `onServed(node)` hook (surgical; the 15 callers are
  byte-identical without it) so a read can be attributed to the hub slot that served
  it; `NodePool` now exposes `operatorForSlot(id)`.

## [1.8.0] — 2026-07-18

### Added
- **Pyth-economy metering (keyless).** Pythia now meters the service she provides into a fleet-wide
  ledger: **Petitions + Pondus** for keyed reads (`PONDUS_V1 = classBase + √gas/2 + bytes/4096`,
  applied per request) and **Transactions + Gas** for relayed sends. It is **execution-level** — a
  self-polling tracker resolves each relayed tx to its mined outcome (a success counts its *actual*
  gas; a revert counts as a failed tx with its *actual* wasted gas; a tx that never mines times out
  as failed). The ledger keeps per-day deltas ready for a future on-chain daily flush.
- **Activity is now the Pyth economy.** The StoaChain Activity view shows **Petitions · Pondus** and
  **Transactions · Gas relayed** (plus Failed / Wasted) with a daily-petitions chart, served by a new
  keyless `GET /pyth`. The old Errors card and Poll metric are gone; Activity is per-chain
  (StoaChain / Arweave) in the header tier-2.
- **"StoaChain Earnings" admin tab** (ancient-gated): the six ledger totals, a confirm-guarded
  **Nuke the ledger** reset, and a **Report-to-hub** on/off switch.

### Changed
- **Landing reshaped into a fixed-size single-screen page.** A three-level sticky Pantheonic Header
  (full-chrome-width separator; Tier-1 sections + Tier-2 sub-navigation both live only in the header),
  a full-height Pythia portrait with a collapse toggle, and a work-area that fills the page and scrolls
  internally. Widened to 1760px. (Codified in the Pantheonic Architecture library, `design/` v1.2.)

### Notes
- Outbound **hub usage reporting** (Pythia → hub, which drives B.UNA / Stoicism minting) lands in the
  next release; the Report-to-hub toggle already ships as the setting it will honour.

## [1.7.0] — 2026-07-15

### Changed
- **Version unified across the workspace.** Root `package.json`, `packages/pythia-client/package.json`,
  `apps/pythia/package.json`, and `apps/pythia/src/version.ts` now all carry the same version. The
  client jumps `1.1.0 → 1.7.0` to align with the service (previously drifted, `1.1.0` vs `1.6.0`).

### Added
- **GHCR container image publish** (`.github/workflows/image.yml`) — a `v*` tag now also builds and
  pushes `ghcr.io/ancientpantheon/pythia:<semver>` + `:latest`, alongside the existing npm publish of
  `@ancientpantheon/pythia-client`, from the same tag.
- **Versioning gate** — a new `apps/pythia/src/versionConsistency.test.ts` asserts the four version-bearing
  files agree with each other and with this changelog's newest `## [x.y.z]` entry, and this root
  `CHANGELOG.md` itself, so a version bump can no longer merge undocumented or with the two
  artifacts silently diverging.
