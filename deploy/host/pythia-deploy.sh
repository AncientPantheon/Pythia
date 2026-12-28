#!/usr/bin/env bash
#
# Pythia on-box deployer — zero-downtime blue-green rebuild + swap.
#
# Runs on the HOST as root (never in the container) so it can build images, manage
# containers, and reload Caddy — power the keyless app container deliberately does
# NOT have. It is triggered by a request file the container drops in the deploy
# spool (POST /api/admin/deploy) and streams all progress into `<id>.log`, which
# the container tails back to the operator's browser over SSE.
#
# Blue-green: rebuild the image from origin/main, start it as the OTHER color on
# the OTHER loopback port (blue=8080, green=8081), health-check it, atomically flip
# Caddy's upstream snippet to it, then gracefully retire the old color. The site is
# served by the old container the entire time until Caddy flips — no interruption,
# and the public ports (80/443, terminated by Caddy) never change.
#
# Usage: pythia-deploy.sh <deploy-id>
set -Eeuo pipefail

# The container (uid 1001) tails state/<id>.log + reads state/<id>.status over SSE,
# so every file root creates in the state dir MUST be world-readable regardless of
# the host's inherited umask — pin it rather than trust the environment.
umask 022

ID="${1:?usage: pythia-deploy.sh <deploy-id>}"

# ── Box paths (override via env if your layout differs) ──────────────────────────
REPO="${PYTHIA_REPO:-/opt/pythia}"
ENV_FILE="${PYTHIA_ENV_FILE:-/opt/pythia/pythia.env}"
IMAGE="${PYTHIA_IMAGE:-pythia:latest}"
UPSTREAM_INC="${PYTHIA_CADDY_UPSTREAM:-/etc/caddy/pythia-upstream.caddy}"
CADDYFILE="${PYTHIA_CADDYFILE:-/etc/caddy/Caddyfile}"
BLUE_PORT=8080
GREEN_PORT=8081

# The spool base lives at <pythia-data mountpoint>/deploy — the same named volume the
# container mounts at /data (PYTHIA_DEPLOY_DIR=/data/deploy). It is SPLIT into two
# dirs so root never writes into a container-writable directory:
#   <base>/requests — CONTAINER-WRITABLE (uid 1001): the container drops
#                     <id>.request.json here; the path unit watches it.
#   <base>/state    — ROOT-OWNED, mode 0755 (world-readable so the uid-1001 container
#                     can READ, but not write, the log/status for the SSE stream).
#                     The deployer writes <id>.log + <id>.status HERE.
if [ -n "${PYTHIA_SPOOL:-}" ]; then
  SPOOL="$PYTHIA_SPOOL"
else
  SPOOL="$(docker volume inspect -f '{{.Mountpoint}}' pythia-data)/deploy"
fi
REQ_DIR="$SPOOL/requests"
STATE_DIR="$SPOOL/state"

LOG="$STATE_DIR/$ID.log"
STATUS="$STATE_DIR/$ID.status"

# Belt-and-suspenders: the container can write the requests dir but NOT the state dir,
# so log/status can never be pre-seeded as a symlink by the unprivileged side — but if
# either path is a symlink, refuse rather than let root follow it to write elsewhere.
if [ -L "$LOG" ] || [ -L "$STATUS" ]; then
  echo "refusing: $ID log/status is a symlink" >&2
  exit 1
fi

START=$(date +%s)
elapsed() { printf '%dm%02ds' $(( ($(date +%s)-START)/60 )) $(( ($(date +%s)-START)%60 )); }
log()   { printf '%s\n' "$*" >>"$LOG"; }
phase() { log ""; log "═══ [$(elapsed)] $* ═══"; }
fail()  { log "✗ $*"; echo failed >"$STATUS"; exit 1; }

