import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitCodexCronoton, insertStep } from "@ancientpantheon/khronoton-core/server";
import { getKhronotonDb } from "./db.js";
import { projectCronotonToChainJson } from "./chainJsonProjection.js";

type Glob = { __pythiaKhronotonDb?: { close?: () => void } };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pythia-chainjson-"));
  process.env.PYTHIA_KHRONOTON_DIR = join(dir, "kh");
  (globalThis as Glob).__pythiaKhronotonDb = undefined;
});
afterEach(() => {
  (globalThis as Glob).__pythiaKhronotonDb?.close?.(); // release the sqlite handle before rm
  (globalThis as Glob).__pythiaKhronotonDb = undefined;
  delete process.env.PYTHIA_KHRONOTON_DIR;
  rmSync(dir, { recursive: true, force: true });
});

describe("projectCronotonToChainJson", () => {
  it("returns null for an unknown id (no row to project)", async () => {
    const db = getKhronotonDb();
    const out = await projectCronotonToChainJson("no-such-id", { db });
    expect(out).toBeNull();
  });

  it("projects a single-tx cronoton (no step rows) to isChained:false with the 1-step shape", async () => {
    const db = getKhronotonDb();
    const { id } = commitCodexCronoton(
      {
        name: "Daily Pyth Flush",
        description: "flushes the pyth ledger",
        pactCode: "(pyth.flush)",
        config: { chainId: "0", gasPrice: 0, gasLimit: 1500, autoGasLimit: false, ttl: 600 },
        payload: { executor: "₱.test" },
        gasPayer: { type: "gas-station" },
        signers: [{ publicKey: "a".repeat(64), capabilityMode: "pure", capabilities: "" }],
        scheduleMode: "every-n-minutes",
        scheduleConfig: { mode: "every-n-minutes", startDate: "2026-01-01T00:00:00.000Z", intervalMinutes: 5 },
        createdBy: "u1",
      },
      { db },
    );

    const out = await projectCronotonToChainJson(id, { db });
    expect(out).toEqual({
      isChained: false,
      document: {
        name: "Daily Pyth Flush",
        description: "flushes the pyth ledger",
        schedule: {
          mode: "every-n-minutes",
          config: { mode: "every-n-minutes", startDate: "2026-01-01T00:00:00.000Z", intervalMinutes: 5 },
        },
        steps: [
          {
            mode: "single",
            pactCode: "(pyth.flush)",
            config: { chainId: "0", gasPrice: 0, gasLimit: 1500, autoGasLimit: false, ttl: 600 },
            payload: { executor: "₱.test" },
            gasPayer: { type: "gas-station" },
            signers: [{ publicKey: "a".repeat(64), capabilityMode: "pure", capabilities: "" }],
          },
        ],
      },
    });
  });

  it("projects a cronoton with 2 step rows to isChained:true, steps in order, plus singleTxFirst from the parent's own non-empty pact_code", async () => {
    const db = getKhronotonDb();
    const { id } = commitCodexCronoton(
      {
        name: "Chained Example",
        description: null,
        pactCode: "(parent.single-tx-first)",
        config: { chainId: "0", gasPrice: 0, gasLimit: 2000, autoGasLimit: false, ttl: 600 },
        payload: {},
        gasPayer: { type: "gas-station" },
        signers: [],
        scheduleMode: "every-n-minutes",
        scheduleConfig: { mode: "every-n-minutes", startDate: "2026-01-01T00:00:00.000Z", intervalMinutes: 5 },
        createdBy: "u1",
      },
      { db },
    );

    insertStep(
      {
        codexCronotonId: id,
        stepIndex: 0,
        mode: "single",
        pactCode: "(step.zero)",
        config: { chainId: "0" },
        gasPayer: { type: "gas-station" },
      },
      { db },
    );
    insertStep(
      {
        codexCronotonId: id,
        stepIndex: 1,
        mode: "single",
        pactCode: "(step.one)",
        config: { chainId: "0" },
        gasPayer: { type: "gas-station" },
        yieldAs: "y1",
      },
      { db },
    );

    const out = await projectCronotonToChainJson(id, { db });
    expect(out?.isChained).toBe(true);
    const document = out?.document as Record<string, unknown>;
    const steps = document.steps as Array<Record<string, unknown>>;
    expect(steps).toHaveLength(2);
    expect(steps[0].pactCode).toBe("(step.zero)");
    expect(steps[1].pactCode).toBe("(step.one)");
    expect(steps[1].yieldAs).toBe("y1");
    // The parent row's own non-empty pact_code is the single-tx-first variant.
    expect(document.singleTxFirst).toMatchObject({ pactCode: "(parent.single-tx-first)" });
  });
});
