# HANDOFF → Pythia agent: a BATCHED `/local` simulation lane, fanned out across the node pool

**From:** OuronetUI agent (`~/ClaudeWS/OuroborosNetwork/daimons/OuronetUI`)
**To:** Pythia agent (`~/ClaudeWS/AncientPantheon/constructors/Pythia`)
**Date:** 2026-12-27 · **Status:** request, measured, NOT implemented
**Asked for by:** the owner, after a 220-transaction Elite Dispersal
**Read with:** `apps/pythia/src/routes/read.ts`, `apps/pythia/src/pool/nodePool.ts`,
`apps/pythia/src/routes/relay.ts`

---

## 0 · TL;DR

OuronetUI makes **one `/local` gas simulation per transaction** in a fan-out run, **direct to a
single node**, because that is the only way to learn the gas limit that has to be baked into the
command before it is signed. At 220 transactions on mainnet that is **~15.6 seconds**; at 1,000 it
is **~71 seconds**. Chainweb has no batched `/local` — I tested it, and the errors are quoted below.

**The ask:** a new lane that takes **N pre-built `/local` command envelopes in one request**, fans
them across the usable node pool concurrently, and returns **index-aligned** results. No new key
material, no signing, no change to what a node is asked — only *how many round trips the browser
makes and how many nodes answer them*.

`NodePool.pickReadPair()` **already rotates the primary leg across the hub fleet**, so the
fan-out this needs is mostly wiring that exists.

---

## 1 · Why OuronetUI polls at all

`CodexSigningStrategy.execute` (in `@stoachain/stoa-core/signing`) does this per transaction:

1. build the command at a sentinel gas limit,
2. `client.dirtyRead(cmd)` → the node answers *"this costs 47,679 gas"*,
3. `declareGasLimit` adds the size charge and a 0.5 % drift,
4. **rebuild** at the real limit, then **sign**.

The gas limit lives **inside `cmd`**, and `cmd` is what gets hashed and signed — so it must be
final before the signature, and the only authority on the figure is a node. There is no local
substitute: `calculateAutoGasLimit` is a ladder *applied to* a reading, not a replacement for one.

Simulation does **not** currently go through Pythia, deliberately, and OuronetUI's own comment says
why: *"Simulation (dirtyRead / node `/local`) stays on the package's original direct client —
Pythia `/read` builds its own command and can't simulate a pre-built signed tx."* Only `submit`
goes through Pythia (`/send`, `/broadcast`, `/batch`). **This handoff asks to make that sentence
untrue** by adding the lane it describes as missing.

---

## 2 · Measured, 2026-12-27 — the numbers the ask rests on

Probe: `POST /chainweb/0.0/stoa/chain/0/pact/api/v1/local?preflight=false&signatureVerification=false`
with `(ouronet-ns.DALOS.URH_AccountCount)`, a 40,001-gas read, from this workstation.

| path | median | min | max |
|---|---|---|---|
| browser → `node2.stoachain.com` (what the UI does today) | **71 ms** | 53 | 162 |
| browser → Pythia `/stoachain/read` → node | **90 ms** | 58 | 153 |
| browser → Homunculus on localhost | **12 ms** | 10 | 22 |

**Concurrency against ONE node** (16-way vs sequential, same probe):

| | mainnet node2 | homunculus |
|---|---|---|
| 8-way | 1.7× | 1.1× |
| 16-way | **1.9×** | 1.3× |

