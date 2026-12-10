import { getCodexCronoton, listStepsForCronoton } from "@ancientpantheon/khronoton-core/server";
import type { CodexCronotonRow, CodexCronotonStepRow, Database } from "@ancientpantheon/khronoton-core/server";
import { getKhronotonDb } from "./db.js";

/**
 * projectCronotonToChainJson — a hand-written chain-JSON projection, because
 * khronoton-core 0.31.0 ships no equivalent in `/server` (only
 * `commitChainedCronoton`/`simulateChainBody` live there). Mirrors the Hub's own
 * two-tier `chain-json-projection.ts`/`detail-to-chain-json.ts` shape (read as
 * reference, not copied verbatim — this reads Pythia's OWN persisted row shape via
 * `getCodexCronoton`/`listStepsForCronoton`, not a Hub-specific DAO):
 *
 *   - No step rows → a plain single-tx cronoton. `isChained: false`, and `document`
 *     is the 1-step projection built directly from the parent row's own fields —
 *     the same shape the chained `ChainedBuilder`/Raw-JSON view expects for EVERY
 *     one of Pythia's cronotons today.
 *   - ≥1 step row → a real chain. `isChained: true`, `document.steps` carries the
 *     real step rail (in `step_index` order), plus `document.singleTxFirst` when
 *     the parent's own `pact_code` is non-empty (an inert step-only parent commits
 *     with `pact_code: ""` — see khronoton-core's `chained-store`).
 *
 * Returns `null` when the id doesn't resolve to any row.
 */

export interface ChainJsonProjection {
  document: Record<string, unknown>;
  isChained: boolean;
}

interface Opts {
  db?: Database;
}

/** Build the one `mode: "single"` step from the parent row's own fields. */
function singleStepFromRow(row: CodexCronotonRow): Record<string, unknown> {
  const step: Record<string, unknown> = { mode: "single" };
  if (typeof row.pact_code === "string" && row.pact_code.trim()) step.pactCode = row.pact_code;
  step.config = JSON.parse(row.config_json);
  if (row.payload_json) {
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    if (payload && Object.keys(payload).length > 0) step.payload = payload;
  }
  step.gasPayer = JSON.parse(row.gas_payer_json);
  const signers = JSON.parse(row.signers_json) as unknown[];
  if (Array.isArray(signers) && signers.length > 0) step.signers = signers;
  return step;
}

/** The 1-step projection for a plain single-tx cronoton (no step rows). */
function singleTxDocument(row: CodexCronotonRow): Record<string, unknown> {
  const spec: Record<string, unknown> = { name: row.name };
  if (typeof row.description === "string" && row.description.trim()) {
    spec.description = row.description.trim();
  }
  if (row.external_fireable === 1) {
    spec.externalFireable = true;
  } else {
    spec.schedule = { mode: row.schedule_mode, config: JSON.parse(row.schedule_config_json) };
  }
  if (row.server_resolver) spec.serverResolver = row.server_resolver;
  spec.steps = [singleStepFromRow(row)];
  return spec;
}

/** Map one persisted step row to the canonical chain-JSON step object (the
 *  inverse of the chained commit path's `insertStep`). */
function stepRowToJson(row: CodexCronotonStepRow): Record<string, unknown> {
  const step: Record<string, unknown> = { mode: row.mode };
  if (row.yield_as) step.yieldAs = row.yield_as;
  if (row.mode === "planner") {
    if (row.planner_name) step.plannerName = row.planner_name;
    if (row.planner_params_json) step.plannerParams = JSON.parse(row.planner_params_json);
  } else if (typeof row.pact_code === "string" && row.pact_code.trim()) {
    step.pactCode = row.pact_code;
  }
  if (row.config_json) step.config = JSON.parse(row.config_json);
  if (row.payload_json) {
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    if (payload && Object.keys(payload).length > 0) step.payload = payload;
  }
  if (row.gas_payer_json) step.gasPayer = JSON.parse(row.gas_payer_json);
  if (row.signers_json) {
    const signers = JSON.parse(row.signers_json) as unknown[];
    if (Array.isArray(signers) && signers.length > 0) step.signers = signers;
  }
  if (row.idempotent) step.idempotent = true;
  return step;
}

/** The chained projection: the real step rail + (iff the parent carries a
 *  non-empty pact_code) its single-tx-first variant. */
function chainedDocument(row: CodexCronotonRow, steps: CodexCronotonStepRow[]): Record<string, unknown> {
  const spec: Record<string, unknown> = { name: row.name };
  if (typeof row.description === "string" && row.description.trim()) {
    spec.description = row.description.trim();
  }
  if (row.external_fireable === 1) {
    spec.externalFireable = true;
  } else {
    spec.schedule = { mode: row.schedule_mode, config: JSON.parse(row.schedule_config_json) };
  }
  if (typeof row.pact_code === "string" && row.pact_code.trim()) {
    spec.singleTxFirst = {
      pactCode: row.pact_code,
      config: JSON.parse(row.config_json),
      ...(row.payload_json ? { payload: JSON.parse(row.payload_json) as Record<string, unknown> } : {}),
      gasPayer: JSON.parse(row.gas_payer_json),
      signers: JSON.parse(row.signers_json),
    };
  }
  spec.steps = steps.map(stepRowToJson);
  return spec;
}

export async function projectCronotonToChainJson(id: string, opts: Opts = {}): Promise<ChainJsonProjection | null> {
  const db: Database = opts.db ?? getKhronotonDb();
  const row = getCodexCronoton(id, { db });
  if (!row) return null;

  const steps = listStepsForCronoton(id, { db });
  if (steps.length === 0) {
    return { isChained: false, document: singleTxDocument(row) };
  }
  return { isChained: true, document: chainedDocument(row, steps) };
}
