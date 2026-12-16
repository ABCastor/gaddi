import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright-core';
import type { Browser } from 'playwright-core';
import { requireHeadless, watchHeadless } from '../bridge/background.ts';

// SECRET-CAPTURE and SECRET-MASK end to end: production broker + real extension/native host in a DISPOSABLE headless
// Chrome for Testing + a local page that shows a fake API token with six identical "Copy to clipboard" buttons.
// By default op is a fake that records what it was given; GADDI_CAPTURE_LIVE_VAULT=<vault id> uses the real op as the
// agents' service account instead, saves into that vault as "Gaddi capture test", checks the stored value by hash and
// deletes the item. The clipboard is a file behind fake pbpaste/pbcopy (headless Chrome has no system clipboard).
// GADDI_CAPTURE_BREAK=mask (page masking removed) or =vault (vault list ignored) must turn this run red.
const repo = path.resolve(import.meta.dirname, '../..');
fs.mkdirSync(path.join(repo, 'tests/.state'), { recursive: true });
const state = fs.mkdtempSync(path.join(repo, 'tests/.state/capture-'));
const home = path.join(state, 'home'), profile = path.join(state, 'profile'), extension = path.join(state, 'extension');
fs.mkdirSync(home);
const socket = path.join(os.tmpdir(), `gaddi-capture-${process.pid}.sock`);
const live = process.env.GADDI_CAPTURE_LIVE_VAULT;
if (live !== undefined) assert.match(live, /^[a-z0-9]{26}$/, 'GADDI_CAPTURE_LIVE_VAULT must be a vault ID');
const VAULT = live ?? 'aaaaaaaaaaaaaaaaaaaaaaaaaa', OTHER = 'bbbbbbbbbbbbbbbbbbbbbbbbbb';
const TITLE = 'Gaddi capture test';
const breaking = process.env.GADDI_CAPTURE_BREAK;
let token: string;
do token = crypto.randomBytes(30).toString('base64url'); while (!/[0-9]/.test(token) || !/[A-Z]/.test(token) || !/[a-z]/.test(token));
const account = crypto.randomBytes(16).toString('hex');
// Cloudflare's R2 layout: each value sits inside its own Copy button (as its text and title), labels beside it.
const r2id = crypto.randomBytes(16).toString('hex'), r2secret = crypto.randomBytes(32).toString('hex');
const ownButton = (value: string) => `<button class="own" title="${value}" type="button" aria-label="Copy to clipboard"><span>${value}</span><span aria-live="polite"></span></button>`;
const plain = 'plain-secret-' + [...crypto.randomBytes(12)].map(n => 'abcdefghijklmnopqrstuvwxyz'[n % 26]).join('');
const MARK = '[credential hidden: browser_click save:{item} stores it in 1Password]';
let passed = 0;
const pass = (label: string) => { passed++; console.log(`PASS ${label}`); };
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until<T>(fn: () => T | Promise<T>, what: string, ms = 30000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await pause(100);
  }
}
// Every reply the broker gives this test, kept so the leak check reads all of them.
const replies: string[] = [];
type Reply = { result?: Record<string, unknown>; error?: { message: string; code?: string } };
function call(method: string, params: Record<string, unknown> = {}, ms = 60000): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const client = net.connect(socket); let buffer = '';
    const timer = setTimeout(() => { client.destroy(); reject(new Error(`${method} timed out`)); }, ms);
    client.setEncoding('utf8');
    client.on('connect', () => client.write(JSON.stringify({ id: crypto.randomUUID(), method, params: { caller: 'capture-test', ...params } }) + '\n'));
    client.on('error', error => { clearTimeout(timer); reject(error); });
    client.on('data', chunk => {
      buffer += chunk; const end = buffer.indexOf('\n'); if (end < 0) return;
      clearTimeout(timer); client.destroy(); replies.push(buffer.slice(0, end)); resolve(JSON.parse(buffer.slice(0, end)) as Reply);
    });
  });
}
async function ok(method: string, params: Record<string, unknown> = {}) {
  const reply = await call(method, params);
  assert.equal(reply.error, undefined, `${method}: ${reply.error?.message}`);
  return reply.result!;
}

