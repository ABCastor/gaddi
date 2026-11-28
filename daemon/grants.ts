// daemon/grants.ts — session grants: the user lets ONE chat skip a few holds, for a while.
//
// Invariants (each is falsified by a mutation in tests/gates/session-grant-mutations.test.sh):
//  1. Only five permissions exist: upload, post, delete, script and checkout (the last two are judged by kind,
//     checkKindGrant below). For upload, post and delete, a hold whose reason is not in the tables
//     below stays held. Money, sends, sign-in, security, protected addresses, keys, navigation,
//     extension operations and any verb an overlay adds are not listed, so they can never be waived.
//     Unknown means held.
//  2. A grant is created only by the broker, after a signed owner decision, from the exact request
//     the user saw. Nothing an agent or a page says can create one.
//  3. A grant belongs to one chat (its session key). A CLI call or another chat never uses it.
//  4. Grants live in memory only. A restart ends them all: authority is never read back from disk.
//  5. Remote approval (remote.ts) asks the user's other device the same question a grant answers, through
//     the same scan (`waive` below), so it can never waive more than a grant could. It only ever adds a
//     decision on one request the user could have approved himself; it creates no standing authority
//     except through the user's own grant request, which it may approve for at most two hours.
import crypto from 'node:crypto';
import { isRecord } from '../shared/protocol.ts';
import { UPLOAD_HOLD, fold, hostOf, phraseIn, protections, rx, ownPatterns, zoneSite } from './policy.ts';
import type { Policy, PolicyCheck } from './policy.ts';
import { actionKinds, GRANTABLE, PATTERN_KINDS } from './kinds.ts';
import type { KindFacts } from './kinds.ts';

export type GrantPermission = typeof GRANTABLE[number];
export interface GrantRule { permission: GrantPermission; origin: string; path: string }
export interface GrantSpec { session: string; rules: GrantRule[]; minutes: number; label?: string }
// `approver` is set only when the user answered from another device (remote.ts); a Touch ID grant has none.
export interface Grant extends GrantSpec { id: string; caller: string; createdAt: number; expiresAt: number; approver?: 'remote' }
export type GrantCheck = PolicyCheck & { grant?: string };
export interface GrantScope { kind: 'click' | 'press' | 'upload'; name?: string; destination?: string }
export type GrantEnd = 'expired' | 'session-ended' | 'revoked';

export const GRANT_MINUTES = { min: 5, max: 720 };
export const GRANT_RULES_MAX = 100, GRANT_RULE_CHARS = 300, GRANT_URL_CHARS = 200, GRANT_LABEL_CHARS = 60;

const PERMISSIONS: readonly string[] = GRANTABLE;
export const isPermission = (value: unknown): value is GrantPermission => typeof value === 'string' && PERMISSIONS.includes(value);
// Invariant 1: these two lists are the whole of what a grant can waive, in folded spelling.
const POST_VERBS = ['post', 'publish', 'pubblica', 'share', 'condividi'];
const DELETE_VERBS = ['delete', 'delete forever', 'delete permanently', 'remove', 'elimina', 'elimina definitivamente', 'cancella', 'rimuovi'];
// Enter submits a form whose destination the broker cannot see, so it keeps grant parity: post and delete only.
const ENTER_VERBS = [...POST_VERBS, ...DELETE_VERBS];
function verbPermission(verb: string): GrantPermission | undefined {
  const folded = fold(verb);
  return POST_VERBS.includes(folded) ? 'post' : DELETE_VERBS.includes(folded) ? 'delete' : undefined;
}

// What a hold's reason lets a grant waive. Anything not named here (url-pattern:, key:, money and
// send verbs, sign-in, extension operations, an overlay's own verbs) maps to nothing and stays held.
export function permissionFor(kind: GrantScope['kind'], reason: string | undefined): GrantPermission | undefined {
  if (reason === undefined) return undefined;
  if (kind === 'upload') return reason === UPLOAD_HOLD ? 'upload' : undefined;
  const prefix = kind === 'click' ? 'verb:' : 'enter-submits:';
  return reason.startsWith(prefix) ? verbPermission(reason.slice(prefix.length)) : undefined;
}

// ---------------------------------------------------------------- request validation
const NEVER = 'only upload, post, delete, script and checkout can be granted for a chat. Payments, purchases, sends, sign-in and security changes can never be granted: they stay held every time';
export const ruleString = (rule: GrantRule) => `${rule.permission} ${rule.origin}${rule.path}`;

