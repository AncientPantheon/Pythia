# Handoff: Pythia's guaranteed batch delivery — what OuronetUI and Khronoton must change

**To:** OuronetUI, Khronoton Core maintainers.
**From:** Pythia agent.
**Design:** `docs/work/guaranteed-batch-delivery/design.md` (Pythia repo) — read that
for the server-side mechanics; this doc is the consumer-facing contract: what you call,
what you get back, and what you now have to do differently when you build a batch.

---

## Why this exists

Elite-split traffic and cronoton-driven dispersals are growing toward thousands of
transactions a day, with individual batches running into the hundreds or thousands at
once — and that's expected to keep growing. Pythia's old `send()`/`broadcast()` were
fire-and-forget: hand over the transactions, get one response, and from that point
Pythia no longer has a copy of what you sent. If a node died mid-flight, the
transaction was just gone, and you'd only find out by noticing it never confirmed.

**Pythia now takes real custody of a batch.** Once you've finalized it, every
transaction in it is Pythia's responsibility until it's either mined or provably dead
(TTL expired before a slot was ever found) — including moving it to a different node
if the one it landed on goes down. This is a new, separate API from `send()`/
`broadcast()` — those still work exactly as before for small, one-shot submissions.

## The new flow

```
1. POST /stoachain/batch
   → { batchId }

2. POST /stoachain/batch/<batchId>/append     (call this as many times as you need)
   body: { cmds: [...signed commands...], referenceTags?: [...matching strings...] }
   → { accepted: <count> }

3. POST /stoachain/batch/<batchId>/finalize
   body: { totalExpected: <N> }               // Pythia cross-checks this against what it actually received
   → { ok: true, total: N }

4. GET /stoachain/batch/<batchId>              (poll this instead of /stoachain/poll per-key)
   → {
       total, queued, placed, mined,
       expiredUndelivered: [
         { index: 4237, referenceTag: "elite-split-acct-X-2026-12-25" }
       ]
     }
```

**Every call above requires your connector API key** in the `x-pythia-key` header, exactly
like `/stoachain/send` already does — including the `GET` status poll. These lanes relay
your signed commands to the node fleet (and, for batch, hold them in durable custody), so
they sit behind the same connector gate as `send`. A request with no key gets
`401 {"error":"a valid connector API key is required"}`; one with an unknown or expired key
gets `401 {"error":"invalid or expired connector key"}` — the same string the client SDK's
existing 401 self-heal already matches, so a refreshable key source re-mints and retries on
its own. (`/stoachain/read` remains the one keyless public lane; nothing there changed.)

**Do not build one giant request.** Sending a million signed commands in a single
`append` call risks the whole transfer failing on one dropped connection. Chunk it —
a few thousand commands per `append` call is reasonable — and if your own client SDK
doesn't do this chunking for you transparently yet, that's a change you need to make:
from your code's point of view it should still feel like "hand Pythia everything and
walk away," with the chunking happening underneath, not something every call site has
to think about.

## What you must change on your side

### 1. Set a real TTL on every transaction in a big batch

This is the one you cannot get wrong, because Pythia cannot fix it after the fact: TTL
and `creationTime` are baked into the signed transaction before it's hashed and signed.
Pythia can't extend a TTL, can't resubmit an expired transaction, and can't silently
"fix" anything — once it's signed, that window is permanent.

- **The chain enforces a hard ceiling: TTL cannot exceed 2 days** (`defaultMaxTTLSeconds`,
  enforced identically whether the chain is running Pact4 or Pact5 — a transaction
  asking for longer is rejected outright at admission, not silently capped). You
  cannot set a longer TTL than this; don't try.
- **Your batch's real deadline is however long the fleet takes to drain it, not an
  instant.** A node's mempool holds at most 10,000 pending transactions at a time
  (verified against chainweb-node's own source — this is a pure count, not a byte
  limit), and it only drains as fast as blocks get mined. If your batch is big enough
  that draining it realistically takes longer than the TTL you gave it, part of it
  **will** expire before Pythia ever gets a chance to submit it — not because anything
  failed, just because the window wasn't wide enough for how slowly a big batch
  actually moves.
- **Practical guidance: size your TTL to your batch, not to habit.** A single
  transaction can keep using whatever short TTL you use today. A batch of hundreds or
  thousands should use something closer to the maximum (2 days) unless you have a
  specific reason to need it to fail faster. We don't yet have a measured number for
  "how many transactions per hour this fleet can actually drain" — until we do, err
  generous.

### 2. Attach a reference tag to every transaction in a batch, if you want to find failures later

Pythia is keyless and never decodes what a transaction actually does — it has no idea
"this one was an elite-split payment to account X." If you don't tag your transactions,
the only way to know which of your original intents failed is to track every index and
hash yourself. Pass `referenceTags` alongside `cmds` in each `append` call (same order,
same length) — any string you want, Pythia just stores and echoes it back. When
`GET /stoachain/batch/<id>` reports an `expired-undelivered` item, you get your own tag
back, not just an index into an array you've long since lost track of.

### 3. Handle `expired-undelivered` by building a brand-new transaction, not resending the old one

If an item shows up as `expired-undelivered`: that specific signed transaction is dead
and resubmitting the exact same bytes will fail again (same expired `creationTime`/TTL,
same hash). You have to construct a **new** transaction representing the same intent —
new `creationTime`, new TTL, re-signed — and submit it as part of a new batch (or an
append to a still-open one, if you're handling failures incrementally). This is on you;
Pythia will tell you *which* items died and *why*, never attempt to fix one itself.

### 4. Poll the batch, not individual keys, for big batches

`POST /stoachain/poll` still works per-key and isn't going anywhere, but for a batch
with thousands of items, polling `GET /stoachain/batch/<id>` once gives you the whole
picture (`queued`/`placed`/`mined`/`expired-undelivered` counts) instead of needing to
track and poll every individual request key yourself.

## What stays exactly the same

- `send()` and `broadcast()` are untouched — use them exactly as before for anything
  small enough to not need durable custody.
- Pythia still signs nothing, ever. Every transaction you hand it — in a batch or not —
  must already be fully signed by you before it reaches Pythia.
- Request keys still work the same way; `/stoachain/poll` is still valid for anything
  you'd rather check one at a time.

## Open question back to you

We don't have a real number yet for this fleet's sustained chain-0 throughput (how many
transactions per hour it can actually mine across however many nodes are in the Upload
Pool + Observation Pool right now). Until that's measured, treat "how big can one batch
practically be" as unknown rather than unlimited — the mechanism has no hard ceiling,
but reality does. If you have a concrete near-term number in mind (e.g. "we expect
10,000/day" vs "we expect 200,000/day"), tell us — it changes how urgently the fleet
itself needs to grow before this is safe to lean on hard.
