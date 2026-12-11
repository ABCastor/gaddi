// The installed Mac approver displays the exact message it signs in the OS authentication panel.
export function enrollmentMessage(comparison, timestamp) {
  if (!/^[a-f0-9]{64}$/.test(comparison) || !Number.isSafeInteger(timestamp)) {
    throw Error("Invalid enrollment");
  }
  const code = comparison.slice(0, 16).match(/.{4}/g).join(" ");
  return `Pair an iPhone passkey to approve ANY one-time Gaddi action, including payments and sends. Confirm only if Chrome on YOUR iPhone shows code ${code}. Enrollment: ${comparison}. Time: ${timestamp}.`;
}

// PHONE-DEVICE-SLOT: the owner's Touch ID signs exactly this text to let ONE more private tailnet node (the iPad) open
// the review pages with the SAME passkey. Invariant: the message is domain-separated from enrollmentMessage (different
// opening words and an explicit `gaddi-phone-device-v1` scope line) and names the exact origin, the primary iPhone
// node, the exact second node, the active credential's full comparison digest and that enrollment's generation, so it
// cannot be replayed as an enrollment, for another node, another origin, another credential or a later re-enrollment.
export const NODE_ID = /^n[A-Za-z0-9]{3,48}$/;
export function deviceMessage({ origin, primary, node, credential, generation, ts }) {
  if (
    typeof origin !== "string" || !/^https:\/\/[a-z0-9.-]+\.ts\.net:\d+$/.test(origin) ||
    !NODE_ID.test(primary ?? "") || !NODE_ID.test(node ?? "") || node === primary ||
    !/^[a-f0-9]{64}$/.test(credential ?? "") || !/^[a-f0-9]{64}$/.test(generation ?? "") ||
    !Number.isSafeInteger(ts)
  ) throw Error("Invalid device");
  const code = credential.slice(0, 16).match(/.{4}/g).join(" ");
  return `Add your iPad (Tailscale node ${node}) as a second device for Gaddi phone approvals at ${origin}. It uses the SAME passkey as your paired iPhone (node ${primary}, passkey code ${code}) and can approve ANY one-time Gaddi action, including payments and sends. Your iPhone stays paired. Confirm only if Terminal names YOUR iPad. Scope: gaddi-phone-device-v1|${origin}|${primary}|${node}|${credential}|${generation}. Time: ${ts}.`;
}
