#!/usr/bin/env bash
# STALE-TAB in a real, disposable Chrome. With either question to the page switched off, pages that hold something close.
set -euo pipefail
cd "$(dirname "$0")/../.."
code=0; node tests/bridge/stale-browser.ts || code=$?
if [[ $code -ne 0 ]]; then exit "$code"; fi
mkdir -p tests/.state/logs
for mutation in FIELDS ASKS; do
  log="tests/.state/logs/stale-browser-${mutation}-falsified.log"
  if GADDI_STALE_BREAK=$mutation node tests/bridge/stale-browser.ts >"$log" 2>&1; then echo "FAIL stale pages $mutation: mutant passed"; exit 1; fi
  if ! rg -q 'ASSERT_STALE_PAGE' "$log"; then cat "$log"; echo "FAIL stale pages $mutation: unrelated failure"; exit 1; fi
  echo "FALSIFIED stale pages $mutation"
done
node tests/bridge/stale-chain.ts
