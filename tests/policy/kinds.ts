// Pure checks of daemon/kinds.ts (KIND-TABLE, KIND-SETTINGS, KIND-SIGNED, KIND-CARD) and of grants.ts:checkKindGrant
// (KIND-GRANT). No daemon, socket or browser. Every ASSERT_KIND_* name is falsified by a mutation in
// tests/policy/kinds.falsify.ts; the broker wiring is tested in tests/gates/kinds.test.sh.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkEval, checkExtension, checkSignin, checkUpload, loadPolicy, setKinds, SITE_KEYS } from '../../daemon/policy.ts';
import type { Policy, PolicyCheck } from '../../daemon/policy.ts';
import { KINDS, SWITCHABLE, VERB_KINDS, PATTERN_KINDS, REASON_PREFIXES, actionKinds, canonicalKinds, cardChoices, cartPage, decideKind,
  displayKind, kindSettingsShape, kindSite, kindsDigest, kindsLoosen, reasonKind, reasonKinds, rememberedKind, verbKind } from '../../daemon/kinds.ts';
import type { Kind, KindFacts, KindSettings } from '../../daemon/kinds.ts';
import { checkKindGrant, parseGrantRules } from '../../daemon/grants.ts';
import type { Grant } from '../../daemon/grants.ts';
import type { HoldKind, SwitchableKind } from '../../shared/protocol.ts';

// The app's protocol types name the same kinds and switches as the table (checked by tests/typescript.test.sh).
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
export const PROTOCOL_KINDS: [Same<Kind, HoldKind>, Same<typeof SWITCHABLE[number], SwitchableKind>] = [true, true];

