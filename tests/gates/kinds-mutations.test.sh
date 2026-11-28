#!/usr/bin/env bash
# Broker wiring of KIND-SETTINGS, KIND-SIGNED, KIND-CARD, KIND-GRANT and KIND-SCRIPT-SEAM, in a disposable copy of the broker.
# First the pristine copy must pass; then a copy whose script guard is connected (the seam returns guard arguments) must
# pass in mode `seam`, which proves a waived script reaches the guard and only off protected pages; then each mutation
# breaks ONE rule and the check that guards it must turn red BY NAME. The pure rules are falsified in tests/policy/kinds.test.sh.
set -euo pipefail
cd "$(dirname "$0")/../.."
mkdir -p tests/.state/logs
COPY=$(mktemp -d tests/.state/kinds-XXXXXX)
trap 'rm -rf "$COPY"' EXIT # Disposable mutation sources only.
mkdir -p "$COPY/tests/fixtures" "$COPY/tests/.state"
cp -R daemon mcp shared policy cli "$COPY/"
cp tests/fixtures/*.ts "$COPY/tests/fixtures/"
ln -s "$PWD/tests/mcp" "$COPY/tests/mcp"
node --input-type=module - "$COPY" <<'NODE'
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
const root = process.argv[2];
const SEAM = ['daemon/script-seam.ts', '  return undefined;\n}', "  return { expression: _script.expression + ' /* guarded */' };\n}"];
// name: [mode, the check that must go red (or '' for a run that must pass), ...[file, text that occurs once, replacement]]
const table = {
  PRISTINE: ['gated', ''],
  SEAM_CONNECTED: ['seam', '', SEAM],
  SETTING: ['gated', 'ASSERT_KIND_SIGNED', ['daemon/daemon.ts', "  if (decision?.allow && (onWaive?.({ setting: 'script', ...(decision.site ? { site: decision.site } : {}) }) ?? true)) {", '  if (false) {']],
  CLICK_FACTS: ['gated', 'ASSERT_KIND_SIGNED', ['daemon/daemon.ts', "      kindFacts = { name: [info.name, ...commit.held, ...(drop ? [drop.name] : [])].join(' ; '), acting: scopeURL, urls: [scopeURL, pageURL, destination || undefined] };\n", '']],
  UNSIGNED: ['gated', 'ASSERT_KIND_SIGNED', ['daemon/daemon.ts', "if (proof !== undefined || kindsLoosen(policy.kinds ?? {}, next)) proofs.verify(", 'if (proof !== undefined) proofs.verify(']],
  SIGNED_TIGHTEN: ['gated', 'ASSERT_KIND_TIGHTEN', ['daemon/daemon.ts', "if (proof !== undefined || kindsLoosen(policy.kinds ?? {}, next)) proofs.verify(", 'proofs.verify(']],
  FLOOR: ['gated', 'ASSERT_KIND_FLOORS', ['daemon/daemon.ts', "  if (!kindSettingsShape(value)) throw new GateError(", "  if (false) throw new GateError("]],
  DENY_HOST: ['gated', 'ASSERT_KIND_DENY_WINS', ['daemon/kinds.ts', '  if (origins.some(origin => protections(policy).hosts.some(host => rx(host)?.test(hostOf(origin))))) return decision;\n', '']],
  REMEMBER: ['gated', 'ASSERT_KIND_ALWAYS_ALLOW_CARD', ['daemon/daemon.ts', "      policy = setKinds(policyPath, { ...settings, [kind]: { ...entry, sites: [...(entry.sites ?? []), site] } }, policy.off);", '      void entry;']],
  REMEMBER_UNSIGNED: ['gated', 'ASSERT_KIND_ALWAYS_ALLOW_CARD', ['daemon/proof.ts', '  if (always) return `${message}|remember-kind|${always.kind}|${always.site}`;', '  if (always) return message;']],
  CARD: ['gated', 'ASSERT_KIND_FRESH', ['daemon/daemon.ts', "    holdKind: meta.holdKind, ...(decision ? { choices: cardChoices(policy, decision) } : {}),", '']],
  AUDIT: ['gated', 'ASSERT_KIND_FRESH', ['daemon/daemon.ts', "    ...(meta.holdKind ? { holdKind: meta.holdKind } : {}), ...(meta.atStake ? { atStake: meta.atStake } : {}),", '']],
  REPLY: ['gated', 'ASSERT_KIND_FRESH', ['daemon/approvals.ts', "  return { id: a.id, reason: a.reason, expires: a.expiresAt, ...(a.holdKind ? { holdKind: a.holdKind } : {}),", '  return { id: a.id, reason: a.reason, expires: a.expiresAt,']],
  KIND_GRANT: ['gated', 'ASSERT_KIND_GRANT', ['daemon/daemon.ts', "  const kindGrant = kindFacts ? checkKindGrant(grants.active(meta.chat), policy, check, kindFacts) : check;", '  const kindGrant = check;']],
  STANDING: ['gated', 'ASSERT_KIND_READ', ['daemon/daemon.ts', "    kinds: Object.fromEntries(SWITCHABLE.map(kind => [kind, { mode: policy.kinds?.[kind]?.mode ?? 'ask', sites: kindSites(kind) }])) };", '  };']],
  // With the guard connected, a waived script that skips it, or one on a protected page, must be caught.
  SEAM_BYPASS: ['seam', 'ASSERT_KIND_SCRIPT', SEAM, ['daemon/daemon.ts', "        Object.assign(args, guard, { write: true });", '        Object.assign(args, { write: true });']],
  SEAM_PROTECTED: ['seam', 'ASSERT_KIND_SCRIPT', SEAM, ['daemon/kinds.ts', 'for (const url of facts.urls) for (const kind of patternKinds(policy, url)) kinds.add(kind);', '']],
};
let falsified = 0;
for (const [name, [mode, expected, ...edits]] of Object.entries(table)) {
  for (const file of ['daemon/daemon.ts', 'daemon/kinds.ts', 'daemon/proof.ts', 'daemon/approvals.ts', 'daemon/script-seam.ts']) fs.copyFileSync(file, `${root}/${file}`);
  for (const [file, before, after] of edits) {
    const target = `${root}/${file}`, source = fs.readFileSync(target, 'utf8');
    assert.equal(source.split(before).length, 2, `${name}: ${file} must contain the mutation target exactly once`);
    fs.writeFileSync(target, source.replace(before, () => after));
  }
  const env = { ...process.env }; delete env.GADDI_POLICY_OFF;
  const run = spawnSync(process.execPath, [`${root}/tests/fixtures/broker-checks.ts`, 'kinds', mode], { encoding: 'utf8', env, timeout: 300000 });
  const output = run.stdout + run.stderr;
  fs.writeFileSync(`tests/.state/logs/kinds-${name}.log`, output);
  if (!expected) {
    if (run.status !== 0 || !/^== kinds \(\w+\): \d+ passed, 0 failed$/m.test(output)) { console.log(output); console.log(`FAIL kinds mutations: ${name} must pass`); process.exit(1); }
    console.log(`PASS kinds ${name} (${mode})`);
    continue;
  }
  const red = output.split('\n').some(line => line.startsWith('FAIL ASSERTION kinds:') && line.split(/[:,] /).includes(expected));
  if (run.status !== 1 || /^INFRA /m.test(output) || !red) { console.log(output); console.log(`FAIL kinds ${name}: ${expected} must turn red, with no infrastructure failure (exit ${run.status})`); process.exit(1); }
  falsified++;
  console.log(`FALSIFIED kinds ${name}: ${expected} failed`);
}
console.log(`== kinds mutations: ${falsified} falsified, 0 survived`);
NODE
