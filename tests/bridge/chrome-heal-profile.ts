import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { requireHeadless, watchHeadless } from './background.ts';

// Multi-profile real-browser proof with Chrome for Testing and disposable profiles only:
// 1. Reopen after quit when the other profile (Profile 2 / Family) was last used -> auto-selects Alex (Default)
//    from Gaddi's installed extension in Default/Secure Preferences, launches via `open -g -a ... --args --profile-directory=Default --restore-last-session`,
//    restores Alex's tab (not Family's), and names the profile plainly.
// 2. Restart after stall when the other profile (Profile 2 / Family) was last used and running -> gracefully quits it,
//    reopens Alex (Default) from explicit policy.json browser.profile="Alex", restores Alex's tab, and names the profile.
// 3. Missing configured profile -> refuses plainly without launching Family's profile or leaking Local State emails.
const repo = path.resolve(import.meta.dirname, '../..');
const targetRepo = process.env.GADDI_TEST_REPO ? path.resolve(process.env.GADDI_TEST_REPO) : repo;
fs.mkdirSync(path.join(repo, 'tests/.state'), { recursive: true });
const state = fs.mkdtempSync(path.join(repo, 'tests/.state/heal-profile-'));
const extension = path.join(state, 'extension');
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

function call(socket: string, method: string, params: Record<string, unknown> = {}, ms = 90000): Promise<{ result?: Record<string, unknown>; error?: { message: string; code?: string } }> {
  return new Promise((resolve, reject) => {
    const client = net.connect(socket); let buffer = '';
    const timer = setTimeout(() => { client.destroy(); reject(new Error(`${method} timed out`)); }, ms);
    client.setEncoding('utf8');
    client.on('connect', () => client.write(JSON.stringify({ id: crypto.randomUUID(), method, params: { caller: 'heal-profile-test', ...params } }) + '\n'));
    client.on('error', error => { clearTimeout(timer); reject(error); });
    client.on('data', chunk => {
      buffer += chunk; const end = buffer.indexOf('\n'); if (end < 0) return;
      clearTimeout(timer); client.destroy(); resolve(JSON.parse(buffer.slice(0, end)));
    });
  });
}

function findChromePids(userDataDir: string, executablePath: string): number[] {
  const out = execFileSync('/bin/ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' });
  const pids: number[] = [];
  for (const row of out.split('\n')) {
    const match = row.trim().match(/^(\d+)\s+(.*)$/);
    if (!match) continue;
    const cmd = match[2];
    if (!cmd.startsWith(executablePath + ' ')) continue;
    if (!(cmd + ' ').includes(`--user-data-dir=${userDataDir} `)) continue;
    if (/(?:^|\s)--type=/.test(cmd)) continue;
    pids.push(Number(match[1]));
  }
  return pids;
}

async function stopChromeByPid(userDataDir: string, executablePath: string, signal: NodeJS.Signals = 'SIGTERM') {
  for (const pid of findChromePids(userDataDir, executablePath)) {
    try { process.kill(pid, signal); } catch { /* already gone */ }
  }
  const end = Date.now() + 10000;
  while (Date.now() < end && findChromePids(userDataDir, executablePath).length) await pause(100);
  for (const pid of findChromePids(userDataDir, executablePath)) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.setHeader('Cache-Control', 'no-store');
  res.end(`<!doctype html><title>${req.url}</title><main>${req.url}</main>`);
});

const cleanupDirs: string[] = [];
const activeBrokers: ReturnType<typeof spawn>[] = [];
const activeSockets: string[] = [];
const activeEvents: net.Socket[] = [];
let guard: ReturnType<typeof watchHeadless> | undefined;
let executablePath = '';

