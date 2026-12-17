#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
code=0; node tests/bridge/leave-quiet.ts || code=$?
if [[ $code -ne 0 ]]; then exit "$code"; fi
mkdir -p tests/.state/logs
# The in-page layer switched off (QUIET), or run in the extension's own world as the earlier workaround did
# (ISOLATED): Chrome's "Leave site?" dialog must come back, and only the no-dialog assertion may go red.
for mutation in QUIET ISOLATED; do
  LOG="tests/.state/logs/leave-browser-${mutation}-falsified.log"
  if GADDI_LEAVE_BREAK=$mutation node tests/bridge/leave-quiet.ts >"$LOG" 2>&1; then
    echo "FAIL the $mutation mutation did not bring the dialog back"; exit 1
  fi
  if ! rg -q 'AssertionError.*ASSERT_NO_LEAVE_DIALOG' "$LOG" || ! rg -q '^PASS leave control' "$LOG"; then
    cat "$LOG"; echo "FAIL the $mutation falsification failed for an unrelated reason"; exit 1
  fi
  echo "FALSIFIED leave quiet: the $mutation mutation brings \"Leave site?\" back ($(rg -c '^  [a-z]+ (close|goto|back): .*dialog beforeunload' "$LOG") of 15 cases)"
done
# The close probe switched off: a page that kept its own preventDefault raises the dialog before the late discard.
LOG=tests/.state/logs/leave-browser-PROBE-falsified.log
if GADDI_LEAVE_BREAK=PROBE node tests/bridge/leave-quiet.ts >"$LOG" 2>&1; then
  echo 'FAIL the PROBE mutation did not let the held page ask'; exit 1
fi
if ! rg -q 'AssertionError.*ASSERT_LEAVE_FALLBACK_CLOSE' "$LOG" || ! rg -q '^PASS leave quiet:' "$LOG"; then
  cat "$LOG"; echo 'FAIL the PROBE falsification failed for an unrelated reason'; exit 1
fi
echo 'FALSIFIED leave probe: without the close probe, a page that kept its own preventDefault raises "Leave site?"'
