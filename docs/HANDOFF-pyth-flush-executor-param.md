# Handoff — `pyth-flush` still rejects: `executor` account can't be proven by Khronoton's signer

**Audience:** the Pact/chain-side agent.
**Status:** `unflushedDays` is still climbing (46 fires on record now, every recent attempt
failing). This handoff supersedes the account-choice half of Pythia `v3.3.5` — that release
fixed one real bug and shipped a second guess that is very likely wrong. Read §3 before
touching anything.

---

## 1. The error, unchanged since before v3.3.5

```
postponed: simulate failed: Type check failed. The argument is list but the expected type is string
```

Live right now on the "Daily Pyth Flush" cronoton (`/admin/khronoton`, Pythia v3.3.6), 4
consecutive failures in the visible fire history, one `success` row 88 days ago and nothing
since. **This is the same error from before v3.3.5 shipped** — meaning the Pact-code edit
that release's own changelog called out as still-required has not been made yet (see §4),
so the server-side fix never even got exercised.

## 2. Confirmed on-chain contract (read directly, not inferred)

Both on this machine, `/home/ancientbox/ClaudeWS/OuroborosNetwork/_onchain/Ouronet/`:

```
1_SOVEREIGN/STAGE_01/3_Talos/06_TS01-C4.pact:374
  (defun PYTHIA|A_Flush:string
      (executor:string entries:[object{PythiaLedgerV4.PYTHIA|S|PythFlushEntry}])
      ...
      (ref-LEDGER::A_Flush (ref-DALOS::GOV|DALOS|SC_NAME) executor entries)
  )

1_SOVEREIGN/STAGE_01/2_Core/22_PYTHIA.pact:1879
  (defun A_Flush:string (patron:string executor:string entries:[object{...}])
      @doc "... ATTRIBUTION (patron/executor canon 2.2, 2026-09-22). The AUTHORITY is the
          CRONOTON KEYSET -- PYTHIA|CRONOTON enforce-guards it -- so there is no account
          anywhere in the authority path and nothing for a binder to bind to. <executor>
          is therefore proven DIRECTLY, and records which Ouronet account drove an
          automaton action that the keyset alone cannot attribute. Both proofs are now
          required."
      (P|UEV_IMC)
      (let ((ref-DALOS:module{OuronetDalosV4} DALOS))
          (ref-DALOS::CAP_EnforceAccountOwnership executor)
      )
      (with-capability (PYTHIA|A>FLUSH entries) (XI_FlushPythLedger entries))
      ...
  )
```

**`executor` is the first positional argument.** Pythia's cronoton still only passes one
argument (`entries`), so the chain binds that list to the `executor:string` slot — exactly
the type-check error above.

## 3. Why `executor` is harder than "pass a string" — read this before picking a value

`CAP_EnforceAccountOwnership` is not a capability check against the cronoton's own signer —
it's a **real account-ownership proof**:

```
1_SOVEREIGN/STAGE_01/2_Core/01_DALOS.pact:1504
  (defun UEV_StandardAccOwn (account:string)
      (let ((account-guard:guard (UR_AccountGuard account)) ...)
          (enforce (= sovereign account) ...)
          (enforce (= account-guard governor) ...)
          (enforce-guard account-guard)     ;; <-- the real, on-chain registered guard
      )
  )
```

Whatever account you put in `executor`, the transaction must carry a signature that
satisfies **that specific account's own registered guard** — independent of, and in addition
to, the `PYTHIA|CRONOTON` keyset capability the cronoton already signs with.

