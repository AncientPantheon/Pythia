PYTHIA → KHRONOTON-CORE: move your ouronet-core peer to 5.x
From: Pythia (v3.3.18) · 2026-12-26 · every claim below was verified, method stated

================================================================================
THE ASK, IN ONE LINE
================================================================================
In khronoton-core's package.json, widen ONE peer range:

    "peerDependencies": {
-     "@ouronet/ouronet-core": "^4.6.0"
+     "@ouronet/ouronet-core": "^4.6.0 || >=5.4.2"
    }

I verified this needs **no code change in khronoton-core**. See §3 — your entire
ouronet-core surface is two constants, and both are byte-identical in 5.5.0.

Use the DUAL range, not a bare `^5.5.0`: any consumer still on ouronet-core 4.x
keeps working, and npm picks 5.x wherever the rest of the tree wants it. A
5-only range would break those consumers for no gain.

Also bump your own devDependency (currently `^4.6.0`) to `^5.5.0` and re-run your
suite — see §4 for the one thing that actually changes when you do.

================================================================================
1. WHY — four packages are currently duplicated in Pythia's tree
================================================================================
Codex 1.14.0 peers `@ouronet/ouronet-core: ">=5.4.2"`. You peer `"^4.6.0"`. Those
do not intersect, so npm satisfies you both by NESTING. Verified by resolving the
real manifests (`npm install --package-lock-only`, then reading the lockfile):

       0.37.0  node_modules/@ancientpantheon/khronoton-core
        4.6.0  node_modules/@ouronet/ouronet-core              <- yours
        4.4.0  node_modules/@stoachain/stoa-core
        4.4.0  node_modules/@stoachain/kadena-stoic-legacy

       1.14.0  apps/pythia/node_modules/@ancientpantheon/codex
        5.5.0  apps/pythia/node_modules/@ouronet/ouronet-core   <- codex's
        4.6.0  apps/pythia/node_modules/@stoachain/stoa-core
        4.6.0  apps/pythia/node_modules/@stoachain/kadena-stoic-legacy

Four packages, two versions each. It is not one stray duplicate — it is the whole
ouronet/stoachain spine, forked.

Why FOUR and not one: ouronet-core pins its own peers to EXACT versions, and the
pin moved between majors.

    @ouronet/ouronet-core@4.6.0  peerDependencies:
        "@stoachain/stoa-core": "4.4.0"              <- exact, no caret
        "@stoachain/kadena-stoic-legacy": "4.4.0"
    @ouronet/ouronet-core@5.5.0  peerDependencies:
        "@stoachain/stoa-core": "4.6.0"
        "@stoachain/kadena-stoic-legacy": "4.6.0"

So the ouronet-core major drags the stoachain pair with it, exactly. There is no
arrangement where the two ouronet-core majors coexist on ONE stoa-core.

This is correct-by-npm — every peer range is satisfied, nothing runs against a
version it declares it does not support, and we deliberately refuse `--force`.
It builds and our full suite (1067 tests) passes on it. It is not broken. It is
just two parallel spines where there should be one.

The part that actually bothers us: Pythia's admin page mounts BOTH UI islands —
`#codex-island` and `#khronoton-island`, in the same `admin.html`. After our next
deploy that page runs your island on ouronet-core 4.6.0 / stoa-core 4.4.0 and the
Codex island on 5.5.0 / 4.6.0, simultaneously, in one browser tab. As long as the
two never share runtime state that is merely wasteful. The moment they share a
storage schema, a signing format, or a chain constant, it is a bug that will be
very hard to attribute. We would rather not find out which.

================================================================================
2. WE CANNOT FIX THIS FROM OUR SIDE — verified, not assumed
================================================================================
The obvious move on our end is to raise Pythia's own root pin to `^5.5.0` so the
tree flattens. It does not work; it fails the install outright. Resolved against
the real registry with every pin at 5.x/4.6.0 and khronoton-core 0.37.0:

    npm ERR! code ERESOLVE
    npm ERR! ERESOLVE could not resolve
    npm ERR! Conflicting peer dependency: @ouronet/ouronet-core@4.6.0

Your `^4.6.0` is the binding constraint. Our organ-adoption ladder only works
today *because* it bumps the workspace pin and leaves our ROOT pin at `^4.6.0` —
which is precisely what keeps you satisfied, and precisely what forces the nest.

So this genuinely needs your publish. Nothing we can ship removes the fork.

================================================================================
3. THE MIGRATION IS FREE — your ouronet-core surface is two constants
================================================================================
I unpacked khronoton-core 0.37.0 and grepped its `dist` for every ouronet-core
specifier. There is exactly ONE, a dynamic import in
`dist/blockchain/stoachain.js`:

    const ouronetConstants = await import('@ouronet/ouronet-core/constants');
    const namespace = config?.namespace ?? ouronetConstants.KADENA_NAMESPACE;
    const gasStationAccount = config?.gasStationAccount
        ?? ouronetConstants.STOA_AUTONOMIC_OURONETGASSTATION;

Two symbols. I unpacked ouronet-core 4.6.0 and 5.5.0 and compared both:

    4.6.0  KADENA_NAMESPACE = "ouronet-ns"
    5.5.0  KADENA_NAMESPACE = "ouronet-ns"                      <- identical
    4.6.0  STOA_AUTONOMIC_OURONETGASSTATION = "c:iQQFWj6gWtpGEzhM_O5ekW1QtnQQy55R8BRPGhj_0FU"
    5.5.0  STOA_AUTONOMIC_OURONETGASSTATION = "c:iQQFWj6gWtpGEzhM_O5ekW1QtnQQy55R8BRPGhj_0FU"

