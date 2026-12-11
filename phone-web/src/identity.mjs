// Phone identity from the tailnet, never from the request.
// Invariant: the only input is the TCP peer address the kernel reports for a connection accepted on the
// Mac's own tailnet IP. WireGuard makes that address unforgeable by other tailnet nodes. Headers
// (X-Forwarded-For, Tailscale-User-*, Forwarded) and loopback sources are never consulted. The peer is
// accepted only when `tailscale whois` names exactly the configured stable node ID, authorized and unexpired.
import { execFile } from 'node:child_process';
import { isTailnetIP } from './config.mjs';

const run = (bin, args, timeout = 4000) => new Promise((resolve, reject) =>
  execFile(bin, args, { timeout, maxBuffer: 4 * 1024 * 1024, env: { PATH: '/usr/bin:/bin' } }, (err, stdout) => err ? reject(err) : resolve(stdout)));

export async function tailscaleJSON(bin, args) { return JSON.parse(await run(bin, [...args])); }

export function peerAddress(socket) {
  const a = socket.remoteAddress || '';
  return a.startsWith('::ffff:') ? a.slice(7) : a;
}

export function whoisIdentifier({ tailscale, nodeID, selfIPs = [], cacheMs = 10000, runWhois, runStatus } = {}) {
  const cache = new Map(); // ip -> expiry; positive results only
  const whois = runWhois || (ip => tailscaleJSON(tailscale, ['whois', '--json', ip]));
  return async function identify(socket) {
    const ip = peerAddress(socket);
    if (!isTailnetIP(ip)) return { ok: false, reason: 'not-tailnet' };
    if (selfIPs.includes(ip)) return { ok: false, reason: 'self' };
    const hit = cache.get(ip); if (hit && hit > Date.now()) return { ok: true };
    let w; try { w = await whois(ip); } catch { return { ok: false, reason: 'whois-failed' }; }
    const n = w?.Node;
    if (!n || n.StableID !== nodeID) return { ok: false, reason: 'other-node' };
    if (n.MachineAuthorized !== true) {
      // Recent tailscaled omits MachineAuthorized. Never treat its absence as true: independently require this
      // authorized account's exact, non-expired peer in the current network map, owning this same address.
      if (n.MachineAuthorized !== undefined || !n.User) return { ok: false, reason: 'unauthorized-node' };
      try {
        const st = await (runStatus ? runStatus() : tailscaleJSON(tailscale, ['status', '--json']));
        const peer = Object.values(st.Peer || {}).find(p => p.ID === nodeID);
        if (st.BackendState !== 'Running' || !peer || peer.InNetworkMap !== true || peer.Expired === true || peer.OS !== 'iOS' ||
            !st.Self?.UserID || peer.UserID !== st.Self.UserID || n.User !== peer.UserID || !peer.TailscaleIPs?.includes(ip)) return { ok: false, reason: 'unauthorized-node' };
      } catch { return { ok: false, reason: 'unauthorized-node' }; }
    }
    const exp = Date.parse(n.KeyExpiry || '');
    if (Number.isFinite(exp) && exp > 0 && exp < Date.now()) return { ok: false, reason: 'key-expired' };
    if (!Array.isArray(n.Addresses) || !n.Addresses.some(a => String(a).split('/')[0] === ip)) return { ok: false, reason: 'address-mismatch' };
    cache.set(ip, Math.min(Date.now() + cacheMs, exp > 0 ? exp : Infinity));
    return { ok: true };
  };
}
