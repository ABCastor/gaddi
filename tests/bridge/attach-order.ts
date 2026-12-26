import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

// The production broker with its own home and a fake native host; no Chrome. The native host drops any request that
// arrives before the attach reply, and a dropped request later counts as a Chrome timeout.
// GADDI_ATTACH_BREAK=1 runs a broker copy that sends the sandbox list as a microtask: the same check must fail.
const repo = path.resolve(import.meta.dirname, '../..');
fs.mkdirSync(path.join(repo, 'tests/.state'), { recursive: true });
const state = fs.mkdtempSync(path.join(repo, 'tests/.state/attach-order-'));
const home = path.join(state, 'home'), socket = path.join(os.tmpdir(), `gaddi-attach-${process.pid}.sock`);
fs.mkdirSync(home);
const site = 'https://sandbox.example';
fs.writeFileSync(path.join(home, 'policy.json'), JSON.stringify({ zones: { sites: [site], sandbox: [site] } }), { mode: 0o600 });
let entry = path.join(repo, 'daemon/daemon.mjs');
if (process.env.GADDI_ATTACH_BREAK) {
  const mutant = path.join(state, 'mutant');
  for (const dir of ['daemon', 'shared', 'policy']) fs.cpSync(path.join(repo, dir), path.join(mutant, dir), { recursive: true });
  fs.writeFileSync(path.join(mutant, 'package.json'), JSON.stringify({ type: 'module' }));
  const file = path.join(mutant, 'daemon/daemon.ts'), source = fs.readFileSync(file, 'utf8');
  assert.equal(source.split('setImmediate(pushSandbox)').length, 2, 'mutation point');
  fs.writeFileSync(file, source.replace('setImmediate(pushSandbox)', 'queueMicrotask(pushSandbox)'));
  entry = path.join(mutant, 'daemon/daemon.mjs');
}
const broker = spawn(process.execPath, [entry], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, GADDI_HOME: home, GADDI_SOCKET: socket,
  GADDI_AUDIT: path.join(home, 'audit.jsonl'), GADDI_STATE: path.join(home, 'state.json'), GADDI_APPROVER_PUB: path.join(home, 'approver.pub'),
  GADDI_APP_LAUNCHER: '/usr/bin/true', GADDI_CHROME_HEAL: '0' } });
let diagnostics = ''; broker.stderr.on('data', chunk => { diagnostics += chunk; });
let host: net.Socket | undefined;
async function until(done: () => boolean, what: string) {
  const end = Date.now() + 20000;
  while (!done()) {
    if (Date.now() > end || broker.exitCode !== null) throw new Error(`waiting for ${what}: ${diagnostics}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
try {
  await until(() => fs.existsSync(socket), 'broker socket');
  const lines: { id?: unknown; method?: string; result?: unknown; params?: { sandbox?: unknown } }[] = [];
  let buffer = '';
  host = net.connect(socket); host.setEncoding('utf8');
  host.on('data', chunk => {
    buffer += chunk; let end;
    while ((end = buffer.indexOf('\n')) >= 0) { lines.push(JSON.parse(buffer.slice(0, end))); buffer = buffer.slice(end + 1); }
  });
  host.write(JSON.stringify({ id: 'attach', method: 'bridge.attach', params: { kind: 'chrome' } }) + '\n');
  await until(() => lines.length >= 2, 'attach reply and sandbox list');
  assert.equal(lines[0].id, 'attach', 'ASSERT_ATTACH_ORDER the attach reply comes before any request');
  assert.ok(Object.hasOwn(lines[0], 'result'));
  assert.equal(lines[1].method, 'chrome.sandbox');
  assert.deepEqual(lines[1].params?.sandbox, [site]);
  console.log('PASS the attach reply comes first, then the sandbox list');
  console.log('== attach order: 1 passed, 0 failed');
} finally {
  host?.destroy();
  if (broker.exitCode === null) { const exited = new Promise(resolve => broker.once('exit', resolve)); broker.kill('SIGTERM'); await exited; }
  fs.rmSync(socket, { force: true });
  fs.rmSync(state, { recursive: true, force: true });
}
