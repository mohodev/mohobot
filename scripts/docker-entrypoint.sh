#!/bin/sh
# moa container entrypoint.
#
# Persistence is native now: the app resolves every mutable path through
# MOHO_DATA_DIR (src/core/data-dir.ts), so this script no longer symlinks
# /app/data onto the volume. Its jobs (all idempotent, none change app
# behaviour beyond deployment wiring):
#
#   1. Ensure `localhost` resolves (some microVM/container images ship an
#      /etc/hosts without it, which breaks loopback tooling and healthchecks).
#   2. Resolve the data directory (default /data/mohobot-data on the
#      persistent volume; see "layout" below), create it, and seed it from
#      the image's single seed copy on first boot only. The seed source
#      is $MOHO_SEED_DIR (image default /app/data-seed; an old image
#      without data-seed/ falls back to /app/data), exported so the app
#      itself does fill-missing seeding of its allowlisted templates
#      from the same source on every boot (seedDataDir), so upgrades add
#      new templates without ever overwriting user files. Both seed paths
#      copy ONLY the allowlisted templates below (mirror of SEED_FILES in
#      src/core/data-dir.ts): anything else sitting in the seed tree --
#      .env*, local overlays, databases, private notes -- is never copied
#      into the data volume, even if an operator points MOHO_SEED_DIR at
#      a live data/ directory.
#   3. Point TMPDIR under /data (persistent volume) when writable.
#   4. Resolve the admin bind, per variable, in priority order: explicit
#      MOHO_ADMIN_HOST/PORT > injected $PORT mapping (0.0.0.0:$PORT) >
#      Maritime detection > app default 127.0.0.1:3210. Maritime's
#      contract injects PORT=18789 (forwarder 8080 -> 18789; never set
#      PORT yourself) and sets HOME=/data, but a dashboard GitHub-source
#      deploy was measured (2026-12-19) NOT injecting PORT, which left
#      the app on loopback:3210 unreachable behind the forwarder. So
#      HOME=/data is the platform signal: it exports MOHO_PLATFORM=
#      maritime for the app (first-run setup trust model, see
#      AdminServer) and, for any bind variable still unset after the
#      $PORT mapping, defaults it to the Maritime bind 0.0.0.0:18789 --
#      exactly the built-in PORT semantics, no manual env needed.
#      Local Docker (HOME=/root or /home/node) never triggers this.
#      Binding non-loopback additionally requires the explicit
#      MOHO_ADMIN_ALLOW_NON_LOOPBACK=1 opt-in checked by the admin
#      server; setting a non-loopback host here is that opt-in, so
#      default it on.
#   5. Drop privileges: when started as root, chown the data/tmp dirs to
#      the unprivileged `node` user and exec the command via gosu. The
#      image deliberately has no USER directive so this root phase can
#      migrate a legacy root-owned volume; `docker run --user node` also
#      works when the volume is already node-owned (steps that need root
#      are skipped, and an unwritable data dir is a hard error instead of
#      a silent fallback to ephemeral storage).
#
# Layout: MOHO_DATA_DIR defaults to /data/mohobot-data, NOT /data itself.
# The legacy symlink deployment already kept state in /data/mohobot-data,
# so existing volumes need zero migration; /data/tmp (TMPDIR) and the
# platform's HOME=/data stay outside the app state tree, and backing up
# the app is backing up one directory. Set MOHO_DATA_DIR explicitly to
# override (relative values resolve against MOHO_ROOT, mirroring the app).
#
# Legacy compatibility (never lose state):
#   - /app/data is a symlink (old entrypoint) pointing at a non-empty dir,
#     or a real directory holding user state (a volume mounted there, or
#     the old read-only-root fallback): if the resolved data dir is still
#     empty, the legacy location is adopted as MOHO_DATA_DIR and a warning
#     explains how to switch deliberately. If both hold state, the
#     resolved dir wins and the legacy dir is left untouched.
#   - MOHO_PERSIST_DATA_DIR (old override) and MOHO_DATA_LINK=0 (old
#     opt-out, in-tree /app/data) are still honoured when MOHO_DATA_DIR
#     is unset or still at the image default.
#   - No new symlink is ever created; an existing one is left in place so
#     any residual <root>/data readers keep seeing the same state.
#
# Escape hatch: MOHO_RUN_AS_USER=root keeps the process as root (warned).
# Tests: scripts/docker-entrypoint.test.sh simulates the scenarios above
# with MOHO_ROOT / MOHO_ENTRYPOINT_HOSTS_FILE pointing at temp dirs.
set -eu

