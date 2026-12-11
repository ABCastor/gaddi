// Synthetic tests only: temp dirs, a fake broker socket, localhost TLS, a disposable headless Chrome with a
// virtual authenticator. No tailnet traffic, no live Gaddi socket, no real passkey, no owner Chrome profile.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { createRequire } from 'node:module';
import { validateConfig, isTailnetIP } from '../src/config.mjs';
import { whoisIdentifier } from '../src/identity.mjs';
import { brokerClient } from '../src/broker.mjs';
import { createHandler, SECURITY_HEADERS } from '../src/server.mjs';
import { fakeBroker } from './fake-broker.mjs';

const here = path.dirname(new URL(import.meta.url).pathname);
const OUT = path.join(here, 'out'); fs.mkdirSync(OUT, { recursive: true });
const results = [];
const check = async (name, fn) => { try { await fn(); results.push(['PASS', name]); } catch (e) { results.push(['FAIL', name, e.message.split('\n').slice(0, 4).join(' | ')]); } };

// ---------------------------------------------------------------- unit: config
const good = { origin: 'https://mac.tail1234.ts.net:8447', nodeID: 'nAbCdEf123', listen: ['100.101.102.103', 'fd7a:115c:a1e0::1'], certFile: '/x/c.crt', keyFile: '/x/c.key' };
await check('config accepts exact tailnet origin + node + tailnet listen', () => { assert.equal(validateConfig(good).port, 8447); });
await check('config refuses http, path, 443, non-ts.net, missing port, bad node, public/loopback/any listen', () => {
  for (const bad of [{ origin: 'http://mac.tail1234.ts.net:8447' }, { origin: 'https://mac.tail1234.ts.net:8447/x' }, { origin: 'https://mac.tail1234.ts.net:443' },
    { origin: 'https://mac.tail1234.ts.net' }, { origin: 'https://evil.example:8447' }, { nodeID: 'phone' }, { nodeID: undefined },
    { listen: ['0.0.0.0'] }, { listen: ['127.0.0.1'] }, { listen: ['192.168.1.5'] }, { listen: ['::'] }, { listen: [] }, { certFile: 'rel.crt' }])
    assert.throws(() => validateConfig({ ...good, ...bad }), undefined, JSON.stringify(bad));
});
await check('tailnet ranges', () => { assert(isTailnetIP('100.64.0.1') && isTailnetIP('100.127.255.255') && isTailnetIP('fd7a:115c:a1e0::5'));
  assert(!isTailnetIP('100.128.0.1') && !isTailnetIP('127.0.0.1') && !isTailnetIP('::1') && !isTailnetIP('10.0.0.1')); });

// ---------------------------------------------------------------- unit: identity (whois)
const sock = ip => ({ remoteAddress: ip });
const phone = { Node: { StableID: 'nPHONE1', MachineAuthorized: true, KeyExpiry: new Date(Date.now() + 864e5).toISOString(), Addresses: ['100.70.0.9/32'] } };
await check('identity: only the configured, authorized, unexpired node at its own address', async () => {
  let calls = 0; const answers = { '100.70.0.9': phone, '100.70.0.10': { Node: { ...phone.Node, StableID: 'nOTHER', Addresses: ['100.70.0.10/32'] } },
    '100.70.0.11': { Node: { ...phone.Node, Addresses: ['100.70.0.11/32'], MachineAuthorized: false } },
    '100.70.0.12': { Node: { ...phone.Node, Addresses: ['100.70.0.12/32'], KeyExpiry: '2020-01-01T00:00:00Z' } },
    '100.70.0.13': { Node: { ...phone.Node } } };
  const id = whoisIdentifier({ nodeID: 'nPHONE1', selfIPs: ['100.70.0.1'], runWhois: async ip => { calls++; if (!answers[ip]) throw new Error('x'); return answers[ip]; } });
  assert.deepEqual(await id(sock('100.70.0.9')), { ok: true });
  assert.deepEqual(await id(sock('::ffff:100.70.0.9')), { ok: true });
  assert.equal((await id(sock('100.70.0.10'))).reason, 'other-node');
  assert.equal((await id(sock('100.70.0.11'))).reason, 'unauthorized-node');
  assert.equal((await id(sock('100.70.0.12'))).reason, 'key-expired');
  assert.equal((await id(sock('100.70.0.13'))).reason, 'address-mismatch');
  assert.equal((await id(sock('100.70.0.1'))).reason, 'self');
  assert.equal((await id(sock('127.0.0.1'))).reason, 'not-tailnet');
  assert.equal((await id(sock('::1'))).reason, 'not-tailnet');
  assert.equal((await id(sock('100.70.0.99'))).reason, 'whois-failed');
  const before = calls; await id(sock('100.70.0.9')); assert.equal(calls, before, 'positive result cached');
});

