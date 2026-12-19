#!/usr/bin/env bash

everystate() {
  npx --ignore-scripts --yes everystate@0.4.13 "$@"
}

expect_violation() {
  local log=$1 expected=$2 property=$3 status=0
  shift 3
  everystate "$@" > "$log" 2>&1 || status=$?
  if [[ $status != "$expected" ]] || ! grep -Fq "$property is violated" "$log"; then
    cat "$log"
    return 1
  fi
  echo "Control: $property violated (exit $status)"
}

expect_complete() {
  local log=$1
  shift
  everystate "$@" 2>&1 | tee "$log"
  grep -Fq ', 0 states left on queue.' "$log"
}