# ── Heartbeat: the canonical "always-moving" guarantee ────────────────────────────
# A long docker step (the native better-sqlite3 build, the chown -R) emits nothing for
# minutes, so the SSE terminal looks frozen even though the deploy is fine. A background
# ticker appends a heartbeat line every few seconds so the log ALWAYS grows — the operator
# can tell at a glance the deploy is alive; if the heartbeat STOPS, it is genuinely stuck.
HEARTBEAT_PID=""
start_heartbeat() {
  ( while true; do sleep 6; printf '  · still working · elapsed %s\n' "$(elapsed)" >>"$LOG"; done ) &
  HEARTBEAT_PID=$!
}
stop_heartbeat() { [ -n "$HEARTBEAT_PID" ] && kill "$HEARTBEAT_PID" 2>/dev/null; HEARTBEAT_PID=""; }
trap 'stop_heartbeat' EXIT

trap 'log "✗ deploy aborted (error near line $LINENO)"; echo failed >"$STATUS"' ERR
# A SIGKILL/timeout (systemd) or Ctrl-C must not leave status stuck at "running":
# mark failed on TERM/INT so the panel and the stale-claim reclaim agree.
trap 'echo failed >"$STATUS" 2>/dev/null; exit 1' TERM INT

# Create the log fresh in the (root-owned) state dir before writing status.
: >"$LOG"
echo running >"$STATUS"
log "▶ host deployer started ($(date -u +%FT%TZ))"
start_heartbeat

# 1) Refresh source to exactly origin/main (reset --hard: the box's checkout is a
#    build input, never a place local edits live).
phase "1/5 · Refresh source (origin/main) + adopt the newest resolvable organs"
cd "$REPO"
git fetch origin main 2>&1 | tee -a "$LOG"
# reset --hard also discards the PREVIOUS deploy's pin bumps, so the tree stays clean
# and the organ bump re-resolves from a known base (same model as the Mnemosyne deployer).
git reset --hard origin/main 2>&1 | tee -a "$LOG"

# Adopt the newest resolvable organs. The image builds with `npm ci`, which installs the
# lockfile EXACTLY — so without this step a deploy can never pick up a newly published
# constructor, no matter what the admin panel advertises as available. Bumping the pins
# here (package.json + package-lock) before the build is what makes "Deploy" actually
# adopt Codex/Khronoton releases. See automaton/05 §1c.
#
# WHICH organs, and HOW, live in `scripts/organ-bump.mjs` — NOT here. Before that file the
# list lived twice (this script + `devUpdate.ts`) and a single combined
# `npm install <organ-a>@latest <organ-b>@latest` did the work. npm treats a combined
# install as all-or-nothing, so on 2026-12-25 one organ's peer conflict silently took the
# other down with it and v3.3.15 shipped with BOTH organs on their old pins. The resolver
# attempts each organ independently and walks back to the newest release that actually
# resolves. See `docs/work/organ-version-adoption/design.md`.
#
# node runs in a THROWAWAY CONTAINER, not on the host: this box is deliberately minimal
# (Docker only — no Node/npm installed), so calling node/npm directly aborts the deploy
# with "command not found". The same node image the build uses is already local/cached.
# This is also why the resolver is plain `.mjs`: it runs BEFORE the image build, so no
# `dist/` exists and no `tsc` can run at this point.
#
# BEST-EFFORT: a registry hiccup — or a constructor's unsatisfiable peer graph — must
# never fail an otherwise-good Pythia deploy. On failure we log and continue, building the
# constructor pins committed on main.
log "→ adopting the newest resolvable organs (node in a throwaway container)"
BUMPED=0
HELD_BACK=""
BUMP_RC=0
# tee writes the resolver's stream (its `ORGAN-HELDBACK <tab-separated>` lines and its human
# verdict table) to the operator's log, plus a scratch copy read back below for the closing
# summary. `|| BUMP_RC=...` keeps `set -e`/the ERR trap off a non-zero resolver exit, which
# is a verdict, not a crash. `PIPESTATUS[0]` (not `$?`) so a `tee` failure is never mistaken
# for a resolver verdict.
#
# --verdict-out writes INTO THE REPO MOUNT, not into $STATE_DIR, and the file is relocated
# to the state dir only after the build settles (see step 2). Two deliberate reasons:
#   · This container runs `npm install`, i.e. arbitrary third-party lifecycle scripts, AS
#     ROOT. $STATE_DIR also holds <id>.log and <id>.status — the operator's live SSE feed.
#     Mounting it here would let a postinstall script rewrite the deploy's own progress
#     report. The repo mount is already exposed to those scripts; the state dir is not, and
#     that asymmetry is worth keeping.
#   · The verdicts describe pins the build may yet REVERT. Writing them before the build
#     would record an adoption that was rolled back minutes later.
BUMP_OUT="$(mktemp)"
VERDICT_STAGE="$REPO/.organ-verdicts.json"
rm -f "$VERDICT_STAGE"   # never let a previous deploy's staged file be read as this one's
docker run --rm -v "$REPO":/w -w /w node:22-alpine \
     node scripts/organ-bump.mjs --verdict-out /w/.organ-verdicts.json 2>&1 \
     | tee -a "$LOG" "$BUMP_OUT" || BUMP_RC="${PIPESTATUS[0]}"