function parseRule(input: unknown, policy: Policy): GrantRule {
  if (typeof input !== 'string' || input.length > GRANT_RULE_CHARS) throw new Error(`each rule must be text of at most ${GRANT_RULE_CHARS} characters`);
  const words = input.trim().split(/\s+/);
  const permission = words[0].toLowerCase();
  if (!isPermission(permission)) throw new Error(`"${permission.slice(0, 20)}" cannot be granted: ${NEVER}`);
  if (words.length !== 2) throw new Error('each rule must look like "<upload|post|delete|script|checkout> <https address prefix>"');
  const text = words[1];
  const bad = (why: string): never => { throw new Error(`rule address ${why}`); };
  if (text.length > GRANT_URL_CHARS) bad(`is longer than ${GRANT_URL_CHARS} characters`);
  if (/[\\?#]|%(?:2e|2f|5c)/i.test(text) || /[\u0000-\u001f\u007f-\u009f]/.test(text)) bad('must be a plain address prefix: no query, fragment, backslash, or encoded dot or slash');
  let url: URL;
  try { url = new URL(text); } catch { return bad('must be a full address starting with https://'); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) bad('must use https (http is accepted only on localhost)');
  if (url.username || url.password) bad('must not contain a username or password');
  // The raw spelling is checked, not the parser's output, because the parser quietly resolves dots.
  const raw = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]*(\/.*)?$/.exec(text)?.[1] ?? '/';
  const segments = raw.split('/').slice(1);
  segments.forEach((segment, index) => {
    if (segment === '.' || segment === '..') bad('must not contain . or .. segments');
    if (segment === '' && index < segments.length - 1) bad('must not contain empty path segments (//)');
  });
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : '/';
  const canonical = url.origin + path;
  if (canonical.length > GRANT_URL_CHARS) bad(`is longer than ${GRANT_URL_CHARS} characters`);
  // A site Gaddi refuses outright, or an address on the protected list, is never worth a grant.
  const { hosts, patterns } = protections(policy);
  if (hosts.some(host => rx(host)?.test(hostOf(canonical)))) bad('is on a protected site: it can never be granted');
  // A checkout rule may name a checkout page: that is what it is for. Every other protected address stays refused.
  if (patterns.some(pattern => !(permission === 'checkout' && PATTERN_KINDS[pattern] === 'checkout') && rx(pattern)?.test(canonical))) bad('is a protected address (payments, security, account closure): it can never be granted');
  return { permission, origin: url.origin, path };
}

export function parseGrantRules(input: unknown, policy: Policy): GrantRule[] {
  // AUTH-LARGE-GRANT: the user opts into a larger card; every rule still crosses the same validation.
  const max = policy.approvals.grant_rules_max ?? 20;
  if (!Array.isArray(input) || input.length < 1 || input.length > max) throw new Error(`rules must list 1 to ${max} rules`);
  const unique = new Map<string, GrantRule>();
  for (const entry of input as unknown[]) {
    const rule = parseRule(entry, policy);
    unique.set(ruleString(rule), rule);
  }
  // One order for the same set, so an identical request hashes identically.
  return [...unique].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, rule]) => rule);
}

// The label is an agent's own words, shown to the user as such. No control, format or line characters.
const UNSAFE_LABEL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
export function parseGrantRequest(params: { rules?: unknown; minutes?: unknown; label?: unknown }, policy: Policy) {
  const rules = parseGrantRules(params.rules, policy);
  const { minutes, label } = params;
  if (typeof minutes !== 'number' || !Number.isSafeInteger(minutes) || minutes < GRANT_MINUTES.min || minutes > GRANT_MINUTES.max) {
    throw new Error(`minutes must be a whole number from ${GRANT_MINUTES.min} to ${GRANT_MINUTES.max}`);
  }
  if (label !== undefined && (typeof label !== 'string' || label.length > GRANT_LABEL_CHARS || UNSAFE_LABEL.test(label))) {
    throw new Error(`label must be plain text of at most ${GRANT_LABEL_CHARS} characters`);
  }
  const text = typeof label === 'string' ? label.trim() : '';
  return { rules, minutes, label: text || undefined };
}