APP_ROOT="${MOHO_ROOT:-/app}"
APP_DATA="$APP_ROOT/data"
DEFAULT_DATA_DIR="/data/mohobot-data"
HOSTS_FILE="${MOHO_ENTRYPOINT_HOSTS_FILE:-/etc/hosts}"
RUN_AS_USER="${MOHO_RUN_AS_USER:-node}"

log() { echo "[entrypoint] $*"; }
warn() { echo "[entrypoint] WARNING: $*" >&2; }

# Relative paths resolve against APP_ROOT, exactly like resolveDataDir.
abs_path() {
  case "$1" in
    /*) printf '%s\n' "$1" ;;
    *) printf '%s/%s\n' "$APP_ROOT" "$1" ;;
  esac
}

# Seed source: explicit MOHO_SEED_DIR wins (relative = against APP_ROOT,
# mirroring resolveSeedDir in the app); else the image's data-seed/;
# else <APP_ROOT>/data, the old double-seed image layout. Exported below
# so entrypoint and app seed from the same tree.
if [ -n "${MOHO_SEED_DIR:-}" ]; then
  SEED_DIR="$(abs_path "$MOHO_SEED_DIR")"
elif [ -d "$APP_ROOT/data-seed" ]; then
  SEED_DIR="$APP_ROOT/data-seed"
else
  SEED_DIR="$APP_DATA"
fi

dir_nonempty() {
  [ -d "$1" ] && [ -n "$(ls -A "$1" 2>/dev/null)" ]
}

# A real /app/data directory in the image holds only seed templates, so
# "user state" is detected by state markers, not mere non-emptiness.
has_user_state() {
  for marker in .env .env.local config.json mohobot.db api-keys.db \
    .moho-seed.json backups files chat; do
    if [ -e "$1/$marker" ]; then
      return 0
    fi
  done
  return 1
}

# Seed allowlist: the ONLY files copied from SEED_DIR into a fresh
# DATA_DIR on first boot, one relative path per line. Mirrors SEED_FILES
# in src/core/data-dir.ts (the app's fill-missing list) and the explicit
# COPY list in the Dockerfile; src/core/deploy-hardening.test.ts fails
# if the three drift apart. Default-deny: a file not listed here --
# .env*, *.local.*, *.db, operator notes -- never reaches the volume,
# however it got into the seed tree. Keep in sync by editing all three.
seed_allowlist() {
  cat <<'MOHO_SEED_ALLOWLIST'
config/global.yaml
config/bots/main.yaml
config/global.local.example.yaml
provider.yaml
provider.example.yaml
config.example.json
.env.example
characters/moho.md
prompts/moho-system.md
models/free-endpoint-catalog.json
prompts/V6 图片识别提示词.txt
prompts/乐正绫1.0.txt
prompts/初音未来1.0.txt
prompts/墨清弦1.0.txt
prompts/天依1.0.txt
prompts/天依测试.txt
prompts/心华1.0.txt
prompts/摩柯1.0.txt
prompts/星尘1.0.txt
prompts/海伊1.0.txt
prompts/言和1.0.txt
prompts/诗岸1.0.txt
prompts/赤羽1.0.txt
prompts/龙牙1.0.txt
admin/prompt-source.json
admin/prompt-source-vc.json
MOHO_SEED_ALLOWLIST
}

# 1. localhost in /etc/hosts (best effort: the file may be read-only).
if ! grep -qsE '(^|[[:space:]])localhost([[:space:]]|$)' "$HOSTS_FILE"; then
  echo "127.0.0.1 localhost" >> "$HOSTS_FILE" 2>/dev/null || true
fi

# 2. Resolve the data directory.
DATA_DIR="$(abs_path "${MOHO_DATA_DIR:-$DEFAULT_DATA_DIR}")"
if [ "$DATA_DIR" = "$DEFAULT_DATA_DIR" ]; then
  # Image default still in place: honour the legacy overrides.
  if [ -n "${MOHO_PERSIST_DATA_DIR:-}" ]; then
    DATA_DIR="$(abs_path "$MOHO_PERSIST_DATA_DIR")"
    log "MOHO_PERSIST_DATA_DIR is deprecated; using it as MOHO_DATA_DIR=$DATA_DIR"
  elif [ "${MOHO_DATA_LINK:-1}" = "0" ]; then
    DATA_DIR="$APP_DATA"
    log "MOHO_DATA_LINK=0 (legacy opt-out): data lives in-tree at $DATA_DIR"
  fi
fi

# Legacy adoption: an old symlink target or stateful /app/data wins over
# an empty resolved dir, so upgrading the image never orphans state.
LEGACY_DIR=""
if [ -L "$APP_DATA" ]; then
  legacy_target="$(readlink "$APP_DATA" 2>/dev/null || true)"
  if [ -n "$legacy_target" ]; then
    LEGACY_DIR="$(abs_path "$legacy_target")"
  fi
elif [ -d "$APP_DATA" ] && has_user_state "$APP_DATA"; then
  LEGACY_DIR="$APP_DATA"
fi

if [ -n "$LEGACY_DIR" ] && [ "$LEGACY_DIR" != "$DATA_DIR" ] && dir_nonempty "$LEGACY_DIR"; then
  if dir_nonempty "$DATA_DIR"; then
    warn "both $DATA_DIR and legacy $LEGACY_DIR hold state; using $DATA_DIR and leaving $LEGACY_DIR untouched"
  else
    warn "adopting legacy data directory $LEGACY_DIR (resolved $DATA_DIR is empty) so existing state is not orphaned"
    warn "to switch deliberately: stop the container, move the state, remove the /app/data symlink/volume, then start again"
    DATA_DIR="$LEGACY_DIR"
  fi
fi

# No seed-source restore into /app/data any more: the app reads its
# templates from $MOHO_SEED_DIR directly, so a volume shadowing
# /app/data (or the single-seed image having no /app/data at all) does
# not hide them. Legacy state at /app/data was adopted above.

# Create + first-boot seed. Fail closed on an uncreatable/unwritable data
# dir: silently falling back to the image layer would lose state on the
# next container recreation, which is worse than not starting.
if ! mkdir -p "$DATA_DIR" 2>/dev/null; then
  echo "[entrypoint] ERROR: cannot create data directory $DATA_DIR" >&2
  echo "[entrypoint] ERROR: mount a writable volume at /data, or set MOHO_DATA_DIR to a writable path" >&2
  exit 1
fi
# First-boot allowlist seed, only into an empty data dir and never from
# the data dir onto itself (old-layout SEED_DIR=/app/data adopted as
# DATA_DIR, or an operator pointing both at one place). This also
# covers the legacy in-tree opt-out (MOHO_DATA_LINK=0): /app/data does
# not exist in the single-seed image, so it is created and seeded here;
# the app's fill-missing seed from $MOHO_SEED_DIR covers later boots.
# Only seed_allowlist() files are copied, each by explicit name -- never
# a whole-tree cp, which would carry any .env*/overlay/database that
# happens to sit in the seed tree into the volume. Symlinked seed files
# are refused for the same reason (a link could point at host secrets);
# missing templates are skipped, matching seedDataDir's tolerance.
if [ -d "$SEED_DIR" ] && [ "$SEED_DIR" != "$DATA_DIR" ] && ! dir_nonempty "$DATA_DIR"; then
  seed_allowlist | while IFS= read -r seed_rel; do
    [ -n "$seed_rel" ] || continue
    if [ -L "$SEED_DIR/$seed_rel" ]; then
      warn "refusing symlinked seed file $seed_rel"
      continue
    fi
    [ -f "$SEED_DIR/$seed_rel" ] || continue
    mkdir -p "$DATA_DIR/$(dirname "$seed_rel")" || exit 1
    cp -a "$SEED_DIR/$seed_rel" "$DATA_DIR/$seed_rel" || exit 1
  done
  log "seeded $DATA_DIR from $SEED_DIR (first boot, allowlisted templates only; app fill-missing seeding takes over from here)"
fi
MOHO_DATA_DIR="$DATA_DIR"
export MOHO_DATA_DIR
MOHO_SEED_DIR="$SEED_DIR"
export MOHO_SEED_DIR
log "data directory: $MOHO_DATA_DIR (seed source: $MOHO_SEED_DIR)"

# 3. TMPDIR under /data when possible.
TMPDIR="${TMPDIR:-/data/tmp}"
if mkdir -p "$TMPDIR" 2>/dev/null && [ -w "$TMPDIR" ]; then
  export TMPDIR
else
  TMPDIR=/tmp
  export TMPDIR
  warn "TMPDIR not writable under /data; falling back to /tmp (may be memory-backed on Maritime)"
fi

# 4. Admin bind resolution (see header job 4 for the priority order).
if [ -n "${PORT:-}" ]; then
  if [ -z "${MOHO_ADMIN_PORT:-}" ]; then
    MOHO_ADMIN_PORT="$PORT"
    export MOHO_ADMIN_PORT
  fi
  if [ -z "${MOHO_ADMIN_HOST:-}" ]; then
    MOHO_ADMIN_HOST="0.0.0.0"
    export MOHO_ADMIN_HOST
  fi
fi

# Maritime detection: the platform sets HOME=/data (its persistent
# volume). Assert the platform to the app and fill any bind variable
# the $PORT mapping left unset with the built-in PORT semantics
# (18789, forwarder 8080 -> 18789), so a zero-env Maritime deploy
# listens where the forwarder sends traffic even when the platform
# did not inject PORT. Explicit MOHO_ADMIN_* always wins, per variable.
case "${HOME:-}" in
  /data | /data/)
    if [ -z "${MOHO_PLATFORM:-}" ]; then
      MOHO_PLATFORM=maritime
      export MOHO_PLATFORM
    fi
    maritime_defaulted=""
    if [ -z "${MOHO_ADMIN_PORT:-}" ]; then
      MOHO_ADMIN_PORT=18789
      export MOHO_ADMIN_PORT
      maritime_defaulted="MOHO_ADMIN_PORT=18789"
    fi
    if [ -z "${MOHO_ADMIN_HOST:-}" ]; then
      MOHO_ADMIN_HOST="0.0.0.0"
      export MOHO_ADMIN_HOST
      maritime_defaulted="${maritime_defaulted:+$maritime_defaulted }MOHO_ADMIN_HOST=0.0.0.0"
    fi
    log "=============================================================="
    log "Maritime detected (HOME=/data): MOHO_PLATFORM=$MOHO_PLATFORM"
    if [ -n "$maritime_defaulted" ]; then
      log "no usable \$PORT/mapping for: $maritime_defaulted (built-in PORT=18789 semantics; forwarder 8080 -> 18789)"
      log "zero manual env needed; set MOHO_ADMIN_HOST / MOHO_ADMIN_PORT explicitly only to override"
    fi
    log "=============================================================="
    ;;
