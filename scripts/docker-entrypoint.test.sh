#!/usr/bin/env bash
# Simulation tests for scripts/docker-entrypoint.sh -- no Docker needed.
#
# Each scenario builds a fake image layout in a temp dir (APP_ROOT with
# the single data-seed/ seed copy and NO /app/data, a fake volume, a
# fake /etc/hosts) and runs the entrypoint with a probe command that
# prints the resolved environment. Covers the three required scenarios
# -- first-boot seed, legacy symlink migration, pre-existing data --
# plus the conflict, legacy opt-out, stateful /app/data, old-layout
# (data/-only) seed fallback, explicit MOHO_SEED_DIR, TMPDIR edges and
# Maritime detection (HOME=/data -> MOHO_PLATFORM + 0.0.0.0:18789 bind
# defaults, explicit vars and $PORT winning per variable, local HOME
# never triggering).
# The seed tree also carries decoy non-allowlist files (.env.local,
# config.json, a database, a *.local.* overlay/note, a private key, a
# non-allowlist example, a symlinked allowlisted name pointing outside
# the tree): first-boot seeding is allowlist-only, so none of them may
# ever land in the data dir.
#
# Run: bash scripts/docker-entrypoint.test.sh
set -u

ENTRYPOINT="$(cd "$(dirname "$0")" && pwd)/docker-entrypoint.sh"
PASS=0
FAIL=0

ok() { PASS=$((PASS + 1)); echo "ok   - $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL - $1"; }
check() { # check <description> <condition...>
  local desc="$1"; shift
  if "$@"; then ok "$desc"; else bad "$desc"; fi
}

# Fresh fake image + volume under $1; echoes nothing, sets globals.
make_layout() {
  ROOT="$1"
  APP="$ROOT/app"
  VOL="$ROOT/data"
  mkdir -p "$APP/data-seed/config/bots" "$APP/data-seed/prompts" \
    "$APP/data-seed/models" "$APP/data-seed/characters" "$VOL"
  echo "seed-global" > "$APP/data-seed/config/global.yaml"
  echo "seed-persona" > "$APP/data-seed/prompts/moho-system.md"
  # Decoys: none of these are on the seed allowlist.
  echo "SECRET=decoy" > "$APP/data-seed/.env.local"
  echo "{}" > "$APP/data-seed/config.json"
  echo "db" > "$APP/data-seed/mohobot.db"
  echo "overlay" > "$APP/data-seed/config/bots/evil.local.yaml"
  echo "operator note" > "$APP/data-seed/prompts/moho-persona-acceptance.local.md"
  echo "example" > "$APP/data-seed/models/cosmos.example.yaml"
  echo "key" > "$APP/data-seed/private.key"
  echo "outside-secret" > "$ROOT/outside-secret.txt"
  ln -s "$ROOT/outside-secret.txt" "$APP/data-seed/characters/moho.md"
  echo "127.0.0.1 localhost" > "$ROOT/hosts"
}

# run_entrypoint <extra env assignments...> ; probe output in $OUT, stderr in $ERR
run_entrypoint() {
  OUT="$(env -i PATH="$PATH" HOME="$ROOT/home" \
    MOHO_ROOT="$APP" \
    MOHO_ENTRYPOINT_HOSTS_FILE="$ROOT/hosts" \
    MOHO_RUN_AS_USER=root \
    TMPDIR="$VOL/tmp" \
    "$@" \
    sh "$ENTRYPOINT" sh -c 'printf "DATA_DIR=%s\nSEED_DIR=%s\nADMIN_HOST=%s\nADMIN_PORT=%s\nTMPDIR=%s\nPLATFORM=%s\n" "$MOHO_DATA_DIR" "${MOHO_SEED_DIR:-}" "${MOHO_ADMIN_HOST:-}" "${MOHO_ADMIN_PORT:-}" "$TMPDIR" "${MOHO_PLATFORM:-}"' \
    2>"$ROOT/stderr")"
  STATUS=$?
  ERR="$(cat "$ROOT/stderr")"
}

