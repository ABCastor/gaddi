#!/usr/bin/env bash
TEST_FILE="${BASH_SOURCE[0]}"
source "$(dirname "$TEST_FILE")/_lib.sh"
gate_main || exit 1

# SCRIPT-GUARD falsification: each mutation breaks one invariant in a disposable copy of the broker, and the check that
# guards it must go red by name, with the checks before it still green.
COPY=$(mktemp -d "$REPO/tests/.state/script-guard-XXXXXX")
trap 'rm -rf "$COPY"' EXIT # Disposable mutation sources only.
mkdir -p "$COPY/tests/fixtures" "$COPY/tests/.state" "$REPO/tests/.state/logs"
cp -R "$REPO/daemon" "$REPO/mcp" "$REPO/shared" "$REPO/policy" "$REPO/cli" "$COPY/"
cp "$REPO"/tests/fixtures/*.ts "$COPY/tests/fixtures/"
ln -s "$REPO/tests/mcp" "$COPY/tests/mcp"
mutate() { # <name> <file> <exact text> <replacement> <check that must go red> <check that must still pass> [<scenario>]
  local name=$1 file=$2 marker=$3 replacement=$4 assertion=$5 before=$6 scenario=${7:-script-guard}
  local red="^FAIL ASSERTION script-guard: $assertion"; [[ $scenario == script-guard ]] || red="^FAIL [A-Z_]+: $assertion"
  cp "$REPO/daemon/daemon.ts" "$COPY/daemon/daemon.ts"; cp "$REPO/daemon/script-guard.ts" "$COPY/daemon/script-guard.ts"
  if [[ $(grep -cF -- "$marker" "$COPY/$file") -ne 1 ]]; then echo "FAIL $name mutation point is missing"; exit 1; fi
  node -e 'const fs=require("fs"),[f,m,r]=process.argv.slice(1);fs.writeFileSync(f,fs.readFileSync(f,"utf8").replace(m,r))' "$COPY/$file" "$marker" "$replacement"
  local log="$REPO/tests/.state/logs/script-guard-$name-falsified.log"
  if env -u GADDI_POLICY_OFF node "$COPY/tests/fixtures/broker-checks.ts" "$scenario" gated >"$log" 2>&1; then
    echo "FAIL $name did not fail $assertion"; exit 1
  fi
  if ! grep -Eq "$red" "$log" || { [[ "$before" != - ]] && ! grep -q "^PASS $before" "$log"; } || grep -q '^INFRA ' "$log"; then
    cat "$log"; echo "FAIL $name falsification failed for an unrelated reason"; exit 1
  fi
  echo "FALSIFIED $name: it fails $assertion"
}
# A waived script that is sent without the guard is caught.
mutate unguarded daemon/daemon.ts "onWaive = () => { guarded = true; meta.reason = 'script-guard'; };" "onWaive = () => { meta.reason = 'script-guard'; };" \
  ASSERT_GUARD_RUNS_WITHOUT_CARD -
# Invariant 1: without the user's setting a writing script keeps its card.
mutate needs-setting daemon/daemon.ts "  if (decision?.allow) {" "  if (decision?.allow || decision && meta.holdKind === 'script') {" \
  ASSERT_GUARD_NEEDS_SETTING ASSERT_GUARD_DIFFERENTIAL
# Invariant 2: a call that carries the user's approval is never guarded.
mutate approval daemon/daemon.ts "      args.write = true; detail = args.expression;" "      args.write = true; detail = args.expression; guarded = params.approval !== undefined;" \
  ASSERT_GUARD_APPROVED_UNGUARDED ASSERT_GUARD_NEEDS_SETTING
# Invariant 4: the eval deny patterns win: a denied script is refused before any setting is asked.
mutate deny-pattern daemon/daemon.ts "  if (check.outcome === 'deny') throw new GateError('denied', \`denied: \${check.reason} (no approval path)\`);" \
  "" ASSERT_GUARD_DENY_PATTERNS ASSERT_GUARD_AUDITED
# SCRIPT-GUARD-ASK: a script the guard refused part of is held for its card when asked again.
mutate ask-again daemon/daemon.ts "(guardRefusedScripts.get(guardAskKey) ?? 0) > Date.now() /* SCRIPT_GUARD_ASK_TEST_POINT */" "false" ASSERT_GUARD_ASKS_AGAIN ASSERT_GUARD_AUDITED
# SCRIPT-GUARD-ASK: on a page whose own kind asks anyway, the card keeps that kind and its line.
mutate ask-kind daemon/daemon.ts "(decideKind(policy, evalCheck, facts).allow || granted())) guardStake" "true) guardStake" ASSERT_GUARD_ASK_KEEPS_KIND ASSERT_GUARD_AUDITED
# SCRIPT-GUARD-ASK: a chat's grant does not run the refused script guarded a second time either (checked in the kinds scenario,
# where no switch allows scripts).
mutate ask-grant daemon/daemon.ts "(decideKind(policy, evalCheck, facts).allow || granted())) guardStake" "decideKind(policy, evalCheck, facts).allow) guardStake" ASSERT_GUARD_ASK_GRANT - kinds
# Invariant 5: every refusal is audited.
mutate audit daemon/script-guard.ts "audit(audited); /* SCRIPT_GUARD_AUDIT_TEST_POINT */" "void audited;" ASSERT_GUARD_AUDITED ASSERT_GUARD_REFUSES
# No setting lowers a deny.
mutate deny-floor daemon/script-guard.ts "const decision = check.outcome === 'deny' || !action ? 'refuse'" "const decision = !action ? 'refuse'" \
  ASSERT_GUARD_DENY_FLOOR ASSERT_GUARD_APPROVED_UNGUARDED
