#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
node tests/bridge/script-guard.ts
mkdir -p tests/.state/logs
# Each mutation breaks one part of the guard in a disposable extension copy; the named check must go red, and the
# checks before it must still pass, so the red comes from the mutation and not from the browser.
falsify() { # <mutation> <check that must go red> <check that must still pass> <what it shows>
  local log="tests/.state/logs/script-guard-$1.log"
  if GADDI_GUARD_BREAK=$1 node tests/bridge/script-guard.ts >"$log" 2>&1; then
    echo "FAIL script guard mutation $1 did not fail $2"; exit 1
  fi
  if ! rg -q "AssertionError.*$2" "$log" || { [[ "$3" != - ]] && ! rg -q "^PASS script guard $3" "$log"; }; then
    cat "$log"; echo "FAIL script guard mutation $1 failed for an unrelated reason"; exit 1
  fi
  echo "FALSIFIED script guard $1: $4 fails $2"
}
falsify PAUSE ASSERT_GUARD_REFUSED - 'a pause that answers itself'
falsify OWNER ASSERT_GUARD_REFUSED - "taking the script's calls for the page's"
falsify NETWORK ASSERT_GUARD_REFUSED - 'judging nothing at the network'
falsify TEARDOWN ASSERT_GUARD_LEAVES_PAGE - 'leaving the guard in the page'
falsify PAGE ASSERT_GUARD_PAGE_OWN_RUNS refuses "taking the page's own calls for the script's"
