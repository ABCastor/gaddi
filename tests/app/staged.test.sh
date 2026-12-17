#!/bin/bash
# STAGED in the app: tests/app/staged.swift presses the real views against a fake daemon (never the live socket) with a
# disposable software key (never Touch ID or the user's key). Its signatures are then verified with the broker's own
# verifier and message functions, and each invariant is broken in a disposable copy of the app sources, where the
# check guarding it must fail by name.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
. "$REPO/tests/app/swift-sources.sh"
STATE="$REPO/tests/.state/app-staged-$$"
mkdir -p "$STATE/shots" "$REPO/app/build/module-cache"
PID=''
SOCKETS="${GADDI_TEST_SOCKET_DIR:-/tmp}/gaddi-test-staged-$$"
cleanup() { if [[ -n "$PID" ]]; then kill "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; PID=''; fi; rm -f "$SOCKETS"-*; }
trap cleanup EXIT
RUN=0
start_fake() {
  cleanup
  RUN=$((RUN+1))
  export GADDI_SOCKET="$SOCKETS-$RUN" GADDI_FAKE_RECORD="$STATE/calls-$RUN.jsonl"
  GADDI_FAKE_MODE=kinds node "$REPO/tests/app/fake-daemon.ts" > "$STATE/server-$RUN.log" 2>&1 &
  PID=$!
  for _ in {1..50}; do
    if [[ -S "$GADDI_SOCKET" ]]; then return; fi
    if ! kill -0 "$PID" 2>/dev/null; then cat "$STATE/server-$RUN.log"; exit 1; fi
    sleep 0.1
  done
  echo 'FAIL fake daemon did not start'; exit 1
}
compile() {
  swift_sources "$1"
  DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer /usr/bin/xcrun swiftc -whole-module-optimization -swift-version 5 \
    -module-cache-path "$REPO/app/build/module-cache" \
    -framework AppKit -framework CryptoKit -framework LocalAuthentication -framework Security -framework UserNotifications -framework SwiftUI \
    "${SWIFT_SOURCES[@]}" "$REPO/tests/app/shots.swift" "$REPO/tests/app/staged.swift" -o "$2"
}
compile "$REPO/app/Sources" "$STATE/staged"
start_fake
"$STATE/staged" "$STATE/shots" "$STATE/vectors.json"
cleanup
cd "$REPO"
node --input-type=module - "$STATE/vectors.json" "$GADDI_FAKE_RECORD" <<'NODE'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createProofVerifier, zoneAddMessage } from './daemon/proof.ts';
import { canonicalKinds, kindsLoosen, kindsSetMessage } from './daemon/kinds.ts';
const [file, record] = process.argv.slice(2);
const fixture = JSON.parse(fs.readFileSync(file, 'utf8'));
const publicKeyPath = path.join(path.dirname(file), 'fake-approver.pub');
fs.writeFileSync(publicKeyPath, fixture.publicKey);
const proofs = createProofVerifier({ publicKeyPath, usedPath: path.join(path.dirname(file), 'used.log') });
// What the broker heard, in order: no write of any kind before the tightening, which came unsigned.
const rows = fs.readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.method && row.method !== 'kinds.get');
const methods = rows.map(row => row.method);
// The scripts switch turned off; the checkout site removed; Save; two removals; a change behind the screen's back.
// The Save after that change signed nothing, so the broker heard no write from it.
assert.deepEqual(methods, ['kinds.preview', 'kinds.set', 'kinds.preview', 'kinds.set', 'kinds.preview', 'kinds.set', 'zones.add',
  'kinds.preview', 'kinds.set', 'kinds.preview', 'kinds.set', 'kinds.set']);
assert.equal(rows[1].params.proof, undefined);
assert.deepEqual(rows.filter(row => row.method === 'kinds.set' && row.params.proof !== undefined).map(row => rows.indexOf(row)), [5]);
assert.deepEqual(rows[1].params.kinds, fixture.tightening);
assert.equal(kindsLoosen({ script: { mode: 'allow' }, checkout: { sites: ['https://shop.example.test'] } }, rows[1].params.kinds), false);
console.log('PASS the broker heard nothing before the tightening, which only took authority away and came unsigned; only Save was signed');
assert.equal(canonicalKinds(fixture.set.kinds), fixture.set.canonical);
proofs.verify(fixture.set.proof, kindsSetMessage(fixture.set.kinds, fixture.set.proof.ts));
console.log("PASS the Save after a drag verifies in the broker verifier over the broker's own canonical text of what was shown");
proofs.verify(fixture.zone.proof, zoneAddMessage(fixture.zone.site, fixture.zone.proof.ts));
console.log('PASS the dropped test zone verifies in the broker verifier');
console.log('== app staged interoperability: 3 passed, 0 failed');
NODE

