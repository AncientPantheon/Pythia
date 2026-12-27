# Backlog

- verifier pubkey read (readApolloPublicKey.ts) is single-node — harden to N-of-M quorum/SPV before wiring the on-chain Link tx
- 2026-07-30 apps/pythia/public/app.js:165-169 independently redeclares the Apollo codepoint classifiers (isStandardApollo/isSmartApollo) already canonicalized and exported from apps/pythia/src/routes/connectorVerify.ts (context: found during connector-auth-core review, out of scope — pre-existing frontend code, not touched by that topic; revisit when: touching app.js's Apollo-account handling again, or doing a broader dedup pass)

<!-- Cleared 2026-07-18 (cleanup sprint): pool-aware healthz, honor feed refreshAfter,
     stale hub-slot TTL, the two stale comments, and the ~396 lines of dead
     hub/txsender code in app.js are all done. -->
- 2026-12-25 `deploy/host/pythia-deploy.sh` runs the organ bump as **root** inside a container
  bind-mounted on the deploy checkout (`-v "$REPO":/w`), so npm writes root-owned files into
  `/opt/pythia`. Hit this directly while reproducing the organ-version incident — my own cleanup
  failed on it and needed a container to delete the files. On the box this can eventually break
  `git reset --hard` or a later non-root write. Fix: `--user "$(id -u):$(id -g)"` on that
  `docker run`, or chown back afterwards. (context: out of scope for organ-version-adoption, which
  only changed *what* is attempted, not the container's uid; revisit when: touching that docker
  run, or if a deploy ever fails on a permission error in the checkout)
- 2026-12-25 `apps/pythia/public/admin.js:1707` and `:1747` build DOM via `innerHTML` with
  interpolated values (`${epoch.iso}`, `${label}`, `${src}`), unlike the rest of the panel which is
  `textContent`-only. Both pre-existing and unrelated to organ versions — noticed while verifying a
  review claim that the file had "only static-literal innerHTML", which was inaccurate. Worth
  confirming those three values are server-controlled enums/dates and not anything a connector or
  package author can influence. (context: out of scope for organ-version-adoption; revisit when:
  touching the earnings/flush panels, or doing an XSS sweep of admin.js)
- 2026-12-25 organ ladder rung 2 can still DOWNGRADE the blocking peer: the re-pin bounds the saved
  range, but a peer declaring e.g. `<=1.2.3` is installed at 1.2.3 and then pinned `^1.2.3`. The
  organ itself has a never-backward floor; the peer does not. (context: out of scope for
  organ-version-adoption, which fixed the range-persistence half; revisit when: a conflict appears
  whose peer range is upper-bounded, or when adding a floor to rung 2)
- 2026-12-25 the deploy's bump container runs `npm install` as root with lifecycle scripts enabled
  against a read-write bind mount of the deploy checkout, now up to `2 + DEFAULT_MAX_CANDIDATES`
  times per organ. `--ignore-scripts` would be safe here (the bump only needs pins + lockfile; the
  image build does its own install) and `--user` would stop the root-owned-files problem at source.
  This already bit locally during the organ-version review: `npm ci` failed with
  `EACCES unlink node_modules/@ouronet/talos-registry/LICENSE`, root-owned from a prior container
  run, and needed a container to clear. (context: pre-existing, deferred twice now; revisit when:
  touching that docker run, or the next time a local npm command fails on permissions)
- 2026-12-25 `apps/pythia/src/index.ts` — the composition root, where every dependency is
  wired — has exactly ONE test that imports it: `apps/pythia/tests/landing-wiring.test.ts`.
  Route tests all build their own `new Hono()`, so a mis-wire (wrong dep, wrong order, a TDZ
  error from a non-thunk const) is caught only by a file that exists to check landing-page
  wiring. Verified by grep during public-mempool-view: 1 importer, 114 test files. Worth a
  dedicated composition-root smoke test that boots `app` and hits one route per registered
  surface. (context: surfaced by the T2 agent while extracting a shared `broadcastTargets`
  thunk; out of scope there; revisit when: adding a new registered route family, or the next
  time a deploy breaks on something the suite was green for)
- 2026-12-26 `GET /api/mempool/key/:requestKey` is an ungated, unthrottled confirmation oracle:
  a request key is published in the chain's own block payloads, so an observer harvests keys from
  recent blocks rather than enumerating them, and a 200 confirms the one thing the chain does not
  say — that *this gateway* relayed that transaction, linking an on-chain account to Pythia.
  Accepted in `public-mempool-view` (looking up your own transaction is the feature's whole
  point, and the response carries no topology/amount/counterparty), but the exposure scales with
  how many keys someone is willing to probe. Mitigation is a budget, not a redesign: scope the
  lookup to keys the caller's own connector key placed, or rate-limit per IP. Pythia has NO rate
  limiter anywhere today (grep: `rateLimit|throttle` hits only batch gas logic). (context: review
  finding, accepted with reasoning in design.md "Layer B"; revisit when: adding any per-IP budget,
  or if mempool-key probing shows up in logs)
- 2026-12-26 one UNEXPLAINED full-suite failure during `public-mempool-view` verification: `npm test
  -w @ancientpantheon/pythia` exited non-zero once, then passed 6 consecutive times (1065/1065) with
  no code change in between. No test name was captured (the invocation only tailed 5 lines, so the
  vitest summary scrolled past). So there is at least one flaky test somewhere in the 115 files, and
  this suite is what gates deploys — a flake here either blocks a good deploy or trains us to re-run
  until green, which is worse. (context: not reproducible in 6 attempts; revisit when: it recurs —
  capture the FULL log, or run with `--reporter=json --outputFile` to name the test)
- 2026-12-26 batch delivery concentrates a fresh batch on ONE node and is strictly sequential.
  `BatchFiller` step 4 prefers a target other than the item's own prior `targetId`, and a
  never-placed item has none, so every leg of a new batch resolves to `eligible[0]`; and each leg is
  its own awaited single-cmd request. Measured: a 753-leg batch = 753 sequential requests, all to
  `upload-a`, 0 to the other 8 targets. Spreading them would NOT raise throughput while the loop is
  sequential (one request in flight either way) — the real win is request batching (many cmds per
  POST, as `broadcast` already does) plus bounded concurrency. v3.3.18 fixed the two correctness
  consequences (duplicate re-offers, dead-node absorption) but not the rate. (context: surfaced
  answering the hub's 753-leg adoption questions; revisit when: a consumer's intake rate becomes the
  binding constraint rather than chain block-gas, or when doing the per-transaction request batching
  already noted in the intake spec §8)
- 2026-12-26 a leg placed but unmined for >5 min is marked `piling-up` and REQUEUED by the filler,
  then re-offered. For a large batch whose mining takes 15-30 min that is normal, not exceptional,
  so legs cycle placed->queued->placed several times, each cycle costing a round-trip. Harmless on
  chain (same signed cmd = same hash = idempotent) but it is avoidable churn, and
  `DEFAULT_PILING_UP_AFTER_MS` (5 min) is tuned for a mempool viewer's notion of "stalled" rather
  than for batch recycling. (context: surfaced in the same analysis; revisit when: tuning batch
  delivery, or if re-offer churn shows up in node logs)
- 2026-12-26 **a change to `deploy/host/pythia-deploy.sh` always takes effect ONE DEPLOY LATE, and
  can corrupt the deploy that applies it.** The systemd unit runs the script straight out of the
  repo checkout (`ExecStart=/opt/pythia/deploy/host/pythia-deploy-scan.sh`), and the script does
  `git fetch && git reset --hard origin/main` at line 97-100 — *inside itself*. Bash has already
  parsed the running script, so (a) the deploy that ships a deployer change executes the PREVIOUS
  version, and (b) bash reads scripts incrementally by byte offset, so rewriting the file mid-run
  can resume at a stale offset in new content and execute garbage or skip lines. This already cost a
  real incident: the v3.3.16 deploy — the release whose entire point was the organ-adoption ladder —
  ran v3.3.15's all-or-nothing installer, because `pythia-deploy.sh` changed +138/-20 in that very
  commit, so Codex could not have been adopted no matter what. Fix: have `pythia-deploy-scan.sh`
  copy `pythia-deploy.sh` to a temp file and exec THAT, so the executing file is never the file
  being rewritten (a re-exec with an env guard also works but has to carry $ID/$LOG across).
  NOTE the transition deploy itself is exposed to (b), so land this on its own, not bundled.
  (context: diagnosed while the operator asked why Codex still was not on latest; revisit when:
  touching deploy/host/* at all — and do it before the next deployer change, not after)
- 2026-12-27 "piling up" cannot distinguish a transaction a node is still holding from one that is
  GONE. `pollConfirmations` documents it plainly — "an unmined key (absent from the poll result) is
  a legitimate `pending` at depth 0, not an error" — so a key whose TTL lapsed, or that a node
  evicted, or that was never really accepted, polls identically to one mined but shallower than
  `finalityDepth` (6). After 5 minutes all of them read `piling-up`, forever. Batch items escape
  this (the filler requeues a piling-up item and `sweepExpired` then marks it `expired-undelivered`
  using the TTL inside the signed cmd), but **broadcast placements have no TTL awareness at all** —
  nothing sweeps them, so they sit as "piling up" until the 5-day `PLACEMENT_RETENTION_MS` eviction
  added in v3.3.18. Observed live: 23 keys, 0 mined, fanned 4/4/3/3/3/2/2/2 across all 8 nodes (the
  broadcast round-robin signature). Fix: parse `meta.creationTime`/`meta.ttl` at placement time and
  give `MempoolStatus` an `expired` state, so the panel says "expired, never mined" rather than
  implying a node is still trying. (context: surfaced when the operator asked whether unmineable
  transactions were clogging the mempool — the honest answer needed three code reads; revisit when:
  touching MempoolObserver, or the first time someone has to ask this question again)
- 2026-12-27 **round-robin across a HETEROGENEOUS fleet makes a fan-out as slow as its slowest
  node's share.** Measured on the batched-local-simulation lane, 220 real /local commands:
  one node (node1, 41ms median) at 16-way = **2041 ms**; both seeds round-robined at 16-way =
  **2821 ms** — adding a node made it 38% SLOWER, because node2 medians 63ms and `pickReadPair()`
  assigns by rotation position, not by which node is free. A worker that finishes early is still
  handed the slow node if the counter says so. This directly contradicts the premise in
  `docs/HANDOFF-ouronetui-batched-local-simulation.md` §8 ("the difference gets bigger as more
  nodes are added") — true only for comparable nodes. Fix: pick by availability/observed latency
  rather than by rotation index (an EWMA per slot, or simply let a free worker take the fastest
  idle node). Lives in `NodePool.pickReadPair()`, which every read shares, so it is not a
  simulate-batch-only change. (context: measured during the batched-simulation build; revisit
  when: the hub fleet grows past a handful of slots, or a consumer reports a fan-out slower than
  a single node)
- 2026-12-27 `simulate-batch`'s concurrency bound is PER REQUEST, with no global budget — K
  concurrent batches from one key put 16K dials on the hub fleet, each with a 10s dial timeout.
  The handoff's own measurement is that a node "largely serialises /local", so a single keyed
  caller can saturate the fleet's /local capacity and degrade every read for every consumer,
  including Pythia's own site and `/healthz`'s ping. The design scoped rate limiting out, which is
  a fair call, but the defect is narrower than "no rate limiter": the per-request bound was
  documented and tested as if it were THE bound (now corrected in design.md). Fix: a module-level
  in-flight budget shared across requests, sized off `feedHealth().slots` (e.g. 4x slots), with a
  503 `pythia_simulate_busy` when exhausted, plus a test issuing two concurrent batches and
  asserting the observed global peak. (context: security review of batched-local-simulation;
  revisit when: a second consumer adopts the lane, or alongside the per-IP budget already
  backlogged for the mempool key lookup)