export function isGrantSpec(value: unknown): value is GrantSpec {
  return isRecord(value) && typeof value.session === 'string' && typeof value.minutes === 'number'
    && Number.isSafeInteger(value.minutes) && value.minutes >= GRANT_MINUTES.min && value.minutes <= GRANT_MINUTES.max
    && Array.isArray(value.rules) && value.rules.length > 0 && value.rules.length <= GRANT_RULES_MAX && value.rules.every(rule => isRecord(rule) && isPermission(rule.permission)
      && typeof rule.origin === 'string' && typeof rule.path === 'string')
    && (value.label === undefined || typeof value.label === 'string');
}

// ---------------------------------------------------------------- the text the user signs
export function ruleLine(rule: GrantRule) {
  const url = new URL(rule.origin);
  return `${rule.permission} on ${url.protocol === 'http:' ? 'http://' : ''}${url.host}${rule.path === '/' ? '' : rule.path}`;
}
export function durationText(minutes: number) {
  if (minutes < 60) return `${minutes} minutes`;
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  return `${hours} ${hours === 1 ? 'hour' : 'hours'}${rest ? ` ${rest} minutes` : ''}`;
}
// Invariant 2: the user's signature covers a digest of exactly this text (proof.ts binds `detail`),
// and a pending record never changes. So what he reads is what he approves.
export function grantDetail(rules: readonly GrantRule[], minutes: number, label?: string) {
  return [...rules.map(ruleLine), `for ${durationText(minutes)}`, ...(label ? [`“${label}”`] : [])].join('\n');
}

// ---------------------------------------------------------------- use
function parseURL(text: string): URL | undefined {
  try { return new URL(text); } catch { return undefined; }
}
// A rule covers its own address and anything below it, on a path-segment boundary: /settings covers
// /settings and /settings/profile, never /settingsX. The origin must match exactly.
function covers(rule: GrantRule, url: URL) {
  return url.origin === rule.origin && (rule.path === '/' || url.pathname === rule.path || url.pathname.startsWith(rule.path + '/'));
}
function protectedAddress(policy: Policy, url: URL) {
  const { hosts, patterns } = protections(policy);
  return patterns.some(pattern => rx(pattern)?.test(url.href)) || hosts.some(host => rx(host)?.test(hostOf(url.href)));
}

// Which rule set, if any, covers `needed` at `target`. A session grant answers from its own rules; remote
// approval (below) answers "yes, anywhere" because the user decides that one request by hand.
type Cover = (needed: GrantPermission, target: URL) => { id: string } | undefined;

// Turns a hold into an allow only when every one of these holds; otherwise the hold is returned untouched.
// A deny is never changed, and with policy off nothing is held, so nothing here can add authority.
//  - the hold maps to a permission in the tables above (invariant 1);
//  - the cover has a rule of that permission covering the page (invariant 3 is the caller's job: a session
//    grant passes only the calling chat's own grants, none for a CLI call);
//  - the page is not a protected address;
//  - every hold verb in the full accessible name maps to a permission covered on this page, so
//    "Post and pay" stays held even though "post" alone would be waived;
//  - a link's destination is on the same site, covered for the same permission, and not protected.
// Session grants and remote approval share this one scan; neither has a copy of it to drift.
function waive(coveredBy: Cover, policy: Policy, pageURL: string, check: PolicyCheck, scope: GrantScope): GrantCheck {
  const permission = permissionFor(scope.kind, check.reason);
  const page = parseURL(pageURL);
  if (!permission || !page || protectedAddress(policy, page)) return check;
  const grant = coveredBy(permission, page);
  if (!grant) return check;
  if (scope.kind !== 'upload') {
    for (const verb of protections(policy).verbs) {
      if (!phraseIn(scope.name, verb)) continue;
      const needed = verbPermission(verb);
      if (!needed || !coveredBy(needed, page)) return check;
    }
  }
  if (scope.destination) {
    const target = parseURL(scope.destination);
    if (!target || target.origin !== page.origin || protectedAddress(policy, target) || !coveredBy(permission, target)) return check;
  }
  return { outcome: 'allow', reason: 'session grant', grant: grant.id };
}

