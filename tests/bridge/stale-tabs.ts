import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import { isRecord } from '../../shared/protocol.ts';

// STALE-TAB with the actual broker sweep and use counting, a synthetic bridge and tab inventory. No broker process,
// Chrome or owner files. The page's own answer (extension/unsaved.ts) is tested in stale-browser.ts.
const source = fs.readFileSync(new URL('../../daemon/daemon.ts', import.meta.url), 'utf8');
const slice = (from: string, to: string) => {
  const start = source.indexOf(from), end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `source slice ${from}`);
  return source.slice(start, end);
};
const mutations: Record<string, [string, string]> = {
  MOVED_ON: ['opened - use.at >= STALE_AFTER', 'false'],
  COUNT: ['opened - use.at >= STALE_AFTER', 'opened - use.at >= STALE_AFTER - 1'],
  LAST_USER: ['!(use.by && liveSessions.has(use.by))', 'true'],
  LIVE_OWNER: ['![...liveSessions.keys()].some(key => sessions.get(key)?.owned.has(id))', 'true'],
  HANDED: ['!handed.has(id)', 'true'],
  NOTICE: ['!ownerNotices.live(id)', 'true'],
  APPROVAL: ['!approvals.list().pending.some(approval => approval.tab === id)', 'true'],
  UNSEEN: ['!lastUse.has(id)) noteUse(id, undefined)', '!lastUse.has(id)) lastUse.set(id, { at: -1000 })'],
  KEPT: ['if (use) use.at = opened; continue;', 'continue;'],
  QUIET: ['opened === staleCheckedAt || ', ''],
  RECHECK: ["typeof id !== 'number' || !stale(id)", "typeof id !== 'number' || !first.has(id)"],
  SHARED: ["policy.browser.window === 'shared' || ", ''],
  RETRY: ['const at = opened, connection', 'const at = staleCheckedAt = opened, connection'],
  REATTACH: ['handed.clear(); lastUse.clear();', ''],
};
const mutation = process.argv[2];
assert.ok(!mutation || mutations[mutation], 'known mutation');
let code = slice('// STALE-TAB: `opened` counts', 'function emit(') + slice('// STALE-TAB invariant:', 'let sweepPending = false;')
  + '\nfunction reattach(event = "bridge.attach") {\n' + slice("  if (event === 'bridge.attach') {", "  if (event === 'approval.pending')") + '\n}';
