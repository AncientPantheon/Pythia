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
