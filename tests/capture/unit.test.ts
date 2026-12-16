import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureRequest, shapeOf, receiptFacts, clipboard } from '../../daemon/capture.ts';
import { saveSecret, vaultTitles, OpFailure } from '../../daemon/signin.ts';

// SECRET-CAPTURE unit checks: request validation (vault list, fields), shape matching, receipts that never carry the
// value, op receiving the value on stdin only, and the clipboard helpers. A fake op; no vault, account or Chrome.
const VAULT = 'aaaaaaaaaaaaaaaaaaaaaaaaaa', OTHER = 'bbbbbbbbbbbbbbbbbbbbbbbbbb';
let passed = 0;
const pass = (label: string) => { passed++; console.log(`PASS ${label}`); };

// Requests.
assert.deepEqual(captureRequest({ item: ' Example token ' }, [VAULT]), { item: 'Example token', field: 'credential', vault: VAULT, clipboard: false });
assert.deepEqual(captureRequest({ item: 'T', field: 'api key', nth: 3, clipboard: true, pattern: '[A-Za-z0-9_-]{40}' }, [VAULT]),
  { item: 'T', field: 'api key', vault: VAULT, pattern: '[A-Za-z0-9_-]{40}', nth: 3, clipboard: true });
assert.throws(() => captureRequest({ item: 'T', vault: OTHER }, [VAULT]), /only to the vaults the owner listed/, 'ASSERT_VAULT_REFUSED');
assert.throws(() => captureRequest({ item: 'T' }, []), /No 1Password vault is open to captures/, 'ASSERT_NO_VAULTS_REFUSED');
assert.throws(() => captureRequest({ item: 'T', vault: 'Automation' }, [VAULT]), /vault ID/);
for (const bad of [null, 'x', { item: '' }, { item: 'T', value: 'leak' }, { item: 'T', nth: 0 }, { item: 'T', nth: 1.5 },
  { item: 'T', field: '' }, { item: 'T', field: 'x/../y' }, { item: 'T', pattern: '(' }, { item: 'T', clipboard: 'yes' }, { item: 'x'.repeat(161) }])
  assert.throws(() => captureRequest(bad, [VAULT]), Error, JSON.stringify(bad));
pass('capture requests: listed vault only, no vaults means refused, malformed options named');

// Shapes: default is one run of 8-4096 non-space characters; a pattern must match the whole value.
const token = crypto.randomBytes(30).toString('base64url');
assert.deepEqual(shapeOf(token), { matched: true, shape: 'default' });
assert.deepEqual(shapeOf('Copy to clipboard'), { matched: false, shape: 'default' });
assert.deepEqual(shapeOf('short'), { matched: false, shape: 'default' });
assert.deepEqual(shapeOf(token, '[A-Za-z0-9_-]{40}'), { matched: true, shape: 'pattern' });
assert.deepEqual(shapeOf('x' + token, '[A-Za-z0-9_-]{40}'), { matched: false, shape: 'pattern' }, 'a pattern matches the whole value');
assert.equal(shapeOf('a'.repeat(5000)).matched, false);
pass('shapes: default and whole-value pattern');

// Receipts: length and 8 hex of SHA-256, never any of the value's characters as such.
const facts = receiptFacts(token);
assert.equal(facts.length, 40);
assert.equal(facts.sha256, crypto.createHash('sha256').update(token).digest('hex').slice(0, 8));
assert.ok(!JSON.stringify(facts).includes(token.slice(0, 6)) && !JSON.stringify(facts).includes(token.slice(-4)), 'receipt carries no fragment of the value');
pass('receipts: length and short hash only');

