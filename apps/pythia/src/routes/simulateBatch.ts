import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { assertChainId, dial, STOA_NETWORK } from "../dial/index.js";
import {
  MAX_RELAY_BODY_BYTES,
  resolveReadPair,
  respondRelayError,
  type RelayDeps,
} from "./relay.js";
import { PYTHIA_VALIDATION } from "./errorEnvelope.js";
import { gasFromLocalResponse, gasLimitsForCmds } from "../pyth/meter.js";
import { loadConfigFromDisk } from "../config/index.js";

// One attribution entry per SERVED command, stashed for the meter: a 220-command
// batch books 220 usages across slots, which the single-valued `servedSlotId`
// (declared by `routes/read.ts`) cannot express. Global Hono augmentation —
// merges with the read/admin ones.
declare module "hono" {
  interface ContextVariableMap {
    simulatedSlots: Array<{
      slotId: string;
      gasUsed: number;
      ok: boolean;
      responseBytes: number;
    }>;
  }
}

export interface SimulateBatchDeps extends RelayDeps {
  /** Maximum dials in flight at once. Defaults to
   * {@link DEFAULT_SIMULATE_CONCURRENCY}. */
  maxConcurrency?: number;
  /** The OPERATOR's gas ceiling — the most any ONE command here may be METERED
   * for, whatever its caller-signed `meta.gasLimit` declares. Resolved exactly as
   * `routes/read.ts` resolves it (`deps.readGasLimit`, else
   * `config.readGasLimit`, else `DEFAULT_READ_GAS_LIMIT`), and injectable for the
   * same reason: so tests never read disk. It bounds metering ONLY — the cmd
   * string still reaches the node byte-for-byte. */
  readGasLimit?: number;
}

/** One `/local` envelope exactly as the caller built it. */
interface SimulateEnvelope {
  cmd: string;
  hash: string;
  sigs: unknown[];
}

/** Maximum commands in ONE request. A measured Elite-Dispersal envelope is 4,244
 * bytes against the shared 1 MiB relay ceiling, so the BYTE cap would decide
 * the real limit — and a byte-limit 413 names bytes, which tells a caller
 * nothing about how many commands to put in the next request. The count cap
 * exists so the answer is a number you can divide by.
 *
 * For that to hold, the byte ceiling must clear `cap x a realistically FAT
 * envelope`, because envelope size is CALLER-controlled: Ouronet accounts are
 * full-unicode and appear both in the code and again inside the capability
 * list, and `GAS_PAYER` carries `exec-code` as message data. At 250 x ~8 KB
 * (2x measured) that is ~2 MB, so this lane carries its own
 * {@link MAX_SIMULATE_BODY_BYTES} rather than the shared relay ceiling — which
 * is safe here precisely because the lane is GATED (see `SIMULATE_PATH`), so
 * the larger body is reachable only by a recognised consumer.
 *
 * 250 rather than the ~200 the request suggested: the consumer's flagship
 * workload is a 220-command Elite Dispersal, and a cap below it would split the
 * headline case into two round trips for a reason invisible from the outside.
 */
export const MAX_SIMULATE_CMDS = 250;

/**
 * Body ceiling for THIS lane only — deliberately above
 * {@link MAX_RELAY_BODY_BYTES} so {@link MAX_SIMULATE_CMDS} is always the cap
 * that actually fires. Gated, so this is not an anonymous DoS surface.
 */
export const MAX_SIMULATE_BODY_BYTES = 4 * 1024 * 1024;

/**
 * Per-command ceiling on the NODE's answer. Up to {@link MAX_SIMULATE_CMDS}
 * bodies are held in memory simultaneously (one `/stoachain/read` holds one),
 * and the caller controls how large each is: `/local` costs no chain gas, so a
 * Pact expression returning a large payload is free to construct. A gas reading
 * is a few hundred bytes; 256 KiB is three orders of magnitude of headroom and
 * still bounds a 250-command batch at 64 MiB worst case instead of unbounded.
 */
export const MAX_SIMULATE_RESPONSE_BYTES = 256 * 1024;

/** One command's outcome: the index-aligned result the caller sees, plus — when a
 * node actually answered — the per-slot attribution the meter books. A command
 * that never reached a node carries no attribution, so it earns nobody anything. */
interface CommandOutcome {
  result:
    | { index: number; servedSlotId: string; status: number; response: unknown }
    | { index: number; error: string; servedSlotId?: string; status?: number };
  attribution?: {
    slotId: string;
    gasUsed: number;
    responseBytes: number;
    ok: boolean;
  };
}