const repo = path.resolve(import.meta.dirname, '../..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaddi-kinds-'));
const overlay = path.join(dir, 'policy.json');
const shipped = JSON.parse(fs.readFileSync(path.join(repo, 'policy/policy.default.json'), 'utf8'));
const base = loadPolicy({ overlay: path.join(dir, 'absent.json'), off: false });
const using = (kinds: KindSettings, extra: Partial<Policy> = {}): Policy => ({ ...base, ...extra, kinds });
let passed = 0, failed = 0;
function check(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`PASS ${name}`); }
  catch (error) {
    failed++; process.exitCode = 1;
    console.log(`FAIL ASSERTION kinds: ${name}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
  }
}
const hold = (reason: string): PolicyCheck => ({ outcome: 'hold', reason });
const SHOP = 'https://shop.example';
const on = (url: string, name?: string, more: string[] = []): KindFacts => ({ ...(name ? { name } : {}), acting: url, urls: [url, ...more] });
const allowed = (policy: Policy, reason: string, facts: KindFacts) => decideKind(policy, hold(reason), facts).allow;

// ---------------------------------------------------------------- the table is total
check('ASSERT_KIND_TOTAL', () => {
  assert.equal(KINDS.length, 11, 'eleven kinds: subscription folds into account');
  assert.deepEqual([...SWITCHABLE].sort(), ['checkout', 'delete', 'post', 'script', 'signin', 'upload']);
  assert.deepEqual(Object.keys(VERB_KINDS).sort(), [...shipped.hold.verbs].sort(), 'every shipped hold verb has a kind, and no stale entry');
  assert.deepEqual(Object.keys(PATTERN_KINDS).sort(), [...shipped.hold.url_patterns].sort(), 'every shipped protected address has a kind');
  for (const kind of [...Object.values(VERB_KINDS), ...Object.values(PATTERN_KINDS), ...Object.values(reasonKinds())]) assert.ok(KINDS.includes(kind), kind);
  // Every hold reason the broker's sources write: a fixed one is in the table, a built one starts with a known prefix.
  const sources = fs.readdirSync(path.join(repo, 'daemon')).filter(file => file.endsWith('.ts'))
    .map(file => fs.readFileSync(path.join(repo, 'daemon', file), 'utf8')).join('\n');
  const fixed = [...sources.matchAll(/HOLD\('([^']+)'\)/g), ...sources.matchAll(/outcome: ?'hold', ?reason: ?'([^']+)'/g)].map(m => m[1]);
  const built = [...sources.matchAll(/HOLD\(`([^`$]*)\$\{/g), ...sources.matchAll(/outcome: ?'hold', ?reason: ?'([^']*)' \+/g)].map(m => m[1]);
  assert.ok(fixed.length >= 6 && built.length >= 5, 'the scan finds the broker\'s holds');
  for (const reason of fixed) assert.ok(Object.hasOwn(reasonKinds(), reason) || REASON_PREFIXES.some(prefix => reason.startsWith(prefix)), `a hold reason with no kind: ${reason}`);
  for (const prefix of built.filter(Boolean)) assert.ok((REASON_PREFIXES as readonly string[]).includes(prefix), `a built reason with no kind: ${prefix}`);
  for (const reason of Object.keys(reasonKinds())) assert.ok(sources.includes(`'${reason}'`) || ['upload of a local file', 'page script that can change the page',
    'disable Chrome extension', 'uninstall Chrome extension'].includes(reason), `stale reason: ${reason}`);
  // The reasons built from an operation or a constant, produced by the real checks.
  const made = [checkUpload(base), checkEval(base, 'x', true), checkSignin(base, SHOP), checkExtension(base, 'install'),
    checkExtension(base, 'disable'), checkExtension(base, 'uninstall')];
  assert.deepEqual(made.map(made => reasonKind(base, made.reason)), ['upload', 'script', 'signin', 'extension', 'extension', 'extension']);
  for (const rule of SITE_KEYS) assert.equal(verbKind(base, rule.verb), rule.verb === 'delete' ? 'delete' : 'custom', rule.verb);
  assert.equal(reasonKind(base, 'something new'), 'custom', 'unknown is custom');
  assert.equal(reasonKind(base, undefined), 'custom');
  assert.equal(verbKind(base, 'submit record'), 'custom', 'a verb the user added is custom');
  assert.equal(reasonKind(base, 'url-pattern:ticktick\\.com/billing'), 'custom', 'an address the user added is custom');
  assert.equal(verbKind(base, 'unsubscribe'), 'account', 'unsubscribing is an account change');
  assert.equal(reasonKind(base, 'url-pattern:/disdett'), 'account');
});

// ---------------------------------------------------------------- K2
check('ASSERT_KIND_K2_CART', () => {
  for (const page of ['/cart', '/cart/', '/cart.html', '/carrello', '/basket?x=1', '/checkout/cart', '/gp/cart/view.html', '/IT/Cart'])
    assert.equal(verbKind(base, 'rimuovi', SHOP + page), 'checkout', `removing from a cart is checkout: ${page}`);
  for (const page of ['/cartoon', '/settings', '/', '/carrello/conferma', '/account/carts-history'])
    assert.equal(verbKind(base, 'remove', SHOP + page), 'delete', `elsewhere it is delete: ${page}`);
  assert.equal(cartPage(base, `${SHOP}/carrello/conferma`), false, 'an order confirmation is a money address, not a cart');
  assert.equal(cartPage(base, `${SHOP}/cart?next=/payment/now`), false, 'a cart address that also reads as a money address is a money address');
  assert.equal(verbKind(base, 'delete account', `${SHOP}/cart`), 'account', 'deleting an account on a cart page is still an account change');
  // A path that only contains a segment named like a cart is not a cart: there "Delete" deletes something real.
  for (const page of ['/alice/cart/settings', '/files/basket', '/orgs/cart/people', '/mail/Cart/42', '/cart/checkout/confirm', '/basket/checkout/review',
    '/cart/items/7/delete', '/account/cart', '/ab/cart', '/my/basket', '/xx/carrello'])
    assert.equal(verbKind(base, 'delete', SHOP + page), 'delete', `a segment named like a cart is not the cart: ${page}`);
  for (const page of ['/it/cart', '/en-gb/cart/', '/it_it/carrello', '/shop/cart', '/store/basket', '/checkout/cart/', '/gp/cart/view.html', '/cart/view', '/shopping-cart', '/cart.php'])
    assert.equal(cartPage(base, SHOP + page), true, `the whole path is the cart: ${page}`);
});
check('ASSERT_KIND_CART_INSIDE_STORE', () => {
  const all = using({ checkout: { mode: 'allow' } });
  // Removing from a cart is checkout only inside the store: a link that leads to another site keeps the delete.
  assert.equal(allowed(all, 'verb:remove', on(`${SHOP}/cart`, 'Remove', [`${SHOP}/cart/remove?id=7`])), true, 'a Remove link inside the store runs');
  assert.equal(allowed(all, 'verb:remove', on(`${SHOP}/cart`, 'Remove', ['https://files.example/api/delete?id=7'])), false, 'a Remove link to another site asks');
  assert.deepEqual(actionKinds(base, hold('verb:remove'), on(`${SHOP}/cart`, 'Remove', ['https://files.example/api/delete?id=7'])).sort(), ['checkout', 'delete']);
  assert.equal(allowed(all, 'verb:remove', { acting: `${SHOP}/cart`, urls: [`${SHOP}/cart`, 'https://files.example/api/delete?id=7'] }), false, 'the hold reason alone carries the delete');
  assert.equal(allowed(all, 'url-pattern:/checkout', { name: 'Remove', acting: `${SHOP}/checkout/cart`, urls: [`${SHOP}/checkout/cart`, 'https://blog.example/post'] }), false,
    'a cart embedded in another site: the delete in its name counts');
});
check('ASSERT_KIND_ACCOUNT_WORDS', () => {
  const six = using({ script: { mode: 'allow' }, checkout: { mode: 'allow' }, upload: { mode: 'allow' }, delete: { mode: 'allow' }, post: { mode: 'allow' }, signin: { mode: 'allow' } });
  for (const [name, page] of [['Delete my account', '/settings/x'], ['Elimina il mio account', '/profilo'], ['Remove security key', '/settings/keys'], ['Delete passkey', '/me'],
    ['Delete', '/settings/two-factor'], ['Remove', '/account/passkeys'], ['Delete', '/settings/account'], ['Remove authenticator app', '/me'], ['Elimina profilo', '/me']] as const) {
    assert.equal(displayKind(actionKinds(base, hold('verb:delete'), on(SHOP + page, name))), 'account', `${name} on ${page} is an account change`);
    assert.equal(allowed(six, 'verb:delete', on(SHOP + page, name)), false, `${name} on ${page} asks with every switch on Allow`);
  }
  for (const [name, page] of [['Delete', '/files'], ['Remove member', '/orgs/acme/people'], ['Delete accounting report', '/reports'], ['Remove', '/accounts-payable/7']] as const)
    assert.equal(allowed(six, 'verb:delete', on(SHOP + page, name)), true, `${name} on ${page} is a plain delete`);
});
check('ASSERT_KIND_ORDER_ADDRESS', () => {
  const both = using({ checkout: { mode: 'allow' }, script: { mode: 'allow' } });
  // An address inside a checkout that says the order is placed there is money, also when it is only opened.
  for (const page of ['/checkout/place-order', '/checkout/submit', '/it/checkout/confirm', '/cassa/conferma', '/checkout/complete?id=7'])
    assert.equal(allowed(both, 'url-pattern:/checkout', { acting: SHOP + page, urls: [SHOP + page], navigate: true }), false, `opening ${page} asks`);
  assert.equal(allowed(both, 'verb:checkout', { name: 'Checkout', acting: `${SHOP}/cart`, urls: [`${SHOP}/cart`, `${SHOP}/checkout/submit`] }), false, 'a link that leads there asks');
  for (const page of ['/checkout', '/it/checkout', '/checkout/shipping', '/checkout/cart', '/cassa'])
    assert.equal(allowed(both, 'url-pattern:/checkout', { acting: SHOP + page, urls: [SHOP + page], navigate: true }), true, `opening ${page} is the walk`);
  assert.equal(allowed(both, 'verb:delete', on(`${SHOP}/blog/submit`, 'Delete')), false, 'delete is not allowed here, so it asks as a delete');
  assert.deepEqual(actionKinds(base, hold('verb:delete'), on(`${SHOP}/blog/submit`, 'Delete')), ['delete'], 'outside a checkout the word means nothing');
});
check('ASSERT_KIND_COMMIT_PAGE_ACTS', () => {
  const both = using({ checkout: { mode: 'allow' }, script: { mode: 'allow' }, signin: { mode: 'allow' }, delete: { mode: 'allow' } });
  const frame = 'https://pay.example/checkout/buy/abc?embed=1';
  // Whatever acts inside the page where the order is placed is money, also when that page is embedded elsewhere.
  assert.equal(allowed(both, 'url-pattern:/checkout', { name: 'Subscribe', acting: frame, urls: [frame, `${SHOP}/pricing`] }), false, 'a click inside an embedded checkout page asks');
  assert.equal(allowed(both, 'verb:rimuovi', on(`${SHOP}/checkout/review`, 'Rimuovi')), false, 'a held click on the checkout page asks');
  assert.equal(allowed(both, 'page script that can change the page', on(`${SHOP}/cart/checkout/confirm`)), false, 'a script on a checkout page under a cart path asks');
  assert.equal(allowed(both, 'verb:checkout', on(`${SHOP}/basket/checkout/review`, 'Checkout')), false, 'a checkout button there is the commit');
  assert.equal(allowed(both, 'sign-in needs owner approval', { acting: `${SHOP}/bonifico/conferma`, urls: [`${SHOP}/`, `${SHOP}/bonifico/conferma`] }), false, 'a password fill on a payment page asks');
  assert.equal(allowed(both, 'sign-in needs owner approval', { acting: `${SHOP}/login`, urls: [`${SHOP}/`, `${SHOP}/login`] }), true, 'a sign-in on a login page runs when the user allowed sign-in');
  assert.equal(allowed(both, 'create and save a new 1Password login', { acting: `${SHOP}/join`, urls: [`${SHOP}/`, `${SHOP}/join`] }), false, 'creating an account as the user always asks');
  // Opening such an address is only the walk there.
  assert.equal(allowed(both, 'url-pattern:/checkout', { acting: `${SHOP}/checkout/shipping`, urls: [`${SHOP}/checkout/shipping`], navigate: true }), true, 'goto a checkout address is the walk');
  assert.equal(allowed(both, 'verb:vai alla cassa', { name: 'Vai alla cassa', acting: `${SHOP}/it/product/7`, urls: [`${SHOP}/it/product/7`, `${SHOP}/it/checkout`] }), true, 'a link from a product page to the checkout is the walk');
  assert.equal(allowed(both, 'verb:rimuovi', on(`${SHOP}/checkout/cart`, 'Rimuovi')), true, 'the cart is not the commit page');
});
check('ASSERT_KIND_K2_COMMIT', () => {
  for (const page of ['/checkout/shipping', '/checkout', '/cassa', '/payment', '/ordine/conferma'])
    assert.equal(verbKind(base, 'vai alla cassa', SHOP + page), 'money', `a checkout verb on a checkout or payment page is money: ${page}`);
  for (const page of ['/checkout/cart', '/cart', '/product/7', '/'])
    assert.equal(verbKind(base, 'proceed to checkout', SHOP + page), 'checkout', `walking to the checkout: ${page}`);
  for (const page of ['/cart', '/product/7']) assert.equal(verbKind(base, 'pay', SHOP + page), 'money', 'a money verb is always money');
  assert.deepEqual(actionKinds(base, hold('url-pattern:/checkout'), on(`${SHOP}/checkout/payment`)).sort(), ['checkout', 'money'], 'a money address is money');
});
check('ASSERT_KIND_STRICTER', () => {
  const kinds = actionKinds(base, hold('verb:post'), on(`${SHOP}/blog`, 'Post and pay'));
  assert.deepEqual(kinds.sort(), ['money', 'post']);
  assert.equal(displayKind(kinds), 'money', '"Post and pay" is money');
  assert.equal(allowed(using({ post: { mode: 'allow' } }), 'verb:post', on(`${SHOP}/blog`, 'Post and pay')), false, 'and it asks');
  assert.equal(displayKind(['checkout', 'script']), 'script');
  assert.equal(displayKind(['delete', 'custom']), 'custom', 'custom never softens');
});

// ---------------------------------------------------------------- the switches
const examples: [typeof SWITCHABLE[number], string, KindFacts][] = [
  ['script', 'page script that can change the page', on(`${SHOP}/search`)],
  ['checkout', 'url-pattern:/checkout', on(`${SHOP}/checkout/cart`)],
  ['checkout', 'verb:rimuovi', on(`${SHOP}/checkout/cart`, 'Rimuovi')],
  ['upload', 'upload of a local file', on(`${SHOP}/profile`)],
  ['delete', 'verb:delete', on(`${SHOP}/items/3`, 'Delete')],
  ['post', 'enter-submits:post', on(`${SHOP}/blog`, 'Post')],
  ['signin', 'sign-in needs owner approval', { urls: [`${SHOP}/`] }],
];
check('ASSERT_KIND_MODES', () => {
  for (const [kind, reason, facts] of examples) {
    assert.equal(allowed(base, reason, facts), false, `${kind} asks by default`);
    assert.equal(allowed(using({ [kind]: { mode: 'ask' } }), reason, facts), false, `${kind} on ask asks`);
    const decision = decideKind(using({ [kind]: { mode: 'allow' } }), hold(reason), facts);
    assert.ok(decision.allow, `${kind} on allow runs`);
    assert.equal(decision.kind, kind); assert.equal(decision.site, undefined, 'a switch, not a site entry, decided');
    for (const other of SWITCHABLE.filter(other => other !== kind))
      assert.equal(allowed(using({ [other]: { mode: 'allow' } }), reason, facts), false, `${other} on allow does not cover ${kind}`);
    if (kind === 'upload' || kind === 'signin') continue;
    const site = decideKind(using({ [kind]: { sites: [SHOP] } }), hold(reason), facts);
    assert.ok(site.allow, `${kind} allowed on its site`); assert.equal(site.site, SHOP, 'the site entry is named');
    assert.equal(allowed(using({ [kind]: { sites: ['https://other.example'] } }), reason, facts), false, `${kind} on another site asks`);
  }
  assert.equal(allowed(using({ checkout: { mode: 'allow' } }), 'verb:vai alla cassa', on(`${SHOP}/checkout/shipping`, 'Vai alla cassa')), false,
    'checkout on allow does not cover the commit on a checkout page (money)');
  assert.equal(allowed(using({ delete: { mode: 'allow' } }), 'verb:rimuovi', on(`${SHOP}/cart`, 'Rimuovi')), false,
    'delete on allow does not cover removing from a cart (checkout)');
  assert.equal(allowed(using({ checkout: { mode: 'allow' } }), 'verb:remove', on(`${SHOP}/settings`, 'Remove')), false,
    'checkout on allow does not cover a real deletion');
  assert.equal(decideKind({ ...using({ delete: { mode: 'allow' } }), off: true }, hold('verb:delete'), on(SHOP, 'Delete')).allow, false, 'nothing to decide with the gates off');
});
check('ASSERT_KIND_ALWAYS_ASK', () => {
  const everything = using(Object.fromEntries(SWITCHABLE.map(kind => [kind, { mode: 'allow', sites: [SHOP] }])) as KindSettings);
  // A hand-built policy that names kinds without a switch, as no validated overlay can.
  const forged = { ...everything, kinds: { ...everything.kinds, money: { mode: 'allow' }, send: { mode: 'allow' }, account: { mode: 'allow' },
    extension: { mode: 'allow' }, custom: { mode: 'allow' } } } as unknown as Policy;
  for (const [reason, facts] of [['verb:pay', on(`${SHOP}/cart`, 'Pay now')], ['verb:send', on(`${SHOP}/inbox`, 'Send')],
    ['verb:change password', on(`${SHOP}/profile`, 'Change password')], ['url-pattern:/security', on(`${SHOP}/security`)],
    ['verb:unsubscribe', on(`${SHOP}/news`, 'Unsubscribe')], ['disable Chrome extension', { urls: ['chrome://extensions/'] }],
    ['key:Meta+Enter on mail.example', on(`${SHOP}/x`)], ['verb:submit record', on(`${SHOP}/x`, 'Submit record')],
    ['click inside an embedded document Gaddi cannot inspect', on(`${SHOP}/x`)], ['send destination requires approval', on(`${SHOP}/x`)]] as const) {
    assert.equal(decideKind(forged, hold(reason), facts).allow, false, `${reason} always asks`);
  }
});
check('ASSERT_KIND_EVERY_SITE', () => {
  const shopOnly = using({ delete: { sites: [SHOP] } });
  assert.equal(allowed(shopOnly, 'verb:delete', { name: 'Delete', acting: 'https://embed.example/x', urls: ['https://embed.example/x', `${SHOP}/page`] }), false,
    'an embedded document of another site needs its own allow (FRAME-SCOPE)');
  assert.equal(allowed(shopOnly, 'verb:delete', on(`${SHOP}/page`, 'Delete', ['https://elsewhere.example/next'])), false, 'and so does a link to another site');
  assert.ok(allowed(using({ delete: { sites: [SHOP, 'https://embed.example'] } }), 'verb:delete',
    { name: 'Delete', acting: 'https://embed.example/x', urls: ['https://embed.example/x', `${SHOP}/page`] }), 'both sites allowed');
  assert.equal(allowed(using({ delete: { mode: 'allow' } }), 'verb:delete', on(`${SHOP}/page`, 'Delete', [`${SHOP}/checkout`])), false,
    'a link to a checkout page carries checkout too');
});
check('ASSERT_KIND_FLOORS', () => {
  const all = using({ delete: { mode: 'allow' }, post: { mode: 'allow' }, script: { mode: 'allow' } });
  assert.equal(allowed(all, 'verb:delete', on('https://mail.google.com/mail/u/0', 'Delete')), false, 'never on a deny-rule host');
  assert.equal(allowed(all, 'enter-submits:delete', on('https://mail.google.com/mail/u/0', '#')), false, "Gmail's delete key always asks");
  const own = using({ delete: { mode: 'allow' } }, { hold: { ...base.hold, url_patterns: [...base.hold.url_patterns, 'shop\\.example/billing'] } });
  assert.equal(allowed(own, 'verb:delete', on(`${SHOP}/billing/cards`, 'Delete')), false, "the user's own protected address beats every allow");
  assert.equal(kindSite(base, 'https://mail.google.com'), false);
  assert.equal(kindSite(using({}, { hold: { ...base.hold, url_patterns: ['shop\\.example'] } }), SHOP), false, 'a site the user protected');
  assert.equal(kindSite(own, SHOP), true, 'a site with one protected address can be named; that address stays custom');
  assert.equal(kindSite(base, SHOP), true); assert.equal(kindSite(base, `${SHOP}/x`), false); assert.equal(kindSite(base, 'http://shop.example'), false);
  for (const bad of [{ money: { mode: 'allow' } }, { send: { sites: [SHOP] } }, { account: { mode: 'ask' } }, { custom: { mode: 'allow' } },
    { extension: { mode: 'allow' } }, { subscription: { mode: 'allow' } }, { checkout: { mode: 'block' } }, { upload: { sites: [SHOP] } },
    { signin: { sites: [SHOP] } }, { post: { sites: [`${SHOP}/x`] } }, { post: { sites: [SHOP, SHOP] } }, { post: { mode: 'allow', note: 1 } }, [], null])
    assert.equal(kindSettingsShape(bad), false, JSON.stringify(bad));
  assert.ok(kindSettingsShape({ checkout: { mode: 'allow', sites: [SHOP] }, upload: { mode: 'ask' }, signin: {} }));
  // A hand-edited overlay with a refused site or an invalid kind stops the broker (loadPolicy throws before it listens).
  for (const body of [{ kinds: { delete: { sites: ['https://mail.google.com'] } } }, { kinds: { money: { mode: 'allow' } } },
    { hold: { url_patterns: ['shop\\.example'] }, kinds: { post: { sites: [SHOP] } } }]) {
    fs.writeFileSync(overlay, JSON.stringify(body));
    assert.throws(() => loadPolicy({ overlay }), /Invalid policy overlay|policy\.kinds/, JSON.stringify(body));
  }
});
check('ASSERT_KIND_SCRIPT_PROTECTED', () => {
  const scripts = using({ script: { mode: 'allow' }, checkout: { mode: 'allow' } });
  const run = (url: string, policy = scripts) => allowed(policy, 'page script that can change the page', on(url));
  assert.ok(run(`${SHOP}/search`)); assert.ok(run(`${SHOP}/checkout/cart`), 'a cart page, with checkout allowed');
  for (const page of [`${SHOP}/payment/new`, `${SHOP}/checkout/payment`, `${SHOP}/checkout/shipping`, `${SHOP}/cassa`, `${SHOP}/settings/security`, 'https://accounts.google.com/x/password',
    `${SHOP}/unsubscribe`, 'https://mail.google.com/mail/u/0'])
    assert.equal(run(page), false, `a waived script never runs on ${page}`);
  const own = using({ script: { mode: 'allow' } }, { hold: { ...base.hold, url_patterns: [...base.hold.url_patterns, 'shop\\.example/billing'] } });
  assert.equal(run(`${SHOP}/billing`, own), false, "nor on the user's own protected address");
  assert.equal(run(`${SHOP}/checkout/cart`, using({ script: { mode: 'allow' } })), false, 'a cart page carries checkout too');
});

// ---------------------------------------------------------------- the signed change
check('ASSERT_KIND_SIGNED_TEXT', () => {
  const settings: KindSettings = { post: { sites: ['https://b.example', 'https://a.example'] }, script: { mode: 'allow' }, checkout: { mode: 'ask' }, upload: { mode: 'allow' } };
  assert.equal(canonicalKinds(settings), 'post@https://a.example\npost@https://b.example\nscript=allow\nupload=allow');
  assert.equal(canonicalKinds({}), '');
  assert.equal(kindsDigest(settings), kindsDigest({ upload: { mode: 'allow' }, script: { mode: 'allow' }, post: { sites: ['https://a.example', 'https://b.example'] } }), 'one spelling');
  assert.notEqual(kindsDigest(settings), kindsDigest({ ...settings, post: { sites: ['https://a.example'] } }));
  const now: KindSettings = { script: { mode: 'allow' }, delete: { sites: [SHOP] } };
  for (const [next, loosens] of [[{ script: { mode: 'allow' }, delete: { sites: [SHOP] } }, false], [{ delete: { sites: [SHOP] } }, false], [{ script: { mode: 'allow' } }, false],
    [{}, false], [{ script: { mode: 'allow' }, delete: { sites: [SHOP] }, post: { mode: 'allow' } }, true], [{ script: { mode: 'allow' }, delete: { sites: [SHOP, 'https://b.example'] } }, true],
    [{ delete: { mode: 'allow' } }, true]] as [KindSettings, boolean][])
    assert.equal(kindsLoosen(now, next), loosens, JSON.stringify(next));
  fs.writeFileSync(overlay, JSON.stringify({ approvals: { ttl_minutes: 7 } }));
  let policy = setKinds(overlay, { checkout: { mode: 'allow' }, post: { mode: 'ask', sites: ['https://b.example', 'https://a.example'] } });
  assert.deepEqual(policy.kinds, { checkout: { mode: 'allow' }, post: { sites: ['https://a.example', 'https://b.example'] } }, 'written in one spelling');
  assert.equal(policy.approvals.ttl_minutes, 7, "the user's other rules are kept");
  policy = setKinds(overlay, {});
  assert.equal(policy.kinds, undefined); assert.equal(JSON.parse(fs.readFileSync(overlay, 'utf8')).kinds, undefined, 'all on ask leaves no key');
  assert.throws(() => setKinds(overlay, { delete: { sites: ['https://mail.google.com'] } }), /refused host/);
  assert.equal(JSON.parse(fs.readFileSync(overlay, 'utf8')).kinds, undefined, 'a refused change writes nothing');
});

// ---------------------------------------------------------------- cards and grants
check('ASSERT_KIND_CARD', () => {
  const card = (reason: string, facts: KindFacts) => cardChoices(base, decideKind(base, hold(reason), facts));
  assert.deepEqual(card('verb:rimuovi', on(`${SHOP}/checkout/cart`, 'Rimuovi')), { alwaysKind: { kind: 'checkout', site: SHOP }, grantRules: [`checkout ${SHOP}`] });
  assert.deepEqual(card('page script that can change the page', on(`${SHOP}/x`)), { alwaysKind: { kind: 'script', site: SHOP }, grantRules: [`script ${SHOP}`] });
  assert.deepEqual(card('upload of a local file', on(`${SHOP}/x`)), { grantRules: [`upload ${SHOP}`] }, 'upload keeps its own Always allow');
  assert.deepEqual(card('sign-in needs owner approval', { urls: [`${SHOP}/`] }), {}, 'signin keeps its own Always allow, and is no grant');
  for (const [reason, facts] of [['verb:pay', on(`${SHOP}/x`, 'Pay')], ['verb:send', on(`${SHOP}/x`, 'Send')], ['verb:post', on(`${SHOP}/x`, 'Post and pay')],
    ['verb:delete', on('https://mail.google.com/mail', 'Delete')], ['disable Chrome extension', { urls: ['chrome://extensions/'] }]] as const)
    assert.equal(card(reason, facts).alwaysKind, undefined, `${reason}: Allow once only`);
  assert.deepEqual(card('verb:delete', on(`${SHOP}/x`, 'Delete', ['https://other.example/y'])), {}, 'two sites: nothing to remember or grant');
  assert.deepEqual(card('verb:post', on(`${SHOP}/checkout/cart`, 'Post')).grantRules, [`post ${SHOP}`, `checkout ${SHOP}`]);
  // On the page where the order is placed a held click is money (ASSERT_KIND_COMMIT_PAGE_ACTS): nothing to remember or grant.
  assert.deepEqual(card('verb:post', on(`${SHOP}/checkout/review`, 'Post')), {});
  assert.deepEqual(rememberedKind({ alwaysKind: { kind: 'checkout', site: SHOP }, url: `${SHOP}/cart` }), { kind: 'checkout', site: SHOP });
  for (const forged of [{ alwaysKind: { kind: 'checkout', site: 'https://other.example' }, url: `${SHOP}/cart` },
    { alwaysKind: { kind: 'money', site: SHOP }, url: `${SHOP}/cart` }, { alwaysKind: { kind: 'upload', site: SHOP }, url: `${SHOP}/cart` }, { url: `${SHOP}/cart` }])
    assert.equal(rememberedKind(forged), undefined, JSON.stringify(forged));
});
const grant = (rules: string[]): Grant => ({ id: 'g1', session: 'session:a', caller: 'agent', rules: parseGrantRules(rules, base), minutes: 60, createdAt: 0, expiresAt: 3600000 });
check('ASSERT_KIND_GRANT', () => {
  assert.deepEqual(parseGrantRules([`script ${SHOP}`, `checkout ${SHOP}/checkout`], base).map(rule => `${rule.permission} ${rule.origin}${rule.path}`),
    [`checkout ${SHOP}/checkout`, `script ${SHOP}/`], 'script and checkout are grant permissions; a checkout rule may name a checkout page');
  for (const rule of [`script ${SHOP}/payment`, `checkout ${SHOP}/payment`, 'script https://mail.google.com/', `upload ${SHOP}/checkout`])
    assert.throws(() => parseGrantRules([rule], base), /protected/, rule);
  const decide = (grants: Grant[], reason: string, facts: KindFacts) => checkKindGrant(grants, base, hold(reason), facts);
  const both = [grant([`script ${SHOP}`, `checkout ${SHOP}`])];
  assert.deepEqual(decide(both, 'page script that can change the page', on(`${SHOP}/search`)), { outcome: 'allow', reason: 'session grant', grant: 'g1' });
  assert.equal(decide(both, 'verb:rimuovi', on(`${SHOP}/checkout/cart`, 'Rimuovi')).outcome, 'allow', 'removing from a cart');
  assert.equal(decide(both, 'url-pattern:/checkout', on(`${SHOP}/checkout/cart`)).outcome, 'allow', 'opening the cart');
  assert.equal(decide(both, 'page script that can change the page', on(`${SHOP}/checkout/cart`)).outcome, 'allow');
  for (const [reason, facts] of [['page script that can change the page', on(`${SHOP}/payment`)], ['verb:vai alla cassa', on(`${SHOP}/checkout/shipping`, 'Vai alla cassa')],
    ['page script that can change the page', on(`${SHOP}/settings/security`)], ['page script that can change the page', on('https://other.example/x')],
    ['verb:rimuovi', on(`${SHOP}/cart`, 'Rimuovi', ['https://other.example/cart'])], ['verb:delete', on(`${SHOP}/items`, 'Delete')]] as const)
    assert.equal(decide(both, reason, facts).outcome, 'hold', `${reason} on ${facts.acting}`);
  assert.equal(decide([grant([`script ${SHOP}`])], 'page script that can change the page', on(`${SHOP}/checkout/cart`)).outcome, 'hold', 'a checkout page needs checkout too');
  assert.equal(decide([grant([`post ${SHOP}`, `checkout ${SHOP}`])], 'verb:post', on(`${SHOP}/checkout/cart`, 'Post')).outcome, 'allow', 'every kind covered');
  assert.equal(decide([grant([`checkout ${SHOP}`])], 'verb:post', on(`${SHOP}/checkout/cart`, 'Post')).outcome, 'hold', 'post not covered');
  assert.equal(decide([grant([`post ${SHOP}`, `checkout ${SHOP}`])], 'verb:post', on(`${SHOP}/checkout/review`, 'Post')).outcome, 'hold', 'no grant covers a click on the page where the order is placed');
  assert.equal(decide([grant([`delete ${SHOP}`])], 'verb:delete', on(`${SHOP}/items`, 'Delete')).outcome, 'hold', 'upload, post and delete keep the old scan');
  assert.equal(decide([], 'page script that can change the page', on(`${SHOP}/x`)).outcome, 'hold');
});

fs.rmSync(dir, { recursive: true, force: true }); // This suite's scratch folder only.
console.log(`== kinds policy: ${passed} passed, ${failed} failed`);
