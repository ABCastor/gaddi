import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadPolicy, checkEval, checkNavigation, checkClick, checkPress, checkType } from '../../daemon/policy.ts';

const root = path.resolve('tests/.state');
fs.mkdirSync(root, { recursive: true });
const home = fs.mkdtempSync(path.join(root, 'policy-'));
const overlay = path.join(home, 'policy.json');
const socket = path.join(process.env.GADDI_TEST_SOCKET_DIR || '/tmp', `gaddi-policy-${process.pid}.sock`);
let count = 0;
const pass = (name: string) => { count++; console.log(`PASS ${name}`); };
const write = (value: unknown) => fs.writeFileSync(overlay, JSON.stringify(value));
const expressions = ['API.LMSSetValue("x", "y")', 'API.LMSCommit()'];
const password = "document.querySelector('[type=password]').value";
try {
  const base = loadPolicy({ overlay, off: false });
  assert.deepEqual(base.browser, { window: 'own', show: 'attention' }, 'ASSERT_BROWSER_POLICY_DEFAULT');
  assert.equal(base.sources.length, 1);
  for (const expression of expressions) assert.equal(checkEval(base, expression).outcome, 'allow');
  assert.equal(checkEval(base, password).outcome, 'deny');
  pass('absent-overlay-uses-defaults');
  write({ browser: { window: 'shared' } });
  assert.deepEqual(loadPolicy({ overlay, off: false }).browser, { window: 'shared', show: 'attention' }, 'ASSERT_BROWSER_POLICY_MERGE');
  write({ browser: { show: 'front' } });
  assert.deepEqual(loadPolicy({ overlay, off: false }).browser, { window: 'own', show: 'front' }, 'ASSERT_BROWSER_POLICY_MERGE');
  write({ browser: { profile: 'Alex' } });
  assert.deepEqual(loadPolicy({ overlay, off: false }).browser, { window: 'own', show: 'attention', profile: 'Alex' }, 'ASSERT_BROWSER_POLICY_MERGE');
  write({ browser: { profile: 'Profile 2' } });
  assert.deepEqual(loadPolicy({ overlay, off: false }).browser, { window: 'own', show: 'attention', profile: 'Profile 2' }, 'ASSERT_BROWSER_POLICY_MERGE');
  for (const browser of [null, 'own', { window: 'front' }, { show: 'shared' }, { window: true }, { show: 1 }, { mode: 'own' },
    { profile: '' }, { profile: '   ' }, { profile: ' Default' }, { profile: 7 }, { profile: null }, { profile: '../Default' }, { profile: 'a/b' }, { profile: '-flag' }]) {
    write({ browser });
    assert.throws(() => loadPolicy({ overlay, off: false }), /Invalid policy overlay/, 'ASSERT_BROWSER_POLICY_INVALID');
  }
  pass('browser-policy-defaults-merge-and-reject-invalid-options');

  fs.copyFileSync('tests/fixtures/eval-overlay.json', overlay);
  const policy = loadPolicy({ overlay, off: false });
  assert.equal(policy.sources.at(-1), overlay);
  for (const expression of expressions) assert.equal(checkEval(policy, expression).outcome, 'deny');
  assert.equal(checkEval(policy, 'API.LMSGetValue("x")').outcome, 'allow');
  assert.equal(checkEval(policy, password).outcome, 'deny');
  assert.equal(checkNavigation(policy, 'https://example.test/checkout').outcome, 'hold');
  assert.equal(checkClick(policy, 'mail.google.com', 'Send').outcome, 'deny');
  assert.equal(checkPress(policy, 'mail.google.com', 'Meta+Enter').outcome, 'hold');
  assert.equal(checkType(policy, { tag: 'input', type: 'password' }).outcome, 'deny');
  assert.equal(checkType(policy, { tag: 'input', autocomplete: 'current-password' }).outcome, 'deny');
  pass('overlay-adds-expression-denies-and-preserves-default-gates');

  // Italian 'Ordina' on its own is a sort button ('Ordina per: Ora di partenza'), not an order.
  // Real orders still hold. Results-sort controls do not place orders.
  const italo = 'Ritorno Ordina per: Ora di partenza Filtra per orario: Mostra tutti Ordina Filtra';
  assert.equal(checkClick(base, 'biglietti.italotreno.com', italo).outcome, 'allow', 'ASSERT_SORT_NOT_ORDER');
  assert.equal(checkClick(base, 'biglietti.italotreno.com', 'Ordina').outcome, 'allow', 'ASSERT_SORT_NOT_ORDER');
  for (const label of ['Ordina ora', 'Conferma ordine', 'Invia ordine', 'Acquista', 'Procedi al pagamento'])
    assert.equal(checkClick(base, 'shop.example.it', label).outcome, 'hold', `ASSERT_ORDER_HELD ${label}`);
  pass('sort-buttons-allowed-real-orders-held');

  write({ hold: { verbs: ['submit record'] }, approvals: { ttl_minutes: 2 }, deny: { eval_patterns: [] } });
  const merged = loadPolicy({ overlay, off: false });
  assert.deepEqual(merged.hold.verbs, ['submit record']);
  assert.deepEqual(merged.hold.url_patterns, base.hold.url_patterns);
  assert.equal(merged.approvals.ttl_minutes, 2);
  assert.equal(checkEval(merged, password).outcome, 'deny');
  pass('partial-objects-merge-arrays-replace-password-patterns-remain');

  const invalid = ['{', 'null', '[]', '{"__proto__":{}}', ...[
    { deny: null }, { deny: { eval_pattern: ['x'] } }, { deny: { eval_patterns: 'x' } },
    { deny: { eval_patterns: [7] } }, { deny: { eval_patterns: ['['] } }, { deny: { type_into: [false] } },
    { deny: { verbs_on_hosts: [{ host: 'example' }] } }, { hold: { keys: [{ keys: ['Enter'] }] } },
    { hold: { url_patterns: ['('] } }, { hold: { keys: [{ url: '[', keys: ['Enter'] }] } },
    { deny: { verbs_on_hosts: [{ host: '[', verbs: ['Send'] }] } }, { hold: { verbs: [null] } },
    { approvals: { ttl_minutes: '10' } }, { approvals: { ttl_minutes: 0 } }, { version: 999 },
    // KIND-SETTINGS: only six kinds have a switch, two modes, sites only where a kind keeps its own list, exact origins.
    { kinds: { money: { mode: 'allow' } } }, { kinds: { custom: { mode: 'allow' } } }, { kinds: { checkout: { mode: 'block' } } },
    { kinds: { upload: { sites: ['https://a.example'] } } }, { kinds: { post: { sites: ['https://a.example/x'] } } },
    { kinds: { delete: { sites: ['https://a.example', 'https://a.example'] } } }, { kinds: { script: { mode: 'allow', when: 'always' } } },
  ].map(value => JSON.stringify(value))];
  for (const body of invalid) {
    fs.writeFileSync(overlay, body);
    assert.throws(() => loadPolicy({ overlay, off: false }), /Invalid policy overlay/);
    // Start the actual broker: invalid user policy must fail before binding any socket,
    // even with the test-only gate bypass set. No live service or browser is involved.
    const child = spawnSync(process.execPath, ['daemon/daemon.ts'], {
      encoding: 'utf8', timeout: 5000,
      env: { ...process.env, GADDI_HOME: home, GADDI_SOCKET: socket, GADDI_POLICY_OFF: '1' },
    });
    assert.ifError(child.error);
    assert.equal(child.status, 1, child.stderr);
    assert.ok(child.stderr.includes(`Invalid policy overlay ${overlay}:`), child.stderr);
    assert.equal(fs.existsSync(socket), false);
  }
  pass(`${invalid.length}-invalid-overlays-stop-broker-startup-with-clear-errors`);
  // KIND-SETTINGS invariant 3: a hand edit that allows a kind on a refused host stops the broker too.
  write({ kinds: { delete: { sites: ['https://mail.google.com'] } } });
  const refused = spawnSync(process.execPath, ['daemon/daemon.ts'], { encoding: 'utf8', timeout: 5000,
    env: { ...process.env, GADDI_HOME: home, GADDI_SOCKET: socket } });
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /policy\.kinds: a site on a refused host/, 'ASSERT_KIND_OVERLAY_FLOOR');
  assert.equal(fs.existsSync(socket), false);
  pass('a-kind-site-on-a-refused-host-stops-broker-startup');

  fs.unlinkSync(overlay);
  fs.symlinkSync(path.join(home, 'missing-policy'), overlay);
  assert.throws(() => loadPolicy({ overlay, off: false }), /Invalid policy overlay.*ENOENT/);
  fs.unlinkSync(overlay);
  fs.mkdirSync(overlay);
  assert.throws(() => loadPolicy({ overlay, off: false }), /Invalid policy overlay/);
  pass('unreadable-overlay-paths-fail-closed');
  console.log(`== policy overlay: ${count} passed, 0 failed`);
} finally {
  fs.rmSync(home, { recursive: true, force: true }); // This suite's scratch state only.
}
