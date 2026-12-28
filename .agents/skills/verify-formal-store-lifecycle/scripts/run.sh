#!/usr/bin/env bash
# Formal check for the store-lifecycle slot + janitor teardown ordering.
# One command from the repo root:
#   .agents/skills/verify-formal-store-lifecycle/scripts/run.sh [--mutants] [--skip-probe]
# Base run: real-code conformance probe (tsx, no build) + TLC on the base model.
# --mutants additionally requires every named mutant model to FAIL in TLC.
set -euo pipefail

TLA_VERSION="1.8.0"
TLA_SHA256="660e7b331afbf57249801377f8352d12d953c838bf94e1dedd6b4c42bc6766c8"
TLA_URL="https://github.com/tlaplus/tlaplus/releases/download/v${TLA_VERSION}/tla2tools.jar"
CACHE_DIR="${TLA_CACHE_DIR:-${HOME}/.cache/dsh-better-edit-tla}"
JAR="${CACHE_DIR}/tla2tools-v${TLA_VERSION}.jar"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${SKILL_DIR}/../../.." && pwd)"
cd "${REPO_ROOT}"

RUN_MUTANTS=0
SKIP_PROBE=0
for arg in "$@"; do
  case "${arg}" in
    --mutants) RUN_MUTANTS=1 ;;
    --skip-probe) SKIP_PROBE=1 ;;
    *) echo "unknown argument: ${arg}" >&2; exit 2 ;;
  esac
done

command -v java >/dev/null 2>&1 || { echo "FAIL: java not on PATH (TLC needs a JRE/JDK)" >&2; exit 1; }

if [[ ! -f "${JAR}" ]]; then
  command -v curl >/dev/null 2>&1 || { echo "FAIL: curl not on PATH — needed for the first-run tla2tools.jar download to ${JAR} (cached jar needs no curl)" >&2; exit 1; }
  echo "Downloading pinned tla2tools v${TLA_VERSION} to ${JAR} ..."
  mkdir -p "${CACHE_DIR}"
  tmp="${JAR}.tmp.$$"
  curl -fL --retry 3 -o "${tmp}" "${TLA_URL}"
  mv "${tmp}" "${JAR}"
fi
actual="$(shasum -a 256 "${JAR}" | awk '{print $1}')"
if [[ "${actual}" != "${TLA_SHA256}" ]]; then
  echo "FAIL: tla2tools.jar SHA-256 mismatch: got ${actual}, want ${TLA_SHA256}" >&2
  exit 1
fi
echo "tla2tools v${TLA_VERSION} verified (sha256 ${actual:0:12}...) jar=${JAR}"

run_tlc() { # $1=config-file $2=label ; returns TLC exit code, output to stdout
  local cfg="$1" label="$2"
  local out rc=0 start end
  start=$(python3 -c 'import time; print(time.time())')
  out="$(cd "${SKILL_DIR}/model" && java -cp "${JAR}" tlc2.TLC -config "${cfg}" -workers 4 -cleanup StoreLifecycle 2>&1)" || rc=$?
  rm -f "${SKILL_DIR}/model"/StoreLifecycle_TTrace_* "${SKILL_DIR}/model"/*.out 2>/dev/null || true
  rm -rf "${SKILL_DIR}/model/states" 2>/dev/null || true
  end=$(python3 -c 'import time; print(time.time())')
  printf '%s\n' "${out}" | grep -E "distinct states|invariant.*violated|Invariant|Error|Finished checking|deadlock" | tail -5 || true
  python3 -c 'import sys; print(f"[{sys.argv[1]}] TLC wall time: {float(sys.argv[3]) - float(sys.argv[2]):.2f}s exit={sys.argv[4]}")' "${label}" "${start}" "${end}" "${rc}"
  return ${rc}
}

# 1. Real-code conformance probe (catches guard removal in src/, not just model).
if [[ "${SKIP_PROBE}" -eq 0 ]]; then
  echo "== conformance probe (real src/store-lifecycle-slot.ts via tsx) =="
  pnpm exec tsx "${SKILL_DIR}/scripts/probe.ts"
fi

# 2. Base model must pass.
echo "== TLC base model (Mutant=none) =="
if ! run_tlc "${SKILL_DIR}/model/StoreLifecycle.cfg" "base"; then
  echo "FAIL: base model violated an invariant (real finding or modeling error; see SKILL.md)" >&2
  exit 1
fi
echo "PASS: base model"

# 3. Every mutant must be caught (able-to-fail proof).
if [[ "${RUN_MUTANTS}" -eq 1 ]]; then
  mutants=("close-under-scope" "close-while-exclusive" "close-over-pending" "rebuild-foreign" "forced-cancel" "detach-before-pass" "double-close")
  tmpdir="$(mktemp -d)"
  trap 'rm -rf "${tmpdir}"' EXIT
  for m in "${mutants[@]}"; do
    cfg="${tmpdir}/${m}.cfg"
    sed "s/CONSTANT Mutant = \"none\"/CONSTANT Mutant = \"${m}\"/" "${SKILL_DIR}/model/StoreLifecycle.cfg" > "${cfg}"
    echo "== TLC mutant ${m} (must FAIL) =="
    if run_tlc "${cfg}" "mutant:${m}"; then
      echo "FAIL: mutant ${m} unexpectedly PASSED - the model cannot catch this break" >&2
      exit 1
    fi
    echo "PASS: mutant ${m} caught"
  done
fi

echo "ALL CHECKS PASSED"
