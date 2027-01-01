#!/usr/bin/env bash
# Run in the patched MCP checkout with Node 22.24.0 and tsx installed locally.
# Usage: bash queue-stress.sh [logical-CPU-number [workers]]
set -eu
core=${1:-8}
workers=${2:-4}
[[ "$core" =~ ^[0-9]+$ && "$workers" =~ ^[1-9][0-9]*$ ]] || exit 2
taskset -c "$core" true
nodebin=$(command -v node)
"$nodebin" --version
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
printf '%s\n' 'require("node:net").Socket.prototype.connect = () => { throw Error("offline test") };' > "$scratch/deny.cjs"
pids=()
for ((i = 1; i <= workers; i++)); do
  env -i HOME="$scratch" PATH="$PATH" taskset -c "$core" "$nodebin" --require "$scratch/deny.cjs" --import tsx --test --test-reporter=tap \
    --test-name-pattern='every one gets its look' src/muse-payment-fourth-review.contract.test.ts > "$scratch/$i.log" 2>&1 &
  pids+=("$!")
done
status=0
for i in "${!pids[@]}"; do
  wait "${pids[$i]}" || status=1
  log="$scratch/$((i+1)).log"
  printf 'Core %s, worker %s\n' "$core" "$((i+1))"
  cat "$log"
  grep -qx '# pass 1' "$log" || status=1
done
exit "$status"
