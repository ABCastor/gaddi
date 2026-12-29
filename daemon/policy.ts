// daemon/policy.ts — loads the gate policy and exposes pure check functions.
// Every check returns { outcome: 'allow' | 'hold' | 'deny', reason }.
// GADDI_POLICY_OFF=1 (test-only) makes every check return allow; the daemon logs a loud warning.

import fs from 'node:fs';
import crypto from 'node:crypto';
import { isRecord, parseJSON, errorMessage } from '../shared/protocol.ts';
import { kindSettingsShape, kindSite, normalKinds } from './kinds.ts';
import type { KindSettings } from './kinds.ts';

interface PolicyData {
 version: number; comment?: string;
 hold: { verbs: string[]; url_patterns: string[]; keys: { url: string; keys: string[] }[]; uploads?: boolean; downloads?: boolean; extensions?: { disable?: boolean; uninstall?: boolean } };
 deny: { comment?: string; verbs_on_hosts: { host: string; verbs: string[] }[]; type_into: string[]; eval_patterns: string[] };
 approvals: { ttl_minutes: number; wait_minutes?: number; grant_rules_max?: number; held_wait_seconds?: number };
 signin?: { remember: string[] };
 sends?: { remember: SendRule[] };
 uploads?: { remember: string[] };
 // Test zones: sites the user marked as their own test ground (TEST-ZONE in docs/authorization.md).
 // `sandbox` lists the zones the user also made sandboxes, where money and sends run too (SANDBOX).
 zones?: { sites: string[]; sandbox?: string[] };
 // Standing allowances set in the defaults (GITHUB-OWN): the user's own GitHub account prefixes.
 allowances?: { github_own: string[] };
 // KIND-SETTINGS (daemon/kinds.ts): the user's switches for script, checkout, upload, delete, post and signin, and the
 // sites where script, checkout, delete and post are allowed. Absent: every kind asks, exactly as before.
 kinds?: KindSettings;
 // SECRET-CAPTURE: the 1Password vaults (by ID) a page's secret may be saved into with browser_click save. Absent or
 // empty: captures are refused. Only an edit of this file changes the list; no gate switch, grant or POLICY_OFF widens it.
 capture?: { vaults: string[] };
 browser:{ window: 'own' | 'shared'; show: 'attention' | 'front'; profile?: string };
}
export interface Policy extends PolicyData { off: boolean; sources: string[] }
export interface SendRule { site: string; kind: 'click' | 'press'; reason: string }
export interface PolicyCheck { rememberable?: boolean; outcome: 'allow' | 'hold' | 'deny'; reason?: string }
type Schema = ((value: unknown) => boolean) | Schema[] | { [key: string]: Schema };

import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_POLICY = path.join(HERE, '..', 'policy', 'policy.default.json');

const ALLOW = (reason = 'ok'): PolicyCheck => ({ outcome: 'allow', reason });
const HOLD = (reason: string): PolicyCheck => ({ outcome: 'hold', reason });
const DENY = (reason: string): PolicyCheck => ({ outcome: 'deny', reason });
// The one reason string an upload hold carries; session grants recognise an upload by it.
export const UPLOAD_HOLD = 'upload of a local file';
export const EVAL_WRITE_HOLD = 'page script that can change the page';

// Deep merge: objects recurse, arrays and scalars from the overlay replace the base.
function merge(base: unknown, overlay: unknown): unknown {
  if (!isRecord(base) || !isRecord(overlay)) return overlay === undefined ? base : overlay;
  const out = { ...base };
  for (const [k, v] of Object.entries(overlay)) out[k] = isRecord(base[k]) && isRecord(v) ? merge(base[k], v) : v;
  return out;
}

const string = (v: unknown): v is string => typeof v === 'string';
const text = (v: unknown): v is string => string(v) && v.trim().length > 0;
const pattern = (v: unknown) => { if (!text(v)) return false; new RegExp(v, 'i'); return true; };
function exactOrigin(value: unknown): boolean {
  if (!text(value)) return false;
  const url = new URL(value);
  return url.origin === value && !url.username && !url.password && (url.protocol === 'https:'
    || url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname));
}
const SEND_VERBS = ['send', 'send now', 'invia', 'invia ora'];
// GITHUB-OWN: an account prefix is exactly https://github.com/<account>/, one GitHub account or organisation name.
// Why: a longer or looser prefix could reach another account, github.com/settings or a host that is not GitHub.
export function githubOwnPrefix(value: unknown): value is string {
  return typeof value === 'string' && /^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/$/.test(value);
}
function sendReason(value: unknown): boolean {
  return typeof value === 'string' && SEND_VERBS.some(verb => value === 'verb:' + verb || value === 'enter-submits:' + verb);
}
const chromeProfileSetting = (v: unknown) => text(v) && v.trim() === v && v.length <= 128
  && !/[\x00-\x1f\x7f/\\]/.test(v) && v !== '.' && v !== '..' && !v.startsWith('-');
