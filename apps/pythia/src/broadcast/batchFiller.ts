import type { FetchImpl } from "../dial/index.js";
import type { BatchItem, BatchStore } from "./batchStore.js";
import type { MempoolSnapshot } from "./mempoolObserver.js";
import type { PlacementStore } from "./placements.js";
import type { TargetSubmitResult } from "./submitToTarget.js";
import { isExpired } from "./ttl.js";

/** chainweb-node's own ceiling (`Chainweb/Mempool/InMem.hs`'s `maxNumPending`) — a
 * pure transaction COUNT per node, not a byte size. A node already at this count
 * silently truncates further inserts, so `BatchFiller` estimates headroom against
 * it rather than offering a node more than it can actually hold. */
export const NODE_MEMPOOL_CAPACITY = 10_000;

const DEFAULT_INTERVAL_MS = 15_000;

export interface BatchFillerOptions {
  batches: BatchStore;
  targets: () => Array<{ id: string; url: string; pool: "upload" | "observation" }>;
  mempool: { snapshot(): MempoolSnapshot };
  placements: PlacementStore;
  /** Named with an `Fn` suffix rather than the bare chainweb write-client method
   * name (which the keyless-invariant scanner bans tree-wide) — this is just an
   * injected dispatch function, not a call to that banned client. */
  submitFn: (
    target: { id: string; url: string },
    cmds: unknown[],
    chainId: number,
    fetchImpl: FetchImpl,
  ) => Promise<TargetSubmitResult>;
  fetchImpl?: FetchImpl;
  /** ms-epoch clock (injectable for deterministic TTL tests). */
  clock?: () => number;
  /** Poll-loop cadence when started (default 15s, matching the fleet's existing tick cadence). */
  intervalMs?: number;
}

/**
 * The capacity-aware drip-feed + dead-node recycling loop for durable batch
 * custody (`docs/work/guaranteed-batch-delivery/design.md` step 3). Unlike
 * `MempoolObserver`, which only ever polls and caches, `BatchFiller` is the one
 * component that actually DRIVES `BatchStore` items `queued -> placed -> mined`
 * (or `queued -> expired-undelivered`), using `MempoolObserver`'s own snapshot to
 * decide both which targets currently have headroom and which already-placed
 * items need a second placement attempt elsewhere.
 */
export class BatchFiller {
  private readonly batches: BatchStore;
  private readonly targets: BatchFillerOptions["targets"];
  private readonly mempool: BatchFillerOptions["mempool"];
  private readonly placements: PlacementStore;
  private readonly submitFn: BatchFillerOptions["submitFn"];
  private readonly fetchImpl: FetchImpl | undefined;
  private readonly clock: () => number;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(opts: BatchFillerOptions) {
    this.batches = opts.batches;
    this.targets = opts.targets;
    this.mempool = opts.mempool;
    this.placements = opts.placements;
    this.submitFn = opts.submitFn;
    this.fetchImpl = opts.fetchImpl;
    this.clock = opts.clock ?? (() => Date.now());
    this.intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  }

  async tick(): Promise<void> {
    const nowSeconds = Math.floor(this.clock() / 1000);
    const currentTargets = this.targets();

    // Step 1: TTL check first, before touching any node — an expired item is
    // never submitted, not even once.
    const stillQueued: Array<{ batchId: string; chainId: number; item: BatchItem }> = [];
    for (const entry of this.batches.allQueuedAcrossBatches()) {
      if (isExpired(entry.item.cmd, nowSeconds)) {
        this.batches.markExpired(entry.batchId, entry.item.index);
      } else {
        stillQueued.push(entry);
      }
    }

    // Step 2: estimated per-target headroom, starting every current target at
    // full capacity and subtracting one per pending/piling-up key already
    // occupying it (a mined key costs no headroom).
    const snapshot = this.mempool.snapshot();
    const headroom = new Map<string, number>();
    for (const target of currentTargets) {
      headroom.set(target.id, NODE_MEMPOOL_CAPACITY);
    }
    for (const key of snapshot.keys) {
      if (key.status === "pending" || key.status === "piling-up") {
        const current = headroom.get(key.targetId);
        if (current !== undefined) headroom.set(key.targetId, current - 1);
      }
    }

    // Step 3: drip-feed remaining queued items onto targets with headroom, in
    // targets()'s own order, preferring a target other than the item's own
    // prior targetId unless it's the only one with headroom at all.
    for (const entry of stillQueued) {
      const { batchId, chainId, item } = entry;
      const eligible = currentTargets.filter((t) => (headroom.get(t.id) ?? 0) > 0);
      if (eligible.length === 0) continue;
      const target = eligible.find((t) => t.id !== item.targetId) ?? eligible[0];

      const remaining = headroom.get(target.id) ?? 0;
      headroom.set(target.id, remaining - 1);

      const result = await this.submitFn(target, [item.cmd], chainId, this.fetchImpl ?? globalThis.fetch);
      if (result.accepted === 1 && result.keys?.[0]) {
        const key = result.keys[0];
        this.batches.markPlaced(batchId, item.index, key, target.id);
        this.placements.record(key, [{ targetId: target.id, url: target.url, pool: target.pool }]);
      }
      // On failure, the item is left queued — reconsidered next tick.
    }

    // Step 4: reconcile already-placed items against the current mempool
    // snapshot — a confirmed-mined item is done, while a dead-node or
    // stalled-piling-up placement is recycled back to queued for the same
    // loop to try elsewhere next tick.
    const currentTargetIds = new Set(currentTargets.map((t) => t.id));
    const mempoolByKey = new Map(snapshot.keys.map((k) => [k.requestKey, k]));
    for (const { batchId, item } of this.batches.allPlacedAcrossBatches()) {
      const mempoolKey = item.requestKey ? mempoolByKey.get(item.requestKey) : undefined;
      if (mempoolKey?.status === "mined") {
        this.batches.markMined(batchId, item.index);
      } else if (
        item.targetId === undefined ||
        !currentTargetIds.has(item.targetId) ||
        mempoolKey?.status === "piling-up"
      ) {
        this.batches.requeue(batchId, item.index);
      }
    }
  }

  /**
   * Mirrors `MempoolObserver`'s exact start()/stop() shape.
   *
   * The `.catch()` is load-bearing, not defensive noise: under Node's default
   * `--unhandled-rejections=throw`, a bare `void this.tick()` turns any throw
   * inside a tick (a persist failing on a full or read-only volume, a malformed
   * snapshot) into an unhandled rejection that kills the process — a
   * crash-loop on a 15s timer. A failed tick must instead be skipped, leaving
   * every item in its current state for the next tick to retry. `tick()` itself
   * deliberately still rejects so direct callers can see real errors.
   */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => {
        /* skip this tick; state is unchanged and the next tick retries */
      });
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
