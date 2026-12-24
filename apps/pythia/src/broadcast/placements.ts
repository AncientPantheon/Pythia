import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * A single broadcast target that accepted a request key — enough to identify
 * which node (admin Upload Pool or non-admin Observation Pool) ended up with
 * the command, for later fleet-mempool-observer / mempool-reconciliation use.
 */
export interface PlacementRecord {
  targetId: string;
  url: string;
  pool: string;
}

export interface PlacementEntry {
  placements: PlacementRecord[];
  placedAt: string;
}

/**
 * File-backed record of which broadcast target(s) accepted each request key.
 * Atomic temp+rename, modelled on `TxSenderStore`'s `persist()`
 * (`apps/pythia/src/txsenders/store.ts`). On-disk shape is a JSON object
 * keyed by request key (not an array like `TxSenderStore`) since lookups are
 * always by requestKey — this keeps `record()`/`get()` O(1) and avoids a
 * linear scan per read.
 */
export class PlacementStore {
  private entries: Record<string, PlacementEntry> = {};
  private readonly filePath: string;

  constructor(opts: { filePath: string }) {
    this.filePath = opts.filePath;
    this.load();
  }

  private load(): void {
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        this.entries = parsed as Record<string, PlacementEntry>;
      }
    } catch {
      // Absent/invalid → empty.
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.entries, null, 2));
    renameSync(tmp, this.filePath);
  }

  /** Record the target(s) that accepted a request key, stamped with now(). */
  record(requestKey: string, placements: PlacementRecord[]): void {
    this.entries[requestKey] = { placements, placedAt: new Date().toISOString() };
    this.persist();
  }

  /** The recorded placement(s) for a request key, or undefined if never recorded. */
  get(requestKey: string): PlacementEntry | undefined {
    return this.entries[requestKey];
  }

  /** Every recorded request key and its placement(s) — a shallow copy so a
   * caller can't mutate internal state. */
  all(): Record<string, PlacementEntry> {
    return { ...this.entries };
  }
}
