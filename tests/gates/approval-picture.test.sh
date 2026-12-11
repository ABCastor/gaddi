#!/usr/bin/env bash
TEST_FILE="${BASH_SOURCE[0]}"
source "$(dirname "${BASH_SOURCE[0]}")/_lib.sh"
gate_main || exit 1

# POINT-PICTURE and DRAG-PICTURE falsification: in a disposable copy of the broker, the point picture is removed, a drag
# is left unpictured, or a drag's picture is kept with one box. The named check must go red, and only after the checks
# before it passed.
COPY=$(mktemp -d "$REPO/tests/.state/approval-picture-XXXXXX")
trap 'rm -rf "$COPY"' EXIT # Disposable mutation sources only.
mkdir -p "$COPY/tests/fixtures" "$COPY/tests/.state" "$REPO/tests/.state/logs"
cp -R "$REPO/daemon" "$REPO/mcp" "$REPO/shared" "$REPO/policy" "$REPO/cli" "$COPY/"
cp "$REPO"/tests/fixtures/*.ts "$COPY/tests/fixtures/"
ln -s "$REPO/tests/mcp" "$COPY/tests/mcp"
cp -R "$COPY/daemon" "$COPY/daemon.orig"
mutate() { # <name> <file> <exact text> <replacement> <assertion> <check that must still pass>
  local name=$1 file=$2 marker=$3 replacement=$4 assertion=$5 kept=$6
  rm -rf "$COPY/daemon"; cp -R "$COPY/daemon.orig" "$COPY/daemon"
  if [[ $(grep -cF -- "$marker" "$COPY/daemon/$file") -ne 1 ]]; then echo "FAIL $name mutation point is missing"; exit 1; fi
  node -e 'const fs=require("fs"),[f,m,r]=process.argv.slice(1);fs.writeFileSync(f,fs.readFileSync(f,"utf8").replace(m,r))' \
    "$COPY/daemon/$file" "$marker" "$replacement"
  local log="$REPO/tests/.state/logs/approval-picture-$name-falsified.log"
  if env -u GADDI_POLICY_OFF node "$COPY/tests/fixtures/broker-checks.ts" approval-picture gated >"$log" 2>&1; then
    echo "FAIL removing the $name rule did not fail $assertion"; exit 1
  fi
  if ! grep -q "^FAIL ASSERTION approval-picture: $assertion" "$log" || ! grep -q "^PASS $kept\$" "$log"; then
    cat "$log"; echo "FAIL $name falsification failed for an unrelated reason"; exit 1
  fi
  echo "FALSIFIED $name: removing the rule fails $assertion"
}
CAPTURE=': at && args._description?.frame && (!to || args._description.drop) ?'
mutate point-picture daemon.ts "$CAPTURE" ': false ?' ASSERT_APPROVAL_IMAGE \
  context-image-size-limit-accepts-1200-by-720-and-refuses-either-overflow-with-action-still-held
mutate drag-picture daemon.ts "$CAPTURE" ': at && !to && args._description?.frame ?' ASSERT_DRAG_PICTURE \
  a-held-point-click-and-hold-are-pictured-at-their-point-with-the-binding-unchanged
mutate drag-lone-box approvals.ts '? [picture.drag.from, picture.drag.to] : []' '? [picture.drag.from, picture.drag.to] : [picture.box]' \
  ASSERT_POINT_CAPTURE_DRAG a-held-drag-is-pictured-with-both-marks-and-the-binding-unchanged
mutate point-two-marks approvals.ts ": picture.drag === undefined ? [picture.box] : [] /* DRAG_PICTURE_TEST_POINT */" \
  ": picture.drag === undefined ? [picture.box] : [picture.drag.from, picture.drag.to]" \
  ASSERT_POINT_CAPTURE_DRAG a-held-drag-is-pictured-with-both-marks-and-the-binding-unchanged
