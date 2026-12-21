import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PythLedger } from "./ledger.js";
import { createSealReconciler } from "./sealReconciler.js";
import type { NodePool } from "../pool/nodePool.js";
import type { FetchImpl } from "../dial/index.js";

const tmpDirs: string[] = [];
function scratchFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "pyth-seal-"));
  tmpDirs.push(dir);
  return join(dir, "ledger.json");
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Default epoch anchor is 2026-08-01 (ordinal 1), so "2026-08-0N" → ordinal N. */
function ledgerWithDays(days: string[]): PythLedger {
  let iso = `${days[0]}T10:00:00.000Z`;
  const l = new PythLedger({ filePath: scratchFile(), flushMs: 0, clock: () => new Date(iso) });
  for (const d of days) {
    iso = `${d}T10:00:00.000Z`;
    l.recordRead(10);
  }
  return l;
}

/** A node pool stub that always serves the same (dummy) read pair. */
const stubPool = {
  pickReadPair: () => ({ primary: { id: "p", url: "https://node" }, fallback: { id: "f", url: "https://node" } }),
} as unknown as NodePool;

/** A fetch that returns one canned Pact `/local` success body regardless of the request. */
function fetchReturning(data: unknown): FetchImpl {
  return async () => new Response(JSON.stringify({ result: { status: "success", data } }), { status: 200 });
}

describe("PythLedger.flushableDayOrdinals / pruneSealedDays", () => {
  it("lists flushable ordinals ascending", () => {
    const l = ledgerWithDays(["2026-08-01", "2026-08-03", "2026-08-02"]);
    expect(l.flushableDayOrdinals()).toEqual([1, 2, 3]);
  });

  it("prunes exactly the days whose ordinal the predicate seals; persists; keeps the rest", () => {
    const l = ledgerWithDays(["2026-08-01", "2026-08-02", "2026-08-03"]);
    const pruned = l.pruneSealedDays((ord) => ord === 1 || ord === 3);
    expect(pruned.sort()).toEqual(["2026-08-01", "2026-08-03"]);
    expect(l.daily().map((d) => d.day)).toEqual(["2026-08-02"]);
    // reload from disk → the prune persisted
    const reloaded = new PythLedger({ filePath: (l as unknown as { filePath: string }).filePath, flushMs: 0 });
    expect(reloaded.daily().map((d) => d.day)).toEqual(["2026-08-02"]);
  });

  it("prunes nothing (and does not persist-churn) when the predicate seals none", () => {
    const l = ledgerWithDays(["2026-08-02"]);
    expect(l.pruneSealedDays(() => false)).toEqual([]);
    expect(l.daily().map((d) => d.day)).toEqual(["2026-08-02"]);
  });
});

describe("createSealReconciler", () => {
  it("prunes a local day that is sealed on-chain, leaving unsealed ones", async () => {
    const l = ledgerWithDays(["2026-08-01", "2026-08-02"]); // ords 1, 2
    const fetchImpl = fetchReturning({
      "last-day": { int: "2" },
      days: [
        { ord: { int: "1" }, sealed: true },
        { ord: { int: "2" }, sealed: false },
      ],
    });
    const reconcile = createSealReconciler(l, stubPool, fetchImpl);
    const out = await reconcile();
    expect(out.pruned).toEqual(["2026-08-01"]);
    expect(l.daily().map((d) => d.day)).toEqual(["2026-08-02"]);
  });

  it("never prunes a day flagged sealed but beyond the on-chain last-day", async () => {
    const l = ledgerWithDays(["2026-08-01", "2026-08-05"]); // ords 1, 5
    const fetchImpl = fetchReturning({
      "last-day": { int: "3" },
      days: [
        { ord: { int: "1" }, sealed: true }, // sealed and ≤ last-day → prune
        { ord: { int: "5" }, sealed: true }, // sealed but > last-day → guard keeps it
      ],
    });
    const out = await createSealReconciler(l, stubPool, fetchImpl)();
    expect(out.pruned).toEqual(["2026-08-01"]);
    expect(l.daily().map((d) => d.day)).toEqual(["2026-08-05"]);
  });

  it("no-ops without a read when the ledger holds no flushable days", async () => {
    const l = new PythLedger({ filePath: scratchFile(), flushMs: 0 });
    const fetchImpl = vi.fn(fetchReturning({ "last-day": { int: "0" }, days: [] }));
    const out = await createSealReconciler(l, stubPool, fetchImpl as unknown as FetchImpl)();
    expect(out.pruned).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("leaves the ledger untouched and reports an error when no read node is available", async () => {
    const l = ledgerWithDays(["2026-08-01"]);
    const emptyPool = { pickReadPair: () => null } as unknown as NodePool;
    const out = await createSealReconciler(l, emptyPool, fetchReturning({}))();
    expect(out.error).toBeTruthy();
    expect(out.pruned).toEqual([]);
    expect(l.daily().map((d) => d.day)).toEqual(["2026-08-01"]);
  });

  it("reports an error and prunes nothing when the node read fails", async () => {
    const l = ledgerWithDays(["2026-08-01"]);
    const failFetch: FetchImpl = async () =>
      new Response(JSON.stringify({ result: { status: "failure", error: { message: "boom" } } }), { status: 200 });
    const out = await createSealReconciler(l, stubPool, failFetch)();
    expect(out.error).toBe("boom");
    expect(l.daily().map((d) => d.day)).toEqual(["2026-08-01"]);
  });
});
