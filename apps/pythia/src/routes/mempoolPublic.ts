import type { Hono } from "hono";
import type { MempoolSnapshot } from "../broadcast/mempoolObserver.js";

export interface MempoolPublicDeps {
  observer: { snapshot(): MempoolSnapshot };
}

/**
 * Register `GET /api/mempool` — a PUBLIC aggregate-only view of the mempool
 * observer, mirroring `registerPools`'s (`apps/pythia/src/routes/pools.ts`)
 * reasoning exactly: expose only per-pool totals, never the individual
 * request keys or node URLs the observer's own `snapshot()` carries.
 */
export function registerMempoolPublic(app: Hono, deps: MempoolPublicDeps): void {
  app.get("/api/mempool", (c) => {
    const snap = deps.observer.snapshot();
    return c.json({ upload: snap.totals.upload, observation: snap.totals.observation });
  });
}
