import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getServerResolver } from "@ancientpantheon/khronoton-core/server";
import { PythLedger } from "../../pyth/ledger.js";
import {
  PYTH_FLUSH_RESOLVER,
  createPythFlushResolver,
  registerPythFlushResolver,
} from "./pythFlushResolver.js";
import { setPythiaSelfConsumer, PYTHIA_SELF_CONSUMER } from "./meteredRuntime.js";

const tmp: string[] = [];
function ledgerAt(iso: string): PythLedger {
  const dir = mkdtempSync(join(tmpdir(), "pyth-flush-"));
  tmp.push(dir);
  return new PythLedger({ filePath: join(dir, "l.json"), flushMs: 0, clock: () => new Date(iso) });
}
afterEach(() => {
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
  setPythiaSelfConsumer(() => PYTHIA_SELF_CONSUMER); // reset the module-level getter
});

describe("pyth-flush server resolver", () => {
  it("resolve() fills the `entries` payload from the ledger + carries a drain token", () => {
    const l = ledgerAt("2026-08-03T08:00:00.000Z");
    l.recordRead(10);
    const r = createPythFlushResolver(l);
    const { payload, plan } = r.resolve();
    const entries = payload.entries as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(1);
    // Numbers are encoded as EXPLICIT Pact values — a raw JS number is rejected in a
    // Pact command, and read-msg needs the {int}/{decimal} tags to reproduce the
    // on-chain object{…PythFlushEntry} schema's integer/decimal fields.
    expect(entries[0].day).toEqual({ int: "3" }); // day ordinal (epoch 2026-08-01)
    expect(entries[0]["iz-complete"]).toBe(false); // a bool — no wrapper
    expect(entries[0].petitions).toEqual({ int: "1" });
    expect(entries[0].pondus).toEqual({ decimal: "10" }); // decimal even when whole
    expect(plan).toHaveLength(1); // the token, forwarded to settle
  });

  it("encodes EVERY numeric field with its Pact type — pondus as {decimal} (incl. a whole value), the six counters as {int}", () => {
    const l = ledgerAt("2026-08-03T08:00:00.000Z");
    l.recordRead(40.538); // a fractional pondus
    l.recordSend(true, 500); // +1 transaction, +500 gas-reserved
    l.recordSend(false, 800); // +1 failed-transaction, +800 wasted-gas-reserved
    const entry = createPythFlushResolver(l).resolve().payload.entries as Array<Record<string, unknown>>;
    expect(entry[0]).toEqual({
      day: { int: "3" },
      "iz-complete": false,
      petitions: { int: "1" },
      pondus: { decimal: "40.538" },
      transactions: { int: "1" },
      "gas-reserved": { int: "500" },
      "failed-transactions": { int: "1" },
      "wasted-gas-reserved": { int: "800" },
    });
  });

  it("settle() drains the ledger (confirmed-success path)", () => {
    const l = ledgerAt("2026-08-03T08:00:00.000Z");
    l.recordRead(10);
    const r = createPythFlushResolver(l);
    const { plan } = r.resolve();
    expect(l.total().petitions).toBe(1); // resolve did not mutate
    r.settle(plan);
    expect(l.total().petitions).toBe(0); // settled → drained
  });

  it("resolve() carries `executor` — the deployed PythiaLedgerV4.A_Flush requires it (patron/executor canon 2.2, CAP_EnforceAccountOwnership) and the on-chain call was rejecting with 'the argument is list but the expected type is string' because nothing supplied it", () => {
    setPythiaSelfConsumer(() => "₱.test-standard-account");
    const l = ledgerAt("2026-08-03T08:00:00.000Z");
    l.recordRead(10);
    const { payload } = createPythFlushResolver(l).resolve();
    expect(payload.executor).toBe("₱.test-standard-account");
  });

  it("falls back to the PYTHIA_SELF_CONSUMER label when Pythia's own self dual-link isn't active yet (consistent with meterChainRuntime's own attribution fallback)", () => {
    const l = ledgerAt("2026-08-03T08:00:00.000Z");
    l.recordRead(10);
    const { payload } = createPythFlushResolver(l).resolve();
    expect(payload.executor).toBe(PYTHIA_SELF_CONSUMER);
  });

  it("registers under the canonical `pyth-flush` name for the tick to find", () => {
    const l = ledgerAt("2026-08-03T08:00:00.000Z");
    registerPythFlushResolver(l);
    const reg = getServerResolver(PYTH_FLUSH_RESOLVER);
    expect(reg?.kind).toBe("single-tx");
  });
});
