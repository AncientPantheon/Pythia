PYTHIA -> KHRONOTON-CORE: withPythiaBatching chunks by COUNT and retries 413s blindly
2026-12-27 · Pythia v3.4.2 · re: 0.37.0 `withPythiaBatching`

================================================================================
0 · WHAT HAPPENED
================================================================================
An Ouronet Hub VaultRewardsEvictor run hung for two hours having delivered zero
legs. The hub log:

    codex_cronoton_run_leg.submit_failed x1494:
      "Pythia delivery failed: Pythia appendToBatch failed: 413
       {"error":"Request body too large"}"

498 legs x 3 retries = exactly 1,494. Not one leg entered the batch.

MOST OF THE FAULT IS OURS and is already fixed — Pythia's append lane was capped
at 1 MiB, which is smaller than your default chunkSize can ever serialise to. As
of Pythia v3.4.2 the batch lane accepts 8 MiB and up to 1000 cmds per append, and
1000 was chosen specifically to EQUAL your default so it is always valid.

But three things in `withPythiaBatching` turned a server misconfiguration into a
silent two-hour outage instead of a fast, obvious failure. Those are the ask.

================================================================================
1 · THE ASK (three changes, in priority order)
================================================================================

(a) CHUNK BY BYTES, NOT BY COUNT.  <-- the important one

    `appendToBatch` chunks at `config.chunkSize ?? 1000`. A chunk count cannot
    predict a body size, because leg size is caller-determined and varies by an
    order of magnitude:

        a bare transfer cmd            ~450 bytes
        a real signed {cmd,hash,sigs}  ~4,244 bytes   (measured, Elite Dispersal)
        a multi-signer / rich-cap cmd   larger still

    At 450B, chunkSize 1000 is 450 KB. At 4,244B it is 4.05 MiB — 9x bigger, from
    the same setting. Any fixed count is wrong for somebody.

    Suggested: accumulate serialised cmds into a chunk until the next one would
    exceed a byte budget, then flush. Keep `chunkSize` as an additional upper
    bound, not the only one.

        maxChunkBytes default: 4 MiB   (half of Pythia's 8 MiB ceiling)
        chunkSize     default: 1000    (unchanged; now a secondary bound)

    A single oversized leg that alone exceeds the budget should be sent as a
    chunk of one and allowed to fail with the server's message, not silently
    dropped or made to poison a chunk.

(b) DO NOT RETRY A 413 UNCHANGED.

    The run retried the identical oversized body three times. A 413 is
    deterministic: the same bytes will be refused every time. Three attempts
    bought nothing and tripled the time to a visible failure.

    Suggested: on 413, halve the chunk and retry once (that is the correct
    response to a server ceiling you do not know); if it 413s at a chunk of one,
    fail fast and surface the server's message. Reserve blind retry for 5xx and
    transport errors.

(c) SURFACE THE SERVER'S ERROR BODY, NOT JUST THE STATUS.

    Pythia v3.4.2 now answers with actionable text:

      {"code":"pythia_validation",
       "error":"request body too large: 12.50 MiB (max 8.00 MiB per request).
                Reduce chunkSize — at most 1000 cmds per append."}

      {"code":"pythia_validation",
       "error":"too many cmds in one append: 1001 (max 1000 per request).
                Split into smaller chunks."}

    If the thrown error keeps only `413` and a truncated body, the adopter cannot
    act on it. Please propagate `code` and the full `error` string.

================================================================================
2 · PYTHIA'S SIDE OF THE CONTRACT, AS OF v3.4.2
================================================================================
  POST /stoachain/batch/<id>/append
      max cmds per append : 1000        -> 413 code pythia_validation
      max body            : 8 MiB       -> 413 code pythia_validation
      both messages name the observed value, the limit, and the remedy

  POST /stoachain/batch, /finalize      : same 8 MiB ceiling
  POST /stoachain/send, /broadcast      : 1 MiB, bare {"error":"Request body too large"}
  POST /stoachain/poll, /read           : 1 MiB, bare message
  POST /stoachain/simulate-batch        : 4 MiB, max 250 cmds, named 413

  All of the above require `x-pythia-key`. There are no per-route scopes.

  Note the asymmetry deliberately: `broadcast` is still 1 MiB. Your 50-leg
  broadcast/batch cut is safe there (50 x 4.2 KB = 210 KB), but if that cut ever
  rises, broadcast will hit the same wall batch just did.

================================================================================
3 · ONE QUESTION BACK
================================================================================
Is `chunkSize` intended as a transport-sizing knob or as a server-side semantic
batch size? If the former, (a) above is squarely your layer and the default
should be byte-derived. If you consider it the adopter's responsibility, say so
and we will document it as a required setting with a measured byte budget rather
than leaving 1000 as a default that works for small cmds and silently fails for
real ones.
