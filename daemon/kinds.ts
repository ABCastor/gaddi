// daemon/kinds.ts — what could go wrong (KIND-TABLE), and the user's switches for six kinds (KIND-SETTINGS).
//
// Every hold belongs to kinds named here, from ONE table: the hold verbs and protected addresses of the shipped policy,
// and every fixed hold reason the broker produces. tests/policy/kinds.ts holds the table to the shipped policy and to
// the broker's sources (a verb, an address or a reason with no kind fails it), and falsifies each invariant below.
//
// Invariants:
//  1. Unknown means custom, and custom always asks. A verb or address the user added, a reason not in the table, a
//     blind frame, a guarded key: all custom. Only script, checkout, upload, delete, post and signin have a switch.
//  2. An action is allowed by the switches only when EVERY kind it carries is switchable and allowed on EVERY site it
//     touches (the tab, the document that acts, a link's destination), so "Post and pay" stays money and an embedded
//     document cannot escape the tab's rules (FRAME-SCOPE).
//  3. A deny-rule host (Gmail and the user's own refused hosts) is never allowed by a switch, and the user's own
//     protected addresses are custom. Neither the overlay nor a signed change can name such a site (kindSite).
//  4. Settings are written only by the broker, after a verified Touch ID signature when a change allows more
//     (KIND-SIGNED); a change that only takes authority away needs none.
import crypto from 'node:crypto';
import { isRecord } from '../shared/protocol.ts';
import { EVAL_WRITE_HOLD, UPLOAD_HOLD, fold, hostOf, ownPatterns, phraseIn, protections, rx } from './policy.ts';
import type { Policy, PolicyCheck } from './policy.ts';

export const KINDS = ['money', 'checkout', 'send', 'post', 'delete', 'account', 'upload', 'script', 'signin', 'extension', 'custom'] as const;
export type Kind = typeof KINDS[number];
// The kinds the user can switch to allow. Everything else always asks (REVISION 2 of the 28 Nov round).
export const SWITCHABLE = ['script', 'checkout', 'upload', 'delete', 'post', 'signin'] as const;
export type SwitchableKind = typeof SWITCHABLE[number];
// The kinds whose site list is a new list in `kinds`; upload and signin use their existing remembered lists.
const LISTED: readonly string[] = ['script', 'checkout', 'delete', 'post'];
export const isSwitchable = (kind: unknown): kind is SwitchableKind => (SWITCHABLE as readonly unknown[]).includes(kind);
// Which kind a card names when an action carries several: the stricter one. Money, sends and account changes first,
// then the kinds that never soften, then the switchable ones.
const STRICTNESS: readonly Kind[] = ['money', 'send', 'account', 'custom', 'extension', 'delete', 'post', 'upload', 'signin', 'script', 'checkout'];
// The one distinct line a card for an always-asking kind carries; other cards carry none.
export const AT_STAKE: Partial<Record<Kind, string>> = {
  money: 'This moves money.', send: 'This sends a message as you.', account: 'This changes account security.' };

// ---------------------------------------------------------------- the table
const MONEY_VERBS = ['pay', 'pay now', 'paga', 'paga ora', 'procedi al pagamento', 'vai al pagamento', 'conferma pagamento', 'buy',
  'buy now', 'acquista', 'acquista ora', 'compra', 'compra ora', 'place order', 'place your order', 'confirm order',
  'complete purchase', 'ordina ora', 'ordina adesso', 'invia ordine', 'effettua ordine', 'completa ordine', 'conferma ordine',
  'concludi ordine', "concludi l'ordine", 'concludi acquisto', "procedi all'acquisto", 'transfer', 'make transfer',
  'confirm transfer', 'bonifico', 'esegui bonifico', 'conferma bonifico', 'trasferisci', 'disponi', 'conferma disposizione',
  'withdraw', 'deposit', 'preleva', 'versa', 'ricarica'];
