#!/usr/bin/env bash
# TAB-LIFECYCLE: the real sweep with a deterministic clock. The pristine run must pass; each mutation breaks one rule
# and must turn exactly its own check red, by name.
set -euo pipefail
cd "$(dirname "$0")/../.."
node tests/bridge/sessions-idle.ts
mkdir -p tests/.state/logs
for mutation in IDLE_KEEPS ORPHAN_KEEPS END_GRACE ENDED_CLOSES EVAL_WRITE READS_DISPOSABLE LIVE_OWNER RECHECK REATTACH BATCH CLOSED_ONLY SHARED; do
  log="tests/.state/logs/lifecycle-${mutation}-falsified.log"
  if node tests/bridge/sessions-idle.ts "$mutation" >"$log" 2>&1; then
    echo "FAIL lifecycle $mutation: mutant passed"; exit 1
  fi
  if ! rg -q "^FAIL ASSERT_LIFECYCLE_${mutation}:" "$log"; then
    cat "$log"; echo "FAIL lifecycle $mutation: unrelated failure"; exit 1
  fi
  echo "FALSIFIED lifecycle $mutation: ASSERT_LIFECYCLE_${mutation} failed"
done
