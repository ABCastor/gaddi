import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { createBridge } from '../../daemon/bridge.ts';
import { pathToFileURL } from 'node:url';

// Fake-only: no Chrome, no `open`, no ps. Every dependency of the recovery state machine is a stand-in.
// GADDI_HEAL_MUTATION=<name> runs the same assertions against a copy with one guard removed.
const repo = path.resolve(import.meta.dirname, '../..');
const MUTATIONS: Record<string, [string, string]> = {
  stall: ['if (failures.length >= limits.stallCount)', 'if (false)'],
  quit: ['await deps.quit();', '/* broken: quit omitted */'],
  refuse: ["if (now() >= deadline) return owner('Chrome did not quit", "if (false) return owner('Chrome did not quit"],
  restartloop: ['if (lastRestart !== undefined && at - lastRestart < limits.restartCooldownMs)', 'if (false)'],
  tabs: ['const tabs = await tabsAnswer(limits.restartProofMs);', 'const tabs = await tabsAnswer(limits.restartProofMs) ?? 0;'],
  askfirst: ['if (await tabsAnswer(limits.probeWaitMs) !== undefined) return answersAgain();', ''],
  asksoon: ['if (await tabsAnswer(limits.reportedWaitMs) !== undefined) return answersAgain();', ''],
  silent: ['if (tabs === undefined) break;', 'if (tabs === undefined) return 0;'],
  host: ['now() - detachedAt >= limits.hostGraceMs', 'false'],
  running: ['if (running) {', 'if (false) {'],
  ratelimit: ['if (last !== undefined && (at - last < limits.cooldownMs || relaunches.length >= limits.maxRelaunches))', 'if (false)'],
  once: ['if (notified === incident) return;', ''],
  probe: ['catch { return owner(`Gaddi cannot tell whether Chrome is running.', 'catch { running = false; } if (false) { return owner(`Gaddi cannot tell whether Chrome is running.'],
  singleflight: ['inflight ??= recover()', 'inflight = recover()'],
  profile: ['--(?:type|user-data-dir|headless)', '--(?:type|headless)'],
  bounded: ['if (await wait(limits.relaunchWaitMs)) {', 'while (!await wait(limits.relaunchWaitMs)); {'],
  home: ["return !home || path.resolve(home) === path.join(os.homedir(), 'Library/Application Support/Gaddi');", 'return true;'],
};
let source = path.join(repo, 'daemon/chrome-heal.ts');
const mutation = process.env.GADDI_HEAL_MUTATION;
if (mutation) {
  const [marker, replacement] = MUTATIONS[mutation] ?? assert.fail(`unknown mutation ${mutation}`);
  const dir = fs.mkdtempSync(path.join(repo, 'tests/.state/heal-mutant-'));
  for (const sub of ['daemon', 'shared']) fs.mkdirSync(path.join(dir, sub));
  fs.copyFileSync(path.join(repo, 'shared/protocol.ts'), path.join(dir, 'shared/protocol.ts'));
  const text = fs.readFileSync(source, 'utf8');
  assert.equal(text.split(marker).length, 2, `mutation point ${mutation}`);
  source = path.join(dir, 'daemon/chrome-heal.ts');
  fs.writeFileSync(source, text.replace(marker, replacement));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
}
const { createChromeHeal, mainChromeRunning, chromeControls } = await import(pathToFileURL(source).href) as typeof import('../../daemon/chrome-heal.ts');

let passed = 0;
const pass = (label: string) => { passed++; console.log(`PASS ${label}`); };
const limits = { extensionWaitMs: 150, relaunchWaitMs: 300, cooldownMs: 10 * 60 * 1000, windowMs: 60 * 60 * 1000,
  maxRelaunches: 3, ownerRecheckMs: 2 * 60 * 1000, reportedWaitMs: 20, pollMs: 10, maxPollMs: 40, probeWaitMs: 40, restartProofMs: 60 };

