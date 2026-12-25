/**
 * The two request-path constants shared by the stats/pyth meters, the connector gate,
 * and the effective-key seam. Extracted into their own leaf module so `effectiveKey.ts`
 * can use them WITHOUT importing `middleware.ts` (which imports `effectiveKey.ts` back) —
 * i.e. to break what would otherwise be a `middleware ↔ effectiveKey` import cycle.
 * `middleware.ts` re-exports both, so existing `from "./middleware.js"` importers are
 * unaffected.
 */

/** Only the three operational verbs are counted/gated — `/{chain}/{read|send|poll}`.
 * Health, connectors, `/api/*`, and static assets deliberately do NOT match. */
export const OPERATIONAL_PATH = /^\/([^/]+)\/(read|send|poll)$/;

/**
 * The fleet-broadcast write lanes: `/{chain}/broadcast` and the `/{chain}/batch…`
 * family (`batch`, `batch/<id>`, `batch/<id>/append`, `batch/<id>/finalize`).
 *
 * These carry the SAME relay privilege as `send` — broadcast fans a caller's signed
 * commands out across the whole node fleet, and batch additionally takes durable
 * custody of those commands on the `/data` volume — so they must clear the same
 * connector gate. They are kept SEPARATE from `OPERATIONAL_PATH` on purpose: that
 * constant also drives the stats + Pyth meters, whose per-request accounting assumes
 * a single-command `send`/`read`/`poll` response shape. Folding these multi-command
 * lanes in there would feed the earnings ledger shapes it was never designed for;
 * metering them correctly is its own piece of work (see CHANGELOG 3.3.14).
 */
export const RELAY_WRITE_PATH =
  /^\/([^/]+)\/(broadcast|batch)(?:\/[^/]+(?:\/(?:append|finalize))?)?$/;

/** Header a consumer sends to identify itself for usage attribution + gating. */
export const CONSUMER_HEADER = "x-pythia-key";
