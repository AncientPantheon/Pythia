import type { Context, Next } from "hono";
import { CLASS_BASE, pondus } from "./pondus.js";
import type { PythLedger } from "./ledger.js";
import { OPERATIONAL_PATH } from "../stats/middleware.js";
import { SIMULATE_PATH } from "../stats/operational.js";
import type { ReadConsumerResolver } from "../stats/consumerResolver.js";
import { effectiveKey } from "../connectors/auth/effectiveKey.js";

/** Only the three operational verbs are metered — `/{chain}/{read|send|poll}`. */
const OPERATIONAL = OPERATIONAL_PATH;

/**
 * The gas figure a chainweb `/local` read contributes to metering: the REAL burn the node
 * reports in `gasConsumed`, or — on a node that does not report it — the legacy `gas` field
 * and ONLY when the Pact call SUCCEEDED. 0 for anything else, including a non-Pact shape or
 * a non-JSON body.
 *
 * `meterCeiling` is the most gas this call may be METERED for: the ceiling it declared to the
 * node (`meta.gasLimit` of the cmd that was sent), already capped by whoever calls this at a
 * figure the OPERATOR owns. On a FAILED result `gasConsumed` is believed solely when it is strictly
 * below it; on a SUCCESSFUL one the figure is clamped to it — see "THE CEILING RULE" below.
 * Callers that cannot know the ceiling pass nothing and meter 0, on EITHER branch: a claim we
 * cannot bound is not a measurement.
 *
 * It is deliberately NOT named `declaredGasLimit` any more. A CALLER may raise what we ASK
 * the node for (`routes/read.ts` honours an unbounded body override, and must); nobody but
 * the operator may raise what we are willing to PAY for. The two were one figure, and the
 * node that answers `gasConsumed` receives `meta.gasLimit` inside the very command we send
 * it — so it knew the ceiling exactly, could sit just below it, and a body carrying
 * `gasLimit: 1e18` metered ~474,000,000 pondus for ONE failed read against an honest read's
 * ~10.8, credited to the slot that authored the number.
 *
 * WHY THE SUCCESS GUARD EXISTS (2026-09 over-mint incident):
 *
 * Historically a FAILED Pact `/local` reported the entire gas CEILING as consumed, not the
 * trivial work a resolution error actually costs. Pythia sends `DEFAULT_READ_GAS_LIMIT =
 * 100_000_000`, so a failing read came back `gas: 100000000` where a successful one reports
 * single digits. Since `pondus = classBase + sqrt(gasUsed)/2 + responseBytes/4096`:
 *
 *     success:  10 + sqrt(2)/2        + …  ≈     10.8 pondus
 *     failure:  10 + sqrt(1e8)/2      + …  ≈  5,010.1 pondus     ← 464x, measured live
 *
 * On ~2026-09-23 the `ouronet-ns.PYTHIA` module was redeployed (`URD_*` -> `URH_*`) and four
 * frontend reads started failing. Those are same-origin, so the self key is injected and they
 * meter as KEYED — the path that flows to the hub report and MINTS. Reported pondus jumped
 * ~93x per request (7.3M/day -> 8,563M/day), the Hub over-credited an operator, and ~33,000
 * Stoicism was over-minted on chain before the minter was paused. Beyond that incident it was
 * a standing MINT-FARMING VECTOR: a keyed consumer could issue deliberately-failing reads —
 * free, since `/local` costs no chain gas — and earn 464x an honest read's pondus.
 *
 * WHAT `gasConsumed` CHANGES (chainweb v3.3.0-stoa1, design D3):
 *
 * The node now reports the gas ACTUALLY BURNED in a separate numeric `gasConsumed`, on every
 * result, with or without preflight — exactly the field asked for in
 * `docs/HANDOFF-pythia-to-chainweb-4.0-gaps.md` §A. `gas` keeps its old charged-vs-consumed
 * meaning; `gasConsumed` is the evidence of work. So when it is present we PREFER it, failed
 * results included: an abort that truly burned 5 gas now meters 5, instead of the whole
 * gasLimit (the over-mint) or the blanket 0 of the first mitigation, which was safe but
 * confiscated honest failed work from the operator whose hardware performed it.
 *
 * WHY THE ABSENT-FIELD PATH MUST STAY — DO NOT "SIMPLIFY" IT AWAY:
 *
 * It is the fail-safe required by the design's governing rule. A pre-3.3.0 node, a proxy that
 * strips the field, or any body we have never observed reports only the ceiling-shaped `gas`;
 * if the absent case fell through to reading `gas` unguarded, that single node would re-open
 * the 464x vector and the ~33,000-Stoicism failure mode in full. Absent `gasConsumed` =>
 * today's behaviour, bit for bit. We do not probe the live fleet to find out otherwise.
 *
 * THE CEILING RULE — WHY A FAILED RESULT IS ONLY BELIEVED BELOW ITS gasLimit:
 *
 * `gasConsumed` could itself be the declared ceiling on some node build, and nothing in the
 * response proves otherwise — a stale node that renamed `gas` into `gasConsumed` reports the
 * identical bytes a truthful one does. So on a result that is NOT "success", `gasConsumed` is
 * accepted only when the ceiling for that very call is known and the figure is strictly below
 * it. `gasConsumed >= meterCeiling` on an abort is exactly the pre-3.3.0 bogus signature —
 * "the node charged the whole limit for work it did not do" — which is the shape of the
 * ~33,000 Stoicism over-mint, so it is refused. On the FAILURE branch that is a REJECTION, not
 * a clamp: clamping to the ceiling would be a no-op precisely where the vector lives, while
 * rejecting catches the bogus case and leaves an honest small burn untouched (99 of a declared
 * 100 still meters 99). An UNKNOWN ceiling — undefined, 0 (what `gasLimitsForCmds` returns for
 * a malformed cmd), non-finite or negative — is never read as "trust the node"; it returns 0,
 * today's behaviour.
 *
 * THE SUCCESS BRANCH IS CLAMPED, NOT EXEMPT:
 *
 * A success that spent its whole budget is a real measurement, so it cannot be rejected the way
 * a failure is — but it cannot be believed ABOVE the ceiling either, because burning more than
 * the limit is impossible. Taking the node's figure verbatim made `result.status: "success"` a
 * ONE-FIELD BYPASS of this entire rule: the same `gasConsumed: 1e18` that the failure branch
 * refuses was metered in full. So both branches are bounded by the same figure, by the only two
 * means each admits: the failure refuses, the success clamps. The LEGACY `gas` path is clamped
 * with them — it is the identical bypass reached through the older field name.
 *
 * AN UNKNOWN CEILING IS 0 ON BOTH BRANCHES — AND THE DIRECTION IS DELIBERATE:
 *
 * The two branches once disagreed about what an UNKNOWN ceiling MEANS. The failure branch
 * refused to trust a node it could not bound; the success branch fell through COMPLETELY
 * UNCLAMPED, so `result.status: "success"` plus a missing ceiling re-opened the bypass the clamp
 * had just closed — the very figure the failure branch refuses, metered in full, through
 * `atMostCeiling` and so through the legacy `gas` path with it. The two branches now agree:
 * undefined, NaN (the realistic one — `Number(process.env.X)` on a typo), 0 (what
 * `gasLimitsForCmds` returns for a malformed cmd), negative and Infinity all meter 0.
 *
 * THE DIRECTION, because a future reader WILL be tempted to relax this: under-metering is
 * RECOVERABLE AND VISIBLE — an operator notices being paid less and says so, and the shortfall
 * can be reconstructed from the ledger. Over-metering MINTS REAL MONEY and ALREADY HAS: ~33,000
 * Stoicism, irreversibly on chain. The two errors are not symmetric, so the unknown case is not
 * settled by whichever reading looks fairer to the node; it is settled toward the recoverable
 * one.
 *
 * So: IF A FUTURE READ ROUTE EVER METERS 0, IT FORGOT TO PUBLISH ITS CEILING. Fix the ROUTE —
 * publish `meteredGasCeiling` as `routes/read.ts` does, or pass `min(declared, operatorCeiling)`
 * as `routes/simulateBatch.ts` does. Do NOT relax this guard to make the figure reappear.
 * Both production call sites already supply a ceiling, which is why this is DEFENCE IN DEPTH and
 * why closing it changed no production behaviour: the next read route added is one forgotten line
 * away from reopening the hole, and this makes that omission cost gas instead of minting it.
 *
 * WHY THE BOUND IS THE CALLER'S FIGURE *CAPPED BY THE OPERATOR*, NOT THE CALLER'S FIGURE:
 *
 * The ceiling has to be the one the command actually carried — that is what makes the
 * whole-ceiling signature recognisable — but a figure the CALLER chose is no bound at all when
 * the caller can choose 1e18 and the node answering is handed that figure in the command. The
 * resolution lives in `routes/read.ts`: it still sends the caller's own `gasLimit` to the node
 * (a metering bound must not change what the node executes) and publishes
 * `min(declared, config.readGasLimit)` as `meteredGasCeiling`. Bounded above by an operator's
 * number, the residual exposure is `10 + sqrt(config.readGasLimit)/2` per failed read, which is
 * a figure the operator chose and can lower. It is NOT re-derived here: a second copy of the
 * override-vs-config rule would drift, and resolving it here would mean a synchronous config
 * read per metered response (220 of them on one simulate batch).
 *
 * THE TRADE-OFF, WHICH IS DELIBERATE — DO NOT "FIX" THE UNDER-METERING:
 *
 * A genuine out-of-gas abort legitimately burns the entire limit, so this rule WILL
 * under-meter that case. That is the safe direction and it is chosen knowingly:
 *   - we cannot distinguish "honestly burned the whole ceiling" from "node charged the whole
 *     ceiling" — the two are byte-identical to us;
 *   - under-metering is exactly today's behaviour and harms nobody; over-metering MINTS real
 *     Stoicism and has already cost ~33,000;
 *   - with a 100,000,000 ceiling on reads (`DEFAULT_READ_GAS_LIMIT`), a genuine out-of-gas is
 *     pathological anyway — `/local` charges no chain gas and the ceiling is generous.
 * The under-metering is failure-only: a success still meters every gas it reports, up to the
 * ceiling.
 *
 * What the rule does NOT solve: a node that lies by reporting a figure just BELOW the ceiling
 * is indistinguishable from an honest one at this layer, whatever limit we compare against.
 * The levers there are the ceiling we declare and per-slot pondus review at the hub, not a
 * parser.
 *
 * Failed reads are metered regardless (classBase + response bytes), so abuse stays visible as
 * petitions. Scale of honest traffic is UNCHANGED — a real burn of 5 is pondus-equivalent to
 * the single digits honest reads already reported — so `pondus_version` does not move.
 */
