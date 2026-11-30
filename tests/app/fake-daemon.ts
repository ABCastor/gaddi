// Isolated fixture server. It neither imports daemon code nor touches browser/keychain state.
import net from 'node:net';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const socketPath = process.env.GADDI_SOCKET;
// Either home is disposable; the point is that the live broker's socket can never be named.
if (!socketPath || !(socketPath.includes('/tests/.state/') || /^\/tmp\/gaddi-test-[^/]+$/.test(socketPath)))
  throw new Error('GADDI_SOCKET must be under tests/.state/ or /tmp/gaddi-test-*');
const mode = process.env.GADDI_FAKE_MODE || 'normal';
const record = process.env.GADDI_FAKE_RECORD;
let subscriptions = 0;
const connections = new Set<net.Socket>();
const approval = (id: string, caller = 'Café task', remote = false) => ({ id, kind: 'click', tab: 42, caller,
  url: 'https://example.test/cart', detail: 'click Pay café', reason: 'checkout action',
  status: 'pending', expiresAt: new Date(Date.now() + 600_000).toISOString(), ...(remote ? { remote: true } : {}) });
// The first waiting request is one the user's other device may also answer, as the real broker flags it.
const pending = [approval('existing', 'Already pending', true)];
// Phone approval: off, with a key waiting; and one request it answered earlier.
const fingerprint = 'abcdef0123456789'.repeat(4);
const answered = { id: 'answered1', kind: 'click', tab: 42, caller: 'Marcus task', url: 'https://example.test/shop', detail: 'Post',
  reason: 'verb:post', status: 'used', by: 'remote', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(),
  decidedAt: new Date().toISOString(), resolvedAt: new Date().toISOString(), usedAt: new Date().toISOString() };
// One active session grant rides along with every approvals snapshot, as the real broker sends it.
const grants = [{ id: 'g1', caller: 'Café task', label: 'Update the profile', rules: ['upload https://example.test/profile'],
  createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString(), mine: false }];
let malformedSent = false;
// OWNER-NEEDED: one live notice, then withdrawn; two malformed rows (a URL path and query, a multi-line reason) are dropped.
const notice = (id: string, origin: string, reason = 'finish signing in (security key, passkey or phone)') => ({ id, tab: 42, origin, step: 'password', reason,
  expiresAt: new Date(Date.now() + 600_000).toISOString() });
let notices = [notice('own-key', 'https://example.test'), notice('own-leak', 'https://example.test/u/2fa?user=CANARY_NOTICE_QUERY'),
  notice('own-lines', 'https://example.test', 'line one\nCANARY_NOTICE_LINE')];
const started = Date.now();
// KIND-SETTINGS: the switches as the broker reports them, rebuilt here without broker code. Upload and signin sites are
// the remembered lists. Mode `kinds` starts with scripts allowed and one checkout site; every other mode starts at ask.
const SWITCHES = ['script', 'checkout', 'upload', 'delete', 'post', 'signin'], LISTED = ['script', 'checkout', 'delete', 'post'];
type KindSettings = Record<string, { mode?: string; sites?: string[] }>;
let kindSettings: KindSettings = mode === 'kinds' ? { script: { mode: 'allow' }, checkout: { sites: ['https://shop.example.test'] } } : {};
const asked: Record<string, number> = { script: 19, checkout: 9, upload: 5, delete: 4, post: 0, signin: 1, money: 2, send: 1, account: 0, extension: 0, custom: 3 };
let refuseNext = false, lieNext = false;
const subscribers = new Set<net.Socket>();
function kindsCanonical(settings: KindSettings) {
  const lines: string[] = [];
  for (const kind of SWITCHES) {
    if (settings[kind]?.mode === 'allow') lines.push(`${kind}=allow`);
    for (const site of new Set(settings[kind]?.sites ?? [])) lines.push(`${kind}@${site}`);
  }
  return lines.sort().join('\n');
}
const kindsDigest = (settings: KindSettings) => crypto.createHash('sha256').update(kindsCanonical(settings), 'utf8').digest('hex');
const kindsLoosen = (now: KindSettings, next: KindSettings) => SWITCHES.some(kind => next[kind]?.mode === 'allow' && now[kind]?.mode !== 'allow'
  || (next[kind]?.sites ?? []).some(site => !(now[kind]?.sites ?? []).includes(site)));
