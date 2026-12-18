#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
model=.agents/skills/verify-billing/model
mkdir -p .verify
out=$(mktemp -d .verify/billing.XXXXXXXX)
echo "Evidence: $out"
status=0
npx --yes everystate@0.4.13 -config "$model/Broken.cfg" "$model/Billing.tla" >"$out/red.log" 2>&1 || status=$?
if [[ $status != 12 ]] || ! grep -q 'Invariant SettleOnce is violated' "$out/red.log"; then
  cat "$out/red.log"
  exit 1
fi
npx --yes everystate@0.4.13 -config "$model/Billing.cfg" "$model/Billing.tla" | tee "$out/green.log"
if [[ ${1:-} != --model-only ]]; then
  pnpm test src/server/inference/router.test.ts src/server/inference/credits.test.ts | tee "$out/code.log"
fi
