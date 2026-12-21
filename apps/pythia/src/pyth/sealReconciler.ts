import { dial, STOA_NETWORK } from "../dial/index.js";
import type { FetchImpl } from "../dial/index.js";
import { buildLocalCommand } from "../chainweb/localCommand.js";
import { resolveReadPair } from "../routes/relay.js";
import type { NodePool } from "../pool/nodePool.js";
import { pythiaRead } from "../pact/names.js";
import type { PythLedger } from "./ledger.js";

/**
 * The seal reconciler — Pythia's self-heal for a flush whose tx LANDED on-chain but whose
 * confirmation never arrived (e.g. a 504 gateway timeout), so the flush's `commitFlush`
 * never ran and the sealed day stayed in the local ledger. On the next flush that stale
 * day is re-sent with `iz-complete: true`, the contract rejects the update to a sealed day,
 * and because A_Flush is all-or-nothing the WHOLE batch is rejected — wedging the flush
 * forever (see docs/HANDOFF-pythia-khronoton-flush.md and PythLedger.pruneSealedDays).
 *
 * This keyless read asks the chain which of Pythia's local days are already sealed and
 * prunes exactly those from the ledger, so `beginFlush` only ever sends unsealed/absent
 * days. Run at boot (clears any existing wedge the moment a fixed build comes up) and on a
 * timer (a future landed-but-unconfirmed flush self-heals before the next daily fire).
 *
 * ONE `/local` reads the on-chain `last-day` plus the seal flag of every flushable local
 * day, so a clean ledger costs a single round-trip. Reads only; never throws (best-effort)
 * — a failed read leaves the ledger untouched and the next run retries. Mirrors the dial /
 * failover plumbing of pyth/epochReader.ts.
 */

/** The chain the PYTHIA ledger module lives on (env override, default 0). Matches
 *  epochReader.ts / existenceCheck.ts. */
function ledgerChainId(): number {
  const raw = Number(process.env.PYTH_LEDGER_CHAIN);
  return Number.isInteger(raw) && raw >= 0 && raw <= 19 ? raw : 0;
}

/** Unwrap a Pact integer value (`{ int: "138" }`, or a bare number) to a JS number, or
 *  null when neither. The node returns ledger integers in the tagged `{int}` form. */
function pactInt(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (v && typeof v === "object" && "int" in (v as Record<string, unknown>)) {
    const n = Number((v as { int: unknown }).int);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export interface SealReconcileResult {
  /** Local day keys ("YYYY-MM-DD") pruned because they are sealed on-chain. */
  pruned: string[];
  /** Set when the read could not be completed (no node, node error, parse failure). */
  error?: string;
}

/**
 * Build the reconciler closure bound to the live ledger + node pool. `fetchImpl` is
 * injectable for tests (defaults to the dial's own fetch).
 */
export function createSealReconciler(
  ledger: PythLedger,
  pool: NodePool,
  fetchImpl?: FetchImpl,
): () => Promise<SealReconcileResult> {
  return async (): Promise<SealReconcileResult> => {
    const ords = ledger.flushableDayOrdinals();
    if (ords.length === 0) return { pruned: [] };

    const pair = resolveReadPair({ pool });
    if (!pair) return { pruned: [], error: "no read node available" };
    const chainId = ledgerChainId();

    // One combined read: on-chain `last-day` + each flushable day's `iz-sealed` flag. Each
    // per-day probe is wrapped in `(try false …)` so a single odd day can never fail the
    // whole read. A day with ordinal > last-day cannot be sealed; the default UR_PythDay
    // row reports it `false` anyway, and the explicit last-day guard below double-checks.
    const dayProbes = ords
      .map(
        (o) =>
          `{"ord": ${o}, "sealed": (try false (at "iz-sealed" ${pythiaRead("pythDay", [String(o)])}))}`,
      )
      .join(" ");
    const code =
      `(let ((tot ${pythiaRead("pythTotal")})) ` +
      `{"last-day": (at "last-day" tot), "days": [${dayProbes}]})`;

    try {
      const res = await dial(
        {
          chainId,
          buildRequest: (host) => [
            `${host}/chainweb/0.0/${STOA_NETWORK}/chain/${chainId}/pact/api/v1/local`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: buildLocalCommand(code, { chainId }),
            },
          ],
        },
        { primary: pair.primary, fallback: pair.fallback, fetchImpl },
      );
      const body = (await res.json().catch(() => null)) as
        | { result?: { status?: string; data?: unknown; error?: { message?: string } } }
        | null;
      if (!body?.result) return { pruned: [], error: "malformed node response" };
      if (body.result.status !== "success") {
        return { pruned: [], error: body.result.error?.message ?? "reconcile read failed" };
      }

      const data = body.result.data as
        | { "last-day"?: unknown; days?: Array<{ ord?: unknown; sealed?: unknown }> }
        | null;
      const lastDay = pactInt(data?.["last-day"]);
      const rows = Array.isArray(data?.days) ? data!.days! : [];
      const sealed = new Set<number>();
      for (const row of rows) {
        const ord = pactInt(row?.ord);
        // Prune only a day at or below the on-chain last-day AND flagged sealed — so a
        // contract quirk returning `true` for an un-written future day can never drop it.
        if (ord !== null && row?.sealed === true && (lastDay === null || ord <= lastDay)) {
          sealed.add(ord);
        }
      }
      if (sealed.size === 0) return { pruned: [] };

      const pruned = ledger.pruneSealedDays((o) => sealed.has(o));
      if (pruned.length > 0) {
        console.log(
          `[pyth-flush] seal reconciler pruned ${pruned.length} already-sealed local day(s): ` +
            `${pruned.join(", ")} (on-chain last-day=${lastDay ?? "?"})`,
        );
      }
      return { pruned };
    } catch (err) {
      return { pruned: [], error: err instanceof Error ? err.message : String(err) };
    }
  };
}