export function gasFromLocalResponse(bodyText: string, meterCeiling?: number): number {
  try {
    const body = JSON.parse(bodyText) as {
      gas?: unknown;
      gasConsumed?: unknown;
      result?: { status?: unknown };
    };
    const succeeded = body?.result?.status === "success";
    // The most gas this answer may be metered for, known or not. Resolved once, above
    // both the new-field and legacy branches, because NOTHING may meter above it.
    const ceilingKnown =
      typeof meterCeiling === "number" && Number.isFinite(meterCeiling) && meterCeiling > 0;
    // An UNKNOWN ceiling is 0, not a pass-through: see "AN UNKNOWN CEILING IS 0 ON BOTH
    // BRANCHES" above. `gas` here is only ever a figure the NODE chose.
    const atMostCeiling = (gas: number): number =>
      ceilingKnown ? Math.min(gas, meterCeiling) : 0;
    // v3.3.0-stoa1 real burn. Guarded as tightly as `gas`: a finite, non-negative NUMBER or
    // it is not a figure at all, and the legacy path below decides instead. Negative is
    // rejected outright — it could only ever drag a slot's reported work DOWN.
    const consumed = body?.gasConsumed;
    if (typeof consumed === "number" && Number.isFinite(consumed) && consumed >= 0) {
      // A SUCCESSFUL call's burn is taken as reported up TO the ceiling: spending the
      // whole budget and still succeeding is a legitimate measurement, but burning
      // MORE than the ceiling is not a measurement at all, so it is clamped. Without
      // this, `result.status: "success"` was a one-field bypass of the whole rule.
      if (succeeded) return atMostCeiling(consumed);
      // A FAILED call is only believed BELOW the ceiling. `>=` is the pre-3.3.0 bogus
      // signature; an unknown ceiling is never trusted. See "THE CEILING RULE" above
      // for why this deliberately under-meters a genuine out-of-gas abort.
      return ceilingKnown && consumed < meterCeiling ? consumed : 0;
    }
    // No real-burn field (older node, stripped field, non-Pact body): today's behaviour,
    // unchanged. Only an explicit "success" is evidence that work was performed; an explicit
    // "failure", an absent/unrecognised status, or a non-Pact body contributes nothing.
    if (!succeeded) return 0;
    const g = body.gas;
    // Clamped too: the bypass is the same one through the older field name. A node that
    // omits `gasConsumed` and reports `gas` far above the ceiling is not measuring.
    return typeof g === "number" && Number.isFinite(g) && g > 0 ? atMostCeiling(g) : 0;
  } catch {
    return 0;
  }
}