function kindsView() {
  return { switches: SWITCHES.map(kind => ({ kind, mode: kindSettings[kind]?.mode ?? 'ask', asked7d: asked[kind],
      sites: kind === 'upload' ? ['https://uploads.example.test:8443'] : kind === 'signin' ? ['https://remembered.example.test:8443'] : kindSettings[kind]?.sites ?? [],
      ...(kind === 'upload' ? { sitesFrom: 'uploads.remember' } : kind === 'signin' ? { sitesFrom: 'signin.remember' } : {}) })),
    alwaysAsks: ['money', 'send', 'account', 'extension', 'custom'].map(kind => ({ kind, asked7d: asked[kind] })),
    settings: kindSettings, canonical: kindsCanonical(kindSettings), digest: kindsDigest(kindSettings) };
}
function proposed(value: unknown): KindSettings {
  assert(value !== null && typeof value === 'object' && !Array.isArray(value));
  for (const [kind, entry] of Object.entries(value)) {
    assert(SWITCHES.includes(kind) && entry && typeof entry === 'object');
    for (const key of Object.keys(entry)) assert(key === 'mode' || key === 'sites' && LISTED.includes(kind), `${kind}.${key}`);
  }
  return value as KindSettings;
}
function kindsChanged() { for (const socket of subscribers) event(socket, 'kinds.changed', kindsView()); }
function log(value: unknown) { if (record) fs.appendFileSync(record, JSON.stringify(value) + '\n'); }
function reply(socket: net.Socket, id: unknown, result: unknown) { socket.write(JSON.stringify({ id, result }) + '\n'); }
function event(socket: net.Socket, name: string, data: Record<string, unknown>, flat = false) {
  const line = JSON.stringify(flat ? { event: name, ...data } : { event: name, data }) + '\n';
  // Split in the middle of UTF-8 and across NDJSON boundaries, just as a real socket may.
  const bytes = Buffer.from(line);
  const split = Math.max(1, bytes.indexOf(Buffer.from('é')) + 1);
  socket.write(bytes.subarray(0, split));
  setTimeout(() => { if (!socket.destroyed) socket.write(bytes.subarray(split)); }, 5);
}
const server = net.createServer(socket => {
  connections.add(socket);
  socket.on('close', () => { connections.delete(socket); subscribers.delete(socket); });
  socket.on('error', () => {});
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', data => {
    buffer += data;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const request: unknown = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
      assert(request !== null && typeof request === 'object' && 'method' in request && 'id' in request && 'params' in request);
      log({ method: request.method, params: request.params });
      const { id, method } = request;
      if (method === 'events.subscribe') {
        subscriptions++; subscribers.add(socket);
        log({ subscriptions });
        if (mode === 'refuse') { socket.end(JSON.stringify({ id, error: { message: 'No subscription' } }) + '\n'); continue; }
        reply(socket, id, { subscribed: true });
        if (mode === 'kinds') continue; // Only the settings' own events: see test.kinds-change.
        if (mode === 'quiet-snapshot') {
          if (subscriptions === 1) setTimeout(() => pending.push(approval('lost-event', 'Quiet task')), 250);
          continue; // Both notification delivery and approval.pending events are absent.
        }
        if (mode === 'malformed' && !malformedSent) {
          malformedSent = true;
          setTimeout(() => socket.write('{not json}\n'), 30);
          continue;
        }
        if (mode === 'snapshot-error') {
          pending.push(approval('a1', 'Recovered task'));
          setTimeout(() => event(socket, 'approval.pending', { approval: pending.at(-1), tab: 42 }), 100);
          continue; // No later events: recovery must come from the app's own retry.
        }
        if (subscriptions === 1 || mode === 'malformed') {
          setTimeout(() => {
            pending.push(approval('a1')); event(socket, 'approval.pending', { approval: pending.at(-1), tab: 42 }, true);
          }, 250);
          setTimeout(() => event(socket, 'owner.needed', notices[0]), 300);
          setTimeout(() => { notices = []; event(socket, 'owner.withdrawn', { id: 'own-key', tab: 42, why: 'signed_in' }); }, 700);
          // The broker's Chrome recovery notice reaches the app as an ordinary event.
          setTimeout(() => event(socket, 'browser.notice', { kind: 'chrome-recovery', text: 'Chrome had stopped (crash or quit); Gaddi reopened it.' }), 400);
          setTimeout(() => {
            // The broker retains granted records until the agent consumes them.
            pending.find(a => a.id === 'a1')!.status = 'granted';
            event(socket, 'approval.resolved', { approval: { id: 'a1', status: 'granted' }, tab: 42 });
          }, 550);
          setTimeout(() => {
            // A lost resolution event must be recovered from the snapshot after reconnect.
            const existing = pending.findIndex(a => a.id === 'existing');
            if (existing >= 0) pending.splice(existing, 1);
            socket.destroy();
          }, 850);
        }
      } else if (method === 'approvals.list') {
        if (mode === 'snapshot-error' && Date.now() - started < 2000) {
          socket.end(JSON.stringify({ id, error: { message: 'transient snapshot failure' } }) + '\n');
        } else { reply(socket, id, { pending, recent: [answered], grants }); }
      } else if (method === 'owner.notices') {
        reply(socket, id, { notices });
      } else if (method === 'zones.list') {
        reply(socket, id, { sites: ['https://sandbox.example.test', 'https://zone.example.test'], sandbox: ['https://sandbox.example.test'] });
      } else if (method === 'remote.status') {
        reply(socket, id, { enabled: false, candidate: { fingerprint } });
      } else if (method === 'uploads.remembered') {
        reply(socket, id, { sites: ['https://uploads.example.test:8443'] });
      } else if (method === 'sends.remembered') {
        reply(socket, id, { rules: [] });
      } else if (method === 'signin.remembered') {
        reply(socket, id, { sites: ['https://remembered.example.test:8443'] });
      } else if (method === 'kinds.get') {
        reply(socket, id, kindsView());
      } else if (method === 'kinds.preview') {
        const next = proposed((request.params as { kinds?: unknown }).kinds);
        // test.kinds-lie: one preview names other settings than the ones asked about.
        const shown = lieNext ? { ...next, delete: { mode: 'allow' } } : next;
        lieNext = false;
        reply(socket, id, { settings: shown, canonical: kindsCanonical(shown), digest: kindsDigest(shown), loosens: kindsLoosen(kindSettings, next) });
      } else if (method === 'kinds.set') {
        const { kinds, proof } = request.params as { kinds?: unknown; proof?: unknown };
        const next = proposed(kinds);
        if (refuseNext) {
          refuseNext = false;
          socket.end(JSON.stringify({ id, error: { code: 'approval-invalid', message: 'a refused host or an address the user protected cannot be allowed' } }) + '\n');
        } else if (kindsLoosen(kindSettings, next) && proof === undefined) {
          socket.end(JSON.stringify({ id, error: { code: 'proof-invalid', message: 'signature required' } }) + '\n');
        } else {
          // The signature itself is checked afterwards by the test, with the broker's own verifier.
          kindSettings = next;
          reply(socket, id, kindsView());
          kindsChanged();
        }
      } else if (method === 'zones.add' || method === 'sandbox.add') {
        // As the broker does, an unsigned zone or sandbox is refused; the signature is checked afterwards by the test.
        const { site, proof } = request.params as { site?: unknown; proof?: unknown };
        if (typeof site !== 'string' || proof === undefined) {
          socket.end(JSON.stringify({ id, error: { code: 'proof-invalid', message: 'signature required' } }) + '\n');
        } else { reply(socket, id, { sites: [site] }); }
      } else if (method === 'test.kinds-refuse') {
        refuseNext = true; reply(socket, id, {});
      } else if (method === 'test.kinds-lie') {
        lieNext = true; reply(socket, id, {});
      } else if (method === 'test.kinds-change') {
        // A change made elsewhere (a card's Always allow): the broker announces it with kinds.changed.
        kindSettings = { ...kindSettings, delete: { mode: 'allow' } };
        reply(socket, id, {}); kindsChanged();
      } else if (method === 'test.error') {
        socket.end(JSON.stringify({ id, error: { message: 'synthetic refusal' } }) + '\n');
      } else if (method === 'test.wrong-id') {
        reply(socket, 'wrong-id', {});
      } else if (method === 'test.oversized') {
        socket.write('x'.repeat(1_048_577));
      } else if (method === 'test.eof') {
        socket.end('{"id":');
      } else if (method === 'test.echo') {
        reply(socket, id, request.params);
      } else {
        socket.end(JSON.stringify({ id, error: { message: `Unexpected method: ${method}` } }) + '\n');
      }
    }
  });
});
fs.mkdirSync(path.dirname(socketPath), { recursive: true });
server.listen(socketPath, () => { console.log('READY'); });
function stop() { for (const socket of connections) socket.destroy(); server.close(() => process.exit(0)); }
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