# Held-back organs for the closing summary, read off the resolver's FLAT line:
#   ORGAN-HELDBACK <tab> <pkg> <tab> <installed> <tab> <reason>
# Deliberately NOT parsed out of the `ORGAN-VERDICT {json}` line. That used to be how both
# this summary and the panel's file were built, and it was wrong twice over: it depended on
# `note` being the object's LAST key, and it recovered structure from a stream that also
# carries npm's own stdout/stderr verbatim — so any line a package's postinstall printed
# beginning `ORGAN-VERDICT ` was concatenated into the file the panel trusts, first match
# winning. The resolver now writes its own JSON; bash only moves the file.
# `grep ... || true` because "no organ held back" is the good case and grep exits 1 on no
# match, which `set -e` would otherwise treat as fatal.
while IFS=$'\t' read -r _tag organ_pkg organ_from organ_reason; do
  [ -n "$organ_pkg" ] || continue
  # `unknown` is the resolver's own placeholder for an unreadable floor — print that in
  # words rather than the nonsense "vunknown".
  if [ "$organ_from" = "unknown" ]; then organ_at="installed version unknown"; else organ_at="v$organ_from"; fi
  HELD_BACK="${HELD_BACK}${HELD_BACK:+$'\n'}  ⚠ ${organ_pkg} ($organ_at) — ${organ_reason}"
done < <(grep "^ORGAN-HELDBACK"$'\t' "$BUMP_OUT" || true)
rm -f "$BUMP_OUT"

# Did the tree ACTUALLY change? Ask git, do not infer it from the exit code.
#
# The resolver bumps organs one at a time, each `npm install` persisting its pin
# immediately, but the exit code is only decided after the whole loop. If the container
# dies partway through (OOM-kill during a memory-hungry install → 137, timeout → 143), the
# tree carries organ A's new pins while the exit code is neither 0 nor 3. Trusting the exit
# code there would log "continuing with the pins committed on main" — false — and leave
# step 2's revert UNARMED for an adopted organ that may well be what breaks the build.
# `git diff --quiet` observes the tree instead of taking the resolver's word for it.
if git -C "$REPO" diff --quiet -- package-lock.json apps/pythia/package.json; then
  BUMPED=0
else
  BUMPED=1
fi

# Three outcomes, three honest messages. Exit 3 ("nothing adopted") is NOT a failure: every
# organ was already current or deliberately held back. The old `if docker run; then
# BUMPED=1; else warn; fi` folded that case into "failed" and printed a bump-failed warning
# when in truth there was simply nothing to bump.
case "$BUMP_RC" in
  0) log "✓ organ pins bumped — see the verdicts above" ;;
  3) log "= no organ pin changed (already current, or held back) — not a deploy failure" ;;
  *) log "⚠ organ bump exited $BUMP_RC — see above; proceeding with whatever pins are on disk" ;;