/**
 * The `/local` gas ceiling the READ ROUTE declared for THIS request — the figure
 * {@link gasFromLocalResponse} needs to recognise the "node charged the whole limit"
 * signature on a failure.
 *
 * It mirrors `routes/read.ts`: a VALID body override wins, else the configured default,
 * and the published figure is CAPPED at the operator's own ceiling. A LOWER override must
 * still be honoured — metering a caller who declares 1,000,000 against the 100M default
 * would let a stale node's whole-ceiling figure through as an "honest" ~500-pondus burn,
 * the same farm one body field away — while a HIGHER one may raise only what we ask the
 * node for, never what we meter. An invalid override never reaches here: the route 400s it
 * before any node call, and the meter skips >=400.
 *
 * Request-body JSON is CACHED by Hono (the send branch already re-reads it after
 * `next()`), so this adds no I/O and no node request. Unreadable body → the default.
 */

/** The reserved gasLimit of each caller-SIGNED cmd, one entry per cmd (0 for a
 * malformed cmd). Keyless — it only READS `meta.gasLimit` from the caller's own
 * command. Parallel to the cmds array, so it pairs positionally with the send
 * response's requestKeys. */
export function gasLimitsForCmds(cmds: unknown): number[] {
  if (!Array.isArray(cmds)) return [];
  return cmds.map((c) => {
    try {
      const cmdStr = (c as { cmd?: unknown }).cmd;
      if (typeof cmdStr !== "string") return 0;
      const gl = (JSON.parse(cmdStr) as { meta?: { gasLimit?: unknown } }).meta?.gasLimit;
      return typeof gl === "number" && Number.isFinite(gl) && gl > 0 ? gl : 0;
    } catch {
      return 0;
    }
  });
}

