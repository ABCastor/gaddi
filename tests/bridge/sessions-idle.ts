import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import { isRecord } from '../../shared/protocol.ts';

// TAB-LIFECYCLE with the actual broker sweep, tab bookkeeping and forwarding code, a deterministic clock, a synthetic
// bridge and tab inventory. No broker process, Chrome or owner files. Time is moved by days here: the point is that
// time alone never closes a tab (the 4 Dec 2026 loss: a live chat's half-filled form closed after 15 quiet minutes).
const source = fs.readFileSync(new URL('../../daemon/daemon.ts', import.meta.url), 'utf8');
const slice = (from: string, to: string) => {
  const start = source.indexOf(from), end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `source slice ${from}`);
  return source.slice(start, end);
};
const sweep = slice('async function sweepSessions()', 'let sweepPending = false;');
const browser = slice('async function browserCall(', '// ---------------------------------------------------------------- session grants');
const keep = slice('// TAB-LIFECYCLE: what an agent may do', 'function forgetClosed(');
const attach = slice("  if (event === 'bridge.attach') {", "  if (event === 'approval.pending')");
const DAY = 24 * 60 * 60 * 1000;
// Each mutation is one or more [before, after] edits; a rule enforced twice (the candidate list and the re-check right
// before closing) is broken in both places.
const mutations: Record<string, [string, string] | [string, string][]> = {
  IDLE_KEEPS: ['(session: Session) => session.endedAt !== undefined && now - session.endedAt >= SESSION_END_MS',
    '(session: Session) => session.endedAt !== undefined ? now - session.endedAt >= SESSION_END_MS : now - session.lastActivity >= 900000'],
  ORPHAN_KEEPS: [['session.owned.has(id) && !shown', '!shown'], ['session.owned.has(t.tab) && !shown', '!shown']],
  END_GRACE: ['now - session.endedAt >= SESSION_END_MS', 'true'],
  ENDED_CLOSES: ["return typeof id === 'number' && session.owned.has(id) && !shown.has(id) && !liveOwner(id);", 'return false;'],
  EVAL_WRITE: ["method === 'eval' && params.write !== true", "method === 'eval'"],
  READS_DISPOSABLE: ["DISPOSABLE_METHODS.has(method) || method === 'eval' && params.write !== true", 'false'],
  LIVE_OWNER: ['(id: number) => [...sessions.values()].some(session => !hasEnded(session) && session.owned.has(id))', '(id: number) => false'],
  RECHECK: ['.filter(t => session.owned.has(t.tab) && !shown.has(t.tab) && !liveOwner(t.tab))', ''],
  REATTACH: ['for (const session of sessions.values()) session.owned.clear();', 'void sessions;'],
  BATCH: ['offset += 100', 'offset += 101'],
  CLOSED_ONLY: ['forgetClosed(shared ? batch.map(t => t.tab) : ids);', 'forgetClosed(batch.map(t => t.tab));'],
  SHARED: ["return typeof group === 'string' && group.startsWith(AGENT_GROUP_PREFIX);", 'return true;'],
};
const mutation = process.argv[2];
assert.ok(!mutation || mutations[mutation], 'known mutation');
let code = keep + sweep + browser + '\nfunction reattach(event = "bridge.attach") {\n' + attach + '\n}';
if (mutation) {
  const edits = mutations[mutation];
  for (const [before, after] of (Array.isArray(edits[0]) ? edits : [edits]) as [string, string][]) {
    assert.ok(code.includes(before), `mutation ${mutation} exists`);
    code = code.replaceAll(before, after);
  }
}
code = stripTypeScriptTypes(code);
let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  if (mutation && mutation !== name) return;
  try { await fn(); passed++; console.log(`PASS ASSERT_LIFECYCLE_${name}`); }
  catch (error) { console.error(`FAIL ASSERT_LIFECYCLE_${name}: ${String(error)}`); throw error; }
};
type Tab = { id: number; url: string; group?: string };
function fixture(window: 'own' | 'shared' = 'own') {
  let now = 10000000;
  const tabs = new Map<number, Tab>();
  const sessions = new Map<string, { caller: string; owned: Set<number>; lastActivity: number; endedAt?: number }>();
  const shown = new Set<number>();
  const calls: { method: string; params: any }[] = [], audits: any[] = [], forgotten: number[] = [];
  let failClose = false, onClose: (() => void) | undefined;
  const policy = { browser: { window, show: 'attention' } };
  const listed = () => ({ tabs: [...tabs.values()] });
  const close = (params: any) => {
    assert.ok(params.tabs.length <= 100, 'bridge batch cap');
    onClose?.(); onClose = undefined;
    if (failClose) return { closed: [], failed: params.tabs };
    for (const id of params.tabs) tabs.delete(id);
    return { closed: params.tabs, failed: [] };
  };
  const bridge = {
    status: () => ({ connected: true }), connection: () => 'bridge',
    async request(method: string, params: any) {
      calls.push({ method, params });
      if (method === 'chrome.tabs' || method === 'chrome.cleanup' && !params.cleanup) return listed();
      if (method === 'chrome.cleanup') { assert.equal(params.cleanup, 'close', 'maintenance only closes eligible tabs'); return close(params); }
      if (method === 'chrome.close') return close(params);
      if (method === 'chrome.open') { const tab = { id: 100, url: params.url, group: '● agent · fixture' }; tabs.set(100, tab); return tab; }
      if (method === 'chrome.eval') return { value: 1 };
      throw new Error(`unexpected ${method}`);
    },
  };
  const world = vm.createContext({
    Date: class extends Date { static now() { return now; } }, bridge, policy, sessions, shown, isRecord,
    SESSION_END_MS: 120000, SESSION_TAB_LIMIT: 512, AGENT_GROUP_PREFIX: '● ',
    tabList: (result: any) => result.tabs, tabFields: (tab: any) => tab, tabId: (tab: any) => tab.id,
    tabURL: (tab: any) => tab.url, tabObject: (tab: any) => tab, cleanURL: (url: string) => url.split('?')[0],
    audit: (entry: any) => audits.push(entry), log: () => {},
    forgetClosed: (ids: number[]) => { forgotten.push(...ids); for (const id of ids) { shown.delete(id); for (const session of sessions.values()) session.owned.delete(id); } },
    touchSession: () => { const session = sessions.get('action') ?? { caller: 'agent', owned: new Set<number>(), lastActivity: now }; session.lastActivity = now; sessions.set('action', session); return session; },
    noEffects: new Map(), navigationURL: (url: string) => url, groupTitle: () => '● Fixture',
    requiredString: (value: string) => value, gate: async () => {}, checkNavigation: () => ({}), zoneNavigation: (check: unknown) => check, checkEval: () => ({}),
    signinSecrets: { redact: (value: unknown) => value },
    // OWNER-NEEDED bookkeeping (daemon/owner-needed.ts, tested by tests/signin/owner-needed.test.sh): no live notices here.
    ownerNotices: { size: () => 0, present() {}, closed() {}, reattached() {}, signin() {}, live: () => false },
    // GRANT-ORIGIN's per-chat site list (display only, tested by tests/gates/session-grant.test.sh) and its session key.
    noteSite: () => {}, grantSession: () => undefined,
    // A reattach also tells Chrome recovery the extension is back (daemon/chrome-heal.ts).
    chromeHeal: { attached: () => {}, ensure: async () => null, status: () => ({}) },
  });
  vm.runInContext(code, world);
  return { tabs, sessions, shown, calls, audits, policy, forgotten,
    advance(ms: number) { now += ms; }, now: () => now,
    add(id: number, group: string | undefined = '● agent · fixture') { tabs.set(id, { id, url: `https://fixture.test/${id}?private`, group }); },
    session(key: string, owned: number[], ended = false) {
      sessions.set(key, { caller: key, owned: new Set(owned), lastActivity: now, ...(ended ? { endedAt: now } : {}) });
    },
    failClose() { failClose = true; }, onClose(fn: () => void) { onClose = fn; },
    sweep: () => vm.runInContext('sweepSessions()', world) as Promise<void>,
    reattach: () => vm.runInContext('reattach()', world),
    async action(method: string, id: number, extra: Record<string, unknown> = {}) {
      world.actionMethod = method; world.actionParams = { tab: id, url: 'https://fixture.test/new', expression: '1', ...extra };
      return vm.runInContext("browserCall(actionMethod, actionParams, {caller:'agent'})", world);
    },
  };
}
await test('IDLE_KEEPS', async () => {
  // A chat that opened tabs and then went quiet for a month, without ending: nothing of its closes.
  const f = fixture(); f.add(1); f.add(2); f.session('quiet', [1, 2]);
  for (let day = 0; day < 30; day++) { f.advance(DAY); await f.sweep(); }
  assert.equal(f.tabs.size, 2);
  assert.ok(f.calls.every(call => !call.params.cleanup && call.method !== 'chrome.close'), 'no close was even attempted');
});
await test('ORPHAN_KEEPS', async () => {
  // A tab no chat owns (a page's popup, a broker restart, a reattach) is never closed, even while a sweep runs for an
  // ended chat right next to it.
  const f = fixture(); f.add(1); f.add(2); f.session('ended', [2], true);
  f.advance(30 * DAY); await f.sweep();
  assert.ok(f.tabs.has(1), 'the orphan stays'); assert.ok(!f.tabs.has(2), 'the ended chat\'s read-only tab goes');
});
await test('END_GRACE', async () => {
  const f = fixture(); f.add(1); f.session('ended', [1], true);
  await f.sweep(); f.advance(119999); await f.sweep(); assert.equal(f.tabs.size, 1, 'kept through the grace');
  f.advance(1); await f.sweep(); assert.equal(f.tabs.size, 0);
});
await test('ENDED_CLOSES', async () => {
  // The positive control: a tab an agent opened and only read closes once its chat has explicitly ended, and the audit
  // names it with its clean URL.
  const f = fixture(); f.add(1); f.session('ended', [1], true); f.advance(120000); await f.sweep();
  assert.equal(f.tabs.size, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(f.audits[0].tabs)), [{ tab: 1, url: 'https://fixture.test/1' }]);
  assert.equal(f.sessions.size, 0, 'the ended chat is forgotten after its sweep');
});
await test('EVAL_WRITE', async () => {
  // A writing script makes the tab the user's; a read-only one does not. The mark comes before the action runs, so
  // even a call that fails halfway (here the fixture cannot run a writing script at all) keeps its tab.
  const f = fixture(); f.add(1); f.add(2);
  await f.action('eval', 1, { write: true }).catch(() => {}); await f.action('eval', 2);
  f.sessions.get('action')!.owned = new Set([1, 2]); f.sessions.get('action')!.endedAt = f.now();
  f.advance(120000); await f.sweep();
  assert.ok(f.tabs.has(1), 'written-to tab stays'); assert.ok(!f.tabs.has(2), 'read-only tab goes');
});
await test('READS_DISPOSABLE', async () => {
  // Reading, waiting, screenshots and navigation leave a tab closable at the chat's end (the explicit list).
  const f = fixture(); f.add(1);
  await f.action('eval', 1);
  assert.ok(!f.shown.has(1), 'a read-only eval does not keep the tab');
});
await test('LIVE_OWNER', async () => {
  const f = fixture(); f.add(1); f.session('ended', [1], true); f.session('live', [1]);
  f.advance(30 * DAY); await f.sweep(); assert.equal(f.tabs.size, 1);
});
await test('RECHECK', async () => {
  // Another chat types into a tab while the sweep is closing the batch before it: that tab is not closed.
  const f = fixture(); const ids = []; for (let id = 1; id <= 101; id++) { f.add(id); ids.push(id); }
  f.session('ended', ids, true); f.advance(120000);
  f.onClose(() => f.shown.add(101));
  await f.sweep(); assert.deepEqual([...f.tabs.keys()], [101]);
});
await test('REATTACH', async () => {
  // Chrome may reuse tab numbers after a restart: ownership from before a reattach never closes anything after it.
  const f = fixture(); f.add(1); f.session('ended', [1], true); f.advance(120000);
  f.reattach(); await f.sweep(); assert.equal(f.tabs.size, 1);
});
await test('BATCH', async () => {
  const f = fixture(); const ids = []; for (let id = 1; id <= 205; id++) { f.add(id); ids.push(id); }
  f.session('ended', ids, true); f.advance(120000); await f.sweep(); assert.equal(f.tabs.size, 0);
  assert.deepEqual(f.calls.filter(call => call.params.cleanup === 'close').map(call => call.params.tabs.length), [100, 100, 5]);
});
await test('CLOSED_ONLY', async () => {
  // A tab Chrome refused to close (Gaddi's window: he is looking at it, or moved it) is reported nowhere as closed: no
  // audit line, and it is not forgotten as closed (which would also withdraw an owner notice on it).
  const f = fixture(); f.add(1); f.session('ended', [1], true); f.advance(120000); f.failClose(); await f.sweep();
  assert.equal(f.tabs.size, 1); assert.equal(f.audits.length, 0); assert.deepEqual(f.forgotten, []);
});
await test('SHARED', async () => {
  // In the user's own window, only tabs still in an agent group are candidates; one he moved out stays.
  const f = fixture('shared'); f.add(1); f.add(2, 'Personal'); f.session('ended', [1, 2], true); f.advance(120000); await f.sweep();
  assert.ok(!f.tabs.has(1)); assert.ok(f.tabs.has(2), 'moved out of the agent group: his');
  assert.ok(f.calls.some(call => call.method === 'chrome.close') && !f.calls.some(call => call.params.cleanup), 'shared mode closes through chrome.close');
});
console.log(`== tab lifecycle: ${passed} passed, 0 failed`);
