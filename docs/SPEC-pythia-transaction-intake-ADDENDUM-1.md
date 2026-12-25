ADDENDUM 1 TO: PYTHIA TRANSACTION INTAKE — VERIFICATION SPECIFICATION (v3.3.16; still accurate at v3.3.17)
Subject: choosing a lane, and sequential/dependent transactions
Supersedes nothing. Read alongside §4, §5 and §8 of the main spec
(docs/SPEC-pythia-transaction-intake.md).

--------------------------------------------------------------------------------
A. THE LANE YOU PICK DECIDES HOW MUCH OF THE FLEET YOU GET
--------------------------------------------------------------------------------
This is the single most important thing in the main spec and it was stated too
softly there. Pythia NEVER escalates automatically based on how many
transactions you send. The endpoint you call IS the choice of fleet width.

  POST /stoachain/send       -> Upload Pool ONLY, one node at a time, failover
  POST /stoachain/broadcast  -> Upload Pool + Observation Pool, in parallel
  batch (after finalize)     -> Upload Pool + Observation Pool, drip-fed

  Source: broadcast/targets.ts resolveBroadcastTargets() returns
          [...enabled upload senders, ...usable hub slots].
          routes/send.ts: "sends NEVER touch the hub-fed read (Observation)
          pool" — and it returns 503 rather than falling back, on purpose.

  In the current fleet that is 2 targets for send versus 9 for broadcast/batch.

  CONSEQUENCE: a loop of 10,000 `send` calls queues all 10,000 onto 2 nodes
  while 7 sit idle. It is the slowest possible way to deliver volume. If your
  sender has a "just call send in a loop" path, that is the bug to fix first.

--------------------------------------------------------------------------------
B. BROADCAST vs BATCH — NOT THE SAME MECHANISM AT DIFFERENT SIZES
--------------------------------------------------------------------------------
                      broadcast                     batch
  call shape          one request, all cmds         create -> append xN -> finalize
  timing              SYNCHRONOUS, returns when     ASYNCHRONOUS, drains over
                      every shard has answered      minutes/hours
  you receive         requestKeys immediately,      only {accepted}; keys are
                      index-aligned to your cmds    NEVER returned to you
  durability          NONE — fire and forget        CUSTODY — on disk, survives
                                                    restart, retried until mined
  node failure        null in that slot; YOUR       Pythia re-offers it to a
                      job to retry                  different node automatically
  mempool headroom    ignored, pushes at once       respected, reads only what
                                                    the fleet can currently take
  practical ceiling   1 MB body AND whatever the    unbounded; chunk the appends
                      fleet can absorb RIGHT NOW

  Why >50 goes to batch: broadcast pushes everything into the fleet instantly.
  That only works while headroom exists. 10,000 transactions cannot be pushed at
  once at all — they must be fed in as nodes mine, which is what batch is.

  Use broadcast when you want the request keys back in the same call and you are
  willing to own retries. Use batch when you want Pythia to own delivery.

--------------------------------------------------------------------------------
C. SEQUENTIAL / DEPENDENT TRANSACTIONS — READ THIS BEFORE WRITING THE LOOP
--------------------------------------------------------------------------------
First decide which of these you actually have. They have OPPOSITE answers.

C.1 INDEPENDENT transactions that merely happen to be produced in sequence
    (e.g. 400 elite-split payouts, 650 cronoton legs).
    -> Do NOT loop `send`. Use broadcast (<=50) or batch (>50).
    -> Order of execution does not matter to you, so let Pythia parallelise.

C.2 DEPENDENT transactions, where tx B reads or relies on state tx A wrote.
    -> A send loop is NOT sufficient, and neither is batch.

    Pact has no account nonce. Mining order is NOT submission order. Submitting
    A and then B guarantees only that Pythia offered A first; both sit in
    mempools and the chain may mine B before A, or mine them in different
    blocks out of order.

    Pythia's batch preserves SUBMISSION order (FIFO by sequence) and makes NO
    mining-order guarantee. Broadcast makes neither — it deliberately fans
    across different nodes in parallel.

    The only correct pattern for a true dependency chain:

        submit A  ->  poll until A is MINED  ->  build and sign B  ->  submit B

    Note "build and sign B" comes AFTER A mines. If B was signed earlier it is
    also burning its own TTL while it waits (main spec §7), so a long chain of
    pre-signed dependent transactions will strand.

    No Pythia lane serialises for you. If you need this, it belongs in your
    orchestration layer, not in the transport.

C.3 Mixed workload
    Split it. Put the independent bulk in a batch and run the dependency chain
    separately with the poll-then-send pattern. Do not force the whole workload
    into the slowest shape because part of it is ordered.

--------------------------------------------------------------------------------
D. DECISION TABLE
--------------------------------------------------------------------------------
  1 transaction                              -> send
  2..50, independent, want keys now          -> broadcast
  2..50, independent, want Pythia to retry   -> batch
  >50, independent                           -> batch
  any count, DEPENDENT on each other         -> send + poll-until-mined, one at
                                                a time, signing each only after
                                                the previous one mines
  mixed                                      -> split (C.3)

--------------------------------------------------------------------------------
E. ADDITIONS TO THE MAIN SPEC'S VERIFICATION CHECKLIST (§11)
--------------------------------------------------------------------------------
  [ ] There is NO code path that loops `send` for bulk volume.
  [ ] Your code classifies a workload as independent vs dependent BEFORE
      choosing a lane, and that classification is explicit, not implied.
  [ ] For any dependency chain, the next transaction is SIGNED only after the
      previous one is confirmed mined — not pre-signed at the start of the run.
  [ ] You do not rely on batch FIFO for execution order. FIFO is submission
      order only.
  [ ] For broadcast you own the retry of any null requestKey; for batch you do
      not retry at all, you read the batch status.