# The composition the guard shares with the click and press branches: a choice committed by a button, a key's verb.
mutate commit-choices daemon/script-guard.ts "  check = strictest(check, judgeNames(policy, target.committed ?? [], { commit: true }, scopeURL, pageURL).check);" "" \
  ASSERT_GUARD_DIFFERENTIAL ASSERT_GUARD_DECIDE_SEAM_AND_DENY_FLOOR
mutate key-verb daemon/script-guard.ts '  if (keyVerb) check = strictest(check, HOLD(`enter-submits:${keyVerb}`));' "" \
  ASSERT_GUARD_DIFFERENTIAL ASSERT_GUARD_DECIDE_SEAM_AND_DENY_FLOOR
# Invariant 7: a guarded script only reads from the network; a POST, a beacon or a WebSocket message is refused.
mutate method daemon/script-guard.ts "READS.includes(method) /* SCRIPT_GUARD_METHOD_TEST_POINT */" "true" \
  ASSERT_GUARD_READS_ONLY ASSERT_GUARD_DECIDE_SEAM_AND_DENY_FLOOR
# Invariant 6: a deny-rule host is never reached.
mutate deny-host daemon/script-guard.ts "if (policy.off !== true && protections(policy).hosts.some(rule => rx(rule)?.test(host))) /* SCRIPT_GUARD_DENY_HOST_TEST_POINT */" \
  "if (false)" ASSERT_GUARD_DENY_HOST ASSERT_GUARD_READS_ONLY
# Invariant 8: window.open is refused whatever the address.
mutate popup daemon/script-guard.ts "policy.off === true ? ALLOW : REFUSE('script-popup')" "ALLOW" ASSERT_GUARD_POPUP ASSERT_GUARD_DENY_HOST
# A change at a select is judged as browser_select judges it.
mutate select daemon/script-guard.ts "  if (action.kind === 'select') return judgeSelect(policy, pageURL, action.target);" "  if (action.kind === 'select') return ALLOW;" \
  ASSERT_GUARD_SELECT ASSERT_GUARD_POPUP
# ASSERT_GUARD_FLOOR rests on the deny floor above: those refusals are denies, which the deny-floor mutation lets through.
# Invariant 7, first: the method is judged before the address, so a POST to a blank, about:, blob: or data: address is refused.
mutate method-first daemon/script-guard.ts "  // Invariant 7, first:" "  if (!/^(?:https?|wss?):/i.test(action.url)) return ALLOW;
  // Invariant 7, first:" ASSERT_GUARD_READS_ONLY ASSERT_GUARD_DECIDE_SEAM_AND_DENY_FLOOR
# Invariant 11: a worker is refused.
mutate worker daemon/script-guard.ts "if (action.kind === 'worker') return policy.off === true ? ALLOW : REFUSE('script-worker');" \
  "if (action.kind === 'worker') return ALLOW;" ASSERT_GUARD_WORKER ASSERT_GUARD_SELECT
# Invariant 12: markup the page would run as its own code is refused.
mutate markup daemon/script-guard.ts "if (action.kind === 'markup') return policy.off === true ? ALLOW : REFUSE('script-markup');" \
  "if (action.kind === 'markup') return ALLOW;" ASSERT_GUARD_MARKUP ASSERT_GUARD_WORKER
# Invariant 10: an action after the page changed under the script is refused.
mutate moved daemon/script-guard.ts "waived(action.at) /* SCRIPT_GUARD_MOVED_TEST_POINT */" "true" ASSERT_GUARD_MOVED ASSERT_GUARD_MARKUP
# C4: after a same-origin move the script goes on where this call would have been waived too, judged there.
mutate moves-on daemon/daemon.ts "      if (decideKind(policy, check, facts).allow) return true;" "      return false;" ASSERT_GUARD_MOVES_ON ASSERT_GUARD_MOVED
# C4: another origin is always a move, whatever waivedAt says.
mutate same-origin daemon/script-guard.ts "part !== 'origin' /* SCRIPT_GUARD_SAME_ORIGIN_TEST_POINT */" "true" ASSERT_GUARD_MOVES_ON ASSERT_GUARD_MOVED
# C6: a stackless read is judged only against the deny-rule hosts, not as a goto.
mutate stackless daemon/script-guard.ts "  if (action.via === 'stackless') {" "  if (false) {" ASSERT_GUARD_STACKLESS ASSERT_GUARD_DENY_HOST