esac

# Non-loopback admin binding is refused by the server unless explicitly
# opted in. Reaching this point with a non-loopback host means the operator
# asked for it (directly, via $PORT, or via Maritime detection), so default
# the opt-in on -- but warn loudly about first-run setup exposure: on
# Maritime the URL is Private (platform-authenticated) by default and
# setup creates the first admin there, so it must stay Private until
# setup is done; elsewhere, without a preset master token setup is
# refused on non-loopback, so say what to do instead.
case "${MOHO_ADMIN_HOST:-}" in
  "" | 127.* | localhost | ::1)
    ;;
  *)
    if [ -z "${MOHO_ADMIN_ALLOW_NON_LOOPBACK:-}" ]; then
      MOHO_ADMIN_ALLOW_NON_LOOPBACK=1
      export MOHO_ADMIN_ALLOW_NON_LOOPBACK
    fi
    if [ "${MOHO_PLATFORM:-}" = "maritime" ]; then
      warn "admin console binds ${MOHO_ADMIN_HOST}:${MOHO_ADMIN_PORT:-3210} on Maritime."
      warn "first-run setup (create the admin account in the dashboard) is open while uninitialized:"
      warn "keep the agent URL Private until setup is done, then switch to Public."
    elif [ -z "${MOHO_ADMIN_TOKEN:-}" ]; then
      warn "admin console binds ${MOHO_ADMIN_HOST}:${MOHO_ADMIN_PORT:-3210} without MOHO_ADMIN_TOKEN preset."
      warn "unauthenticated setup is refused on non-loopback; preset MOHO_ADMIN_TOKEN via env secret, or bind loopback to initialize."
    fi
    ;;