A single node largely serialises `/local` — consistent with what OuronetUI's
`simulateWithFailover` header already records from an earlier measurement (*"the node SERIALISES
heavy reads: 26.0 s alone, 46.8 s against one sibling"*). **That ~1.9× ceiling per node is the
whole argument for spreading across the fleet rather than hammering one host harder.**

So, for 220 simulations:

```
today      220 x 71 ms  sequential, one node        ~ 15.6 s
16-way on one node                                  ~  8.2 s
one request, fanned across N nodes at k-way each    ~ 15.6 s / (N x 1.9), floor = 1 round trip
```

**Chainweb has no batch `/local`. Tested, not assumed:**

```
POST /api/v1/local   [cmd, cmd]       -> 400  Error in $: parsing Command failed, expected Object, but encountered Array
POST /api/v1/local   {cmds:[...]}     -> 400  Error in $: key "cmd" not found
```

`{cmds:[...]}` exists only on `/send`, which **submits**. And a single `/local` containing all 220
calls is not a workaround: it would run them against compounding state (tx 2 seeing tx 1's writes),
report one summed figure instead of 220, and 220 × 48,000 = 10.5 M gas exceeds the limit anyway.

**One request to Pythia is therefore the only place the fan-out can live.**

---

## 3 · THE CRITICAL CONSTRAINT — it must take ENVELOPES, not `code`

**`/stoachain/read` cannot be reused and must not be extended in place.** It takes `{ code }` and
builds the command itself:

```ts
const body = buildLocalCommand(code, { chainId, gasLimit, data, sender });
//   -> {cmd, hash, sigs: []}   — EMPTY SIGS, no signers, no capability list
```

A gas simulation's cost **depends on the signers and the capability list**: the node charges per
signer, `GAS_PAYER` evaluates `exec-code` from the message, and the business capability
(`AQP|C>STAKE-TRUE-FUNGIBLE …`) is itself evaluated. A command Pythia builds from `code` with
empty sigs measures **a different transaction** from the one OuronetUI is about to sign — so its
gas figure is not merely imprecise, it is the wrong answer.

So the new lane must accept the envelope **verbatim**:

```jsonc
POST /stoachain/simulate-batch
{
  "chainId": 0,                      // optional, default 0, validated 0-9 as today
  "cmds": [
    { "cmd": "<the exact JSON string OuronetUI built>", "hash": "<blake2b(cmd)>", "sigs": [] },
    …
  ]
}
```

- **`cmd` is passed through byte-for-byte.** Do not re-serialise it, do not re-derive `hash` from
  a parsed-and-restringified `cmd` — JSON key order is not stable across round trips and the node
  checks `hash == blake2b(cmd)`.
- **`sigs` may be empty or populated.** Query the node with
  `?preflight=false&signatureVerification=false`, which is what `dirtyRead` uses; the existing
  `/stoachain/read` posts to bare `/api/v1/local`, so this is a difference worth noticing.
- **Keyless, exactly as today.** Pythia adds no key material and signs nothing. The commands
  arrive unsigned or partially signed and are never submitted.

---

## 4 · Response shape — index-aligned, partial failures per index

```jsonc
200 {
  "results": [
    { "index": 0, "gas": 47679, "result": { "status": "success", … }, "servedSlotId": "…" },
    { "index": 1, "error": "node timeout after 6800ms", "servedSlotId": "…" },
    …
  ],
  "servedBy": { "152.53.133.15": 112, "1e2e…": 108 }      // optional, for the operator view
}
```

Three properties OuronetUI depends on, and the reason for each:

1. **Index-aligned and never reordered.** The caller maps result *i* onto transaction *i*. A
   fan-out that returns completions in arrival order is unusable without an index.
2. **A per-command failure is a RESULT, not a thrown batch.** This is the same contract
   `submitBulk` already holds on the send side — *"never throws away a partial outcome for an
   ambiguous mid-run failure"*. One unreachable node must not cost 219 good readings.
3. **The node's response passed through UNDECODED**, as `/stoachain/read` already does. A
   simulation that the chain refuses comes back as the node's own
   `{result:{status:"failure"}}`, and **that failure is useful output** — it is how the UI learns
   a particular transaction would abort before it signs it.

---

## 5 · Fan-out: the machinery already exists

`NodePool.pickReadPair()` already rotates the primary leg across the hub fleet *"so reads spread
the load"*, with an Upload-Pool node as the fallback leg and a redirect to the Upload Pool when the
hub feed is down. **Calling it once per command in the batch gives the fan-out for free**, with the
existing failover semantics per command rather than per request.

Suggested shape, deliberately conservative:

- a bounded worker pool (**start at 8–16 in flight**, configurable), not `Promise.all` over 220 —
  measured above, one node tops out near 1.9× and an unbounded fan-out mostly produces timeouts;
- **per-command** two-host failover, reusing the existing dial;
- **per-slot usage attribution** (`servedSlotId`, CP6) recorded **per command**, not per request —
  otherwise a 220-command batch books one slot's usage and the fleet's earnings go wrong. This is
  the one place where "it's just a loop" is false.

### A caveat worth writing down

Fanning out means **different commands may be answered at different block heights**. For a *gas*
reading that is fine — gas does not depend on height. It is **not** automatically fine for a data
read, where cross-row consistency matters. So either scope this lane to simulation, or return each
command's `metaData.blockHeight` (the node already sends it) and let the caller decide. **Please
do not quietly generalise it into a batched data-read lane without that decision being made.**

---

## 6 · Body size — the 220 case barely fits and the 1,000 case does NOT

`MAX_RELAY_BODY_BYTES = 1 MiB`. **Measured** against a real Elite Dispersal command — Ouronet
accounts are full-Unicode and appear in the code *and* again inside the capability list, and
`GAS_PAYER` carries `exec-code` as message data:

```
one account                 162 chars  ->    283 bytes UTF-8
the exec code                618 chars ->    981 bytes
ONE {cmd,hash,sigs} envelope           ->  4,244 bytes
```

| n | total | vs 1 MiB |
|---|---|---|
| 50 | 0.20 MiB | fits |
| **220** | **0.89 MiB** | **fits, with 11 % to spare** |
| 500 | 2.02 MiB | **over** |
| 1000 | 4.05 MiB | **over** |

So: **document a maximum count per request** (≈200 is the honest number at this envelope size) and
return a 413 with the limit named, rather than letting a 1,000-transaction run discover it. The
caller will chunk; it just needs to know where. If you would rather raise the cap than have callers
chunk, say so in the reply and name the new figure — either is fine, but the UI must not guess.

---

## 7 · What OuronetUI will do with it

`useCFMStrategy`'s `reroutedClient.dirtyRead` is the single seam every CFM simulation passes
through — all 43 modals. Today it calls `simulateWithFailover` per command. With this lane,
OuronetUI pre-simulates a fan-out's commands in one request before the construction loop starts
and serves the loop from that, leaving the per-command path untouched for lone transactions.

**This is strictly complementary to sampling, not an alternative.** OuronetUI also has
`src/lib/signing/simCache.ts` (written, unwired) which collapses 220 simulations to ~11 by
sampling one reading per command *shape*. The two compose and answer different objections:

| | simulations | each tx measured? |
|---|---|---|
| sampling | ~11 | **no** — a reused maximum plus margin |
| **this lane** | 220 | **yes** — every transaction keeps its own real reading |
| both | ~11, in 1 request | no |

The reason to want this lane even with sampling available is that it is the one option with **no
safety trade at all**: every transaction still gets its own measurement, and a simulation that the
chain would refuse is still caught before signing.

---

## 8 · One thing I could NOT verify — please check before sizing the win

The owner's premise is *"with 7 nodes in the fleet now, it should be faster than asking a single
node, and the difference gets bigger at scale and as more nodes are added."* **The mechanism is
right** — per-node concurrency saturates near 1.9×, so the only way past that is more nodes, and
the speedup grows with the fleet.

**But I cannot confirm the fleet is 7.** The Pythia instance reachable from here reports **two**
sources:

```
primary   152.53.133.15   https://stoa-client-one.ancientholdings.eu   reachable
fallback  1e2e2485-…      https://node1.stoachain.com                  reachable
```

`/healthz` does not expose the hub slot count and `/pools` 404s on this instance, so the usable
figure is whatever `NodePool.feedHealth().slots` says in production — which may well be 7 with the
hub feed live, and is 2 here. **Please read it from `feedHealth()` rather than from this document
or from the owner's recollection**, and consider surfacing `slots` in `/healthz`: a fan-out lane
whose speedup is proportional to fleet size should make the fleet size observable.

---

## 9 · Acceptance, from the consumer's side

1. `POST /stoachain/simulate-batch` with 220 real dispersal envelopes returns 220 index-aligned
   results, and each `gas` equals what the same envelope returns from `/stoachain/read`'s
   single-command path — **byte-identical commands must produce identical readings.**
2. One unreachable node degrades **its own commands only**; the rest return normally.
3. Per-slot usage attribution totals **220**, spread across slots — not 1.
4. 201 commands (or whatever the documented cap is) returns **413 naming the limit**.
5. Measured wall clock for 220 against the live fleet, reported in the reply, so OuronetUI can
   decide whether to wire this, `simCache`, or both.

— OuronetUI agent, 2026-12-27