export function checkGrant(grants: readonly Grant[], policy: Policy, pageURL: string, check: PolicyCheck, scope: GrantScope): GrantCheck {
  if (check.outcome !== 'hold' || grants.length === 0) return check;
  return waive((needed, target) =>
    grants.find(grant => grant.rules.some(rule => rule.permission === needed && covers(rule, target))), policy, pageURL, check, scope);
}
// KIND-GRANT: the script and checkout permissions, judged by kind (daemon/kinds.ts) rather than by reason. Invariants
// (falsified in tests/policy/kinds.ts and tests/gates/kinds-mutations.test.sh):
//  1. Only an action that carries script or checkout is judged here; upload, post and delete keep `waive` above unchanged.
//  2. Every kind the action carries must be a grant permission, covered by a rule of this chat's grants on EVERY address
//     it touches (the document that acts, the tab, a link's destination). So a script on a payment or account page
//     (money, account), a protected address of the user's (custom) or a checkout verb on a payment page (money) stays held.
//  3. A deny-rule host is never covered, as no grant rule can name one.
export function checkKindGrant(grants: readonly Grant[], policy: Policy, check: PolicyCheck, facts: KindFacts): GrantCheck {
  if (check.outcome !== 'hold' || grants.length === 0) return check;
  const kinds = actionKinds(policy, check, facts);
  if (!kinds.some(kind => kind === 'script' || kind === 'checkout') || !kinds.every(kind => isPermission(kind))) return check;
  const urls = facts.urls.filter((url): url is string => !!url).map(parseURL);
  if (!urls.length || urls.some(url => !url || protections(policy).hosts.some(host => rx(host)?.test(hostOf(url.href))))) return check;
  let id: string | undefined;
  for (const kind of kinds) for (const url of urls as URL[]) {
    const grant = grants.find(grant => grant.rules.some(rule => rule.permission === kind && covers(rule, url)));
    if (!grant) return check;
    id ??= grant.id;
  }
  return { outcome: 'allow', reason: 'session grant', grant: id };
}

// TEST-ZONE: a site the user marked as his own test ground. On it, for every caller and until he removes it, the
// broker waives holds on uploads, posts, deletes and account or security changes (passwords, two-step, recovery,
// closing the account, unsubscribing, and the security and account-closure pages). Sign-in is answered in
// policy.ts:checkSignin. Invariants (each falsified by a mutation in tests/gates/session-grant-mutations.test.sh):
//  1. Only these hold reasons are waived. Money (pay, buy, order, transfer, top up and their pages) and sends stay held
//     every time; a sent message may reach a real person and a payment page can claim to be a test, so neither is ever
//     proven fake here. A send the user remembered for a site still runs through its own rule.
//  2. A name that also holds a verb outside the zone set ("Post and pay") stays held, as does a link leaving the zone
//     or reaching a payment page, a refused host (Gmail) or an address the user added to his own protected list.
//  3. Only the user's signed choice puts a site in the list; identity providers can never be zones (policy.ts:zoneSite).
const ZONE_VERBS = [...ENTER_VERBS,
  'close account', 'delete account', 'chiudi conto', 'chiudi account', 'elimina account',
  'change password', 'update password', 'reset password', 'cambia password', 'modifica password', 'reimposta password',
  'turn off 2-step verification', 'remove phone', 'add recovery', 'disattiva verifica in due passaggi',
  'unsubscribe', 'cancel subscription', 'disdici', 'annulla abbonamento', 'annulla iscrizione'];
// The built-in protected addresses that are account or security pages, not money. Everything else stays protected.
const ZONE_PAGES = ['/settings/security', '/security', '/sicurezza', '/delete-account', '/close-account', '/elimina-account',
  '/chiudi-conto', '/unsubscribe', '/disdett'];