function world(opts: { running?: boolean; probeFails?: boolean; attachAfterLaunchMs?: number | null; tabs?: number } = {}) {
  const w = {
    connected: false, running: opts.running ?? false, launches: 0, probes: 0, notices: [] as string[], skew: 0,
    heal: undefined as unknown as ReturnType<typeof createChromeHeal>,
  };
  w.heal = createChromeHeal({
    connected: () => w.connected,
    async chromeRunning() { w.probes++; if (opts.probeFails) throw new Error('ps unavailable'); return w.running; },
    async launch() {
      w.launches++; w.running = true;
      const after = opts.attachAfterLaunchMs === undefined ? 20 : opts.attachAfterLaunchMs;
      if (after !== null) setTimeout(() => { w.connected = true; w.heal.attached(); }, after);
    },
    tabCount: async () => opts.tabs ?? 4,
    notify: text => { w.notices.push(text); },
    now: () => Date.now() + w.skew,
    limits,
  });
  return w;
}
const crash = (w: ReturnType<typeof world>) => { w.connected = false; w.running = false; };

// 1. Chrome gone: one relaunch, bounded wait, a clear note for the agent, one banner for the user.
{
  const w = world({ tabs: 7 });
  const note = await w.heal.ensure();
  assert.equal(w.launches, 1, 'ASSERT_HEAL_RELAUNCH one launch');
  assert.match(String(note), /reopened it with your profile and last session; 7 tabs open again/, 'ASSERT_HEAL_RELAUNCH note');
  assert.equal(w.notices.length, 1, 'ASSERT_HEAL_ONCE one banner for the relaunch');
  assert.equal(w.heal.status().state, 'connected');
  assert.equal(w.heal.status().lastRecovery?.action, 'relaunch');
  assert.equal(await w.heal.ensure(), undefined, 'connected bridge needs no recovery');
  pass('stopped Chrome is reopened once, agent gets the recovery note, owner one banner');
}

// 2. Chrome running, extension away: never launch; wait for its own reconnect.
{
  const w = world({ running: true });
  setTimeout(() => { w.connected = true; w.heal.attached(); }, 30);
  const note = await w.heal.ensure();
  assert.equal(w.launches, 0, 'ASSERT_HEAL_RUNNING never launches a running Chrome');
  assert.match(String(note), /extension reconnected/);
  assert.equal(w.notices.length, 0, 'routine extension reconnect is not news');
  pass('running Chrome: existing extension reconnect awaited, nothing launched');
}

// 3. Chrome running, extension never returns: exact owner instruction, still no launch, one banner.
{
  const w = world({ running: true });
  const started = Date.now();
  await assert.rejects(w.heal.ensure(), /chrome bridge not connected: Chrome is open but the Gaddi extension is not connected\. Open chrome:\/\/extensions.*press Reload/);
  assert.ok(Date.now() - started < limits.extensionWaitMs + 500, 'extension wait is bounded');
  assert.equal(w.launches, 0, 'ASSERT_HEAL_RUNNING no launch when extension is the problem');
  const fast = Date.now();
  await assert.rejects(w.heal.ensure(), /press Reload/);
  assert.ok(Date.now() - fast < limits.extensionWaitMs, 'a reported incident answers fast, not a full wait per call');
  w.skew += limits.ownerRecheckMs + 1000;
  await assert.rejects(w.heal.ensure(), /press Reload/, 'rechecked after the quiet period');
  assert.equal(w.launches, 0);
  assert.equal(w.notices.length, 1, 'ASSERT_HEAL_ONCE one banner per incident, even after a recheck');
  assert.equal(w.heal.status().state, 'needs-owner');
  assert.match(String(w.heal.status().message), /press Reload/);
  w.connected = true; w.heal.attached();
  assert.equal(w.heal.status().state, 'connected', 'owner fix ends the incident');
  pass('running Chrome with dead extension: exact click instruction, one banner, no launch');
}

