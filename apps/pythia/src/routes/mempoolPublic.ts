import type { Hono } from "hono";
import { NODE_MEMPOOL_CAPACITY } from "../broadcast/batchFiller.js";
import type { MempoolKeyView, MempoolLoadRollup } from "../broadcast/mempoolObserver.js";
import { PYTHIA_VALIDATION } from "./errorEnvelope.js";

/** One anonymised node row. See {@link registerMempoolPublic} for why this
 * carries a RATIO and a flag rather than any absolute count. */
export interface MempoolNodeLoad {
  share: number;
  pilingUp: boolean;
}

export interface MempoolPublicDeps {
  /**
   * The observer, narrowed to the two primitives a PUBLIC request may cost:
   * a one-pass rollup and a direct index hit. `snapshot()` is deliberately NOT
   * part of this type — it materialises a 7-field view per cached key, and both
   * routes here are anonymous and unthrottled, so using it would make every
   * request cost all of the gateway's historical traffic (the cache keeps mined
   * keys on purpose, for `/admin/mempool`).
   */
  observer: {
    load(): MempoolLoadRollup;
    lookup(requestKey: string): MempoolKeyView | undefined;
  };
  /**
   * The CURRENT broadcast fleet (the composition root passes
   * `() => resolveBroadcastTargets(...)` — the same expression `BatchFiller`
   * uses, so the public view and the filler can never disagree about what the
   * fleet is). Node count comes from here and NEVER from the observer: it only
   * holds keys it has SEEN, so an idle node is absent from it entirely, which
   * would shrink the capacity denominator and overstate congestion exactly when
   * the fleet is healthy.
   *
   * REQUIRED on purpose: a default would make an unwired call site publish
   * `capacity: 0, utilisation: 0, nodeLoad: []` — a plausible-looking "healthy,
   * idle fleet" readout rather than an obvious failure. A compile error is the
   * only honest reading of a missing fleet.
   */
  targets: () => Array<{ id: string }>;
}

/** A node's unmined load as a fraction of the busiest node's, at 2 decimals —
 * floored at 0.01 for any node that actually holds something, so `0` is
 * reserved for "holds nothing". See the call site for why that matters. */
function shareOf(unmined: number, busiest: number): number {
  if (unmined === 0) return 0;
  return Math.max(0.01, Math.round((unmined / busiest) * 100) / 100);
}

/** Rank order for the anonymised node rows: hottest share first, then
 * piling-up ahead of not, so two reads of an UNCHANGED rollup can never
 * disagree. Rows that tie on both fields are value-identical by construction,
 * so a stable sort finishes the ordering. */
function byLoadDescending(a: MempoolNodeLoad, b: MempoolNodeLoad): number {
  return b.share - a.share || Number(b.pilingUp) - Number(a.pilingUp);
}

/**
 * Register the PUBLIC mempool view, mirroring `registerPools`'s
 * (`apps/pythia/src/routes/pools.ts`) reasoning exactly: the boundary is drawn
 * at **identity**, not at data volume.
 *
 * - `GET /api/mempool` — fleet congestion, per-pool totals and per-node load
 *   bars. The node rows are labelled by RANK on the client, carrying no id, no
 *   URL, no pool and no index that could be correlated across refreshes. That
 *   is the whole anonymisation: `/api/pools` already refuses to publish the
 *   URLs of admin-added Upload senders or individual hub slots, and because a
 *   relay depends on exactly two Upload nodes, node identity plus live load
 *   would together point straight at the fleet's delivery chokepoint.
 *
 *   Each row therefore publishes a **share of the busiest node's unmined load**
 *   and a piling-up flag — never an absolute count. An earlier shape shipped
 *   per-row `pending`/`mined` integers, and `mined` never decreases (the
 *   observer keeps resolved keys for the admin view, and now evicts only on the
 *   placement-retention window), so the triple was a stable fingerprint: a
 *   poller could match rows across refreshes and build a per-node time series,
 *   which is precisely what rank-labelling claims to prevent. Worse, the same
 *   body carries the per-pool totals, so a row whose `mined` moved by k when
 *   `upload.mined` moved by k identified an Upload-Pool node — and the seed
 *   Upload URLs are already public on `/api/pools`. A ratio against a MOVING
 *   peak is not an identifier and carries no differential an observer can
 *   attribute to a pool.
 *
 *   Stated plainly: this is proportionate, not absolute. `pending`-driven
 *   shares still churn, so short-window tracking of a hot node is reduced, not
 *   eliminated. The exact integers stay in `fleet` and the per-pool objects,
 *   where they were already public and carry no per-node attribution.
 *
 * - `GET /api/mempool/key/:requestKey` — status + timing for one key,
 *   deliberately omitting `targetId`, `url` AND `pool`.
 *
 *   The honest threat model, because an earlier version of this comment got it
 *   wrong: a request key is published in the chain's own block payloads, so an
 *   observer does not need to enumerate 43-char hashes — it HARVESTS keys from
 *   recent blocks. And what a 200 here adds is the one thing the chain does not
 *   say: that **this gateway** relayed that transaction. So the endpoint does
 *   leak gateway-attribution for any key an observer can read off the chain.
 *
 *   It is accepted, but the increment is real and should not be waved away:
 *   `GET /pyth` is ungated and already publishes `byConsumer()` — WHICH NAMED
 *   CONSUMERS route through Pythia and in what volume — so the aggregate
 *   picture is out. This endpoint adds a different axis, confirming INDIVIDUAL
 *   transactions and thereby linking a specific on-chain account to this
 *   gateway, which `/pyth` does not do. It stands because answering "is my
 *   transaction stuck" without an API key is the point of the view, and what
 *   comes back is read-only status with no topology, amount or counterparty.
 *   The exposure scales with how many harvested keys someone probes, so the
 *   mitigation is a budget rather than a redesign (scope to keys the caller's
 *   own connector key placed, or rate-limit per IP — see docs/work/backlog.md).
 *   Which NODE or POOL carried it is Pythia's topology and stays private.
 */
