#!/usr/bin/env bash
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
source .agents/skills/everystate.sh
model=.agents/skills/verify-plan-runs
mkdir -p .verify
out=$(mktemp -d .verify/plan-runs.XXXXXXXX)
echo "Evidence: $out"

check() {
  local spec=$1 guard=$2 expected=$3 property=$4
  echo "== $spec"
  grep -Fvx "$guard" "$model/$spec.tla" > "$out/$spec.tla"
  if cmp -s "$model/$spec.tla" "$out/$spec.tla"; then
    echo "Negative control no longer matches $spec" >&2
    exit 1
  fi
  local flags=(-deadlock -config "$model/$spec.cfg")
  expect_violation "$out/$spec.red.log" "$expected" "$property" "${flags[@]}" "$out/$spec.tla"
  expect_complete "$out/$spec.green.log" "${flags[@]}" "$model/$spec.tla"
}

check PlanRuns '  /\ receipt = status /\ revision = retries' 12 'Invariant CurrentReceiptOnly'
check RuleRuns '       /\ shown = preview' 13 'Action property NoRunWithoutApproval'