// 4. Rate limit: a second stop within the cooldown is NOT relaunched; the hourly cap holds after cooldowns.
{
  const w = world();
  await w.heal.ensure();
  crash(w);
  await assert.rejects(w.heal.ensure(), /already reopened it at .* will not reopen it again so soon/, 'ASSERT_HEAL_RATELIMIT second stop inside the cooldown is refused');
  assert.equal(w.launches, 1, 'ASSERT_HEAL_RATELIMIT no relaunch inside the cooldown');
  assert.equal(w.notices.length, 2, 'new incident, one new banner');
  for (let n = 0; n < 3; n++) { w.skew += limits.cooldownMs + 1000; crash(w); try { await w.heal.ensure(); } catch { /* counted below */ } }
  assert.ok(w.launches <= 3, 'ASSERT_HEAL_RATELIMIT at most three relaunches an hour');
  pass('relaunch rate limit: cooldown and hourly cap hold, never a loop');
}

// 5. Launch that never brings the extension back: bounded, then exact instruction; no second launch.
{
  const w = world({ attachAfterLaunchMs: null });
  const started = Date.now();
  const outcome = await Promise.race([
    w.heal.ensure().then(() => 'resolved', error => String(error)),
    new Promise(resolve => setTimeout(() => resolve('unbounded'), limits.relaunchWaitMs * 4)),
  ]);
  assert.notEqual(outcome, 'unbounded', 'ASSERT_HEAL_BOUNDED relaunch wait is bounded');
  assert.match(String(outcome), /Gaddi reopened Chrome but the Gaddi extension has not connected\. Open chrome:\/\/extensions/);
  assert.ok(Date.now() - started < limits.relaunchWaitMs + 500);
  await assert.rejects(w.heal.ensure());
  assert.equal(w.launches, 1, 'ASSERT_HEAL_RATELIMIT failed relaunch is not retried');
  assert.equal(w.notices.length, 1, 'ASSERT_HEAL_ONCE');
  pass('relaunch without extension: bounded wait, exact instruction, no retry loop');
}

// 6. Unknown Chrome state: never launch blind.
{
  const w = world({ probeFails: true });
  await assert.rejects(w.heal.ensure(), /cannot tell whether Chrome is running/, 'ASSERT_HEAL_PROBE unknown state is reported, not acted on');
  assert.equal(w.launches, 0, 'ASSERT_HEAL_PROBE no launch when the probe fails');
  pass('probe failure: no blind launch, owner told');
}

// 7. Concurrent calls share one recovery.
{
  const w = world();
  const notes = await Promise.allSettled([w.heal.ensure(), w.heal.ensure(), w.heal.ensure()]);
  assert.equal(w.launches, 1, 'ASSERT_HEAL_SINGLEFLIGHT concurrent calls launch Chrome once');
  assert.ok(notes.every(note => note.status === 'fulfilled' && /reopened/.test(String(note.value))),
    'ASSERT_HEAL_SINGLEFLIGHT every waiting call gets the shared recovery, none a rate-limit error');
  pass('concurrent agent calls: one shared recovery');
}

// 8. Status while disconnected and nobody has asked yet.
{
  const w = world();
  assert.equal(w.heal.status().state, 'disconnected');
  assert.match(String(w.heal.status().message), /next browser call checks Chrome/);
  assert.equal(w.launches, 0, 'status never launches');
  pass('status reports a waiting disconnect without acting');
}