await check('whois without legacy auth flag requires corroborating live owner network map', async () => {
  const ip='100.70.0.9', nodeID='nPHONE1', user=10;
  const n={StableID:nodeID,User:user,Addresses:[ip+'/32'],KeyExpiry:new Date(Date.now()+60000).toISOString()};
  const peer={ID:nodeID,UserID:user,InNetworkMap:true,OS:'iOS',TailscaleIPs:[ip]};
  async function allowed(p) {const f=whoisIdentifier({nodeID,runWhois:async()=>({Node:n}),runStatus:async()=>({BackendState:'Running',Self:{UserID:user},Peer:{key:p}})});return (await f({remoteAddress:ip})).ok;}
  assert(await allowed(peer));for(const delta of [{UserID:11},{InNetworkMap:false},{Expired:true},{OS:'macOS'},{TailscaleIPs:[]}])assert.equal(await allowed({...peer,...delta}),false);
});

// ---------------------------------------------------------------- fixtures: TLS + JPEG
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-test-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=localhost',
  '-addext', 'subjectAltName=DNS:localhost', '-keyout', path.join(tmp, 'k.pem'), '-out', path.join(tmp, 'c.pem')], { stdio: 'ignore' });
const certPem = fs.readFileSync(path.join(tmp, 'c.pem')), keyPem = fs.readFileSync(path.join(tmp, 'k.pem'));
const spki = createHash('sha256').update(new X509Certificate(certPem).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: [`--ignore-certificate-errors-spki-list=${spki}`] });
let jpeg, box;
{ const p = await browser.newPage({ viewport: { width: 390, height: 300 }, deviceScaleFactor: 2 });
  await p.setContent(`<body style="font:17px -apple-system,system-ui;margin:20px;background:#fff;color:#152924"><b>accounts.example · Verify</b><p>Sample page, nothing is sent.</p><button style="background:#21584b;color:#fff;padding:10px 14px;border:0;border-radius:6px;font-size:16px">Email me a verification code</button></body>`);
  const bb = await p.getByRole('button').boundingBox();
  jpeg = (await p.screenshot({ type: 'jpeg', quality: 80 })).toString('base64');
  box = { x: bb.x * 2, y: bb.y * 2, width: bb.width * 2, height: bb.height * 2 }; await p.close(); }

// ---------------------------------------------------------------- gateway + fake broker
const socketPath = path.join(tmp, 'gaddi.sock');
const T = n => Date.now() + n;
const ctx = { chat: 'PIB · verify GitHub email', project: 'pib' };
const fixtures = {
  'a1b2c3d4e5f60718': () => ({ kind: 'click', detail: 'Click “Email me a verification code”', url: 'https://accounts.example/settings/emails?verify=1',
    reason: 'GitHub asks for a code before it will let me change the email address.', atStake: 'Asks the site to send one email to your address. It does not create a token or change the account.',
    context: ctx, expiresAt: T(10 * 60000), box, jpeg }),
  'b1b2c3d4e5f60718': () => ({ kind: 'click', detail: 'Click “Delete repository”', url: 'https://code.example/org/repo/settings', reason: 'Cleanup', atStake: 'Deletes the repository.', context: ctx, expiresAt: T(10 * 60000), box }),
  'c1b2c3d4e5f60718': () => ({ kind: 'upload', detail: 'Upload report.pdf (220 KB)', url: 'https://docs.example/new', reason: 'You asked me to file the report.', atStake: 'The file becomes visible to the document\'s readers.', context: 'Codex · quarterly report', expiresAt: T(10 * 60000) }),
  'd1b2c3d4e5f60718': () => ({ kind: 'click', detail: 'Click “Send”', url: 'https://mail.example/', reason: 'Reply', atStake: 'Sends one email.', context: ctx, expiresAt: T(4000), box, jpeg }),
  'e1b2c3d4e5f60718': () => ({ kind: 'click', detail: 'Click “Pay”', url: 'https://shop.example/', reason: 'r', atStake: 's', context: ctx, expiresAt: T(600000), box: { x: 5000, y: 5000, width: 10, height: 10 }, jpeg }),
};
let allow = true; const logs = [];
const server = https.createServer({ cert: certPem, key: keyPem });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port, origin = `https://localhost:${port}`;
const handler = createHandler({ config: { origin, host: 'localhost', port }, identify: async s => allow ? { ok: true } : { ok: false, reason: 'other-node' },
  broker: brokerClient(socketPath), log: l => logs.push(l) });
