/**
 * A cmd's own TTL expiry, read from its signed `meta.creationTime`/`meta.ttl`
 * (seconds) — a pre-filter so `BatchFiller` never wastes a mempool slot on an
 * item that has already missed its deadline, per design.md step 3. This is
 * NOT the authoritative check: the chain itself always has final say, so any
 * field that can't be confidently read returns `false` (attempt it) rather
 * than `true` (discard it) — see {@link isExpired}'s doc below.
 */

/**
 * Whether `cmd`'s own declared TTL has definitely passed as of `nowSeconds`.
 * Mirrors `routes/broadcast.ts`'s `declaredGas()` defensive try/catch-return-
 * safe-default shape: any missing/unparseable/non-numeric field returns
 * `false`, never `true` — an item is only ever marked expired when both
 * `meta.creationTime` and `meta.ttl` are present and numeric AND
 * `nowSeconds` is strictly greater than `creationTime + ttl`.
 *
 * Boundary: `nowSeconds === creationTime + ttl` returns `false` (not yet
 * expired). This is a deliberate, conservative choice — erring toward
 * attempting the submission one tick longer rather than discarding an item
 * early that the chain might still accept; the chain is always the final
 * arbiter either way.
 */
export function isExpired(cmd: unknown, nowSeconds: number): boolean {
  if (typeof cmd !== "object" || cmd === null) return false;
  const cmdField = (cmd as { cmd?: unknown }).cmd;
  if (typeof cmdField !== "string") return false;
  try {
    const parsed = JSON.parse(cmdField) as {
      meta?: { creationTime?: unknown; ttl?: unknown };
    };
    const creationTime = parsed.meta?.creationTime;
    const ttl = parsed.meta?.ttl;
    if (typeof creationTime !== "number" || typeof ttl !== "number") return false;
    return nowSeconds > creationTime + ttl;
  } catch {
    return false;
  }
}