// 9. The production probe sees only his everyday Chrome, never agents' disposable ones or helpers.
{
  const exe = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const disposable = `  101 ${exe} --remote-debugging-pipe --user-data-dir=/var/folders/x/T/playwright_chromiumdev_profile-1 about:blank`;
  const helper = `  102 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper --type=renderer`;
  const headless = `  103 ${exe} --headless=new about:blank`;
  assert.equal(mainChromeRunning([disposable, helper, headless].join('\n'), exe), false, 'ASSERT_HEAL_PROFILE disposable Chromes are not his Chrome');
  assert.equal(mainChromeRunning(`  100 ${exe}\n${disposable}`, exe), true);
  assert.equal(mainChromeRunning(`  100 ${exe} --restore-last-session`, exe), true);
  assert.equal(mainChromeRunning('  100 /Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary', exe), false);
  pass('probe: his Chrome found; disposable, headless and helper processes ignored');
}

// 10. Only his own broker may touch his Chrome: a broker with another home (every test) is off unless it
// brings its own probe AND launcher.
{
  const saved = { ...process.env };
  const enabled = (env: Record<string, string | undefined>) => {
    for (const key of ['GADDI_HOME', 'GADDI_CHROME_PROBE', 'GADDI_CHROME_LAUNCH', 'GADDI_CHROME_HEAL']) delete process.env[key];
    Object.assign(process.env, Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)));
    return chromeControls().enabled;
  };
  try {
    assert.equal(enabled({}), true, 'default home recovers');
    assert.equal(enabled({ GADDI_HOME: `${process.env.HOME}/Library/Application Support/Gaddi` }), true, 'installed service names the default home');
    assert.equal(enabled({ GADDI_HOME: '/tmp/gaddi-test-home' }), false, 'ASSERT_HEAL_HOME a test broker never probes or opens his Chrome');
    assert.equal(enabled({ GADDI_HOME: '/tmp/gaddi-test-home', GADDI_CHROME_PROBE: '["/usr/bin/false"]' }), false, 'ASSERT_HEAL_HOME a probe alone is not enough');
    assert.equal(enabled({ GADDI_HOME: '/tmp/x', GADDI_CHROME_PROBE: '["/usr/bin/false"]', GADDI_CHROME_LAUNCH: '["/usr/bin/true"]' }), true);
    assert.equal(enabled({ GADDI_CHROME_HEAL: '0' }), false, 'explicit off');
  } finally { for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]; Object.assign(process.env, saved); }
  let probed = 0;
  const off = createChromeHeal({ enabled: false, connected: () => false, chromeRunning: async () => { probed++; return false; },
    launch: async () => { probed++; }, notify: () => { probed++; }, limits });
  assert.equal(await off.ensure(), undefined);
  assert.equal(probed, 0, 'ASSERT_HEAL_HOME disabled recovery touches nothing');
  pass('recovery is off for any broker but his own, unless given a test probe and launcher');
}


