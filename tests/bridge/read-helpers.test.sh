#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
# EVAL-READ-HELPERS: the rewrite alone, the read paths in the built extension, then the real page.
node tests/bridge/read-rewrite.ts
node tests/bridge/read-paths.ts
node tests/bridge/read-helpers.ts
mkdir -p tests/.state/logs
work=$(mktemp -d "${TMPDIR:-/tmp}/gaddi-read-mutants.XXXXXX")
trap '/bin/rm -rf "$work"' EXIT # Only this run's disposable mutated copies.

# The rewrite without its "stands alone" test: a receiver that is part of a longer expression is moved.
sed 's/if (!standsAlone(whole.slice(0, offset))) return match;//; s/receiver === .gaddi. || !standsAlone(whole.slice(0, offset))/receiver === '"'gaddi'"'/' \
  extension/read.ts >"$work/read.ts"
if cmp -s extension/read.ts "$work/read.ts"; then echo 'FAIL read rewrite mutation point not found'; exit 1; fi
log=tests/.state/logs/read-rewrite-falsified.log
if GADDI_READ_MODULE="$work/read.ts" node tests/bridge/read-rewrite.ts >"$log" 2>&1 || ! rg -q 'AssertionError.*ASSERT_REWRITE_EXACT' "$log"; then
  cat "$log"; echo 'FAIL read rewrite mutation did not fail ASSERT_REWRITE_EXACT'; exit 1
fi
echo 'FALSIFIED read rewrite: moving a receiver that is part of a longer expression fails ASSERT_REWRITE_EXACT'

# The built extension with a second try evaluated without the check: the path check must see it.
mkdir -p "$work/dist" && cp extension/dist/extension/bg.js extension/dist/extension/read.js "$work/dist/"
sed -i '' 's#readEvaluation(rewritten) /\* EVAL_REWRITE_TEST_POINT \*/#{ ...readEvaluation(rewritten), throwOnSideEffect: false }#' "$work/dist/bg.js"
if cmp -s extension/dist/extension/bg.js "$work/dist/bg.js"; then echo 'FAIL read paths mutation point not found'; exit 1; fi
log=tests/.state/logs/read-paths-falsified.log
if GADDI_READ_DIST="$work/dist" node tests/bridge/read-paths.ts >"$log" 2>&1 || ! rg -q 'AssertionError.*ASSERT_READ_ONLY_PATHS' "$log"; then
  cat "$log"; echo 'FAIL read paths mutation did not fail ASSERT_READ_ONLY_PATHS'; exit 1
fi
echo 'FALSIFIED read paths: a second try without throwOnSideEffect fails ASSERT_READ_ONLY_PATHS'

# The same mutations on the real page: the named check must go red, and the checks before it must still pass.
falsify() { # <mutation> <check that must go red> <check that must still pass> <what it shows>
  local log="tests/.state/logs/read-helpers-$1.log"
  if GADDI_READ_BREAK=$1 node tests/bridge/read-helpers.ts >"$log" 2>&1; then
    echo "FAIL read helpers mutation $1 did not fail $2"; exit 1
  fi
  if ! rg -q "AssertionError.*$2" "$log" || ! rg -q "^PASS read $3" "$log"; then
    cat "$log"; echo "FAIL read helpers mutation $1 failed for an unrelated reason"; exit 1
  fi
  echo "FALSIFIED read helpers $1: $4 fails $2"
}
falsify REWRITE_PLAIN ASSERT_READ_HELPERS_CONFINED 'refusal stands' 'a second try without the side-effect check'
falsify RETRY_STANDS ASSERT_READ_REFUSAL_STANDS teaches "reporting a failed second try instead of the first refusal"