// The page: a token shown once, with six identical copy buttons. Each button copies the value beside it (and, since
// headless Chrome has no system clipboard, tells the fixture server, which writes the fake clipboard file).
const board = path.join(state, 'clipboard');
const page = `<!doctype html><title>API token created</title><main>
<section id="account"><h2>Account details</h2>
  <div class="row"><code>${account}</code><button class="copy" aria-label="Copy to clipboard">⧉</button></div>
  <div class="row"><code>zone-${account.slice(0, 12)}</code><button class="copy" aria-label="Copy to clipboard">⧉</button></div></section>
<section id="created"><h2>Your API token</h2><p>Copy this token to access the API. For security, it will not be shown again.</p>
  <div class="row"><input id="token" readonly value="${token}"><button class="copy" aria-label="Copy to clipboard">⧉</button></div>
  <div class="row"><pre>curl -H "Authorization: Bearer ${token}" https://api.example.test/verify</pre><button class="copy" aria-label="Copy to clipboard">⧉</button></div></section>
<section id="r2"><p>Use these S3-compatible credentials with the R2 API or any S3 client.</p>
  <div><div>Access Key ID</div>${ownButton(r2id)}<div>Secret Access Key</div>${ownButton(r2secret)}</div></section>
<section><h2>Notes</h2><p id="plain">${plain}</p>
  <div class="row"><span>docs/tokens</span><button class="copy" aria-label="Copy to clipboard">⧉</button></div>
  <div class="row"><span>support-ticket-0042</span><button class="copy" aria-label="Copy to clipboard">⧉</button></div></section>
</main><script>
for (const button of document.querySelectorAll('.copy, .own')) button.addEventListener('click', () => {
  const source = button.classList.contains('own') ? button : button.previousElementSibling, text = button.classList.contains('own') ? button.title : source.value ?? source.textContent;
  navigator.clipboard?.writeText(text).catch(() => {});
  fetch('/copied', { method: 'POST', body: text });
});
</script>`;
const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/copied') {
    let body = ''; req.on('data', chunk => { body += chunk; });
    req.on('end', () => { fs.writeFileSync(board, body); res.writeHead(204); res.end(); });
    return;
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(page);
});