// `hung`: Chrome's socket is up but no request is answered, until Chrome is started again.
function stalledWorld(refuses = false) {
  const w = { connected: true, running: true, events: [] as string[], skew: 0, hung: false, tabsFail: false, refuseTabs: 0 };
  const heal = createChromeHeal({
    connected: () => w.connected, chromeRunning: async () => w.running,
    quit: async () => { w.events.push('quit'); if (!refuses) { w.running = false; w.connected = false; } },
    launch: async () => { w.events.push('launch'); w.running = true; w.hung = false; w.connected = true; heal.attached(); },
    tabCount: async () => {
      w.events.push('tabs');
      if (w.hung) return new Promise<number>(() => {});
      if (w.tabsFail) throw new Error('tabs timeout');
      if (w.refuseTabs > 0) { w.refuseTabs--; throw new Error('Tabs cannot be queried right now'); }
      return 7;
    },
    auditRestart: (_at, reason) => { assert.match(reason, /timed out|native host/); w.events.push('audit'); },
    notify: text => { w.events.push('notice'); assert.match(text, /Chrome/); },
    now: () => Date.now() + w.skew,
    limits: { ...limits, quitWaitMs: 30, hostGraceMs: 25 },
  });
  return { w, heal, stall() { w.hung = true; for (let n = 0; n < 3; n++) heal.outcome(false); } };
}
{
  const { w, heal, stall } = stalledWorld();
  heal.outcome(false); heal.outcome(false);
  assert.equal(heal.status().state, 'connected');
  heal.outcome(true); heal.outcome(false);
  assert.equal(heal.status().state, 'connected', 'success resets the streak');
  w.skew += 5 * 60 * 1000 + 1;
  heal.outcome(false); heal.outcome(false);
  assert.equal(heal.status().state, 'connected', 'old failures expire');
  stall();
  assert.equal(heal.status().state, 'stalled', 'ASSERT_HEAL_STALL socket alive but unusable');
  pass('timeout streak, success reset and rolling window distinguish a stalled socket');
}
{
  // Restarted and attached, but the tabs check is lost, and nobody calls until the restart guard has ended: Chrome is asked before it is quit again.
  const { w, heal, stall } = stalledWorld(); w.tabsFail = true; stall();
  await assert.rejects(heal.ensure(), /tabs check/, 'ASSERT_HEAL_QUIT and ASSERT_HEAL_TABS: the restart runs, and reconnect alone cannot prove recovery');
  w.tabsFail = false; w.skew += 31 * 60 * 1000;
  await heal.ensure();
  assert.equal(w.events.filter(x => x === 'quit').length, 1, 'ASSERT_HEAL_ASKFIRST a Chrome that lists its tabs is never quit');
  assert.equal(heal.status().state, 'connected');
  pass('a stall older than the restart guard: Chrome is asked first and left open');
}
{
  const { w, heal, stall } = stalledWorld(); stall();
  let note: string | undefined;
  await assert.doesNotReject(async () => { note = await heal.ensure(); }, 'ASSERT_HEAL_QUIT graceful restart succeeds');
  assert.match(String(note), /gracefully restarted.*tabs check answered/, 'ASSERT_HEAL_QUIT an unanswered tabs check leads to the restart');
  assert.deepEqual(w.events, ['tabs', 'audit', 'quit', 'launch', 'tabs', 'notice'], 'ASSERT_HEAL_QUIT unanswered tabs check, audit, quit, exit, launch, tabs proof, user notice');
  assert.equal(heal.status().state, 'connected');
  stall();
  await assert.rejects(heal.ensure(), /within 30 minutes/, 'ASSERT_HEAL_RESTARTLOOP no second restart');
  assert.equal(w.events.filter(x => x === 'quit').length, 1);
  await assert.rejects(heal.ensure(), /within 30 minutes/, 'live socket cannot erase a stalled needs-owner state');
  heal.attached();
  assert.equal(heal.status().state, 'needs-owner', 'a new socket alone cannot either');
  w.skew += 31 * 60 * 1000;
  await heal.ensure();
  assert.equal(w.events.filter(x => x === 'quit').length, 2, 'a Chrome that still does not answer after the guard is restarted');
  pass('graceful sequence and thirty-minute restart guard');
}
{
  const { w, heal, stall } = stalledWorld(true); stall();
  const result = await Promise.race([heal.ensure().then(() => 'unexpected', e => String(e)),
    new Promise(resolve => setTimeout(() => { w.running = false; resolve('unbounded'); }, 150))]);
  assert.match(String(result), /did not quit within.*never force-kill/, 'ASSERT_HEAL_REFUSE bounded refusal');
  assert.equal(w.events.includes('launch'), false, 'ASSERT_HEAL_REFUSE never launches over Chrome');
  pass('Chrome refuses to exit: bounded stop, no force-kill or relaunch');
}
{
  // Restarted and attached, but the tabs check is lost. Chrome works, so the next call says so and carries on.
  const { w, heal, stall } = stalledWorld(); w.tabsFail = true; stall();
  await assert.rejects(heal.ensure(), /tabs check/, 'ASSERT_HEAL_TABS reconnect alone cannot prove recovery');
  w.tabsFail = false;
  let note: string | undefined;
  await assert.doesNotReject(async () => { note = await heal.ensure(); }, 'ASSERT_HEAL_ASKSOON the next call after a lost tabs check works');
  assert.match(String(note), /answers Gaddi again/);
  assert.equal(heal.status().state, 'connected');
  assert.equal(await heal.ensure(), undefined);
  w.skew += 31 * 60 * 1000;
  assert.equal(await heal.ensure(), undefined);
  assert.equal(w.events.filter(x => x === 'quit').length, 1, 'no second restart, not even after the restart guard ends');
  pass('restarted, attached, first tabs check lost: the next call works without a second restart');
}
{
  // Chrome refuses the first tab query while it restores the session: the same call asks again.
  const { w, heal, stall } = stalledWorld(); w.refuseTabs = 1; stall();
  assert.match(String(await heal.ensure()), /tabs check answered \(7 tabs\)/, 'a quick error right after the restart is asked again');
  assert.equal(w.events.filter(x => x === 'quit').length, 1);
  pass('a tab query refused during startup is asked again within the same call');
}
{
  const { w, heal, stall } = stalledWorld(); w.tabsFail = true; stall();
  await assert.rejects(heal.ensure(), /tabs check/, 'ASSERT_HEAL_TABS reconnect alone cannot prove recovery');
  assert.equal(heal.status().state, 'needs-owner');
  pass('recovery requires an answering tabs probe');
}
{
  const { w, heal } = stalledWorld(); w.connected = false; heal.detached();
  assert.equal(heal.status().state, 'disconnected');
  w.skew += 30;
  assert.equal(heal.status().state, 'stalled', 'ASSERT_HEAL_HOST absent host after grace');
  await heal.ensure();
  assert.ok(w.events.includes('quit'));
  pass('native host without respawn becomes stalled and recovers');
}