/** Count + total reserved gas across a send's cmds (derived from {@link gasLimitsForCmds}). */
export function reservedGasForCmds(cmds: unknown): { txCount: number; gasLimit: number } {
  const arr = gasLimitsForCmds(cmds);
  return { txCount: arr.length, gasLimit: arr.reduce((a, b) => a + b, 0) };
}

/** The requestKeys chainweb returned for an accepted send batch (order matches cmds). */
export function requestKeysFromSendResponse(bodyText: string): string[] {
  try {
    const rk = (JSON.parse(bodyText) as { requestKeys?: unknown }).requestKeys;
    return Array.isArray(rk) ? rk.filter((k): k is string => typeof k === "string") : [];
  } catch {
    return [];
  }
}

/** The tracker the meter hands accepted-send requestKeys to (see pyth/txTracker.ts).
 * `consumer` rides along so the per-consumer tally is credited when the tx resolves. */
export interface TxTrackerLike {
  track(entries: Array<{ requestKey: string; gasLimit: number; consumer?: string }>): void;
}

/** One SERVED command of a batched local simulation: the hub slot that answered it and
 * the two pondus inputs it produced. The `/{chain}/simulate-batch` route collects one of
 * these PER COMMAND (a command that never reached a node contributes none) and stashes
 * the array on the context as `simulatedSlots` — the single `servedSlotId` var cannot
 * express a 220-command fan-out (see `docs/work/batched-local-simulation/design.md`). */
export interface SimulatedSlot {
  /** Whether the node answered 2xx. `SlotUsageRow.ok` is the COUNT OF
   * SUCCESSFUL READS reported to the hub, so booking a node 4xx/5xx as ok
   * flattens the one signal that would reveal a sick slot. */
  ok?: boolean;
  slotId: string;
  gasUsed: number;
  responseBytes: number;
}

/** Read the route's per-command attribution off the context.
 *
 * Deliberately UNTYPED: the `ContextVariableMap` augmentation for `simulatedSlots` is
 * owned by `routes/simulateBatch.ts`, and re-declaring the same key here would be a
 * build error the moment the two spellings diverged. Absent or non-array (e.g. a batch
 * where no command reached a node) → no entries, never a throw. */
function simulatedSlots(c: Context): SimulatedSlot[] {
  const raw = (c as unknown as { get(key: string): unknown }).get("simulatedSlots");
  return Array.isArray(raw) ? (raw as SimulatedSlot[]) : [];
}

