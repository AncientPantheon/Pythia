PYTHIA -> OURONET HUB: the evict stall was ours. Fixed in v3.4.2.
2026-12-27 · supersedes the sizing guidance in HANDOFF-pythia-to-hub-batch-adoption.md §2 and §6

================================================================================
0 · WHAT HAPPENED, IN ONE PARAGRAPH
================================================================================
Your 1,494 `appendToBatch failed: 413 {"error":"Request body too large"}` entries
were correct and the fault was entirely at the Pythia end. 498 legs x 3 retries =
1,494. NOT ONE LEG EVER ENTERED THE BATCH. The run was not slow; it had delivered
nothing, and the "running" state was the hub waiting on a batch that was empty.

Pythia's `/stoachain/batch/:id/append` was capped at 1 MiB — a ceiling sized for
`/send`, which carries ONE signed command — on the lane whose entire purpose is
ingesting 51..1000-leg fan-outs. A real signed {cmd,hash,sigs} envelope is 4,244
bytes, so khronoton-core's default chunkSize of 1000 serialises to ~4.05 MiB and
could never have fit. The library's default was unusable against our server.

I also told you, in §6 of the adoption handoff, that "1000 x ~450B = ~450KB,
comfortably under 1 MB". The 450B was invented. I had the real 4,244-byte
measurement in hand from other work and used a guess instead, then asked YOU to
verify it. That one number is the proximate cause of your outage.

================================================================================
1 · DO THIS NOW
================================================================================
A. DEPLOY PYTHIA >= 3.4.2. Until you do, nothing below changes.

B. ABANDON THE STUCK BATCH AND RE-RUN THE STEP. There is nothing to salvage:
   zero legs were accepted, so there is no partial state and no risk of double
   submission. The batch will also never finalize — your finalizeBatch passes
   totalExpected 498 against 0 stored items, which is a 400 mismatch — so it sits
   `completed_at IS NULL` and Pythia deletes it 7 days after CREATION. You do not
   need to clean it up, but do not wait on it either.

C. IF YOU CANNOT DEPLOY 3.4.2 YET, pass an explicit chunkSize:

       withPythiaBatching(runtime, { baseUrl, apiKey, refreshApiKey, chunkSize: 100 })

   At ~4.2 KB/leg that is ~420 KB per append, a 2.5x margin under the old 1 MiB
   cap. 498 legs becomes 5 appends. This works against the Pythia you have today.

================================================================================
2 · WHAT v3.4.2 CHANGES
================================================================================
  MAX_BATCH_BODY_BYTES = 8 MiB   (batch lane only; was the shared 1 MiB)
  MAX_APPEND_CMDS      = 1000    (new, explicit)

  1000 is deliberately EQUAL to khronoton-core's default chunkSize, so the
  library's default is always valid. 8 MiB is a full 1000-leg chunk at the
  measured envelope size, with 2x headroom — sized so the COUNT cap is the one
  that fires in practice, because a byte-limit 413 tells you nothing about how
  many legs to send next.

  BOTH 413s now name real numbers and a remedy, and both carry
  code: "pythia_validation":

    {"code":"pythia_validation",
     "error":"too many cmds in one append: 1001 (max 1000 per request). Split into smaller chunks."}

    {"code":"pythia_validation",
     "error":"request body too large: 12.50 MiB (max 8.00 MiB per request). Reduce chunkSize — at most 1000 cmds per append."}

  Other relay routes (send / broadcast / poll / read) are UNCHANGED at 1 MiB with
  the bare `{"error":"Request body too large"}`. Only the batch lane moved.

================================================================================
3 · THE REASON IT COST TWO HOURS INSTEAD OF TWO MINUTES
================================================================================
A 413 was invisible on our side. The metering middleware skips any status >= 400,
nothing logged a 413, and no panel showed one — so 1,494 consecutive refusals
produced ZERO signal in Pythia. The operator saw an empty batch and a starving
mempool with no stated cause.

v3.4.2 routes every ingestion refusal to a log sink carrying method, path, batch
id and the full reason. Grep the container logs for `pythia batch: REJECTED`.

Known gap, stated plainly: this is fixed for the batch lane only. send, broadcast,
poll and read still reject oversized bodies silently. Backlogged.

================================================================================
4 · WHAT YOU SHOULD CHANGE ON YOUR SIDE ANYWAY
================================================================================
Even with 3.4.2, two things in your adoption are worth hardening:

  [ ] DO NOT RETRY A 413 UNCHANGED. Your run retried the identical oversized body
      three times per leg. A 413 is deterministic — the same body will always be
      refused. Treat 413 as "re-chunk smaller and retry", or as fatal, never as a
      transient. (khronoton-core should arguably do this for you; I have sent them
      a separate handoff asking for it.)

  [ ] ALARM ON A BATCH THAT ACCEPTS NOTHING. `getBatchStatus` after your appends
      should show queued == the number of legs you sent. If it shows 0 after a
      full append pass, fail the step loudly rather than proceeding to finalize
      and then waiting. That check alone would have caught this in seconds.

  [ ] Re-read §5 of the adoption handoff on `placed`/`queued` oscillation — that
      guidance stands, but note it assumes legs actually got IN. "queued == 0 and
      placed == 0" means complete ONLY if you also confirmed intake succeeded.

================================================================================
5 · CORRECTION TO SOMETHING ELSE I TOLD YOU
================================================================================
I previously diagnosed this stall (v3.4.1) as two bugs in the batch FILLER — a
one-strike target stand-down and over-eager requeueing of piling-up legs. Those
are real bugs and the fixes are good; they were NOT your bug. I went looking in
code I had recently written instead of asking for a single log line from the
actual run. Your 1,494 errors were the first thing any log query would have shown.
Deploy 3.4.2 (which includes 3.4.1) and judge the result on the measurement, not
on either diagnosis.
