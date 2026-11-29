#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
node tests/bridge/script-guard.ts
mkdir -p tests/.state/logs
# Each mutation breaks one part of the guard in a disposable extension copy; the named check must go red, and the
# checks before it must still pass, so the red comes from the mutation and not from the browser.
falsify() { # <mutation> <check that must go red> <check that must still pass> <what it shows> [<what the red must name>]
  local log="tests/.state/logs/script-guard-$1.log"
  if GADDI_GUARD_BREAK=$1 node tests/bridge/script-guard.ts >"$log" 2>&1; then
    echo "FAIL script guard mutation $1 did not fail $2"; exit 1
  fi
  if ! rg -q "AssertionError.*$2" "$log" || { [[ "$3" != - ]] && ! rg -q "^PASS script guard $3" "$log"; } \
    || { [[ -n "${5:-}" ]] && ! rg -qF -- "$5" "$log"; }; then
    cat "$log"; echo "FAIL script guard mutation $1 failed for an unrelated reason"; exit 1
  fi
  echo "FALSIFIED script guard $1: $4 fails $2"
}
falsify PAUSE ASSERT_GUARD_REFUSED - 'a pause that answers itself'
falsify OWNER ASSERT_GUARD_REFUSED - "taking the script's calls for the page's"
falsify NETWORK ASSERT_GUARD_REFUSED - 'judging nothing at the network'
falsify TEARDOWN ASSERT_GUARD_LEAVES_PAGE - 'leaving the guard in the page'
falsify PAGE ASSERT_GUARD_PAGE_OWN_RUNS refuses "taking the page's own calls for the script's"
falsify METHOD ASSERT_GUARD_REFUSED - 'reporting every request as a GET' "fetch('/api/files/7', { method: 'DELETE' }) reached"
falsify NETWORK_METHOD ASSERT_GUARD_REFUSED - 'a network half that reads no method' "pageFetch('/api/messages'"
falsify WEBSOCKET ASSERT_GUARD_REFUSED - "not judging a WebSocket's messages" 'WS hello'
# (The page's answer to a change nothing judged is the script's, so its POST is refused at the network: the red is the
# refusal coming for the wrong reason, and names the script.)
falsify CHANGES ASSERT_GUARD_REFUSED - 'not judging a change at a select' '#plan2'
falsify REALM ASSERT_GUARD_REFUSED - "marking a frame's window instead of its natives" 'f.contentWindow.location.reload(); await'
falsify RELOADED ASSERT_GUARD_REFUSED - 'not guarding a frame as it loads' 'frames[0].location.reload(); await'
falsify SAME_PAGE ASSERT_GUARD_SAME_PAGE runs 'running the script on whatever page the tab is on'
falsify SHALLOW_STACKS ASSERT_GUARD_REFUSED - "Chrome recording only the wrapper's frame: a redirect hop of the script's read is taken for the page's" "/redirect-held"
falsify BLANK ASSERT_GUARD_REFUSED - "an empty address reported as about:blank" "fetch('', { method: 'POST', body: 'x' })"
falsify TWICE ASSERT_GUARD_ONE_METHOD runs "fetch's method read again by the native" "window.fetch('/data.json', { method: { n: 0"
falsify AT ASSERT_GUARD_REFUSED - 'judging every action on the address the script started on' "history.pushState({}, '', '/account/security'); document"
falsify OPENER ASSERT_GUARD_OPENER 'one method' 'running in a tab another page opened'
falsify WORKER ASSERT_GUARD_REFUSED - 'not refusing a worker' "new Worker('/w.js')"
falsify MARKUP ASSERT_GUARD_REFUSED - 'not judging markup the page runs as code' 'insertAdjacentHTML'
falsify NEW_DOCUMENT ASSERT_GUARD_REFUSED - "guarding a frame's new document only from its load event" 'inner-slow.html'
# (A frame guard left behind no longer refuses the frame's own calls, since one no debugger answers lingers and lets the
# page's code run: ASSERT_GUARD_LEAVES_PAGE finds it left in the frame.)
falsify FRAME_TEARDOWN ASSERT_GUARD_LEAVES_PAGE opener 'leaving the frame guards in place' 'frame guards removed'
falsify SUBMITS ASSERT_GUARD_REFUSED - "not judging a submit button's click as its form's submit" "#go-new"
falsify SOCKET_OPEN ASSERT_GUARD_REFUSED - 'not judging the opening of a WebSocket' 'checkout/socket'
falsify WHOLE_STACK ASSERT_GUARD_REFUSED - "taking a call through a page library for the page's" "\$('#del').click()"
falsify PASS_THROUGH ASSERT_GUARD_PAGE_OWN_RUNS refuses "taking the page's answer to an allowed click for the script's"
falsify DISPATCH ASSERT_GUARD_REFUSED - "taking the page's answer to a dispatch nothing judged for the page's" 'bus-remove'
falsify TYPED ASSERT_GUARD_ORDINARY_RUNS refuses "taking a search box's own post on typing for the script's" '/api/typed'
falsify LABEL ASSERT_GUARD_REFUSED - "not judging the control a label clicks" '#label-pay'
falsify STACKLESS ASSERT_GUARD_DENY_HOST 'same page' 'letting a request with no stack through' 'mail-host.png'
falsify PARSE_UNSAFE ASSERT_GUARD_REFUSED - 'not judging Document.parseHTMLUnsafe' 'parseHTMLUnsafe'
falsify CEILING_LINGER ASSERT_GUARD_CEILING 'runs' 'removing the guard at the ceiling'
falsify LINGER ASSERT_GUARD_CEILING 'runs' "a lingering guard that takes nothing for the script's"
falsify READ_CEILING ASSERT_GUARD_READ_CEILING 'ceiling' 'no second ceiling for a script that keeps reading'
falsify DETACH ASSERT_GUARD_DETACHED 'read ceiling' "refusing the page's own calls once the debugger is gone"
falsify BYPASS_SW ASSERT_GUARD_SERVICE_WORKER 'detached' "letting the page's service worker carry the script's requests"
falsify HISTORY ASSERT_GUARD_HISTORY 'service worker' 'not judging history.back()'
falsify KEY_BUS ASSERT_GUARD_ORDINARY_RUNS 'refuses' 'judging a key event sent to an event bus' 'new EventTarget()'
falsify TYPED_KINDS ASSERT_GUARD_REFUSED - 'taking an event at a hidden or read-only field for typing' '#token'
falsify FLYING ASSERT_GUARD_REFUSED - 'not following a navigation that was let through' '/redirect-slow'
# The late navigation: its request reaches the guard a second late (the wait refuses it), then 3.5 s late (it is judged
# by its address). Each defence alone must hold, and without it the navigation must be seen to run.
holds() { # <variant that must still pass> <what it shows>
  local log="tests/.state/logs/script-guard-$1.log"
  if ! GADDI_GUARD_BREAK=$1 node tests/bridge/script-guard.ts >"$log" 2>&1; then cat "$log"; echo "FAIL script guard variant $1 did not hold"; exit 1; fi
  echo "HELD script guard $1: $2"
}
holds LATE_WAITS 'a navigation whose request comes a second late is waited for and judged'
holds NO_INITIATOR 'a navigation Chrome never names an initiator for is judged by its address'
falsify NO_INITIATOR_UNJUDGED ASSERT_GUARD_REFUSED - 'letting a navigation with no known initiator through' "ran: location.assign('/payment')"
falsify KEY_TEXT ASSERT_GUARD_REFUSED - 'not judging a key event sent to the text inside a control' '.firstChild.dispatchEvent'
falsify GONE ASSERT_GUARD_ORDINARY_RUNS 'deny host' 'judging what another site loads after the tab moved there' '#abroad'
falsify LATE_NAV ASSERT_GUARD_REFUSED - 'not waiting for a navigation that was asked for' "ran: location.href = '/redirect-held'"
holds LATE_JUDGED 'a navigation whose request never came in time is judged by its address'
falsify LATE_UNJUDGED ASSERT_GUARD_REFUSED - 'not judging a navigation whose request never came' "ran: location.assign('/payment')"
