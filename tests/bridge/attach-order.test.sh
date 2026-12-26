#!/bin/bash
# Real broker, fake native host: the attach reply is the first line; the sandbox list follows it.
set -euo pipefail
cd "$(dirname "$0")/../.."
mkdir -p tests/.state/logs
node tests/bridge/attach-order.ts
log=tests/.state/logs/attach-order-falsified.log
if GADDI_ATTACH_BREAK=1 node tests/bridge/attach-order.ts >"$log" 2>&1; then
  echo "FAIL sending the sandbox list before the attach reply did not fail the test"; exit 1
fi
if ! rg -q 'AssertionError.*ASSERT_ATTACH_ORDER' "$log"; then
  cat "$log"; echo "FAIL attach order falsification failed for an unrelated reason"; exit 1
fi
echo "FALSIFIED attach order: sending the sandbox list early fails ASSERT_ATTACH_ORDER"
