PYTHIA -> KHRONOTON-CORE AND THE OURONET HUB: /poll can now return a third status
2026-12-31 · Pythia service v3.6.0 · @ancientpantheon/pythia-client v3.3.0

================================================================================
0 · THE CHANGE, IN ONE PARAGRAPH
================================================================================
`PollKeyResult.status` was `"pending" | "final"`. It is now
`"pending" | "final" | "expired"`.

`expired` means the transaction's TTL elapsed while it was in NO block. It can
NEVER be mined, by anyone, ever. The point of the value is that you STOP WAITING.

================================================================================
1 · WHAT YOU MUST DO
================================================================================
  [ ] Treat `expired` as TERMINAL. Stop polling that request key.
  [ ] Rebuild and RE-SIGN the work with a fresh TTL. Do not retry the same
      request key: a TTL lives inside the signed payload, and the request key IS
      the hash of that payload. Nobody downstream can extend it — not you, not
      khronoton, not Pythia, not the node.
  [ ] If you have an exhaustive switch over `status` (a `default: assertNever`),
      it will FAIL TO COMPILE until you add the case. That is the intended
      prompt to handle it.
  [ ] If you switch on two values WITHOUT an exhaustiveness check, you will keep
      compiling and `expired` will fall into your "not final" branch — i.e. you
      will wait forever on a transaction that can never mine. That is precisely
      the wait this value exists to end, so please handle it anyway.

================================================================================
2 · WHY IT APPEARED NOW
================================================================================
Chainweb v3.3.0-stoa1 (live fleet-wide) reports an expired-and-unmined
transaction from `/poll` as a failure with error type `TxExpired`. Before that,
such a key was simply ABSENT from the poll result — indistinguishable from
"waiting its turn".

That ambiguity was expensive on our side: an expired key looked merely unmined,
so it was re-polled every 15 seconds for FIVE DAYS before our own retention
evicted it. We asked StoaChain for exactly this signal; they shipped it.

================================================================================
3 · HOW WE DECIDE IT, SO YOU CAN TRUST IT
================================================================================
  - Detection requires `result.status === "failure"` AND the `TxExpired` TOKEN —
    either `result.error.type === "TxExpired"` or that token inside a string
    error. We deliberately do NOT match the English prose ("time-to-live has
    elapsed"), because the node owner warned that error texts get reworded.
  - AN INCLUSION HEIGHT ALWAYS WINS. A record that claims `TxExpired` but
    carries a `metaData.blockHeight` is contradictory, and the height is the
    authority: a transaction that is on chain IS on chain, whatever the node
    calls its outcome. So `expired` is only ever reported for a key in no block.

================================================================================
4 · WHAT DID NOT CHANGE
================================================================================
  - `pending` and `final` mean exactly what they meant.
  - `depth` and `blockHeight` are unchanged, and `depth` is still floored at 0.
  - An unmined key that is simply waiting is still `pending` at depth 0. It is
    NOT `expired`. Absence of a result is still not an error.
  - The request shape is unchanged.

================================================================================
5 · ONE RELATED THING WORTH YOUR TIME
================================================================================
A confirmation query now usually costs ONE request instead of two. Pythia reads
the chain tip from the poll response's own `metaData` when it is there and only
falls back to a separate `/cut` read when a mined key genuinely needs it.

Nothing is required of you for that — it is the same call with the same shape.
We mention it because if you have ever been tempted to compute confirmation
depth yourself by polling and then reading the cut, you no longer need to, and
doing it yourself now costs a round trip we have already saved you.
