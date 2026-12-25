import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type BatchItemState = "queued" | "placed" | "mined" | "expired-undelivered";

export interface BatchItem {
  index: number;
  /** Raw signed command. Cleared (`undefined`) once `mined` or `expired-undelivered`. */
  cmd: unknown;
  /** Opaque caller-supplied tag, stored and echoed back, never interpreted. */
  referenceTag?: string;
  state: BatchItemState;
  /** Set once `placed`. */
  requestKey?: string;
  /** Set once `placed`. */
  targetId?: string;
}

export interface BatchStatus {
  batchId: string;
  chainId: number;
  /** `null` until `finalize()` has succeeded. */
  total: number | null;
  finalized: boolean;
  queued: number;
  placed: number;
  mined: number;
  expiredUndelivered: Array<{ index: number; referenceTag?: string }>;
}

interface BatchRecord {
  batchId: string;
  chainId: number;
  total: number | null;
  finalized: boolean;
  items: BatchItem[];
}

/**
 * Durable, per-item custody of a batch of signed commands from the moment
 * they're received until each is either mined or provably unmineable
 * (TTL expired before ever placed). File-backed, atomic temp+rename —
 * same pattern as `PlacementStore` (`apps/pythia/src/broadcast/placements.ts`).
 *
 * A batch is created, appended to across many small chunks (so no one
 * oversized request risks losing the whole batch on a dropped connection),
 * then finalized once the caller has sent everything. `BatchFiller` (a
 * separate component) drives items `queued -> placed -> mined`, or
 * `queued -> expired-undelivered` when an item's own TTL has already
 * passed before it was ever placed.
 */
export class BatchStore {
  private batches: Record<string, BatchRecord> = {};
  private readonly filePath: string;

  constructor(opts: { filePath: string }) {
    this.filePath = opts.filePath;
    this.load();
  }

  private load(): void {
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        this.batches = parsed as Record<string, BatchRecord>;
      }
    } catch {
      // Absent/invalid → empty.
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.batches, null, 2));
    renameSync(tmp, this.filePath);
  }

  /** Register a new, empty, unfinalized batch for a chain; returns its batchId. */
  create(chainId: number): string {
    const batchId = randomUUID();
    this.batches[batchId] = { batchId, chainId, total: null, finalized: false, items: [] };
    this.persist();
    return batchId;
  }

  /**
   * Append a chunk of items to a batch. Refuses (appending nothing) for an
   * unknown batchId or a batch that's already finalized — chunked ingestion
   * stops accepting more the moment the caller has said "that's everything."
   */
  append(
    batchId: string,
    items: Array<{ cmd: unknown; referenceTag?: string }>,
  ): { accepted: number } | { error: string } {
    const record = this.batches[batchId];
    if (!record) return { error: `unknown batchId: ${batchId}` };
    if (record.finalized) return { error: `batch already finalized: ${batchId}` };

    for (const { cmd, referenceTag } of items) {
      record.items.push({
        index: record.items.length,
        cmd,
        referenceTag,
        state: "queued",
      });
    }
    this.persist();
    return { accepted: items.length };
  }

  /**
   * Mark a batch complete at `totalExpected` items. Refuses (without marking
   * finalized) if the count appended so far doesn't match — the caller can
   * keep appending more chunks, or retry finalize once it does.
   */
  finalize(batchId: string, totalExpected: number): { ok: true; total: number } | { error: string } {
    const record = this.batches[batchId];
    if (!record) return { error: `unknown batchId: ${batchId}` };
    if (record.items.length !== totalExpected) {
      return {
        error: `totalExpected ${totalExpected} does not match ${record.items.length} items appended so far`,
      };
    }
    record.finalized = true;
    record.total = totalExpected;
    this.persist();
    return { ok: true, total: totalExpected };
  }

  /** Live counts + finalize state for one batch, or undefined if unknown. */
  status(batchId: string): BatchStatus | undefined {
    const record = this.batches[batchId];
    if (!record) return undefined;

    const expiredUndelivered: Array<{ index: number; referenceTag?: string }> = [];
    let queued = 0;
    let placed = 0;
    let mined = 0;
    for (const item of record.items) {
      if (item.state === "queued") queued++;
      else if (item.state === "placed") placed++;
      else if (item.state === "mined") mined++;
      else expiredUndelivered.push({ index: item.index, referenceTag: item.referenceTag });
    }

    return {
      batchId: record.batchId,
      chainId: record.chainId,
      total: record.total,
      finalized: record.finalized,
      queued,
      placed,
      mined,
      expiredUndelivered,
    };
  }

  /** The still-queued items of one batch, in index order. */
  queuedItems(batchId: string): BatchItem[] {
    const record = this.batches[batchId];
    if (!record) return [];
    return record.items.filter((item) => item.state === "queued");
  }

  /** Every queued item across every batch, each tagged with its own batchId/chainId. */
  allQueuedAcrossBatches(): Array<{ batchId: string; chainId: number; item: BatchItem }> {
    const result: Array<{ batchId: string; chainId: number; item: BatchItem }> = [];
    for (const record of Object.values(this.batches)) {
      for (const item of record.items) {
        if (item.state === "queued") {
          result.push({ batchId: record.batchId, chainId: record.chainId, item });
        }
      }
    }
    return result;
  }

  /** Every placed item across every batch, each tagged with its own batchId. */
  allPlacedAcrossBatches(): Array<{ batchId: string; item: BatchItem }> {
    const result: Array<{ batchId: string; item: BatchItem }> = [];
    for (const record of Object.values(this.batches)) {
      for (const item of record.items) {
        if (item.state === "placed") {
          result.push({ batchId: record.batchId, item });
        }
      }
    }
    return result;
  }

  private findItem(batchId: string, index: number): BatchItem | undefined {
    return this.batches[batchId]?.items.find((item) => item.index === index);
  }

  /** The item was accepted by a target node — moves queued -> placed. */
  markPlaced(batchId: string, index: number, requestKey: string, targetId: string): void {
    const item = this.findItem(batchId, index);
    if (!item) return;
    item.state = "placed";
    item.requestKey = requestKey;
    item.targetId = targetId;
    this.persist();
  }

  /** The item is confirmed mined — its signed bytes serve no further purpose. */
  markMined(batchId: string, index: number): void {
    const item = this.findItem(batchId, index);
    if (!item) return;
    item.state = "mined";
    item.cmd = undefined;
    this.persist();
  }

  /** The item's own TTL expired before it was ever placed — never submitted, not even once. */
  markExpired(batchId: string, index: number): void {
    const item = this.findItem(batchId, index);
    if (!item) return;
    item.state = "expired-undelivered";
    item.cmd = undefined;
    this.persist();
  }

  /**
   * Recycle a `placed` item (dead node, stalled) back to `queued` so the
   * ordinary filler loop places it on a different node next tick. Keeps
   * `item.cmd` — it's still needed to resubmit elsewhere.
   */
  requeue(batchId: string, index: number): void {
    const item = this.findItem(batchId, index);
    if (!item) return;
    item.state = "queued";
    this.persist();
  }
}