if (mutation) {
  const [before, after] = mutations[mutation];
  assert.equal(code.split(before).length, 2, `mutation ${mutation} exists once`);
  code = code.replace(before, after);
  // The re-check mutation judges every tab once, before the first close.
  if (mutation === 'RECHECK') code = code.replace('  // One tab per request:', '  const first = new Set(listed.map(tabId).filter(id => stale(id)));\n  // One tab per request:');
}
code = stripTypeScriptTypes(code);
let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  if (mutation && mutation !== name) return;
  try { await fn(); passed++; console.log(`PASS ASSERT_STALE_${name}`); }
  catch (error) { console.error(`FAIL ASSERT_STALE_${name}: ${String(error)}`); throw error; }
};
function fixture(window: 'own' | 'shared' = 'own') {
  const tabs = new Map<number, { id: number; url: string }>(), sessions = new Map<string, { owned: Set<number> }>();
  const liveSessions = new Map<string, number>(), unsaved = new Set<number>(), notices = new Set<number>(), pending: { tab: number }[] = [];
  const calls: any[] = [], audits: any[] = [];
  const hooks: { onClose?: () => void; fail?: boolean } = {};
  const world = vm.createContext({
    Date, isRecord, STALE_AFTER: 32, sessions, liveSessions, shown: new Set(), policy: { browser: { window } },
    bridge: { status: () => ({ connected: true }), connection: () => 'bridge', async request(method: string, params: any) {
      calls.push({ method, params });
      assert.equal(method, 'chrome.cleanup');
      if (hooks.fail) throw new Error('bridge down');
      if (!params.cleanup) return { tabs: [...tabs.values()] };
      assert.equal(params.cleanup, 'close-stale', 'a stale close always asks the page'); assert.equal(params.tabs.length, 1);
      const id = params.tabs[0]; hooks.onClose?.(); hooks.onClose = undefined;
      if (unsaved.has(id)) return { closed: [], failed: [{ tab: id, reason: 'entered' }] };
      tabs.delete(id); return { closed: [id], failed: [] };
    } },
    tabList: (result: any) => result.tabs, tabId: (tab: any) => tab.id, tabURL: (tab: any) => tab.url,
    cleanURL: (url: string) => url.split('?')[0], audit: (entry: any) => audits.push(entry), log: () => {},
    ownerNotices: { live: (id: number) => notices.has(id), closed() {}, reattached() {} },
    approvals: { list: () => ({ pending }) }, signinSecrets: { clear() {} }, noEffects: new Map(), chromeHeal: { attached() {} },
    queueMicrotask() {}, pushSandbox() {},
  });
  vm.runInContext(code, world);
  const run = (text: string) => vm.runInContext(text, world);
  return { tabs, sessions, liveSessions, unsaved, notices, pending, calls, audits, hooks,
    /** A tab last used now, by a chat or (none given) from the command line. */
    use(id: number, by?: string) { tabs.set(id, { id, url: `https://fixture.test/${id}?private` }); run(`noteUse(${id}, ${JSON.stringify(by)})`); },
    hand(id: number) { run(`handed.add(${id})`); },
    work(count: number) { run(`opened += ${count}`); },
    sweep: () => run('sweepStale()') as Promise<void>, reattach: () => run('reattach()'),
    closes: () => calls.filter(call => call.params.cleanup).length };
}
await test('MOVED_ON', async () => {
  // A command-line tab, and one of a chat that ended: both close, each with an audit line naming its clean URL.
  const f = fixture(); f.use(1); f.use(2, 'session:ended'); f.work(32); await f.sweep();
  assert.equal(f.tabs.size, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(f.audits.map(a => [a.method, a.tabs]))),
    [['stale.sweep', [{ tab: 1, url: 'https://fixture.test/1' }]], ['stale.sweep', [{ tab: 2, url: 'https://fixture.test/2' }]]]);
});
await test('COUNT', async () => {
  const f = fixture(); f.use(1); f.work(31); await f.sweep(); assert.equal(f.tabs.size, 1);
  f.use(1); f.work(31); await f.sweep(); assert.equal(f.tabs.size, 1, 'every use starts the count again');
});
await test('LAST_USER', async () => {
  // A live chat used it last, though ownership was forgotten (a reattach): it stays until that chat ends.
  const f = fixture(); f.use(1, 'session:live'); f.liveSessions.set('session:live', 1); f.work(500); await f.sweep();
  assert.equal(f.tabs.size, 1);
  f.liveSessions.clear(); f.work(1); await f.sweep(); assert.equal(f.tabs.size, 0);
});
await test('LIVE_OWNER', async () => {
  const f = fixture(); f.use(1); f.liveSessions.set('session:live', 1); f.sessions.set('session:live', { owned: new Set([1]) });
  f.work(500); await f.sweep(); assert.equal(f.tabs.size, 1);
});
await test('HANDED', async () => { const f = fixture(); f.use(1); f.hand(1); f.work(500); await f.sweep(); assert.equal(f.tabs.size, 1); });
await test('NOTICE', async () => { const f = fixture(); f.use(1); f.notices.add(1); f.work(500); await f.sweep(); assert.equal(f.tabs.size, 1); });
await test('APPROVAL', async () => { const f = fixture(); f.use(1); f.pending.push({ tab: 1 }); f.work(500); await f.sweep(); assert.equal(f.tabs.size, 1); });
await test('UNSEEN', async () => {
  // A popup, or any tab from before a broker restart: counted from the first time it is seen, never closed on sight.
  const f = fixture(); f.tabs.set(9, { id: 9, url: 'https://fixture.test/9' }); f.work(500); await f.sweep(); assert.equal(f.tabs.size, 1);
  f.work(32); await f.sweep(); assert.equal(f.tabs.size, 0);
});
await test('KEPT', async () => {
  // A page holding something unsaved stays, and is not asked again until as much work has passed again.
  const f = fixture(); f.use(1); f.unsaved.add(1); f.work(32); await f.sweep(); assert.equal(f.tabs.size, 1); assert.equal(f.audits.length, 0);
  f.work(1); await f.sweep(); assert.equal(f.closes(), 1);
  f.unsaved.clear(); f.work(31); await f.sweep(); assert.equal(f.tabs.size, 0);
});
await test('QUIET', async () => {
  // No work, no look: a night without agents asks Chrome nothing and closes nothing.
  const f = fixture(); f.use(1); f.work(5); await f.sweep(); const before = f.calls.length;
  for (let i = 0; i < 1000; i++) await f.sweep();
  assert.equal(f.calls.length, before); assert.equal(f.tabs.size, 1);
});
await test('RECHECK', async () => {
  const f = fixture(); f.use(1); f.use(2); f.work(32); f.hooks.onClose = () => f.use(2); await f.sweep();
  assert.deepEqual([...f.tabs.keys()], [2], 'used while the first was closing: stays');
});
await test('SHARED', async () => { const f = fixture('shared'); f.use(1); f.work(500); await f.sweep(); assert.equal(f.tabs.size, 1); });
await test('RETRY', async () => {
  const f = fixture(); f.use(1); f.work(32); f.hooks.fail = true; await f.sweep().catch(() => {});
  f.hooks.fail = false; await f.sweep(); assert.equal(f.tabs.size, 0, 'a failed sweep is tried again without new work');
});
await test('REATTACH', async () => {
  // Chrome may reuse tab numbers after a restart: a count from before it closes nothing after it.
  const f = fixture(); f.use(1); f.work(500); f.reattach(); await f.sweep(); assert.equal(f.tabs.size, 1);
});
console.log(`== stale tabs: ${passed} passed, 0 failed`);