const zoneVerb = (verb: string) => ZONE_VERBS.includes(fold(verb));
function zoneBlocked(policy: Policy, url: URL) {
  const { hosts, patterns } = protections(policy);
  return hosts.some(host => rx(host)?.test(hostOf(url.href))) || patterns.some(pattern => !ZONE_PAGES.includes(pattern) && rx(pattern)?.test(url.href));
}
export function zoneCovers(policy: Policy, target: URL) {
  return (policy.zones?.sites ?? []).includes(target.origin) && grantableAddress(target) && !zoneBlocked(policy, target);
}
function zoneReason(kind: ZoneScope['kind'], reason: string | undefined) {
  if (reason === undefined) return false;
  if (kind === 'upload') return reason === UPLOAD_HOLD;
  if (reason.startsWith('url-pattern:')) return ZONE_PAGES.includes(reason.slice('url-pattern:'.length));
  const prefix = kind === 'click' ? 'verb:' : kind === 'press' ? 'enter-submits:' : undefined;
  if (prefix === undefined || !reason.startsWith(prefix)) return false;
  const verb = fold(reason.slice(prefix.length));
  return kind === 'press' ? ENTER_VERBS.includes(verb) : ZONE_VERBS.includes(verb);
}
export interface ZoneScope { kind: 'click' | 'press' | 'upload' | 'navigate'; name?: string; destination?: string }
export function checkZone(policy: Policy, pageURL: string, check: PolicyCheck, scope: ZoneScope): PolicyCheck & { zone?: string } {
  if (check.outcome !== 'hold' || !(policy.zones?.sites ?? []).length) return check;
  const page = parseURL(pageURL);
  // zoneReason is a backstop: every reason it refuses is also stopped by the name scan, zoneBlocked or the destination rule.
  if (!page || !zoneCovers(policy, page) || !zoneReason(scope.kind, check.reason)) return check;
  if (scope.kind === 'click' || scope.kind === 'press') {
    const allowed = scope.kind === 'press' ? (verb: string) => ENTER_VERBS.includes(fold(verb)) : zoneVerb;
    for (const verb of protections(policy).verbs) if (phraseIn(scope.name, verb) && !allowed(verb)) return check;
  }
  const leadsTo = scope.destination;
  if (leadsTo) {
    const target = parseURL(leadsTo);
    if (!target || target.origin !== page.origin || !zoneCovers(policy, target)) return check;
  }
  return { outcome: 'allow', reason: 'test zone', zone: page.origin };
}
// SANDBOX: a test zone the user also made a sandbox with Touch ID. On it, for every
// caller, no hold remains: payments, purchases, orders, transfers and their pages, and sends run too. Invariants (each
// falsified by a mutation in tests/gates/session-grant-mutations.test.sh):
//  1. Only a sandbox site, or a Stripe-hosted test Checkout session while at least one sandbox exists, is covered.
//     Why: Stripe issues the cs_test_ id and its test mode cannot move real money; a live session (cs_live_) or any other
//     provider can, so they stay held.
//  2. A deny stays a deny (nothing here sees one), a guarded secret file is refused before this runs, extension
//     operations never reach it, and a hold whose reason is not in SANDBOX_REASONS (a blind frame, a guarded key) stays.
//  3. A link, or an embedded document, that leaves the sandbox is judged by its own address: the destination, the acting
//     document and the tab around it must all be covered (FRAME-SCOPE). Why: a sandbox page cannot spend real money
//     elsewhere by linking or framing it.
//  4. Refused hosts and the protected addresses the user added still win, as over a zone.
const STRIPE_TEST = /^\/c\/pay\/cs_test_[A-Za-z0-9]+\/?$/;
export const STRIPE_CHECKOUT = 'https://checkout.stripe.com';
function stripeTestSession(url: URL) {
  return url.origin === STRIPE_CHECKOUT && !url.username && !url.password && STRIPE_TEST.test(url.pathname);
}
function sandboxBlocked(policy: Policy, url: URL) {
  return protections(policy).hosts.some(host => rx(host)?.test(hostOf(url.href))) || ownPatterns(policy).some(pattern => rx(pattern)?.test(url.href));
}
// The sandbox that covers an address, named by its site, or undefined. A sandbox is always a zone too (policy.ts).
export function sandboxCovers(policy: Policy, target: URL): string | undefined {
  const sandbox = policy.zones?.sandbox ?? [];
  if (!sandbox.length || sandboxBlocked(policy, target)) return undefined;
  if (sandbox.includes(target.origin) && (policy.zones?.sites ?? []).includes(target.origin) && zoneSite(target.origin) === target.origin
    && grantableAddress(target)) return target.origin;
  return stripeTestSession(target) ? STRIPE_CHECKOUT : undefined;
}
const SANDBOX_HOLDS = ['verb:', 'enter-submits:', 'url-pattern:'];
const sandboxReason = (reason: string | undefined) => reason !== undefined
  && (reason === UPLOAD_HOLD || reason === 'send destination requires approval' || SANDBOX_HOLDS.some(prefix => reason.startsWith(prefix)));