probe() { echo "$OUT" | sed -n "s/^$1=//p"; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# --- Scenario 1: first boot seeds an empty data dir ---------------------
make_layout "$WORK/s1"
run_entrypoint MOHO_DATA_DIR="$VOL/mohobot-data" PORT=18789
check "s1 exit 0" test "$STATUS" -eq 0
check "s1 data dir resolved" test "$(probe DATA_DIR)" = "$VOL/mohobot-data"
check "s1 seeded config" test "$(cat "$VOL/mohobot-data/config/global.yaml")" = "seed-global"
check "s1 seeded allowlisted persona file" test "$(cat "$VOL/mohobot-data/prompts/moho-system.md")" = "seed-persona"
for decoy in .env.local config.json mohobot.db private.key \
  config/bots/evil.local.yaml prompts/moho-persona-acceptance.local.md \
  models/cosmos.example.yaml characters/moho.md; do
  check "s1 decoy not seeded: $decoy" test ! -e "$VOL/mohobot-data/$decoy"
done
check "s1 symlinked seed file refused with warning" grep -q "refusing symlinked seed file characters/moho.md" <<<"$ERR"
check "s1 no symlink created at /app/data" test ! -L "$APP/data"
check "s1 /app/data not recreated (single seed copy)" test ! -e "$APP/data"
check "s1 MOHO_SEED_DIR exported for the app" test "$(probe SEED_DIR)" = "$APP/data-seed"
check "s1 PORT mapped to admin host/port" test "$(probe ADMIN_HOST):$(probe ADMIN_PORT)" = "0.0.0.0:18789"
check "s1 non-loopback without token warns" grep -q "without MOHO_ADMIN_TOKEN" <<<"$ERR"

# --- Scenario 2: legacy symlink migration -------------------------------
make_layout "$WORK/s2"
LEGACY="$VOL/mohobot-data"
mkdir -p "$LEGACY/config"
echo "user-global" > "$LEGACY/config/global.yaml"
echo "db" > "$LEGACY/mohobot.db"
rm -rf "$APP/data"
ln -s "$LEGACY" "$APP/data"
# Operator points MOHO_DATA_DIR at a brand-new empty dir: legacy must win.
run_entrypoint MOHO_DATA_DIR="$VOL/brand-new"
check "s2 exit 0" test "$STATUS" -eq 0
check "s2 legacy dir adopted" test "$(probe DATA_DIR)" = "$LEGACY"
check "s2 user config untouched" test "$(cat "$LEGACY/config/global.yaml")" = "user-global"
check "s2 adoption warned" grep -q "adopting legacy data directory" <<<"$ERR"
check "s2 empty new dir not seeded over" test -z "$(ls -A "$VOL/brand-new" 2>/dev/null)"

# --- Scenario 3: pre-existing data is never overwritten -----------------
make_layout "$WORK/s3"
mkdir -p "$VOL/mohobot-data/config"
echo "user-global" > "$VOL/mohobot-data/config/global.yaml"
echo "db" > "$VOL/mohobot-data/mohobot.db"
run_entrypoint MOHO_DATA_DIR="$VOL/mohobot-data"
check "s3 exit 0" test "$STATUS" -eq 0
check "s3 user config preserved" test "$(cat "$VOL/mohobot-data/config/global.yaml")" = "user-global"
check "s3 entrypoint seed skipped on non-empty dir" test ! -e "$VOL/mohobot-data/prompts/moho-system.md"

# --- Scenario 4: both legacy and resolved hold state -> resolved wins ---
make_layout "$WORK/s4"
mkdir -p "$VOL/legacy" "$VOL/current"
echo "db" > "$VOL/legacy/mohobot.db"
echo "db" > "$VOL/current/mohobot.db"
rm -rf "$APP/data"
ln -s "$VOL/legacy" "$APP/data"
run_entrypoint MOHO_DATA_DIR="$VOL/current"
check "s4 resolved dir wins" test "$(probe DATA_DIR)" = "$VOL/current"
check "s4 conflict warned" grep -q "both .* hold state" <<<"$ERR"
check "s4 legacy left untouched" test -f "$VOL/legacy/mohobot.db"

# --- Scenario 5: stateful real /app/data (volume mounted there) ---------
make_layout "$WORK/s5"
mkdir -p "$APP/data"
echo "secret" > "$APP/data/.env.local"
run_entrypoint MOHO_DATA_DIR="$VOL/mohobot-data"
check "s5 stateful /app/data adopted" test "$(probe DATA_DIR)" = "$APP/data"
check "s5 state preserved" test "$(cat "$APP/data/.env.local")" = "secret"

# --- Scenario 6: legacy opt-outs still honoured -------------------------
make_layout "$WORK/s6"
run_entrypoint MOHO_DATA_LINK=0
check "s6 MOHO_DATA_LINK=0 keeps in-tree data" test "$(probe DATA_DIR)" = "$APP/data"
check "s6 in-tree data seeded from data-seed (no /app/data in image)" test "$(cat "$APP/data/config/global.yaml")" = "seed-global"

make_layout "$WORK/s6b"
run_entrypoint MOHO_PERSIST_DATA_DIR="$VOL/old-override"
check "s6b MOHO_PERSIST_DATA_DIR honoured" test "$(probe DATA_DIR)" = "$VOL/old-override"
check "s6b seeded at legacy override" test -f "$VOL/old-override/config/global.yaml"

# --- Scenario 7: TMPDIR fallback + hosts fix ----------------------------
make_layout "$WORK/s7"
echo "# empty hosts" > "$ROOT/hosts"
OUT="$(env -i PATH="$PATH" HOME="$ROOT/home" MOHO_ROOT="$APP" \
  MOHO_ENTRYPOINT_HOSTS_FILE="$ROOT/hosts" MOHO_RUN_AS_USER=root \
  MOHO_DATA_DIR="$VOL/mohobot-data" TMPDIR="/proc/moho-nope/tmp" \
  sh "$ENTRYPOINT" sh -c 'printf "TMPDIR=%s\n" "$TMPDIR"' 2>"$ROOT/stderr")"
STATUS=$?
check "s7 exit 0" test "$STATUS" -eq 0
check "s7 TMPDIR fell back to /tmp" test "$(probe TMPDIR)" = "/tmp"
check "s7 localhost added to hosts" grep -q "^127.0.0.1 localhost" "$ROOT/hosts"

# --- Scenario 8: old image layout (templates only in /app/data) ---------
make_layout "$WORK/s8"
mkdir -p "$APP/data/config"
echo "old-global" > "$APP/data/config/global.yaml"
rm -rf "$APP/data-seed"
run_entrypoint MOHO_DATA_DIR="$VOL/mohobot-data"
check "s8 exit 0" test "$STATUS" -eq 0
check "s8 seed source falls back to /app/data" test "$(probe SEED_DIR)" = "$APP/data"
check "s8 seeded from old-layout /app/data" test "$(cat "$VOL/mohobot-data/config/global.yaml")" = "old-global"

# --- Scenario 9: explicit MOHO_SEED_DIR wins over data-seed/ ------------
make_layout "$WORK/s9"
mkdir -p "$ROOT/custom-seed/config"
echo "custom-global" > "$ROOT/custom-seed/config/global.yaml"
run_entrypoint MOHO_DATA_DIR="$VOL/mohobot-data" MOHO_SEED_DIR="$ROOT/custom-seed"
check "s9 explicit MOHO_SEED_DIR exported" test "$(probe SEED_DIR)" = "$ROOT/custom-seed"
check "s9 seeded from explicit seed dir" test "$(cat "$VOL/mohobot-data/config/global.yaml")" = "custom-global"

# --- Scenario 10: Maritime detection (HOME=/data) -----------------------
# Zero-env Maritime deploy: no PORT injected, no MOHO_ADMIN_* set. The
# entrypoint must assert the platform and default the bind to the
# built-in PORT semantics (0.0.0.0:18789) the forwarder targets.
make_layout "$WORK/s10"
run_entrypoint MOHO_DATA_DIR="$VOL/mohobot-data" HOME=/data
check "s10 exit 0" test "$STATUS" -eq 0
check "s10 Maritime bind defaulted" test "$(probe ADMIN_HOST):$(probe ADMIN_PORT)" = "0.0.0.0:18789"
check "s10 MOHO_PLATFORM asserted" test "$(probe PLATFORM)" = "maritime"
check "s10 detection logged loudly" grep -q "Maritime detected (HOME=/data)" <<<"$OUT"
check "s10 keep-Private setup warning" grep -q "keep the agent URL Private until setup is done" <<<"$ERR"

# Explicit bind vars win over detection, per variable.
make_layout "$WORK/s10b"
run_entrypoint MOHO_DATA_DIR="$VOL/mohobot-data" HOME=/data MOHO_ADMIN_HOST=127.0.0.1 MOHO_ADMIN_PORT=9999
check "s10b explicit host/port kept" test "$(probe ADMIN_HOST):$(probe ADMIN_PORT)" = "127.0.0.1:9999"
check "s10b platform still asserted" test "$(probe PLATFORM)" = "maritime"

make_layout "$WORK/s10c"
run_entrypoint MOHO_DATA_DIR="$VOL/mohobot-data" HOME=/data MOHO_ADMIN_PORT=9999
check "s10c explicit port kept, host defaulted" test "$(probe ADMIN_HOST):$(probe ADMIN_PORT)" = "0.0.0.0:9999"

make_layout "$WORK/s10d"
run_entrypoint MOHO_DATA_DIR="$VOL/mohobot-data" HOME=/data MOHO_ADMIN_HOST=127.0.0.1
check "s10d explicit host kept, port defaulted" test "$(probe ADMIN_HOST):$(probe ADMIN_PORT)" = "127.0.0.1:18789"

# Injected $PORT mapping wins over detection defaults.
make_layout "$WORK/s10e"
run_entrypoint MOHO_DATA_DIR="$VOL/mohobot-data" HOME=/data PORT=8080
check "s10e PORT mapping wins" test "$(probe ADMIN_HOST):$(probe ADMIN_PORT)" = "0.0.0.0:8080"

# Local Docker HOME never triggers detection: bind vars stay unset so
# the app default (127.0.0.1:3210) applies, no platform asserted.
make_layout "$WORK/s10f"
run_entrypoint MOHO_DATA_DIR="$VOL/mohobot-data"
check "s10f local HOME: no bind defaults" test -z "$(probe ADMIN_HOST)$(probe ADMIN_PORT)"
check "s10f local HOME: no platform" test -z "$(probe PLATFORM)"
check "s10f local HOME: no detection log" bash -c '! grep -q "Maritime detected" <<<"$1"' _ "$OUT"

echo
echo "docker-entrypoint.test.sh: $PASS passed, $FAIL failed"
test "$FAIL" -eq 0