/** The per-slot windowed meter + the slot→operator lookup (see stats/slotUsage.ts,
 * pool/nodePool.ts). `operatorForSlot` returns the operator, `null` (unearning
 * hub slot), or `undefined` (not a hub slot — an Upload-Pool/seed node, skipped). */
export interface SlotMeter {
  usage: { record(slotId: string, operator: string | null, keyed: boolean, ok: boolean, pondus: number): void };
  operatorForSlot(id: string): string | null | undefined;
}

/**
 * Keyless Pyth-economy metering. After each operational request it records the
 * six ledger counters:
 *  - **read/poll** (HTTP <400) → a Petition + its Pondus weight (read classBase 10 +
 *    node gas + response bytes; poll classBase 5, no gas) in Pythia's OWN fleet
 *    ledger — for EVERY served read, anonymous included (observation). Only KEYED
 *    reads' pondus flows onward to the per-slot hub report (the minting path); an
 *    anonymous read counts for Pythia but earns no operator any PythXP.
 *  - **send** → a relay of N txs: HTTP 2xx = accepted (transactions + reserved
 *    gas); HTTP 502 = relay-rejected (failed-transactions + wasted gas). A
 *    400/413/503 is not a relay attempt and is skipped.
 *  - **simulate-batch** (HTTP <400) → N Petitions + N per-slot usages, ONE per served
 *    command, each weighed exactly as the equivalent single read. Its own branch, ahead
 *    of `send`: nothing is submitted here, so a `cmds`-shaped body must never be booked
 *    as a relay.
 * The ceiling a read's `gasConsumed` is bounded by is NOT resolved here. `routes/read.ts`
 * owns that rule (body override, else `config.readGasLimit`, CAPPED at the operator's own
 * figure) and publishes it as `meteredGasCeiling` on the context. Re-deriving it here
 * would be a second copy of one rule, free to drift — and a drifted copy judges a burn
 * against a ceiling no command ever carried. An absent value is an UNKNOWN ceiling, which
 * the guard meters as 0 rather than trusting.
 *
 * It reads only response gas/bytes and the caller's own `gasLimit` — it never
 * signs, holds keys, or broadcasts. Metering is best-effort: any failure inside
 * is swallowed so it can never affect the response.
 */
