#!/usr/bin/env bash
#
# Reproduce the coverage-gate flake class from issue #323 on demand: run the full coverage
# Reproduce the coverage-gate flake class from issue #323 on demand: run the full coverage
# gate N times while every core spins, so a load-only failure is observable instead of
# anecdotal. The comment-gate committed-tree test measured 5071 ms with 10 busy cores and
# 6431 ms with 16, against vitest's 5000 ms default; it now declares its own timeout, and
# this probe is how that declaration is exercised on a loaded host.
#
#   scripts/flake-probe.sh [--runs N]     # default N=3
#
# Operator-run only: it saturates the host for the whole run and is never wired into CI.
# Each iteration's log stays under the temp dir the run prints; one line per run is the
# verdict, and any failing run makes the probe exit non-zero.

set -euo pipefail

RUNS=3
while [[ $# -gt 0 ]]; do
  case "$1" in
    --runs)
      RUNS="${2:?--runs needs a count}"
      shift 2
      ;;
    -h | --help)
      echo "usage: $0 [--runs N]"
      exit 0
      ;;
    *)
      echo "unknown argument: $1" >&2
      exit 2
      ;;
  esac
done
if ! [[ "$RUNS" =~ ^[0-9]+$ ]] || ((RUNS < 1)); then
  echo "--runs must be a positive integer, got: $RUNS" >&2
  exit 2
fi
if [[ -n "${CI:-}" ]]; then
  echo "flake-probe.sh saturates the host; it is an operator tool, not a CI job." >&2
  exit 2
fi

cd "$(dirname "$0")/.."

HOG_MARKER="flake-probe-hog-$$"
HOG_PIDS=()
cleanup() {
  local pid
  for pid in "${HOG_PIDS[@]:-}"; do
    if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; fi
  done
  pkill -f "$HOG_MARKER" 2>/dev/null || true
  wait 2>/dev/null || true
  return 0
}
trap cleanup EXIT INT TERM

cpu_count() {
  if command -v nproc >/dev/null 2>&1; then
    nproc
  elif command -v sysctl >/dev/null 2>&1; then
    sysctl -n hw.logicalcpu 2>/dev/null || echo 1
  elif command -v getconf >/dev/null 2>&1; then
    getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1
  else
    echo 1
  fi
}

CPU_HOGS=$(cpu_count)
LOG_DIR=$(mktemp -d "${TMPDIR:-/tmp}/flake-probe.XXXXXX")
echo "flake-probe: $RUNS run(s) of 'pnpm run test:coverage' against $CPU_HOGS CPU hog(s)"

for _ in $(seq 1 "$CPU_HOGS"); do
  # The trailing argument is the marker pkill matches, so a killed probe still reaps its hogs.
  bash -c 'while :; do :; done' "$HOG_MARKER" &
  HOG_PIDS+=("$!")
done

FAILED=0
for run in $(seq 1 "$RUNS"); do
  log="$LOG_DIR/run-$run.log"
  status=0
  start=$(date +%s)
  pnpm run test:coverage >"$log" 2>&1 || status=$?
  elapsed=$(($(date +%s) - start))
  if ((status == 0)); then
    printf 'run %d/%d: PASS (%ss)  %s\n' "$run" "$RUNS" "$elapsed" "$log"
  else
    FAILED=$((FAILED + 1))
    printf 'run %d/%d: FAIL (exit %d, %ss)  %s\n' "$run" "$RUNS" "$status" "$elapsed" "$log"
    grep -E 'FAIL|timed out|AssertionError' "$log" | head -20 | sed 's/^/  /' || true
  fi
done

echo "logs: $LOG_DIR"
if ((FAILED > 0)); then
  echo "flake-probe: $FAILED/$RUNS run(s) failed" >&2
  exit 1
fi
echo "flake-probe: $RUNS/$RUNS run(s) passed"