let broker: ReturnType<typeof spawn> | undefined, chrome: ReturnType<typeof spawn> | undefined, browser: Browser | undefined;
let guard: ReturnType<typeof watchHeadless> | undefined, diagnostics = '';
const created: string[] = [];
// The real op, as Gaddi runs it: the agents' service-account token from its file, a home of its own, no OP_* inherited.
function liveOp(args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('OP_')));
  const tokenFile = process.env.GADDI_OP_TOKEN_FILE || path.join(os.homedir(), '.config/op/agent-rw-token');
  const opHome = path.join(os.homedir(), '.config/op/isolated-home');
  const binary = ['/opt/homebrew/bin/op', '/usr/local/bin/op'].find(file => fs.existsSync(file)) ?? 'op';
  const result = spawnSync(binary, args, { env: { ...env, HOME: opHome, OP_SERVICE_ACCOUNT_TOKEN: fs.readFileSync(tokenFile, 'utf8').trim() }, encoding: 'utf8', timeout: 20000 });
  return { status: result.status, stdout: result.stdout ?? '' };
}
try {
  const bin = path.join(os.homedir(), 'Library/Application Support/Gaddi/bin');
  const candidates = fs.readdirSync(bin, { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing')).sort();
  const executablePath = process.env.GADDI_CHROME || path.join(bin, candidates.at(-1)!);
  assert.ok(fs.realpathSync(executablePath).startsWith(fs.realpathSync(bin) + path.sep), 'only the test Chrome for Testing');
  fs.cpSync(path.join(repo, 'extension'), extension, { recursive: true });
  const hostName = 'com.abcastor.gaddi.bridge.test';
  const bg = path.join(extension, 'dist/extension/bg.js');
  fs.writeFileSync(bg, fs.readFileSync(bg, 'utf8').replace("const NATIVE_HOST = 'com.abcastor.gaddi.bridge';", `const NATIVE_HOST = '${hostName}';`));
  if (breaking === 'mask') {
    const content = path.join(extension, 'dist/extension/content.js'), source = fs.readFileSync(content, 'utf8');
    const marker = /\/\* SECRET_MASK_TEST_POINT \*\/ sensitiveValues\(\)\.reduce\(/;
    assert.ok(marker.test(source), 'mask mutation point');
    fs.writeFileSync(content, source.replace(marker, '[].reduce('));
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(extension, 'manifest.json'), 'utf8')) as { key: string };
  const id = [...crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32)]
    .map(c => String.fromCharCode(97 + parseInt(c, 16))).join('');
  fs.mkdirSync(path.join(profile, 'NativeMessagingHosts'), { recursive: true });
  fs.writeFileSync(path.join(profile, 'NativeMessagingHosts', `${hostName}.json`), JSON.stringify({
    name: hostName, description: 'Capture test host', type: 'stdio', path: path.join(repo, 'bridge/host.sh'), allowed_origins: [`chrome-extension://${id}/`],
  }));

  // Fakes: op (unless live), the clipboard, and Chrome's launcher/probe (the broker must never reach a real Chrome profile).
  const opLog = path.join(state, 'op.jsonl'), titles = path.join(state, 'titles.json');
  fs.writeFileSync(titles, '[]');
  const env: Record<string, string | undefined> = { ...process.env, GADDI_HOME: home, GADDI_SOCKET: socket,
    GADDI_AUDIT: path.join(home, 'audit.jsonl'), GADDI_STATE: path.join(home, 'state.json'), GADDI_APPROVER_PUB: path.join(home, 'approver.pub'),
    GADDI_APP_LAUNCHER: '/usr/bin/true', GADDI_POLICY_OFF: '0',
    GADDI_CLIPBOARD_READ: path.join(state, 'paste'), GADDI_CLIPBOARD_WRITE: path.join(state, 'copy') };
  fs.writeFileSync(board, 'owner clipboard before');
  fs.writeFileSync(path.join(state, 'paste'), `#!/bin/sh\ncat ${JSON.stringify(board)}\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(state, 'copy'), `#!/bin/sh\ncat > ${JSON.stringify(board)}\n`, { mode: 0o700 });
  if (!live) {
    fs.writeFileSync(path.join(state, 'op'), `#!${process.execPath}
const fs = process.getBuiltinModule('node:fs'); const args = process.argv.slice(2); let input = '';
process.stdin.on('data', c => input += c); process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(opLog)}, JSON.stringify({ args, input }) + '\\n');
  const titles = JSON.parse(fs.readFileSync(${JSON.stringify(titles)}, 'utf8'));
  if (args[1] === 'list') { console.log(JSON.stringify(titles.map((title, i) => ({ id: 'item-' + i, title })))); return; }
  const item = JSON.parse(input); titles.push(item.title); fs.writeFileSync(${JSON.stringify(titles)}, JSON.stringify(titles));
  console.log(JSON.stringify({ id: 'item-' + (titles.length - 1), title: item.title, vault: { id: args[args.indexOf('--vault') + 1] }, fields: item.fields }));
});
`, { mode: 0o700 });
    fs.writeFileSync(path.join(state, 'agent-token'), 'agent-value-from-file\n', { mode: 0o600 });
    Object.assign(env, { PATH: `${state}:${process.env.PATH}`, GADDI_OP_TOKEN_FILE: path.join(state, 'agent-token'), GADDI_OP_HOME: path.join(state, 'op-home'),
      GADDI_OP_FALLBACK_DIRS: '' });
  }
  const pidFile = path.join(state, 'chrome.pid'), probe = path.join(state, 'probe.mjs');
  fs.writeFileSync(probe, `import fs from 'node:fs'; let pid = 0; try { pid = Number(fs.readFileSync(${JSON.stringify(pidFile)}, 'utf8')); } catch {}
try { if (pid > 0) { process.kill(pid, 0); process.exit(0); } } catch {} process.exit(1);
`);
  env.GADDI_CHROME_LAUNCH = JSON.stringify(['/usr/bin/true']);
  env.GADDI_CHROME_PROBE = JSON.stringify([process.execPath, probe]);
  fs.writeFileSync(path.join(home, 'policy.json'), JSON.stringify({ capture: { vaults: [VAULT] } }));
  let entry = path.join(repo, 'daemon/daemon.mjs');
  if (breaking === 'vault') {
    const mutant = path.join(state, 'mutant');
    for (const dir of ['daemon', 'shared', 'policy']) fs.cpSync(path.join(repo, dir), path.join(mutant, dir), { recursive: true });
    fs.writeFileSync(path.join(mutant, 'package.json'), JSON.stringify({ type: 'module' }));
    const file = path.join(mutant, 'daemon/capture.ts'), source = fs.readFileSync(file, 'utf8');
    const marker = "  if (!vaults.includes(vault)) throw new Error(";
    assert.equal(source.split(marker).length, 2, 'vault mutation point');
    fs.writeFileSync(file, source.replace(marker, '  if (false) throw new Error('));
    entry = path.join(mutant, 'daemon/daemon.mjs');
  }
  broker = spawn(process.execPath, [entry], { stdio: ['ignore', 'ignore', 'pipe'], env });
  broker.stderr!.on('data', chunk => { diagnostics += chunk; });
  await until(() => fs.existsSync(socket) || broker!.exitCode !== null, 'broker socket', 10000);
  assert.ok(fs.existsSync(socket), `broker started: ${diagnostics}`);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const args = ['--headless=new', `--user-data-dir=${profile}`, `--load-extension=${extension}`, `--disable-extensions-except=${extension}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--remote-debugging-port=0', 'about:blank'];
  requireHeadless(args);
  guard = watchHeadless(executablePath, [profile]);
  chrome = spawn(executablePath, args, { stdio: 'ignore', env: { ...process.env, GADDI_SOCKET: socket, GADDI_BRIDGE_LOG: path.join(state, 'bridge.log') } });
  fs.writeFileSync(pidFile, String(chrome.pid));
  await until(async () => (await call('bridge.status')).result?.connected === true, 'bridge attach', 30000);
  const port = await until(() => { const file = path.join(profile, 'DevToolsActivePort'); return fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n')[0]; }, 'devtools port');
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { noDefaults: true });

  const opened = await ok('open', { url: site + '/created', group: 'Capture fixture' });
  const tab = opened.id as number;
  assert.ok(Number.isSafeInteger(tab));
  await until(async () => String((await call('look', { tab })).result?.text ?? '').includes('Account details'), 'fixture loaded');

  // 1. Before any capture: look, read's HTML and eval do not carry the token; the account ID and the plain text stay.
  const look = await ok('look', { tab });
  assert.ok(!JSON.stringify(look).includes(token), 'ASSERT_LOOK_MASKED: look carries the token');
  assert.ok(String(look.text).includes(MARK) || String(look.outline).includes(MARK), 'ASSERT_LOOK_MASKED: look says where the credential went');
  if (process.env.GADDI_CAPTURE_DEBUG) console.log('DEBUG', String(look.text).replaceAll(token, '<T>').slice(0, 1500));
  assert.ok(String(look.text).includes(account) && String(look.text).includes(plain),'ASSERT_LOOK_NOT_OVERMASKED: an account ID next to a copy button with no credential words stays');
  assert.ok(!JSON.stringify(look).includes(r2secret) && !JSON.stringify(look).includes(r2id), 'ASSERT_LOOK_MASKED_OWN: a value inside its own Copy button, labelled as a key');
  const html = await ok('html', { tab });
  assert.ok(!String(html.html).includes(r2secret), 'ASSERT_HTML_MASKED_OWN: the title attribute too');
  assert.ok(!String(html.html).includes(token), 'ASSERT_HTML_MASKED');
  const evaluated = await ok('eval', { tab, expression: 'document.querySelector("#token").value + " " + document.querySelector("pre").textContent' });
  assert.ok(!JSON.stringify(evaluated).includes(token), 'ASSERT_EVAL_MASKED');
  pass('before capture: look, html and eval hide the shown token; nearby non-secrets stay readable');

  // 2. A screenshot hides the token while it is drawn and puts it back after (watched from the page itself).
  const pageHandle = browser.contexts().flatMap(context => context.pages()).find(p => p.url().startsWith(site));
  assert.ok(pageHandle, 'fixture page reachable over CDP');
  await pageHandle.evaluate(() => {
    const seen: string[] = (globalThis as unknown as { __seen: string[] }).__seen = [];
    const input = document.querySelector('#token') as HTMLElement;
    new MutationObserver(() => seen.push(input.style.getPropertyValue('visibility') || 'none')).observe(input, { attributes: true, attributeFilter: ['style'] });
  });
  const shot = await ok('screenshot', { tab });
  assert.ok(fs.existsSync(String(shot.path)));
  const seen = await pageHandle.evaluate(() => (globalThis as unknown as { __seen: string[] }).__seen);
  assert.ok(seen.includes('hidden'), `ASSERT_SHOT_MASKED: token input was not hidden during the screenshot (${seen.join(',')})`);
  assert.equal(await pageHandle.evaluate(() => (document.querySelector('#token') as HTMLElement).style.visibility), '', 'ASSERT_SHOT_RESTORED');
  pass('screenshot: token hidden while drawn, restored after');

  // 3. A listed vault only.
  const refused = await call('click', { tab, save: { item: TITLE, nth: 3, vault: OTHER } });
  assert.ok(refused.error && /only to the vaults the owner listed/.test(refused.error.message), `ASSERT_VAULT_REFUSED: ${JSON.stringify(refused)}`);
  pass('a vault the owner did not list is refused before anything is read');

  // 4. "The third of six identical Copy buttons": the token beside it goes to 1Password; the agent gets a receipt.
  const sha = crypto.createHash('sha256').update(token).digest('hex').slice(0, 8);
  const saved = await ok('click', { tab, save: { item: TITLE, nth: 3 } });
  const receipt = saved.capture as Record<string, unknown>;
  assert.deepEqual({ saved: receipt.saved, item: receipt.item, vault: receipt.vault, field: receipt.field, length: receipt.length, sha256: receipt.sha256,
    shape: receipt.shape, matched: receipt.matched, source: receipt.source, masked: receipt.masked },
  { saved: true, item: TITLE, vault: VAULT, field: 'credential', length: token.length, sha256: sha, shape: 'default', matched: true, source: 'element', masked: true }, 'ASSERT_CAPTURE_NTH');
  if (live) created.push(String(receipt.itemId));
  else {
    const create = fs.readFileSync(opLog, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { args: string[]; input: string }).find(row => row.args[1] === 'create')!;
    assert.ok(!create.args.join(' ').includes(token) && create.input.includes(token), 'ASSERT_CAPTURE_STDIN_ONLY');
  }
  pass('nth copy button: token saved, receipt has length and short hash only');

  // The Secret Access Key, read from inside its own Copy button (the sixth on the page).
  const r2 = await ok('click', { tab, save: { item: 'Gaddi capture r2', nth: 6, pattern: '[0-9a-f]{64}' } });
  const r2Receipt = r2.capture as Record<string, unknown>;
  if (live && r2Receipt.itemId) created.push(String(r2Receipt.itemId));
  assert.deepEqual([r2Receipt.saved, r2Receipt.source, r2Receipt.sha256],
    [true, 'element', crypto.createHash('sha256').update(r2secret).digest('hex').slice(0, 8)], 'ASSERT_CAPTURE_OWN');
  pass('a value inside its own Copy button is masked and captured from the page');

  // 5. Same title again: nothing saved, said plainly.
  const again = await ok('click', { tab, save: { item: TITLE, nth: 3 } });
  assert.equal((again.capture as Record<string, unknown>).saved, false, 'ASSERT_TITLE_TAKEN');
  assert.match(String((again.capture as Record<string, unknown>).note), /already exists/, 'ASSERT_TITLE_TAKEN');
  // A pattern the value does not match: nothing saved.
  const mismatch = await ok('click', { tab, save: { item: TITLE + ' (pattern)', nth: 3, pattern: '[0-9]{40}' } });
  assert.deepEqual([(mismatch.capture as Record<string, unknown>).saved, (mismatch.capture as Record<string, unknown>).matched], [false, false], 'ASSERT_PATTERN');
  pass('existing title and pattern mismatch save nothing');

  if (live) {
    // The stored value, read back by the real op as the service account, compared by hash, never printed.
    const read = liveOp(['item', 'get', created[0], '--vault', VAULT, '--fields', 'label=credential', '--reveal']);
    assert.equal(read.status, 0, 'live op read back');
    assert.equal(crypto.createHash('sha256').update(read.stdout.trim()).digest('hex').slice(0, 8), sha, 'ASSERT_LIVE_STORED: 1Password holds exactly the page token');
    assert.equal(liveOp(['item', 'delete', created[0], '--vault', VAULT]).status, 0, 'live test item deleted');
    created.shift();
    pass('live 1Password: "Gaddi capture test" holds the page token (hash match), then deleted');
  } else {
    // 6. A value no heuristic would catch, captured by selector: hidden from look from then on.
    const plainSaved = await ok('click', { tab, selector: '#plain', save: { item: 'Gaddi capture plain' } });
    assert.equal((plainSaved.capture as Record<string, unknown>).saved, true);
    const after = await ok('look', { tab });
    assert.ok(!JSON.stringify(after).includes(plain), 'ASSERT_CAPTURED_MASKED');
    pass('a captured value is hidden from later reads even when nothing marks it as a credential');
  }

  // 7. The copy button through the clipboard: the click runs, the value is saved, the user's clipboard comes back.
  fs.writeFileSync(board, 'owner clipboard before');
  // Live, the first item was deleted above, so the same title is free again; the fake vault still holds it.
  const viaClipboard = await ok('click', { tab, save: { item: live ? TITLE : TITLE + ' (clipboard)', nth: 3, clipboard: true } });
  const clipReceipt = viaClipboard.capture as Record<string, unknown>;
  assert.deepEqual([clipReceipt.saved, clipReceipt.source, clipReceipt.sha256, viaClipboard.clicked], [true, 'clipboard', sha, true], 'ASSERT_CLIPBOARD_CAPTURE');
  assert.equal(fs.readFileSync(board, 'utf8'), 'owner clipboard before', 'ASSERT_CLIPBOARD_RESTORED');
  if (live) {
    const clipId = String(clipReceipt.itemId);
    created.push(clipId);
    const read = liveOp(['item', 'get', clipId, '--vault', VAULT, '--fields', 'label=credential', '--reveal']);
    assert.equal(crypto.createHash('sha256').update(read.stdout.trim()).digest('hex').slice(0, 8), sha, 'ASSERT_LIVE_STORED clipboard');
    assert.equal(liveOp(['item', 'delete', clipId, '--vault', VAULT]).status, 0);
    created.splice(created.indexOf(clipId), 1);
  }
  pass('clipboard path: copy button pressed through the click gates, value saved, clipboard restored');

  // 8. Nothing the broker said, audited or logged carries the token (or the plain value after its capture).
  const audit = fs.readFileSync(path.join(home, 'audit.jsonl'), 'utf8');
  for (const [label, text] of [['replies', replies.join('\n')], ['audit', audit], ['broker log', diagnostics]] as const) {
    assert.ok(!text.includes(token), `ASSERT_NO_LEAK: ${label} carries the token`);
    if (!live) assert.ok(!(label === 'replies' ? replies.slice(replies.findIndex(r => r.includes('Gaddi capture plain'))).join('\n') : text).includes(plain), `ASSERT_NO_LEAK: ${label} carries the captured plain value`);
  }
  const rows = audit.trim().split('\n').map(line => JSON.parse(line) as { method?: string; capture?: { outcome: string } });
  assert.ok(rows.some(row => row.method === 'click' && row.capture?.outcome === 'saved'), 'audit names the capture');
  pass('no reply, audit row or broker log line carries a captured value');
  await ok('close', { tabs: [tab] });
  guard.verify();
  console.log(`== capture browser${live ? ' (live 1Password)' : ''}: ${passed} passed, 0 failed`);
} catch (error) {
  if (diagnostics) console.log(diagnostics.split('\n').filter(line => !line.includes(token)).slice(-20).join('\n'));
  throw error;
} finally {
  for (const item of created) liveOp(['item', 'delete', item, '--vault', VAULT]);
  guard?.stop();
  await browser?.close().catch(() => {});
  if (chrome) { chrome.kill('SIGTERM'); const timer = setTimeout(() => chrome!.kill('SIGKILL'), 5000); await new Promise(resolve => chrome!.once('close', resolve)); clearTimeout(timer); }
  if (broker) { broker.kill('SIGTERM'); await new Promise(resolve => broker!.once('close', resolve)); }
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  fs.rmSync(state, { recursive: true, force: true });
  fs.rmSync(socket, { force: true });
}
