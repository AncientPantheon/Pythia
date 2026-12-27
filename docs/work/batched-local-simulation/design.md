# batched-local-simulation — Design

Source request: `docs/HANDOFF-ouronetui-batched-local-simulation.md` (OuronetUI agent, 2026-12-27).

## Problem

OuronetUI must bake a gas limit into a command *before* signing it, and only a node can supply
that figure. So it makes one `/local` call per transaction, sequentially, to one node: **~15.6 s
for 220**, ~71 s for 1,000. Chainweb has no batched `/local` (tested: an array body → 400
`parsing Command failed, expected Object, but encountered Array`; `{cmds:[…]}` → 400
`key "cmd" not found`; `{cmds:[…]}` exists only on `/send`, which submits). A single node
saturates near **1.9×** under 16-way concurrency, so the only way past that is more nodes — and
Pythia is the only component that holds the fleet. Hence the fan-out must live here.

## Approach

`POST /stoachain/simulate-batch` — N pre-built `/local` envelopes in one request, each dialled
through `NodePool.pickReadPair()` (which already rotates the primary leg per call), bounded
concurrency, index-aligned results. Nothing signed, nothing submitted.

### Envelopes, not `code` — and `cmd` is never re-serialised
`/stoachain/read` builds its own command with **empty sigs**. Gas depends on the signer count, on
`GAS_PAYER` evaluating `exec-code`, and on the business capability being evaluated — so a command
Pythia builds measures a *different transaction*. The figure would be wrong, not imprecise.

`cmd` arrives as a **JSON string inside** the request body. `c.req.json()` parses the outer object
but leaves that string untouched, and the outgoing body is rebuilt as
`JSON.stringify({ cmd: <that same string>, hash, sigs })`. The string is never parsed and
re-stringified, so `hash == blake2b(cmd)` still holds. Queried with
`?preflight=false&signatureVerification=false`, matching `dirtyRead` (and differing from
`/stoachain/read`, which posts to the bare path).

## Three decisions that deviate from the handoff — stated, with reasons

### 1. It is GATED. The handoff says "keyless, exactly as today"; that conflates two things.
"Keyless" in Pythia means **Pythia holds no signing keys** — it has never meant unauthenticated
(`docs/SPEC-pythia-transaction-intake.md` §10 says exactly this). `/stoachain/read` is ungated
because it is *one* round trip. This lane turns **one unauthenticated request into up to 200
concurrent node round trips** against operator-run hardware, and Pythia has no rate limiter
anywhere. That is a 200× amplifier.

The money path settles it: per-slot usage only **earns** on keyed traffic. Ungated, operators
would perform 220 reads per request and earn nothing — we would be spending their hardware for
free and calling it a feature.

Cost to the consumer: none. OuronetUI's submit path already goes through `/send`, `/broadcast` and
`/batch`, all gated since v3.3.14, so it already holds and sends `x-pythia-key`.

Gating is added through a **new** `SIMULATE_PATH` constant rather than by widening
`OPERATIONAL_PATH`, which is load-bearing for the existing gate and meter. Existing regexes are
untouched.

### 2. The node's body is nested under `response`, not spread into the result.
The handoff sketches `{ index, gas, result, servedSlotId }`. `gas` and `result` are the node's own
fields, so spreading them is lossy-by-omission and collision-prone (a future node field named
`index` would silently overwrite the alignment key). Shipping instead:

```jsonc
{ "index": 0, "servedSlotId": "…", "response": { /* node body VERBATIM */ } }
```

This also resolves the handoff's own §5 caveat for free: `response.metaData.blockHeight` is
present, so a caller can see which height answered and decide for itself whether cross-command
consistency matters. Consumer change: `results[i].response.gas`, not `results[i].gas`.

### 3. A per-request **count** cap of 250, with a body ceiling raised to match.
Measured envelope is 4,244 bytes; 220 × that is 0.89 MiB against `MAX_RELAY_BODY_BYTES` = 1 MiB.
So the byte cap alone would let 220 through and reject 500 with a message about *bytes*, which
tells the caller nothing actionable. An explicit count cap fails fast and names the number.

