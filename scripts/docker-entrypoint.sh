#!/bin/sh
# MohoBot container entrypoint.
#
# Jobs (all idempotent, none change app behaviour beyond deployment wiring):
#   1. Ensure `localhost` resolves (some microVM/container images ship an
#      /etc/hosts without it, which breaks loopback tooling and healthchecks).
#   2. Point TMPDIR under /data (persistent volume) when writable.
#   3. Wire the persistent data directory: the app still reads/writes
#      $MOHO_ROOT/data (DATA_DIR is not split out yet), so seed
#      /data/mohobot-data from the image's data-seed/ on first boot and
#      symlink /app/data to it. A volume mounted directly on /app/data is
#      respected as-is (seeded only if empty).
#   4. Map an injected $PORT (Maritime) onto the admin server:
#      MOHO_ADMIN_PORT=$PORT and MOHO_ADMIN_HOST=0.0.0.0, unless already set.
#      Binding non-loopback additionally requires the explicit
#      MOHO_ADMIN_ALLOW_NON_LOOPBACK=1 opt-in checked by the admin server;
#      setting a non-loopback host here is that opt-in, so default it on.
#
# Opt-outs: MOHO_DATA_LINK=0 disables step 3's /data symlink (data then lives
# in /app/data, seeded if empty); MOHO_PERSIST_DATA_DIR overrides the target.
set -eu

APP_ROOT="${MOHO_ROOT:-/app}"
SEED_DIR="$APP_ROOT/data-seed"
DATA_DIR="$APP_ROOT/data"
PERSIST_DIR="${MOHO_PERSIST_DATA_DIR:-/data/mohobot-data}"

# 1. localhost in /etc/hosts (best effort: the file may be read-only).
if ! grep -qsE '(^|[[:space:]])localhost([[:space:]]|$)' /etc/hosts; then
  echo "127.0.0.1 localhost" >> /etc/hosts 2>/dev/null || true
fi

# 2. TMPDIR under /data when possible.
TMPDIR="${TMPDIR:-/data/tmp}"
if mkdir -p "$TMPDIR" 2>/dev/null && [ -w "$TMPDIR" ]; then
  export TMPDIR
else
  TMPDIR=/tmp
  export TMPDIR
fi

# 3. Persistent data directory.
seed_if_empty() {
  # $1 = target dir; copy the image seed in only when it holds nothing yet,
  # so user state is never overwritten and upgrades never clobber config.
  if [ -d "$SEED_DIR" ] && [ -z "$(ls -A "$1" 2>/dev/null)" ]; then
    cp -a "$SEED_DIR/." "$1/"
    echo "[entrypoint] seeded $1 from image data-seed/"
  fi
}

if [ -e "$DATA_DIR" ] || [ -L "$DATA_DIR" ]; then
  # Mounted volume (or a previous boot's symlink): respect it, seed if empty.
  mkdir -p "$DATA_DIR" 2>/dev/null || true
  seed_if_empty "$DATA_DIR"
elif [ "${MOHO_DATA_LINK:-1}" = "1" ] && mkdir -p "$PERSIST_DIR" 2>/dev/null && [ -w "$PERSIST_DIR" ]; then
  seed_if_empty "$PERSIST_DIR"
  if ln -s "$PERSIST_DIR" "$DATA_DIR" 2>/dev/null; then
    echo "[entrypoint] $DATA_DIR -> $PERSIST_DIR (persistent)"
  else
    # Read-only app root: fall back to a plain directory in the image layer.
    mkdir -p "$DATA_DIR"
    seed_if_empty "$DATA_DIR"
    echo "[entrypoint] WARNING: could not symlink $DATA_DIR; data will not persist across container recreation" >&2
  fi
else
  mkdir -p "$DATA_DIR"
  seed_if_empty "$DATA_DIR"
  echo "[entrypoint] WARNING: /data not writable or MOHO_DATA_LINK=0; data lives in $DATA_DIR and persists only if that path is a volume" >&2
fi

# 4. $PORT mapping (Maritime injects PORT; local Docker usually does not).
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

# Non-loopback admin binding is refused by the server unless explicitly
# opted in. Reaching this point with a non-loopback host means the operator
# asked for it (directly or via $PORT), so default the opt-in on -- but warn
# loudly when no master token is preset, because first-run setup can then be
# claimed by whoever reaches the port first.
case "${MOHO_ADMIN_HOST:-}" in
  "" | 127.* | localhost | ::1)
    ;;
  *)
    if [ -z "${MOHO_ADMIN_ALLOW_NON_LOOPBACK:-}" ]; then
      MOHO_ADMIN_ALLOW_NON_LOOPBACK=1
      export MOHO_ADMIN_ALLOW_NON_LOOPBACK
    fi
    if [ -z "${MOHO_ADMIN_TOKEN:-}" ]; then
      echo "[entrypoint] WARNING: admin console binds ${MOHO_ADMIN_HOST}:${MOHO_ADMIN_PORT:-3210} without MOHO_ADMIN_TOKEN preset." >&2
      echo "[entrypoint] WARNING: keep this deployment private until first-run setup is done, or preset MOHO_ADMIN_TOKEN via env secret." >&2
    fi
    ;;
esac

exec "$@"
