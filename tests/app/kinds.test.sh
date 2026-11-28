#!/bin/bash
# KIND-SETTINGS, KIND-SIGNED and KIND-CARD in the app. The Swift harness (tests/app/kinds.swift) renders the settings pane
# and the cards offscreen and saves against a fake daemon (never the live socket) with a disposable software key (never
# Touch ID or the user's key). Its signatures are then verified with the broker's own verifier and message functions, and
# each invariant is broken in a disposable copy of the app sources, where the check guarding it must fail by name.
# GADDI_KINDS_SHOTS=<dir> also writes the four reader pictures there.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
STATE="$REPO/tests/.state/app-kinds-$$"
mkdir -p "$STATE/shots" "$REPO/app/build/module-cache"
PID=''
SOCKETS="${GADDI_TEST_SOCKET_DIR:-/tmp}/gaddi-test-kinds-$$"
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
  DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer /usr/bin/xcrun swiftc -whole-module-optimization -swift-version 5 \
    -module-cache-path "$REPO/app/build/module-cache" \
    -framework AppKit -framework CryptoKit -framework LocalAuthentication -framework Security -framework UserNotifications \
    "$1/SocketClient.swift" "$1/Protocol.swift" "$1/SigningKey.swift" "$1/ApprovalCard.swift" "$1/AppController.swift" \
    "$REPO/tests/app/kinds.swift" -o "$2"
}
compile "$REPO/app/Sources" "$STATE/kinds"
start_fake
"$STATE/kinds" "$STATE/shots" "$REPO/app/Fonts" "$STATE/vectors.json"
cleanup
cd "$REPO"
node --input-type=module - "$STATE/vectors.json" "$GADDI_FAKE_RECORD" <<'NODE'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { approvalMessage, createProofVerifier } from './daemon/proof.ts';
import { canonicalKinds, kindsDigest, kindsLoosen, kindsSetMessage } from './daemon/kinds.ts';
const [file, record] = process.argv.slice(2);
const fixture = JSON.parse(fs.readFileSync(file, 'utf8'));
const publicKeyPath = path.join(path.dirname(file), 'fake-approver.pub');
fs.writeFileSync(publicKeyPath, fixture.publicKey);
const proofs = createProofVerifier({ publicKeyPath, usedPath: path.join(path.dirname(file), 'used.log') });
for (const vector of fixture.canonical) {
  assert.equal(vector.canonical, canonicalKinds(vector.settings));
  assert.equal(vector.digest, kindsDigest(vector.settings));
}
console.log(`PASS the app builds the broker's signed text and digest for ${fixture.canonical.length} settings`);
// What the app really sent: every kinds.set right after a preview of the same settings; a signature only when it loosens.
const rows = fs.readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => String(row.method).startsWith('kinds.'));
const sets = rows.map((row, index) => ({ row, index })).filter(({ row }) => row.method === 'kinds.set');
assert.equal(sets.length, 3, 'loosen, tighten, refused');
for (const { row, index } of sets) {
  assert.equal(rows[index - 1].method, 'kinds.preview');
  assert.deepEqual(rows[index - 1].params.kinds, row.params.kinds);
}
assert.equal(rows[1].method, 'kinds.preview'); assert.equal(rows[2].method, 'kinds.preview');
console.log('PASS every Save previews first, and a loosening Save without Touch ID sends nothing');
const [loose, tight, refused] = sets.map(({ row }) => row.params);
assert(loose.proof && typeof loose.proof.sig === 'string');
assert.throws(() => proofs.verify(loose.proof, kindsSetMessage({ ...loose.kinds, delete: { mode: 'allow' } }, loose.proof.ts)), /verification failed/);
proofs.verify(loose.proof, kindsSetMessage(loose.kinds, loose.proof.ts));
assert.throws(() => proofs.verify(loose.proof, kindsSetMessage(loose.kinds, loose.proof.ts)), /already used/);
console.log('PASS the loosening kinds.set verifies in the broker verifier; other settings and replay are refused');
assert.equal(tight.proof, undefined);
assert.equal(kindsLoosen(loose.kinds, tight.kinds), false);
console.log('PASS the Save that only takes authority away sent no signature');
proofs.verify(refused.proof, kindsSetMessage(refused.kinds, refused.proof.ts));
const card = fixture.approval;
assert.throws(() => proofs.verify(fixture.always, approvalMessage('grant', card, fixture.always.ts)), /verification failed/);
assert.throws(() => proofs.verify(fixture.always, approvalMessage('grant', { ...card, alwaysKind: { kind: 'script', site: 'https://other.example.test' }, url: 'https://other.example.test/x' }, fixture.always.ts, true)), /verification failed/);
proofs.verify(fixture.always, approvalMessage('grant', card, fixture.always.ts, true));
console.log("PASS the card's Always allow scripts verifies in the broker verifier; once and another site are refused");
console.log('== app kinds interoperability: 5 passed, 0 failed');
NODE
if [[ -n "${GADDI_KINDS_SHOTS:-}" ]]; then ls "$GADDI_KINDS_SHOTS"/settings-default.png "$GADDI_KINDS_SHOTS"/settings-allowed.png "$GADDI_KINDS_SHOTS"/card-script.png "$GADDI_KINDS_SHOTS"/card-payment.png; fi