**250, and the byte ceiling is raised to 4 MiB for this lane only.** The first draft of this
design said 200 and contradicted its own acceptance criterion (which asked for 220 in one
request); the implementing agent caught it. Resolving it properly moved both numbers.

The principle is that the COUNT cap must be the one that fires — a byte-limit 413 names bytes,
which tells a caller nothing about how many commands to put in the next request. For that to
hold, the byte ceiling has to clear `cap × a realistically FAT envelope`, because envelope size is
caller-controlled: Ouronet accounts are full-unicode and appear in the code *and* again in the
capability list. At 4,244 bytes measured, a mere 25% growth makes 1 MiB bind at ~198 commands — so
a 200 cap under the shared ceiling would have violated the principle it was chosen for.

250 × ~8 KB (2× measured) is ~2 MB, so the lane carries its own `MAX_SIMULATE_BODY_BYTES` of
4 MiB. Safe precisely because the lane is gated: the larger body is reachable only by a recognised
consumer. And 250 clears the consumer's flagship 220-command dispersal in one round trip, which a
200 cap would have split in two for a reason invisible from outside.

## Fan-out

- `pickReadPair()` once **per command** (it increments its own rotation counter, so this spreads
  across the hub fleet for free) with the existing two-host failover per command.
- Bounded worker pool, **default 16 in flight**, configurable. Not `Promise.all` over 200: one node
  tops out near 1.9×, so an unbounded fan-out mostly manufactures timeouts. With a fleet of N the
  per-node concurrency is ~16/N.
- **Per-command** failure is a result (`{ index, error }`), never a thrown batch — the same
  contract `submitBulk` holds on the send side. One unreachable node must cost its own commands
  only.

## Per-slot attribution — the one place "it's just a loop" is false

A 220-command batch must book **220** slot usages spread across slots, not one. The existing
mechanism is a single `c.set("servedSlotId", …)` per request, which cannot express this.

The route collects one `{ slotId, gasUsed, responseBytes }` per served command and exposes the
array on the context; `pyth/meter.ts` keeps ownership of the money path and records each entry,
computing pondus per command exactly as the single read does. Keyed pondus earns, anonymous is
counted but never earns — unchanged rules, applied N times.

## Observability

`/healthz` gains the live hub slot count from `NodePool.feedHealth().slots`. The handoff could not
confirm the fleet size (it saw 2 sources; the owner believes 7) and the speedup here is
proportional to fleet size, so a lane whose value depends on a number should make that number
visible.

## Acceptance criteria

- [ ] `POST /stoachain/simulate-batch` returns index-aligned results, never reordered, one per
      input command, for a 220-command body — which must fit in ONE request (see the cap below).
- [ ] `cmd` reaches the node byte-identical: a command whose `cmd` string has non-alphabetical key
      order and unicode arrives unchanged, and the request goes to
      `…/api/v1/local?preflight=false&signatureVerification=false`.
- [ ] A byte-identical envelope yields the same `gas` through this lane as through a single
      `/local` call.
- [ ] One unreachable node degrades only its own commands; the rest return normally.
- [ ] Per-slot usage records **N** entries across slots for an N-command batch, not 1.
- [ ] 251 commands → **413** naming the limit; `cmds` empty/not-an-array → 400.
- [ ] Gated: no key → 401 `a valid connector API key is required`; bad key → 401
      `invalid or expired connector key`.
- [ ] Concurrency is bounded PER REQUEST: with 250 commands and a cap of 16, at most 16 dials
      from that request are ever in flight simultaneously. Note what this does NOT claim —
      there is no global budget, so K concurrent batches put 16K dials on the fleet. Gating
      bounds *who* can do that, not *how much*; see the backlog entry.
- [ ] `/healthz` exposes the hub slot count.
- [ ] Full suite green; keyless-invariant green; typecheck adds no errors.

## Out of scope

- Generalising this into a batched **data**-read lane. Different commands may be answered at
  different block heights; that is fine for gas and is not automatically fine for cross-row reads.
  Returning the full node body (incl. `metaData.blockHeight`) is what lets a future caller make
  that decision deliberately, rather than this lane quietly becoming one.
- Rate limiting. Gating bounds *who* can amplify, not *how much*; the per-IP budget is already
  backlogged and this lane raises its priority.
