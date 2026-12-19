#!/usr/bin/env bash
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
model=.agents/skills/verify-plan-runs
mkdir -p .verify
out=$(mktemp -d .verify/plan-runs.XXXXXXXX)
echo "Evidence: $out"

check() {
  local spec=$1 guard=$2 expected=$3 property=$4 status=0
  echo "== $spec"
  grep -Fvx "$guard" "$model/$spec.tla" > "$out/$spec.tla"
  if cmp -s "$model/$spec.tla" "$out/$spec.tla"; then
    echo "Negative control no longer matches $spec" >&2
    exit 1
  fi
  local checker=(npx --ignore-scripts --yes everystate@0.4.13 -deadlock -config "$model/$spec.cfg")
  "${checker[@]}" "$out/$spec.tla" > "$out/$spec.red.log" 2>&1 || status=$?
  if [[ $status != "$expected" ]] || ! grep -Fq "$property is violated" "$out/$spec.red.log"; then
    cat "$out/$spec.red.log"
    exit 1
  fi
  echo "Control: $property violated (exit $status)"
  "${checker[@]}" "$model/$spec.tla" 2>&1 | tee "$out/$spec.green.log"
  grep -Fq ', 0 states left on queue.' "$out/$spec.green.log"
}

check PlanRuns '  /\ receipt = status /\ revision = retries' 12 'Invariant CurrentReceiptOnly'
check RuleRuns '       /\ shown = preview' 13 'Action property NoRunWithoutApproval'
