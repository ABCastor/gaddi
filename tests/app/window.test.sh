#!/bin/bash
# COMMAND-W: tests/app/window.swift, then each rule broken in a disposable copy of the app sources, where the check
# guarding it must fail by name. Nothing is put on screen.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
. "$REPO/tests/app/swift-sources.sh"
STATE="$REPO/tests/.state/app-window-$$"
mkdir -p "$STATE" "$REPO/app/build/module-cache"
compile() {
  swift_sources "$1"
  DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer /usr/bin/xcrun swiftc -whole-module-optimization -swift-version 5 \
    -module-cache-path "$REPO/app/build/module-cache" \
    -framework AppKit -framework CryptoKit -framework LocalAuthentication -framework Security -framework UserNotifications -framework SwiftUI \
    "${SWIFT_SOURCES[@]}" "$REPO/tests/app/window.swift" -o "$2"
}
compile "$REPO/app/Sources" "$STATE/window"
"$STATE/window"
# name § text in Windows.swift that occurs exactly once § replacement § the check that must fail first
MUTATIONS=(
  'MODIFIERS§modifierFlags.intersection(.deviceIndependentFlagsMask) == .command§modifierFlags.contains(.command)§only Command-W closes: not W alone, not Command-Shift-W or Command-Option-W, not Control-W or Command-Q'
  'WINDOW§        if KeyCommand.isClose(event) { performClose(nil); return true }§§Command-W closes the window'
  'PANEL§        if KeyCommand.isClose(event) { dismiss(); return true }§§Command-W closes the menu bar panel'
  'ESCAPE§    override func cancelOperation(_ sender: Any?) { dismiss() }§§Escape closes the menu bar panel'
  'HOLD_PANEL_TAB§AppState.swift:        if !wasVisible && !snapshot.approvals.isEmpty { tabs[.window] = .now }§        if !snapshot.approvals.isEmpty { tab = .now }§HOLD-QUIET: a hold arriving changes no open surface'"'"'s tab'
  'REQUEST_TAB§AppState.swift:        guard windowRequest != id else { return } /* REQUEST_TAB_TEST_POINT */§§HOLD-QUIET: a request already opened switches no tab again when the broker is polled'
  'MENU§NSMenuItem(title: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")§NSMenuItem(title: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "")§the main menu carries File > Close on Command-W'
)
FALSIFIED=0
for entry in "${MUTATIONS[@]}"; do
  name="${entry%%§*}"
  mkdir -p "$STATE/mutant-$name"
  cp "$REPO"/app/Sources/*.swift "$STATE/mutant-$name/"
  node --input-type=module - "$STATE/mutant-$name" "$entry" > "$STATE/mutant-$name.expect" <<'NODE'
import fs from 'node:fs';
const [root, entry] = process.argv.slice(2);
// A target may name its file ("AppState.swift:<text>"); the default is Windows.swift.
const [name, target, after, expected] = entry.split('§');
const named = /^([A-Za-z]+\.swift):([\s\S]*)$/.exec(target);
const before = named ? named[2] : target;
const file = `${root}/${named ? named[1] : 'Windows.swift'}`, source = fs.readFileSync(file, 'utf8');
if (source.split(before).length !== 2) throw new Error(`${name}: ${file} must contain the mutation target exactly once`);
fs.writeFileSync(file, source.replace(before, () => after));
process.stdout.write(expected);
NODE
  expect="$(cat "$STATE/mutant-$name.expect")"
  compile "$STATE/mutant-$name" "$STATE/mutant-$name/window"
  code=0
  "$STATE/mutant-$name/window" > "$STATE/mutant-$name.log" 2>&1 || code=$?
  if [[ "$code" -eq 0 ]] || ! grep -Fq "FAIL $expect" "$STATE/mutant-$name.log"; then
    tail -n 5 "$STATE/mutant-$name.log"
    echo "FAIL app window $name: the check \"$expect\" must fail, and fail first (exit $code)"; exit 1
  fi
  FALSIFIED=$((FALSIFIED + 1))
  echo "FALSIFIED app window $name: \"$expect\" failed"
done
echo "== app window falsification: $FALSIFIED falsified, 0 survived"
