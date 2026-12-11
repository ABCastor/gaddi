// PHONE-DEVICE-SLOT gateway identity checks. Synthetic only: injected whois/status answers and a fake clock; no
// tailnet, no browser, no broker. Proves the iPad node is allowed only from the broker's status, only while fresh,
// only after the tenant check, and that the iPhone path behaves exactly as before.
import assert from 'node:assert/strict';
import { whoisIdentifier, deviceAllowlist } from '../src/identity.mjs';

const IPHONE = 'nFixturePhone1', IPAD = 'nFixturePad22', MAC = 'nMacNode1', OTHER = 'nOtherNode333';
const IP = { [IPHONE]: '100.100.0.2', [IPAD]: '100.100.0.3', [OTHER]: '100.100.0.4' };
let now = Date.parse('2026-12-11T12:00:00Z'); // a real date: key expiry is compared with it
const clock = () => now;
const node = (id, o = {}) => ({ Node: { StableID: id, User: 7, Addresses: [IP[id] + '/32'], KeyExpiry: '2999-01-01T00:00:00Z', ...o } });
const peer = (id, o = {}) => ({ ID: id, OS: 'iOS', UserID: 7, InNetworkMap: true, TailscaleIPs: [IP[id]], ...o });
let peers, whoisOver = {}, whoisCalls = 0;
const fresh = () => { peers = { a: peer(IPHONE), b: peer(IPAD), c: peer(OTHER) }; whoisOver = {}; };
const sock = id => ({ remoteAddress: IP[id] });
const results = [];
async function check(name, fn) {
  fresh();
  try { await fn(); results.push(['PASS', name]); } catch (e) { results.push(['FAIL', name, e?.message?.split('\n')[0]]); }
}
function gateway({ ttlMs = 25000 } = {}) {
  const devices = deviceAllowlist({ primary: IPHONE, selfIDs: [MAC], ttlMs, clock });
  const identify = whoisIdentifier({ nodeID: IPHONE, selfIPs: ['100.100.0.1'], clock, extraNodes: devices.nodes,
    runWhois: async ip => { whoisCalls++; const id = Object.keys(IP).find(k => IP[k] === ip); return { ...node(id), Node: { ...node(id).Node, ...(whoisOver[id] || {}) } }; },
    runStatus: async () => ({ BackendState: 'Running', Self: { ID: MAC, UserID: 7 }, Peer: peers }) });
  return { devices, identify };
}
const broker = (devices = []) => ({ origin: 'https://mac.example.ts.net:8447', enabled: true, devices: devices.map(n => ({ nodeID: n, since: 1 })) });

