## Wave 1

- [ ] T1: `BatchStore` — durable, file-backed, per-item custody — done when: new
      `apps/pythia/src/broadcast/batchStore.ts` exports:
      ```ts
      export type BatchItemState = "queued" | "placed" | "mined" | "expired-undelivered";
      export interface BatchItem {
        index: number;
        cmd: unknown;               // raw signed command; cleared on mined/expired
        referenceTag?: string;
        state: BatchItemState;
        requestKey?: string;        // set once placed
        targetId?: string;         // set once placed
      }
      export interface BatchStatus {
        batchId: string;
        chainId: number;
        total: number | null;      // null until finalized
        finalized: boolean;
        queued: number;
        placed: number;
        mined: number;
        expiredUndelivered: Array<{ index: number; referenceTag?: string }>;
      }
      export class BatchStore {
        constructor(opts: { filePath: string });
        create(chainId: number): string;
        append(
          batchId: string,
          items: Array<{ cmd: unknown; referenceTag?: string }>,
        ): { accepted: number } | { error: string };
        finalize(batchId: string, totalExpected: number): { ok: true; total: number } | { error: string };
        status(batchId: string): BatchStatus | undefined;
        queuedItems(batchId: string): BatchItem[];
        allQueuedAcrossBatches(): Array<{ batchId: string; chainId: number; item: BatchItem }>;
        allPlacedAcrossBatches(): Array<{ batchId: string; item: BatchItem }>;
        markPlaced(batchId: string, index: number, requestKey: string, targetId: string): void;
        markMined(batchId: string, index: number): void;       // clears item.cmd
        markExpired(batchId: string, index: number): void;     // clears item.cmd
        requeue(batchId: string, index: number): void;          // placed -> queued, KEEPS item.cmd
      }
      ```
      File-backed with the exact atomic temp+rename pattern already used by
      `apps/pythia/src/txsenders/store.ts`'s `persist()` and
      `apps/pythia/src/broadcast/placements.ts`. `append()` on an unknown
      `batchId` or an already-`finalized` batch returns `{ error: ... }` and
      appends nothing. `finalize()` whose `totalExpected` does not match the
      actual appended count so far returns `{ error: ... }` and does NOT mark
      the batch finalized (the caller can keep appending or retry finalize).
      `markMined`/`markExpired` replace `item.cmd` with `undefined` (freeing
      it) and move the item out of the `queuedItems()`/`allQueuedAcrossBatches()`
      results. `requeue` moves an item from `state: "placed"` back to
      `state: "queued"` WITHOUT touching `item.cmd` — it's still needed to
      resubmit elsewhere.

      New `apps/pythia/src/broadcast/batchStore.test.ts`: (1) `create()` returns
      a batchId; `status()` on an unknown id returns `undefined`; (2) `append()`
      then `status()` shows the right `queued` count and each item's
      `referenceTag`; (3) `finalize()` with a matching count succeeds, sets
      `finalized: true` and `total`; (4) `finalize()` with a WRONG count
      returns `{error}` and leaves `finalized: false`; (5) `append()` after a
      successful `finalize()` returns `{error}` and does not add the item; (6)
      `markMined()` moves an item out of `queued` into the `mined` count AND
      `queuedItems()` no longer returns it; (7) `markExpired()` moves an item
      into `status().expiredUndelivered` carrying its `referenceTag`; (8)
      `requeue()` moves a `placed` item back into `queuedItems()`'s result with
      its ORIGINAL `cmd` content still intact; (9) durability — construct a
      SECOND `BatchStore` on the same `filePath` after the first instance's
      operations and confirm a still-`queued` item's `cmd` is still there;
      (10) `allQueuedAcrossBatches()` returns queued items from TWO DIFFERENT
      batches together (each tagged with its own `batchId`), and excludes an
      item already moved to `placed`/`mined`/`expired-undelivered` in either
      batch; (11) `allPlacedAcrossBatches()` returns only `placed` items
      (across multiple batches), excluding `queued`/`mined`/`expired-undelivered`
      ones.
      `npm test -w @ancientpantheon/pythia -- broadcast/batchStore` passes.
  - files: `apps/pythia/src/broadcast/batchStore.ts`, `apps/pythia/src/broadcast/batchStore.test.ts`

