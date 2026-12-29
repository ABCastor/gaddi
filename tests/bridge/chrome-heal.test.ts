import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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
  wakefirst: ['if (await wakeChrome() && await wait(limits.probeWaitMs)', 'if (false && await wait(limits.probeWaitMs)'],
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
  profileflag: ["`--profile-directory=${profile.directory}`, '--restore-last-session'", "'--restore-last-session'"],
  missingquit: ["catch (error) { return owner(error instanceof Error ? error.message : 'Chosen Chrome profile is unavailable; Gaddi did not open Chrome.'); }", 'catch { profile = undefined; }'],
  missingstall: ["catch (error) { return owner(error instanceof Error ? error.message : 'Chosen Chrome profile is unavailable; Chrome was left untouched.'); }", 'catch { profile = undefined; }'],
  fallbackother: ['throw new Error(`Chosen Chrome profile "${wanted}" no longer exists${available}. Gaddi did not open another profile. Update browser.profile in policy.json or open Chrome yourself.`);', 'if (profiles.length) return profiles[0]; throw new Error("none");'],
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
const { createChromeHeal, mainChromePid, mainChromeRunning, chromeControls, resolveChromeProfile, formatChromeProfile, chromeLaunchCommand, GADDI_EXTENSION_ID } = await import(pathToFileURL(source).href) as typeof import('../../daemon/chrome-heal.ts');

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
  assert.equal(mainChromePid(`${disposable}\n${helper}\n  715 ${exe} --restore-last-session`, exe), 715, 'only his Chrome is ever woken');
  assert.equal(mainChromePid([disposable, helper, headless].join('\n'), exe), undefined);
  assert.equal(mainChromeRunning(`  100 ${exe} --profile-directory=Default --restore-last-session`, exe), true);
  assert.equal(mainChromeRunning(`  100 ${exe} --profile-directory=Profile 2 --restore-last-session`, exe), true);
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
function stalledWorld(refuses = false, wakes?: 'answers' | 'silent' | 'fails') {
  const w = { connected: true, running: true, events: [] as string[], skew: 0, hung: false, tabsFail: false, refuseTabs: 0 };
  const heal = createChromeHeal({
    connected: () => w.connected, chromeRunning: async () => w.running,
    quit: async () => { w.events.push('quit'); if (!refuses) { w.running = false; w.connected = false; } },
    launch: async () => { w.events.push('launch'); w.running = true; w.hung = false; w.connected = true; heal.attached(); },
    ...(wakes ? { wake: async () => {
      w.events.push('wake');
      if (wakes === 'fails') throw new Error('ps unavailable');
      if (wakes === 'answers') w.hung = false;
      return true;
    } } : {}),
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
  // Chrome paused by macOS (memory ran out): waking it is enough, also inside the restart cooldown; nothing is quit.
  const { w, heal, stall } = stalledWorld(false, 'answers');
  for (let round = 0; round < 2; round++) {
    stall();
    assert.match(String(await heal.ensure()), /woke it and it answers again; nothing was restarted/, 'ASSERT_HEAL_WAKE a paused Chrome is woken');
    assert.equal(heal.status().state, 'connected');
  }
  assert.deepEqual(w.events, ['tabs', 'wake', 'tabs', 'tabs', 'wake', 'tabs'], 'ASSERT_HEAL_WAKE no audit, quit or launch');
  for (const kind of ['silent', 'fails'] as const) {
    const hung = stalledWorld(false, kind); hung.stall();
    assert.match(String(await hung.heal.ensure()), /gracefully restarted/, 'a Chrome that waking does not help is still restarted');
    assert.equal(hung.w.events.filter(x => x === 'quit').length, 1);
  }
  pass('a paused Chrome is woken instead of restarted; one that stays silent is still restarted');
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

// 11. Extension ID constant matches extension/manifest.json key, and launch command pins --profile-directory + --restore-last-session.
{
  const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'extension/manifest.json'), 'utf8')) as { key: string };
  const derivedId = [...crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32)]
    .map(c => String.fromCharCode(97 + parseInt(c, 16))).join('');
  assert.equal(GADDI_EXTENSION_ID, derivedId, 'extension ID matches manifest key');
  assert.deepEqual(
    chromeLaunchCommand('/Applications/Google Chrome.app', { directory: 'Default', name: 'Alex' }),
    ['/usr/bin/open', '-g', '-a', '/Applications/Google Chrome.app', '--args', '--profile-directory=Default', '--restore-last-session'],
    'ASSERT_HEAL_PROFILEFLAG production launch pins profile directory and restores last session',
  );
  assert.deepEqual(
    chromeLaunchCommand('/Applications/Google Chrome.app', { directory: 'Profile 2', name: 'Family' }),
    ['/usr/bin/open', '-g', '-a', '/Applications/Google Chrome.app', '--args', '--profile-directory=Profile 2', '--restore-last-session'],
    'ASSERT_HEAL_PROFILEFLAG spaces in profile folder stay a single argument',
  );
  assert.equal(formatChromeProfile({ directory: 'Default', name: 'Alex' }), 'Alex (Default)');
  assert.equal(formatChromeProfile({ directory: 'Default', name: 'Default' }), 'Default');
  assert.equal(formatChromeProfile({ directory: 'Default' }), 'Default');
  pass('extension ID, launch arguments and profile labels');
}