esac
if [ "$BUMP_RC" != 0 ] && [ "$BUMPED" = 1 ]; then
  # Worth saying out loud: the run did not finish cleanly, yet pins DID move. This is the
  # case the old exit-code-only logic got wrong.
  log "  ⚠ note: the bump did not complete cleanly but the tree DID change — the revert path is armed"
fi

# 2) Build the new image. Prefer BuildKit + --progress=plain (line-by-line, no
#    cursor-rewrite → cleaner SSE terminal) WHEN buildx is present; otherwise fall
#    back to the legacy builder, which streams fine and is all some hosts have.
BUILD_OUT="$(mktemp)"
build_image() {
  : >"$BUILD_OUT"
  if DOCKER_BUILDKIT=1 docker buildx version >/dev/null 2>&1; then
    DOCKER_BUILDKIT=1 docker build --progress=plain -t "$IMAGE" "$REPO" 2>&1 | tee -a "$LOG" "$BUILD_OUT"
  else
    log "(buildx not present — using the legacy builder)"
    docker build -t "$IMAGE" "$REPO" 2>&1 | tee -a "$LOG" "$BUILD_OUT"
  fi
  return "${PIPESTATUS[0]}"
}

# The single most useful line of a failed build, for the panel's reason field.
#
# Ordered by how specific the signal is, not by where it appears: an OOM kill or a full
# disk explains EVERY later error in the log, so it must win over the `tsc` diagnostics it
# caused. Falls back to the last non-empty line, which beats saying nothing.
build_failure_reason() {
  local hit
  hit="$(grep -m1 -iE "no space left on device|cannot allocate memory|killed|out of memory|oom" "$BUILD_OUT" 2>/dev/null || true)"
  [ -z "$hit" ] && hit="$(grep -m1 -E "error TS[0-9]+" "$BUILD_OUT" 2>/dev/null || true)"
  [ -z "$hit" ] && hit="$(grep -m1 -iE "^ERROR|npm ERR!|ERESOLVE" "$BUILD_OUT" 2>/dev/null || true)"
  [ -z "$hit" ] && hit="$(grep -v "^[[:space:]]*$" "$BUILD_OUT" 2>/dev/null | tail -1 || true)"
  printf "%s" "$hit" | tr -d "\r" | cut -c1-300
}

# Resource state at the moment of failure. An intermittent build failure that reverts the
# organ adoption looks identical to a deterministic incompatibility on the panel, and the
# two have completely different fixes — this is how the NEXT failure tells us which it was
# without anyone having to reproduce it.
log_build_resources() {
  log "  build-host state at failure:"
  df -h "$REPO" /var/lib/docker 2>/dev/null | sed "s/^/    /" | tee -a "$LOG" >/dev/null || true
  free -m 2>/dev/null | sed "s/^/    /" | tee -a "$LOG" >/dev/null || true
}