- [ ] T2: Extract `submitShardToTarget()` from `routes/broadcast.ts` so the new
      `BatchFiller` (T5) can reuse the exact same chainweb-submission mechanics
      instead of duplicating them — done when: new
      `apps/pythia/src/broadcast/submitToTarget.ts` exports
      ```ts
      export interface TargetSubmitResult {
        accepted: number;
        keys: string[] | null;   // null = whole shard failed; else length === cmds.length
        failure?: string;
      }
      export async function submitShardToTarget(
        target: { id: string; url: string },
        cmds: unknown[],
        chainId: number,
        fetchImpl: FetchImpl,
      ): Promise<TargetSubmitResult>;
      ```
      containing EXACTLY the logic currently inline inside `registerBroadcast`'s
      `Promise.allSettled` callback in `apps/pythia/src/routes/broadcast.ts`
      (the `sendPath` build, the `fetchImpl` call with
      `AbortSignal.timeout(DEFAULT_DIAL_TIMEOUT_MS)`, the 2xx/non-2xx/thrown
      handling, the `{requestKeys}` response-shape check) — read that file's
      current `Promise.allSettled` block first and lift it verbatim, parameterized
      instead of closed over `target`/`shard`/`deps`. `apps/pythia/src/routes/broadcast.ts`
      is then MODIFIED to call `submitShardToTarget(target, shard.map(s => s.cmd), chainId, fetchImpl)`
      instead of its inline block, translating the returned
      `TargetSubmitResult` into the exact same `perSource`/`requestKeys`/
      `deps.placements.record(...)` bookkeeping it already does — behavior must
      be BYTE-IDENTICAL to before this change.

      New `apps/pythia/src/broadcast/submitToTarget.test.ts`: (1) a 2xx response
      with a matching-length `requestKeys` array → `{accepted: N, keys: [...]}`;
      (2) a non-2xx response → `{accepted: 0, keys: null, failure: ...}`; (3) a
      thrown/rejected fetch → `{accepted: 0, keys: null, failure: ...}`; (4) a
      2xx response with a malformed or wrong-length body →
      `{accepted: 0, keys: null, failure: "invalid response shape"}`.

      The regression guard for this task is `apps/pythia/src/routes/broadcast.test.ts`'s
      EXISTING 8 tests (from the `broadcast-partition-send` topic) — they must
      all still pass UNMODIFIED after the refactor, proving behavior didn't
      change. Do not edit `broadcast.test.ts` unless a test literally cannot
      pass without a change to match the refactor's necessarily-identical
      external behavior (expected: no edits needed).
      `npm test -w @ancientpantheon/pythia -- broadcast/submitToTarget routes/broadcast` passes.
  - files: `apps/pythia/src/broadcast/submitToTarget.ts`, `apps/pythia/src/broadcast/submitToTarget.test.ts`, `apps/pythia/src/routes/broadcast.ts`