/** In-flight dials allowed at once when the caller names no figure. A single
 * node saturates near 1.9x under concurrency, so the win comes from spreading
 * across the fleet, not from piling more requests onto one host; 16 is generous
 * for a multi-node fleet and still bounded for a one-node one. */
export const DEFAULT_SIMULATE_CONCURRENCY = 16;

/**
 * Run `worker` over every item with at most `limit` in flight, writing each
 * result at its OWN index. Fixed-size runners draining a shared cursor — not
 * `Promise.all` over the whole array, which would put 200 dials on the fleet at
 * once and mostly manufacture timeouts.
 */
function usableBound(limit: number): number {
  return Number.isFinite(limit) && limit >= 1
    ? Math.floor(limit)
    : DEFAULT_SIMULATE_CONCURRENCY;
}

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from(
    // A non-finite bound (Number(process.env.X) on a typo) would make
    // Math.min/Math.max yield NaN and Array.from({length: NaN}) yield ZERO
    // runners — nothing dialled, a sparse result array, a 500. Fall back.
    { length: Math.max(1, Math.min(usableBound(limit), items.length)) },
    async () => {
      while (cursor < items.length) {
        const index = cursor++;
        results[index] = await worker(items[index]!, index);
      }
    },
  );
  await Promise.all(runners);
  return results;
}

/** Build the chainweb /local path for a host + chain, with dirtyRead's query
 * params: a pre-signature gas probe carries no valid signatures and must not be
 * preflighted, so without these the node refuses the very thing this lane exists
 * to ask. (`/stoachain/read` posts to the BARE path — that difference is
 * deliberate, not an oversight.) */
function localSimulatePath(host: string, chainId: number): string {
  return `${host}/chainweb/0.0/${STOA_NETWORK}/chain/${chainId}/pact/api/v1/local?preflight=false&signatureVerification=false`;
}

/**
 * Register `POST /stoachain/simulate-batch` — N pre-built `/local` envelopes in
 * one request, each dialled over its own rotating read pair, results returned
 * index-aligned.
 *
 * `cmd` arrives as a JSON STRING inside the body and is forwarded as that same
 * string: the node checks `hash == blake2b(cmd)`, so a parse-and-restringify
 * round trip would invalidate every command. Keyless — Pythia signs nothing and
 * nothing here ever reaches `/send`.
 */
