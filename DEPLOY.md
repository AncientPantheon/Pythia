# Deploying Pythia

Pythia is the failover-safe StoaChain gateway. It serves a JSON read API
(`/healthz`, `/stoachain/rpc`, `/api/v1/getBalance`,
`/api/v1/getConfirmations`, `/api/v1/connectors`) and a static landing page at
`/`.

## Custody boundary — read this before you snapshot `/data`

Pythia **holds no signing keys and never signs**. That is enforced rather than
promised: an invariant scanner walks the whole service source for the
signing/submit surface and the key-generation entry points
(`apps/pythia/tests/keyless-invariant.test.ts`), and `PYTHIA_MASTER_KEY` — the
only thing that unseals the operator codex — is a deploy-env secret that enters
neither the image nor the volume. It is a gateway, not a wallet.

It is not, however, read-only, and the volume is not a throwaway cache:

- It **relays caller-signed transactions** — `POST /stoachain/send` and
  `POST /stoachain/broadcast` forward an already-signed payload to an upstream
  node. Pythia chooses the node; the caller supplied the signature.
- It takes **temporary custody of third parties' signed commands** — a batch
  handed to `POST /stoachain/batch` is held in `PYTHIA_BROADCAST_DIR`, **in
  plaintext at rest**, until each command is mined or its retention window
  lapses. That custody *is* the delivery guarantee (the caller hands over a batch
  and walks away), so it cannot be made ephemeral.

Operationally: a snapshot, backup, or debug copy of `/data` carries other
people's still-mineable signed transactions, plus the sealed vault. Treat such a
copy as live production data — same access list as the running service, and
delete debug copies when you are done with them. Nothing here is a
vulnerability; it is the data-sensitivity fact to plan volume handling around.

## Deploy target

**Assumption (recorded):** no hub deploy manifest or sibling Pythia/Caduceus
Dockerfile exists in the AncientPantheon tree to constrain the deploy shape, so
the target is a **generic OCI/GHCR container host** — any runtime that can pull
and run a standard Node-22 OCI image (a GHCR-published image, a container VM, a
small orchestrator). The container posture mirrors the verified sibling
Node-service images:

- `StoaExplorer/docker/production/Dockerfile.backend` — Node-22 multi-stage
  (`npm ci` → `npm run build` → `npm prune --production`), slim non-root runtime,
  `EXPOSE`, `CMD ["node", "dist/..."]`.
- `AncientHoldings/pool/Dockerfile` — non-root user discipline + build-time
  `test -f` sanity probe.

If a hub deploy manifest later constrains the target (a specific host, a compose
stack, an ingress), update this section to match it.

## Organ adoption on deploy — a successful deploy can leave an organ behind

The deploy bumps the automaton organs (Codex, Khronoton) **before** the image
build, because the image installs with `npm ci` — it reproduces the lockfile
exactly, so a deploy that does not move the pins first can never pick up a newly
published constructor, whatever the admin panel advertises. Which organs get
bumped, and how, lives in **`scripts/organ-bump.mjs`** — one resolver shared by
the host deployer (`deploy/host/pythia-deploy.sh`, step 1/5) and the dev updater,
so the two cannot drift.

Each organ is attempted **independently**, on a three-rung ladder, stopping at
the first success:

1. `@latest`.
2. `@latest` plus the blocking peer, read out of npm's `ERESOLVE` output.
3. Walk back through published releases, newest first, **floored at the version
   already installed** — the ladder moves an organ forward or leaves it alone,
   never backward.

**An organ whose every rung fails is held back, and the deploy still succeeds.**
That is deliberate: Pythia's own releases are not hostage to a constructor's
dependency graph. Note that two organs disagreeing about a shared dependency is
usually NOT enough to cause a hold-back — rung 2 plus npm's nesting generally
satisfies both at different depths, each with a version it declares support for
(that is how Codex 1.14.0 and Khronoton 0.36.0 coexist today despite peering
incompatible `@ouronet/ouronet-core` ranges). A genuine hold-back means no rung
found any resolvable release, and adopting it needs an upstream fix rather than
a redeploy. The practical consequence for an operator: **"deploy complete" does
not mean "every organ advanced."**

Where to look for what actually happened:

- The resolver prints a per-organ **`organ bump verdicts`** table at the end of
  step 1/5 — one line per organ with `adopted` / `already-current` /
  `held-back`, the version moved from and to, and for a held-back organ the
  blocking requirement in npm's own words.