const schema: Schema = {
  version: v => v === 3, comment: string,
  hold: { verbs: [text], url_patterns: [pattern], keys: [{ url: pattern, keys: [text] }], uploads: v => typeof v === 'boolean', downloads: v => typeof v === 'boolean',
    extensions: { disable: v => typeof v === 'boolean', uninstall: v => typeof v === 'boolean' } },
  deny: { comment: string, verbs_on_hosts: [{ host: pattern, verbs: [text] }], type_into: [text], eval_patterns: [pattern] },
  approvals: { ttl_minutes: v => typeof v === 'number' && Number.isFinite(v) && v > 0,
    wait_minutes: v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= 720,
    grant_rules_max: v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= 100,
    // HELD-WAIT: whole seconds a held MCP or CLI call waits for the user's answer; 0 turns the wait off. At most 50, so a
    // waited call and its approved action fit inside the shortest client limit (the CLI's and Pi's 60 seconds).
    held_wait_seconds: v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 50 },
  signin: { remember: [exactOrigin] },
  sends: { remember: [{ site: exactOrigin, kind: v => v === 'click' || v === 'press', reason: sendReason }] },
  uploads: { remember: [exactOrigin] },
  zones: { sites: [exactOrigin], sandbox: [exactOrigin] },
  allowances: { github_own: [githubOwnPrefix] },
  // Wrapped so kinds.ts, which imports this module, is only read when a policy is validated.
  kinds: v => kindSettingsShape(v),
  capture: { vaults: [v => typeof v === 'string' && /^[a-z0-9]{26}$/.test(v)] },
  browser: { window: v => v === 'own' || v === 'shared', show: v => v === 'attention' || v === 'front', profile: chromeProfileSetting },
};
function validate(value: unknown, shape: Schema = schema, at = 'policy', required = false): void {
  const invalid = (): never => { throw new Error(`${at}: invalid value`); };
  if (typeof shape === 'function') {
    try { if (!shape(value)) invalid(); } catch { invalid(); }
  } else if (Array.isArray(shape)) {
    if (!Array.isArray(value)) return invalid();
    value.forEach((v, i) => validate(v, shape[0], `${at}[${i}]`, true));
  } else {
    if (!isRecord(value)) return invalid();
    if (required && Object.keys(shape).some(k => !Object.hasOwn(value, k))) invalid();
    for (const [k, v] of Object.entries(value)) {
      if (!Object.hasOwn(shape, k)) throw new Error(`${at}.${k}: unknown field`);
      validate(v, shape[k], `${at}.${k}`);
    }
  }
}

function assertPolicy(value: unknown): asserts value is PolicyData {
  validate(value);
  if (!isRecord(value) || !isRecord(value.hold) || !isRecord(value.deny) || !isRecord(value.approvals)
    || !['verbs', 'url_patterns', 'keys'].every(k => Array.isArray(value.hold && isRecord(value.hold) ? value.hold[k] : undefined))
    || !['verbs_on_hosts', 'type_into', 'eval_patterns'].every(k => Array.isArray(value.deny && isRecord(value.deny) ? value.deny[k] : undefined))
    || typeof value.approvals.ttl_minutes !== 'number' || typeof value.version !== 'number') throw new Error('policy: missing required fields');
}