- [ ] T3: TTL-expiry check — done when: new `apps/pythia/src/broadcast/ttl.ts`
      exports `export function isExpired(cmd: unknown, nowSeconds: number): boolean`.
      Parses `(cmd as {cmd?:string}).cmd` as JSON (same defensive style as
      `routes/broadcast.ts`'s existing `declaredGas()` — read that function
      first and mirror its try/catch-return-safe-default shape exactly), reads
      `meta.creationTime` and `meta.ttl` (both expected as numbers, seconds);
      returns `true` only when BOTH are present, numeric, and
      `nowSeconds > creationTime + ttl`. Any missing/unparseable/non-numeric
      field returns `false` (never treat an item as expired when its deadline
      can't be confidently read — this is a pre-filter to avoid wasting a
      mempool slot, not the authoritative check; the chain itself is always
      the final arbiter either way, so erring toward "attempt it" is safe).

      New `apps/pythia/src/broadcast/ttl.test.ts`: (1) `nowSeconds` inside the
      `creationTime`..`creationTime+ttl` window → `false`; (2) `nowSeconds`
      past `creationTime + ttl` → `true`; (3) missing `cmd.cmd`, unparseable
      JSON, or missing `meta`/`creationTime`/`ttl` → `false` in every case; (4)
      `nowSeconds === creationTime + ttl` exactly → `false` (not yet expired —
      document this boundary choice in a code comment: conservative, errs
      toward attempting the submission rather than discarding it early).
      `npm test -w @ancientpantheon/pythia -- broadcast/ttl` passes.
  - files: `apps/pythia/src/broadcast/ttl.ts`, `apps/pythia/src/broadcast/ttl.test.ts`

## Wave 2 (depends on Wave 1)

