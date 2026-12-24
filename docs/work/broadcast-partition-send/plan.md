## Wave 1

- [ ] T1: Add an optional `gasLimit` field to `TxSender` so an Upload Pool
      sender can declare its own gas ceiling — done when: `TxSender` in
      `apps/pythia/src/txsenders/store.ts` gains `gasLimit?: number`; a new
      test in `apps/pythia/src/txsenders/store.test.ts` constructs a
      `TxSenderStore` against a temp file pre-seeded with one sender object
      carrying `"gasLimit": 1800000` in its JSON, calls `list()`, and asserts
      the returned entry's `.gasLimit === 1800000`; a second test asserts a
      sender added via `add()` (no `gasLimit` passed) has `.gasLimit`
      `undefined` (admin sets it by hand-editing the file in v1, `add()` does
      not set a default); `npm test -w @ancientpantheon/pythia -- txsenders/store`
      passes.
  - files: `apps/pythia/src/txsenders/store.ts`, `apps/pythia/src/txsenders/store.test.ts`

- [ ] T2: Add `NodePool.usableHubSlots()` returning the full current hub-slot
      list (not one rotating pair) — done when: `apps/pythia/src/pool/nodePool.ts`
      gains a public method `usableHubSlots(): DialNode[]` that returns the
      private `hubSlots` array as-is (same objects `pickReadPair()`'s primary
      leg already rotates across); a new test in
      `apps/pythia/src/pool/nodePool.test.ts` builds a `NodePool` with a fake
      `HubServiceClient` whose `fetchNodes()` resolves `{ slots: [3 distinct
      HubSlot objects], advertised: [], refreshAfter: 0 }`, calls
      `await pool.refreshNow()`, then asserts `pool.usableHubSlots()` returns
      all 3 (by `.id`), not just one pair; a second test asserts a fresh
      `NodePool` with no client configured (or before any successful
      `refreshNow()`) returns `[]` from `usableHubSlots()`;
      `npm test -w @ancientpantheon/pythia -- pool/nodePool` passes.
  - files: `apps/pythia/src/pool/nodePool.ts`, `apps/pythia/src/pool/nodePool.test.ts`

