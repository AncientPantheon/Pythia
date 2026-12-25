import { getBroadcastDb, closeBroadcastDb, PLACEMENT_RETENTION_MS, type BroadcastDb } from "./db.js";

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

/** One `placements` row as SQLite hands it back. */
interface PlacementRow {
  request_key: string;
  targets: string;
  placed_at: string;
}

/**
 * SQLite-backed record of which broadcast target(s) accepted each request key.
 *
 * Shares one handle (and therefore one transaction scope) with `BatchStore` when both are
 * constructed on the same `filePath` — see `./db.ts`. Nothing is cached in memory: every
 * method reads or writes the `placements` table directly, so a million recorded keys cost
 * an indexed lookup rather than a full-file `JSON.parse` at boot.
 */
export class PlacementStore {
  private readonly filePath: string;

  constructor(opts: { filePath: string }) {
    this.filePath = opts.filePath;
    // Open eagerly so the schema exists before the first read, and so a store built
    // on an existing file is immediately usable.
    getBroadcastDb(this.filePath);
  }

  /**
   * This store's handle. Re-fetched per call: it is a cache hit, and it makes *this*
   * file the one `withBroadcastTransaction` wraps even when another path was opened
   * more recently. Matching `BatchStore` is load-bearing, not cosmetic — a handle
   * frozen at construction would be dead after either store's `close()` evicted it,
   * while the other store silently reopened, breaking the one-connection-per-path
   * invariant that place-and-record atomicity rests on.
   */
  private get db(): BroadcastDb {
    return getBroadcastDb(this.filePath);
  }

  /** Record the target(s) that accepted a request key, stamped with now(). */
  record(requestKey: string, placements: PlacementRecord[]): void {
    // REPLACE because a retried delivery attempt may record the same key again;
    // the latest placement wins, exactly as the previous keyed-object store did.
    this.db
      .prepare(
        "INSERT OR REPLACE INTO placements (request_key, targets, placed_at, placed_at_ms) VALUES (?, ?, ?, ?)",
      )
      .run(requestKey, JSON.stringify(placements), new Date().toISOString(), Date.now());
  }

  /** The recorded placement(s) for a request key, or undefined if never recorded. */
  get(requestKey: string): PlacementEntry | undefined {
    const row = this.db
      .prepare("SELECT request_key, targets, placed_at FROM placements WHERE request_key = ?")
      .get(requestKey) as PlacementRow | undefined;
    return row ? toEntry(row) : undefined;
  }

  /** Every recorded request key and its placement(s). */
  all(): Record<string, PlacementEntry> {
    const rows = this.db.prepare("SELECT request_key, targets, placed_at FROM placements").all() as PlacementRow[];
    const entries: Record<string, PlacementEntry> = {};
    for (const row of rows) entries[row.request_key] = toEntry(row);
    return entries;
  }

  /**
   * Drop placements older than {@link PLACEMENT_RETENTION_MS}, returning how many rows
   * went. Pruned on *placement* age, not mined time: past 2.5 × the chain's max TTL a
   * request key is necessarily resolved (mined, expired, or dead), so no mined-time
   * column — and no `MempoolObserver` change — is needed to know the row is safe to drop.
   */
  prune(nowMs: number): number {
    return this.db
      .prepare("DELETE FROM placements WHERE placed_at_ms < ?")
      .run(nowMs - PLACEMENT_RETENTION_MS).changes;
  }

  /** Close the shared handle, so the next open reads from disk. */
  close(): void {
    closeBroadcastDb(this.filePath);
  }
}

/** Rebuild the `{placements, placedAt}` shape callers see from one stored row. */
function toEntry(row: PlacementRow): PlacementEntry {
  return { placements: JSON.parse(row.targets) as PlacementRecord[], placedAt: row.placed_at };
}