const DELETE_VERBS = ['delete', 'delete forever', 'delete permanently', 'remove', 'elimina', 'elimina definitivamente', 'cancella', 'rimuovi'];
export const VERB_KINDS: Readonly<Record<string, Kind>> = Object.freeze({
  ...Object.fromEntries(MONEY_VERBS.map(verb => [verb, 'money'])),
  checkout: 'checkout', 'proceed to checkout': 'checkout', 'vai alla cassa': 'checkout',
  send: 'send', 'send now': 'send', invia: 'send', 'invia ora': 'send',
  ...Object.fromEntries(DELETE_VERBS.map(verb => [verb, 'delete'])),
  ...Object.fromEntries(['close account', 'delete account', 'chiudi conto', 'chiudi account', 'elimina account', 'change password',
    'update password', 'reset password', 'cambia password', 'modifica password', 'reimposta password', 'turn off 2-step verification',
    'remove phone', 'add recovery', 'disattiva verifica in due passaggi',
    // Unsubscribing and cancelling a subscription are account changes (REVISION 2: subscription folds into account).
    'unsubscribe', 'cancel subscription', 'disdici', 'annulla abbonamento', 'annulla iscrizione'].map(verb => [verb, 'account'])),
  post: 'post', publish: 'post', pubblica: 'post', share: 'post', condividi: 'post',
}) as Record<string, Kind>;
export const PATTERN_KINDS: Readonly<Record<string, Kind>> = Object.freeze({
  '/checkout': 'checkout', '/cassa': 'checkout',
  ...Object.fromEntries(['/pagament', '/payment', '/pay\\b', '/carrello/conferma', '/order/confirm', '/ordine/conferma', '/conferma-ordine',
    '/bonific', '/transfer', '/trasferiment', '/disposizion', '/ricaric', '/prelev'].map(pattern => [pattern, 'money'])),
  ...Object.fromEntries(['/settings/security', '/security', '/sicurezza',
    'myaccount\\.google\\.com/(security|signinoptions|intro/security|deleteservices|delete)',
    'accounts\\.google\\.com/.*(password|signinoptions|security|deleteaccount)', '/delete-account', '/close-account',
    '/elimina-account', '/chiudi-conto', '/unsubscribe', '/disdett'].map(pattern => [pattern, 'account'])),
}) as Record<string, Kind>;
// Every fixed hold reason the broker writes, and the reason prefixes it builds from a verb, an address, a key or an operation.
// Built on first use: policy.ts imports this module, so its constants are not ready while this one is evaluated.
let reasonTable: Readonly<Record<string, Kind>> | undefined;
export const reasonKinds = (): Readonly<Record<string, Kind>> => reasonTable ??= Object.freeze<Record<string, Kind>>({
  [UPLOAD_HOLD]: 'upload', [EVAL_WRITE_HOLD]: 'script',
  'sign-in needs owner approval': 'signin', 'create and save a new 1Password login': 'account', 'standing sign-in permission': 'signin',
  'install extension outside owner repositories': 'extension', 'disable Chrome extension': 'extension', 'uninstall Chrome extension': 'extension',
  'send destination requires approval': 'send',
  'click inside an embedded document Gaddi cannot inspect': 'custom', 'drop inside an embedded document Gaddi cannot inspect': 'custom',
  'drag from one document into another': 'custom', 'capture a page-generated download': 'custom',
  // SECRET-FILL-ELSEWHERE: another site's login into this page. Custom, so no switch can ever allow it.
  'fill a password saved for another site': 'custom',
});
export const REASON_PREFIXES = ['verb:', 'enter-submits:', 'url-pattern:', 'key:'] as const;