server.on('request', handler);
const fb = await fakeBroker({ socket: socketPath, origin, rpId: 'localhost', fixtures });

const req = (p, { method = 'GET', headers = {}, body, servername = 'localhost' } = {}) => new Promise((resolve, reject) => {
  const h = Object.fromEntries(Object.entries({ host: `localhost:${port}`, ...headers }).filter(([, v]) => v !== undefined));
  const r = https.request({ host: '127.0.0.1', port, path: p, method, servername, ca: certPem, checkServerIdentity: () => undefined, headers: h }, res => {
    let d = ''; res.on('data', c => d += c); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d })); });
  r.on('error', reject); if (body !== undefined) r.write(body); r.end();
});
const post = (p, obj, headers = {}) => req(p, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...headers }, body: JSON.stringify(obj) });

await check('HTTP: security headers on every response (CSP, no-store, no-referrer)', async () => {
  for (const p of ['/r/a1b2c3d4e5f60718', '/app.js', '/nope']) { const r = await req(p);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) assert.equal(r.headers[k.toLowerCase()], v, `${p} ${k}`); }
});
await check('HTTP: wrong Host or wrong SNI -> 421 before anything else', async () => {
  assert.equal((await req('/r/a1b2c3d4e5f60718', { headers: { host: 'evil.example' } })).status, 421);
  assert.equal((await req('/r/a1b2c3d4e5f60718', { headers: { host: `localhost:${port + 1}` } })).status, 421);
  assert.equal((await req('/r/a1b2c3d4e5f60718', { servername: 'other.localhost' })).status, 421);
});
await check('HTTP: another node gets 403 everywhere and the broker is never called; spoofed identity headers change nothing', async () => {
  allow = false; const n = fb.st.log.length;
  for (const p of ['/r/a1b2c3d4e5f60718', '/enroll', '/app.js']) assert.equal((await req(p, { headers: { 'x-forwarded-for': '100.70.0.9', 'tailscale-user-login': 'owner@example.com' } })).status, 403);
  const r = await post('/api/review/options', { id: 'a1b2c3d4e5f60718' }, { 'x-forwarded-for': '100.70.0.9', forwarded: 'for=100.70.0.9' });
  assert.equal(r.status, 403); assert(!r.body.includes('a1b2'));
  assert.equal(fb.st.log.length, n); allow = true;
});
await check('HTTP: no generic tunnel — unknown API names, GET on API, bad ids/verbs, query strings refused', async () => {
  assert.equal((await post('/api/phone.decision.finish', {})).status, 404);
  assert.equal((await post('/api/review/../status', {})).status, 400);
  assert.equal((await req('/api/status')).status, 405);
  assert.equal((await post('/api/review/options', { id: 'A1B2C3D4E5F60718' })).status, 400);
  assert.equal((await post('/api/review/options', { id: 'a1b2c3d4e5f6071' })).status, 400);
  assert.equal((await post('/api/decision/options', { id: 'a1b2c3d4e5f60718', review: 'f'.repeat(64), verb: 'always' })).status, 400);
  assert.equal((await req('/r/a1b2c3d4e5f60718?x=1')).status, 400);
  assert.equal((await req('/r/a1b2c3d4e5f6071g')).status, 404);
});
await check('HTTP: cross-origin / cross-site / non-JSON / oversized POSTs refused', async () => {
  assert.equal((await post('/api/status', {}, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await post('/api/status', {}, { origin: undefined })).status, 403);
  assert.equal((await post('/api/status', {}, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await post('/api/status', {}, { 'content-type': 'text/plain' })).status, 415);
  const big = await post('/api/status', { pad: 'x'.repeat(70000) }).catch(e => ({ status: 'reset' }));
  assert(big.status === 413 || big.status === 'reset', String(big.status));
});
await check('HTTP: broker receives only contract fields, extra fields dropped', async () => {
  fb.st.log.length = 0;
  await post('/api/review/options', { id: 'a1b2c3d4e5f60718', method: 'phone.decision.finish', extra: 1 });
  assert.deepEqual(fb.st.log, [{ method: 'phone.review.options', keys: ['id'] }]);
});
await check('HTTP: logs carry route/status only, never ids', async () => { assert(logs.length && !JSON.stringify(logs).includes('a1b2c3d4')); });

// ---------------------------------------------------------------- browser journeys (390x844, virtual authenticator)
const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 })).newPage();
const cspErrors = []; page.on('console', m => { if (/Content Security Policy|Refused to/i.test(m.text())) cspErrors.push(m.text()); });
const apiSeen = []; page.on('request', r => { if (r.url().includes('/api/')) apiSeen.push(new URL(r.url()).pathname); });
const cdp = await page.context().newCDPSession(page);
await cdp.send('WebAuthn.enable');
await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
const shot = name => page.screenshot({ path: path.join(OUT, name + '.png'), fullPage: false });

