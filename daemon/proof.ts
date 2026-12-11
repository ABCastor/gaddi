import fs from 'node:fs';
import { hasErrorCode, isRecord } from '../shared/protocol.ts';
import type { StoredApproval } from './approvals.ts';
import crypto from 'node:crypto';
import { GateError } from './approvals.ts';
import { signinSite } from './signin.ts';
import { sendRule, uploadSite, zoneSite, UPLOAD_HOLD } from './policy.ts';
import type { SendRule } from './policy.ts';
import { rememberedKind } from './kinds.ts';

export function approvalMessage(verb: string, a: Pick<StoredApproval, "id" | "kind" | "tab" | "detail" | "url" | "reason" | "rememberable" | "alwaysKind">, ts: unknown, remember = false) {
  const digest = crypto.createHash('sha256').update(a.detail as string, 'utf8').digest('hex');
  const message = `${verb}|${a.id}|${a.kind}|${a.tab ?? ''}|${digest}|${ts}`;
  if (!remember) return message;
  if (verb !== 'grant') throw new GateError('approval-invalid', 'only a sign-in grant, eligible send grant or eligible upload grant can remember a site');
  if (a.kind === 'signin') return `${message}|remember|${signinSite(a.url)}`;
  if (a.kind === 'upload' && a.reason === UPLOAD_HOLD && a.rememberable === true) {
    const site = uploadSite(a.url);
    if (site) return `${message}|remember|${site}`;
  }
  const send = a.rememberable === true ? sendRule(a.url, a.kind, a.reason) : undefined;
  // KIND-CARD: an Always allow <kind> on <site> signs its kind and site, in a form of its own no other remember shares.
  const always = send ? undefined : rememberedKind(a);
  if (always) return `${message}|remember-kind|${always.kind}|${always.site}`;
  if (!send) throw new GateError('approval-invalid', 'only a sign-in grant, eligible send grant, eligible upload grant or a card that offers Always allow can remember a site');
  return `${message}|remember|${send.site}|${send.reason}`;
}

export function signinRevokeMessage(site: string, ts: unknown) { return `signin.revoke|${site}|${ts}`; }

export function uploadRevokeMessage(site: string, ts: unknown) {
  if (uploadSite(site) !== site) throw new GateError('approval-invalid', 'exact upload origin required');
  return `uploads.revoke|${site}|${ts}`;
}

// TEST-ZONE: adding a site needs the user's Touch ID signature over exactly this text. Removing one only takes
// authority away, so it is unsigned.
export function zoneAddMessage(site: string, ts: unknown) {
  if (zoneSite(site) !== site) throw new GateError('approval-invalid', 'exact test zone origin required');
  return `zones.add|${site}|${ts}`;
}

// SANDBOX: turning a test zone into a sandbox needs the user's Touch ID signature over exactly this text, a message of
// its own so that a zones.add signature can never be replayed as a sandbox. Turning it off is unsigned.
export function sandboxAddMessage(site: string, ts: unknown) {
  if (zoneSite(site) !== site) throw new GateError('approval-invalid', 'exact sandbox origin required');
  return `sandbox.add|${site}|${ts}`;
}

export function sendRevokeMessage(rule: SendRule, ts: unknown) {
  if (!sendRule(rule.site, rule.kind, rule.reason)) throw new GateError('approval-invalid', 'exact send scope required');
  return `sends.revoke|${rule.site}|${rule.kind}|${rule.reason}|${ts}`;
}

export function createProofVerifier({ publicKeyPath, usedPath }: { publicKeyPath: string; usedPath: string }) {
  const used = new Set<string>();
  try {
    for (const line of fs.readFileSync(usedPath, 'utf8').split('\n').filter(Boolean)) {
      if (!/^[a-f0-9]{64}$/.test(line)) throw new Error('invalid proof journal');
      used.add(line);
    }
  } catch (e) { if (!hasErrorCode(e, 'ENOENT')) throw e; }

  // Invariant: only a fresh P-256 signature for the exact operation grants authority.
  // Record its decoded signature durably BEFORE acting, so replay (even after restart or
  // with alternative base64 spelling or the equivalent ECDSA (r, n-s) signature) cannot
  // grant authority twice. The authenticated operation+timestamp is also single-use. Journal errors fail closed.
  function verify(proof: unknown, message: string) {
    const invalid = (reason: string): never => { throw new GateError('proof-invalid', reason); };
    if (!isRecord(proof) || typeof proof.ts !== 'number' || !Number.isSafeInteger(proof.ts) || typeof proof.sig !== 'string') return invalid('signed proof {ts, sig} required');
    if (Math.abs(Date.now() - proof.ts) > 60000) invalid('proof timestamp outside 60 seconds');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(proof.sig) || proof.sig.length > 128) invalid('invalid proof signature');
    const signature = Buffer.from(proof.sig, 'base64');
    const fingerprint = crypto.createHash('sha256').update(signature).digest('hex');
    const operation = crypto.createHash('sha256').update('message|' + message, 'utf8').digest('hex');
    if (used.has(fingerprint) || used.has(operation)) invalid('proof signature or operation already used');
    let valid = false;
    try {
      const key = crypto.createPublicKey(fs.readFileSync(publicKeyPath));
      valid = key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1'
        && crypto.verify('sha256', Buffer.from(message, 'utf8'), { key, dsaEncoding: 'der' }, signature);
    } catch { invalid('approver key or signature unavailable or invalid'); }
    if (!valid) invalid('proof signature verification failed');
    const fd = fs.openSync(usedPath, 'a', 0o600);
    try { fs.writeFileSync(fd, fingerprint + '\n' + operation + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    used.add(fingerprint); used.add(operation);
  }
  // Single use for a credential that is not a Secure Enclave proof: remote approval's signature and nonce
  // (remote.ts). The caller names sha256 hex digests; they share this journal, so a replay is refused after a
  // restart too. Invariant: every entry is checked, then all are written and fsynced BEFORE this returns, so the
  // caller acts only on a decision the journal already holds. A journal error throws and spends nothing.
  function spend(entries: string[]) {
    if (entries.length === 0 || !entries.every(entry => /^[a-f0-9]{64}$/.test(entry))) throw new GateError('proof-invalid', 'invalid journal entry');
    if (entries.some(entry => used.has(entry))) throw new GateError('proof-invalid', 'signature or nonce already used');
    const fd = fs.openSync(usedPath, 'a', 0o600);
    try { fs.writeFileSync(fd, entries.join('\n') + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    for (const entry of entries) used.add(entry);
  }
  return { verify, spend, wasSpent: (digest: string) => used.has(digest) };
}