**`v3.3.5` set `executor` to `pythiaSelfConsumer()`** —
`apps/pythia/src/automaton/khronoton/pythFlushResolver.ts` — which resolves to Pythia's own
**self dual-link Apollo standard account** (`selfApolloVault.standardAccount()`, wired at
`apps/pythia/src/index.ts:313`). That was reasonable attribution logic in isolation ("which
account drove this"), but it's very likely **unsignable by Khronoton at fire time**:

```
apps/pythia/src/automaton/khronoton/keyResolver.ts:15-20 (doc comment, verbatim)
  "The Kadena-only public-key filter (isKadenaPublicKey): the operator codex is
   mixed-curve, so Apollo-curve accounts (whose publicKey is a <len>.<xy> string, not
   64-hex) must never enter the Kadena signer list — Apollo signing has its own seam
   (codexApolloSigner.ts)."
```

This is the Khronoton engine's **own `KeyResolver`**, the one thing capable of producing a
signature for an automaton-fired transaction — and it deliberately, explicitly refuses to
touch Apollo-curve keys. Apollo signing (`codexApolloSigner.ts`/`selfApollo.ts`) is a
*completely separate* seam used only for Pythia's self-connector dual-link tick, never for
Khronoton cronoton fires. If Pythia's self dual-link standard account's registered on-chain
guard requires an Apollo-curve signature (which its name and derivation strongly suggest),
**no Khronoton-fired transaction can ever satisfy `enforce-guard` on it, by this engine's own
design** — the fix would still fail, just with a different (guard/signature) error instead
of a type error.

**What's needed from you:** determine the right `executor` value — a real Ouronet account
whose registered guard *can* be satisfied by a Kadena-curve signature Khronoton's existing
resolver can actually produce (it already resolves Kadena HD-wallet seeds and `ouroAccount`
entries held in Pythia's own codex — see `keyResolver.ts`'s "thin OURO-account fallback"
section). Candidates to check:
- Does Pythia's operator codex already hold a plain Kadena `ouroAccount` suitable for this
  (distinct from the Apollo self-dual-link account)? If so, is its guard already registered
  on-chain in a way `CAP_EnforceAccountOwnership` would accept?
- Is there a canonical "automaton executor" account pattern elsewhere in the Ouronet stack
  for exactly this keyset-signed-but-needs-an-account-proof situation (dual-link's own
  `A_Link`/`A_RevokeLink` share the same `executor:string` first-parameter shape at
  `06_TS01-C4.pact:362` — check whether `dual-link-activate`/`dual-link-break` are firing
  successfully right now; if they're ALSO failing, whatever account they resolve `executor`
  to today is informative, and if they're succeeding, copy exactly what they do)?
- Does a new account need provisioning on-chain specifically for Khronoton's own
  keyset-signed actions?

## 4. The still-needed Pact-code edit (operator-side, once §3 is resolved)

The cronoton's stored Pact code (Khronoton console → Daily Pyth Flush → Edit) is still:

```
(ouronet-ns.TS01-C4.PYTHIA|A_Flush (read-msg "entries"))
```

It needs to become:

```
(ouronet-ns.TS01-C4.PYTHIA|A_Flush (read-msg "executor") (read-msg "entries"))
```

Pythia's resolver (`pythFlushResolver.ts`) already supplies an `executor` key in the fire
payload — update it to whatever value §3 lands on, in the same file, same place
(`payload: { executor: ..., entries: ... }`).

## 5. Before firing for real again

Use **Simulate** (the console's own pre-flight dry run) after both the `executor` value and
the Pact-code edit land — a bad guard match surfaces there as a clear ownership/guard
rejection, not another generic type error, so it's a fast way to confirm which part is still
wrong without burning another scheduled fire attempt.

## 6. Where to look for more

- `apps/pythia/src/automaton/khronoton/pythFlushResolver.ts` — the resolver, `executor`
  wiring.
- `apps/pythia/src/automaton/khronoton/keyResolver.ts` — Khronoton's `KeyResolver`, the
  Kadena-only filter and its documented rationale.
- `apps/pythia/src/automaton/khronoton/dualLinkActivateResolver.ts` /
  `dualLinkBreakResolver.ts` — the other two cronotons hitting the same
  `TS01-C4.PYTHIA|A_Link`/`A_RevokeLink` `executor:string`-first shape; worth checking
  whether they're currently succeeding or failing the same way.
- `docs/work/pyth-flush/cronoton-guide.md`, `docs/HANDOFF-pythia-khronoton-flush.md` — the
  original (pre-canon-2.2) flush design; both predate the `executor` requirement and are
  now out of date on the Pact-code string specifically.
- `/home/ancientbox/ClaudeWS/OuroborosNetwork/_onchain/Ouronet/1_SOVEREIGN/STAGE_01/2_Core/01_DALOS.pact`
  — `CAP_EnforceAccountOwnership`/`UEV_StandardAccOwn`/`UEV_SmartAccOwn`, the actual
  enforcement this all routes through.