phase "2/5 · Build image"
# The organ bump in step 1 is BEST-EFFORT — but until now only a *registry* failure
# was handled, not an *incompatible release*. On 2026-09-27 codex@0.11.0 widened its
# `SeedType` with "stoic" while khronoton-core's mirrored `StoaChainSeedType` still had
# the old three, so `tsc` failed inside the image build and EVERY deploy died at this
# phase — including deploys carrying Pythia's own unrelated fixes. A constructor's
# breaking release must never hold Pythia's releases hostage.
#
# So: if the build fails AND we bumped, restore the pins committed on main and rebuild
# once. Only a failure on BOTH is a real deploy failure. (`if !` suppresses `set -e`/the
# ERR trap for the probe, which is exactly what we want here.)
if ! build_image; then
  REVERT_REASON="$(build_failure_reason)"
  log_build_resources
  if [ "$BUMPED" = 1 ]; then
    log "⚠ build FAILED with the newly adopted organ pins."
    log "  reason: ${REVERT_REASON:-unknown (see the build output above)}"
    log "  Restoring the pins committed on main and rebuilding ONCE."
    git -C "$REPO" reset --hard origin/main 2>&1 | tee -a "$LOG"
    if ! build_image; then
      fail "build failed with BOTH the newly adopted organ pins and the committed ones"
    fi
    log "✓ built with the COMMITTED organ pins — the adopted release is broken, see the tsc errors above."
    log "  Pythia deployed fine; that constructor needs a fix before its release is usable."
    # The adoption was rolled back, so the staged verdicts describe a tree that is no longer
    # on disk. Discarding them is the honest move: publishing "adopted 1.14.0" for pins the
    # build just threw away would have the panel assert a version the running image does not
    # contain. The previous deploy's file survives instead, and the reason is in this log.
    REVERTED_ADOPTION=1
  else
    fail "docker build failed (constructors were already at the committed pins)"
  fi
fi

# Publish the verdicts the panel reads — AFTER the build settled, so a reverted adoption is
# never recorded as an adoption (see the revert branch above). Root-owned state dir: root
# writes, the uid-1001 container only reads, same mechanism as <id>.log and <id>.status.
# One file, overwritten per deploy — latest wins, no history, no growth.
if [ "${REVERTED_ADOPTION:-0}" = 1 ]; then
  # Previously this DISCARDED the staged verdicts and kept the last deploy's file. The
  # intent was honest — never publish "adopted 1.14.0" for pins the build threw away — but
  # the effect was that a reverted adoption is INDISTINGUISHABLE on the panel from "no
  # deploy has run": a bare `v1.8.1 → v1.14.0` arrow with no explanation. An operator then
  # sees organs that never update and nothing anywhere saying why, which is exactly the
  # invisible-failure pattern this project keeps paying for.
  #
  # So: rewrite each ADOPTED verdict as `reverted`, carrying the build's own failure line,
  # and publish that. The panel reports the version that was tried and why it was rolled
  # back. Verdicts that were already `held-back` pass through untouched — the resolver
  # refused those before the build ever ran, so the revert says nothing about them.
  if [ -s "$VERDICT_STAGE" ] && command -v docker >/dev/null 2>&1; then
    REVERT_REASON="${REVERT_REASON:-the image build failed with this version; the committed pin was restored}" \
    docker run --rm -i -e REVERT_REASON node:22-alpine node -e '
      let raw = ""; process.stdin.on("data", d => raw += d).on("end", () => {
        try {
          const v = JSON.parse(raw);
          const list = Array.isArray(v) ? v : (v.verdicts ?? []);
          const out = list.map(x => x && x.outcome === "adopted"
            ? { ...x, outcome: "reverted", to: x.from, note: process.env.REVERT_REASON }
            : x);
          process.stdout.write(JSON.stringify(Array.isArray(v) ? out : { ...v, verdicts: out }));
        } catch { process.stdout.write(raw); }
      });
    ' <"$VERDICT_STAGE" >"$VERDICT_STAGE.rev" 2>/dev/null && mv -f "$VERDICT_STAGE.rev" "$VERDICT_STAGE"
  fi
  if [ -s "$VERDICT_STAGE" ]; then
    VERDICT_TMP="$(mktemp "$STATE_DIR/organ-verdicts.XXXXXX")"
    cat "$VERDICT_STAGE" >"$VERDICT_TMP"
    chmod 0644 "$VERDICT_TMP"
    mv -f "$VERDICT_TMP" "$STATE_DIR/organ-verdicts.json"
    log "→ organ verdicts published as REVERTED — the panel will say the adoption was rolled back"
  else
    log "⚠ adoption reverted but no verdicts to rewrite — keeping the previous file"
  fi
  rm -f "$VERDICT_STAGE"