esac

# 5. Privilege drop. Root phase only fixes ownership; the app itself
# (better-sqlite3 included) needs no privilege beyond writing DATA_DIR
# and TMPDIR, and /app stays root-owned read-only for the app user.
if [ "$(id -u)" = "0" ] && [ "$RUN_AS_USER" != "root" ] && [ -n "$RUN_AS_USER" ]; then
  if id "$RUN_AS_USER" >/dev/null 2>&1 && command -v gosu >/dev/null 2>&1; then
    # Recursive chown only when the top dir is not already owned by the
    # app user (legacy root-run volume); steady-state boots stay O(1)
    # even with a large files/ tree.
    if [ "$(stat -c %U "$DATA_DIR" 2>/dev/null || echo '?')" != "$RUN_AS_USER" ]; then
      log "chowning $DATA_DIR to $RUN_AS_USER (one-time migration from root-owned state)"
      chown -R "$RUN_AS_USER" "$DATA_DIR"
    fi
    chown "$RUN_AS_USER" "$TMPDIR" 2>/dev/null || true
    # Maritime sets HOME=/data; make sure the app user can write there
    # (top level only -- the state tree is chowned above).
    if [ -n "${HOME:-}" ] && [ -d "$HOME" ] && [ "$HOME" != "/root" ]; then
      chown "$RUN_AS_USER" "$HOME" 2>/dev/null || true
    else
      HOME="/home/$RUN_AS_USER"
      export HOME
    fi
    USER="$RUN_AS_USER"
    LOGNAME="$RUN_AS_USER"
    export USER LOGNAME
    log "dropping privileges to $RUN_AS_USER"
    exec gosu "$RUN_AS_USER" "$@"
  fi
  warn "cannot drop privileges (user '$RUN_AS_USER' or gosu missing); continuing as root"
elif [ "$(id -u)" = "0" ]; then
  warn "MOHO_RUN_AS_USER=root: running as root by operator request"
fi

# Non-root start (docker --user, or a platform that forces a uid): the
# volume must already be writable by this uid; say so plainly if not.
if [ "$(id -u)" != "0" ] && [ ! -w "$DATA_DIR" ]; then
  echo "[entrypoint] ERROR: data directory $DATA_DIR is not writable by uid $(id -u)" >&2
  echo "[entrypoint] ERROR: chown the volume to this uid, or start once as root so the entrypoint can migrate ownership to the node user" >&2
  exit 1
fi

exec "$@"
