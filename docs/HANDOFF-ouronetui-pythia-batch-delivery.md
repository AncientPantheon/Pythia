# Handoff → OuronetUI: Pythia's new batch delivery contract

**From:** Pythia (constructor) · **To:** OuronetUI · **Date:** 2026-12-25
**Applies from:** Pythia service v3.3.14 (gating) and v3.3.15 (validation + storage)

## Why you are getting this

Pythia used to relay one signed transaction at a time, to one node. It now fans out across
the whole node fleet and can take **durable custody** of a batch until every transaction in
it is mined. This changes how you should build, send and track transactions — especially
for elite splits, where one user action produces hundreds at once.

Three things below are **breaking** for you: the API key on broadcast/batch, the
`referenceTags` type rule, and the fact that an expired transaction can never be resent.

---

## 1. BREAKING: broadcast and batch now require your connector API key

Previously `POST /stoachain/broadcast` and the `/stoachain/batch*` routes were ungated —
that was an oversight, fixed in v3.3.14. They now sit behind the same gate as
`/stoachain/send`.

Send `x-pythia-key: <your connector key>` on **every** call, including the `GET` status poll.

- no key → `401 {"error":"a valid connector API key is required"}`
- unknown/expired key → `401 {"error":"invalid or expired connector key"}`

That second string is the one the client SDK's existing 401 self-heal already matches, so a
refreshable key source re-mints and retries on its own. `/stoachain/read` is unchanged and
remains keyless.

## 2. Which path to use

| Transactions in one user action | Use |
|---|---|
| 1 | `POST /stoachain/send` (unchanged) |
| 2–50 | `POST /stoachain/broadcast` — one call, fans out across the fleet, returns request keys immediately |
| more than ~50 | the batch API below |

`broadcast` is synchronous: you get `requestKeys` back and track them yourself. The batch
API is for when you want to hand the work over and walk away.

## 3. The batch API

```
POST /stoachain/batch                      body: {chainId?}        -> 201 {batchId, chainId}
POST /stoachain/batch/<batchId>/append     body: {cmds, referenceTags?} -> 200 {accepted}
POST /stoachain/batch/<batchId>/finalize   body: {totalExpected}   -> 200 {ok, total}
GET  /stoachain/batch/<batchId>                                    -> 200 {status}
```

Status shape:

```json
{
  "batchId": "...", "chainId": 0, "total": 4237, "finalized": true,
  "queued": 120, "placed": 48, "mined": 4069,
  "expiredUndelivered": [{ "index": 17, "referenceTag": "elite-split-acct-X" }]
}
```

Once finalized, Pythia owns delivery: it drip-feeds transactions onto whichever fleet nodes
have mempool headroom, retries on a different node when one goes dead or stalls, and keeps
each signed command on disk until that transaction is mined.

## 4. BREAKING: chunk your appends — there is a 1 MB body limit

`append` is capped at **1 MB per request** (`MAX_RELAY_BODY_BYTES`). At ~400–500 bytes per
signed command that is roughly 2,000 commands; **use ~1,000 per call** for headroom.

Do not try to send everything in one request even if it would fit. One dropped connection
costs you the whole submission. Call `append` as many times as you need against the same
`batchId`, then `finalize` once with the true total — Pythia cross-checks it and rejects a
mismatch, which is your guard against a silently lost chunk.

## 5. BREAKING: `referenceTags` must be strings

A reference tag is an opaque string Pythia stores and echoes back; it never interprets it.
Use it to map a failure back to your own domain object — `"elite-split-acct-X-2026-12-25"`
beats a bare transaction hash you then have to hunt for.

- `referenceTags`, when present, must be the **same length** as `cmds`
- each element must be a **string**, or `null`/`undefined` to leave that one untagged
- partial tagging is fine: `["ref-a", null, "ref-c"]`
- anything else — an object, a boolean, a **number** — now returns
  `400 {"code":"pythia_validation", ...}`

Before v3.3.15 an object or boolean caused an opaque **500**, and a number was accepted
silently and stored as a number. If you were passing numeric IDs, convert them with
`String(id)`.

## 6. TTL: size it to the batch, and know the hard ceiling

TTL and `creationTime` are inside the signed payload. Pythia cannot read around them,
extend them, or fix them.

- **The chain's hard maximum TTL is 172,800 seconds (2 days).** Chainweb rejects anything
  larger at admission — verified in chainweb-node's own source, both Pact 4 and Pact 5.
- A transaction that sits in Pythia's backlog past its TTL can never be mined. Pythia marks
  it `expired-undelivered` and never wastes a mempool slot on it.
- So **a batch's TTL must cover the time the whole batch takes to drain**, not the time a
  single transaction takes. A default 10-minute TTL on a 5,000-item batch will strand most
  of it.

## 7. An expired transaction must be REBUILT, not resent

This is the part most likely to be got wrong. `creationTime` and `ttl` are covered by the
signature, so there is no such thing as "resend it with more time". Every recovery is a
**brand-new** transaction: new creation time, new TTL, new hash, re-signed.

When `expiredUndelivered` is non-empty, for each entry: look up your own object by its
`referenceTag`, build a fresh transaction, sign it, and submit it in a **new** batch.
Pythia cannot do this — it holds no signing keys, by design.

## 8. Poll the batch, not the keys

For anything batch-sized, poll `GET /stoachain/batch/<batchId>` instead of tracking
thousands of individual request keys through `/stoachain/poll`. One call gives you the whole
picture. `/stoachain/poll` still works per-key and is not going away.

A batch is done when `queued == 0 && placed == 0`; `mined + expiredUndelivered.length`
should then equal `total`.

## 9. Throughput reality — please design around this

Be aware of the current ceiling before you promise a user anything:

- A node's mempool holds **10,000 pending transactions** per chain (a hard chainweb count,
  not a byte size). Everything in `ouronet-ns` is on chain 0, so fleet capacity is
  10,000 × nodes at any instant. Pythia's filler tops nodes up as they mine.
- **Pythia's filler currently issues one HTTP request per transaction, sequentially**, on a
  15-second cycle. This is the real throughput limit today — not storage, not mempool
  space. Batching those requests is a known, scoped piece of future work.

Practically: a few thousand transactions will drain steadily. Tens of thousands will take
materially longer than you might assume, so set TTLs generously (§6) and show users batch
progress from §3 rather than implying instant settlement.

## 10. Your checklist

1. Add `x-pythia-key` to broadcast and all batch calls, including the status `GET`.
2. Route by size: `send` / `broadcast` / batch (§2).
3. Chunk appends at ~1,000 commands; `finalize` with the true total.
4. Convert reference tags to strings (`String(id)`).
5. Size TTL to expected drain time, never above 2 days.
6. Handle `expiredUndelivered` by rebuilding and re-signing — never by resending.
7. Poll the batch, not per-key.
8. Surface batch progress in the UI for anything large.

## Open question back to you

What is your realistic worst-case burst — the largest number of transactions one user
action can produce today, and your expected daily total? That number decides how urgently
the fleet needs to grow and how hard we push on §9. Please reply with a figure.
