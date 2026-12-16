#!/usr/bin/env bash
set -Eeuo pipefail
shopt -s inherit_errexit 2>/dev/null || true
IFS=$'\n\t'

cleanup() {
  :
}
trap cleanup EXIT

ROOT="$(cd "$(dirname "$0")/../../../.." && pwd)"
readonly ROOT
STATE="${DSH_E2E_STATE:-$ROOT/.tmp/e2e-live}"
readonly STATE
PORT="${DSH_E2E_PORT:-18761}"
readonly PORT
WS="${DSH_E2E_WORKSPACE:-/tmp/dsh-e2e-live-ws}"
readonly WS
PROFILE="${DSH_E2E_PROFILE:-dsh-e2e-live}"
readonly PROFILE
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
readonly DSH_HOME
PROFILE_DIR="$DSH_HOME/profiles/$PROFILE"
readonly PROFILE_DIR

fail() {
  printf 'doctor: %s\n' "$*" >&2
  exit 1
}

command -v pnpm >/dev/null 2>&1 || fail "pnpm not on PATH"
command -v ego-browser >/dev/null 2>&1 || fail "ego-browser not on PATH"
command -v lsof >/dev/null 2>&1 || fail "lsof not on PATH"
[[ -f "$ROOT/lib/index.js" ]] || fail "lib/index.js missing — run: pnpm run build"
[[ -f "$ROOT/lib/client.js" ]] || fail "lib/client.js missing — run: pnpm run build"
[[ -f "$STATE/url" ]] || fail "rig is not up ($STATE/url missing) — run: scripts/e2e-live.sh up"

url="$(cat -- "$STATE/url")"
[[ "$url" == "http://127.0.0.1:$PORT/"* ]] || fail "state URL is not on port $PORT: $url"

pid="$(cat -- "$STATE/pid" 2>/dev/null || true)"
if [[ -z "$pid" ]] || ! kill -0 "$pid" 2>/dev/null; then
  fail "server pid ${pid:-<missing>} is not alive — run: scripts/e2e-live.sh down && scripts/e2e-live.sh up"
fi

listener="$(lsof -ti "tcp:$PORT" 2>/dev/null | head -n 1 || true)"
[[ -n "$listener" ]] || fail "nothing is listening on port $PORT"

p="$listener"
owned=0
while [[ -n "$p" && "$p" != "0" ]]; do
  if [[ "$p" == "$pid" ]]; then
    owned=1
    break
  fi
  p="$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ' || true)"
done
[[ "$owned" == 1 ]] || fail "port $PORT is held by pid $listener, not this run's pid $pid"

if grep -qE -- "did not activate|ValidationError" "$STATE/server.log"; then
  fail "server log reports an activation failure — see $STATE/server.log"
fi

[[ -f "$STATE/dump-config.txt" ]] || fail "missing $STATE/dump-config.txt — run: scripts/e2e-live.sh up"
grep -q -- "# == dsh-better-edit" "$STATE/dump-config.txt" || fail "--dump-config does not list # == dsh-better-edit"

[[ -f "$WS/notes.txt" ]] || fail "seeded file missing: $WS/notes.txt"
[[ -f "$WS/codepoints.txt" ]] || fail "seeded file missing: $WS/codepoints.txt"

installed="$PROFILE_DIR/node_modules/dsh-better-edit/lib/client.js"
if [[ -f "$installed" ]]; then
  built_hash="$(shasum -a 256 "$ROOT/lib/client.js" | awk '{print $1}')"
  installed_hash="$(shasum -a 256 "$installed" | awk '{print $1}')"
  [[ "$built_hash" == "$installed_hash" ]] || fail "installed client bundle differs from built lib/client.js — run: scripts/e2e-live.sh down && scripts/e2e-live.sh up"
fi

printf 'doctor: OK\n  url        %s\n  workspace  %s\n  profile    %s (%s)\n  log        %s\n' "$url" "$WS" "$PROFILE" "$PROFILE_DIR" "$STATE/server.log"
