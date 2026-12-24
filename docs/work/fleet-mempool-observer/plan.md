## Wave 1

- [ ] T1: `PlacementStore.all()` + the new `MempoolObserver` — bundled as one task
      because `all()` is a trivial 3-line accessor whose only purpose is to feed
      the observer being built in the same task; splitting it into its own wave
      would be a wave of pure ceremony — done when:

      **`apps/pythia/src/broadcast/placements.ts`** gains
      `all(): Record<string, PlacementEntry> { return { ...this.entries }; }`
      (a shallow copy so a caller can't mutate internal state). New tests in
      `apps/pythia/src/broadcast/placements.test.ts`: (1) after two `record()`
      calls with different keys, `all()` returns both, keyed correctly, each
      with its own `placements`/`placedAt`; (2) `all()` on a fresh store with
      nothing recorded returns `{}`.

      New **`apps/pythia/src/broadcast/mempoolObserver.ts`** exports:
      ```ts
      export type MempoolStatus = "pending" | "mined" | "piling-up";
      export interface MempoolKeyView {
        requestKey: string;
        status: MempoolStatus;
        targetId: string;
        url: string;
        pool: string;
        placedAt: string;
        blockHeight?: number;
      }
      export interface MempoolPoolTotals { pending: number; mined: number; pilingUp: number; }
      export interface MempoolSnapshot {
        keys: MempoolKeyView[];
        totals: { upload: MempoolPoolTotals; observation: MempoolPoolTotals };
      }
      export type PollConfirmationFn = (
        requestKeys: string[],
      ) => Promise<Map<string, { final: boolean; blockHeight?: number }>>;
      export interface MempoolObserverOptions {
        placements: PlacementStore;
        poll: PollConfirmationFn;
        clock?: () => number;
        pilingUpAfterMs?: number;
        intervalMs?: number;
      }
      export class MempoolObserver {
        constructor(opts: MempoolObserverOptions);
        snapshot(): MempoolSnapshot;
        tick(): Promise<void>;
        start(): void;
        stop(): void;
      }
      ```
      `pilingUpAfterMs` defaults to `5 * 60_000` (matching
      `apps/pythia/src/pyth/txTracker.ts`'s own `DEFAULT_MAX_AGE_MS` — same
      chain, same cadence, already this project's working definition of "too
      long"). `intervalMs` defaults to `15_000` (same as `TxTracker`'s own
      default). For display, a key's `targetId`/`url`/`pool` come from
      `entry.placements[0]` — every `broadcast()` call site records exactly
      one target per key today (pure partition, no replication), so there is
      never more than one to show; this is a documented simplification, not a
      bug, should `placements` ever carry more than one entry in the future.
      `tick()` calls `opts.placements.all()`, builds the list of request keys
      NOT already cached as `"mined"`, calls `opts.poll(...)` on exactly those,
      and updates the internal cache: a key the poll reports `final: true`
      becomes `"mined"` with its `blockHeight`; an unresolved key becomes
      `"piling-up"` when `clock() - placedAt >= pilingUpAfterMs`, else stays
      `"pending"`. `snapshot()` reads the cache (never triggers a network
      call) and also computes `totals` by counting cached keys per `pool`
      value. `start()`/`stop()` are a plain `setInterval`/`clearInterval`
      calling `tick()`, mirroring `TxTracker.start()`/`.stop()` verbatim (read
      that file's own `start()`/`stop()` methods and copy the shape, including
      `.unref?.()` if present).

      New `apps/pythia/src/broadcast/mempoolObserver.test.ts`, following
      `apps/pythia/src/pyth/txTracker.test.ts`'s OWN convention of testing
      `tick()` directly with an injected clock and a mocked poll function —
      NOT real timers (that file has no `start()`/`stop()` timer tests either;
      match that precedent, don't invent a stricter one): (1) a key the poll
      resolves `final: true` shows `status: "mined"` with the right
      `blockHeight` in the next `snapshot()`; (2) a key the poll leaves
      unresolved and younger than `pilingUpAfterMs` shows `"pending"`; (3) the
      same case but with the injected clock advanced past `pilingUpAfterMs`
      shows `"piling-up"`; (4) once a key is `"mined"`, a SECOND `tick()`'s
      call to the mocked `poll` does NOT include that key in its argument
      array (assert on the mock's second call's args) — resolved keys are
      never re-polled; (5) `snapshot().totals` correctly counts multiple keys
      split across `pool: "upload"` and `pool: "observation"`.

      `npm test -w @ancientpantheon/pythia -- broadcast/` passes (all of
      `placements.test.ts`, `targets.test.ts`, and the new
      `mempoolObserver.test.ts` together, confirming no regression in the
      sibling files from Wave 1/2 of the prior topic).
  - files: `apps/pythia/src/broadcast/placements.ts`, `apps/pythia/src/broadcast/placements.test.ts`, `apps/pythia/src/broadcast/mempoolObserver.ts`, `apps/pythia/src/broadcast/mempoolObserver.test.ts`

## Wave 2 (depends on Wave 1)

- [ ] T2: `GET /admin/mempool` — ancient-gated full per-node breakdown — done
      when: `apps/pythia/src/admin/routes.ts` gains
      `export interface MempoolAdminControls { list(): Promise<MempoolSnapshot>; }`
      (import `MempoolSnapshot` from `../broadcast/mempoolObserver.js`), a new
      `mempool?: MempoolAdminControls;` field on `AdminExtras`, `mempool` added
      to the existing destructuring line
      `const { hubAdmin, txSenders, verifiers, pyth, security, hubNodes, versionInfo, selfConnector } = extras;`
      (becomes `..., selfConnector, mempool } = extras;`), and, mirroring the
      existing `if (hubNodes) { app.get("/admin/hub-nodes", gate, async (c) => c.json(await hubNodes.list())); }`
      block immediately below it, a new block:
      ```ts
      if (mempool) {
        app.get("/admin/mempool", gate, async (c) => c.json(await mempool.list()));
      }
      ```
      Read `apps/pythia/src/admin/routes.test.ts`'s existing test block for
      `/admin/hub-nodes` first and mirror its exact structure for the new
      tests: (1) `GET /admin/mempool` with no session → 401; (2) with an
      authenticated but non-`ancient` session → 403; (3) with an `ancient`
      session and a fake `mempool` control whose `list()` resolves a canned
      `MempoolSnapshot` → 200 with that exact JSON body.
      `npm test -w @ancientpantheon/pythia -- admin/routes` passes.
  - files: `apps/pythia/src/admin/routes.ts`, `apps/pythia/src/admin/routes.test.ts`

- [ ] T3: `GET /api/mempool` — public, aggregate-only — done when: new
      `apps/pythia/src/routes/mempoolPublic.ts` exports
      `export interface MempoolPublicDeps { observer: { snapshot(): MempoolSnapshot }; }`
      (import `MempoolSnapshot` from `../broadcast/mempoolObserver.js`) and
      `export function registerMempoolPublic(app: Hono, deps: MempoolPublicDeps): void`
      registering `GET /api/mempool` (no auth gate, mirroring
      `apps/pythia/src/routes/pools.ts`'s `registerPools`/`GET /api/pools`
      pattern exactly) returning
      `c.json({ upload: snap.totals.upload, observation: snap.totals.observation })`
      where `snap = deps.observer.snapshot()` — NEVER the `keys` array, never
      an individual node URL or request key. New
      `apps/pythia/src/routes/mempoolPublic.test.ts`, mirroring
      `apps/pythia/src/routes/pools.test.ts`'s test style: (1) a fake
      `observer` whose `snapshot()` returns a `MempoolSnapshot` with a planted
      `keys` entry carrying a distinctive URL (e.g.
      `"https://secret-node.example"`) and non-trivial `totals` → the response
      body equals exactly `{upload: {...}, observation: {...}}`, has no `keys`
      field, and `JSON.stringify(body)` does NOT contain the planted URL
      string anywhere; (2) empty totals (all zeros) still return 200 with the
      zeroed shape, not an error.
      `npm test -w @ancientpantheon/pythia -- routes/mempoolPublic` passes.
  - files: `apps/pythia/src/routes/mempoolPublic.ts`, `apps/pythia/src/routes/mempoolPublic.test.ts`

- [ ] T4: Admin UI — a "Mempool" sub-tab on the existing StoaChain connector
      page — done when: in `apps/pythia/public/admin.html`, a new button
      `<button type="button" class="subtab" data-subtab="mempool">Mempool</button>`
      is added immediately after the existing `data-subtab="rules"` button
      (inside the same `<div class="subtabs">` block), and a new panel
      ```html
      <div class="subpanel" data-subpanel="mempool" hidden>
        <h3>Mempool</h3>
        <p class="panel-note">Every request key <code>broadcast()</code> has placed on the fleet, and its current status — pending, mined, or piling up (still pending after 5 minutes). Refreshes automatically; no page reload needed.</p>
        <div id="mempool-view" class="hub-nodes"></div>
      </div>
      ```
      is added immediately after the existing `data-subpanel="rules"` panel's
      closing `</div>` (reusing the `.hub-nodes` CSS class for row styling —
      no new CSS needed). In `apps/pythia/public/admin.js`:
      `VIEW_SUBTABS["connectors/stoachain"].tabs` becomes
      `["feed", "observation", "upload", "rules", "mempool"]`; the
      `"connectors/stoachain"` entry in `VIEW_LOADERS` gains a call to a new
      `loadMempool();` alongside its existing three calls; a new
      `async function loadMempool()` is added mirroring `loadHubNodes()`
      exactly (fetch `/admin/mempool`, `if (!res.ok) return;`,
      `renderMempool(document.getElementById("mempool-view"), await res.json())`
      inside the same try/catch-ignore shape); a new `function renderMempool(el, snapshot)`
      mirroring `renderHubNodes`'s DOM-building style (clear `el`, an empty-state
      `<p class="panel-note">` reading `"No broadcast activity yet."` when
      `snapshot.keys.length === 0`, else one row per entry in `snapshot.keys`
      showing a status dot — `data-color="green"` for `"mined"`,
      `"amber"` for `"pending"`, `"red"` for `"piling-up"` — the request key
      text, the `pool`/`targetId` label, and `placedAt`). To satisfy the
      design's "shown mined on the next tick, without a page reload needed"
      criterion end-to-end (the backend observer refreshing its own cache
      isn't enough if nothing ever re-fetches it into the DOM), add
      `setInterval(loadMempool, 15000);` near the existing
      `setInterval(loadVersion, 20000);` line at the bottom of the file —
      same precedent, same "without a page reload" comment style.

      This codebase has no test harness for `admin.js`/`admin.html` (plain
      served static files, no existing `*.test.js` for either) — verify by
      reading the final files and confirming, via `grep`: `grep -c 'data-subtab="mempool"' apps/pythia/public/admin.html`
      and `grep -c 'data-subpanel="mempool"' apps/pythia/public/admin.html`
      each return `1`; `grep -n "loadMempool\|renderMempool" apps/pythia/public/admin.js`
      shows both functions defined, `loadMempool()` called from the
      `"connectors/stoachain"` `VIEW_LOADERS` entry, AND a
      `setInterval(loadMempool, 15000)` call near the bottom of the file.
      Also run
      `npm run build -w @ancientpantheon/pythia` to confirm nothing else in
      the build broke (the build does not typecheck these plain JS/HTML
      files, but confirms the rest of the service still bundles).
  - files: `apps/pythia/public/admin.html`, `apps/pythia/public/admin.js`

## Wave 3 (depends on Wave 2 T2, T3)

- [ ] T5: Wire `MempoolObserver` into the composition root — done when:
      `apps/pythia/src/index.ts` gains `import { MempoolObserver } from "./broadcast/mempoolObserver.js";`
      and `import { registerMempoolPublic } from "./routes/mempoolPublic.js";`,
      a new
      ```ts
      export const mempoolObserver = new MempoolObserver({
        placements: placementStore,
        poll: async (keys) => {
          const pair = nodePool.pickReadPair();
          if (!pair) return new Map();
          const polled = await pollConfirmations(
            { requestKeys: keys, chainId: 0, finalityDepth: loadConfigFromDisk().finalityDepth },
            { primary: pair.primary, fallback: pair.fallback },
          );
          return new Map(
            Object.entries(polled.results).map(([k, v]) => [
              k,
              { final: v.status === "final", blockHeight: v.blockHeight },
            ]),
          );
        },
      });
      ```
      placed immediately after the existing `placementStore` export (check
      whether `pollConfirmations` and `loadConfigFromDisk` are already
      imported in `index.ts` for other purposes — reuse the existing import
      line, adding the names if that import exists but doesn't yet name them;
      otherwise add a new import from `./reads/index.js` /
      `./config/index.js` matching how `apps/pythia/src/routes/poll.ts`
      imports the same two things). `mempoolObserver.start();` is added
      immediately after the existing `txTracker.start();` line. The existing
      `registerAdmin(app, oidcConfig, connectorStore, { ... })` call (the one
      already passing `hubAdmin`, `txSenders: txSenderStore`, `verifiers: verifierStore`,
      `pyth: {...}`, etc.) gains one new field,
      `mempool: { list: () => Promise.resolve(mempoolObserver.snapshot()) }`.
      Immediately after the existing `registerPools(app, { pool: nodePool, txSenders: txSenderStore });`
      line, add `registerMempoolPublic(app, { observer: mempoolObserver });`.

      Verify with the full gate: `npm run build -w @ancientpantheon/pythia-client`,
      `npm run build -w @ancientpantheon/pythia`,
      `npm test -w @ancientpantheon/pythia-client`,
      `npm test -w @ancientpantheon/pythia` all green — the last of these
      includes `apps/pythia/tests/keyless-invariant.test.ts` (must still
      report zero violations; the new files only read chain state and
      `node:fs`, nothing banned) and `apps/pythia/src/versionConsistency.test.ts`
      (unaffected by this topic — no version bump happens inside this task;
      that's a separate release-checkpoint step after the whole topic is
      verified). Confirm via
      `git diff --stat origin/main -- apps/pythia/src/routes/send.ts apps/pythia/src/routes/send.test.ts apps/pythia/src/routes/broadcast.ts apps/pythia/src/routes/broadcast.test.ts`
      that topic 1's files are untouched by this topic.
  - files: `apps/pythia/src/index.ts`
