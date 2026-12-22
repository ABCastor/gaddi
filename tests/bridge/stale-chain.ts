import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import { requireHeadless, watchHeadless } from './background.ts';

// STALE-TAB end to end: the real broker, CLI, extension and native host with a disposable headless Chrome. The threshold
// is lowered to 3 newer tabs; nothing else is changed. Never the live broker, profile or socket.
const repo = path.resolve(import.meta.dirname, '../..');
fs.mkdirSync(path.join(repo, 'tests/.state-bridge'), { recursive: true });
const state = fs.mkdtempSync(path.join(repo, 'tests/.state-bridge/chain-'));
const profile = path.join(state, 'profile'), extension = path.join(state, 'extension'), home = path.join(state, 'home');
fs.mkdirSync(home);
const socket = path.join(os.tmpdir(), `gaddi-chain-${process.pid}.sock`), auditFile = path.join(home, 'audit.jsonl');
const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.end(`<!doctype html><title>fixture</title>${req.url?.startsWith('/form') ? '<label>Name <input id="name"></label>' : '<button id="more">More</button>'}`);
});
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const until = async (check: () => unknown, what: string, ms = 20000) => {
  for (const end = Date.now() + ms; Date.now() < end; await pause(100)) if (await check()) return;
  assert.fail(`timed out: ${what}`);
};
const call = (method: string, params: object = {}) => new Promise<any>((resolve, reject) => {
  const conn = net.connect(socket); let text = ''; conn.setEncoding('utf8');
  conn.on('error', reject); conn.on('connect', () => conn.write(JSON.stringify({ id: 1, method, params: { caller: 'chain-test', ...params } }) + '\n'));
  conn.on('data', chunk => { text += chunk; if (text.includes('\n')) { conn.end(); resolve(JSON.parse(text.split('\n')[0])); } });
});
const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath, [path.join(repo, 'cli/gaddi.ts'), ...args, '--json'],
  { env: { ...process.env, GADDI_SOCKET: socket }, encoding: 'utf8' })).stdout).result;
let broker: ReturnType<typeof spawn> | undefined, chromeProcess: ReturnType<typeof spawn> | undefined;
let guard: ReturnType<typeof watchHeadless> | undefined, lifetime: net.Socket | undefined;
try {
  const bin = path.join(os.homedir(), 'Library/Application Support/Gaddi/bin');
  const candidates = fs.existsSync(bin) ? fs.readdirSync(bin, { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing')).sort() : [];
  const executablePath = process.env.GADDI_CHROME || (candidates.length ? path.join(bin, candidates.at(-1)!) : '');
  if (!executablePath) { console.log('SKIP stale chain: Chrome for Testing is not installed under Gaddi/bin'); process.exit(77); }
  assert.ok(fs.realpathSync(executablePath).startsWith(fs.realpathSync(bin) + path.sep));
  fs.cpSync(path.join(repo, 'extension'), extension, { recursive: true });
  const hostName = 'com.abcastor.gaddi.bridge.test', bg = path.join(extension, 'dist/extension/bg.js');
  fs.writeFileSync(bg, fs.readFileSync(bg, 'utf8').replace("const NATIVE_HOST = 'com.abcastor.gaddi.bridge';", `const NATIVE_HOST = '${hostName}';`));
  const manifest = JSON.parse(fs.readFileSync(path.join(extension, 'manifest.json'), 'utf8')) as { key: string };
  const id = [...crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32)].map(c => String.fromCharCode(97 + parseInt(c, 16))).join('');
  fs.mkdirSync(path.join(profile, 'NativeMessagingHosts'), { recursive: true });
  fs.writeFileSync(path.join(profile, 'NativeMessagingHosts', `${hostName}.json`), JSON.stringify({ name: hostName, description: 'Stale chain test host',
    type: 'stdio', path: path.join(repo, 'bridge/host.sh'), allowed_origins: [`chrome-extension://${id}/`] }));
  broker = spawn(process.execPath, [path.join(repo, 'daemon/daemon.mjs')], { stdio: 'ignore', env: { ...process.env, GADDI_HOME: home, GADDI_SOCKET: socket,
    GADDI_AUDIT: auditFile, GADDI_STATE: path.join(home, 'state.json'), GADDI_APPROVER_PUB: path.join(home, 'approver.pub'),
    GADDI_APP_LAUNCHER: '/usr/bin/true', GADDI_CHROME_LAUNCH: JSON.stringify(['/usr/bin/true']), GADDI_CHROME_PROBE: JSON.stringify(['/usr/bin/true']),
    GADDI_STALE_AFTER: '3', GADDI_SESSION_SWEEP_MS: '200' } });
  await until(() => fs.existsSync(socket), 'broker socket');
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const args = ['--headless=new', `--user-data-dir=${profile}`, `--load-extension=${extension}`, `--disable-extensions-except=${extension}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', 'about:blank'];
  requireHeadless(args);
  guard = watchHeadless(executablePath, [profile]);
  chromeProcess = spawn(executablePath, args, { env: { ...process.env, GADDI_SOCKET: socket, GADDI_BRIDGE_LOG: path.join(state, 'bridge.log') }, stdio: 'ignore' });
  await until(async () => (await call('bridge.status')).result?.connected === true, 'bridge attach', 30000);

  // A chat that stays open for the whole test, as an MCP adapter's lifetime socket does.
  const session = 'chain-live-chat';
  lifetime = net.connect(socket); lifetime.write(JSON.stringify({ id: 'life', method: 'session.begin', params: { session, caller: 'chain-test' } }) + '\n');
  await pause(200);
  const live = (await call('open', { url: `${site}/live`, session })).result.id as number;
  const clicked = (await cli('open', `${site}/clicked`)).id as number; await cli('click', String(clicked), '#more');
  const typed = (await cli('open', `${site}/form`)).id as number; await cli('type', String(typed), '#name', 'half an application');
  const shown = (await cli('open', `${site}/shown`)).id as number; await cli('show', String(shown));
  const newer: number[] = [];
  for (const n of [1, 2, 3]) newer.push((await cli('open', `${site}/newer${n}`)).id as number);
  const sweeps = () => fs.readFileSync(auditFile, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.method === 'stale.sweep');
  await until(() => sweeps().length, 'ASSERT_STALE_CHAIN: a stale close');
  await pause(1500); // Several more sweeps: nothing else may follow.
  const open = new Set(((await call('tabs')).result.tabs as { id: number }[]).map(tab => tab.id));
  assert.deepEqual({ clicked: open.has(clicked), typed: open.has(typed), shown: open.has(shown), live: open.has(live), newer: newer.every(id => open.has(id)) },
    { clicked: false, typed: true, shown: true, live: true, newer: true }, 'ASSERT_STALE_CHAIN');
  assert.deepEqual(sweeps().flatMap(entry => entry.tabs), [{ tab: clicked, url: `${site}/clicked` }], 'ASSERT_STALE_CHAIN: the audit names exactly that tab');
  console.log('PASS the clicked, left-behind tab closed; the half-typed form, the tab shown to the user, a live chat\'s tab and the newer tabs stayed');
  guard.verify();
  console.log('== stale chain: 1 passed, 0 failed');
} finally {
  guard?.stop(); lifetime?.destroy();
  for (const child of [chromeProcess, broker]) if (child && child.exitCode === null) {
    const gone = new Promise(resolve => child.once('close', resolve));
    child.kill('SIGTERM'); const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    await gone; clearTimeout(timer);
  }
  server.closeAllConnections(); server.close();
  fs.rmSync(state, { recursive: true, force: true }); fs.rmSync(socket, { force: true }); // Only this disposable fixture.
}
