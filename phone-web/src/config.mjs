// Gateway configuration: one file the broker also reads, `<GADDI_HOME>/phone-web-config.json`.
// The broker reads {origin, nodeID}; the gateway adds its own transport fields.
// Invariant: anything missing, malformed or outside the tailnet is a refusal to start (fail closed).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

export const gaddiHome = (env = process.env) => env.GADDI_HOME || path.join(os.homedir(), 'Library/Application Support/Gaddi');
export const configPath = (env = process.env) => path.join(gaddiHome(env), 'phone-web-config.json');
export const defaultSocket = (env = process.env) => env.GADDI_SOCKET || path.join(gaddiHome(env), 'gaddi.sock');

// Tailscale assigns 100.64.0.0/10 and fd7a:115c:a1e0::/48. Nothing else is a tailnet address.
export function isTailnetIP(ip) {
  if (typeof ip !== 'string') return false;
  const v4 = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  if (net.isIPv4(v4)) { const [a, b] = v4.split('.').map(Number); return a === 100 && b >= 64 && b <= 127; }
  if (net.isIPv6(ip)) return /^fd7a:115c:a1e0:/i.test(ip);
  return false;
}

const NODE_ID = /^n[A-Za-z0-9]{4,40}$/;

export function validateConfig(raw) {
  const fail = m => { throw new Error(`phone-web config: ${m}`); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('not an object');
  let u; try { u = new URL(raw.origin); } catch { fail('origin is not a URL'); }
  // Exact HTTPS origin on the Mac's MagicDNS name with an explicit dedicated port; no path, no credentials.
  if (u.protocol !== 'https:' || u.origin !== raw.origin || !u.port) fail('origin must be exactly https://<mac>.<tailnet>.ts.net:<port>');
  if (!/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(u.hostname)) fail('origin host must be the Mac\'s MagicDNS name (*.ts.net)');
  const port = Number(u.port);
  if (port === 443) fail('use a dedicated port, not 443');
  if (!NODE_ID.test(raw.nodeID ?? '')) fail('nodeID must be the phone\'s Tailscale stable node ID (n…)');
  const listen = raw.listen;
  if (!Array.isArray(listen) || !listen.length || listen.length > 2) fail('listen must list the Mac\'s own tailnet IPv4 and/or IPv6');
  for (const ip of listen) if (!isTailnetIP(ip) || ip.startsWith('::ffff:')) fail(`listen address ${ip} is not a tailnet address`);
  for (const k of ['certFile', 'keyFile']) if (typeof raw[k] !== 'string' || !path.isAbsolute(raw[k])) fail(`${k} must be an absolute path`);
  if (raw.tailscale !== undefined && (typeof raw.tailscale !== 'string' || !path.isAbsolute(raw.tailscale))) fail('tailscale must be an absolute path');
  return { origin: raw.origin, host: u.hostname, port, nodeID: raw.nodeID, listen: [...listen],
    certFile: raw.certFile, keyFile: raw.keyFile, tailscale: raw.tailscale || '/opt/homebrew/bin/tailscale',
    renewCert: raw.renewCert !== false };
}

export function loadConfig(env = process.env) {
  const file = configPath(env);
  const st = fs.statSync(file);
  // Owner-only: another local user must not be able to point the gateway at a different phone.
  if ((st.mode & 0o022) !== 0) throw new Error(`phone-web config: ${file} is group/world writable`);
  return validateConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
}