// op: value on stdin inside the template, never in argv; the stored copy is checked back.
const state = fs.mkdtempSync(path.join(os.tmpdir(), 'gaddi-capture-unit-'));
try {
  const log = path.join(state, 'op.jsonl'), mode = path.join(state, 'mode');
  fs.writeFileSync(path.join(state, 'op'), `#!${process.execPath}
const fs = process.getBuiltinModule('node:fs'); const args = process.argv.slice(2); let input = '';
process.stdin.on('data', c => input += c); process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, input, token: process.env.OP_SERVICE_ACCOUNT_TOKEN }) + '\\n');
  const how = fs.existsSync(${JSON.stringify(mode)}) ? fs.readFileSync(${JSON.stringify(mode)}, 'utf8') : 'ok';
  if (args[1] === 'list') { console.log(JSON.stringify([{ id: 'x', title: 'Existing' }])); return; }
  const item = JSON.parse(input);
  if (how === 'exit') process.exit(1);
  if (how === 'tamper') item.fields[0].value = 'other';
  console.log(JSON.stringify({ id: 'new-id', title: item.title, vault: { id: args[args.indexOf('--vault') + 1] }, fields: item.fields }));
});
`, { mode: 0o700 });
  fs.writeFileSync(path.join(state, 'agent-token'), 'agent-value-from-file\n', { mode: 0o600 });
  process.env.PATH = `${state}:${process.env.PATH}`;
  process.env.GADDI_OP_TOKEN_FILE = path.join(state, 'agent-token');
  process.env.GADDI_OP_HOME = path.join(state, 'op-home');
  assert.deepEqual(await vaultTitles(VAULT), ['Existing']);
  assert.deepEqual(await saveSecret({ vault: VAULT, title: 'Example token', field: 'credential', value: token, site: 'https://dash.example.test' }), { id: 'new-id' });
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { args: string[]; input: string; token: string });
  const create = calls.at(-1)!;
  assert.ok(!create.args.join(' ').includes(token), 'ASSERT_VALUE_NOT_IN_ARGV');
  assert.deepEqual(create.args, ['item', 'create', '--template', '/dev/stdin', '--vault', VAULT, '--format', 'json']);
  const template = JSON.parse(create.input) as { category: string; title: string; urls: { href: string }[]; fields: { id: string; type: string; value: string }[] };
  assert.equal(template.category, 'API_CREDENTIAL');
  assert.deepEqual(template.fields[0], { id: 'credential', type: 'CONCEALED', label: 'credential', value: token });
  assert.equal(template.urls[0].href, 'https://dash.example.test');
  assert.equal(create.token, 'agent-value-from-file', 'op runs as the agents service account');
  fs.writeFileSync(mode, 'tamper');
  await assert.rejects(saveSecret({ vault: VAULT, title: 'T', field: 'credential', value: token }), (error: unknown) =>
    error instanceof OpFailure && error.kind === 'save-malformed' && !String(error.message).includes(token), 'a stored copy that differs is not a save');
  fs.writeFileSync(mode, 'exit');
  await assert.rejects(saveSecret({ vault: VAULT, title: 'T', field: 'credential', value: token }), (error: unknown) =>
    error instanceof OpFailure && error.kind === 'save-exit' && !String(error.message).includes(token));
  pass('op save: value on stdin only, service account, checked back, failures carry no value');

  // Clipboard helpers through fakes: read, write, wait for a change.
  const board = path.join(state, 'board');
  fs.writeFileSync(board, 'before');
  fs.writeFileSync(path.join(state, 'paste'), `#!/bin/sh\ncat ${JSON.stringify(board)}\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(state, 'copy'), `#!/bin/sh\ncat > ${JSON.stringify(board)}\n`, { mode: 0o700 });
  process.env.GADDI_CLIPBOARD_READ = path.join(state, 'paste');
  process.env.GADDI_CLIPBOARD_WRITE = path.join(state, 'copy');
  assert.equal(await clipboard.read(), 'before');
  setTimeout(() => fs.writeFileSync(board, token), 300);
  assert.equal(await clipboard.changed('before', 2000), token);
  await clipboard.write('before');
  assert.equal(fs.readFileSync(board, 'utf8'), 'before');
  assert.equal(await clipboard.changed('before', 300), undefined);
  pass('clipboard helpers: read, wait for change, restore');
} finally { fs.rmSync(state, { recursive: true, force: true }); }
console.log(`== capture unit: ${passed} passed, 0 failed`);
