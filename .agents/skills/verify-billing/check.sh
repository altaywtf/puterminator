#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
model=.agents/skills/verify-billing/model
mkdir -p .verify
out=$(mktemp -d .verify/billing.XXXXXXXX)
echo "Evidence: $out"
checker=(npx --ignore-scripts --yes everystate@0.4.13)
control() {
  local status=0
  "${checker[@]}" -config "$1" "$2" > "$out/$3.log" 2>&1 || status=$?
  if [[ $status != 12 ]] || ! grep -Fq "Invariant $3 is violated" "$out/$3.log"; then
    cat "$out/$3.log"
    exit 1
  fi
  echo "Control: $3 violated (exit $status)"
}
control "$model/Broken.cfg" "$model/Billing.tla" SettleOnce
sed 's/pending \/\\ alarms = 3/pending \/\\ alarms = 2/' "$model/Billing.tla" > "$out/Billing.tla"
control "$model/Billing.cfg" "$out/Billing.tla" KeepUnknown
"${checker[@]}" -config "$model/Billing.cfg" "$model/Billing.tla" 2>&1 | tee "$out/green.log"
grep -Fq ', 0 states left on queue.' "$out/green.log"
if [[ ${1:-} != --model-only ]]; then
  pnpm test src/server/inference/{router,credits,ollama}.test.ts | tee "$out/code.log"
fi
