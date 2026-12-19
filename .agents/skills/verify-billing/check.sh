#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
source .agents/skills/everystate.sh
model=.agents/skills/verify-billing/model
mkdir -p .verify
out=$(mktemp -d .verify/billing.XXXXXXXX)
echo "Evidence: $out"

expect_violation "$out/SettleOnce.log" 12 'Invariant SettleOnce' -config "$model/Broken.cfg" "$model/Billing.tla"
sed 's/pending \/\\ alarms = 3/pending \/\\ alarms = 2/' "$model/Billing.tla" > "$out/Billing.tla"
expect_violation "$out/KeepUnknown.log" 12 'Invariant KeepUnknown' -config "$model/Billing.cfg" "$out/Billing.tla"
expect_complete "$out/green.log" -config "$model/Billing.cfg" "$model/Billing.tla"

if [[ ${1:-} != --model-only ]]; then
  pnpm test src/server/inference/{router,credits,ollama}.test.ts | tee "$out/code.log"
fi
