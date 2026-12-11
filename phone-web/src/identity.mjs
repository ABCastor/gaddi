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

// PHONE-DEVICE-SLOT allowlist for the one optional second node (the owner's iPad).
// Invariant: its only input is the broker's own `phone.status` (which lists a device only while a Touch ID-signed slot
// for the active enrollment exists); never a request header or anything the phone sends. It holds at most one node,
// never the primary phone or this Mac, and empties itself when the broker has not confirmed it for `ttlMs` (stale
// broker), when the broker stops listing it (revoked/replaced/re-enrolled) or when the runner calls clear().
const NODE = /^n[A-Za-z0-9]{3,48}$/;
export function deviceAllowlist({ primary, selfIDs = [], ttlMs = 25000, clock = Date.now } = {}) {
  let nodes = [], until = 0;
  return {
    update(st) {
      const list = st?.enabled === true && Array.isArray(st.devices) ? st.devices : [];
      const next = list.length > 1 ? [] : list.map(d => d?.nodeID)
        .filter(n => typeof n === 'string' && NODE.test(n) && n !== primary && !selfIDs.includes(n));
      nodes = next; until = clock() + ttlMs;
    },
    clear() { nodes = []; until = 0; },
    nodes: () => (until > clock() ? [...nodes] : []),
  };
}

export function whoisIdentifier({ tailscale, nodeID, selfIPs = [], cacheMs = 10000, runWhois, runStatus, extraNodes = () => [], clock = Date.now } = {}) {
  const cache = new Map(); // ip -> { node, until }; positive results only
  const whois = runWhois || (ip => tailscaleJSON(tailscale, ['whois', '--json', ip]));
  const status = () => (runStatus ? runStatus() : tailscaleJSON(tailscale, ['status', '--json']));
  const identity = n => n === nodeID ? { ok: true } : { ok: true, secondNode: n };
  return async function identify(socket) {
    const ip = peerAddress(socket);
    if (!isTailnetIP(ip)) return { ok: false, reason: 'not-tailnet' };
    if (selfIPs.includes(ip)) return { ok: false, reason: 'self' };
    // A cached answer counts only while its node is still allowed now (a revoked iPad loses access at once).
    const hit = cache.get(ip);
    if (hit && hit.until > clock() && (hit.node === nodeID || extraNodes().includes(hit.node))) return identity(hit.node);
    let w; try { w = await whois(ip); } catch { return { ok: false, reason: 'whois-failed' }; }
    const n = w?.Node;
    if (n && n.StableID !== nodeID && extraNodes().includes(n.StableID)) return second(n, ip);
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
    return remember(n, ip);
  };
  function remember(n, ip) {
    const exp = Date.parse(n.KeyExpiry || '');
    if (Number.isFinite(exp) && exp > 0 && exp < clock()) return { ok: false, reason: 'key-expired' };
    if (!Array.isArray(n.Addresses) || !n.Addresses.some(a => String(a).split('/')[0] === ip)) return { ok: false, reason: 'address-mismatch' };
    cache.set(ip, { node: n.StableID, until: Math.min(clock() + cacheMs, exp > 0 ? exp : Infinity) });
    return identity(n.StableID);
  }
  // The second node is always tenant-verified against the live network map, whatever whois says about authorization:
  // the exact node, in the map, unexpired, an iOS/iPadOS device of the same user as this Mac, owning this address.
  async function second(n, ip) {
    if (n.MachineAuthorized === false || !n.User) return { ok: false, reason: 'unauthorized-node' };
    try {
      const st = await status();
      const peer = Object.values(st.Peer || {}).find(p => p.ID === n.StableID);
      if (st.BackendState !== 'Running' || !peer || peer.InNetworkMap !== true || peer.Expired === true || peer.OS !== 'iOS' ||
          !st.Self?.UserID || peer.UserID !== st.Self.UserID || n.User !== peer.UserID || !peer.TailscaleIPs?.includes(ip)) return { ok: false, reason: 'unauthorized-node' };
    } catch { return { ok: false, reason: 'unauthorized-node' }; }
    if (!extraNodes().includes(n.StableID)) return { ok: false, reason: 'other-node' }; // revoked while checking
    return remember(n, ip);
  }
}
