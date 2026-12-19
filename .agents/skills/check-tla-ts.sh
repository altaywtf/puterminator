#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
mkdir -p .verify
out=$(mktemp -d .verify/tla-ts.XXXXXXXX)
echo "Evidence: $out"

case "${1:-}" in
  cap)
    model=.agents/skills/verify-billing/cap.tla.ts
    source=src/server/inference/credits.ts
    mutation='s/used < cap/used <= cap/'
    invariant=respectsCap
    states=16
    ;;
  undo)
    model=.agents/skills/verify-plan-runs/undo.tla.ts
    source=src/server/plans/changes.ts
    mutation='s/ || (s.state === "failed" && s.maybeApplied)//'
    invariant=undoCoversPossibleWrites
    states=9
    ;;
  *) echo "Usage: $0 cap|undo" >&2; exit 2 ;;
esac

sed "s|../../../$source|./owner.mjs|" "$model" > "$out/$1.tla.ts"
sed "$mutation" "$source" > "$out/broken.ts"
if cmp -s "$source" "$out/broken.ts"; then
  echo "Negative control no longer matches $source" >&2
  exit 1
fi

for run in red green; do
  input=$source
  if [[ $run == red ]]; then input="$out/broken.ts"; fi
  (cd "$(dirname "$source")" && pnpm exec esbuild --loader=ts --sourcefile="$(basename "$source")" \
    --bundle --platform=node --format=esm --packages=external) < "$input" > "$out/owner.mjs"
  log="$out/$run.log"
  status=0
  npx --ignore-scripts --yes tla@0.0.22 "$out/$1.tla.ts" -workers 1 -noTE > "$log" 2>&1 || status=$?
  echo "$run: exit $status"
  cat "$log"
  if [[ $run == red ]]; then
    [[ $status == 12 ]]
    grep -Fq "Invariant $invariant is violated" "$log"
  else
    [[ $status == 0 ]]
    grep -Fq ", $states distinct states found, 0 states left on queue." "$log"
  fi
done
