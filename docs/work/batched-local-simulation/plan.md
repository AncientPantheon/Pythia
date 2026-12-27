# batched-local-simulation — Plan

Design: `./design.md`. Request: `docs/HANDOFF-ouronetui-batched-local-simulation.md`.

## Contract pinned across tasks (do not improvise these)

- Route: `POST /stoachain/simulate-batch`, exported as
  `registerSimulateBatch(app: Hono, deps: SimulateBatchDeps): void`
  from `apps/pythia/src/routes/simulateBatch.ts`, where
  `SimulateBatchDeps extends RelayDeps { maxConcurrency?: number }`.
- Path constant: `export const SIMULATE_PATH = /^\/([^/]+)\/simulate-batch$/;` in
  `apps/pythia/src/stats/operational.ts` (NEW constant — do not widen `OPERATIONAL_PATH` or
  `RELAY_WRITE_PATH`).
- Per-command attribution context var:
  ```ts
  simulatedSlots: Array<{ slotId: string; gasUsed: number; responseBytes: number }>
  ```
  set by the route via `c.set("simulatedSlots", …)`, one entry per SERVED command (a command that
  never reached a node contributes no entry). Declared in the route's `declare module "hono"`
  block alongside the existing `servedSlotId`.
- Count cap: `export const MAX_SIMULATE_CMDS = 200;` in `simulateBatch.ts`.
- Default concurrency: `export const DEFAULT_SIMULATE_CONCURRENCY = 16;`

## Wave 1 (parallel)

### T1 — the route
Files: `apps/pythia/src/routes/simulateBatch.ts` (new), `apps/pythia/src/routes/simulateBatch.test.ts` (new).
Covers design §Approach, §Fan-out, decisions 2 and 3; acceptance 1-6, 8.

### T2 — gate + per-command metering
Files: `apps/pythia/src/stats/operational.ts`, `apps/pythia/src/connectors/auth/gateMiddleware.ts`,
`apps/pythia/src/connectors/auth/gateMiddleware.test.ts`, `apps/pythia/src/pyth/meter.ts`,
`apps/pythia/src/pyth/meter.test.ts`.
Covers design decision 1 and §Per-slot attribution; acceptance 5, 7.

### T3 — wiring, healthz, consumer docs
Files: `apps/pythia/src/index.ts`, `apps/pythia/src/routes/healthz.ts`,
`apps/pythia/src/routes/healthz.test.ts`, `docs/SPEC-pythia-transaction-intake.md`.
Covers design §Observability; acceptance 9.

## Wave 2 (orchestrator)
Full-suite verification, a live wall-clock measurement of 220 against the real fleet, review pass,
release, and the reply to the OuronetUI agent.