# name § file § text that occurs exactly once § replacement § the check that must fail first (⏎ stands for a newline)
MUTATIONS=(
  'SEND_SWITCH§Staging.swift§            staged.kinds.modes[kind] = "allow"⏎            return .staged§            var sent = KindsEdits(); sent.modes[kind] = "allow"⏎            return .tighten(KindsDraft(base: base, edits: sent))§STAGED: a loosening never reaches the broker before Save, not even as a preview'
  'SEND_DROP§Staging.swift§        staged.kinds.added[kind, default: []].insert(site)⏎        return .staged§        var sent = KindsEdits(); sent.added[kind] = [site]⏎        return .tighten(KindsDraft(base: base, edits: sent))§STAGED: a loosening never reaches the broker before Save, not even as a preview'
  'HOLD_TIGHTEN§Staging.swift§        var edits = KindsEdits(); edits.modes[kind] = "ask"⏎        return .tighten(KindsDraft(base: base, edits: edits))§        var edits = KindsEdits(); edits.modes[kind] = "ask"⏎        return .staged§STAGED: a tightening reaches the broker at once, unsigned, and carries none of what is staged'
  'CARRY_STAGED§Staging.swift§        var edits = KindsEdits(); edits.modes[kind] = "ask"§        var edits = staged.kinds; edits.modes[kind] = "ask"§STAGED: a tightening reaches the broker at once, unsigned, and carries none of what is staged'
  'DROP_LOST§Protocol.swift§            if entry.listed, let more = edits.added[entry.kind] { shown.sites += more.subtracting(shown.sites).sorted() }⏎§§after a drag, Save signs the canonical text of what the screen shows, the dropped site included'
  'SAVE_UNSIGNED§Staging.swift§if draft.changed { _ = try KindsSave.save(draft, call: call, sign: sign) }§if draft.changed { _ = try KindsSave.save(draft, call: call, sign: nil) }§Save sends each staged loosening once, signed'
  'RISK_UNNAMED§Staging.swift§on every site. \(KindWords.risk(kind))" /* STAGED_RISK_TEST_POINT */§on every site"§STAGED-WORDS: a kind turned on is named with what can go wrong, on the bar and on the sheet'
  'SAVE_WHILE_TIGHTENING§AppState.swift§    var canSave: Bool { canDecide && tightening == 0 }§    var canSave: Bool { canDecide }§STAGED-STALE: Save is unavailable while a removal is on its way'
  'NO_REREAD§Staging.swift§                guard Staging.sameSigned(fresh, base) else {§                guard fresh == fresh || Staging.sameSigned(fresh, base) else {§STAGED-STALE: after Touch ID, Save re-reads the switches and signs nothing that differs from the screen'
  'STALE_TIGHTEN§Staging.swift§                let next = KindsDraft(base: fresh, edits: edits)§                let next = KindsDraft(base: draft.base, edits: edits)§STAGED-STALE: two removals in quick succession both apply, unsigned'
  'LIST_DRIFT§RootView.swift§                ForEach(Array(shown.enumerated()), id: \.offset) { _, change in§                ForEach(Array(shown.filter { if case .zone = $0 { return false } else { return true } }.enumerated()), id: \.offset) { _, change in§STAGED-WORDS: the Save bar lists what Save signs, in the Touch ID sheet'"'"'s words'
  'CUT_SILENT§Staging.swift§        let more = changes.count > promptNames ? " and \(changes.count - promptNames) more, listed in Gaddi" : ""§        let more = ""§STAGED-WORDS: a sheet that counts what it does not name is shown only while the bar lists every change'
  'LIST_WRONG_KIND§Staging.swift§out += sites.sorted().map { .site(kind, $0) }§out += sites.sorted().map { .site(kind == "delete" ? "post" : kind, $0) }§STAGED-WORDS: the Save bar lists what Save signs, in the Touch ID sheet'"'"'s words'
  'FOLDED_SHEET§Staging.swift§{ state.saveListOpen = true; hooks.showAll() }§{ hooks.showAll() }§STAGED-WORDS: the Save bar lists what Save signs, in the Touch ID sheet'"'"'s words'
  'FOREIGN_DROP§AppState.swift§        guard payload.hasPrefix(Self.dragPrefix) else { return false }⏎        return stage(String(payload.dropFirst(Self.dragPrefix.count)), on: target)§        return stage(payload.hasPrefix(Self.dragPrefix) ? String(payload.dropFirst(Self.dragPrefix.count)) : payload, on: target)§STAGED-DROP: text or a link dragged from another app stages nothing'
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
  compile "$STATE/mutant-$name" "$STATE/mutant-$name/staged"
  start_fake
  code=0
  "$STATE/mutant-$name/staged" "$STATE/mutant-$name" "$STATE/mutant-$name/vectors.json" > "$STATE/mutant-$name.log" 2>&1 || code=$?
  cleanup
  if [[ "$code" -eq 0 ]] || ! grep -Fq "FAIL $expect" "$STATE/mutant-$name.log"; then
    tail -n 5 "$STATE/mutant-$name.log"
    echo "FAIL app staged $name: the check \"$expect\" must fail, and fail first (exit $code)"; exit 1
  fi
  FALSIFIED=$((FALSIFIED + 1))
  echo "FALSIFIED app staged $name: \"$expect\" failed"
done
echo "== app staged falsification: $FALSIFIED falsified, 0 survived"