await check('before: iPhone allowed, iPad refused (no slot in broker status)', async () => {
  const g = gateway(); g.devices.update(broker());
  assert.deepEqual(await g.identify(sock(IPHONE)), { ok: true });
  assert.deepEqual(await g.identify(sock(IPAD)), { ok: false, reason: 'other-node' });
});
await check('after add: iPad allowed once the broker lists it; another node still refused', async () => {
  const g = gateway(); g.devices.update(broker([IPAD]));
  assert.deepEqual(await g.identify(sock(IPAD)), { ok: true, secondNode: IPAD });
  assert.deepEqual(await g.identify(sock(IPAD)), { ok: true, secondNode: IPAD }, 'cached identity retains the second node');
  assert.deepEqual(await g.identify(sock(OTHER)), { ok: false, reason: 'other-node' });
  assert.deepEqual(await g.identify(sock(IPHONE)), { ok: true });
});
await check('tenant check: wrong owner, not in map, expired, non-iOS, foreign address or unauthorized -> refused', async () => {
  const cases = [
    () => { peers.b = peer(IPAD, { UserID: 8 }); },
    () => { peers.b = peer(IPAD, { InNetworkMap: false }); },
    () => { peers.b = peer(IPAD, { Expired: true }); },
    () => { peers.b = peer(IPAD, { OS: 'macOS' }); },
    () => { peers.b = peer(IPAD, { TailscaleIPs: ['100.100.0.9'] }); },
    () => { delete peers.b; },
    () => { whoisOver[IPAD] = { MachineAuthorized: false }; },
    () => { whoisOver[IPAD] = { User: 8 }; },
    () => { whoisOver[IPAD] = { User: undefined }; },
    () => { whoisOver[IPAD] = { KeyExpiry: '2000-01-01T00:00:00Z' }; },
    () => { whoisOver[IPAD] = { Addresses: ['100.100.0.9/32'] }; },
  ];
  for (const [i, mutate] of cases.entries()) {
    fresh(); mutate(); const g = gateway(); g.devices.update(broker([IPAD]));
    assert.equal((await g.identify(sock(IPAD))).ok, false, 'case ' + i);
  }
});
await check('revocation: once the broker stops listing the iPad it is refused at once, even with a cached whois', async () => {
  const g = gateway(); g.devices.update(broker([IPAD]));
  assert.equal((await g.identify(sock(IPAD))).ok, true);
  g.devices.update(broker([]));
  assert.equal((await g.identify(sock(IPAD))).ok, false);
  assert.equal((await g.identify(sock(IPHONE))).ok, true);
});
await check('stale broker: no good status for longer than the TTL -> iPad refused, iPhone unchanged', async () => {
  const g = gateway(); g.devices.update(broker([IPAD]));
  assert.equal((await g.identify(sock(IPAD))).ok, true);
  now += 26000;
  assert.equal((await g.identify(sock(IPAD))).ok, false);
  assert.equal((await g.identify(sock(IPHONE))).ok, true);
  g.devices.update(broker([IPAD]));
  assert.equal((await g.identify(sock(IPAD))).ok, true);
  g.devices.clear(); // the runner clears on any broker error or origin mismatch
  assert.equal((await g.identify(sock(IPAD))).ok, false);
});
await check('replacement / disabled: a disabled broker or a list naming two nodes, the iPhone or the Mac allows nothing extra', async () => {
  for (const st of [{ ...broker([IPAD]), enabled: false }, broker([IPAD, OTHER]), broker([IPHONE]), broker([MAC]), broker(['bad id']),
    { enabled: true, devices: 'nFixturePad22' }, null]) {
    const g = gateway(); g.devices.update(st);
    assert.equal((await g.identify(sock(IPAD))).ok, false, JSON.stringify(st));
    assert.equal((await g.identify(sock(IPHONE))).ok, true);
  }
  const g = gateway(); g.devices.update(broker([IPAD])); assert.equal((await g.identify(sock(IPAD))).ok, true);
  g.devices.update(broker([OTHER])); // the slot moved to another node: the old iPad is out, immediately
  assert.equal((await g.identify(sock(IPAD))).ok, false);
});
await check('identity comes only from the connection: a socket on a non-tailnet or own address is refused before whois', async () => {
  const g = gateway(); g.devices.update(broker([IPAD])); const n = whoisCalls;
  assert.deepEqual(await g.identify({ remoteAddress: '127.0.0.1' }), { ok: false, reason: 'not-tailnet' });
  assert.deepEqual(await g.identify({ remoteAddress: '100.100.0.1' }), { ok: false, reason: 'self' });
  assert.equal(whoisCalls, n);
});
await check('primary path is unchanged: MachineAuthorized true skips the status lookup; omitted needs it', async () => {
  let statusCalls = 0;
  const mk = over => whoisIdentifier({ nodeID: IPHONE, clock, runWhois: async () => ({ Node: { ...node(IPHONE).Node, ...over } }),
    runStatus: async () => { statusCalls++; return { BackendState: 'Running', Self: { UserID: 7 }, Peer: peers }; } });
  assert.equal((await mk({ MachineAuthorized: true })(sock(IPHONE))).ok, true); assert.equal(statusCalls, 0);
  assert.equal((await mk({})(sock(IPHONE))).ok, true); assert.equal(statusCalls, 1);
  peers.a = peer(IPHONE, { UserID: 9 }); assert.equal((await mk({})(sock(IPHONE))).ok, false);
});

for (const r of results) console.log(r.join('  '));
const failed = results.filter(r => r[0] === 'FAIL').length;
console.log(`${results.length - failed}/${results.length} device-slot gateway checks passed${failed ? `, ${failed} FAILED` : ''}`);
process.exit(failed ? 1 : 0);
