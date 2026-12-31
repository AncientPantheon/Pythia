import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  assertChainId,
  dial,
  PythiaValidationError,
  STOA_NETWORK,
} from "../dial/index.js";
import { buildLocalCommand } from "../chainweb/localCommand.js";
import { loadConfigFromDisk } from "../config/index.js";
import {
  MAX_RELAY_BODY_BYTES,
  passthrough,
  resolveReadPair,
  respondRelayError,
  type RelayDeps,
} from "./relay.js";

// The node id that served a read, stashed on the context for per-slot usage
// attribution (CP6). Global Hono augmentation — merges with the admin one.
declare module "hono" {
  interface ContextVariableMap {
    servedSlotId: string;
    /** The most gas this read may ever be METERED for: the ceiling actually
     * declared to the node, capped at the OPERATOR's own figure
     * (`deps.readGasLimit` / `config.readGasLimit`, default
     * `DEFAULT_READ_GAS_LIMIT`).
     *
     * Not the same thing as `meta.gasLimit`, which is what we ASK the node for and
     * which the body may still raise without bound. The split exists because the
     * node that answers `gasConsumed` is handed `meta.gasLimit` inside the very
     * command we send it: it knows the ceiling exactly and can report a figure just
     * below it, and the beneficiary of the resulting pondus is the slot that served
     * the read. A caller-declared 1e18 therefore metered ~474,000,000 pondus for one
     * failed read against an honest read's ~10.8. The caller may raise what we ask;
     * only the operator may raise what we are willing to pay for.
     *
     * Published for `pythMeterMiddleware`, which rejects a failed read whose
     * reported `gasConsumed` reaches this figure and clamps any result's burn to it.
     * Resolved in exactly one place, here, so the meter can never judge against a
     * figure no command carried. */
    meteredGasCeiling: number;
  }
}

export interface ReadDeps extends RelayDeps {
  /** Default gas ceiling applied when the request body omits `gasLimit`.
   * Injectable so tests avoid disk; defaults to the config-resolved value. */
  readGasLimit?: number;
}

/** Build the chainweb /local read path for a host + chain. */
function localReadPath(host: string, chainId: number): string {
  return `${host}/chainweb/0.0/${STOA_NETWORK}/chain/${chainId}/pact/api/v1/local`;
}

/**
 * Register `POST /stoachain/read` — a generic dirty read. Body:
 * `{ chainId?=0, code, data?, sender? }`. Validates a non-empty `code`
 * (→ 400 pythia_validation) and the chainId (0-9, default 0 → 400) BEFORE any
 * network attempt, then builds the node-required `/local` command envelope
 * (`{cmd,hash,sigs}` with `hash == blake2b(cmd)`, empty sigs) and relays it over
 * the dial's failover loop. The node's response is returned VERBATIM — a read
 * that needs keys/caps comes back as the node's own `{result:{status:"failure"}}`
 * and that failure IS the useful output, passed through undecoded. Keyless —
 * Pythia adds no key material and signs nothing. Pool exhaustion → 502.
 */
export function registerRead(app: Hono, deps: ReadDeps = {}): void {
  app.post(
    "/stoachain/read",
    bodyLimit({
      maxSize: MAX_RELAY_BODY_BYTES,
      onError: (c: Context) => c.json({ error: "Request body too large" }, 413),
    }),
    async (c) => {
      const parsed = (await c.req.json().catch(() => null)) as {
        chainId?: unknown;
        code?: unknown;
        data?: object;
        sender?: string;
        gasLimit?: unknown;
      } | null;

      if (parsed === null || typeof parsed !== "object") {
        return c.json(
          {
            code: "pythia_validation",
            error: "Request body must be a JSON object",
          },
          400,
        );
      }

      let chainId: number;
      let code: string;
      let gasLimit: number;
      try {
        chainId = assertChainId(parsed.chainId);
        if (typeof parsed.code !== "string" || parsed.code.trim() === "") {
          throw new PythiaValidationError(
            "code is required and must be a non-empty string",
          );
        }
        code = parsed.code;
        // The OPERATOR's ceiling: the injected figure, else config, else
        // DEFAULT_READ_GAS_LIMIT. Resolved unconditionally because it is needed on
        // both paths now — as the default budget, and as the cap on what any
        // request may be metered for.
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
        // Effective budget: an explicit body override (validated) wins, else the
        // operator default. The node accepts any ceiling for empty-sender
        // reads, so the default is generous rather than the old 150k budget.
        if (parsed.gasLimit !== undefined) {
          if (
            typeof parsed.gasLimit !== "number" ||
            !Number.isInteger(parsed.gasLimit) ||
            parsed.gasLimit < 1
          ) {
            throw new PythiaValidationError(
              "gasLimit must be a positive integer when present",
            );
          }
          gasLimit = parsed.gasLimit;
        } else {
          gasLimit = operatorCeiling;
        }
        // Publish the METERING ceiling for the middleware. It rejects a failed read
        // whose reported burn reaches the declared ceiling — the signature that
        // over-minted ~33,000 Stoicism — and clamps any burn to it, so it needs the
        // figure this command actually carries, not a re-derivation. Resolved once,
        // here, because a second copy of the override-vs-config rule would drift and
        // the meter would then judge against a ceiling no command ever used.
        //
        // CAPPED at the operator's figure, and only here: `gasLimit` below is sent
        // to the node UNCHANGED, because the override is a functional budget for an
        // expensive read and capping it would silently change what the node
        // executes. What is bounded is only what we are willing to PAY for — an
        // uncapped caller-declared ceiling let the node that supplies `gasConsumed`
        // (which receives `meta.gasLimit` in the command) sit just below it and book
        // ~474,000,000 pondus for a single failed read. A LOWER override is
        // published as-is: it is genuinely the ceiling that command carried.
        c.set("meteredGasCeiling", Math.min(gasLimit, operatorCeiling));
      } catch (err) {
        return respondRelayError(c, err);
      }

      const body = buildLocalCommand(code, {
        chainId,
        gasLimit,
        ...(parsed.data !== undefined ? { data: parsed.data } : {}),
        ...(parsed.sender !== undefined ? { sender: parsed.sender } : {}),
      });
      const pair = resolveReadPair(deps);
      if (!pair) {
        // No hub feed and an empty Upload Pool → nothing to read from.
        return c.json(
          {
            code: "pythia_no_read_node",
            error:
              "no read node available — the hub feed is off/down and the Upload Pool is empty",
          },
          503,
        );
      }
      const { primary, fallback } = pair;

      try {
        const response = await dial(
          {
            chainId,
            buildRequest: (host) => [
              localReadPath(host, chainId),
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body,
              },
            ],
          },
          {
            primary,
            fallback,
            fetchImpl: deps.fetchImpl,
            // Stash which node served the read, for per-slot usage attribution
            // (the reporter joins it to an operator; non-hub ids never earn).
            onServed: (node) => c.set("servedSlotId", node.id),
          },
        );
        return passthrough(response);
      } catch (err) {
        return respondRelayError(c, err);
      }
    },
  );
}