export function loadPolicy({ overlay = path.join(process.env.GADDI_HOME || path.join(os.homedir(), 'Library/Application Support/Gaddi'), 'policy.json'), off = process.env.GADDI_POLICY_OFF === '1', log = () => {} }: { overlay?: string; off?: boolean; log?: (message: string) => void } = {}): Policy {
  let policy: unknown = parseJSON(fs.readFileSync(DEFAULT_POLICY, 'utf8'));
  validate(policy);
  const sources = [DEFAULT_POLICY];
  // Invariant: an existing overlay must parse and validate before the broker can listen.
  try {
    if (fs.lstatSync(overlay, { throwIfNoEntry: false })) {
      const local = parseJSON(fs.readFileSync(overlay, 'utf8'));
      validate(local);
      assertPolicy(policy);
      const passwords = policy.deny.eval_patterns;
      policy = merge(policy, local);
      // User expression rules add restrictions without removing built-in password checks.
      assertPolicy(policy);
      const localPatterns = isRecord(local) && isRecord(local.deny) && Array.isArray(local.deny.eval_patterns) ? local.deny.eval_patterns.filter((v): v is string => typeof v === 'string') : [];
      policy.deny.eval_patterns = [...new Set([...passwords, ...localPatterns])];
      sources.push(overlay);
    }
  } catch (error) {
    throw new Error(`Invalid policy overlay ${overlay}: ${errorMessage(error)}`);
  }
  assertPolicy(policy);
  for (const rule of policy.sends?.remember ?? []) {
    if (!sendRule(rule.site, rule.kind, rule.reason)) throw new Error('policy.sends.remember: invalid send scope');
  }
  for (const site of policy.uploads?.remember ?? []) {
    if (!uploadSite(site)) throw new Error('policy.uploads.remember: invalid upload site');
  }
  for (const site of policy.zones?.sites ?? []) {
    if (zoneSite(site) !== site) throw new Error('policy.zones.sites: invalid test zone site');
  }
  // SANDBOX: a sandbox is a level on top of a zone. Why: a hand edit must not create a sandbox the user never made a
  // zone, nor one on a site that could never be a zone (identity providers, refused hosts).
  for (const site of policy.zones?.sandbox ?? []) {
    if (zoneSite(site) !== site || !policy.zones?.sites.includes(site)) throw new Error('policy.zones.sandbox: invalid sandbox site');
  }
  // KIND-SETTINGS invariant 3: a hand edit cannot allow a kind on a deny-rule host or a site the user protected.
  for (const entry of Object.values(policy.kinds ?? {})) {
    if ((entry?.sites ?? []).some(site => !kindSite({ ...policy, off: !!off, sources }, site))) throw new Error('policy.kinds: a site on a refused host or a protected address cannot be allowed');
  }
  if (off) {
    log('!!!!!!!!!! GADDI_POLICY_OFF=1: EVERY GATE IS DISABLED. Test-only. Never run like this for real work. !!!!!!!!!!');
  }
  return { ...policy, off: !!off, sources };
}

// Called only after the daemon verifies an app decision. Preserve the user's other rules.
export function setSigninRemember(overlay: string, site: unknown, remember: boolean, off = false): Policy {
  validate({ signin: { remember: [site] } });
  const current = loadPolicy({ overlay, off });
  const local: unknown = fs.existsSync(overlay) ? parseJSON(fs.readFileSync(overlay, 'utf8')) : {};
  validate(local);
  if (!isRecord(local)) throw new Error('Invalid policy overlay');
  const sites = new Set(current.signin?.remember ?? []);
  if (remember) sites.add(site as string); else sites.delete(site as string);
  const updated = { ...local, signin: { remember: [...sites] } };
  return saveRememberedPolicy(overlay, updated, off);
}

function saveRememberedPolicy(overlay: string, updated: unknown, off: boolean): Policy {
  validate(updated);
  const temporary = overlay + '.' + crypto.randomUUID() + '.tmp';
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(updated, null, 2) + '\n'); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temporary, overlay);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
  return loadPolicy({ overlay, off });
}

// The same private atomic overlay writer serves the user-signed remember choices.
export function setSendRemember(overlay: string, rule: SendRule, remember: boolean, off = false): Policy {
  validate({ sends: { remember: [rule] } });
  if (!sendRule(rule.site, rule.kind, rule.reason)) throw new Error('policy.sends.remember: invalid value');
  const current = loadPolicy({ overlay, off });
  const local: unknown = fs.existsSync(overlay) ? parseJSON(fs.readFileSync(overlay, 'utf8')) : {};
  validate(local);
  if (!isRecord(local)) throw new Error('Invalid policy overlay');
  const rules = (current.sends?.remember ?? []).filter(existing => !sameSendRule(existing, rule));
  if (remember) rules.push(rule);
  return saveRememberedPolicy(overlay, { ...local, sends: { remember: rules } }, off);
}
const sameSendRule = (a: SendRule, b: SendRule) => a.site === b.site && a.kind === b.kind && a.reason === b.reason;

export function setUploadRemember(overlay: string, site: unknown, remember: boolean, off = false): Policy {
  validate({ uploads: { remember: [site] } });
  if (!uploadSite(site)) throw new Error('policy.uploads.remember: invalid upload site');
  const current = loadPolicy({ overlay, off });
  const local: unknown = fs.existsSync(overlay) ? parseJSON(fs.readFileSync(overlay, 'utf8')) : {};
  validate(local);
  if (!isRecord(local)) throw new Error('Invalid policy overlay');
  const sites = new Set(current.uploads?.remember ?? []);
  if (remember) sites.add(site as string); else sites.delete(site as string);
  return saveRememberedPolicy(overlay, { ...local, uploads: { remember: [...sites] } }, off);
}