elif [ -s "$VERDICT_STAGE" ]; then
  # temp+rename INSIDE the state dir: atomic on the same filesystem, so a reader never sees
  # half a file, and the rename REPLACES any symlink at the destination rather than writing
  # through it. mktemp makes 0600, so chmod before the rename — the container reads this and
  # the host's umask must not decide that. No `.json` on the template: a suffix after the
  # X's is a GNU extension, and the final name comes from the rename anyway.
  VERDICT_TMP="$(mktemp "$STATE_DIR/organ-verdicts.XXXXXX")"
  cat "$VERDICT_STAGE" >"$VERDICT_TMP"
  chmod 0644 "$VERDICT_TMP"
  mv -f "$VERDICT_TMP" "$STATE_DIR/organ-verdicts.json"
  rm -f "$VERDICT_STAGE"
  log "→ organ verdicts published for the admin panel (state/organ-verdicts.json)"
else
  # No file at all means the resolver could not run. Leave the previous answer in place: a
  # panel that silently stops explaining a held-back organ because one deploy hiccuped is
  # worse than one showing the last known answer.
  log "⚠ no organ verdicts produced — keeping the previous state/organ-verdicts.json, if any"
fi

# 3) Pick the target color (the one NOT currently serving).
if docker ps --format '{{.Names}}' | grep -qx 'pythia-green'; then
  OLD=green; NEW=blue;  NEW_PORT=$BLUE_PORT
else
  OLD=blue;  NEW=green; NEW_PORT=$GREEN_PORT
fi
log "→ current live: $OLD · deploying to: $NEW (127.0.0.1:$NEW_PORT)"

# 4) Start the NEW container. Same named volume → same connectors/settings/stats/
#    verifiers data AND the same /data/deploy spool this very log lives on, which
#    is what lets the SSE stream survive the swap. PORT + PYTHIA_COLOR tell the
#    container which side of the blue-green pair it is.
phase "3/5 · Start new container (pythia-$NEW · 127.0.0.1:$NEW_PORT)"
docker rm -f "pythia-$NEW" >/dev/null 2>&1 || true  # stale corpse from a failed run
docker run -d --name "pythia-$NEW" --restart unless-stopped \
  -p "127.0.0.1:$NEW_PORT:$NEW_PORT" \
  -e PORT="$NEW_PORT" \
  -e PYTHIA_COLOR="$NEW" \
  --env-file "$ENV_FILE" \
  -v pythia-data:/data \
  "$IMAGE" 2>&1 | tee -a "$LOG"

# 5) Health-check the new container before routing any traffic to it.
phase "4/5 · Health-check new container"
healthy=0
for i in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$NEW_PORT/healthz" >/dev/null 2>&1; then healthy=1; break; fi
  log "  … waiting for /healthz (attempt $i/30)"
  sleep 2
done
if [ "$healthy" != 1 ]; then
  docker rm -f "pythia-$NEW" >/dev/null 2>&1 || true
  fail "new container failed health check — old container kept live, nothing changed"
fi
log "✓ new container healthy"