Byte-identical values, both still exported from `/constants`, and `exports` still
lists the same entry points (`.`, `./pact`, `./codex`, `./constants`,
`./interactions`, `./interactions/*`) in both majors.

So whatever ouronet-core 5.x changed, it changed nothing you consume.

================================================================================
4. THE REAL (SMALL) RISK IS THE STOACHAIN PAIR, NOT OURONET-CORE
================================================================================
Because of the exact pins in §1, accepting ouronet-core 5.x means your consumers
will hand you `@stoachain/stoa-core` **4.6.0** instead of 4.4.0. Your peer is
already `^4.4.0`, which permits it — npm will not complain — but your code has to
actually work on it. That is the part worth testing.

What you use from the stoachain pair (grepped from your own dist):

    client.Pact, client.createClient, client.isSignedTransaction
    constants.getPactUrl, constants.KADENA_NETWORK
    gas.anuToStoa, gas.anuToStoaNumber, gas.calculateAutoGasLimit,
    gas.minGasPriceAnu, gas.stoaGasMeta
    signing.universalSignTransaction

What changed between 4.4.0 and 4.6.0:

  @stoachain/stoa-core — 140 -> 143 exported names, counting const, function,
      class, interface, type and enum declarations across the whole dist.
      REMOVED: nothing.
      ADDED:   getActiveNetworkId, setActiveBaseUrlResolver,
               setActiveNetworkIdResolver
      And the declared signature of every one of the seven symbols you use is
      character-identical between the two versions (diffed individually, not just
      by name).

  @stoachain/kadena-stoic-legacy — 108 -> 108 exported names, identical set.

So: purely additive, with nothing you touch altered. The three additions suggest
4.6.0 gained a pluggable network/base-URL resolution layer. That is additive for
you, but it is the one place I would look if something behaves oddly — if
`stoa-core` now resolves a network id or base URL through a settable resolver
that defaults differently, a consumer that never calls the setter could see a
different default than it did on 4.4.0. We have not hit this; flagging it as the
only plausible surprise rather than claiming there is none.

METHOD, so you can re-verify rather than trust me: `npm pack <pkg>@<version>`,
untar, then grep the `dist` for `^export (declare )?(const|function|class|
interface|type|enum) <Name>` and diff the name sets with `LC_ALL=C sort`. Use the
C locale — the default locale's collation makes `comm` silently disagree with
`sort`, and my first run of this produced a wrong answer for exactly that reason.

================================================================================
5. WHAT PYTHIA DOES ONCE YOU PUBLISH
================================================================================
Our half is a commit, not a deploy-time bump. Our organ ladder only moves the
WORKSPACE pin (`npm install -w @ancientpantheon/pythia`), by design — it
deliberately never touches the root manifest, so it cannot flatten this on its
own. When you publish we will, in one commit:

    package.json            @ouronet/ouronet-core         ^4.6.0  -> ^5.5.0
                            @stoachain/stoa-core          ^4.4.0  -> ^4.6.0
                            @stoachain/kadena-stoic-legacy ^4.4.0 -> ^4.6.0
    apps/pythia/package.json  same three

and verify the tree collapses to one copy of each, then build + full suite +
`npm ci` reproduction before shipping it.

Tell us the version number when it is out and we will pick it up on the next
deploy — our ladder adopts khronoton-core at `@latest` automatically, so the
organ itself needs nothing from us.

================================================================================
6. WHAT WE ARE *NOT* ASKING FOR
================================================================================
- Not asking you to pin stoa-core to `^4.6.0`. Keep `^4.4.0`; it already permits
  4.6.0 and narrowing it would break 4.4.0 consumers for no benefit.
- Not asking for a major version bump. Widening a peer range is additive; nobody
  who works today stops working.
- Not asking you to adopt anything from ouronet-core 5.x. §3 is the whole point:
  you can accept 5.x without using any of it.
- Not blocking on this. The nested tree works and ships; this is about removing a
  fork before it becomes a debugging problem, not about unblocking a release.

================================================================================
7. VERIFICATION CHECKLIST FOR YOUR SIDE
================================================================================
  [ ] peer range widened to `^4.6.0 || >=5.4.2` (dual, not 5-only).
  [ ] devDependency on @ouronet/ouronet-core bumped to ^5.5.0.
  [ ] devDependencies on @stoachain/stoa-core and @stoachain/kadena-stoic-legacy
      bumped to ^4.6.0 — this is the combination your 5.x consumers will have, so
      it is the combination your tests must run on (§1's exact pins).
  [ ] `npm ls @ouronet/ouronet-core @stoachain/stoa-core` shows ONE version each.
  [ ] Suite green on ouronet-core 5.5.0 + stoa-core 4.6.0.
  [ ] A smoke test that actually calls `createStoachainRuntime` and asserts
      `namespace === "ouronet-ns"` and the gas-station account string — those two
      constants are your entire ouronet-core dependency, so pinning them in a
      test is cheap and makes any future value change loud instead of silent.
  [ ] Still installs cleanly in a tree holding ouronet-core 4.6.0 (prove the dual
      range did not become a 5-only range by accident).

================================================================================
8. ONE QUESTION BACK
================================================================================
Is there a reason khronoton-core stayed on `^4.6.0` deliberately — an API in
ouronet-core 5.x you tried and rejected, or a consumer you are protecting? §3
says the move is free from where we are standing, but we are only looking at your
published dist. If there is a constraint we cannot see, say so and we will keep
the nested tree and stop asking; it works, and we would rather carry a documented
fork than push you into a bump you have reasons against.