# name § file § text that occurs exactly once § replacement § the check that must fail first (⏎ stands for a newline)
MUTATIONS=(
  'SORT§Protocol.swift§return lines.sorted { Array($0.utf16).lexicographicallyPrecedes(Array($1.utf16)) }.joined(separator: "\n")§return lines.joined(separator: "\n")§the signed text lists allowed switches and their own sites, sorted, and leaves the remembered upload sites out'
  'PREVIEW_MATCH§Protocol.swift§guard preview.canonical == draft.canonical, preview.digest == draft.digest else {§guard true else {§a preview naming other settings is refused before Touch ID signs'
  'UNSIGNED§Protocol.swift§        if preview.loosens {⏎            guard let sign else§        if preview.loosens, sign != nil {⏎            guard let sign else§a loosening save without Touch ID is refused before sending'
  'TIGHTEN_SIGNED§Protocol.swift§        if preview.loosens {⏎            guard let sign else§        if preview.loosens || sign != nil {⏎            guard let sign else§a Save that only takes authority away sends no signature'
  'REMEMBER_KIND§Protocol.swift§return "\(message)|remember-kind|\(always.kind)|\(always.site)"§return "\(message)|remember|\(always.site)"§Always allow <kind> signs remember-kind with the kind and the exact site'
  'OFFER§Protocol.swift§var alwaysAllow: AlwaysKind? { canRemember ? nil : alwaysKind }§var alwaysAllow: AlwaysKind? { nil }§a script card offers Allow once and Always allow scripts on its site'
  'AT_STAKE§Protocol.swift§atStake = text(object["atStake"])§atStake = nil§a payment card shows its at-stake line under where it happens'
  'EVENT§Protocol.swift§"zones.changed", "kinds.changed",§"zones.changed",§kinds.changed updates the settings the pane shows'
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
  compile "$STATE/mutant-$name" "$STATE/mutant-$name/kinds"
  start_fake
  code=0
  "$STATE/mutant-$name/kinds" "$STATE/mutant-$name" "$REPO/app/Fonts" "$STATE/mutant-$name/vectors.json" > "$STATE/mutant-$name.log" 2>&1 || code=$?
  cleanup
  if [[ "$code" -eq 0 ]] || ! grep -Fq "FAIL $expect" "$STATE/mutant-$name.log"; then
    tail -n 5 "$STATE/mutant-$name.log"
    echo "FAIL app kinds $name: the check \"$expect\" must fail, and fail first (exit $code)"; exit 1
  fi
  FALSIFIED=$((FALSIFIED + 1))
  echo "FALSIFIED app kinds $name: \"$expect\" failed"
done
echo "== app kinds falsification: $FALSIFIED falsified, 0 survived"
