// extension/sandbox.ts — SANDBOX: sweep of the old on-page band (docs/authorization.md).
// There is no on-page band any more (owner decision, 15 Dec 2026). What agents may do on a sandbox comes only from the
// broker's policy, and `look` carries `sandbox` from the broker; nothing here is read by a gate.

// Runs in the page's isolated world, so it must be self-contained. Gaddi no longer draws a band: the owner turned it off
// (15 Dec 2026) because a fixed strip over the top of the page hid the interface being worked on. This only removes a
// band an older extension build left in a page that was already open, including after an extension reload, which
// leaves the old host element behind. It touches nothing the broker decides.
export function removeSandboxBand(): boolean {
  const KEY = '__gaddiSandboxBand';
  const scope = globalThis as unknown as Record<string, { stop(): void } | undefined>;
  scope[KEY]?.stop();
  delete scope[KEY];
  const hosts = document.querySelectorAll('gaddi-sandbox-band');
  hosts.forEach(host => host.remove());
  return hosts.length > 0;
}
