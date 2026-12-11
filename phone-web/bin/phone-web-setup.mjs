#!/usr/bin/env node
// Setup helper for the phone review gateway. No sudo, no launchctl, nothing enabled by itself.
//   doctor                         read-only: what the gateway would use and what is in the way
//   write-config --node n… [--port 8447] [--force] [--dry-run]
//                                  writes <GADDI_HOME>/phone-web-config.json (0600)
//   cert [--dry-run]               fetches the Mac's tailnet certificate into <GADDI_HOME>/phone-web/tls (0700/0600)
//   launchagent                    prints a LaunchAgent plist to stdout; it does not install or load it
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gaddiHome, configPath, defaultSocket, validateConfig } from '../src/config.mjs';

const args = process.argv.slice(2), cmd = args[0];
const flag = n => args.includes('--' + n);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i > 0 ? args[i + 1] : d; };
const TS = opt('tailscale', fs.existsSync('/opt/homebrew/bin/tailscale') ? '/opt/homebrew/bin/tailscale' : '/Applications/Tailscale.app/Contents/MacOS/Tailscale');
const ts = a => JSON.parse(execFileSync(TS, a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }));
const tlsDir = () => path.join(gaddiHome(), 'phone-web', 'tls');
const self = () => { const s = ts(['status', '--json']); const me = s.Self; return { st: s, host: me.DNSName.replace(/\.$/, ''), ips: me.TailscaleIPs, id: me.ID }; };

function doctor() {
  const { st, host, ips, id } = self();
  const out = [];
  out.push(`tailscale:   ${st.BackendState}; HTTPS certificates ${st.CertDomains?.length ? 'enabled' : 'NOT enabled'}`);
  out.push(`mac host:    ${host}  (this node ${id})`);
  out.push(`tailnet IPs: ${ips.join(', ')}`);
  let serve = {}; try { serve = ts(['serve', 'status', '--json']); } catch { /* none */ }
  const used = Object.keys(serve.Web || {}).filter(k => k.startsWith(host + ':')).map(k => k.split(':').pop());
  const tcp = Object.keys(serve.TCP || {});
  const funnel = Object.entries(serve.AllowFunnel || {}).filter(([, v]) => v).map(([k]) => k);
  out.push(`serve ports: ${[...new Set([...used, ...tcp])].join(', ') || 'none'}${funnel.length ? `; FUNNEL ON: ${funnel.join(', ')}` : '; no Funnel'}`);
  if (used.length) out.push('note:        other services on this host share its WebAuthn RP ID; the broker must check the exact origin (with port).');
  const phones = Object.values(st.Peer || {}).filter(p => /ios|android/i.test(p.OS || ''));
  out.push('phones:      ' + (phones.map(p => `${p.HostName} (${(p.DNSName || '').split('.')[0]}) [${p.OS}] ${p.ID} ${p.Online ? 'online now' : 'last seen ' + (p.LastSeen || '?').slice(0, 10)}`).join('\n             ') || 'none found'));
  const file = configPath();
  if (fs.existsSync(file)) {
    try { const c = validateConfig(JSON.parse(fs.readFileSync(file, 'utf8'))); out.push(`config:      ${file} OK -> ${c.origin}, phone ${c.nodeID}`);
      if (c.host !== host) out.push('             WARNING: origin host is not this Mac');
      if ([...used, ...tcp].includes(String(c.port))) out.push(`             WARNING: port ${c.port} is already used by tailscale serve`);
      out.push(`cert:        ${fs.existsSync(c.certFile) ? 'present' : 'missing (run: cert)'}`);
    } catch (e) { out.push(`config:      ${file} INVALID: ${e.message}`); }
  } else out.push(`config:      ${file} missing (run: write-config --node <phone ID>)`);
  out.push(`broker:      ${fs.existsSync(defaultSocket()) ? 'socket present' : 'socket missing'} (${defaultSocket()})`);
  console.log(out.join('\n'));
}

function writeConfig() {
  const { st, host, ips, id } = self();
  const node = opt('node'); const port = Number(opt('port', '8447'));
  if (!node) throw new Error('--node <phone stable node ID> is required (see doctor)');
  if (node === id) throw new Error('that is this Mac, not the phone');
  if (!Object.values(st.Peer || {}).some(p => p.ID === node)) throw new Error('no such node in this tailnet');
  const cfg = validateConfig({ origin: `https://${host}:${port}`, nodeID: node, listen: ips.filter(ip => !ip.includes('/')),
    certFile: path.join(tlsDir(), host + '.crt'), keyFile: path.join(tlsDir(), host + '.key'), tailscale: TS, renewCert: true });
  const json = JSON.stringify({ origin: cfg.origin, nodeID: cfg.nodeID, listen: cfg.listen, certFile: cfg.certFile, keyFile: cfg.keyFile,
    tailscale: cfg.tailscale, renewCert: true }, null, 2) + '\n';
  if (flag('dry-run')) { console.log(`would write ${configPath()}:\n${json}`); return; }
  if (fs.existsSync(configPath()) && !flag('force')) throw new Error(`${configPath()} exists; pass --force to replace it`);
  fs.mkdirSync(gaddiHome(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(configPath(), json, { mode: 0o600 });
  console.log(`wrote ${configPath()}`);
}

function cert() {
  const c = validateConfig(JSON.parse(fs.readFileSync(configPath(), 'utf8')));
  const a = ['cert', '--cert-file', c.certFile, '--key-file', c.keyFile, '--min-validity', '720h', c.host];
  if (flag('dry-run')) { console.log(`would run: ${c.tailscale} ${a.join(' ')}`); return; }
  fs.mkdirSync(path.dirname(c.certFile), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(c.certFile), 0o700);
  execFileSync(c.tailscale, a, { stdio: 'inherit', timeout: 180000 });
  fs.chmodSync(c.keyFile, 0o600);
  console.log('certificate ready');
}

function launchagent() {
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), 'phone-web.mjs');
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const logFile = path.join(gaddiHome(), 'phone-web.log');
  process.stdout.write(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.gaddi.phone-web</string>
  <key>ProgramArguments</key><array><string>${esc(fs.existsSync('/opt/homebrew/bin/node') ? '/opt/homebrew/bin/node' : process.execPath)}</string><string>${esc(bin)}</string></array>
  <key>EnvironmentVariables</key><dict><key>GADDI_HOME</key><string>${esc(gaddiHome())}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>${esc(logFile)}</string>
  <key>StandardErrorPath</key><string>${esc(logFile)}</string>
</dict></plist>
`);
}

try {
  ({ doctor, 'write-config': writeConfig, cert, launchagent }[cmd] || (() => { console.log('usage: phone-web-setup doctor | write-config --node n… [--port 8447] | cert | launchagent'); process.exitCode = 2; }))();
} catch (e) { console.error('phone-web-setup: ' + e.message); process.exitCode = 1; }