// TEST-ZONE: called only after the daemon verifies the user's Touch ID signature (adding) or for removal,
// which only takes authority away. Same private atomic overlay writer as the remembered choices.
export function setZone(overlay: string, site: unknown, on: boolean, off = false): Policy {
  validate({ zones: { sites: [site] } });
  if (zoneSite(site) !== site) throw new Error('policy.zones.sites: invalid test zone site');
  const current = loadPolicy({ overlay, off });
  const local: unknown = fs.existsSync(overlay) ? parseJSON(fs.readFileSync(overlay, 'utf8')) : {};
  validate(local);
  if (!isRecord(local)) throw new Error('Invalid policy overlay');
  const sites = new Set(current.zones?.sites ?? []);
  if (on) sites.add(site as string); else sites.delete(site as string);
  // Removing a zone also ends its sandbox: a sandbox never outlives the zone it sits on.
  const sandbox = (current.zones?.sandbox ?? []).filter(entry => sites.has(entry));
  return saveRememberedPolicy(overlay, { ...local, zones: { sites: [...sites], ...(sandbox.length ? { sandbox } : {}) } }, off);
}

// SANDBOX: called only after the daemon verifies the user's Touch ID signature over sandbox.add (turning on), or for
// turning off, which only takes authority away. Only a site that is already a test zone can become a sandbox.
export function setSandbox(overlay: string, site: unknown, on: boolean, off = false): Policy {
  validate({ zones: { sites: [], sandbox: [site] } });
  if (zoneSite(site) !== site) throw new Error('policy.zones.sandbox: invalid sandbox site');
  const current = loadPolicy({ overlay, off });
  const local: unknown = fs.existsSync(overlay) ? parseJSON(fs.readFileSync(overlay, 'utf8')) : {};
  validate(local);
  if (!isRecord(local)) throw new Error('Invalid policy overlay');
  const sites = current.zones?.sites ?? [];
  if (on && !sites.includes(site as string)) throw new Error('policy.zones.sandbox: only a test zone can become a sandbox');
  const sandbox = new Set(current.zones?.sandbox ?? []);
  if (on) sandbox.add(site as string); else sandbox.delete(site as string);
  return saveRememberedPolicy(overlay, { ...local, zones: { sites, ...(sandbox.size ? { sandbox: [...sandbox] } : {}) } }, off);
}

// KIND-SIGNED: called only after the daemon checked the change (a verified Touch ID signature when it allows more).
// The settings replace the overlay's `kinds` whole; the same private atomic writer keeps the user's other rules.
export function setKinds(overlay: string, settings: KindSettings, off = false): Policy {
  validate({ kinds: settings });
  const current = loadPolicy({ overlay, off });
  // Checked before writing, so a refused site never reaches the overlay (where it would stop the broker).
  for (const entry of Object.values(settings)) {
    if ((entry?.sites ?? []).some(site => !kindSite(current, site))) throw new Error('policy.kinds: a site on a refused host or a protected address cannot be allowed');
  }
  const local: unknown = fs.existsSync(overlay) ? parseJSON(fs.readFileSync(overlay, 'utf8')) : {};
  validate(local);
  if (!isRecord(local)) throw new Error('Invalid policy overlay');
  const { kinds: _old, ...rest } = local;
  const normal = normalKinds(settings);
  return saveRememberedPolicy(overlay, Object.keys(normal).length ? { ...rest, kinds: normal } : rest, off);
}

// Reject refused hosts and protected pages even when an overlay loosens ordinary holds.
const builtInPolicy: PolicyData = JSON.parse(fs.readFileSync(DEFAULT_POLICY, 'utf8'));
// Invariant: the built-in refused hosts, protected addresses and hold verbs always apply on top of
// the user's overlay, which replaces arrays rather than extending them. Session grants read this
// so that loosening an ordinary hold can never widen what a grant may waive.
export function protections(policy: Policy) {
  return {
    hosts: [...builtInPolicy.deny.verbs_on_hosts, ...policy.deny.verbs_on_hosts].map(rule => rule.host),
    patterns: [...builtInPolicy.hold.url_patterns, ...policy.hold.url_patterns],
    verbs: [...builtInPolicy.hold.verbs, ...policy.hold.verbs],
  };
}
// The protected addresses the user added, beyond the built-in list. Why: a sandbox lifts the built-in payment
// and security holds on its site, but what the user protected by hand still wins, as it does over a test zone.
export function ownPatterns(policy: Policy) {
  return policy.hold.url_patterns.filter(pattern => !builtInPolicy.hold.url_patterns.includes(pattern));
}
export function sendRule(url: unknown, kind: unknown, reason: unknown): SendRule | undefined {
  if (!(kind === 'click' && typeof reason === 'string' && reason.startsWith('verb:')
    || kind === 'press' && typeof reason === 'string' && reason.startsWith('enter-submits:')) || !sendReason(reason)) return;
  try {
    const page = new URL(String(url));
    if (!exactOrigin(page.origin) || page.username || page.password) return;
    if (builtInPolicy.deny.verbs_on_hosts.some(rule => rx(rule.host)?.test(hostOf(page.href))
      && rule.verbs.some(verb => SEND_VERBS.includes(fold(verb))))) return;
    if (builtInPolicy.hold.url_patterns.some(pattern => rx(pattern)?.test(page.href))) return;
    return { site: page.origin, kind: kind as SendRule['kind'], reason: reason as string };
  } catch { return; }
}

