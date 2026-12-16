// SECRET-CAPTURE: take a secret a page shows once (an API token on its "created" page) and put it straight into a
// 1Password item, so the agent that asked never holds the value. The agent gets a receipt: item, vault, field, length,
// a short hash and which shape it matched. Never the value, in any reply, error, audit row or log line.
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { isRecord } from '../shared/protocol.ts';
import type { CaptureReceiptView } from '../shared/protocol.ts';

// The one 1Password category a captured secret is saved as, and its built-in concealed field.
export const CAPTURE_DEFAULT_FIELD = 'credential';
// Without a pattern a secret is one run of non-space characters: never a sentence, a button's label or an empty box.
const DEFAULT_SHAPE = /^\S{8,4096}$/;
export const CAPTURE_LIMIT = 4096;

export interface CaptureRequest { item: string; field: string; vault: string; pattern?: string; nth?: number; clipboard: boolean }
export type CaptureReceipt = CaptureReceiptView;

// Invariant: a capture writes only into a vault the owner listed (policy capture.vaults), whatever the gates say:
// POLICY_OFF and every grant leave this list alone, and any other vault is refused, never held.
export function captureRequest(value: unknown, vaults: readonly string[]): CaptureRequest {
  if (!isRecord(value)) throw new Error('save must be an object: {item, field?, vault?, pattern?, nth?, clipboard?}');
  const known = ['item', 'field', 'vault', 'pattern', 'nth', 'clipboard'];
  const extra = Object.keys(value).find(key => !known.includes(key));
  if (extra) throw new Error(`save.${extra} is not a capture option; use item, field, vault, pattern, nth or clipboard`);
  const item = value.item;
  if (typeof item !== 'string' || !item.trim() || item.length > 160) throw new Error('save.item must be the new 1Password item title (1 to 160 characters)');
  const field = value.field ?? CAPTURE_DEFAULT_FIELD;
  if (typeof field !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/.test(field)) throw new Error('save.field must be a short field label (letters, digits, space, _ . -)');
  if (!vaults.length) throw new Error('No 1Password vault is open to captures: the owner lists vault IDs in the policy file under capture.vaults');
  const vault = value.vault ?? vaults[0];
  if (typeof vault !== 'string' || !/^[a-z0-9]{26}$/.test(vault)) throw new Error('save.vault must be a 1Password vault ID (26 characters), not a name');
  if (!vaults.includes(vault)) throw new Error('Captures may write only to the vaults the owner listed under capture.vaults; that vault is not one of them');
  let pattern: string | undefined;
  if (value.pattern !== undefined) {
    if (typeof value.pattern !== 'string' || !value.pattern || value.pattern.length > 200) throw new Error('save.pattern must be a regular expression of at most 200 characters');
    try { new RegExp(value.pattern); } catch { throw new Error('save.pattern is not a valid regular expression'); }
    pattern = value.pattern;
  }
  let nth: number | undefined;
  if (value.nth !== undefined) {
    if (typeof value.nth !== 'number' || !Number.isSafeInteger(value.nth) || value.nth < 1 || value.nth > 100) throw new Error('save.nth must be a whole number from 1 (the first copy button on the page)');
    nth = value.nth;
  }
  if (value.clipboard !== undefined && typeof value.clipboard !== 'boolean') throw new Error('save.clipboard must be true or false');
  return { item: item.trim(), field, vault, ...(pattern ? { pattern } : {}), ...(nth ? { nth } : {}), clipboard: value.clipboard === true };
}

// The value is matched whole: a pattern describes the entire secret, so a page cannot pass a longer string around it.
export function shapeOf(value: string, pattern?: string): { matched: boolean; shape: 'pattern' | 'default' } {
  if (value.length > CAPTURE_LIMIT) return { matched: false, shape: pattern ? 'pattern' : 'default' };
  return pattern ? { matched: new RegExp(`^(?:${pattern})$`).test(value), shape: 'pattern' } : { matched: DEFAULT_SHAPE.test(value), shape: 'default' };
}

// What the agent may know about the value: its length and the first 8 hex characters of its SHA-256 (32 bits: enough to
// tell two captures apart or confirm the stored copy, far too little to recover any secret worth capturing).
export function receiptFacts(value: string) {
  return { length: value.length, sha256: crypto.createHash('sha256').update(value).digest('hex').slice(0, 8) };
}

// The owner's clipboard, read and restored around a copy button's click. Only the broker runs these, and their output
// never leaves it. Tests point them at fakes (GADDI_CLIPBOARD_READ / GADDI_CLIPBOARD_WRITE).
function clipboardCommand(read: boolean) {
  return read ? process.env.GADDI_CLIPBOARD_READ || '/usr/bin/pbpaste' : process.env.GADDI_CLIPBOARD_WRITE || '/usr/bin/pbcopy';
}
function runClipboard(read: boolean, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = '', size = 0, done = false;
    const child = spawn(clipboardCommand(read), [], { stdio: ['pipe', 'pipe', 'ignore'] });
    const finish = (error?: Error) => { if (done) return; done = true; clearTimeout(timer); if (error) { out = ''; reject(error); } else resolve(out); };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(new Error('clipboard timed out')); }, 2000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { size += chunk.length; if (size > 64 * 1024) { child.kill('SIGKILL'); finish(new Error('clipboard too large')); } else out += chunk; });
    child.on('error', () => finish(new Error('clipboard unavailable')));
    child.on('close', code => finish(code === 0 ? undefined : new Error('clipboard unavailable')));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}
export const clipboard = {
  read: () => runClipboard(true),
  write: (text: string) => runClipboard(false, text).then(() => undefined),
  // The copy button's text arrives a moment after the click; wait for the clipboard to change from what it held.
  async changed(before: string, timeoutMs: number): Promise<string | undefined> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const now = await runClipboard(true);
      if (now !== before) return now;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return undefined;
  },
};