await check('enroll: passkey created, full comparison digest shown and equal to the broker\'s', async () => {
  fb.st.status.enabled = false; // as the real broker: nothing is enabled until the Mac signs
  await page.goto(origin + '/enroll'); await shot('1-enroll');
  await page.getByRole('button', { name: 'Create passkey' }).click();
  await page.getByText('Now check the Mac').waitFor();
  const shown = (await page.locator('.code span').allTextContents()).join('');
  assert.equal(shown, fb.st.comparison); assert.equal(shown.length, 64); await shot('2-enroll-code');
  fb.st.status.enabled = true;
});
await check('enroll: already paired (e.g. on an added iPad) -> no second passkey offered, actionable message', async () => {
  const n = fb.st.log.filter(l => l.method === 'phone.register.options').length;
  await page.goto(origin + '/enroll'); await page.getByText('Already paired').waitFor();
  await page.getByText('let the passkey sync').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Create passkey' }).count(), 0);
  assert.equal(fb.st.log.filter(l => l.method === 'phone.register.options').length, n); await shot('2b-enroll-already-paired');
});
await check('review: before unlock nothing about the request is fetched or shown', async () => {
  apiSeen.length = 0; await page.goto(origin + '/r/a1b2c3d4e5f60718');
  await page.getByRole('button', { name: 'Unlock with passkey' }).waitFor();
  const text = await page.locator('body').innerText();
  assert(!/Email me|accounts\.example|GitHub/.test(text)); assert.deepEqual(apiSeen, ['/api/status']);
  assert.equal(await page.locator('img').count(), 0); await shot('3-locked');
});
await check('review: unlock shows source, action, site, consequence, marked real screenshot, expiry', async () => {
  await page.getByRole('button', { name: 'Unlock with passkey' }).click();
  await page.locator('h1', { hasText: 'Email me a verification code' }).waitFor();
  const text = await page.locator('body').innerText();
  for (const s of ['PIB · verify GitHub email', 'accounts.example', 'settings/emails?verify=1', 'If you approve', 'Asks the site to send one email', 'The agent says', 'left', 'Approve once', 'Deny'])
    assert(text.includes(s), s);
  await page.locator('.shot .box').waitFor();
  const g = await page.evaluate(() => { const i = document.querySelector('.shot img').getBoundingClientRect(), b = document.querySelector('.shot .box').getBoundingClientRect();
    return { i: [i.x, i.y, i.width], b: [b.x, b.y, b.width, b.height], src: document.querySelector('.shot img').src.slice(0, 5) }; });
  assert.equal(g.src, 'blob:');
  const s = g.i[2] / 780; // screenshot is 780 px wide (2x of 390)
  assert(Math.abs(g.b[0] - (g.i[0] + box.x * s)) < 2 && Math.abs(g.b[2] - box.width * s) < 2, JSON.stringify(g));
  await shot('4-review'); await page.screenshot({ path: path.join(OUT, '4-review-full.png'), fullPage: true });
});
await check('review: approve once -> passkey -> honest receipt (approved, not done), broker records one grant', async () => {
  await page.getByRole('button', { name: 'Approve once' }).click();
  await page.getByRole('heading', { name: 'Approved once' }).waitFor();
  const text = await page.locator('body').innerText();
  assert(/has not done it yet/.test(text) && !/clicked|done it\./i.test(text.replace('has not done it yet', '')));
  assert(text.includes('Gaddi: approved-awaiting-retry'));
  assert.deepEqual(fb.st.decisions, [{ id: 'a1b2c3d4e5f60718', verb: 'grant' }]); await shot('5-approved');
});
await check('review: link reused after the answer -> clean "no longer waiting", no data', async () => {
  await page.goto(origin + '/r/a1b2c3d4e5f60718');
  await page.getByRole('button', { name: 'Unlock with passkey' }).click();
  await page.getByText('no longer waiting').waitFor();
  assert(!(await page.locator('body').innerText()).includes('Email me')); await shot('6-used');
});
await check('review: click without screenshot -> Approve disabled, Deny works once', async () => {
  await page.goto(origin + '/r/b1b2c3d4e5f60718'); await page.getByRole('button', { name: 'Unlock with passkey' }).click();
  await page.getByText('No screenshot came with this request').waitFor();
  assert(await page.getByRole('button', { name: 'Approve once' }).isDisabled()); await shot('7-noshot');
  await page.getByRole('button', { name: 'Deny' }).click(); await page.getByRole('heading', { name: 'Denied' }).waitFor();
  assert.deepEqual(fb.st.decisions.at(-1), { id: 'b1b2c3d4e5f60718', verb: 'deny' });
});
await check('review: non-click without screenshot stays approvable; string context shown', async () => {
  await page.goto(origin + '/r/c1b2c3d4e5f60718'); await page.getByRole('button', { name: 'Unlock with passkey' }).click();
  await page.getByText('Upload report.pdf').waitFor();
  assert(!(await page.getByRole('button', { name: 'Approve once' }).isDisabled()));
  assert((await page.locator('body').innerText()).includes('Codex · quarterly report')); await shot('8-upload');
});
await check('review: mark outside the screenshot -> Approve disabled', async () => {
  await page.goto(origin + '/r/e1b2c3d4e5f60718'); await page.getByRole('button', { name: 'Unlock with passkey' }).click();
  await page.getByText('The mark does not fit').waitFor();
  assert(await page.getByRole('button', { name: 'Approve once' }).isDisabled());
});
await check('review: expiry disables both answers', async () => {
  await page.goto(origin + '/r/d1b2c3d4e5f60718'); await page.getByRole('button', { name: 'Unlock with passkey' }).click();
  await page.getByText('Click “Send”').waitFor(); await page.getByText('Expired', { exact: true }).waitFor({ timeout: 8000 });
  assert(await page.getByRole('button', { name: 'Approve once' }).isDisabled() && await page.getByRole('button', { name: 'Deny' }).isDisabled());
  await shot('9-expired');
});
await check('review: revoked phone -> clear message, nothing shown', async () => {
  fb.st.revoked = true; await page.goto(origin + '/r/c1b2c3d4e5f60718'); await page.getByRole('button', { name: 'Unlock with passkey' }).click();
  await page.getByText('no longer allowed').waitFor(); fb.st.revoked = false; await shot('10-revoked');
});
await check('review: broker down -> clean error', async () => {
  const saved = fb; await saved.close(); await page.goto(origin + '/r/c1b2c3d4e5f60718');
  await page.getByText('not answering').waitFor(); await shot('11-broker-down');
});
await check('no CSP violations in any journey', () => assert.deepEqual(cspErrors, []));
await check('dark mode render', async () => {
  const fb2 = await fakeBroker({ socket: socketPath, origin, rpId: 'localhost', fixtures });
  await page.emulateMedia({ colorScheme: 'dark' });
  // re-enroll on the new fake broker, then open a review
  fb2.st.status.enabled = false;
  await page.goto(origin + '/enroll'); await page.getByRole('button', { name: 'Create passkey' }).click(); await page.getByText('Now check the Mac').waitFor();
  fb2.st.status.enabled = true;
  await page.goto(origin + '/r/a1b2c3d4e5f60718'); await page.getByRole('button', { name: 'Unlock with passkey' }).click();
  await page.locator('.shot .box').waitFor(); await shot('12-review-dark');
  for (const w of [320, 768]) { await page.setViewportSize({ width: w, height: 700 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `horizontal scroll at ${w}`); }
  await shot('13-review-768-dark'); await fb2.close();
});

await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true });
for (const r of results) console.log(r.join('  '));
const failed = results.filter(r => r[0] === 'FAIL').length;
console.log(`${results.length - failed}/${results.length} passed${failed ? `, ${failed} FAILED` : ''}`);
process.exit(failed ? 1 : 0);
