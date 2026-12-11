// PHONE-DEVICE-SLOT operator helpers for manage.mjs. Pure: they read a `tailscale status --json` object and the
// broker's phone.status, and return the plain-language comparison the owner confirms before Touch ID.
// Invariant: a candidate must be a different node of THIS tailnet, in the network map, unexpired, an iOS/iPadOS
// device owned by the same Tailscale user as this Mac, never the paired iPhone and never the Mac itself.
import { NODE_ID } from "./enrollment.mjs";

export function describeCandidate(ts, { node, primary }) {
  const no = (m) => {
    throw Error(m);
  };
  if (ts?.BackendState !== "Running") no("Tailscale is not running on this Mac.");
  if (!NODE_ID.test(node ?? "")) {
    no("Give the iPad's Tailscale stable node ID with --node n… (see: node phone-web/bin/phone-web-setup.mjs doctor).");
  }
  if (node === primary) no("That node is the paired iPhone. It is already allowed.");
  const self = ts.Self || {};
  if (node === self.ID || node === self.StableID) no("That node is this Mac, not the iPad.");
  const peers = Object.values(ts.Peer || {});
  const peer = peers.find((p) => p.ID === node);
  if (!peer) no("No node with that ID in this tailnet.");
  if (peer.InNetworkMap !== true || peer.Expired === true) {
    no("That node is not current in this tailnet (removed or key expired). Reconnect it in Tailscale first.");
  }
  if (!self.UserID || peer.UserID !== self.UserID) no("That node belongs to another Tailscale user. Only your own devices can be added.");
  if (peer.OS !== "iOS") no(`That node runs ${peer.OS || "an unknown system"}, not iPadOS.`);
  const name = (p) => `${p.HostName || "?"} (${(p.DNSName || "").split(".")[0] || "?"})`;
  const phone = peers.find((p) => p.ID === primary);
  const looksIPad = /ipad/i.test(`${peer.HostName} ${peer.DNSName}`);
  return [
    `Device to add:   ${name(peer)}, ${peer.Online ? "online now" : "last seen " + String(peer.LastSeen || "?").slice(0, 10)}, Tailscale node ${node}`,
    `Paired iPhone:   ${phone ? name(phone) : "(not in this tailnet's map right now)"}, node ${primary}. It stays paired.`,
    ...(looksIPad ? [] : ["WARNING:         Tailscale does not name this device an iPad. Continue only if it is YOUR iPad."]),
    "What it allows:  Chrome on that iPad may open Gaddi review links and approve ANY one-time action, including",
    "                 payments and sends, with the SAME passkey as your iPhone, synced through your password manager.",
    "What it does not: no new passkey, no other device, no other user, no standing permissions. Revoke any time with:",
    "                 node phone-verifier/manage.mjs device-revoke",
  ].join("\n");
}

export function deviceLine(st) {
  if (!st?.enabled) return "No second device (the phone credential is not enabled).";
  const d = Array.isArray(st.devices) ? st.devices[0] : undefined;
  if (d) return `Second device (iPad) allowed: node ${d.nodeID}, since ${new Date(d.since).toISOString()}.`;
  if (st.deviceProblem === "stale") return "No second device. A saved iPad slot belonged to an earlier enrollment and was ignored.";
  if (st.deviceProblem === "revoked") return "No second device. A restored iPad slot had been revoked and was ignored.";
  if (st.deviceProblem === "unverified") return "No second device. A saved iPad slot failed verification and was ignored.";
  return "No second device.";
}
