import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  assertChainId,
  DEFAULT_DIAL_TIMEOUT_MS,
  PythiaValidationError,
  STOA_NETWORK,
  type FetchImpl,
} from "../dial/index.js";
import type { TxSenderStore } from "../txsenders/store.js";
import type { NodePool } from "../pool/nodePool.js";
import type { PlacementStore } from "../broadcast/placements.js";
import { resolveBroadcastTargets } from "../broadcast/targets.js";
import { MAX_RELAY_BODY_BYTES } from "./relay.js";

export interface BroadcastDeps {
  txSenders: TxSenderStore;
  pool: NodePool;
  placements: PlacementStore;
  /** Injected fetch. Defaults to the global. */
  fetchImpl?: FetchImpl;
}

interface PerSourceResult {
  sourceId: string;
  url: string;
  pool: "upload" | "observation";
  shardSize: number;
  accepted: number;
  failure?: string;
}

/** Build the chainweb /send path for a host + chain. Mirrors `send.ts`'s private
 * `sendPath` helper — kept local rather than imported so `broadcast.ts` stays a
 * sibling of `send.ts`, not a dependent. */
function sendPath(host: string, chainId: number): string {
  return `${host}/chainweb/0.0/${STOA_NETWORK}/chain/${chainId}/pact/api/v1/send`;
}

/** A cmd's declared `meta.gasLimit`, or `0` on any parse failure — gas-awareness
 * degrades gracefully (it never excludes a cmd it can't read), see design.md
 * step 3/T6 step 4. */
function declaredGas(cmd: unknown): number {
  if (typeof cmd !== "object" || cmd === null) return 0;
  const cmdField = (cmd as { cmd?: unknown }).cmd;
  if (typeof cmdField !== "string") return 0;
  try {
    const parsed = JSON.parse(cmdField) as { meta?: { gasLimit?: unknown } };
    const gasLimit = parsed.meta?.gasLimit;
    return typeof gasLimit === "number" ? gasLimit : 0;
  } catch {
    return 0;
  }
}

/**
 * Register `POST /stoachain/broadcast` — a keyless, PARTITIONED broadcast relay
 * over the unified Upload Pool + Observation Pool target list
 * ({@link resolveBroadcastTargets}). Unlike `/stoachain/send` (one Upload-Pool
 * node tried "one after the other"), `broadcast()` splits the caller-SIGNED
 * `cmds` round-robin across every CURRENTLY REACHABLE target — skipping a
 * target for any individual cmd whose declared `meta.gasLimit` exceeds that
 * target's `gasLimit` — and fires every target's shard in PARALLEL
 * (`Promise.allSettled`, no sequential failover between targets). One target's
 * failure never fails the call; it is only visible in `perSource`. Every
 * accepted request key is recorded into `deps.placements` for later
 * fleet-mempool-observer / mempool-reconciliation use. Keyless — Pythia signs
 * nothing and adds nothing to a cmd's own payload.
 */
export function registerBroadcast(app: Hono, deps: BroadcastDeps): void {
  app.post(
    "/stoachain/broadcast",
    bodyLimit({
      maxSize: MAX_RELAY_BODY_BYTES,
      onError: (c: Context) => c.json({ error: "Request body too large" }, 413),
    }),
    async (c) => {
      const parsed = (await c.req.json().catch(() => null)) as {
        chainId?: unknown;
        cmds?: unknown;
      } | null;

      if (parsed === null || typeof parsed !== "object") {
        return c.json(
          { code: "pythia_validation", error: "Request body must be a JSON object" },
          400,
        );
      }

      let chainId: number;
      let cmds: unknown[];
      try {
        chainId = assertChainId(parsed.chainId);
        if (!Array.isArray(parsed.cmds) || parsed.cmds.length === 0) {
          throw new PythiaValidationError(
            "cmds is required and must be a non-empty array",
          );
        }
        cmds = parsed.cmds;
      } catch (err) {
        if (err instanceof PythiaValidationError) {
          return c.json({ code: "pythia_validation", error: err.message }, 400);
        }
        throw err;
      }

      const targets = resolveBroadcastTargets({
        txSenders: deps.txSenders,
        pool: deps.pool,
      });
      if (targets.length === 0) {
        return c.json(
          {
            code: "pythia_no_broadcast_target",
            error:
              "no broadcast target available — the Upload Pool and Observation Pool are both empty",
          },
          503,
        );
      }

      const requestKeys: (string | null)[] = new Array(cmds.length).fill(null);
      const excludedByGas: number[] = [];
      // One shard per target, index-aligned to `targets`; each shard entry keeps
      // the cmd's original index so a result can be written back to `requestKeys`.
      const shards: Array<Array<{ originalIndex: number; cmd: unknown }>> = targets.map(
        () => [],
      );

      // The single cursor shared across every cmd in this call — see T6 step 6.
      let cursor = 0;
      for (let i = 0; i < cmds.length; i++) {
        const gas = declaredGas(cmds[i]);
        const eligible = new Set(
          targets.flatMap((t, idx) => (t.gasLimit >= gas ? [idx] : [])),
        );
        if (eligible.size === 0) {
          excludedByGas.push(i);
          continue;
        }
        let pos = cursor % targets.length;
        while (!eligible.has(pos)) {
          pos = (pos + 1) % targets.length;
        }
        shards[pos].push({ originalIndex: i, cmd: cmds[i] });
        cursor = (cursor + 1) % targets.length;
      }

      const fetchImpl = deps.fetchImpl ?? (globalThis.fetch as FetchImpl);
      const perSource: PerSourceResult[] = [];

      await Promise.allSettled(
        targets.map(async (target, idx) => {
          const shard = shards[idx];
          if (shard.length === 0) return;

          const url = sendPath(target.url, chainId);
          const body = JSON.stringify({ cmds: shard.map((s) => s.cmd) });

          try {
            const response = await fetchImpl(url, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body,
              signal: AbortSignal.timeout(DEFAULT_DIAL_TIMEOUT_MS),
            });

            if (response.status < 200 || response.status >= 300) {
              const text = await response.text().catch(() => "");
              perSource.push({
                sourceId: target.id,
                url: target.url,
                pool: target.pool,
                shardSize: shard.length,
                accepted: 0,
                failure: `status ${response.status}: ${text}`,
              });
              return;
            }

            const text = await response.text();
            let keys: unknown;
            try {
              keys = (JSON.parse(text) as { requestKeys?: unknown }).requestKeys;
            } catch {
              keys = undefined;
            }
            if (
              !Array.isArray(keys) ||
              keys.length !== shard.length ||
              !keys.every((k) => typeof k === "string")
            ) {
              perSource.push({
                sourceId: target.id,
                url: target.url,
                pool: target.pool,
                shardSize: shard.length,
                accepted: 0,
                failure: "invalid response shape",
              });
              return;
            }

            shard.forEach((s, i) => {
              const key = keys[i] as string;
              requestKeys[s.originalIndex] = key;
              deps.placements.record(key, [
                { targetId: target.id, url: target.url, pool: target.pool },
              ]);
            });
            perSource.push({
              sourceId: target.id,
              url: target.url,
              pool: target.pool,
              shardSize: shard.length,
              accepted: shard.length,
            });
          } catch (err) {
            perSource.push({
              sourceId: target.id,
              url: target.url,
              pool: target.pool,
              shardSize: shard.length,
              accepted: 0,
              failure: err instanceof Error ? err.message : String(err),
            });
          }
        }),
      );

      return c.json({ chainId, requestKeys, excludedByGas, perSource }, 200);
    },
  );
}