try {
  const bin = path.join(os.homedir(), 'Library/Application Support/Gaddi/bin');
  const candidates = fs.readdirSync(bin, { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing')).sort();
  executablePath = process.env.GADDI_CHROME || path.join(bin, candidates.at(-1)!);
  assert.ok(fs.realpathSync(executablePath).startsWith(fs.realpathSync(bin) + path.sep), 'only the test Chrome for Testing');
  const appPath = executablePath.replace(/\/Contents\/MacOS\/Google Chrome for Testing$/, '');

  fs.cpSync(path.join(repo, 'extension'), extension, { recursive: true });
  const hostName = 'com.abcastor.gaddi.bridge.test';
  const bg = path.join(extension, 'dist/extension/bg.js');
  fs.writeFileSync(bg, fs.readFileSync(bg, 'utf8').replace("const NATIVE_HOST = 'com.abcastor.gaddi.bridge';", `const NATIVE_HOST = '${hostName}';`));
  const manifest = JSON.parse(fs.readFileSync(path.join(extension, 'manifest.json'), 'utf8')) as { key: string };
  const extId = [...crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32)]
    .map(c => String.fromCharCode(97 + parseInt(c, 16))).join('');

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function setupScenario(label: string, opts: {
    alexTab: string; familyTab: string; policy?: Record<string, unknown>; installGaddiPref?: boolean; keepFamilyRunning?: boolean; dropAlex?: boolean;
  }) {
    const dir = path.join(state, label);
    const home = path.join(dir, 'home');
    const userDataDir = path.join(dir, 'chrome-data');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });
    cleanupDirs.push(userDataDir);
    if (opts.policy) fs.writeFileSync(path.join(home, 'policy.json'), JSON.stringify(opts.policy));

    const sock = path.join(os.tmpdir(), `gaddi-hp-${process.pid}-${label}.sock`);
    activeSockets.push(sock);
    const hostWrapper = path.join(dir, 'host-wrapper.sh');
    fs.writeFileSync(hostWrapper, `#!/bin/bash\nexport GADDI_SOCKET=${JSON.stringify(sock)}\nexport GADDI_BRIDGE_LOG=${JSON.stringify(path.join(dir, 'bridge.log'))}\nexec ${JSON.stringify(path.join(repo, 'bridge/host.sh'))} "$@"\n`, { mode: 0o755 });
    fs.mkdirSync(path.join(userDataDir, 'NativeMessagingHosts'), { recursive: true });
    fs.writeFileSync(path.join(userDataDir, 'NativeMessagingHosts', `${hostName}.json`), JSON.stringify({
      name: hostName, description: 'Chrome heal profile test host', type: 'stdio', path: hostWrapper, allowed_origins: [`chrome-extension://${extId}/`],
    }));

    const commonArgs = ['--headless=new', `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
      '--disable-background-networking', '--disable-component-update'];
    requireHeadless(commonArgs);

    // Seed Default (Alex) and Profile 2 (Family) cleanly with distinct pages.
    if (!opts.dropAlex) {
      spawn(executablePath, [...commonArgs, '--profile-directory=Default', `${baseUrl}${opts.alexTab}`], { stdio: 'ignore' });
      await until(() => findChromePids(userDataDir, executablePath).length > 0, `${label} seed Default`);
      await pause(3500);
      await stopChromeByPid(userDataDir, executablePath, 'SIGTERM');
      await pause(300);
    }

    spawn(executablePath, [...commonArgs, '--profile-directory=Profile 2', `${baseUrl}${opts.familyTab}`], { stdio: 'ignore' });
    await until(() => findChromePids(userDataDir, executablePath).length > 0, `${label} seed Profile 2`);
    await pause(3500);
    await stopChromeByPid(userDataDir, executablePath, 'SIGTERM');
    await pause(300);

    // Label profiles cleanly in Local State (with fake emails that must NEVER appear in any output).
    const lsPath = path.join(userDataDir, 'Local State');
    const ls = JSON.parse(fs.readFileSync(lsPath, 'utf8')) as {
      profile: { last_used: string; last_active_profiles: string[]; info_cache: Record<string, Record<string, unknown>> };
    };
    if (!opts.dropAlex && ls.profile.info_cache.Default) {
      ls.profile.info_cache.Default.name = 'Alex';
      ls.profile.info_cache.Default.user_name = 'ema-secret@example.test';
    }
    if (ls.profile.info_cache['Profile 2']) {
      ls.profile.info_cache['Profile 2'].name = 'Family';
      ls.profile.info_cache['Profile 2'].user_name = 'family-secret@example.test';
    }
    ls.profile.last_used = 'Profile 2';
    ls.profile.last_active_profiles = ['Profile 2'];
    fs.writeFileSync(lsPath, JSON.stringify(ls));

    if (opts.installGaddiPref && !opts.dropAlex) {
      const secPrefsPath = path.join(userDataDir, 'Default', 'Secure Preferences');
      let secPrefs: Record<string, unknown> = {};
      try { secPrefs = JSON.parse(fs.readFileSync(secPrefsPath, 'utf8')) as Record<string, unknown>; } catch { /* create */ }
      secPrefs.extensions = { settings: { [extId]: { state: 1, location: 4 } } };
      fs.writeFileSync(secPrefsPath, JSON.stringify(secPrefs));
    }

    if (opts.keepFamilyRunning) {
      spawn(executablePath, [...commonArgs, '--profile-directory=Profile 2', '--restore-last-session'], { stdio: 'ignore' });
      await until(() => findChromePids(userDataDir, executablePath).length > 0, `${label} running Profile 2`);
      await pause(2000);
    }

    const launchesLog = path.join(dir, 'launches.jsonl');
    const quitsLog = path.join(dir, 'quits.jsonl');
    const launchScript = path.join(dir, 'launch.mjs');
    const probeScript = path.join(dir, 'probe.mjs');
    const quitScript = path.join(dir, 'quit.mjs');

    // Uses real macOS `/usr/bin/open -g -a <Chrome for Testing.app> --args ...` just like production,
    // forwarding the `--profile-directory=...` argument the broker passed.
    // Loads the unpacked Gaddi extension only when launching Default (mirroring real Chrome where Gaddi is in Alex's profile only).
    fs.writeFileSync(launchScript, `import { spawnSync } from 'node:child_process'; import fs from 'node:fs';
const extra = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(launchesLog)}, JSON.stringify(extra) + '\\n');
const extArgs = extra.includes('--profile-directory=Default') ? [${JSON.stringify(`--load-extension=${extension}`)}, ${JSON.stringify(`--disable-extensions-except=${extension}`)}] : [];
const result = spawnSync('/usr/bin/open', ['-g', '-a', ${JSON.stringify(appPath)}, '--args', ...${JSON.stringify(commonArgs)}, ...extArgs, ...extra, '--restore-last-session'], { stdio: 'ignore' });
process.exit(result.status ?? 1);
`);
    fs.writeFileSync(probeScript, `import { execFileSync } from 'node:child_process';