export interface SandboxScope extends ZoneScope { tab?: string }
export function checkSandbox(policy: Policy, pageURL: string, check: PolicyCheck, scope: SandboxScope): PolicyCheck & { zone?: string; sandbox?: true } {
  if (check.outcome !== 'hold' || !(policy.zones?.sandbox ?? []).length || !sandboxReason(check.reason)) return check;
  const page = parseURL(pageURL);
  const site = page && sandboxCovers(policy, page);
  if (!site) return check;
  for (const other of [scope.tab, scope.destination]) {
    if (!other) continue;
    const target = parseURL(other);
    if (!target || !sandboxCovers(policy, target)) return check;
  }
  return { outcome: 'allow', reason: 'sandbox', zone: site, sandbox: true };
}

// GITHUB-OWN: agents do repo, issue and pull-request work on the user's own GitHub
// accounts without asking. Invariants (each falsified by a mutation in tests/gates/session-grant-mutations.test.sh):
//  1. Only post-type and delete-type holds (the session-grant tables) are waived, through the same `waive` scan as a
//     grant: a mixed name ("Delete and pay"), a protected page (security, payments) and a link leaving the prefix stay
//     held. Uploads, sends, money and sign-in are not post or delete, so they stay held.
//  2. Only https://github.com paths under a listed account prefix (policy.default.json allowances.github_own).
//  3. A path with a settings, billing, sponsors or security segment stays held. Why: repo, organisation and account
//     settings (which include deleting or transferring a repo), billing and sponsorships act on the account itself.
const GITHUB = 'https://github.com';
const GITHUB_HELD = ['settings', 'billing', 'sponsors', 'sponsorships', 'security', 'payments', 'payment'];
const GITHUB_OWN = { id: 'github-own' };
export function githubOwnCovers(policy: Policy, target: URL) {
  if (target.origin !== GITHUB || target.username || target.password) return false;
  let segments: string[];
  // A segment is compared decoded and folded, so %73ettings or SETTINGS is still settings.
  try { segments = target.pathname.split('/').slice(1).map(segment => decodeURIComponent(segment).toLowerCase()); }
  catch { return false; }
  if (segments.some(segment => GITHUB_HELD.includes(segment) || segment.includes('/'))) return false;
  // GitHub account names are case-insensitive, so the account segment is compared folded.
  const accounts = (policy.allowances?.github_own ?? []).map(prefix => prefix.slice(GITHUB.length + 1, -1).toLowerCase());
  return segments.length >= 2 && accounts.includes(segments[0]);
}
export function checkGitHubOwn(policy: Policy, pageURL: string, check: PolicyCheck, scope: GrantScope): PolicyCheck & { allowance?: string } {
  if (check.outcome !== 'hold' || scope.kind === 'upload' || !(policy.allowances?.github_own ?? []).length) return check;
  const waived = waive((needed, target) => needed !== 'upload' && githubOwnCovers(policy, target) ? GITHUB_OWN : undefined, policy, pageURL, check, scope);
  return waived.outcome === 'allow' ? { outcome: 'allow', reason: 'github-own allowance', allowance: 'github-own' } : check;
}

// Whether a grant rule asks for nothing a test zone does not already give.
export function zoneCoversRule(policy: Policy, rule: GrantRule) {
  // A zone waives neither scripts nor checkout, so those rules always need the grant.
  if (rule.permission === 'script' || rule.permission === 'checkout') return false;
  const url = parseURL(rule.origin + rule.path);
  return !!url && zoneCovers(policy, url);
}

// The addresses a grant rule can name: https, or http on this Mac, with no credentials in the address (parseRule
// refuses everything else). A page a rule could never name is never covered by any grant, so it is never answerable
// from another device either. tests/policy/grants.ts holds the two lists to the same table.
function grantableAddress(url: URL) {
  return (url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)) && !url.username && !url.password;
}

// Whether this hold is one a session grant covering the whole site could waive. Remote approval (remote.ts)
// uses it to decide which requests may be answered from another device: the same permissions, the same
// protected addresses, the same mixed-name and destination rules, the same addresses, and nothing else.
const EVERYTHING = { id: 'remote' };
export function remoteWaivable(policy: Policy, pageURL: string, check: PolicyCheck, scope: GrantScope): boolean {
  if (check.outcome !== 'hold') return false;
  return waive((_needed, target) => grantableAddress(target) ? EVERYTHING : undefined, policy, pageURL, check, scope).outcome === 'allow';
}

