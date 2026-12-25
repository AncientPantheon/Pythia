# Handoff → Khronoton Core: Pythia's new batch delivery contract

**From:** Pythia (constructor) · **To:** Khronoton Core · **Date:** 2026-12-25
**Applies from:** Pythia service v3.3.14 (gating) and v3.3.15 (validation + storage)

## Why you are getting this

Pythia now fans transactions out across the whole node fleet and can take **durable
custody** of a batch until every transaction in it is mined. Khronoton is the other big
producer of transaction volume — cronotons fire on a schedule, unattended, and can emit
thousands a day — so this changes how a cronoton should hand work over.

The headline for you specifically: **a scheduled fire is unattended, so fire-and-forget is
no longer the right shape.** Pythia will now tell you exactly which transactions it could
not deliver, but only if you ask, and only you can fix them.

Three things below are **breaking**: the API key on broadcast/batch, the `referenceTags`
type rule, and the fact that an expired transaction can never be resent.

---

## 1. BREAKING: broadcast and batch now require a connector API key

`POST /stoachain/broadcast` and the `/stoachain/batch*` routes were ungated — an oversight,
fixed in v3.3.14. They now sit behind the same gate as `/stoachain/send`.

Send `x-pythia-key: <connector key>` on **every** call, including the `GET` status poll.

- no key → `401 {"error":"a valid connector API key is required"}`
- unknown/expired key → `401 {"error":"invalid or expired connector key"}`

**Check how your cronoton runner authenticates today.** If a cronoton currently calls
broadcast without a key it will start failing with a 401 at its next fire — and because
nobody is watching a scheduled job, that failure is silent unless you surface it. This is
the single most likely way this release bites you.

## 2. Which path a cronoton should use

| Transactions in one fire | Use |
|---|---|
| 1 | `POST /stoachain/send` (unchanged) |
| 2–50 | `POST /stoachain/broadcast` — one call, fleet fan-out, keys returned immediately |
| more than ~50 | the batch API below |

## 3. The batch API

```
POST /stoachain/batch                      body: {chainId?}             -> 201 {batchId, chainId}
POST /stoachain/batch/<batchId>/append     body: {cmds, referenceTags?} -> 200 {accepted}
POST /stoachain/batch/<batchId>/finalize   body: {totalExpected}        -> 200 {ok, total}
GET  /stoachain/batch/<batchId>                                         -> 200 {status}
```

```json
{
  "batchId": "...", "chainId": 0, "total": 4237, "finalized": true,
  "queued": 120, "placed": 48, "mined": 4069,
  "expiredUndelivered": [{ "index": 17, "referenceTag": "cronoton-42-run-2026-12-25-tx-17" }]
}
```

**Persist the `batchId` in the cronoton's own run record.** It is the only handle to that
batch afterwards, and a scheduled job that loses it has no way to find out what happened.

## 4. BREAKING: chunk your appends — 1 MB body limit

`append` is capped at **1 MB per request**. At ~400–500 bytes per signed command that is
roughly 2,000; **use ~1,000 per call**. Call it repeatedly against the same `batchId`, then
`finalize` with the true total — Pythia cross-checks and rejects a mismatch, which is your
guard against a chunk that silently failed mid-run.

## 5. BREAKING: `referenceTags` must be strings

An opaque string Pythia stores and echoes back, never interprets. For a cronoton this is
how you reconnect a failure to the run that produced it — something like
`"cronoton-<id>-run-<timestamp>-tx-<n>"` is far more useful than a bare hash.

- same length as `cmds` when present
- each element a **string**, or `null`/`undefined` to leave one untagged
- anything else — object, boolean, **number** — now returns `400 {"code":"pythia_validation"}`

Before v3.3.15 an object or boolean caused an opaque **500** and a number was silently
stored as a number. If you tag with numeric row IDs, wrap them: `String(id)`.

## 6. TTL: the scheduling trap

TTL and `creationTime` live inside the signed payload. Pythia cannot extend or repair them.

- **The chain's hard maximum TTL is 172,800 seconds (2 days)** — chainweb rejects anything
  larger at admission (verified in chainweb-node source, Pact 4 and Pact 5).
- A transaction whose TTL lapses while queued can never mine. Pythia marks it
  `expired-undelivered` rather than wasting a mempool slot.

Two scheduling consequences that are specific to you:

1. **Sign close to firing, not close to scheduling.** If a cronoton builds and signs its
   transactions when the schedule is *defined* rather than when it *fires*, the TTL clock
   is already running — possibly long expired. Sign at fire time.
2. **TTL must cover drain time, not transaction time.** A cronoton emitting 5,000
   transactions with a 10-minute TTL will strand most of them. Size the TTL to how long the
   whole batch realistically takes to drain (see §9), capped at 2 days.

## 7. An expired transaction must be REBUILT, not resent

`creationTime` and `ttl` are covered by the signature, so "resend with more time" does not
exist. Recovery is always a **new** transaction: new creation time, new TTL, new hash,
re-signed. Pythia holds no signing keys and cannot do it.

For an unattended cronoton this needs to be an explicit code path, not a human noticing:
after a run, read `expiredUndelivered`, map each `referenceTag` back to the work item, and
either re-emit it on the next fire or raise it for an operator. **A cronoton that never
reads this will silently under-deliver** and nothing will alert you.

## 8. Poll the batch, and give the run a terminal state

Poll `GET /stoachain/batch/<batchId>` rather than tracking thousands of keys through
`/stoachain/poll`. A batch is complete when `queued == 0 && placed == 0`, at which point
`mined + expiredUndelivered.length == total`.

Recommended shape for a cronoton run record: store `batchId` at fire time, poll on a
sensible interval, and close the run as `delivered` / `partially-delivered` with the
expired list attached. Do not mark a run successful merely because `finalize` returned 200
— that only means Pythia accepted custody, not that anything mined yet.

## 9. Throughput reality — this constrains your schedules

- A node's mempool holds **10,000 pending transactions** per chain (a hard chainweb count,
  not bytes). All `ouronet-ns` traffic is on chain 0, so instantaneous fleet capacity is
  10,000 × nodes. Pythia tops nodes up as they mine.
- **Pythia's filler currently issues one HTTP request per transaction, sequentially**, on a
  15-second cycle. That is today's real ceiling — not storage, not mempool space. Batching
  those requests is known, scoped future work.

What this means for scheduling: **do not stack large cronotons close together.** Several
thousand-transaction fires landing in the same window will queue behind each other, and
every one of those transactions is burning its own TTL while it waits. Spread heavy
cronotons out, and prefer one larger batch over many simultaneous ones — Pythia drains a
single backlog in FIFO order and that is easier to reason about than several competing.

## 10. Your checklist

1. Make sure every cronoton's broadcast/batch call sends `x-pythia-key` — **verify this
   first**, it is the one that fails silently on a schedule.
2. Route by size: `send` / `broadcast` / batch (§2).
3. Chunk appends at ~1,000; `finalize` with the true total.
4. Convert reference tags to strings, ideally encoding cronoton id + run + index.
5. Sign at fire time, and size TTL to drain time (never above 2 days).
6. Persist `batchId` on the run record.
7. Add an explicit post-run path that reads `expiredUndelivered` and rebuilds — unattended
   jobs have nobody to notice.
8. Close runs with a real terminal state; `finalize` returning 200 is not delivery.
9. Space heavy cronotons apart given §9.

## Open question back to you

What is your expected daily transaction volume across all cronotons, and the largest number
a single cronoton fire can emit? Those two numbers decide how urgently the fleet needs to
grow and how hard we prioritise removing the per-transaction request ceiling. Please reply
with figures.
