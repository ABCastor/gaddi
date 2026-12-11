#!/usr/bin/env node
// Runs the phone review gateway. Startup refuses (exit 1) unless every check below holds:
//  - config valid; origin host is this Mac's MagicDNS name; each listen IP is this Mac's own tailnet IP;
//  - nodeID is a different, known tailnet node (the phone);
//  - the dedicated port is not used by `tailscale serve`/Funnel on this host (so no Funnel path reaches it);
//  - the tailnet certificate exists and covers the host.
// Only after the listeners are bound does it tell the broker `phone.ready {origin,nodeID}`, then every 10 s.
import https from 'node:https';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { loadConfig, defaultSocket, configPath } from '../src/config.mjs';
import { brokerClient } from '../src/broker.mjs';
import { whoisIdentifier, tailscaleJSON, deviceAllowlist } from '../src/identity.mjs';
import { createHandler } from '../src/server.mjs';

const log = o => process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), ...o }) + '\n');
const die = m => { log({ fatal: m }); process.exit(1); };

let config; try { config = loadConfig(); } catch (e) { die(e.message + ` (${configPath()})`); }
const ts = args => tailscaleJSON(config.tailscale, args);

async function preflight() {
  const st = await ts(['status', '--json']);
  const self = st.Self || {};
  if (st.BackendState !== 'Running') throw new Error('tailscale is not running');
  if ((self.DNSName || '').replace(/\.$/, '') !== config.host) throw new Error('origin host is not this Mac\'s MagicDNS name');
  const selfIPs = self.TailscaleIPs || [];
  for (const ip of config.listen) if (!selfIPs.includes(ip)) throw new Error(`listen ${ip} is not this Mac's tailnet IP`);
  if (self.ID === config.nodeID || self.StableID === config.nodeID) throw new Error('nodeID is this Mac, not the phone');
  const peer = Object.values(st.Peer || {}).find(p => p.ID === config.nodeID);
  if (!peer) throw new Error('nodeID is not a node of this tailnet');
  const serve = await ts(['serve', 'status', '--json']).catch(() => ({}));
  const hp = `${config.host}:${config.port}`;
  if (serve?.TCP?.[String(config.port)] || serve?.Web?.[hp] || serve?.AllowFunnel?.[hp]) throw new Error(`port ${config.port} is already used by tailscale serve/funnel`);
  checkCert();
  return { selfIPs, selfIDs: [self.ID, self.StableID].filter(Boolean) };
}

function checkCert() {
  const cert = new X509Certificate(fs.readFileSync(config.certFile));
  if (!cert.checkHost(config.host)) throw new Error('certificate does not cover the origin host');
  if (Date.parse(cert.validTo) < Date.now()) throw new Error('certificate expired');
  const mode = fs.statSync(config.keyFile).mode & 0o077; if (mode) throw new Error('TLS key file must be owner-only (chmod 600)');
  return cert;
}

function renewCert() {
  if (!config.renewCert) return Promise.resolve();
  return new Promise(resolve => execFile(config.tailscale, ['cert', '--cert-file', config.certFile, '--key-file', config.keyFile, '--min-validity', '720h', config.host],
    { timeout: 120000 }, err => { log({ cert: err ? 'renew-failed' : 'ok' }); resolve(); }));
}

const { selfIPs, selfIDs } = await preflight().catch(e => die(e.message));
const broker = brokerClient(process.env.GADDI_SOCKET || defaultSocket());
// The iPad slot comes only from the broker's status (refreshed every 10 s, void after 25 s without a good answer).
const devices = deviceAllowlist({ primary: config.nodeID, selfIDs });
const identify = whoisIdentifier({ tailscale: config.tailscale, nodeID: config.nodeID, selfIPs, extraNodes: devices.nodes });
const handler = createHandler({ config, identify, broker, log });
const tlsOpts = () => ({ cert: fs.readFileSync(config.certFile), key: fs.readFileSync(config.keyFile), minVersion: 'TLSv1.2' });
const servers = config.listen.map(() => https.createServer({ ...tlsOpts(), requestTimeout: 30000, headersTimeout: 10000 }, handler));
await Promise.all(servers.map((s, i) => new Promise((resolve, reject) => { s.once('error', reject); s.listen(config.port, config.listen[i], resolve); })))
  .catch(e => die('bind failed: ' + e.code));
log({ listening: config.listen.length, port: config.port });

// Health: the broker must expect exactly this origin; otherwise every request answers 503.
let lastReady = null;
async function tick() {
  try {
    const st = await broker('phone.status', {});
    const ok = st?.origin === config.origin;
    handler.setHealth({ ok });
    if (!ok) { devices.clear(); if (lastReady !== 'origin-mismatch') log({ ready: 'origin-mismatch' }); lastReady = 'origin-mismatch'; return; }
    devices.update(st);
    await broker('phone.ready', { origin: config.origin, nodeID: config.nodeID });
    if (lastReady !== 'ok') log({ ready: 'ok' }); lastReady = 'ok';
  } catch (e) { devices.clear(); if (lastReady !== e.code) log({ ready: e.code || 'error' }); lastReady = e.code; }
}
await tick(); setInterval(tick, 10000);

// Certificate: renew daily when configured; reload into the live listeners when the file changes.
let certMtime = fs.statSync(config.certFile).mtimeMs;
setInterval(async () => {
  await renewCert();
  try { const m = fs.statSync(config.certFile).mtimeMs; if (m !== certMtime) { checkCert(); servers.forEach(s => s.setSecureContext(tlsOpts())); certMtime = m; log({ cert: 'reloaded' }); } }
  catch (e) { log({ cert: 'reload-refused', why: e.message }); }
}, 24 * 3600 * 1000);

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { servers.forEach(s => s.close()); process.exit(0); });
