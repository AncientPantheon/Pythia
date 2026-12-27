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
 * Extract the chainweb `/local` `gas` from a read response body — but ONLY when the Pact
 * call actually SUCCEEDED. 0 for a failure, a missing field, or a non-Pact shape.
 *
 * WHY THE SUCCESS CHECK IS LOAD-BEARING (2026-09 over-mint incident):
 *
 * A FAILED Pact `/local` reports the entire gas CEILING as consumed, not the trivial work a
 * resolution error actually costs. Pythia sends `DEFAULT_READ_GAS_LIMIT = 100_000_000`, so a
 * failing read comes back `gas: 100000000` where a successful one reports single digits.
 * Since `pondus = classBase + sqrt(gasUsed)/2 + responseBytes/4096`, that is:
 *
 *     success:  10 + sqrt(2)/2        + …  ≈     10.8 pondus
 *     failure:  10 + sqrt(1e8)/2      + …  ≈  5,010.1 pondus     ← 464x, measured live
 *
 * On ~2026-09-23 the `ouronet-ns.PYTHIA` module was redeployed (`URD_*` -> `URH_*`) and four
 * frontend reads started failing. Those are same-origin, so the self key is injected and they
 * meter as KEYED — the path that flows to the hub report and MINTS. Reported pondus jumped
 * ~93x per request (7.3M/day -> 8,563M/day), the Hub over-credited an operator, and ~33,000
 * Stoicism was over-minted on chain before the minter was paused.
 *
 * Beyond that incident this was a standing MINT-FARMING VECTOR: a keyed consumer could issue
 * deliberately-failing reads — free, since `/local` costs nothing — and earn 464x the pondus of
 * an honest read. Gas is evidence of work performed; a failed call performed none.
 *
 * Failed reads are still metered (classBase + response bytes) so abuse stays visible as
 * petitions; they simply cannot mint. Scale of honest traffic is UNCHANGED, so `pondus_version`
 * does not move — this restores the intended baseline rather than redefining it.
 */
export function gasFromLocalResponse(bodyText: string): number {
  try {
    const body = JSON.parse(bodyText) as { gas?: unknown; result?: { status?: unknown } };
    // Only a successful Pact result may contribute gas. Anything else — an explicit
    // "failure", an absent/!== "success" status, or a non-Pact body — contributes nothing.
    if (body?.result?.status !== "success") return 0;
    const g = body.gas;
    return typeof g === "number" && Number.isFinite(g) && g > 0 ? g : 0;
  } catch {
    return 0;
  }
}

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
        const gasUsed = endpoint === "read" ? gasFromLocalResponse(bodyText) : 0;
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