// Only a held send can use this exception. Refusals, mixed destructive labels,
// protected pages/destinations and other hold kinds retain their original gates.
export function checkRememberedSend(policy: Policy, url: string, kind: string, check: PolicyCheck,
  name = '', destination = ''): PolicyCheck {
  if (check.outcome !== 'hold') return check;
  const rule = sendRule(url, kind, check.reason);
  if (!rule) return check;
  for (const pattern of policy.hold.url_patterns) {
    if (rx(pattern)?.test(url) || destination && rx(pattern)?.test(destination)) return HOLD(`url-pattern:${pattern}`);
  }
  if (destination && !sendRule(destination, kind, check.reason)) return HOLD('send destination requires approval');
  const dangerous = matchVerb(name, [...builtInPolicy.hold.verbs, ...policy.hold.verbs].filter(verb => !SEND_VERBS.includes(fold(verb))));
  if (dangerous) return HOLD(`verb:${dangerous}`);
  if (policy.sends?.remember.some(existing => sameSendRule(existing, rule))) return ALLOW('owner remembered this send kind on this site');
  return { ...check, rememberable: true };
}

export function uploadSite(url: unknown): string | undefined {
  try {
    const page = new URL(String(url));
    if (!exactOrigin(page.origin) || page.username || page.password) return;
    if (builtInPolicy.deny.verbs_on_hosts.some(rule => rx(rule.host)?.test(hostOf(page.href)))) return;
    if (builtInPolicy.hold.url_patterns.some(pattern => rx(pattern)?.test(page.href))) return;
    return page.origin;
  } catch { return; }
}

// A test zone is a whole site (exact origin) that a session grant could name: https or local http, never a refused
// host (Gmail), never an address on the built-in protected list, and never an identity provider: a zone allows
// sign-in and security changes, and on these sites that would be the user's real identity, not a test account.
const IDENTITY_HOSTS = /(^|\.)(google\.com|apple\.com|icloud\.com|live\.com|microsoft\.com|microsoftonline\.com|1password\.com|1password\.eu|okta\.com|auth0\.com|github\.com)$/i;
export function zoneSite(url: unknown): string | undefined {
  const site = uploadSite(url);
  if (!site) return undefined;
  // A trailing dot names the same host to DNS; it is refused outright rather than normalised.
  const host = new URL(site).hostname;
  return !host.endsWith('.') && !IDENTITY_HOSTS.test(host) ? site : undefined;
}

// Only ordinary upload holds can be remembered. File refusals happen before this check.
export function checkRememberedUpload(policy: Policy, url: string, check: PolicyCheck): PolicyCheck {
  if (check.outcome !== 'hold' || check.reason !== UPLOAD_HOLD) return check;
  const site = uploadSite(url);
  if (!site) return check;
  const protectedScope = protections(policy);
  if (protectedScope.hosts.some(host => rx(host)?.test(hostOf(url)))) return check;
  for (const pattern of protectedScope.patterns) {
    if (rx(pattern)?.test(url)) return HOLD(`url-pattern:${pattern}`);
  }
  if (policy.uploads?.remember.includes(site)) return ALLOW('owner remembered uploads on this site');
  return { ...check, rememberable: true };
}

