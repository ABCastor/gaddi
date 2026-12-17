#!/bin/bash
# The fix round's view and decision checks (tests/app/views.swift), offscreen and with no broker; then each rule broken in
# a disposable copy of the app sources, where the check guarding it must fail by name.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
. "$REPO/tests/app/swift-sources.sh"
STATE="$REPO/tests/.state/app-views-$$"
mkdir -p "$STATE" "$REPO/app/build/module-cache"
compile() {
  swift_sources "$1"
  DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer /usr/bin/xcrun swiftc -whole-module-optimization -swift-version 5 \
    -module-cache-path "$REPO/app/build/module-cache" \
    -framework AppKit -framework CryptoKit -framework LocalAuthentication -framework Security -framework UserNotifications -framework SwiftUI \
    "${SWIFT_SOURCES[@]}" "$REPO/tests/app/shots.swift" "$REPO/tests/app/views.swift" -o "$2"
}
compile "$REPO/app/Sources" "$STATE/views"
"$STATE/views" "$STATE"
# name § file § text that occurs exactly once § replacement § the check that must fail first (⏎ stands for a newline)
MUTATIONS=(
  'NO_DECISION_REREAD§Decider.swift§guard let current, !current.expired, current == approval else§guard let current, !current.expired else§DECISION-REREAD: a request that changed, was answered or went away after Touch ID is refused, and nothing is signed'
  'ZONE_HIDDEN§SitesTab.swift§        return bySite.keys.sorted {§        return bySite.keys.filter { !state.snapshot.zones.contains($0) }.sorted {§SITES-ALL: an allowance on a site that is a test zone is listed on Sites, and can be removed there'
  'UPLOAD_NOTE_GONE§AllowedTab.swift§                Words(KindWords.sitesNote(entry.kind), size: 11.5, color: CF.faint)§                EmptyView()§empty upload permissions explain the hold'
  'UPLOAD_REVOKE_OPEN§AllowedTab.swift§                        removeEnabled: entry.listed ? state.canRemove : state.canDecide,§                        removeEnabled: true,§a disabled upload Remove revokes nothing (was: disabled upload revoke ran)'
  'SANDBOX_SHORT§Staging.swift§a sandbox: agents may also pay, buy, order, transfer and send messages there without asking, until you turn it off§a sandbox (payments and messages there run without asking too)§the sandbox'"'"'s Touch ID sheet says in full what a sandbox lets agents do, until it is turned off'
  'RISK_HIDDEN§AllowedTab.swift§        let sentence = surface == .window && !carrying || open || pendingOn§        let sentence = surface == .window && !carrying || open§DENSITY: a switch turned on and not saved shows its risk in the panel, so it is on screen before Touch ID'
  'TAKE_ALL§AppState.swift§        for entry in base.switches where entry.mode == "allow" { edits.modes[entry.kind] = "ask" }§        edits = KindsDraft.reset(base)§TAKE-BACK: all six switches go off at once, unsigned, and nothing else is removed'
  'PROBE_FIGURES§Controls.swift§figures ? NSFont.monospacedDigitSystemFont(ofSize: size, weight: weight.ns) : CF.nsFace(size, weight)§CF.nsFace(size, weight)§a text set in tabular figures is measured in the face it is drawn in'
)
FALSIFIED=0
for entry in "${MUTATIONS[@]}"; do
  name="${entry%%§*}"
  mkdir -p "$STATE/mutant-$name"
  cp "$REPO"/app/Sources/*.swift "$STATE/mutant-$name/"
  node --input-type=module - "$STATE/mutant-$name" "$entry" > "$STATE/mutant-$name.expect" <<'NODE'
import fs from 'node:fs';
const [root, entry] = process.argv.slice(2);
const [name, file, before, after, expected] = entry.split('§').map(part => part.replaceAll('⏎', '\n'));
const source = fs.readFileSync(`${root}/${file}`, 'utf8');
if (source.split(before).length !== 2) throw new Error(`${name}: ${file} must contain the mutation target exactly once`);
fs.writeFileSync(`${root}/${file}`, source.replace(before, () => after));
process.stdout.write(expected);
NODE
  expect="$(cat "$STATE/mutant-$name.expect")"
  compile "$STATE/mutant-$name" "$STATE/mutant-$name/views"
  code=0
  "$STATE/mutant-$name/views" "$STATE/mutant-$name" > "$STATE/mutant-$name.log" 2>&1 || code=$?
  if [[ "$code" -eq 0 ]] || ! grep -Fq "FAIL $expect" "$STATE/mutant-$name.log"; then
    tail -n 5 "$STATE/mutant-$name.log"
    echo "FAIL app views $name: the check \"$expect\" must fail, and fail first (exit $code)"; exit 1
  fi
  FALSIFIED=$((FALSIFIED + 1))
  echo "FALSIFIED app views $name: \"$expect\" failed"
done
echo "== app views falsification: $FALSIFIED falsified, 0 survived"
