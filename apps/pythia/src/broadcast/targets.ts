import type { TxSenderStore } from "../txsenders/store.js";
import type { NodePool } from "../pool/nodePool.js";

/**
 * Default gas ceiling for a broadcast target when none is configured — the
 * chain's real consensus block-gas limit (`_versionMaxBlockGasLimit` for
 * StoaChain), not a per-operator tuning knob. See
 * `docs/work/broadcast-partition-send/design.md`'s 2026-12-25 correction:
 * every node, admin and non-admin, is configured with this same figure, so a
 * command the chain itself would accept fits every node identically.
 */
export const DEFAULT_GAS_LIMIT = 2_000_000;

/**
 * One delivery target for `broadcast()` — either an admin Upload Pool sender
 * or a non-admin Observation Pool hub slot. `gasLimit` is what caps which
 * commands this target's shard may receive (see `design.md` step 3).
 */
export interface BroadcastTarget {
  id: string;
  url: string;
  pool: "upload" | "observation";
  gasLimit: number;
}

/**
 * The unified broadcast target list: every ENABLED Upload Pool sender (its own
 * `gasLimit`, defaulted when the admin hasn't set one), followed by every
 * current Observation Pool hub slot (always `DEFAULT_GAS_LIMIT` — no per-slot
 * override exists for non-admin nodes). Upload targets are ordered as
 * `txSenders.list()` returns them (seeds first, then admin-added newest-first,
 * enabled ones only); observation targets are ordered as `pool.usableHubSlots()`
 * returns them.
 */
export function resolveBroadcastTargets(deps: {
  txSenders: TxSenderStore;
  pool: NodePool;
}): BroadcastTarget[] {
  const upload: BroadcastTarget[] = deps.txSenders
    .list()
    .filter((sender) => sender.enabled)
    .map((sender) => ({
      id: sender.id,
      url: sender.url,
      pool: "upload" as const,
      gasLimit: sender.gasLimit ?? DEFAULT_GAS_LIMIT,
    }));

  const observation: BroadcastTarget[] = deps.pool.usableHubSlots().map((slot) => ({
    id: slot.id,
    url: slot.url,
    pool: "observation" as const,
    gasLimit: DEFAULT_GAS_LIMIT,
  }));

  return [...upload, ...observation];
}