// ---------------------------------------------------------------- helpers
// Only the user's policy can remember a site; POLICY_OFF grants no sign-in authority.
export function checkSignin(policy: Policy, site: string): PolicyCheck {
  // TEST-ZONE: a test zone signs in by itself, with the login the user stored in 1Password for that site.
  // The user's own refused hosts and protected addresses still win over the zone.
  if (policy.zones?.sites.includes(site) && zoneSite(site) === site
    && !protections(policy).hosts.some(host => rx(host)?.test(hostOf(site)))
    && !policy.hold.url_patterns.some(pattern => rx(pattern)?.test(site + '/'))) return ALLOW('test zone');
  return policy.signin?.remember.includes(site) ? ALLOW('owner remembered this site') : HOLD('sign-in needs owner approval');
}
export function hostOf(url: string) {
  try { return new URL(url).hostname.toLowerCase().replace(/\.$/, ''); } catch { return ''; }
}
// Fold accents, lowercase, collapse whitespace: "Procedi  al PAGAMENTO" -> "procedi al pagamento"
export function fold(s: unknown) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// whole word / phrase match of a folded verb inside a folded name
export function phraseIn(name: unknown, verb: unknown) {
  const n = fold(name), v = fold(verb);
  if (!n || !v) return false;
  return new RegExp(`(^|[^a-z0-9])${esc(v)}([^a-z0-9]|$)`).test(n);
}
// the longest matching verb names the reason ("pay now" rather than "pay")
function matchVerb(name: unknown, verbs: string[]) {
  let best: string | null = null;
  for (const v of verbs || []) if (phraseIn(name, v) && (!best || fold(v).length > fold(best).length)) best = v;
  return best;
}
// How many words a choice's name may have and still be read as an action label. "Delete all my
// files" is a label; "post the letter to the right address" is a sentence, and a quiz answer.
const CHOICE_WORDS = 6;
// What follows a verb when it gives an order: its object ("Delete ALL my files", "Pay £10", "Elimina IL conto"),
// or nothing at all ("Delete", "Send now"). Any other word makes the verb part of a name: "Pay Monthly Mobile" is a
// kind of phone contract, "Post Office collection" a delivery option, "Paga con carta" a payment method.
const ORDER_OBJECT = new RegExp('^(?:[£$€¥]|\\d|l[\'’]|(?:my|your|our|his|her|their|its|the|this|that|these|those|all|every|everything'
  + '|any|a|an|it|them|me|us|now|selected|il|lo|la|i|gli|le|un|uno|una|mio|mia|miei|mie|tuo|tua|questo|questa|questi|queste'
  + '|quello|quella|tutto|tutta|tutti|tutte|ora|adesso|subito)(?:[^a-z0-9]|$))');
// A verb that LEADS a short name, as a whole word, and gives an order there (CHOICE-PROSE): the name is a label for an
// action. Used for choices, where a verb anywhere in the prose is an accident of the sentence, not the intent, and a
// verb that starts a name ("Pay Monthly Mobile") is the name of the thing chosen.
export function leadingVerb(name: unknown, verbs: string[], bare = false): string | null {
  const text = fold(name);
  if (!text || text.split(' ').length > CHOICE_WORDS) return null;
  let best: string | null = null;
  for (const v of verbs || []) {
    const verb = fold(v);
    if (!verb || !text.startsWith(verb)) continue;
    // Whole word only: "poster" does not begin with the verb "post".
    if (text.length > verb.length && !/^[^a-z0-9]/.test(text.slice(verb.length))) continue;
    const rest = text.slice(verb.length).replace(/^[\s:;,.!\-–—]+/, '');
    if (!bare && rest && !ORDER_OBJECT.test(rest)) continue;
    if (!best || verb.length > fold(best).length) best = v;
  }
  return best;
}
// COMMIT-CHOICES: the hold verbs that also begin the names of things a person picks: a contract ("Pay Monthly Mobile"),
// a payment method ("Paga con carta"), a delivery option ("Post Office collection", "Send by courier"), a privacy
// setting ("Share with friends only"). A lexical gate cannot tell "Pay statement balance" from "Pay Monthly Mobile",
// so a chosen name led by one of these is not judged again when the form is sent: CHOICE-PROSE judged it when it was
// clicked, picked by a key or selected. Money and sends keep their own buttons, Enter, payment pages and links as
// gates, and no grant or zone ever waives them.
const NAMING_VERBS = ['send', 'send now', 'invia', 'invia ora', 'pay', 'pay now', 'paga', 'paga ora', 'procedi al pagamento',
  'vai al pagamento', 'conferma pagamento', 'buy', 'buy now', 'acquista', 'acquista ora', 'compra', 'compra ora', 'place order',
  'place your order', 'confirm order', 'complete purchase', 'checkout', 'proceed to checkout', 'ordina ora', 'ordina adesso',
  'invia ordine', 'effettua ordine', 'completa ordine', 'conferma ordine', 'concludi ordine', "concludi l'ordine",
  'concludi acquisto', "procedi all'acquisto", 'vai alla cassa', 'transfer', 'make transfer', 'confirm transfer', 'bonifico',
  'esegui bonifico', 'conferma bonifico', 'trasferisci', 'disponi', 'conferma disposizione', 'withdraw', 'deposit', 'preleva',
  'versa', 'ricarica', 'post', 'publish', 'pubblica', 'share', 'condividi'];