- The closing deploy summary repeats the held-back organs, so they are readable
  without scrolling back through the build output. Nothing extra is printed when
  every organ advanced.
- The Update & Deploy panel reads those same verdicts, so an advertised update
  that is deliberately unreachable says so instead of sitting at
  "update available" forever.

**`--force` and `--legacy-peer-deps` are refused on purpose.** They would install
an organ against a dependency version the organ itself declares unsupported.
`tsc` catches type-level breakage, not runtime breakage, and the blue-green gate
only probes `/healthz` — so a broken organ could reach production looking
healthy. For a service that takes custody of third parties' signed transactions
(see [Custody boundary](#custody-boundary--read-this-before-you-snapshot-data)),
knowingly shipping an unsupported combination is worse than being one release
behind. Being a release behind is visible in the verdict table; a silently
broken organ is not.

## Runtime contract

| Env var | Required | Default | Meaning |
|---|---|---|---|
| `PORT` | no | `8080` | TCP port the Hono server binds. `EXPOSE`d in the Dockerfile; the server entry (`apps/pythia/src/server.ts`) reads `process.env.PORT`. |
| `NODE_ENV` | no | `production` (set in the image) | Standard Node environment flag. |
| `STATS_FILE` | no | `./pythia-stats.json` | Path to the aggregate usage-stats JSON snapshot. **Point this at a mounted volume** (e.g. `/data/stats.json`) so counts survive container recreation. Aggregates only — never per-request rows. |
| `CONNECTORS_FILE` | no | `/data/connectors.json` (image default) | Path to the admin-managed connector registry (names, URLs, key **hashes**). On the `/data` volume so registered connectors survive redeploys. Raw API keys are never stored. |
| `PYTHIA_HUB_HMAC_SECRET` | no | — | 64-hex M2M secret for the AncientHub read-node feed (`POST /api/pythia/nodes/`). Generated on the hub's `/hub/pythia-admin`, handed over out-of-band. **Absent → the hub feed is OFF and reads serve seed-only** (no regression). NOT the OIDC secret; never commit it. Calls must egress from the allowlisted VPS IP. |
| `HUB_BASE_URL` | no | `https://ancientholdings.eu` | AncientHub base URL for the node-pool feed. |
| `PYTHIA_API_KEYS` | no | `[]` | JSON `Array<{name,key}>` mapping connector API keys → names for per-consumer usage attribution. **Kept OUT of the public repo** — set at deploy. A request's `x-pythia-key` header is matched here; unmatched/absent → `direct`. |
| `PYTHIA_OIDC_CLIENT_ID` | no* | — | Pythia's confidential client id, issued by the AncientHoldings hub OIDC IdP at registration. Delivered out-of-band. |
| `PYTHIA_OIDC_CLIENT_SECRET` | no* | — | The one-time confidential client secret. **Server-side only, kept OUT of the public repo.** |
| `PYTHIA_SESSION_SECRET` | no* | — | ≥32-char random secret Pythia uses to sign its own admin session + login-state cookies (HS256). Generate at deploy, e.g. `openssl rand -hex 32`. |
| `PYTHIA_OIDC_ISSUER` | no | `https://ancientholdings.eu` | The IdP issuer / discovery base. Override only for a non-prod hub. |
| `PYTHIA_OIDC_REDIRECT_URI` | no | `https://pythia.ancientholdings.eu/admin/callback` | Must match the URI registered with the hub **byte-for-byte**. |
| `PYTHIA_MASTER_KEY` | no† | — | **Base64-encoded 32 bytes** (`openssl rand -base64 32`) — the libsodium secretbox key that seals the credential store + Pythia's Codex at rest. A **deploy-env secret, kept OFF the `/data` volume**. Absent → the store is locked: Pythia serves reads but cannot unseal the hub secret or sign. See [`docs/OPS-master-key.md`](docs/OPS-master-key.md). |
| `PYTHIA_VAULT_DIR` | no | `/data/vault` (image default) | Directory of `<name>.sealed` entries (hub HMAC secret + Codex), sealed under `PYTHIA_MASTER_KEY`. On the `/data` volume so it survives redeploys. |
| `PYTHIA_KHRONOTON_DIR` | no | `/data/khronoton` (image default) | The Khronoton cronoton store (`better-sqlite3` db + audit JSONL) — the scheduled-signing schedule + fire history. On the `/data` volume so cronotons survive redeploys. |
| `PYTHIA_BROADCAST_DIR` | no | `/data/broadcast` (image default) | Home of the shared broadcast `better-sqlite3` database (`broadcast.db`): the broadcast placements (which fleet node took each `requestKey` — what the fleet mempool observer reads to answer "where does this key live") **plus** durable batch custody (third parties' signed commands, **plaintext at rest**, held until each one is mined or its retention window lapses — see [Custody boundary](#custody-boundary--read-this-before-you-snapshot-data)). **The batch custody is the delivery guarantee** — a caller hands over a batch and walks away — so this MUST be on the `/data` volume; losing it also blinds the observer to every in-flight key. |
| `KHRONOTON_DISABLED` | no | — | Set to `1` to keep the Khronoton engine from starting (kill switch). Absent → the engine boots dormant and ticks with whatever cronotons are scheduled. |

\* The `/admin` connector-manager SSO gate is **optional**: it is wired only when all
three of `PYTHIA_OIDC_CLIENT_ID`, `PYTHIA_OIDC_CLIENT_SECRET`, and
`PYTHIA_SESSION_SECRET` are present. Absent any of them, the `/admin/*` routes are
not registered and the public keyless gateway boots unchanged. The client secret and
session secret are deploy-time secrets — never commit them (the repo is public).

† `PYTHIA_MASTER_KEY` is optional in the sense that Pythia **boots without it** and keeps
serving the keyless read gateway. It is **required for the sovereign half**: without it
the hub HMAC secret and the Codex cannot be unsealed, so the hub feed falls back to the
env secret / off and Khronoton cannot sign. Set it whenever Pythia holds sealed
credentials or a codex.

The two upstream StoaChain node URLs (primary + fallback) are **not** env vars —
they live in the checked-in config `apps/pythia/config/pythia.config.json`, which
is copied into the runtime image. Changing a source or connector is a config edit
+ rebuild/redeploy; there is no admin surface and no database. (`readGasLimit` also
lives in that config — default 100M, so dirty reads never fail on gas.)

## Build and run

Build the image (from the repo root, where the `Dockerfile` lives):

```sh
docker build -t pythia:local .
```

Run it, mapping the port and mounting a volume for the usage-stats snapshot:

```sh
docker run -d --name pythia --restart unless-stopped \
  -p 127.0.0.1:8080:8080 \
  -v pythia-data:/data \
  -e STATS_FILE=/data/stats.json \
  -e PYTHIA_API_KEYS='[]' \
  pythia:local
```

Add connector keys as you wire them in, e.g.
`-e PYTHIA_API_KEYS='[{"name":"OuronetUI","key":"pk_live_…"}]'`. The named volume
`pythia-data` persists the aggregate stats across redeploys.

**On redeploy**, stop the old container *gracefully* so its last counts flush:
`docker stop pythia` (SIGTERM → the server writes its stats snapshot) then
`docker rm pythia` — **not** `docker rm -f` (SIGKILL loses un-flushed counts). The
image creates `/data` owned by the non-root `pythia` user (uid 1001), so a fresh
volume is writable out of the box; a pre-existing **root-owned** volume needs a
one-time fix: `docker run --rm -v pythia-data:/data alpine chown -R 1001:1001 /data`.

Verify it serves:

```sh
curl http://localhost:8080/healthz            # service liveness + routing tri-state
curl http://localhost:8080/api/v1/connectors  # { "connectors": [...] }
curl http://localhost:8080/                    # the landing page HTML
```

### Local run without Docker

The same built entry runs directly from the workspace:

```sh
npm run build                                   # emits apps/pythia/dist
npm run start --workspace=@ancientpantheon/pythia   # node dist/server.js on PORT
```

## DNS

The service is published at **`pythia.ancientholdings.eu`**. Point that A/AAAA
record (or the ingress/CNAME in front of the container host) at the running
container's `PORT`. TLS is terminated by the fronting proxy/ingress — the Node
process itself serves plain HTTP on `PORT`.

## Notes

- The `CMD` runs the **built** JS (`node apps/pythia/dist/server.js`), never
  `tsx`/source — the image carries `dist` + pruned production `node_modules` only.
- The runtime stage runs as a non-root user (`pythia`, uid 1001).
- A build-time probe fails the build if `dist/server.js`, the config, or the
  landing `index.html` is missing, so a broken image never reaches the registry.