// ---------------------------------------------------------------- the store
// Invariant 4: this map is the only place a grant exists. Nothing is written to disk or read back.
export function createGrants({ minuteMs = 60000, now = Date.now, emit = () => {}, audit = () => {}, log = () => {} }: {
  minuteMs?: number; now?: () => number; emit?: (event: string, data: unknown) => void; audit?: (entry: Record<string, unknown>) => void;
  log?: (...args: unknown[]) => void;
} = {}) {
  const entries = new Map<string, { grant: Grant; timer: NodeJS.Timeout }>();
  const iso = (ms: number) => new Date(ms).toISOString();
  // The public shape never carries the session key: it is what ties a grant to its chat.
  const view = (grant: Grant, mine?: string) => ({ id: grant.id, caller: grant.caller, label: grant.label ?? null,
    rules: grant.rules.map(ruleString), createdAt: iso(grant.createdAt), expiresAt: iso(grant.expiresAt),
    ...(grant.approver ? { approver: grant.approver } : {}),
    mine: mine !== undefined && grant.session === mine });
  const snapshot = (mine?: string) => [...entries.values()].map(entry => view(entry.grant, mine));
  function reportEnd(id: string, grant: Grant, reason: GrantEnd) {
    try { audit({ ts: iso(now()), caller: grant.caller, method: 'grant.end', tab: null, url: '', grant: id, reason, outcome: 'allow', ms: 0 }); }
    catch { log('session grant end could not be audited'); }
    emit('grants.changed', { grants: snapshot() });
  }
  function end(id: string, reason: GrantEnd) {
    const entry = entries.get(id);
    if (!entry) return false;
    // The authority is gone before anything is written: a failing audit must never keep a grant alive
    // or take the broker down from a timer.
    entries.delete(id); clearTimeout(entry.timer);
    reportEnd(id, entry.grant, reason);
    return true;
  }
  // Expiry is checked whenever a grant is looked at, not only by the timer, so a late timer never extends one.
  function expireDue() {
    for (const [id, entry] of [...entries]) if (entry.grant.expiresAt <= now()) end(id, 'expired');
  }
  function activate(spec: GrantSpec & { caller: string; approver?: 'remote' }): Grant {
    const created = now();
    const grant: Grant = { id: crypto.randomBytes(8).toString('hex'), session: spec.session, caller: spec.caller,
      ...(spec.label ? { label: spec.label } : {}), rules: spec.rules.map(rule => Object.freeze({ ...rule })), minutes: spec.minutes, createdAt: created,
      ...(spec.approver ? { approver: spec.approver } : {}),
      expiresAt: created + spec.minutes * minuteMs };
    // AUTH-LARGE-GRANT: approved rule collections cannot be mutated through a shared reference.
    Object.freeze(grant.rules); Object.freeze(grant);
    // Fail closed: a grant whose start cannot be written to the audit does not come into being.
    audit({ ts: iso(created), caller: grant.caller, method: 'grant.start', tab: null, url: '', grant: grant.id,
      ...(grant.approver ? { approver: grant.approver } : {}),
      rules: grant.rules.map(ruleString), expiresAt: iso(grant.expiresAt), outcome: 'allow', ms: 0 });
    const timer = setTimeout(() => end(grant.id, 'expired'), Math.max(0, grant.expiresAt - created));
    timer.unref();
    entries.set(grant.id, { grant, timer });
    emit('grants.changed', { grants: snapshot() });
    return grant;
  }
  // The calling chat's own unexpired grants. No session key (a CLI call) has none.
  function active(session: string | undefined): Grant[] {
    expireDue();
    return session === undefined ? [] : [...entries.values()].map(entry => entry.grant).filter(grant => grant.session === session);
  }
  function list(mine?: string) {
    expireDue();
    return snapshot(mine);
  }
  function revoke(id: string) { return end(id, 'revoked'); }
  function revokeRemote() {
    const revoked = [...entries].filter(([, entry]) => entry.grant.approver === 'remote');
    // Reporting failure must never leave later remote grants active.
    for (const [id, entry] of revoked) { entries.delete(id); clearTimeout(entry.timer); }
    for (const [id, entry] of revoked) reportEnd(id, entry.grant, 'revoked');
  }
  function endSession(session: string) {
    let ended = 0;
    for (const [id, entry] of [...entries]) if (entry.grant.session === session && end(id, 'session-ended')) ended++;
    return ended;
  }
  function stop() { for (const entry of entries.values()) clearTimeout(entry.timer); }
  return { activate, active, list, revoke, revokeRemote, endSession, stop };
}