# 6) Flip Caddy to the new port: atomic snippet replace (tmp file in the SAME
#    directory so mv is an atomic same-filesystem rename) + validate + graceful
#    reload. On validation failure the previous snippet is restored byte-for-byte
#    and the site never notices.
phase "5/5 · Cut over (Caddy) + retire old container"
log "→ flipping Caddy upstream to 127.0.0.1:$NEW_PORT"
prev="$(mktemp)"
had_prev=0
if [ -f "$UPSTREAM_INC" ]; then cp "$UPSTREAM_INC" "$prev"; had_prev=1; fi
tmp="$(mktemp "$UPSTREAM_INC.XXXXXX")"
printf 'reverse_proxy 127.0.0.1:%s\n' "$NEW_PORT" >"$tmp"
mv "$tmp" "$UPSTREAM_INC"
# caddy.service reloads as the 'caddy' user, not root — it must be able to READ
# the snippet. mktemp creates 0600, so widen to 0644 or the reload fails with
# "permission denied" even though `caddy validate` (run here as root) passed.
chmod 0644 "$UPSTREAM_INC"
if ! caddy validate --config "$CADDYFILE" 2>&1 | tee -a "$LOG"; then
  if [ "$had_prev" = 1 ]; then mv "$prev" "$UPSTREAM_INC"; else rm -f "$UPSTREAM_INC" "$prev"; fi
  docker rm -f "pythia-$NEW" >/dev/null 2>&1 || true
  fail "caddy validate failed — previous snippet restored, old container kept live"
fi
rm -f "$prev"
systemctl reload caddy 2>&1 | tee -a "$LOG"
log "✓ Caddy now routing to $NEW (127.0.0.1:$NEW_PORT)"

# 7) Retire the old color GRACEFULLY: docker stop (SIGTERM → the server flushes
#    its stats snapshot) then rm — never `rm -f` (SIGKILL loses un-flushed counts).
docker stop "pythia-$OLD" >/dev/null 2>&1 || true
docker rm "pythia-$OLD" >/dev/null 2>&1 || true
log "✓ old container (pythia-$OLD) stopped + removed"

# 8) Reclaim the image the retired color was running.
#    `docker build -t pythia:latest` UNTAGS the previous image rather than deleting it,
#    so EVERY deploy leaves one dangling <none> layer set behind. Nothing ever pruned
#    them: ~250 accumulated (~179 GB) and filled the 232 GB disk to 100% on 2026-09-27,
#    wedging the box — journald "No space left on device", then the OOM killer took
#    chainweb-node, and Pythia (the fleet chokepoint) went dark for a day.
#
#    Placement matters, twice over:
#      · AFTER the old container is removed — Docker refuses to prune an image that a
#        container still references, so pruning any earlier reclaims nothing at all.
#      · ONLY on the success path — `fail()` exits, so a failed or rolled-back deploy
#        still keeps the prior image intact and re-runnable.
#
#    `docker image prune -f` removes ONLY dangling <none> images. The two live TAGGED
#    images (this deploy's pythia:latest and the chainweb node's stoa-node:latest) are
#    never candidates. Build cache is capped by age rather than wiped, so the next
#    deploy still gets a warm npm ci / better-sqlite3 layer.
#
#    Best-effort throughout: a cleanup failure must never fail an otherwise-good deploy.
log "→ reclaiming dangling images (root fs free before: $(df -Ph / | awk 'NR==2{print $4}'))"
docker image prune -f 2>&1 | tee -a "$LOG" || log "⚠ image prune failed — continuing"
docker builder prune -f --filter until=168h 2>&1 | tee -a "$LOG" \
  || log "⚠ builder prune skipped (filter unsupported on this docker) — continuing"
log "✓ cleanup done (root fs free after: $(df -Ph / | awk 'NR==2{print $4}'))"

stop_heartbeat
log "✓ deploy complete in $(elapsed)"
# A held-back organ is still a SUCCESSFUL deploy (Pythia's releases are never hostage to a
# constructor) — but never a silent one. The 2026-12-25 incident cost a full diagnostic
# round-trip precisely because the deploy said "success" and said nothing about the organs
# it left behind, with the verdicts buried thousands of build lines up. Repeat them here,
# where the operator is already looking.
if [ -n "$HELD_BACK" ]; then
  log ""
  log "⚠ organ(s) held back — the deploy SUCCEEDED, but these did not advance:"
  log "$HELD_BACK"
  log "  This is deliberate: adopting them needs the named requirement satisfied upstream."
  log "  Full per-organ verdicts are in step 1/5 above."
fi
echo success >"$STATUS"
