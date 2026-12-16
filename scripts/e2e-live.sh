#!/usr/bin/env bash
# Live E2E rig: install the built package into a fresh dsh web profile and serve it
# for the browser verification recipes in .agents/skills/verify-dsh-better-edit/.
#
#   scripts/e2e-live.sh up     build, install, seed a workspace, print the URL
#   scripts/e2e-live.sh down   stop the server, remove the profile and workspace
#
# This is an operator-run gate, not a CI job: it needs a dsh model credential and
# the ego-browser CLI.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STATE="${DSH_E2E_STATE:-$ROOT/.tmp/e2e-live}"
PROFILE="${DSH_E2E_PROFILE:-dsh-e2e-live}"
PORT="${DSH_E2E_PORT:-18761}"
WS="${DSH_E2E_WORKSPACE:-/tmp/dsh-e2e-live-ws}"
DSH_SPEC="${DSH_E2E_DSH:-@deepseek-ai/dsh@0.2.1-rc.2}"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
PROFILE_DIR="$DSH_HOME/profiles/$PROFILE"
REGISTRY="$DSH_HOME/storages/workspace.json"

die() {
  echo "e2e-live: $*" >&2
  exit 1
}

need() {
  command -v "$1" >/dev/null 2>&1 || die "$1 not found on PATH"
}
real_path() {
  python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$1"
}

seed_workspace() {
  python3 - "$REGISTRY" "$1" <<'PY'
import datetime
import json
import sys
import uuid
from pathlib import Path

registry, workspace = Path(sys.argv[1]), sys.argv[2]
if not registry.exists():
    sys.exit(f"e2e-live: {registry} not found — boot dsh once to initialize it")

data = json.loads(registry.read_text())
workspaces = data["tables"]["workspaces"]
existing = next((key for key, value in workspaces.items() if value.get("path") == workspace), None)
if existing:
    print(existing)
    sys.exit(0)

now = datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")
workspace_id = str(uuid.uuid4())
workspaces[workspace_id] = {
    "path": workspace,
    "title": Path(workspace).name,
    "sessionIds": [],
    "createdAt": now,
    "updatedAt": now,
}
data["global"]["workspaceIds"].append(workspace_id)
registry.write_text(json.dumps(data, indent=2))
print(workspace_id)
PY
}

drop_workspace() {
  [[ -f "$REGISTRY" ]] || return 0
  python3 - "$REGISTRY" "$1" <<'PY'
import json
import sys
from pathlib import Path

registry, workspace = Path(sys.argv[1]), sys.argv[2]
data = json.loads(registry.read_text())
workspaces = data["tables"]["workspaces"]
dropped = [key for key, value in workspaces.items() if value.get("path") == workspace]
for key in dropped:
    del workspaces[key]
    if key in data["global"]["workspaceIds"]:
        data["global"]["workspaceIds"].remove(key)
registry.write_text(json.dumps(data, indent=2))
PY
}

up() {
  if [[ -f "$STATE/url" ]]; then
    die "rig already up ($(cat "$STATE/url")) — run: $0 down"
  fi
  need npx
  need python3
  need pnpm

  mkdir -p "$STATE"
  (cd "$ROOT" && pnpm run build) || die "build failed"

  npx --yes "$DSH_SPEC" --profile "$PROFILE" --from-default-profile web --dump-config \
    >"$STATE/init.log" 2>&1 || die "profile init failed — see $STATE/init.log"
  npx --yes "$DSH_SPEC" plugin --profile "$PROFILE" add "$ROOT" \
    >"$STATE/install.log" 2>&1 || die "plugin add failed — see $STATE/install.log"
  npx --yes "$DSH_SPEC" --profile "$PROFILE" --dump-config \
    >"$STATE/dump-config.txt" 2>&1 || die "dump-config failed — see $STATE/dump-config.txt"

  mkdir -p "$WS"
  printf 'alpha\nbeta\ngamma\n' >"$WS/notes.txt"
  # SAFETY: U+00A0 (UTF-8 C2 A0) is the disclosed code point prompt 6 edits; seeding it keeps the
  # walk deterministic instead of asking the model to type an invisible character.
  printf 'alpha\nbeta\xc2\xa0gamma\n' >"$WS/codepoints.txt"
  local ws_real
  ws_real="$(real_path "$WS")"
  seed_workspace "$ws_real" >"$STATE/workspace-id"

  (
    cd /tmp
    nohup npx --yes "$DSH_SPEC" --profile "$PROFILE" --no-open --port "$PORT" \
      >"$STATE/server.log" 2>&1 &
    echo $! >"$STATE/pid"
  )

  local url="" port_pid
  for _ in $(seq 1 40); do
    sleep 1
    port_pid="$(cat "$STATE/pid" 2>/dev/null || true)"
    if [[ -n "$port_pid" ]] && ! kill -0 "$port_pid" 2>/dev/null; then break; fi
    url="$(grep -oE "http://127\\.0\\.0\\.1:$PORT/\\?token=[A-Za-z0-9_-]+" "$STATE/server.log" 2>/dev/null | head -1 || true)"
    if [[ -n "$url" ]]; then break; fi
  done
  [[ -n "$url" ]] || die "server printed no URL — see $STATE/server.log"

  if grep -qE "did not activate|ValidationError" "$STATE/server.log"; then
    die "plugin did not activate — see $STATE/server.log"
  fi

  printf '%s\n' "$url" >"$STATE/url"
  cat <<TXT
e2e-live: rig up
  url        $url
  workspace  $WS
  profile    $PROFILE ($PROFILE_DIR)
  log        $STATE/server.log

Walk the browser checklist in .agents/skills/verify-dsh-better-edit/, then run:
  $0 down
TXT
}

down() {
  if [[ -f "$STATE/pid" ]]; then
    kill "$(cat "$STATE/pid")" 2>/dev/null || true
  fi
  if command -v lsof >/dev/null 2>&1; then
    lsof -ti "tcp:$PORT" 2>/dev/null | xargs -r kill 2>/dev/null || true
  fi
  rm -rf "$PROFILE_DIR" "$WS"
  rm -f "$STATE/url" "$STATE/pid"
  drop_workspace "$WS"
  if [[ "$(real_path "$WS")" != "$WS" ]]; then
    drop_workspace "$(real_path "$WS")"
  fi
  echo "e2e-live: down (profile and workspace removed)"
}

case "${1:-}" in
  up) up ;;
  down) down ;;
  *)
    echo "usage: $0 {up|down}" >&2
    exit 2
    ;;
esac
