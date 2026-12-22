#!/usr/bin/env bash
# STALE-TAB: the pristine sweep must pass; each mutation breaks one rule and must turn exactly its own check red, by name.
set -euo pipefail
cd "$(dirname "$0")/../.."
node tests/bridge/stale-tabs.ts
mkdir -p tests/.state/logs
for mutation in MOVED_ON COUNT LAST_USER LIVE_OWNER HANDED NOTICE APPROVAL UNSEEN KEPT QUIET RECHECK SHARED RETRY REATTACH; do
  log="tests/.state/logs/stale-${mutation}-falsified.log"
  if node tests/bridge/stale-tabs.ts "$mutation" >"$log" 2>&1; then echo "FAIL stale $mutation: mutant passed"; exit 1; fi
  if ! rg -q "^FAIL ASSERT_STALE_${mutation}:" "$log"; then cat "$log"; echo "FAIL stale $mutation: unrelated failure"; exit 1; fi
  echo "FALSIFIED stale $mutation"
done