export function registerSimulateBatch(
  app: Hono,
  deps: SimulateBatchDeps,
): void {
  app.post(
    "/stoachain/simulate-batch",
    bodyLimit({
      maxSize: MAX_SIMULATE_BODY_BYTES,
      onError: (c: Context) => c.json({ error: "Request body too large" }, 413),
    }),
    async (c) => {
      const parsed = (await c.req.json().catch(() => null)) as {
        chainId?: unknown;
        cmds?: unknown;
      } | null;

      if (parsed === null || typeof parsed !== "object") {
        return c.json(
          {
            code: PYTHIA_VALIDATION,
            error: "Request body must be a JSON object",
          },
          400,
        );
      }

      let chainId: number;
      try {
        chainId = assertChainId(parsed.chainId);
      } catch (err) {
        return respondRelayError(c, err);
      }

      if (!Array.isArray(parsed.cmds) || parsed.cmds.length === 0) {
        // Same wording as `/stoachain/batch`'s append — the two batch lanes must
        // not disagree about what "no commands" is called.
        return c.json(
          {
            code: PYTHIA_VALIDATION,
            error: "cmds is required and must be a non-empty array",
          },
          400,
        );
      }

      // The COUNT cap, named in the message: the byte cap alone would admit ~220
      // of a measured 4,244-byte envelope and then reject 500 with a figure in
      // bytes, which tells a chunking caller nothing it can divide by.
      if (parsed.cmds.length > MAX_SIMULATE_CMDS) {
        return c.json(
          {
            code: PYTHIA_VALIDATION,
            error: `too many commands: ${parsed.cmds.length} (max ${MAX_SIMULATE_CMDS} per request)`,
          },
          413,
        );
      }

      for (let i = 0; i < parsed.cmds.length; i++) {
        const entry = parsed.cmds[i] as Partial<SimulateEnvelope> | null;
        if (
          entry === null ||
          typeof entry !== "object" ||
          typeof entry.cmd !== "string" ||
          entry.cmd.trim() === "" ||
          typeof entry.hash !== "string" ||
          entry.hash.trim() === "" ||
          // `sigs` is forwarded verbatim to the node; naming the index here is
          // the same courtesy the other two fields already get, instead of the
          // node rejecting it as an opaque non-JSON 400 later.
          (entry.sigs !== undefined && !Array.isArray(entry.sigs))
        ) {
          // Naming the index is the difference between an actionable 400 and
          // "one of your 200 envelopes is wrong, good luck".
          return c.json(
            {
              code: PYTHIA_VALIDATION,
              error: `cmds[${i}] must be an object with a non-empty string cmd and a non-empty string hash`,
            },
            400,
          );
        }
      }

      const envelopes = parsed.cmds as SimulateEnvelope[];
      // Each command's own declared `meta.gasLimit`, PARALLEL to `envelopes` (0 for a
      // cmd whose JSON carries none). `gasFromLocalResponse` needs it to recognise a
      // FAILED result that reports the whole ceiling as consumed — the pre-3.3.0
      // over-mint signature — which here is caller-chosen and therefore per command.
      // Computed ONCE, outside the fan-out: it is pure parsing, not per-dial work.
      const declaredGasLimits = gasLimitsForCmds(envelopes);
      // The OPERATOR's ceiling, resolved ONCE PER REQUEST — never per command.
      // `loadConfigFromDisk()` is an uncached readFileSync + validate, so resolving
      // it inside the fan-out would turn a MAX_SIMULATE_CMDS batch into 250
      // synchronous disk reads on the request path. Resolved AFTER validation, so a
      // 400/413 request never pays for it at all.
      // Validated, not just defaulted: `??` passes a NON-FINITE injected figure
      // straight through, and `Math.min(declared, NaN)` is NaN, which the meter reads
      // as an UNKNOWN ceiling, which meters 0 on BOTH branches (pyth/meter.ts). That
      // is the safe direction, but it silently stops paying the operator for real
      // work -- so one typo like `Number(process.env.X)` must never reach the
      // meter. Validated here, not `??`-defaulted, because `??` passes NaN through.
      const operatorCeiling =
        typeof deps.readGasLimit === "number" &&
        Number.isFinite(deps.readGasLimit) &&
        deps.readGasLimit > 0
          ? deps.readGasLimit
          : loadConfigFromDisk().readGasLimit;
      // What each command may be METERED for: its own declaration, CAPPED at the
      // operator's figure — `min(callerDeclared, operatorCeiling)`, the same rule
      // `routes/read.ts` publishes as `meteredGasCeiling`. The declaration alone is
      // no bound at all here: `meta.gasLimit` lives inside the caller's own signed
      // cmd, the node that answers `gasConsumed` is handed that very figure, and
      // this lane is gated — so ALL of its traffic is KEYED, the minting path, up to
      // MAX_SIMULATE_CMDS of it per request. A caller-declared 1e12 with a node
      // answering just below it booked ~500,010 pondus for ONE failed command
      // against an honest command's ~10.8.
      //
      // 0 (a cmd with no parseable `meta.gasLimit`) survives the min as 0, which the
      // guard reads as an UNKNOWN ceiling and meters as 0 on a failure — unchanged.
      // Parallel to `envelopes`, like `declaredGasLimits`, so it still pairs
      // POSITIONALLY: each command is judged against the ceiling it itself carried.
      const meterCeilings = declaredGasLimits.map((declared) =>
        Math.min(declared, operatorCeiling),
      );
      // Availability probe. Its pair is not wasted: the first command spends it,
      // so the fleet still sees exactly ONE pick per command.
      const probe = resolveReadPair(deps);
      if (!probe) {
        // No hub feed and an empty Upload Pool → nothing to simulate against.
        return c.json(
          {
            code: "pythia_no_read_node",
            error:
              "no read node available — the hub feed is off/down and the Upload Pool is empty",
          },
          503,
        );
      }

      let unspent: typeof probe | null = probe;
      /** The read pair for ONE command. `pickReadPair()` advances its own
       * rotation counter, so asking per command is what spreads the batch across
       * the hub fleet — the entire reason this lane is faster than a loop. A
       * mid-batch empty pool falls back to the probe's pair rather than failing
       * a command the request was admitted on. */
      const pairFor = (): NonNullable<typeof probe> => {
        if (unspent) {
          const spent = unspent;
          unspent = null;
          return spent;
        }
        return resolveReadPair(deps) ?? probe;
      };

      const outcomes = await mapBounded(
        envelopes,
        deps.maxConcurrency ?? DEFAULT_SIMULATE_CONCURRENCY,
        async (envelope, index): Promise<CommandOutcome> => {
          // The cmd STRING goes out exactly as it arrived — see the route doc.
          const body = JSON.stringify({
            cmd: envelope.cmd,
            hash: envelope.hash,
            sigs: envelope.sigs ?? [],
          });
          const pair = pairFor();
          let servedSlotId = "";
          try {
            const response = await dial(
              {
                chainId,
                buildRequest: (host) => [
                  localSimulatePath(host, chainId),
                  {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body,
                  },
                ],
              },
              {
                primary: pair.primary,
                fallback: pair.fallback,
                fetchImpl: deps.fetchImpl,
                onServed: (node) => {
                  servedSlotId = node.id;
                },
              },
            );
            const raw = await response.text();
            // Truncate rather than buffer: see MAX_SIMULATE_RESPONSE_BYTES.
            const oversized =
              Buffer.byteLength(raw, "utf8") > MAX_SIMULATE_RESPONSE_BYTES;
            const text = oversized
              ? raw.slice(0, MAX_SIMULATE_RESPONSE_BYTES)
              : raw;
            // The node's hardware did the work the moment its answer ARRIVED,
            // whatever the body says — so attribution follows arrival, exactly
            // as `/stoachain/read`'s single `onServed` does.
            const attribution = {
              slotId: servedSlotId,
              // THROUGH THE GUARD, never the raw `gas` field. A FAILED Pact
              // `/local` reports the entire gas CEILING as consumed, not the
              // trivial work an abort actually costs — `gasFromLocalResponse`
              // exists because that once over-minted ~33,000 Stoicism on chain
              // (see its header in `pyth/meter.ts`) and left a standing 464x
              // mint-farming vector.
              //
              // This lane is strictly more exposed than the single read it
              // mirrors, which is why the guard is not optional here:
              // `meta.gasLimit` lives INSIDE the caller's `cmd`, so the ceiling
              // is CALLER-chosen; the lane is gated, so all of its traffic is
              // KEYED, i.e. the minting path; and one request carries up to
              // MAX_SIMULATE_CMDS of them. It is also hit by HONEST traffic —
              // a chain-refused simulation is expected, useful output here.
              // The cmd STRING is still forwarded byte-for-byte; its declared
              // gasLimit is only READ (never rewritten) to supply the ceiling
              // the guard compares a failed result against.
              // The ceiling is read from THIS command (positionally paired), never a
              // constant: 500 gas burned under a 40,001 ceiling is honest work, while
              // 500 under a 500 ceiling is the "charged the whole limit" signature.
              // A cmd with no parseable gasLimit yields 0 = ceiling UNKNOWN, and an
              // unknown ceiling meters a failure at 0 rather than trusting the node.
              // CAPPED at the operator's figure (see `meterCeilings`): the caller
              // owns the declaration, so the declaration alone bounds nothing.
              gasUsed: gasFromLocalResponse(text, meterCeilings[index] ?? 0),
              responseBytes: Buffer.byteLength(text, "utf8"),
              // `SlotUsageRow.ok` is the COUNT OF SUCCESSFUL READS reported to
              // the hub. Booking a node 500 as ok flattens the one signal that
              // would reveal a sick slot.
              ok: response.ok,
            };
            if (oversized) {
              return {
                result: {
                  index,
                  servedSlotId,
                  status: response.status,
                  error: `node response exceeded ${MAX_SIMULATE_RESPONSE_BYTES} bytes`,
                },
                attribution,
              };
            }
            let decoded: unknown;
            try {
              decoded = JSON.parse(text);
            } catch {
              // A proxy in front of the node answering HTML is this command's
              // problem alone; the batch keeps its other 199 readings.
              return {
                result: {
                  index,
                  // Identify the node AND quote it. Chainweb answers a hash
                  // mismatch as plain text `400 Validation failed: Hash
                  // Mismatch` — the one diagnostic that names this lane's
                  // headline failure mode. Collapsing it to "non-JSON body"
                  // makes it indistinguishable from a 502 proxy page.
                  servedSlotId,
                  status: response.status,
                  error: `node returned a non-JSON body (HTTP ${response.status}): ${text.slice(0, 200)}`,
                },
                attribution,
              };
            }
            return {
              result: {
                index,
                servedSlotId,
                status: response.status,
                response: decoded,
              },
              attribution,
            };
          } catch (err) {
            // PER-COMMAND failure, never a thrown batch: one unreachable pair
            // must cost only the commands it was handed.
            return {
              result: {
                index,
                error: err instanceof Error ? err.message : String(err),
              },
            };
          }
        },
      );

      const servedBy: Record<string, number> = {};
      const simulatedSlots: NonNullable<CommandOutcome["attribution"]>[] = [];
      for (const outcome of outcomes) {
        if (outcome.attribution) {
          const { slotId } = outcome.attribution;
          servedBy[slotId] = (servedBy[slotId] ?? 0) + 1;
          simulatedSlots.push(outcome.attribution);
        }
      }
      // The money path stays in `pyth/meter.ts`; the route only reports which
      // slot did what work, once per served command.
      c.set("simulatedSlots", simulatedSlots);

      return c.json({ results: outcomes.map((o) => o.result), servedBy }, 200);
    },
  );
}