export function registerMempoolPublic(app: Hono, deps: MempoolPublicDeps): void {
  app.get("/api/mempool", (c) => {
    const { totals, byTarget } = deps.observer.load();
    const targets = deps.targets();

    // One row per CURRENT target (idle nodes included, or the distribution lies
    // by omission); a key whose target has left the fleet is counted into no
    // row rather than resurrecting one.
    const unmined = targets.map((t) => byTarget.get(t.id)?.unmined ?? 0);
    const busiest = Math.max(0, ...unmined);
    const nodeLoad: MempoolNodeLoad[] = targets
      .map((t, i) => ({
        // A fully-resolved (or idle) fleet divides by zero; every row reads 0
        // rather than NaN/Infinity, which the landing page would render raw.
        //
        // The 0.01 floor is not cosmetic: the panel renders `share: 0` as the
        // word "idle", so `0` has to mean "holds nothing" and ONLY that. One
        // key against a 300-key peak is 0.0033, which rounds to 0 at 2dp and
        // would print "idle" for a node that is not idle. `fmtUtilisation`
        // already refuses the same lie at fleet level ("<0.1%" rather than a
        // flat 0%); per-node share agrees with it. Rounding alone hides this
        // below a ~200-key peak, where 0.005 happens to round half-up to 0.01.
        share: busiest === 0 ? 0 : shareOf(unmined[i], busiest),
        pilingUp: (byTarget.get(t.id)?.pilingUp ?? 0) > 0,
      }))
      .sort(byLoadDescending);

    const { upload, observation } = totals;
    const pending = upload.pending + observation.pending;
    const pilingUp = upload.pilingUp + observation.pilingUp;
    const capacity = NODE_MEMPOOL_CAPACITY * targets.length;
    // Occupancy is UNMINED, i.e. pending + piling-up — not `pending` alone. A
    // piling-up key is simply one that has been pending past the stall
    // threshold; it still holds the slot it was placed in, and `BatchFiller`
    // already subtracts it from a target's headroom for exactly that reason
    // (`status === "pending" || status === "piling-up"`). Dividing by `pending`
    // alone made a fleet whose every key was stuck report "0 pending · 0.0%
    // utilisation" while 23 keys sat unresolved — the headline reading idle at
    // the one moment it must not. A mined key occupies nothing and is excluded.
    const occupied = pending + pilingUp;

    return c.json({
      fleet: {
        pending,
        mined: upload.mined + observation.mined,
        pilingUp: upload.pilingUp + observation.pilingUp,
        capacity,
        nodes: targets.length,
        // An empty fleet divides by zero; the landing page renders this number
        // directly, so it must read 0, never NaN or Infinity.
        utilisation: capacity === 0 ? 0 : occupied / capacity,
      },
      upload,
      observation,
      nodeLoad,
    });
  });

  app.get("/api/mempool/key/:requestKey", (c) => {
    const hit = deps.observer.lookup(c.req.param("requestKey"));
    if (!hit) {
      return c.json({ code: PYTHIA_VALIDATION, error: "unknown request key" }, 404);
    }
    return c.json({
      requestKey: hit.requestKey,
      status: hit.status,
      placedAt: hit.placedAt,
      ...(hit.blockHeight === undefined ? {} : { blockHeight: hit.blockHeight }),
    });
  });
}