export function pythMeterMiddleware(
  ledger: PythLedger,
  resolveConsumer: ReadConsumerResolver,
  tracker?: TxTrackerLike,
  slot?: SlotMeter,
) {
  return async (c: Context, next: Next): Promise<void> => {
    const match = OPERATIONAL.exec(c.req.path);
    // The batched-local-simulation lane books N usages per request, so it is metered in
    // its own branch below — never folded into OPERATIONAL_PATH, whose consumers all
    // assume a single-command response (see `stats/operational.ts`).
    const isSimulate = match === null && SIMULATE_PATH.test(c.req.path);
    if (match === null && !isSimulate) {
      await next();
      return;
    }
    const endpoint = match === null ? null : match[2];

    await next();

    try {
      const status = c.res.status;

      // ── batched local simulation ─────────────────────────────────────────────────
      // MUST be handled before the send fall-through: the send branch reads `cmds` off
      // the request body, and a simulate body carries exactly that shape — mis-booking
      // it would credit transactions + reserved gas for commands never submitted.
      if (isSimulate) {
        if (status >= 400) return; // not served (413 over the cap, 400 malformed, …)
        // Consumer resolution is ONCE per request; the attribution below is per command.
        const { consumer, keyed } = resolveConsumer(effectiveKey(c));
        for (const entry of simulatedSlots(c)) {
          // Each simulated command weighs exactly what the same command would weigh as a
          // single `/{chain}/read` — same classBase, its own node gas + response bytes.
          const pondusVal = pondus({
            classBase: CLASS_BASE.read,
            gasUsed: entry.gasUsed,
            responseBytes: entry.responseBytes,
          });
          // Fleet ledger — every served command, keyed or anonymous (observation).
          ledger.recordRead(pondusVal, consumer);
          // Per-slot usage (the money path), once per command. operatorForSlot is
          // undefined for a non-hub id (Upload-Pool/seed): never earns, never reported —
          // the single-read rule, applied N times. Only KEYED pondus earns.
          if (slot) {
            const operator = slot.operatorForSlot(entry.slotId);
            if (operator !== undefined) {
              // `entry.ok !== false` so an older/absent flag degrades to the
              // previous behaviour rather than silently zeroing every slot.
              slot.usage.record(
                entry.slotId,
                operator,
                keyed,
                entry.ok !== false,
                keyed ? pondusVal : 0,
              );
            }
          }
        }
        return;
      }

      if (endpoint === "read" || endpoint === "poll") {
        if (status >= 400) return; // not served
        const { consumer, keyed } = resolveConsumer(effectiveKey(c));

        // Compute pondus for EVERY served read/poll and record it in Pythia's OWN
        // fleet ledger — anonymous (non-Pythia-keyed) reads count toward her
        // Petitions/Pondus too, for observation. They just never earn: only KEYED
        // pondus flows to the per-slot hub report (the minting path) below.
        const bodyText = await c.res.clone().text();
        const responseBytes = Buffer.byteLength(bodyText, "utf8");
        const classBase = endpoint === "read" ? CLASS_BASE.read : CLASS_BASE.poll;
        // The read lane meters against the ceiling IT published (body override, else the
        // configured default, capped at the operator's figure) — without it a failed
        // read's `gasConsumed` cannot be told apart from the pre-3.3.0 whole-ceiling
        // charge and is dropped to 0.
        const gasUsed =
          endpoint === "read"
            // The ceiling comes from `routes/read.ts`, which resolved it (body
            // override, else config) and published it CAPPED at the operator's own
            // figure. Deriving it a second time here would mean two copies of one
            // rule drifting apart — and would need a per-request disk read of the
            // config, 220 of them on a simulate batch; absent (any other route) it
            // stays undefined, which the guard treats as an UNKNOWN ceiling and
            // therefore meters as 0 — success or failure, since a claim we cannot
            // bound is not a measurement on either branch.
            ? gasFromLocalResponse(bodyText, c.get("meteredGasCeiling"))
            : 0;
        const pondusVal = pondus({ classBase, gasUsed, responseBytes });
        // Fleet ledger — ALL served reads/polls, aggregate + per-consumer (the
        // consumer name, or "direct" for anon). This is the per-key petitions/pondus.
        ledger.recordRead(pondusVal, consumer);

        // Per-slot usage (the money path): hub-slot READS only (§4.3 excludes
        // polls), keyed AND anon recorded, but only KEYED pondus earns.
        // operatorForSlot is undefined for a non-hub id (Upload-Pool/seed) — those
        // never earn and are not reported.
        if (slot && endpoint === "read") {
          const slotId = c.get("servedSlotId");
          if (slotId) {
            const operator = slot.operatorForSlot(slotId);
            if (operator !== undefined) {
              slot.usage.record(slotId, operator, keyed, true, keyed ? pondusVal : 0);
            }
          }
        }
        return;
      }

      // send — only 2xx (accepted) or 502 (relay-rejected) is a real relay attempt.
      if (status < 200 || (status >= 300 && status !== 502)) return;
      const parsed = (await c.req.json().catch(() => null)) as { cmds?: unknown } | null;
      const gasLimits = gasLimitsForCmds(parsed?.cmds);
      if (gasLimits.length === 0) return;
      const sum = gasLimits.reduce((a, b) => a + b, 0);

      // Attribute the send to its consumer (name / "direct" for anon) — the same
      // resolution reads use. Carried to the tracker so the per-consumer tally is
      // credited at resolution, and passed to the fallback counts directly.
      const { consumer } = resolveConsumer(effectiveKey(c));

      if (status >= 200 && status < 300) {
        // ACCEPTED. With a tracker wired, hand each requestKey to it for the
        // execution-level outcome (counted once it mines) instead of counting
        // here — no double count. Without a tracker (or with no requestKeys in
        // the response), fall back to the relay-level optimistic count.
        if (tracker) {
          const rks = requestKeysFromSendResponse(await c.res.clone().text());
          const entries = rks.map((requestKey, i) => ({
            requestKey,
            gasLimit: gasLimits[i] ?? 0,
            consumer,
          }));
          if (entries.length > 0) {
            tracker.track(entries);
            return;
          }
        }
        ledger.recordSend(true, sum, gasLimits.length, consumer);
        return;
      }
      // 502 — relay-rejected (never entered the mempool): failed + wasted at relay.
      ledger.recordSend(false, sum, gasLimits.length, consumer);
    } catch {
      /* metering is best-effort — never let it touch the response */
    }
  };
}