- [ ] T4: Batch ingestion routes — done when: new `apps/pythia/src/routes/batch.ts`
      exports `export interface BatchRouteDeps { store: BatchStore; fetchImpl?: FetchImpl; }`
      and `export function registerBatch(app: Hono, deps: BatchRouteDeps): void`
      registering, all keyless (no auth gate, same as `/stoachain/send` and
      `/stoachain/broadcast`), each with the same `bodyLimit`/`MAX_RELAY_BODY_BYTES`
      413-guard those routes already use:
      - `POST /stoachain/batch` — body `{ chainId? }` (validate with
        `assertChainId`, same 400 `pythia_validation` shape as `broadcast.ts`
        on an invalid value) → `201 { batchId, chainId }` calling
        `deps.store.create(chainId)`.
      - `POST /stoachain/batch/:id/append` — body `{ cmds, referenceTags? }`
        (`cmds` required non-empty array, same validation-before-any-work
        discipline as `broadcast.ts`; when `referenceTags` is present it must
        be the same length as `cmds` or the whole call is rejected 400) →
        calls `deps.store.append(id, items)`; an `{error}` result (unknown
        batch or already finalized) → 404 if unknown batch id
        (`deps.store.status(id)` is `undefined`), else 400; success →
        `200 { accepted }`.
      - `POST /stoachain/batch/:id/finalize` — body `{ totalExpected }`
        (required number) → calls `deps.store.finalize(id, totalExpected)`; an
        `{error}` result → 404 if unknown batch, else 400 with the error
        message (this is the count-mismatch case); success → `200 {ok, total}`.
      - `GET /stoachain/batch/:id` → `deps.store.status(id)`; `undefined` → 404
        `{code: "pythia_validation", error: "unknown batch id"}`; else
        `200 <BatchStatus>`.

      New `apps/pythia/src/routes/batch.test.ts` (mirror
      `apps/pythia/src/routes/broadcast.test.ts`'s `appWith`/`post` helper
      style, using a REAL `BatchStore` against a temp file — same
      `mkdtempSync` pattern `apps/pythia/src/broadcast/placements.test.ts`
      uses — not a mock, since the whole point is exercising the real
      create/append/finalize/status contract end to end): (1) full happy path
      — create, append two chunks, finalize with the correct total, status
      shows `finalized: true`, `queued` equal to total, `mined: 0`; (2) append
      to an unknown batch id → 404; (3) append after finalize → 400; (4)
      finalize with a wrong total → 400, and a SUBSEQUENT correct finalize call
      still succeeds (proving the store wasn't left in a bad state); (5)
      mismatched `cmds`/`referenceTags` lengths → 400, no items appended; (6)
      status on an unknown batch id → 404; (7) an oversized append body → 413.
      `npm test -w @ancientpantheon/pythia -- routes/batch` passes.
  - files: `apps/pythia/src/routes/batch.ts`, `apps/pythia/src/routes/batch.test.ts`

- [ ] T5: `BatchFiller` — the capacity-aware drip-feed + dead-node recycling
      loop — done when: new `apps/pythia/src/broadcast/batchFiller.ts` exports
      ```ts
      export const NODE_MEMPOOL_CAPACITY = 10_000; // chainweb-node InMem.hs maxNumPending — a pure count, not a byte size
      export interface BatchFillerOptions {
        batches: BatchStore;
        targets: () => Array<{ id: string; url: string; pool: "upload" | "observation" }>;
        mempool: { snapshot(): MempoolSnapshot };
        placements: PlacementStore;
        submitFn: (     // named submitFn, not submit — the bare word collides with the
                        // keyless-invariant scanner's banned chainweb-client symbol list
          target: { id: string; url: string },
          cmds: unknown[],
          chainId: number,
          fetchImpl: FetchImpl,
        ) => Promise<TargetSubmitResult>;
        fetchImpl?: FetchImpl;
        clock?: () => number;
        intervalMs?: number;
      }
      export class BatchFiller {
        constructor(opts: BatchFillerOptions);
        tick(): Promise<void>;
        start(): void;
        stop(): void;
      }
      ```
      `tick()`, in order:
      1. For every `{batchId, item}` in `batches.allQueuedAcrossBatches()`:
         if `isExpired(item.cmd, Math.floor(clock() / 1000))` (import from
         `./ttl.js`), call `batches.markExpired(batchId, item.index)` and skip
         it entirely — NEVER pass an expired item to `submit`.
      2. Build a per-target headroom estimate: start every CURRENT target
         (from `opts.targets()`) at `NODE_MEMPOOL_CAPACITY`, then subtract, for
         each entry in `opts.mempool.snapshot().keys` whose `status` is
         `"pending"` or `"piling-up"`, one count from its `targetId`'s running
         total (a key already `"mined"` costs no headroom). Targets at or
         below zero estimated headroom are not offered any NEW placement this
         tick (existing placed items on them are unaffected by this step).
      3. For every remaining non-expired queued item (in index order): pick
         the first target, in `opts.targets()`'s own order, that (a) has
         estimated headroom remaining this tick (decrement a local running
         counter per target as items are assigned within this same tick, so
         one tick doesn't overload a target even though `opts.mempool`'s
         snapshot won't reflect it until the next poll) and (b) is NOT equal
         to the item's own `targetId` field if that field is already set from
         a prior placement (so a requeued item tries a DIFFERENT target this
         time) — UNLESS it is the only target with headroom at all, in which
         case re-trying the same one is better than not trying. Call
         `opts.submit(target, [item.cmd], <the item's batch's chainId>, opts.fetchImpl ?? globalThis.fetch)`.
         On `accepted === 1` with a real key, call
         `batches.markPlaced(batchId, item.index, keys[0], target.id)` and
         `opts.placements.record(keys[0], [{targetId: target.id, url: target.url, pool: target.pool}])`.
         On failure, leave the item queued — it is reconsidered next tick.
      4. For every `{batchId, item}` in `batches.allPlacedAcrossBatches()`: look
         up `item.requestKey` in `opts.mempool.snapshot().keys`. If found with
         `status: "mined"`, call `batches.markMined(batchId, item.index)`. Else
         if NOT found in `opts.targets()`'s current target ids at all (the
         node it was placed on has dropped out of the fleet entirely), OR
         found with `status: "piling-up"`, call
         `batches.requeue(batchId, item.index)`.
      `start()`/`stop()` mirror `MempoolObserver`'s exact shape (default
      `intervalMs` 15000, matching the fleet's existing tick cadence).

      New `apps/pythia/src/broadcast/batchFiller.test.ts`, tick()-direct style
      with injected `clock`/mocked `submit`/canned `batches`/`targets`/`mempool`
      (same convention as `apps/pythia/src/broadcast/mempoolObserver.test.ts`
      and `apps/pythia/src/pyth/txTracker.test.ts` — no real timers): (1) a
      queued item whose `isExpired` check (via a real past `creationTime+ttl`
      in its fixture `cmd`) is true gets `markExpired` called and `submit` is
      NEVER called for it; (2) a queued item under TTL gets `submit` called
      with a currently-eligible target, and on a successful result gets
      `markPlaced` + a `placements.record` call; (3) a target already at (the
      test's injected) full headroom receives NO new placement this tick,
      while a different target with headroom does; (4) a placed item whose
      mempool snapshot reports `"mined"` causes `markMined`; (5) a placed item
      whose `targetId` is absent from the current `targets()` list causes
      `requeue`; (6) a placed item reported `"piling-up"` also causes
      `requeue`; (7) a requeued item (its `targetId` field still set from
      before) is NOT re-offered to that same target on the next `tick()` when
      another target with headroom exists, but IS offered to it when it's the
      only target available.
      `npm test -w @ancientpantheon/pythia -- broadcast/batchFiller` passes.
  - files: `apps/pythia/src/broadcast/batchFiller.ts`, `apps/pythia/src/broadcast/batchFiller.test.ts`

## Wave 3 (depends on Wave 2 T4, T5)

- [ ] T6: Wire `BatchStore`/`BatchFiller`/batch routes into the composition
      root — done when: `apps/pythia/src/index.ts` gains
      `import { BatchStore } from "./broadcast/batchStore.js";`,
      `import { BatchFiller } from "./broadcast/batchFiller.js";`,
      `import { registerBatch } from "./routes/batch.js";`,
      `import { submitShardToTarget } from "./broadcast/submitToTarget.js";`,
      a new
      ```ts
      export const batchStore = new BatchStore({
        filePath: process.env.BATCH_FILE || "./pythia-batches.json",
      });
      export const batchFiller = new BatchFiller({
        batches: batchStore,
        targets: () => resolveBroadcastTargets({ txSenders: txSenderStore, pool: nodePool }),
        mempool: mempoolObserver,
        placements: placementStore,
        submitFn: submitShardToTarget,
      });
      ```
      placed immediately after the existing `mempoolObserver` export (check
      whether `resolveBroadcastTargets` is already imported in `index.ts` —
      it is not yet, since `broadcast.ts`'s own registration only needs
      `registerBroadcast` itself; add the import from `./broadcast/targets.js`).
      `batchFiller.start();` is added immediately after the existing
      `mempoolObserver.start();` line. `registerBatch(app, { store: batchStore });`
      is added immediately after the existing
      `registerBroadcast(app, { txSenders: txSenderStore, pool: nodePool, placements: placementStore });`
      line.

      Verify with the full gate: `npm run build -w @ancientpantheon/pythia-client`,
      `npm run build -w @ancientpantheon/pythia`,
      `npm test -w @ancientpantheon/pythia-client`,
      `npm test -w @ancientpantheon/pythia` all green — including
      `apps/pythia/tests/keyless-invariant.test.ts` (zero violations; every
      new file here only reads/writes `node:fs` and relays caller-signed
      bytes, same as topics 1-2) and `apps/pythia/src/versionConsistency.test.ts`
      (no version bump in this task — that's the separate release-checkpoint
      step after the whole topic is verified). Confirm via
      `git diff --stat origin/main -- apps/pythia/src/routes/send.ts apps/pythia/src/routes/send.test.ts`
      that `send.ts` is untouched (note: `routes/broadcast.ts` WAS legitimately
      modified by T2 in this topic, as an in-project refactor — that diff is
      expected and should NOT be empty; only `send.ts`/`send.test.ts` must be).
  - files: `apps/pythia/src/index.ts`