// COMMIT-CHOICES: a choice that is on when a button sends its form is an instruction the button carries out. Every
// other hold verb (delete, remove, close account, change password, unsubscribe, any verb the user adds) that leads
// its short name holds that button, whatever follows the verb: "Delete files older than a month" then "Save" asks.
// The naming verbs above are left to CHOICE-PROSE, so a chosen "Pay Monthly Mobile" never holds the "Continue" after it.
export function commitVerb(name: unknown, verbs: string[]): string | null {
  return leadingVerb(name, verbs.filter(verb => !NAMING_VERBS.includes(fold(verb))), true);
}
// CONTAINER-VERB: a click that lands on a container (a panel, a card, a toolbar) gets the container's name, which is all
// of its text: "logo Hide left panel Add Home … Remove …" holds the names of every button inside it. A verb somewhere in
// that text names one of those buttons, not what clicking the container does. Invariant: an element is a container only
// when the extension counted two or more visible controls inside it AND its name is longer than CONTAINER_WORDS words; a
// button (no controls inside), a short name, or a description without the count is judged exactly as before.
const CONTAINER_WORDS = 12;
export function isContainer(name: unknown, controls: unknown) {
  return typeof controls === 'number' && Number.isFinite(controls) && controls >= 2 && fold(name).split(' ').length > CONTAINER_WORDS;
}
// A container is held on a hold verb only when the verb leads its name (whole word), as its own label would: a dialog
// that opens with "Delete account …" still asks. Deny rules still read the whole name: this only removes false holds.
function containerVerb(name: unknown, verbs: string[]): string | null {
  const text = fold(name);
  let best: string | null = null;
  for (const v of verbs || []) {
    const verb = fold(v);
    if (!verb || !text.startsWith(verb) || text.length > verb.length && !/^[^a-z0-9]/.test(text.slice(verb.length))) continue;
    if (!best || verb.length > fold(best).length) best = v;
  }
  return best;
}
export interface ClickControl { choice?: boolean; commit?: boolean; container?: boolean }
export function rx(pattern: string) { try { return new RegExp(pattern, 'i'); } catch { return null; } }
// Action URL holds apply on every host.
export function checkNavigation(policy: Policy, url: string) {
  if (policy.off) return ALLOW('policy-off');
  for (const pattern of policy.hold.url_patterns || []) {
    const r = rx(pattern);
    if (r && r.test(url)) return HOLD(`url-pattern:${pattern}`);
  }
  return ALLOW();
}

export function checkClick(policy: Policy, host: string, accessibleName: string, control: ClickControl = {}) {
  if (policy.off) return ALLOW('policy-off');
  const name = accessibleName || '';
  // A choice (a checkbox, a radio, an option, or the label of one) is gated on what it names
  // only when the verb leads its name. Its words are the answer being chosen: "the windshield
  // centre post reduces blind spots" is a quiz answer, not a request to publish anything.
  const verbIn = (verbs: string[]) => control.commit ? commitVerb(name, verbs) : control.choice ? leadingVerb(name, verbs) : matchVerb(name, verbs);
  for (const rule of (policy.deny.verbs_on_hosts || [])) {
    const r = rx(rule.host);
    if (!r || !r.test(host || '')) continue;
    const v = verbIn(rule.verbs);
    if (v) return DENY(`verb:${v} on ${host}`);
  }
  const v = control.container && !control.commit && !control.choice ? containerVerb(name, policy.hold.verbs) /* CONTAINER_VERB_TEST_POINT */
    : verbIn(policy.hold.verbs);
  if (v) return HOLD(`verb:${v}`);
  return ALLOW();
}
// Several names judged as one action (SELECT-CHOICE, COMMIT-CHOICES, KEY-CHOICE): the strictest outcome, and the names it
// rests on, so the card can say which option or choice asks.
export function checkNames(policy: Policy, host: string, names: readonly string[], control: ClickControl) {
  const rank = { allow: 0, hold: 1, deny: 2 } as const;
  let check: PolicyCheck = ALLOW();
  const held: string[] = [];
  for (const name of names) {
    const judged = checkClick(policy, host, name, control);
    if (judged.outcome === 'allow') continue;
    held.push(name);
    if (rank[judged.outcome] > rank[check.outcome]) check = judged;
  }
  return { check, held };
}

function normKey(key: string) {
  return String(key || '').split('+').map(k => {
    const t = k.trim().toLowerCase();
    if (t === 'cmd' || t === 'command' || t === 'meta') return 'meta';
    if (t === 'ctrl' || t === 'control') return 'control';
    // The Chrome bridge dispatches Return as Enter; both spellings must hit the same gate.
    if (t === 'return') return 'enter';
    return t;
  }).sort().join('+');
}