- [ ] T3: Create `PlacementStore` — a file-backed record of which broadcast
      target(s) accepted each request key — done when: new
      `apps/pythia/src/broadcast/placements.ts` exports
      `interface PlacementRecord { targetId: string; url: string; pool: string }`
      and `class PlacementStore` with constructor `{ filePath: string }`,
      method `record(requestKey: string, placements: PlacementRecord[]): void`
      that persists atomically (write to `${filePath}.tmp` via
      `writeFileSync` then `renameSync` onto `filePath`, creating the parent
      directory with `mkdirSync(dirname(filePath), { recursive: true })`
      first — the exact pattern already used by
      `apps/pythia/src/txsenders/store.ts`'s private `persist()`), and method
      `get(requestKey: string): { placements: PlacementRecord[]; placedAt: string } | undefined`.
      New `apps/pythia/src/broadcast/placements.test.ts` covers: (1)
      `record()` then `get()` on the same instance returns the exact
      placements array passed in, with a `placedAt` ISO timestamp string; (2)
      a SECOND `PlacementStore` instance constructed with the same `filePath`
      (after the first instance's `record()` call completed) sees the same
      data via `get()` — proving it round-trips through disk, not just
      memory; (3) `get()` on a request key never recorded returns `undefined`.
      `npm test -w @ancientpantheon/pythia -- broadcast/placements` passes.
  - files: `apps/pythia/src/broadcast/placements.ts`, `apps/pythia/src/broadcast/placements.test.ts`

- [ ] T4: Add `PythiaClient.broadcast()` and its types, as a new method
      alongside (never modifying) `send()` — done when:
      `packages/pythia-client/src/types.ts` gains:
      ```ts
      export interface BroadcastInput { chainId?: number; cmds: unknown[]; }
      export interface BroadcastPerSource {
        sourceId: string;
        url: string;
        pool: "upload" | "observation";
        shardSize: number;
        accepted: number;
        failure?: string;
      }
      export interface BroadcastResult {
        chainId: number;
        requestKeys: (string | null)[];
        excludedByGas: number[];
        perSource: BroadcastPerSource[];
      }
      export const BROADCAST_RECOMMENDED_THRESHOLD = 50;
      ```
      `packages/pythia-client/src/client.ts` gains
      `async broadcast(input: BroadcastInput): Promise<BroadcastResult>` that
      POSTs `{ cmds: input.cmds }` (plus `chainId` when provided, same
      optional-field pattern as the existing `send()` method immediately
      above it) to `/stoachain/broadcast` via `this.transport.postJson(...)`,
      calls `this.assertOk(response)` (unlike `send()`/`relayResult`, this is
      Pythia's OWN structured JSON, not a verbatim node passthrough, so a
      non-2xx is always one of Pythia's typed errors), and returns
      `response.body as BroadcastResult`. New tests in
      `packages/pythia-client/src/client.test.ts`: (1) `broadcast()` posts to
      `/stoachain/broadcast` with the right body shape (mirroring the existing
      `send()` tests' structure in this file); (2) a non-2xx response causes
      `broadcast()` to reject with the mapped typed error (same assertion
      style as the existing `send()`/`read()` error tests); (3) calling
      `send()` immediately before/after in the same test file still passes
      unmodified — confirms no shared-state regression.
      `npm test -w @ancientpantheon/pythia-client -- client` passes.
  - files: `packages/pythia-client/src/types.ts`, `packages/pythia-client/src/client.ts`, `packages/pythia-client/src/client.test.ts`

## Wave 2 (depends on Wave 1)

- [ ] T5: Create `resolveBroadcastTargets()` — the unified admin + non-admin
      target list — done when: new `apps/pythia/src/broadcast/targets.ts`
      exports `export const DEFAULT_GAS_LIMIT = 2_000_000;`,
      `export interface BroadcastTarget { id: string; url: string; pool: "upload" | "observation"; gasLimit: number; }`,
      and
      `export function resolveBroadcastTargets(deps: { txSenders: TxSenderStore; pool: NodePool }): BroadcastTarget[]`
      that returns: for every ENABLED sender from `deps.txSenders.list()`
      (uses T1's `TxSender.gasLimit` field), one `BroadcastTarget` with
      `pool: "upload"` and `gasLimit: sender.gasLimit ?? DEFAULT_GAS_LIMIT`;
      PLUS for every slot from `deps.pool.usableHubSlots()` (T2), one
      `BroadcastTarget` with `pool: "observation"` and
      `gasLimit: DEFAULT_GAS_LIMIT` always (no per-slot override exists for
      non-admin nodes). Order: all upload targets first (in `list()`'s own
      order), then all observation targets. New
      `apps/pythia/src/broadcast/targets.test.ts` covers: (1) a
      `TxSenderStore` with 2 enabled senders (one with an explicit
      `gasLimit: 1800000` in its seed data, one without) and a `NodePool`
      with 3 slots from a fake `HubServiceClient` (same fixture shape as
      T2's test, after `await pool.refreshNow()`) yields exactly 5 targets:
      2 tagged `pool: "upload"` with `gasLimit` `1800000` and `2000000`
      respectively, 3 tagged `pool: "observation"` each with `gasLimit`
      `2000000`; (2) a DISABLED upload sender (via `setEnabled(id, false)`)
      is excluded from the result; (3) an empty `TxSenderStore` and a
      `NodePool` with no refresh yields `[]`.
      `npm test -w @ancientpantheon/pythia -- broadcast/targets` passes.
  - files: `apps/pythia/src/broadcast/targets.ts`, `apps/pythia/src/broadcast/targets.test.ts`

## Wave 3 (depends on Wave 1 T3, Wave 2 T5)

- [ ] T6: Register `POST /stoachain/broadcast` — partitioned, gas-aware,
      parallel-delivery broadcast — done when: new
      `apps/pythia/src/routes/broadcast.ts` exports
      `export interface BroadcastDeps { txSenders: TxSenderStore; pool: NodePool; placements: PlacementStore; fetchImpl?: FetchImpl; }`
      and
      `export function registerBroadcast(app: Hono, deps: BroadcastDeps): void`
      registering `POST /stoachain/broadcast` with this exact behavior:

      1. Body limit via `bodyLimit({ maxSize: MAX_RELAY_BODY_BYTES, ... })`,
         same 413-on-oversize behavior as `registerSend` in
         `apps/pythia/src/routes/send.ts`.
      2. Parse `{ chainId?, cmds }`; validate with `assertChainId(parsed.chainId)`
         and a non-empty `cmds` array, both via `PythiaValidationError` → 400
         `{ code: "pythia_validation", error }`, exactly mirroring
         `registerSend`'s validation block — NO targets are resolved and NO
         fetch happens on a validation failure.
      3. Resolve targets via
         `resolveBroadcastTargets({ txSenders: deps.txSenders, pool: deps.pool })`
         (T5). If the result is `[]`, respond 503
         `{ code: "pythia_no_broadcast_target", error: "no broadcast target available — the Upload Pool and Observation Pool are both empty" }`
         with NO fetch, mirroring `registerSend`'s empty-pool 503 shape.
      4. For each cmd at index `i`, determine its declared gas: parse
         `JSON.parse(cmd.cmd).meta?.gasLimit`; if `cmd.cmd` is missing,
         unparseable, or `meta.gasLimit` is not a number, treat declared gas
         as `0` (never excluded on a parse failure — gas-awareness degrades
         gracefully, it never blocks a submission outright).
      5. Eligible targets for cmd `i` = every target whose `gasLimit >=`
         that declared gas. If empty, record `i` in `excludedByGas` and set
         `requestKeys[i] = null` — this cmd is never sent anywhere.
      6. Otherwise assign cmd `i` to exactly one eligible target using a
         single cursor shared across all cmds in the call: starting at the
         cursor's current position in the FULL target list (from T5, in its
         returned order), scan forward (wrapping around) until reaching a
         target that is in cmd `i`'s eligible set; assign cmd `i` to that
         target; then advance the shared cursor by exactly 1 position
         (regardless of which target was actually chosen) before moving to
         cmd `i+1` — this keeps the common case (every target equally
         eligible) a plain round-robin spread while still degrading
         correctly when some targets are excluded for a specific cmd.
      7. Group assigned cmds into one shard array per target (preserving
         each cmd's original relative order within its shard). For every
         target with a non-empty shard, build
         `POST <target.url>/chainweb/0.0/stoa/chain/<chainId>/pact/api/v1/send`
         with body `JSON.stringify({ cmds: shard })` (same path-construction
         shape as `send.ts`'s private `sendPath` helper — define a local
         equivalent in `broadcast.ts`, do not import from or modify
         `send.ts`). Fire every target's POST together via
         `Promise.allSettled`, each wrapped with
         `AbortSignal.timeout(DEFAULT_DIAL_TIMEOUT_MS)` (imported from
         `../dial/index.js`) — plain parallel `fetchImpl` calls, NOT
         `dial()`/`dialNodes()` (no sequential failover between targets).
      8. Per settled result: on a fulfilled 2xx response, parse the body as
         `{ requestKeys: string[] }`; if that shape doesn't hold (parse
         failure, missing/wrong-length array), treat the whole target as
         failed with `failure: "invalid response shape"` and `accepted: 0`;
         otherwise set `requestKeys[originalIndex] = key` for each cmd in
         that shard (by position) and set that target's `perSource.accepted = shard.length`.
         On a fulfilled non-2xx or a rejected (thrown) settle, set
         `perSource.failure` to the response status/body or the thrown
         error's message, `accepted: 0`, and every cmd in that shard keeps
         `requestKeys[originalIndex] = null` — NOT retried on any other
         target in this call (resubmission-elsewhere is `mempool-reconciliation`,
         a later topic).
      9. For every cmd whose `requestKeys[i]` is a real string (not `null`),
         call `deps.placements.record(requestKeys[i], [{ targetId, url, pool }])`
         for the one target it landed on.
      10. Respond 200 with
          `{ chainId, requestKeys, excludedByGas, perSource }` — this route
          NEVER returns 502; partial per-target failure is visible only in
          `perSource`.

      Wire it into `apps/pythia/src/index.ts`: add
      `import { registerBroadcast } from "./routes/broadcast.js";`,
      `import { PlacementStore } from "./broadcast/placements.js";`, a new
      `export const placementStore = new PlacementStore({ filePath: process.env.BROADCAST_PLACEMENTS_FILE || "./pythia-broadcast-placements.json" });`
      placed immediately after the existing `txSenderStore` export, and
      `registerBroadcast(app, { txSenders: txSenderStore, pool: nodePool, placements: placementStore });`
      immediately after the existing `registerSend(app, { store: txSenderStore });`
      line — `registerSend`'s own line and behavior are untouched.

      New `apps/pythia/src/routes/broadcast.test.ts` (mirroring
      `apps/pythia/src/routes/send.test.ts`'s `appWith`/`nodeOk`/`post`
      helper style, built with explicit `txSenders`/`pool`/`placements`
      test doubles rather than the real stores) covers:
      - 2 targets, 4 cmds with no `meta.gasLimit` → each target's captured
        POST body contains exactly 2 cmds (round-robin spread), and the
        response's `requestKeys` has length 4 matching input order.
      - A cmd declaring `meta.gasLimit` above one target's `gasLimit` but
        within another's is placed ONLY on the eligible target — the
        ineligible target's captured POST body never contains it, and that
        exclusion produces no entry in that target's `perSource.failure`.
      - A cmd declaring `meta.gasLimit` above EVERY target's `gasLimit` →
        `excludedByGas` contains its index, its `requestKeys` entry is
        `null`, and no fetch is made containing that cmd.
      - One target's fetch rejects (throws) while another's succeeds → the
        route still responds 200 (never 502); the failed target's shard
        cmds have `requestKeys[i] === null`, its `perSource` entry carries a
        `failure` string, and the succeeding target's cmds get real keys.
      - A successful call causes `placements.record(key, [...])` to be
        called once per accepted key with the correct `targetId`/`url`/`pool`
        (assert via the test double's call log).
      - Missing/empty `cmds` → 400 `pythia_validation`, no fetch (mirrors
        `send.test.ts`).
      - Both `txSenders` and `pool` resolve to zero targets → 503
        `pythia_no_broadcast_target`, no fetch.
      - An over-limit body → 413, no fetch (mirrors `send.test.ts`).

      `npm test -w @ancientpantheon/pythia -- routes/broadcast` passes, then
      the full gates: `npm run build -w @ancientpantheon/pythia-client`,
      `npm run build -w @ancientpantheon/pythia`,
      `npm test -w @ancientpantheon/pythia-client`,
      `npm test -w @ancientpantheon/pythia` all green — the last of these
      includes `apps/pythia/tests/keyless-invariant.test.ts`, which must
      still report zero violations against the real tree (the new files use
      only `fetch`/`node:fs`/`node:crypto` and relative imports, nothing
      banned). `apps/pythia/src/routes/send.ts` and
      `apps/pythia/src/routes/send.test.ts` are untouched — diff them against
      `origin/main` to confirm.
  - files: `apps/pythia/src/routes/broadcast.ts`, `apps/pythia/src/routes/broadcast.test.ts`, `apps/pythia/src/index.ts`