// 12. Profile resolution: default picks the profile with Gaddi installed even when another profile was last used;
// explicit setting matches folder or display name; missing or ambiguous profiles refuse and never leak emails.
{
  const dir = fs.mkdtempSync(path.join(repo, 'tests/.state/profile-resolve-'));
  const writeProfile = (folder: string, prefFile?: 'Secure Preferences' | 'Preferences', state?: number) => {
    const p = path.join(dir, folder);
    fs.mkdirSync(p, { recursive: true });
    if (prefFile && state !== undefined) {
      fs.writeFileSync(path.join(p, prefFile), JSON.stringify({ extensions: { settings: { [GADDI_EXTENSION_ID]: { state } } } }));
    }
  };
  const writeLocalState = (infoCache: Record<string, unknown>, lastUsed = 'Profile 2') => {
    fs.writeFileSync(path.join(dir, 'Local State'), JSON.stringify({
      profile: { last_used: lastUsed, last_active_profiles: [lastUsed], info_cache: infoCache },
    }));
  };
  try {
    writeProfile('Default', 'Secure Preferences', 1);
    writeProfile('Profile 2');
    writeLocalState({
      Default: { name: 'Alex', user_name: 'private-alex@example.test' },
      'Profile 2': { name: 'Family', user_name: 'private-family@example.test' },
      '../escape': { name: 'Bad' },
    }, 'Profile 2');

    // Auto-select picks Alex (Default) even though Profile 2 was last used.
    const auto = resolveChromeProfile({ userDataDir: dir });
    assert.deepEqual(auto, { directory: 'Default', name: 'Alex' });
    assert.ok(!JSON.stringify(auto).includes('@example.test'), 'emails never returned');

    // Explicit match by display name (case-insensitive) and by folder.
    assert.deepEqual(resolveChromeProfile({ userDataDir: dir, configured: 'alex' }), { directory: 'Default', name: 'Alex' });
    assert.deepEqual(resolveChromeProfile({ userDataDir: dir, configured: 'Default' }), { directory: 'Default', name: 'Alex' });
    assert.deepEqual(resolveChromeProfile({ userDataDir: dir, configured: 'Profile 2' }), { directory: 'Profile 2', name: 'Family' });

    // Missing profile refuses cleanly, names available profiles, never opens another profile, never leaks emails.
    let missingMsg = '';
    assert.throws(() => resolveChromeProfile({ userDataDir: dir, configured: 'Work' }), err => {
      missingMsg = err instanceof Error ? err.message : String(err);
      return /Chosen Chrome profile "Work" no longer exists.*did not open another profile/.test(missingMsg);
    }, 'ASSERT_HEAL_MISSING_PROFILE missing configured profile must refuse');
    assert.match(missingMsg, /Alex \(Default\)/);
    assert.match(missingMsg, /Family \(Profile 2\)/);
    assert.ok(!missingMsg.includes('@example.test'), 'emails never appear in errors');

    // Stale Local State entry whose folder was removed on disk counts as missing.
    fs.rmSync(path.join(dir, 'Default'), { recursive: true, force: true });
    assert.throws(() => resolveChromeProfile({ userDataDir: dir, configured: 'Alex' }),
      /Chosen Chrome profile "Alex" no longer exists.*did not open another profile/,
      'ASSERT_HEAL_MISSING_PROFILE deleted profile folder on disk counts as missing');

    // Uninstalled tombstone (state 2) is ignored; Preferences fallback works; enabled beats disabled.
    writeProfile('Default', 'Secure Preferences', 2);
    fs.writeFileSync(path.join(dir, 'Default', 'Preferences'), JSON.stringify({ extensions: { settings: { [GADDI_EXTENSION_ID]: { state: 1 } } } }));
    assert.deepEqual(resolveChromeProfile({ userDataDir: dir }), { directory: 'Default', name: 'Alex' });
    fs.writeFileSync(path.join(dir, 'Profile 2', 'Secure Preferences'), JSON.stringify({ extensions: { settings: { [GADDI_EXTENSION_ID]: { state: 0 } } } }));
    assert.deepEqual(resolveChromeProfile({ userDataDir: dir }), { directory: 'Default', name: 'Alex' });

    // Ambiguous: Gaddi enabled in both profiles refuses instead of guessing.
    fs.writeFileSync(path.join(dir, 'Profile 2', 'Secure Preferences'), JSON.stringify({ extensions: { settings: { [GADDI_EXTENSION_ID]: { state: 1 } } } }));
    assert.throws(() => resolveChromeProfile({ userDataDir: dir }), /installed in more than one Chrome profile/);

    // Neither profile has Gaddi: multiple profiles refuses instead of guessing; single profile succeeds.
    fs.rmSync(path.join(dir, 'Default', 'Preferences'));
    fs.rmSync(path.join(dir, 'Profile 2', 'Secure Preferences'));
    assert.throws(() => resolveChromeProfile({ userDataDir: dir }), /multiple profiles.*could not tell/);
    writeLocalState({ Default: { name: 'Alex' } }, 'Default');
    assert.deepEqual(resolveChromeProfile({ userDataDir: dir }), { directory: 'Default', name: 'Alex' });

    pass('profile resolution: extension default, explicit name/folder, missing refusal, ambiguity refusal, no emails');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 13. Recovery state machine: reopen and stall restart pass the resolved profile, name it plainly,
// and refuse before launching or quitting when the chosen profile no longer exists.
{
  const target = { directory: 'Default', name: 'Alex' };
  const launched: unknown[] = [];
  const notices: string[] = [];
  let connected = false, running = false;
  const heal = createChromeHeal({
    connected: () => connected,
    chromeRunning: async () => running,
    resolveProfile: () => target,
    launch: async profile => {
      launched.push(profile); running = true;
      setTimeout(() => { connected = true; heal.attached(); }, 15);
    },
    tabCount: async () => 5,
    notify: text => { notices.push(text); },
    limits,
  });
  const note = await heal.ensure();
  assert.deepEqual(launched, [target], 'reopen passes chosen profile to launch');
  assert.match(String(note), /reopened it with profile Alex \(Default\) and its last session; 5 tabs open again/);
  assert.match(notices[0], /profile Alex \(Default\)/);
  assert.deepEqual(heal.status().lastRecovery?.profile, target);

  // Missing profile on reopen: refuses before launching and consumes no relaunch slot.
  let missingLaunches = 0;
  const missingReopen = createChromeHeal({
    connected: () => false,
    chromeRunning: async () => false,
    resolveProfile: () => { throw new Error('Chosen Chrome profile "Alex" no longer exists. Gaddi did not open another profile.'); },
    launch: async () => { missingLaunches++; },
    notify: () => {},
    limits,
  });
  await assert.rejects(missingReopen.ensure(), /Chosen Chrome profile "Alex" no longer exists.*did not open another profile/, 'ASSERT_HEAL_MISSING_REOPEN');
  assert.equal(missingLaunches, 0, 'ASSERT_HEAL_MISSING_REOPEN never launches Chrome when chosen profile is missing');

  // Stall restart: passes resolved profile to launch and audit, names profile plainly.
  const events: string[] = [];
  const audited: unknown[] = [];
  let sConn = true, sRun = true, sHung = true;
  const stallHeal = createChromeHeal({
    connected: () => sConn,
    chromeRunning: async () => sRun,
    resolveProfile: () => target,
    quit: async () => { events.push('quit'); sRun = false; sConn = false; },
    launch: async profile => { events.push(`launch:${profile?.directory}`); sRun = true; sHung = false; sConn = true; stallHeal.attached(); },
    auditRestart: (_at, _reason, profile) => { audited.push(profile); },
    tabCount: async () => sHung ? new Promise<number>(() => {}) : 3,
    notify: text => { events.push(`notice:${text}`); },
    limits: { ...limits, quitWaitMs: 30 },
  });
  for (let n = 0; n < 3; n++) stallHeal.outcome(false);
  const stallNote = await stallHeal.ensure();
  assert.match(String(stallNote), /gracefully restarted it with profile Alex \(Default\) and its last session\. The tabs check answered \(3 tabs\)/);
  assert.deepEqual(audited, [target]);
  assert.ok(events.includes('launch:Default'));
  assert.ok(events.some(e => e.startsWith('notice:') && e.includes('profile Alex (Default)')));

  // Missing profile on stall restart: refuses BEFORE reserving restart or quitting Chrome.
  let reserved = 0, quits = 0, launches = 0;
  const missingStall = createChromeHeal({
    connected: () => true,
    chromeRunning: async () => true,
    resolveProfile: () => { throw new Error('Chosen Chrome profile "Alex" no longer exists. Gaddi did not open another profile.'); },
    reserveRestart: () => { reserved++; return true; },
    quit: async () => { quits++; },
    launch: async () => { launches++; },
    tabCount: async () => new Promise<number>(() => {}),
    notify: () => {},
    limits: { ...limits, quitWaitMs: 30 },
  });
  for (let n = 0; n < 3; n++) missingStall.outcome(false);
  await assert.rejects(missingStall.ensure(), /Chosen Chrome profile "Alex" no longer exists/, 'ASSERT_HEAL_MISSING_STALL');
  assert.equal(reserved, 0, 'ASSERT_HEAL_MISSING_STALL restart cooldown not burned');
  assert.equal(quits, 0, 'ASSERT_HEAL_MISSING_STALL Chrome is never quit when chosen profile is missing');
  assert.equal(launches, 0, 'ASSERT_HEAL_MISSING_STALL Chrome is never launched when chosen profile is missing');

  pass('reopen and stall restart report the chosen profile and refuse before quitting or launching when missing');
}

// 14. chromeControls: test broker never reads real Chrome Local State unless GADDI_CHROME_USER_DATA_DIR is supplied;
// passes --profile-directory to test launcher; GADDI_CHROME_QUIT works only when paired with test probe and launcher.
{
  const saved = { ...process.env };
  const dir = fs.mkdtempSync(path.join(repo, 'tests/.state/controls-profile-'));
  const logFile = path.join(dir, 'args.json');
  const script = path.join(dir, 'record.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)));`);
  fs.mkdirSync(path.join(dir, 'Default'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Alex' } } } }));
  try {
    for (const k of ['GADDI_HOME', 'GADDI_CHROME_PROBE', 'GADDI_CHROME_LAUNCH', 'GADDI_CHROME_QUIT', 'GADDI_CHROME_USER_DATA_DIR']) delete process.env[k];
    process.env.GADDI_HOME = path.join(dir, 'home');
    process.env.GADDI_CHROME_PROBE = JSON.stringify(['/usr/bin/false']);
    process.env.GADDI_CHROME_LAUNCH = JSON.stringify([process.execPath, script]);
    assert.equal(chromeControls().resolveProfile, undefined, 'test broker without userDataDir never reads real Chrome');
    process.env.GADDI_CHROME_USER_DATA_DIR = dir;
    const ctrl = chromeControls({ profile: 'Alex' });
    const resolved = ctrl.resolveProfile?.();
    assert.deepEqual(resolved, { directory: 'Default', name: 'Alex' });
    await ctrl.launch(resolved);
    assert.deepEqual(JSON.parse(fs.readFileSync(logFile, 'utf8')), ['--profile-directory=Default']);
    await assert.rejects(ctrl.quit(), /owner broker/, 'without GADDI_CHROME_QUIT test broker still cannot quit');
    process.env.GADDI_CHROME_QUIT = JSON.stringify(['/usr/bin/true']);
    await assert.doesNotReject(chromeControls({ profile: 'Alex' }).quit());
    pass('chromeControls isolates Local State, passes --profile-directory and guards quit');
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
console.log(`== chrome heal: ${passed} passed, 0 failed`);