// KEY-EFFECT: the few single keys known to destroy something on one site, held under that verb when no text field holds
// the focus. Matched on the exact host (never a pattern: app.fastmail.com.example is not Fastmail) and on the normalised
// key, with the Shift+digit spelling of a sign, because a site may read the key code instead of the character. Invariant:
// this table only ever adds holds; a key missing from it is judged by the other key rules, never allowed by it.
export const SITE_KEYS: readonly { host: string; keys: readonly string[]; verb: string }[] = [
  // Gmail: `#` deletes the open or selected conversations, `!` reports them as spam.
  { host: 'mail.google.com', keys: ['#', 'Shift+3', 'Shift+#'], verb: 'delete' },
  { host: 'mail.google.com', keys: ['!', 'Shift+1', 'Shift+!'], verb: 'report spam' },
  // Fastmail (the council's table, 23 Nov 2026): `d` and `%` delete.
  { host: 'app.fastmail.com', keys: ['d', 'Shift+d', '%', 'Shift+5', 'Shift+%'], verb: 'delete' },
];
export function siteKeyVerb(policy: Policy, host: string, key: string): string | undefined {
  if (policy.off) return undefined;
  const k = normKey(key), h = String(host || '').toLowerCase().replace(/\.$/, '');
  return SITE_KEYS.find(rule => rule.host === h && rule.keys.some(x => normKey(x) === k))?.verb;
}

export function checkPress(policy: Policy, host: string, key: string, focusedFormSubmitName?: string) {
  if (policy.off) return ALLOW('policy-off');
  const k = normKey(key);
  for (const rule of (policy.hold.keys || [])) {
    const r = rx(rule.url);
    if (!r || !r.test(host || '')) continue;
    if ((rule.keys || []).some(x => normKey(x) === k)) return HOLD(`key:${key} on ${host}`);
  }
  if (k === 'enter' && focusedFormSubmitName) {
    const v = matchVerb(focusedFormSubmitName, policy.hold.verbs);
    if (v) return HOLD(`enter-submits:${v}`);
  }
  return ALLOW();
}

// info: { selector, tag, type, autocomplete, matched: [selectors the browser said el.matches()] }
export function checkType(policy: Policy, info: Record<string, unknown>) {
  if (policy.off) return ALLOW('policy-off');
  const el = info || {};
  const tag = fold(el.tag), type = fold(el.type), ac = fold(el.autocomplete);
  for (const sel of (policy.deny.type_into || [])) {
    const matched = el.matched || [];
    if (!Array.isArray(matched) && typeof matched !== 'string') throw new TypeError('(el.matched || []).includes is not a function');
    if (matched.includes(sel)) return DENY(`type-into:${sel}`);
    const m = /^([a-z]*)\[(\w+)=["']?([^"'\]]+)["']?\]$/i.exec(sel.trim());
    if (m) {
      const [, t, attr, val] = m;
      if (t && fold(t) !== tag) continue;
      const have = attr === 'type' ? type : attr === 'autocomplete' ? ac : fold(el[attr]);
      if (have === fold(val)) return DENY(`type-into:${sel}`);
    } else if (fold(sel) === tag) return DENY(`type-into:${sel}`);
  }
  if (type === 'password') return DENY('type-into:password');
  return ALLOW();
}

// Attaching a local file sends it to the site: one-way unless the person's policy says otherwise.
export function checkUpload(policy: Policy) {
  if (policy.off) return ALLOW('policy-off');
  return policy.hold.uploads === false ? ALLOW() : HOLD(UPLOAD_HOLD);
}

export function checkExtension(policy: Policy, operation: string, ownRepo = false): PolicyCheck {
  // Folder trust is a fixed install boundary, not a page-action overlay escape.
  if (operation === 'install') return ownRepo ? ALLOW('owner repository') : HOLD('install extension outside owner repositories');
  if (operation === 'disable' || operation === 'uninstall') return policy.off || policy.hold.extensions?.[operation] === false
    ? ALLOW() : HOLD(`${operation} Chrome extension`);
  return ALLOW();
}

// EVAL-READONLY: a script that reads runs; one that writes (the extension refuses side effects in any other) is the
// user's decision for that exact script, every time. The deny patterns win over both.
export function checkEval(policy: Policy, expression: string, write = false) {
  if (policy.off) return ALLOW('policy-off');
  const src = String(expression || '');
  for (const p of (policy.deny.eval_patterns || [])) {
    const r = rx(p);
    if (r && r.test(src)) return DENY(`eval-pattern:${p}`);
  }
  return write ? HOLD(EVAL_WRITE_HOLD) : ALLOW();
}