{
  const { heal } = stalledWorld();
  let wire = '';
  const emitter = new EventEmitter();
  const socket = Object.assign(emitter, { destroyed: false,
    write(line: string) { wire = line; }, destroy() { this.destroyed = true; emitter.emit('close'); } }) as unknown as Socket;
  const bridge = createBridge({ emit(event, data) {
    if (event === 'bridge.outcome') heal.outcome((data as { ok: boolean }).ok);
    if (event === 'bridge.detach') heal.detached();
  } });
  bridge.attach(socket, 'chrome');
  for (let n = 0; n < 3; n++) {
    const pending = bridge.request('chrome.tabs', {});
    const { id } = JSON.parse(wire);
    bridge.receive(socket, { id, error: { message: 'Chrome action timed out; inspect the page before retrying' } });
    await assert.rejects(pending, /timed out/);
  }
  assert.equal(heal.status().state, 'stalled', 'ASSERT_HEAL_STALL real native-host errors feed detection');
  assert.equal(bridge.status().connected, true, 'transport is alive while recovery reports stalled');
  pass('bridge maps native-host request-expired replies into stalled detection');
}
{
  const saved = process.env.GADDI_HOME;
  const home = fs.mkdtempSync(path.join(repo, 'tests/.state/restart-reservation-'));
  try {
    process.env.GADDI_HOME = home;
    assert.equal(chromeControls().reserveRestart(1000, 1800000), true);
    assert.equal(chromeControls().reserveRestart(2000, 1800000), false, 'fresh controller retains restart guard');
    assert.equal(chromeControls().reserveRestart(1801000, 1800000), true);
    await assert.rejects(chromeControls().quit(), /owner broker/, 'test broker cannot quit real Chrome');
    pass('durable restart guard survives new controller; test broker cannot quit owner Chrome');
  } finally {
    if (saved === undefined) delete process.env.GADDI_HOME; else process.env.GADDI_HOME = saved;
    fs.rmSync(home, { recursive: true, force: true });
  }
}
console.log(`== chrome heal: ${passed} passed, 0 failed`);