const out = execFileSync('/bin/ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' });
const alive = out.split('\\n').some(row => {
  const m = row.trim().match(/^(\\d+)\\s+(.*)$/);
  return m && m[2].startsWith(${JSON.stringify(executablePath + ' ')}) && (m[2] + ' ').includes(${JSON.stringify(`--user-data-dir=${userDataDir} `)}) && !/(?:^|\\s)--type=/.test(m[2]);
});
process.exit(alive ? 0 : 1);
`);
    fs.writeFileSync(quitScript, `import { execFileSync } from 'node:child_process'; import fs from 'node:fs';
const out = execFileSync('/bin/ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' });
const pids = [];
for (const row of out.split('\\n')) {
  const m = row.trim().match(/^(\\d+)\\s+(.*)$/);
  if (m && m[2].startsWith(${JSON.stringify(executablePath + ' ')}) && (m[2] + ' ').includes(${JSON.stringify(`--user-data-dir=${userDataDir} `)}) && !/(?:^|\\s)--type=/.test(m[2])) {
    const pid = Number(m[1]);
    pids.push(pid);
    try { process.kill(pid, 'SIGTERM'); } catch {}
  }
}
fs.appendFileSync(${JSON.stringify(quitsLog)}, JSON.stringify(pids) + '\\n');
process.exit(0);
`);

    const broker = spawn(process.execPath, [path.join(targetRepo, 'daemon/daemon.mjs')], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        ...process.env,
        GADDI_HOME: home,
        GADDI_SOCKET: sock,
        GADDI_AUDIT: path.join(home, 'audit.jsonl'),
        GADDI_STATE: path.join(home, 'state.json'),
        GADDI_APPROVER_PUB: path.join(home, 'approver.pub'),
        GADDI_APP_LAUNCHER: '/usr/bin/true',
        GADDI_CHROME_PROBE: JSON.stringify([process.execPath, probeScript]),
        GADDI_CHROME_LAUNCH: JSON.stringify([process.execPath, launchScript]),
        GADDI_CHROME_QUIT: JSON.stringify([process.execPath, quitScript]),
        GADDI_CHROME_USER_DATA_DIR: userDataDir,
      },
    });
    activeBrokers.push(broker);
    let diagnostics = '';
    broker.stderr!.on('data', chunk => { diagnostics += chunk; });
    await until(() => fs.existsSync(sock) || broker.exitCode !== null, `${label} broker socket`, 10000);
    assert.ok(fs.existsSync(sock), `ASSERT_PROFILE_BROKER ${label} broker failed to start: ${diagnostics}`);

    const notices: string[] = [];
    const events = net.connect(sock);
    activeEvents.push(events);
    events.setEncoding('utf8');
    let pending = '';
    events.on('connect', () => events.write(JSON.stringify({ id: 'events', method: 'events.subscribe', params: { caller: 'heal-profile-test' } }) + '\n'));
    events.on('data', chunk => {
      pending += chunk;
      let end;
      while ((end = pending.indexOf('\n')) >= 0) {
        const line = JSON.parse(pending.slice(0, end)) as { event?: string; data?: { text?: unknown } };
        pending = pending.slice(end + 1);
        if (line.event === 'browser.notice') notices.push(String(line.data?.text));
      }
    });
    return { dir, home, userDataDir, sock, launchesLog, quitsLog, broker, notices, getDiagnostics: () => diagnostics };
  }

  const only = process.env.GADDI_PROFILE_SCENARIO;
  // Scenario 1: Reopen after quit when Profile 2 (Family) was last used.
  // Default auto-selection (no browser.profile in policy.json) detects Gaddi in Default (Alex).
  if (!only || only === 'reopen') {
    const s = await setupScenario('reopen', {
      alexTab: '/alex-reopen.html',
      familyTab: '/family-reopen.html',
      installGaddiPref: true,
    });
    guard = watchHeadless(executablePath, [s.userDataDir]);
    const res = await call(s.sock, 'tabs');
    assert.equal(res.error, undefined, `ASSERT_PROFILE_REOPEN reopen after quit failed: ${res.error?.message}; broker: ${s.getDiagnostics()}`);
    const launchArgs = fs.readFileSync(s.launchesLog, 'utf8').trim().split('\n').map(l => JSON.parse(l) as string[]);
    assert.deepEqual(launchArgs, [['--profile-directory=Default']], 'ASSERT_PROFILE_REOPEN broker must pass --profile-directory=Default');
    assert.match(String(res.result?.recovery), /reopened it with profile Alex \(Default\) and its last session; \d+ tabs? open again/, 'ASSERT_PROFILE_REOPEN recovery message names Alex (Default)');
    assert.ok(!String(res.result?.recovery).includes('@example.test'), 'no email in recovery message');
    const tabs = (res.result?.tabs as { url?: string }[]) ?? [];
    assert.ok(tabs.some(t => t.url === `${baseUrl}/alex-reopen.html`), `ASSERT_PROFILE_REOPEN_SESSION Alex tab restored; got: ${JSON.stringify(tabs.map(t => t.url))}`);
    assert.ok(!tabs.some(t => t.url === `${baseUrl}/family-reopen.html`), 'ASSERT_PROFILE_REOPEN_SESSION Family tab must not open');
    await until(() => s.notices.length >= 1, 'reopen owner notice', 5000);
    assert.match(s.notices[0], /profile Alex \(Default\)/);
    assert.ok(!s.notices[0].includes('@example.test'), 'no email in notice');
    guard.verify();
    guard.stop(); guard = undefined;
    await stopChromeByPid(s.userDataDir, executablePath, 'SIGTERM');
    await pause(300);
    const lsAfter = JSON.parse(fs.readFileSync(path.join(s.userDataDir, 'Local State'), 'utf8')) as { profile?: { last_used?: string } };
    assert.equal(lsAfter.profile?.last_used, 'Default', 'Chrome opened Default via open -g -a');
    pass('reopen after quit when Family was last used: auto-selected Alex (Default) via open -g -a and restored last session');
  }

  // Scenario 2: Restart after stall when Profile 2 (Family) was last used and is currently running.
  // Explicit policy.json browser.profile="Alex" pins it by human profile name.
  if (!only || only === 'stall') {
    const s = await setupScenario('stall', {
      alexTab: '/alex-stall.html',
      familyTab: '/family-stall.html',
      policy: { browser: { profile: 'Alex' } },
      keepFamilyRunning: true,
    });
    guard = watchHeadless(executablePath, [s.userDataDir]);
    const beforePids = findChromePids(s.userDataDir, executablePath);
    assert.ok(beforePids.length > 0, 'Family Chrome is running before stall');

    // Attach and immediately drop a synthetic bridge socket while Chrome stays running -> after 15s host grace, broker marks stalled.
    await new Promise<void>((resolve, reject) => {
      const dummy = net.connect(s.sock);
      dummy.setEncoding('utf8');
      dummy.on('error', reject);
      dummy.on('connect', () => dummy.write(JSON.stringify({ id: 'attach-1', method: 'bridge.attach', params: { kind: 'chrome' } }) + '\n'));
      dummy.once('data', () => { dummy.destroy(); resolve(); });
    });
    await until(async () => ((await call(s.sock, 'bridge.status')).result?.recovery as { state?: string } | undefined)?.state === 'stalled',
      'broker stalled state after host detach', 25000);

    const res = await call(s.sock, 'tabs');
    assert.equal(res.error, undefined, `ASSERT_PROFILE_STALL stall restart failed: ${res.error?.message}; broker: ${s.getDiagnostics()}`);
    assert.ok(fs.existsSync(s.quitsLog), 'ASSERT_PROFILE_STALL graceful quit ran');
    const launchArgs = fs.readFileSync(s.launchesLog, 'utf8').trim().split('\n').map(l => JSON.parse(l) as string[]);
    assert.deepEqual(launchArgs, [['--profile-directory=Default']], 'ASSERT_PROFILE_STALL broker must pass --profile-directory=Default');
    assert.match(String(res.result?.recovery), /gracefully restarted it with profile Alex \(Default\) and its last session\. The tabs check answered \(\d+ tabs\)\./, 'ASSERT_PROFILE_STALL recovery message names Alex (Default)');
    const tabs = (res.result?.tabs as { url?: string }[]) ?? [];
    assert.ok(tabs.some(t => t.url === `${baseUrl}/alex-stall.html`), `ASSERT_PROFILE_STALL_SESSION Alex tab restored; got: ${JSON.stringify(tabs.map(t => t.url))}`);
    assert.ok(!tabs.some(t => t.url === `${baseUrl}/family-stall.html`), 'ASSERT_PROFILE_STALL_SESSION Family tab must not open');
    await until(() => s.notices.length >= 1, 'stall owner notice', 5000);
    assert.match(s.notices[0], /gracefully restarted it with profile Alex \(Default\)/);
    const auditText = fs.readFileSync(path.join(s.home, 'audit.jsonl'), 'utf8');
    assert.match(auditText, /"method":"chrome\.restart".*"profile":"Default"/, 'audit records restarted profile folder');
    assert.ok(!auditText.includes('@example.test'), 'no email in audit');
    guard.verify();
    guard.stop(); guard = undefined;
    await stopChromeByPid(s.userDataDir, executablePath, 'SIGTERM');
    pass('restart after stall when Family was running: gracefully quit, reopened Alex (Default) and restored last session');
  }

  // Scenario 3: Missing configured profile refuses plainly and never opens Family's profile.
  if (!only || only === 'missing') {
    const s = await setupScenario('missing', {
      alexTab: '/unused.html',
      familyTab: '/family-only.html',
      policy: { browser: { profile: 'Alex' } },
      dropAlex: true,
    });
    const res = await call(s.sock, 'tabs');
    assert.ok(res.error, 'ASSERT_PROFILE_MISSING missing profile must fail');
    assert.match(res.error!.message, /Chosen Chrome profile "Alex" no longer exists.*Family \(Profile 2\).*Gaddi did not open another profile/, 'ASSERT_PROFILE_MISSING plain refusal');
    assert.ok(!res.error!.message.includes('@example.test'), 'no email leaked in missing-profile error');
    assert.equal(fs.existsSync(s.launchesLog), false, 'ASSERT_PROFILE_MISSING Chrome must never be launched');
    assert.equal(findChromePids(s.userDataDir, executablePath).length, 0, 'ASSERT_PROFILE_MISSING no Chrome process started');
    const st = (await call(s.sock, 'bridge.status')).result?.recovery as { state?: string } | undefined;
    assert.equal(st?.state, 'needs-owner');
    pass('missing configured profile: refuses plainly without opening Family or leaking emails');
  }

  console.log(`== chrome heal profile: ${passed} passed, 0 failed`);
} finally {
  guard?.stop();
  for (const ev of activeEvents) ev.destroy();
  server.close();
  for (const dir of cleanupDirs) {
    if (executablePath) await stopChromeByPid(dir, executablePath, 'SIGKILL').catch(() => {});
  }
  for (const broker of activeBrokers) {
    if (broker.exitCode === null) {
      broker.kill('SIGTERM');
      await until(() => broker.exitCode !== null, 'broker exit', 5000).catch(() => broker.kill('SIGKILL'));
    }
  }
  for (const sock of activeSockets) fs.rmSync(sock, { force: true });
  fs.rmSync(state, { recursive: true, force: true });
}
