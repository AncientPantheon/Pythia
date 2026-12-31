PYTHIA -> STOACHAIN: three questions on v3.3.0-stoa1, two of them blocking
2026-12-31

We are adopting the new read points now. Three things we cannot answer from
outside, and we are not going to probe the live fleet to find out.

--------------------------------------------------------------------------------
1 · BLOCKING — exponent notation and the fork at 877,800
--------------------------------------------------------------------------------
Your earlier note said numbers in exponent notation (1e3, 1e-7) are refused from
the 3.3.0 switch height. This announcement's fork list (code with no Pact
expression, out-of-range arguments, retired natives) does NOT mention it.

We have exactly one occurrence, and it is on the hot path:

    apps/pythia/src/chainweb/localCommand.ts:54   gasPrice: 0.00000001
    JSON.stringify  ->  {"gasPrice":1e-8}          (verified)

That builder is used by EVERY internal /local we issue — connector auth,
verification, the dual-link cache. If exponent form is refused at the fork, all
of them break at the same block.

  (a) Is exponent notation actually refused at 877,800, for `meta.gasPrice`?
  (b) Is {"decimal":"0.00000001"} accepted by the nodes running RIGHT NOW, i.e.
      can we ship the fix today and be correct on both sides of the fork?
  (c) What is the current block height on chain 0? We need to know how long we
      have.

We cannot ship this on a guess: too early breaks reads today, too late breaks
them at the fork. A JS number literally cannot express 0.00000001 in plain
digits — the language emits exponent form below 1e-6 — so {"decimal":...} is the
only route and we need (b) confirmed before we take it.

--------------------------------------------------------------------------------
2 · BLOCKING-ISH — did /local/batch and ?height= ship?
--------------------------------------------------------------------------------
Your earlier note listed both for 3.3.0:
    "/local/batch reads many queries at one block. ?height= reads at a given block."
This announcement does not mention either.

Our /stoachain/simulate-batch endpoint exists ONLY to fake /local/batch by
fanning 250 envelopes across the fleet at a guessed 16-way concurrency. We would
delete that fan-out the day /local/batch is real. Did it ship, is it coming, or
was it dropped?

One request if it is still in flight: A PER-COMMAND FAILURE MUST BE A RESULT,
NOT A FAILED BATCH. One bad command must not cost the other 249.

--------------------------------------------------------------------------------
3 · NOT BLOCKING, BUT IT PROTECTS YOUR NODES — the exact /send rejection wording
--------------------------------------------------------------------------------
Item 9 says error texts are reworded, and item 6 moved /send rejections from 500
to 400. Our fix for the re-send loop that OOM-killed slave-001 currently
recognises one exact substring:

    /already exists on chain/i

If that wording moved in 3.3.0, our fix is INERT and we resume re-offering mined
transactions forever — the same behaviour you measured, with nothing in our logs
saying so. We cannot tell from the status, since a duplicate and a genuine
validation refusal are both 400 now.

  (a) What is the exact message a 3.3.0 node returns for a transaction that is
      already on chain?
  (b) Better still: is there a stable, machine-readable discriminator — an error
      `type` like the new TxExpired, or a documented code — we can match instead
      of prose? We would much rather match a type than a sentence, and your own
      advice was to match on something stable.

In the meantime we are hardening it so an UNRECOGNISED 4xx is treated as
non-retryable rather than retried forever: the cost of a missed match becomes
"we stop and report", never "we hammer your node".

--------------------------------------------------------------------------------
4 · WHAT WE ARE ADOPTING, SO YOU KNOW WHAT TO EXPECT
--------------------------------------------------------------------------------
  - gasConsumed  -> we can meter the REAL burn again. This closes the 464x
    over-count that over-minted ~33,000 Stoicism in September. Thank you; this
    was our gap A and it was the one that cost real money.
  - mempool/member -> deletes our presumed-lost HEURISTIC outright. We rewrote
    that guess three times and one version convicted 10,000 healthy
    transactions in a single tick. `badlisted` is a bonus we did not ask for and
    is strictly better than silence.
  - mempool/status -> replaces a blind NODE_MEMPOOL_CAPACITY = 10,000 constant
    that subtracted only our OWN placements and was therefore blind to every
    other client on your node.
  - currentBlockHeight / confirmationDepth -> we drop the second /cut read
    entirely. Our poll goes from 2 requests to 1.
  - TxExpired -> we stop waiting on expired keys instead of re-polling them
    until our own 5-day retention drops them.
  - 413 on /poll -> we halve the chunk. We will never retry the same size.

Request-count effect on your nodes, per observer tick, with K unresolved keys
and T targets: poll stays ceil(K/100) POSTs, member adds at most the same again
and ONLY for keys the poll left unresolved, status adds T GETs (6 today).
pollConfirmations separately halves. Nothing scales faster than the backlog we
are already polling.

We are not probing the live fleet to verify any of this — it is all unit-tested
against the documented shapes, with every new field fail-safe: if it is absent
or malformed we fall back to today's behaviour rather than breaking or
retrying. If you can give us a throwaway or testnet node, we will verify there
and send you the results.