// K2: a cart page is a page whose WHOLE path is the cart: an optional language segment, an optional store prefix, the
// cart word, and at most a view tail. /cart, /it/cart/, /cart.html, /checkout/cart and /gp/cart/view.html are carts.
// Invariant: a path that merely contains a segment named cart is not one. /alice/cart/settings is a repository's
// settings and /files/basket a folder, where "Delete" deletes something real; /cart/checkout/confirm is a checkout page.
// The language segment is a known store language or a language-region pair, never any two letters: /ab/cart is a
// repository named cart and /my/basket a folder.
const CART_LANGUAGE = '(?:it|en|de|fr|es|pt|nl|us|uk|gb|ie|ca|au|ch|at|be|se|no|dk|fi|pl|[a-z]{2}[-_][a-z]{2})';
const CART_PATH = new RegExp(`^(?:/${CART_LANGUAGE})?(?:/(?:gp|shop|store|checkout))?/(?:cart|carrello|basket|shopping-cart)(?:/|\\.html?|\\.php|/view(?:\\.html?)?/?)?$`);
// Names and addresses that make a held action an account change whatever verb held it: "Delete my account" and
// "Remove security key" are held as deletes, and must not run because the user allowed deleting.
const ACCOUNT_NAMES = /(?:^|[^\p{L}\p{N}])(?:account|conto|profile|profilo|password|passkeys?|security keys?|chiave di sicurezza|two[- ]factor|2fa|mfa|authenticator|autenticazione|recovery|recupero|membership|subscription|abbonamento|iscrizione)(?![\p{L}\p{N}])/iu;
const ACCOUNT_PATHS = /\/(?:two-factor|2fa|mfa|passkeys?|security-keys?|authenticator|recovery|settings\/(?:account|profile|profilo)|account\/(?:delete|close|deactivate|elimina|chiudi))(?:[/.?#]|$)/i;
// An address inside a checkout whose words say the order is sent there: opening it is not the walk.
const ORDER_PATHS = /\/(?:place|submit|complete|confirm|conferma|finali[sz]e|process)[a-z-]*(?:[/.?#]|$)/i;
const parse = (url: string | undefined) => { try { return url ? new URL(url) : undefined; } catch { return undefined; } };
function patternKinds(policy: Policy, url: string | undefined): Kind[] {
  if (!url) return [];
  return protections(policy).patterns.filter(pattern => rx(pattern)?.test(url)).map(pattern => PATTERN_KINDS[pattern] ?? 'custom');
}
// Invariant (K2): a cart is never a payment page; a cart page that is also a money address is a money address.
export function cartPage(policy: Policy, url: string | undefined) {
  const page = parse(url);
  if (!page || patternKinds(policy, url).includes('money')) return false;
  return CART_PATH.test(page.pathname.toLowerCase());
}
// K2: a page whose own address is a checkout or payment page, where a checkout verb may be the commit, not the walk.
function commitPage(policy: Policy, url: string | undefined) {
  const kinds = patternKinds(policy, url);
  return kinds.includes('money') || kinds.includes('checkout') && !cartPage(policy, url);
}
// The kind of one hold verb on the page that acts (K2): removing from a cart is checkout, not delete; a checkout verb
// on a checkout or payment page is money. A verb the table does not know (one the user added) is custom.
export function verbKind(policy: Policy, verb: string, actingURL?: string): Kind {
  const base = VERB_KINDS[fold(verb)] ?? 'custom';
  const kind = base === 'delete' && cartPage(policy, actingURL) ? 'checkout' : base;
  return kind === 'checkout' && commitPage(policy, actingURL) ? 'money' : kind;
}
// The kind of a hold reason alone. Unknown is custom.
export function reasonKind(policy: Policy, reason: string | undefined, actingURL?: string): Kind {
  if (reason === undefined) return 'custom';
  const table = reasonKinds();
  if (Object.hasOwn(table, reason)) return table[reason];
  if (reason.startsWith('verb:')) return verbKind(policy, reason.slice('verb:'.length), actingURL);
  if (reason.startsWith('enter-submits:')) return verbKind(policy, reason.slice('enter-submits:'.length), actingURL);
  if (reason.startsWith('url-pattern:')) return PATTERN_KINDS[reason.slice('url-pattern:'.length)] ?? 'custom';
  return 'custom';
}

// What the broker knows about a held action: its reason, every name it acts on (the grant scan's name), the address of
// the document that acts, and every address it touches (that document, the tab, a link's destination).
// `navigate`: the action only opens `acting` (goto, open). Everything else acts inside the document at `acting`.
export interface KindFacts { name?: string; acting?: string; urls: readonly (string | undefined)[]; navigate?: boolean }
// Every kind an action carries: its reason's, every hold verb in its names, every protected address it touches.
export function actionKinds(policy: Policy, check: PolicyCheck, facts: KindFacts): Kind[] {
  const kinds = new Set<Kind>([reasonKind(policy, check.reason, facts.acting)]);
  if (facts.name) for (const verb of new Set([...protections(policy).verbs, ...policy.hold.verbs])) {
    if (phraseIn(facts.name, verb)) kinds.add(verbKind(policy, verb, facts.acting));
  }
  for (const url of facts.urls) for (const kind of patternKinds(policy, url)) kinds.add(kind);
  // Invariant (K2): removing from a cart is checkout only inside the store. When the action also touches another site
  // (a "Remove" link on a cart page that leads elsewhere, a cart embedded in another site's page) the delete counts.
  if (facts.urls.some(url => url && originOf(url) !== originOf(facts.acting))) {
    if (reasonKind(policy, check.reason) === 'delete') kinds.add('delete');
    if (facts.name) for (const verb of new Set([...protections(policy).verbs, ...policy.hold.verbs])) {
      if (phraseIn(facts.name, verb) && verbKind(policy, verb) === 'delete') kinds.add('delete');
    }
  }
  // Invariant: a held action whose name or address speaks of the account or its security is an account change, whatever
  // verb held it. Only what is already held is classified here; nothing new is held.
  if (facts.name && ACCOUNT_NAMES.test(facts.name) || facts.urls.some(url => ACCOUNT_PATHS.test(parse(url)?.pathname ?? ''))) kinds.add('account');
  // Invariant: an address inside a checkout that says the order is placed there is money, also when it is only opened.
  if (facts.urls.some(url => commitPage(policy, url) && ORDER_PATHS.test(parse(url)?.pathname ?? ''))) kinds.add('money');
  // Invariant (K2, K5.1): the page where the order is placed is money for whatever ACTS in it. A held click, key, choice,
  // sign-in or script whose own document is a checkout page other than the cart, or a payment page, carries money, also
  // when that document is embedded in another site's page; so allowing checkout or scripts never waives it. Opening
  // such an address (goto, open, a link that leads there) is only the walk, and stays checkout.
  if (!facts.navigate && (commitPage(policy, facts.acting) || kinds.has('script') && facts.urls.some(url => commitPage(policy, url)))) kinds.add('money');
  return [...kinds];
}
export const displayKind = (kinds: readonly Kind[]): Kind => STRICTNESS.find(kind => kinds.includes(kind)) ?? 'custom';

// ---------------------------------------------------------------- the user's switches
// The overlay's `kinds`: a switch per kind (default ask) and, for script, checkout, delete and post, the sites where it
// is allowed. Upload and signin keep their existing remembered lists as their sites (uploads.remember, signin.remember).
export type KindSettings = Partial<Record<SwitchableKind, { mode?: 'ask' | 'allow'; sites?: string[] }>>;
function exactOrigin(value: unknown): value is string {
  if (typeof value !== 'string' || !value) return false;
  try {
    const url = new URL(value);
    return url.origin === value && !url.username && !url.password && (url.protocol === 'https:'
      || url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname));
  } catch { return false; }
}
// The shape the overlay and a change must have. Money, send, account, extension and custom have no entry at all.
export function kindSettingsShape(value: unknown): value is KindSettings {
  if (!isRecord(value)) return false;
  return Object.entries(value).every(([kind, entry]) => isSwitchable(kind) && isRecord(entry)
    && Object.keys(entry).every(key => key === 'mode' || key === 'sites' && LISTED.includes(kind))
    && (entry.mode === undefined || entry.mode === 'ask' || entry.mode === 'allow')
    && (entry.sites === undefined || Array.isArray(entry.sites) && entry.sites.every(exactOrigin) && new Set(entry.sites).size === entry.sites.length));
}
// Invariant 3: a site a switch may allow. Never a deny-rule host, never a site the user's own protected addresses cover.
export function kindSite(policy: Policy, site: unknown): site is string {
  return exactOrigin(site) && !protections(policy).hosts.some(host => rx(host)?.test(hostOf(site)))
    && !ownPatterns(policy).some(pattern => rx(pattern)?.test(site + '/'));
}
// One spelling of a setting: allowed switches and listed sites only (ask is the default), sites sorted, empty kinds left out.
export function normalKinds(value: KindSettings): KindSettings {
  const out: KindSettings = {};
  for (const kind of SWITCHABLE) {
    const entry = value[kind];
    if (!entry) continue;
    const sites = [...new Set(entry.sites ?? [])].sort();
    if (entry.mode === 'allow' || sites.length) out[kind] = { ...(entry.mode === 'allow' ? { mode: 'allow' } : {}), ...(sites.length ? { sites } : {}) };
  }
  return out;
}
// KIND-SIGNED: the text whose SHA-256 a change's Touch ID signature binds. One line per allowed switch (`script=allow`)
// and per listed site (`checkout@https://shop.example`), sorted by UTF-16 code units, joined by "\n"; empty when every
// switch asks. The app builds the same text from the settings it shows.
export function canonicalKinds(value: KindSettings): string {
  const settings = normalKinds(value), lines: string[] = [];
  for (const kind of SWITCHABLE) {
    if (settings[kind]?.mode === 'allow') lines.push(`${kind}=allow`);
    for (const site of settings[kind]?.sites ?? []) lines.push(`${kind}@${site}`);
  }
  return lines.sort().join('\n');
}
export const kindsDigest = (value: KindSettings) => crypto.createHash('sha256').update(canonicalKinds(value), 'utf8').digest('hex');
export const kindsSetMessage = (value: KindSettings, ts: unknown) => `kinds.set|${kindsDigest(value)}|${ts}`;
// Whether a change allows anything the current settings do not: a switch turned to allow, or a site added.
export function kindsLoosen(current: KindSettings, next: KindSettings): boolean {
  const now = normalKinds(current), then = normalKinds(next);
  return SWITCHABLE.some(kind => then[kind]?.mode === 'allow' && now[kind]?.mode !== 'allow'
    || (then[kind]?.sites ?? []).some(site => !(now[kind]?.sites ?? []).includes(site)));
}

// ---------------------------------------------------------------- the decision
const originOf = (url: string | undefined) => parse(url)?.origin;
function allowedOn(policy: Policy, kind: Kind, origin: string | undefined) {
  if (!isSwitchable(kind)) return undefined;
  const entry = policy.kinds?.[kind];
  if (entry?.mode === 'allow') return 'setting';
  return origin !== undefined && entry?.sites?.includes(origin) ? origin : undefined;
}
export interface KindDecision { kind: Kind; kinds: Kind[]; origins: string[]; allow: boolean; site?: string }
// The switches' answer for a held action, before any remembered site, grant, zone or sandbox is asked (KIND-ORDER).
// `allow` only under invariants 1 to 3; otherwise the hold goes on to everything that exists today.
export function decideKind(policy: Policy, check: PolicyCheck, facts: KindFacts): KindDecision {
  const kinds = actionKinds(policy, check, facts);
  const origins = [...new Set(facts.urls.map(originOf).filter((origin): origin is string => origin !== undefined && origin !== 'null'))];
  const decision: KindDecision = { kind: displayKind(kinds), kinds, origins, allow: false };
  if (policy.off || check.outcome !== 'hold' || !origins.length) return decision;
  if (origins.some(origin => protections(policy).hosts.some(host => rx(host)?.test(hostOf(origin))))) return decision;
  let site: string | undefined;
  for (const kind of kinds) for (const origin of origins) {
    const by = allowedOn(policy, kind, origin);
    if (by === undefined) return decision;
    if (by !== 'setting') site = by;
  }
  return { ...decision, allow: true, ...(site ? { site } : {}) };
}
// KIND-CARD: what a held card for this decision may offer beyond Allow once. "Always allow <kind> on <site>" for script,
// checkout, delete and post when the action carries that one kind on one site a switch may name (upload and signin keep
// their existing Always allow); and the session-grant rules an agent may ask for instead (browser_grant).
export function cardChoices(policy: Policy, decision: KindDecision) {
  const [site] = decision.origins;
  const single = decision.origins.length === 1 && decision.kinds.length === 1 ? decision.kinds[0] : undefined;
  const alwaysKind = single && LISTED.includes(single) && kindSite(policy, site) ? { kind: single, site } : undefined;
  const grantable = decision.origins.length === 1 && decision.kinds.every(kind => (GRANTABLE as readonly string[]).includes(kind))
    && kindSite(policy, site);
  return { ...(alwaysKind ? { alwaysKind } : {}), ...(grantable ? { grantRules: decision.kinds.map(kind => `${kind} ${site}`) } : {}) };
}
// KIND-CARD: the "Always allow <kind> on <site>" a held record offers, checked again when it is signed and saved: one of
// script, checkout, delete or post, on exactly the record's own site. A record restored from disk is held to the same.
export function rememberedKind(record: { alwaysKind?: unknown; url?: unknown }): { kind: SwitchableKind; site: string } | undefined {
  const offer = record.alwaysKind;
  if (!isRecord(offer) || !LISTED.includes(String(offer.kind)) || !exactOrigin(offer.site)) return undefined;
  return originOf(String(record.url ?? '')) === offer.site ? { kind: offer.kind as SwitchableKind, site: offer.site } : undefined;
}
// The session-grant permissions (grants.ts), named here because a card tells the agent which rule to ask for.
export const GRANTABLE = ['upload', 'post', 'delete', 'script', 'checkout'] as const;
