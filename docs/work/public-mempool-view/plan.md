# public-mempool-view — Plan

Design: `docs/work/public-mempool-view/design.md`

Three tasks, two waves. Wave 2's two tasks are disjoint (server vs browser) and both depend
only on T1's payload shape, so they run in parallel.

---

## Wave 1

### T1 — the public payload: congestion + anonymised nodes + key lookup
**Files:** `apps/pythia/src/routes/mempoolPublic.ts`,
`apps/pythia/src/routes/mempoolPublic.test.ts` (new — this route has no test today)

Extend `registerMempoolPublic` to take a `targets: () => Array<{id}>` dep (pass
`resolveBroadcastTargets` at the call site in T2) and serve:

`GET /api/mempool`
```
{
  "fleet":  { "pending": n, "mined": n, "pilingUp": n,
              "capacity": NODE_MEMPOOL_CAPACITY * targetCount,
              "nodes": targetCount,
              "utilisation": pending / capacity        // 0 when capacity is 0
            },
  "upload": { pending, mined, pilingUp },
  "observation": { pending, mined, pilingUp },
  "nodeLoad": [ { "pending": n, "mined": n, "pilingUp": n }, ... ]
}
```
`nodeLoad` is one entry per CURRENT TARGET (idle nodes included as zeros), sorted by
`pending` descending, then `mined` descending for a stable tie-break. No `id`, no `url`,
no `pool`, no index that could be correlated to a node.

`GET /api/mempool/key/:requestKey`
```
200 { "requestKey", "status", "placedAt", "blockHeight"? }
404 { "code": "pythia_validation", "error": "unknown request key" }
```
No `targetId`, no `url`, no `pool`. Build a `Map` from the snapshot for the lookup — do not
scan `keys` per request (design: "Lookup must be O(1)").

**Done when**
1. `GET /api/mempool` response JSON, stringified, contains **none** of: any target id, any
   target URL, the substrings `"targetId"`, `"url"`, `"pool"` inside `nodeLoad`. Assert by
   feeding a snapshot whose keys carry a recognisable id/url and grepping the serialized body.
2. `nodeLoad.length === targets().length` even when the snapshot contains keys for only a
   subset — i.e. an idle node appears as `{pending:0,mined:0,pilingUp:0}`.
3. `fleet.capacity === NODE_MEMPOOL_CAPACITY * targets().length`; with zero targets,
   `capacity === 0` and `utilisation === 0` (not `NaN`, not `Infinity`).
4. `fleet.pending` equals the sum of the two pools' pending, and the same for mined/pilingUp.
5. `nodeLoad` is sorted by pending descending; two nodes with equal pending do not reorder
   between two calls on an unchanged snapshot (deterministic tie-break).
6. Key lookup returns the four permitted fields and **no others** (assert the exact key set),
   404s for an unknown key, and does not scan: assert the handler is O(1) by building the
   index once per request from the snapshot rather than per lookup — or, simpler and
   sufficient, assert that a 5,000-key snapshot lookup makes exactly one pass.
7. A snapshot with keys for a target NO LONGER in `targets()` does not crash and does not
   invent a node row for it.

**Verify:** `npm test -w @ancientpantheon/pythia -- routes/mempoolPublic`,
`npm run build -w @ancientpantheon/pythia`.

---

## Wave 2 (disjoint; both depend only on T1)

### T2 — wire the new deps
**Files:** `apps/pythia/src/index.ts`

Pass `targets: () => resolveBroadcastTargets({ txSenders: txSenderStore, pool: nodePool })`
into `registerMempoolPublic` — the same expression `batchFiller` already uses at
`index.ts:249`, so the public view and the filler can never disagree about what the fleet is.

**Done when**
1. `registerMempoolPublic` receives both `observer` and `targets`.
2. The expression is identical to the filler's; if that is awkward to assert, extract it to
   one named const used by both and say so.
3. Full suite green (this file is imported by most route tests).

**Verify:** `npm test -w @ancientpantheon/pythia`, `npm run build -w @ancientpantheon/pythia`.

### T3 — the public sub-view
**Files:** `apps/pythia/public/index.html`, `apps/pythia/public/app.js`,
`apps/pythia/public/styles.css` (only if a new class is genuinely needed)

- Add `{ key: "mempool", label: "Mempool" }` to `TIER2.activity.items`.
- Add a `<div data-activity-view="mempool" hidden>` wrapper beside the existing two.
- `showActivitySubview` currently calls `loadPyth()`/`startPythPulse()` unconditionally for
  both subs. Mempool does not read `/pyth`; do not fire the pyth pulse for it, and do not
  leave a mempool poll running when the sub-view is off-screen (the file's existing comment
  at the pulse says "no polling while it's off-screen" — hold that standard).
- Render: fleet utilisation, per-pool totals, per-node bars (`Node 1…N` by rank), and a
  request-key lookup input.
- Then attempt `GET /admin/mempool`. On 200, render the admin layer (real node identity +
  key list). On any non-200, render nothing extra and do not surface an error — anonymous is
  the normal case.

**Done when**
1. The Mempool sub-tab appears beside Live Pulse / Statistics and switching to it does not
   trigger a `/pyth` fetch.
2. Leaving the sub-view (or the section) stops the mempool refresh timer.
3. With a stubbed non-200 `/admin/mempool`, the public layers render and no error text
   appears anywhere in the output.
4. With a stubbed 200, the admin layer renders node identities.
5. `textContent` only for every value that originates from the server. `app.js` has existing
   `innerHTML` uses; do not add one in this path.
6. Empty state reads as an explicit "no broadcast activity yet", not a blank panel or `0%`
   with no explanation.

**Verify:** `npm test -w @ancientpantheon/pythia -- landing-wiring`,
`npm run build -w @ancientpantheon/pythia`, plus whatever test file covers `app.js` wiring
(`apps/pythia/tests/landing-wiring.test.ts` — read it first and follow its approach).

---

## Final gates (orchestrator, after the last edit)

- `npm test -w @ancientpantheon/pythia` + `npm test -w @ancientpantheon/pythia-client`
- `npm run build`
- `npm test -w @ancientpantheon/pythia -- tests/keyless-invariant`
- `npm run typecheck -w @ancientpantheon/pythia` → must stay at the 1 known pre-existing error
- **Exposure check (the acceptance criterion the topic exists for):** serialize a realistic
  `/api/mempool` and `/api/mempool/key/...` response and assert the bytes contain no node id,
  no URL, and no pool name. This is a gate, not a nicety.
