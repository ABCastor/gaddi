#!/usr/bin/env bash
# SECRET-CAPTURE and SECRET-MASK: unit checks, then the real extension in a disposable headless Chrome against the
# production broker with a fake op and a fake clipboard. Each falsification removes one protection; the run must go red
# on that protection's own assertion.
set -euo pipefail
cd "$(dirname "$0")/../.."
node tests/capture/unit.test.ts
node tests/capture/browser.test.ts
mkdir -p tests/.state/logs
for row in "mask|ASSERT_LOOK_MASKED" "vault|ASSERT_VAULT_REFUSED"; do
  IFS='|' read -r mutation assertion <<<"$row"
  log="tests/.state/logs/capture-${mutation}.log"
  if GADDI_CAPTURE_BREAK="$mutation" node tests/capture/browser.test.ts >"$log" 2>&1; then
    echo "FAIL removing ${mutation} did not fail the capture journey"
    exit 1
  fi
  if ! rg -q "AssertionError.*${assertion}" "$log"; then
    tail -20 "$log"
    echo "FAIL ${mutation} falsification failed for an unrelated reason"
    exit 1
  fi
  echo "FALSIFIED capture: removing ${mutation} fails ${assertion}"
done
