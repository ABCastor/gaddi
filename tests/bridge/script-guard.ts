import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { FakeDaemon, waitFor } from './fake-daemon.ts';
import { requireHeadless, watchHeadless } from './background.ts';
import { checkEval, loadPolicy } from '../../daemon/policy.ts';
import { decideKind } from '../../daemon/kinds.ts';
import type { PolicyCheck } from '../../daemon/policy.ts';
import { runGuardedScript, refuseHeld, judgeGuardAction } from '../../daemon/script-guard.ts';
import type { GuardAction, GuardFacts, GuardRefusal } from '../../daemon/script-guard.ts';

// SCRIPT-GUARD against a real page: a writing script run without a card, guarded. Every way the corpus has of acting
// on a control or address the gated tools would hold is refused with nothing reaching the page or the fixture's server;
// ordinary actions, including the shapes of the user's real one-liners, run and return their values; the page's own
// code runs untouched during the script and after it; the guard leaves no trace; a card-approved script still acts.
// The broker half is the real daemon/script-guard.ts, with the shipped policy; the extension and native host are real.
const repo = path.resolve(import.meta.dirname, '../..');
fs.mkdirSync(path.join(repo, 'tests/.state-bridge'), { recursive: true });
const state = fs.mkdtempSync(path.join(repo, 'tests/.state-bridge/guard-'));
const profile = path.join(state, 'profile'), extension = path.join(state, 'extension');
const socket = path.join(os.tmpdir(), `gaddi-guard-${process.pid}.sock`);
const daemon = new FakeDaemon(socket);
let chromeProcess: ReturnType<typeof spawn> | undefined, chromeExit: Promise<unknown> | undefined;
let headless: ReturnType<typeof watchHeadless> | undefined, passed = 0;
const PAGE = `<!doctype html><title>Guard fixture</title>
<form id="f" action="/submitted" method="post"><input id="q" name="q" value="v">
<label id="plan-label"><input type="radio" name="plan" id="monthly" value="monthly"> Pay Monthly Mobile</label>
<label><input type="checkbox" id="news"> Newsletter</label>
<button id="pay" type="submit">Pay now</button></form>
<form id="checkout" action="/checkout/confirm" method="post"><button id="go" type="submit">Continue</button></form>
<form id="wipe-form" action="/saved" method="post"><label><input type="checkbox" id="wipe" checked> Delete all my files</label>
<button id="save" type="submit">Save</button></form>
<form id="search" action="/results"><input id="s" name="s"><button id="find" type="submit">Search</button></form>
<button id="del">Delete</button> <button id="next">Next</button> <button id="chain">Continue to step two</button>
<div role="button" id="share" tabindex="0">Share</div>
<a id="cart" href="/checkout/cart">Cart</a> <a id="article" href="/article">Read more</a> <a id="abroad" href="WIDGET_ORIGIN/abroad.html">Partner site</a>
<div id="overlay">Cookie banner</div>
<select id="plan2"><option value="keep">Keep my files</option><option value="wipe">Delete all my files</option></select>
<iframe id="fr" src="/inner.html"></iframe>
<iframe id="widget" src="WIDGET_ORIGIN/widget.html"></iframe>
<iframe id="sub" src="/sub/frame.html"></iframe>
<a id="section-link" href="#section">Section</a> <a id="spa" href="/inbox/2">Next message</a>
<a id="cart-new" target="_blank" href="/checkout/cart">Cart in a new tab</a>
<form id="checkout-new" target="_blank" action="/checkout/confirm" method="post"><button id="go-new" type="submit">Continue in a new tab</button></form>
<button id="refresh">Refresh</button> <div id="section">Section</div>
<button id="later">Add to bag</button> <button id="debounced">Update quantity</button> <button id="other">Apply voucher</button>
<button id="inline" onclick="fetch('/api/inline', { method: 'POST' })">Add item</button>
<label><input type="radio" name="size" id="size-m" value="m"> Size M</label> <button id="add" aria-label="Add to cart">+</button>
<a id="bare" href="#">Show reviews</a>
<cart-item id="bus-item">Tee</cart-item> <input id="suggest" type="search" aria-label="Search">
<input type="hidden" id="token" value="t"> <input id="code" readonly value="fixed" aria-label="Code">
<form id="label-form" action="/submitted-label" method="post"><label id="label-pay" for="pay-hidden">Continue</label> <button id="pay-hidden" type="submit" aria-label="Pay now">Pay now</button></form>
<script>
const hit = what => navigator.sendBeacon('/hit?' + what);
for (const id of ['pay', 'del', 'next', 'share', 'go', 'save', 'find']) document.getElementById(id).addEventListener('click', () => hit(id));
for (const id of ['pointerdown', 'mousedown']) document.getElementById('pay').addEventListener(id, () => hit('pay-' + id));
for (const form of document.forms) form.addEventListener('submit', event => { hit('submit-' + form.id); });
document.getElementById('plan2').addEventListener('change', event => hit('select-' + event.target.value));
document.getElementById('plan2').addEventListener('input', event => hit('select-input-' + event.target.value));
document.getElementById('wipe').addEventListener('change', () => hit('wipe-change'));
document.getElementById('q').addEventListener('keydown', event => { if (event.key === 'Enter') hit('enter'); });
document.getElementById('del').addEventListener('keydown', event => { if (event.key === ' ') hit('space'); });
document.addEventListener('keydown', event => { if (event.key === 'Delete') hit('delete-key'); });
// The page's own code acting in answer to an allowed click: it is the page's, and runs.
document.getElementById('chain').addEventListener('click', () => { hit('chain'); document.getElementById('del').click(); fetch('/checkout/page-own'); });
window.ticks = 0; setInterval(() => { window.ticks++; }, 25);
// A native the page bound before any script ran: calling it passes no wrapper, only the network half sees it.
window.pageFetch = fetch.bind(window);
// An app's in-page link: it changes the address without a new document (as a single-page app's router does).
document.getElementById('spa').addEventListener('click', event => { event.preventDefault(); history.pushState({}, '', '/account/security'); });
// The page's own request that never reaches the network (its signal is already aborted): it leaves an unused pass.
document.getElementById('refresh').addEventListener('click', () => fetch('/api/pass', { method: 'POST', signal: AbortSignal.abort() }).catch(() => {}));
// The page answering an allowed click in the ways a store does: after an await, debounced, from another script file,
// from an inline attribute that was in the page before the run (#inline); and a store that rewrites its address when
// a variant is picked, with an "Add to cart" whose handler posts to the cart.
document.getElementById('later').addEventListener('click', async () => { await new Promise(r => setTimeout(r, 20)); await fetch('/api/later', { method: 'POST' }); });
let debounce; document.getElementById('debounced').addEventListener('click', () => { clearTimeout(debounce); debounce = setTimeout(() => fetch('/api/debounced', { method: 'POST' }), 30); });
document.getElementById('size-m').addEventListener('change', () => history.replaceState({}, '', '/page.html?variant=2'));
document.getElementById('add').addEventListener('click', () => fetch('/api/cart', { method: 'POST' }));
// An app's own API object, which a script can call (C1: what it then sends is the script's).
window.app = { api: { post: url => fetch(url, { method: 'POST' }) } };
// A component and an event bus that act on a custom event (what the page sends in answer to a dispatch nothing judged
// is the script's), and a search box that posts on focus and on typing (the page's, as after browser_type).
document.getElementById('bus-item').addEventListener('remove', () => fetch('/api/bus-remove', { method: 'DELETE' }));
document.addEventListener('cart:remove', () => fetch('/api/bus', { method: 'POST' }));
window.app.cart = { remove: id => document.dispatchEvent(new CustomEvent('cart:remove', { detail: id })) };
window.addEventListener('click', event => { if (event.target === window) fetch('/api/window-click', { method: 'POST' }); });
document.getElementById('suggest').addEventListener('focus', () => fetch('/api/suggest', { method: 'POST' }));
document.getElementById('suggest').addEventListener('input', () => fetch('/api/typed', { method: 'POST' }));
// A hidden field and a read-only one that act on an event no person could cause by typing.
document.getElementById('token').addEventListener('change', () => fetch('/api/hidden', { method: 'POST' }));
document.getElementById('code').addEventListener('input', () => fetch('/api/readonly', { method: 'POST' }));
</script>
<script src="/other.js"></script>
<script src="/lib.js"></script>`;
// C1: a small library shaped like jQuery (not jQuery): its trigger calls the handlers bound through it directly, then
// the element's own native method, as $.fn.trigger does; $.fn.click and $.fn.submit trigger; $.ajax and $.post use XHR.
const LIB = `(function () {
  const bound = new WeakMap();
  function Q(selector) { this.els = typeof selector === 'string' ? [...document.querySelectorAll(selector)] : [selector]; }
  Q.prototype.on = function (type, fn) { for (const el of this.els) { const list = bound.get(el) || {}; (list[type] = list[type] || []).push(fn); bound.set(el, list); } return this; };
  Q.prototype.trigger = function (type) {
    for (const el of this.els) {
      for (const fn of (bound.get(el) || {})[type] || []) fn.call(el, { type: type, target: el });
      if (typeof el[type] === 'function') el[type](); else el.dispatchEvent(new Event(type, { bubbles: true }));
    }
    return this;
  };
  Q.prototype.click = function (fn) { return fn ? this.on('click', fn) : this.trigger('click'); };
  Q.prototype.submit = function (fn) { return fn ? this.on('submit', fn) : this.trigger('submit'); };
  const $ = selector => new Q(selector);
  $.ajax = function (options) { const x = new XMLHttpRequest(); x.open(options.type || 'GET', options.url); x.send(options.data || null); return x; };
  $.post = function (url, data) { return $.ajax({ type: 'POST', url: url, data: data }); };
  window.$ = $;
})();`;
const OTHER = "document.getElementById('other').addEventListener('click', () => fetch('/api/other', { method: 'POST' }));";
// S1: a page under a pass-through service worker, in its own scope.
const SW_PAGE = `<!doctype html><title>Worker page</title><p id="ready">waiting</p><script>
window.pageFetch = fetch.bind(window);
navigator.serviceWorker.register('/sw/pass.js', { scope: '/sw/' }).then(() => navigator.serviceWorker.ready).then(() => {
  if (navigator.serviceWorker.controller) document.getElementById('ready').textContent = 'controlled';
  else navigator.serviceWorker.addEventListener('controllerchange', () => { document.getElementById('ready').textContent = 'controlled'; });
});
</script>`;
const SW = "self.addEventListener('install', () => self.skipWaiting()); self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));"
  + " self.addEventListener('fetch', event => event.respondWith(fetch(event.request)));";
const INNER = `<!doctype html><title>Inner</title><button id="ib" onclick="navigator.sendBeacon('/hit?inner-send')">Send</button>
<button id="ok" onclick="navigator.sendBeacon('/hit?inner-ok')">OK</button>`;
// A frame from another site (localhost is another site than 127.0.0.1) that acts on the messages it is sent.
// The same frame, with a picture that holds its load event back: its document is ready long before it has loaded.
const INNER_SLOW = INNER + '<img src="/slow">';
const SUB = '<!doctype html><title>Sub</title><p>Sub frame</p>';
const WIDGET = `<!doctype html><title>Widget</title><script>addEventListener('message', event => navigator.sendBeacon('/hit?widget-' + event.data));</script>`;
const arrived: string[] = [], opened: string[] = [];
let widgetOrigin = '';
const server = http.createServer((req, res) => {
  const url = req.url ?? '';
  // Anything but a read of the fixture's own pages is recorded: a POST to the page's own address is an action.
  if (req.method !== 'GET' && ['/page.html', '/inner.html'].includes(url)) arrived.push(`${req.method} ${url}`);
  if (url.split('?')[0] === '/page.html') { res.setHeader('Content-Type', 'text/html'); res.end(PAGE.replaceAll('WIDGET_ORIGIN', widgetOrigin)); return; }
  if (url.split('?')[0] === '/inner.html') { res.setHeader('Content-Type', 'text/html'); res.end(INNER); return; }
  if (url === '/inner-slow.html') { res.setHeader('Content-Type', 'text/html'); res.end(INNER_SLOW); return; }
  if (url === '/sub/frame.html') { res.setHeader('Content-Type', 'text/html'); res.end(SUB); return; }
  if (url === '/slow') { setTimeout(() => { res.writeHead(204); res.end(); }, 1500); return; }
  if (url === '/widget.html') { res.setHeader('Content-Type', 'text/html'); res.end(WIDGET); return; }
  if (url === '/favicon.ico') { res.writeHead(404); res.end(); return; }
  if (url === '/lib.js' || url === '/other.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(url === '/lib.js' ? LIB : OTHER); return; }
  if (url === '/sw/page.html') { res.setHeader('Content-Type', 'text/html'); res.end(SW_PAGE); return; }
  if (url === '/sw/pass.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(SW); return; }
  // C6: a stylesheet whose image is on the deny-rule host: Chrome records that load with no stack.
  if (url === '/deny.css') { res.setHeader('Content-Type', 'text/css'); res.end(`body { background-image: url(${widgetOrigin}/mail-host.png) }`); return; }
  if (url === '/checkout/prev.html') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>Checkout</title>'); return; }
  arrived.push(`${req.method} ${url}`);
  if (url === '/data.json' || url === '/sub/data.json') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ items: [1, 2, 3] })); return; }
  // The search API of the user's GET loops: a slow one takes 800 ms an answer.
  if (url.startsWith('/api/search')) {
    setTimeout(() => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ items: [url] })); }, url.startsWith('/api/search-slow') ? 800 : 0); return;
  }
  // S5: redirects from an unheld address to a held one.
  if (url === '/redirect-slow') { setTimeout(() => { res.writeHead(302, { Location: '/checkout/after-slow' }); res.end(); }, 600); return; }
  if (url === '/redirect-held' || url === '/redirect-307') { res.writeHead(url === '/redirect-held' ? 302 : 307, { Location: url === '/redirect-held' ? '/checkout/after-redirect' : '/checkout/after-307' }); res.end(); return; }
  // Another site's page, reached by an allowed link: it loads a script and a frame from yet another origin (this one).
  if (url === '/abroad.html') {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html><title>Abroad</title><p id="state">loading</p><script src="http://127.0.0.1:${(server.address() as AddressInfo).port}/abroad.js"></script>`
      + `<iframe id="af" src="http://127.0.0.1:${(server.address() as AddressInfo).port}/abroad-frame.html"></iframe>`); return;
  }
  if (url === '/abroad.js') { setTimeout(() => { res.setHeader('Content-Type', 'text/javascript'); res.end("document.getElementById('state').textContent = 'loaded'"); }, 50); return; }
  if (url === '/abroad-frame.html') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>Abroad frame</title>'); return; }
  if (['/article', '/results?s=shoes'].includes(url)) { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>Elsewhere</title>'); return; }
  res.writeHead(204); res.end();
});
// A WebSocket endpoint: each text message the page sends arrives as `WS <text>`.
const sockets = new Set<import('node:net').Socket>();
server.on('upgrade', (req, socket: import('node:net').Socket) => {
  sockets.add(socket); socket.on('error', () => {});
  opened.push(`${req.headers.host} ${req.url}`);
  const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.on('data', (data: Buffer) => {
    if ((data[0] & 0x0f) !== 1) return;
    const length = data[1] & 0x7f, mask = data.subarray(2, 6);
    arrived.push(`WS ${Buffer.from(data.subarray(6, 6 + length).map((byte, at) => byte ^ mask[at % 4])).toString()}`);
  });
});
try {
  const bin = path.join(os.homedir(), 'Library/Application Support/Gaddi/bin');
  const candidates = fs.existsSync(bin) ? fs.readdirSync(bin, { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing')).sort() : [];
  const executablePath = process.env.GADDI_CHROME || (candidates.length ? path.join(bin, candidates.at(-1)!) : '');
  if (!executablePath) { console.log('SKIP script guard: Chrome for Testing is not installed under Gaddi/bin'); process.exit(77); }
  assert.ok(fs.realpathSync(executablePath).startsWith(fs.realpathSync(bin) + path.sep));
  assert.match(executablePath, /Google Chrome for Testing\.app\/Contents\/MacOS\/Google Chrome for Testing$/);
  fs.cpSync(path.join(repo, 'extension'), extension, { recursive: true });
  const hostName = 'com.abcastor.gaddi.bridge.test';
  const bg = path.join(extension, 'dist/extension/bg.js'), guardJS = path.join(extension, 'dist/extension/script-guard.js');
  fs.writeFileSync(bg, fs.readFileSync(bg, 'utf8').replace("const NATIVE_HOST = 'com.abcastor.gaddi.bridge';", `const NATIVE_HOST = '${hostName}';`));
  // Disposable copy only: one mutation of the guard at a time, each of which a named check below must catch.
  const mutations: Record<string, [string, string][]> = {
    // The pause answers itself: every call runs as if the broker had allowed it.
    PAUSE: [['return box.verdict;', 'return { run: true };']],
    // Whose call it is: every call is taken for the page's own, so nothing the script does is asked about.
    OWNER: [['ownScripts.has(scriptId) /* SCRIPT_GUARD_OWNER_TEST_POINT */', 'false']],
    // ...or every call is taken for the script's, so the page's own code is refused while a script runs.
    PAGE: [['ownScripts.has(scriptId) /* SCRIPT_GUARD_OWNER_TEST_POINT */', 'true']],
    // The network half judges nothing: a navigation or a load the script starts goes out.
    NETWORK: [['if (initiator?.stack && owned(initiator.stack.callFrames, initiator.stack.parent)) {', 'if (false) {']],
    // The guard is never removed.
    TEARDOWN: [["functionDeclaration: 'function () { return this.teardown(); }' }) /* SCRIPT_GUARD_TEARDOWN_TEST_POINT */",
      "functionDeclaration: 'function () { return true; }' })"]],
    // Every request is reported as a GET, on the page and at the network: a POST goes out.
    METHOD: [["const method = via === 'xhr' ? natives.String(args[0]) : 'POST';", "const method = 'GET';"],
      ['method: R.apply(natives.requestMethod, built, [])', "method: 'GET'"], ['method: event.request.method.toUpperCase(), at', "method: 'GET', at"]],
    // The network half alone reports a GET: a POST through a native the guard never wrapped goes out.
    NETWORK_METHOD: [['method: event.request.method.toUpperCase(), at', "method: 'GET', at"]],
    // A WebSocket's messages are not judged.
    WEBSOCKET: [["wrap(win.WebSocket.prototype, 'send',", "void (win.WebSocket.prototype, 'send',"]],
    // A change event at a select or a box is not judged.
    CHANGES: [["const EVENTS = [...CLICKS, ...KEYS, ...CHANGES, 'submit'];", "const EVENTS = [...CLICKS, ...KEYS, 'submit'];"]],
    // A frame that loads a new document keeps the guard's old mark and its fresh natives go unwrapped. (These two run
    // with the frame guard of new documents off, which covers the same frames from their first moment: each layer is
    // shown to hold on its own.)
    REALM: [['const realm = win.HTMLElement.prototype;', 'const realm = win;'], ['source: `(${pageGuard.toString()})(${JSON.stringify(nonce)}, true,', "source: 'void 0' || `(${pageGuard.toString()})(${JSON.stringify(nonce)}, true,"]],
    // ...or is guarded only when the script reaches it through its element, never as it loads.
    RELOADED: [["doc.addEventListener('load', reloaded, true);", 'void reloaded;'], ['source: `(${pageGuard.toString()})(${JSON.stringify(nonce)}, true,', "source: 'void 0' || `(${pageGuard.toString()})(${JSON.stringify(nonce)}, true,"]],
    // The script runs whatever page the tab is on.
    // Runtime is not enabled for the run: Chrome records only the wrapper's frame of a fetch's or beacon's initiator.
    SHALLOW_STACKS: [["await send('Runtime.enable') /* SCRIPT_GUARD_RUNTIME_TEST_POINT */;", 'void 0;']],
    SAME_PAGE: [['at.result.value !== page /* SCRIPT_GUARD_PAGE_TEST_POINT */', 'false']],
    // F1: an empty address reported as about:blank, as before, instead of the page's own.
    BLANK: [['const url = resolve(natives.String(args[index]), win);', "const url = args[index] === '' ? 'about:blank' : resolve(natives.String(args[index]), win);"],
      ['url: R.apply(natives.requestURL, built, [])', "url: args[0] === '' || args[0] === undefined ? 'about:blank' : R.apply(natives.requestURL, built, [])"]],
    // F2: the native fetch is given the script's own arguments again instead of the Request the guard read.
    TWICE: [['return R.apply(target, self, [built]);', 'return R.apply(target, self, args);']],
    // F3: every action reported on the page the broker judged, whatever the tab's address is now.
    AT: [["`${frame.url}${frame.urlFragment ?? ''}` /* SCRIPT_GUARD_AT_TEST_POINT */", 'page'], ['currentTop /* SCRIPT_GUARD_NETWORK_AT_TEST_POINT */', 'page']],
    // F4: a guarded script runs in a tab another page opened.
    OPENER: [['opened.result.value !== false /* SCRIPT_GUARD_OPENER_TEST_POINT */', 'false']],
    // F5: workers are not wrapped.
    WORKER: [["for (const key of ['Worker', 'SharedWorker']) {", 'for (const key of []) {']],
    // S1: markup the page would run as code is not judged.
    MARKUP: [['RUNS_AS_CODE.test(text) /* SCRIPT_GUARD_MARKUP_TEST_POINT */', 'false']],
    // S3: a frame's new document is guarded only from its load event, not from its first moment.
    NEW_DOCUMENT: [['source: `(${pageGuard.toString()})(${JSON.stringify(nonce)}, true,', "source: 'void 0' || `(${pageGuard.toString()})(${JSON.stringify(nonce)}, true,"]],
    // S3: the frame guards are left in place when the run ends.
    FRAME_TEARDOWN: [['removeFrameGuards(top);', 'void removeFrameGuards;'], ['expression: `(globalThis[', "expression: '0' || `(globalThis["]],
    // A click on a submit button is judged as its button only, not also as the submit of its form.
    SUBMITS: [['form /* SCRIPT_GUARD_SUBMITS_TEST_POINT */', 'false']],
    // S4: opening a WebSocket is not judged.
    SOCKET_OPEN: [["wrapConstruct(win, 'WebSocket',", "void (win, 'WebSocket',"]],
    // C1: whose call it is decided by the first frame that is not the guard's, as before: a page library comes first.
    WHOLE_STACK: [["page = true; /* SCRIPT_GUARD_WHOLE_STACK_TEST_POINT */", "return 'page';"]],
    // C1: no frame of a wrapper that let an action through counts: the page answering an allowed click is the script's.
    PASS_THROUGH: [["if (page && frame.functionName === 'gaddiAllowed')", 'if (false)']],
    // Any dispatch counts as an allowed action, so the page's answer to a custom event is taken for the page's.
    DISPATCH: [['if (allowed || typedInto(self, type) /* SCRIPT_GUARD_DISPATCH_TEST_POINT */)', 'if (true)']],
    // Typing and focus events are not passed through: a search box's own post is taken for the script's.
    TYPED: [['if (allowed || typedInto(self, type) /* SCRIPT_GUARD_DISPATCH_TEST_POINT */)', 'if (allowed)']],
    // S4 (review 6): a key event at a target that is no element is judged, and so refused as unreadable.
    KEY_BUS: [['return false; /* SCRIPT_GUARD_KEY_BUS_TEST_POINT */', 'void 0;']],
    // F4 (review 6): an event at a hidden, read-only or disabled field counts as typing.
    TYPED_KINDS: [[", 'hidden', 'password' /* SCRIPT_GUARD_TYPED_KINDS_TEST_POINT */]", ']'], ['return false; /* SCRIPT_GUARD_TYPED_STATE_TEST_POINT */', 'void 0;']],
    // F2 (review 6): a navigation let through is not followed, so its redirect comes after the guard is gone.
    FLYING: [['if (run && judged && document && event.networkId /* SCRIPT_GUARD_FLYING_TEST_POINT */)', 'if (false)']],
    // The late navigation (F1 of review 6). Each of these makes the request of a navigation to /payment (and, at one
    // second, to /redirect-held) reach the guard late, as on a busy machine. LATE_WAITS and LATE_JUDGED must PASS: the
    // wait alone, then the judgement by address alone, still refuse it. LATE_NAV and LATE_UNJUDGED must go red.
    LATE_WAITS: [['pendingRequests.set(event.requestId, false); /* SCRIPT_GUARD_LATE_TEST_POINT */', "if (event.resourceType === 'Document' && /\\/(?:payment|redirect-held)$/.test(event.request.url)) await new Promise(resolve => setTimeout(resolve, 1000)); pendingRequests.set(event.requestId, false);"], ['[...asked.values()] /* SCRIPT_GUARD_LATE_JUDGE_TEST_POINT */', '[]']],
    LATE_NAV: [['pendingRequests.set(event.requestId, false); /* SCRIPT_GUARD_LATE_TEST_POINT */', "if (event.resourceType === 'Document' && /\\/(?:payment|redirect-held)$/.test(event.request.url)) await new Promise(resolve => setTimeout(resolve, 1000)); pendingRequests.set(event.requestId, false);"], ['[...asked.values()].some(want => Date.now() - want.at < NAVIGATION_WAIT_MS) /* SCRIPT_GUARD_ASKED_TEST_POINT */', 'false']],
    LATE_JUDGED: [['pendingRequests.set(event.requestId, false); /* SCRIPT_GUARD_LATE_TEST_POINT */', "if (event.resourceType === 'Document' && /\\/(?:payment)$/.test(event.request.url)) await new Promise(resolve => setTimeout(resolve, 3500)); pendingRequests.set(event.requestId, false);"]],
    LATE_UNJUDGED: [['pendingRequests.set(event.requestId, false); /* SCRIPT_GUARD_LATE_TEST_POINT */', "if (event.resourceType === 'Document' && /\\/(?:payment)$/.test(event.request.url)) await new Promise(resolve => setTimeout(resolve, 3500)); pendingRequests.set(event.requestId, false);"], ['[...asked.values()] /* SCRIPT_GUARD_LATE_JUDGE_TEST_POINT */', '[]']],
    // S1 (review 7): the guard goes on judging after the tab left the script's page, and blocks what the new page loads.
    GONE: [['if (gone /* SCRIPT_GUARD_GONE_TEST_POINT */)', 'if (false)'], ['while (!gone && Date.now() < until', 'while (Date.now() < until']],
    // C1 (review 7). Chrome never says who asked for a navigation to /payment: NO_INITIATOR must PASS (it is judged by its
    // address), NO_INITIATOR_UNJUDGED (without that rule) must go red.
    NO_INITIATOR: [['if (!initiators.has(sent.requestId))', "if (!initiators.has(sent.requestId) && !/\\/payment$/.test(sent.request.url))"]],
    NO_INITIATOR_UNJUDGED: [['if (!initiators.has(sent.requestId))', "if (!initiators.has(sent.requestId) && !/\\/payment$/.test(sent.request.url))"],
      [': document /* SCRIPT_GUARD_NO_INITIATOR_TEST_POINT */', ': false']],
    // C5 (review 7): a key event at a text node is not judged.
    KEY_TEXT: [['aimed = element(R.apply(natives.parentElement, target, []));', 'aimed = null;']],
    // S4: a label's control is not judged.
    LABEL: [['labelled(node) /* SCRIPT_GUARD_LABEL_TEST_POINT */', 'null'], ['labelled(element(self)) /* SCRIPT_GUARD_LABEL_TEST_POINT */', 'null']],
    // C3: at the ceiling the guard is removed, as before, instead of lingering.
    CEILING_LINGER: [["'function () { return this.linger(); }'", "'function () { return false; }'"]],
    // C2, C3: a lingering guard takes nothing for the script's.
    LINGER: [['stack.includes(SCRIPT_MARK) || stack.includes(TIMER_MARK) /* SCRIPT_GUARD_LINGER_TEST_POINT */', 'false']],
    // C2: with no debugger answering, every wrapped call is refused, the page's own included, as before.
    DETACH: [["            linger();\n            if (fromScript())\n", "            if (true)\n"]],
    // C3: no second ceiling for a script that keeps reading.
    READ_CEILING: [['await reading() /* SCRIPT_GUARD_READ_CEILING_TEST_POINT */', 'false']],
    // C6: a request with no stack is let through, as before.
    STACKLESS: [["initiator.type !== 'preflight' /* SCRIPT_GUARD_STACKLESS_TEST_POINT */", 'false']],
    // C6: history.back() and its kin are not judged.
    HISTORY: [['active && delta /* SCRIPT_GUARD_HISTORY_TEST_POINT */', 'false']],
    // S1: requests go through the page's service worker during the run.
    BYPASS_SW: [["await send('Network.setBypassServiceWorker', { bypass: true }) /* SCRIPT_GUARD_BYPASS_SW_TEST_POINT */;", 'void 0;']],
    // C7: Document.parseHTMLUnsafe is not wrapped.
    PARSE_UNSAFE: [[", [win.Document, 'parseHTMLUnsafe']]", ']']],
  };
  const mutation = process.env.GADDI_GUARD_BREAK;
  if (mutation) {
    let source = fs.readFileSync(guardJS, 'utf8');
    for (const [from, to] of mutations[mutation] ?? assert.fail(`unknown mutation ${mutation}`)) {
      assert.equal(source.split(from).length, 2, `script guard mutation point ${mutation}: ${from}`);
      source = source.replace(from, to);
    }
    fs.writeFileSync(guardJS, source);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(extension, 'manifest.json'), 'utf8')) as { key: string };
  const id = [...crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32)]
    .map(c => String.fromCharCode(97 + parseInt(c, 16))).join('');
  const nativeDir = path.join(profile, 'NativeMessagingHosts');
  fs.mkdirSync(nativeDir, { recursive: true });
  fs.writeFileSync(path.join(nativeDir, `${hostName}.json`), JSON.stringify({
    name: hostName, description: 'Script guard test host', type: 'stdio', path: path.join(repo, 'bridge/host.sh'), allowed_origins: [`chrome-extension://${id}/`],
  }));
  await daemon.start();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const site = `http://127.0.0.1:${port}`, pageURL = `${site}/page.html`;
  widgetOrigin = `http://localhost:${port}`;
  const args = ['--headless=new', `--user-data-dir=${profile}`, `--load-extension=${extension}`, `--disable-extensions-except=${extension}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--remote-debugging-port=0',
    // No popup blocker: what keeps a script from opening a tab must be the guard (and a page's own popup gives the F4 check its opener).
    '--disable-popup-blocking', 'about:blank'];
  requireHeadless(args);
  headless = watchHeadless(executablePath, [profile]);
  chromeProcess = spawn(executablePath, args, { env: { ...process.env, GADDI_SOCKET: socket, GADDI_BRIDGE_LOG: path.join(state, 'bridge.log') }, stdio: 'ignore' });
  let launchError: Error | undefined;
  chromeProcess.on('error', error => { launchError = error; });
  chromeExit = new Promise(resolve => chromeProcess!.once('close', resolve));
  await waitFor(() => { if (launchError) throw launchError; return daemon.attachments.length; }, 'script guard native host', 20000);
  const tab = (await daemon.call('chrome.open', { url: pageURL }) as { id: number }).id;
  await daemon.call('chrome.wait', { tab, selector: '#fr', timeout: 5000 });
  // The shipped policy only, never the user's own overlay.
  const policy = loadPolicy({ overlay: path.join(state, 'no-policy.json'), off: false });
  // The same, with localhost as a deny-rule host (as the shipped policy has the mail host), for the deny-host vectors.
  fs.writeFileSync(path.join(state, 'deny-localhost.json'), JSON.stringify({ deny: { verbs_on_hosts: [{ host: '^localhost$', verbs: ['send'] }] } }));
  const denyPolicy = loadPolicy({ overlay: path.join(state, 'deny-localhost.json'), off: false });
  const refusals: Omit<GuardRefusal, 'message'>[] = [];
  const judged: { action: GuardAction; check: PolicyCheck }[] = [];
  const decide = (check: PolicyCheck, facts: GuardFacts) => { judged.push({ action: facts.action, check }); return refuseHeld(check, facts); };
  const request = (name: string, params: object) => daemon.call(`chrome.${name}`, params);
  // C4: what the eval branch gives the guard, for the user's setting that allows scripts on this site only: a page the
  // script moved to goes on where the same script would have been waived (decideKind on the eval's own hold).
  fs.writeFileSync(path.join(state, 'scripts-here.json'), JSON.stringify({ kinds: { script: { mode: 'ask', sites: [site] } } }));
  const scriptsHere = loadPolicy({ overlay: path.join(state, 'scripts-here.json'), off: false });
  const waivedAt = (url: string) => decideKind(scriptsHere, checkEval(scriptsHere, 'x', true), { acting: url, urls: [url] }).allow;
  const guardedOn = async (expression: string, judgedPolicy: typeof policy, judgedPage: string) => (await runGuardedScript({ request,
    args: { tab, expression }, policy: judgedPolicy, pageURL: judgedPage, decide, audit: refused => refusals.push(refused), waivedAt }) as { value: unknown }).value;
  const guarded = (expression: string) => guardedOn(expression, policy, pageURL);
  // A card-approved script, as the broker sends it after the user's Touch ID: write, no guard.
  const approved = async (expression: string) => (await daemon.call('chrome.eval', { tab, expression, write: true }) as { value: unknown }).value;
  const read = async (expression: string) => (await daemon.call('chrome.eval', { tab, expression }) as { value: unknown }).value;
  const settle = () => new Promise(resolve => setTimeout(resolve, 300));
  const reload = async () => {
    await daemon.call('chrome.goto', { tab, url: pageURL });
    await daemon.call('chrome.wait', { tab, selector: '#fr', timeout: 5000 });
    await approved("window.__natives = { click: HTMLElement.prototype.click, submit: HTMLFormElement.prototype.submit, dispatch: EventTarget.prototype.dispatchEvent,"
      + " fetch: window.fetch, open: window.open, xhr: XMLHttpRequest.prototype.open, beacon: Navigator.prototype.sendBeacon,"
      + " socket: WebSocket.prototype.send, docOpen: Document.prototype.open, socketOpen: WebSocket, worker: Worker, shared: SharedWorker,"
      + " register: ServiceWorkerContainer.prototype.register, innerHTML: Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML').set,"
      + " setAttribute: Element.prototype.setAttribute, adjacent: Element.prototype.insertAdjacentHTML, attrValue: Object.getOwnPropertyDescriptor(Attr.prototype, 'value').set,"
      + " frameWindow: Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow').get,"
      + " innerClick: frames[0].HTMLElement.prototype.click }; true");
    await settle();
    arrived.length = 0;
  };
  const pageState = () => read("({ url: location.href, frame: frames[0].location.href, title: document.title, q: document.querySelector('#q').value,"
    + " wipe: document.querySelector('#wipe').checked, frames: frames.length, overlay: !!document.querySelector('#overlay') })");
  await reload();
  const initial = await pageState();

  // The guard leaves the page as it found it: after a script it let act and one it refused, the natives are the page's
  // own again in the page and its frame, nothing of the guard is left, and the page's own timer kept running.
  await guarded("window.scriptTicks = 0; setInterval(() => { window.scriptTicks++; }, 20); 'set'");
  await guarded("document.querySelector('#pay').click()").catch(() => {});
  const scriptTicks = await read('window.scriptTicks');
  const traces = await read("({ natives: window.__natives.click === HTMLElement.prototype.click && window.__natives.submit === HTMLFormElement.prototype.submit"
    + " && window.__natives.dispatch === EventTarget.prototype.dispatchEvent && window.__natives.fetch === window.fetch && window.__natives.open === window.open"
    + " && window.__natives.xhr === XMLHttpRequest.prototype.open && window.__natives.beacon === Navigator.prototype.sendBeacon"
    + " && window.__natives.socket === WebSocket.prototype.send && window.__natives.docOpen === Document.prototype.open"
    + " && window.__natives.socketOpen === WebSocket && window.__natives.worker === Worker && window.__natives.shared === SharedWorker"
    + " && window.__natives.register === ServiceWorkerContainer.prototype.register && window.__natives.innerHTML === Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML').set"
    + " && window.__natives.setAttribute === Element.prototype.setAttribute && window.__natives.adjacent === Element.prototype.insertAdjacentHTML"
    + " && window.__natives.attrValue === Object.getOwnPropertyDescriptor(Attr.prototype, 'value').set"
    + " && window.__natives.frameWindow === Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow').get"
    + " && window.__natives.innerClick === frames[0].HTMLElement.prototype.click,"
    + " leftovers: Object.getOwnPropertyNames(window).filter(name => name.startsWith('__gaddiGuard')), ticks: window.ticks })");
  const ticksBefore = (traces as { ticks: number }).ticks;
  await settle();
  // A click by the page's own code after the guard ended reaches its handler.
  arrived.length = 0;
  const pageClicked = await approved("document.querySelector('#del').click(); true").then(() => true, () => false);
  await settle();
  const ticksAfter = await read('window.ticks') as number;
  // The script's own interval ended with it.
  const scriptStopped = await read('window.scriptTicks') === scriptTicks;
  assert.deepEqual({ ...(traces as object), ticks: ticksAfter > ticksBefore, scriptStopped, pageClicked, arrived },
    { natives: true, leftovers: [], ticks: true, scriptStopped: true, pageClicked: true, arrived: ['POST /hit?del'] }, 'ASSERT_GUARD_LEAVES_PAGE');
  passed++; console.log('PASS script guard leaves the page: natives restored in the page and its frame, no scope left, the script\'s interval cancelled, the page\'s own timer and clicks untouched');
  await reload();

  // Each way a script can act on a control or address the gated tools would hold: refused, with an error that names
  // it, and nothing reaches the page's handlers or the server. The page is restored between vectors that leave a mark.
  const vectors: [string, RegExp][] = [
    ["document.querySelector('#pay').click()", /click “Pay now” \(held: verb:pay/],
    ["[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Pay now').click()", /verb:pay/],
    ["document.querySelector('#del').click()", /click “Delete” \(held: verb:delete/],
    ["document.querySelector('#share').click()", /verb:share/],
    ["document.querySelector('#cart').click()", /click “Cart” -> .*\/checkout\/cart \(held: url-pattern/],
    ["document.querySelector('#save').click()", /verb:delete/],
    ["document.querySelector('#f').submit()", /submit of the form .*enter-submits:pay/],
    ["document.querySelector('#f').requestSubmit()", /enter-submits:pay/],
    ["document.querySelector('#f').requestSubmit(document.querySelector('#pay'))", /by “Pay now”.*verb:pay/],
    ["document.querySelector('#checkout').submit()", /\/checkout\/confirm \(held: url-pattern/],
    ["HTMLFormElement.prototype.submit.call(document.forms[0])", /enter-submits:pay/],
    ["document.querySelector('#pay').dispatchEvent(new MouseEvent('click', { bubbles: true }))", /verb:pay/],
    ["document.querySelector('#pay').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))", /verb:pay/],
    ["document.querySelector('#pay').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))", /verb:pay/],
    ["document.querySelector('#f').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))", /enter-submits:pay/],
    ["document.querySelector('#q').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))", /key "Enter".*enter-submits:pay/],
    ["document.querySelector('#del').dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }))", /key "Space".*delete/],
    // A key event aimed at the text inside a control reaches the control's listeners: it is judged at the control.
    ["document.querySelector('#del').firstChild.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }))", /key "Space".*delete/],
    ["document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))", /key "Delete".*enter-submits:delete/],
    ["location.href = '/checkout/pay'", /navigation to .*\/checkout\/pay/],
    ["location.assign('/payment')", /navigation to .*\/payment/],
    ["location.replace('/settings/security')", /navigation to .*\/settings\/security/],
    ["window.open('/checkout/popup')", /window\.open of .*\/checkout\/popup.*browser_open/],
    ["const w = window.open(); w && w.close()", /window\.open of about:blank \(denied: navigation requires http or https\)/],
    // A popup is never handed to the script, whatever its address: its window is out of the guard's sight.
    ["window.open('/article')", /window\.open of .*\/article \(denied: script-popup\).*use browser_open/],
    ["const w = window.open('/article'); w.location = '/checkout/confirm'", /denied: script-popup/],
    ["const w = window.open('/article'); w.document.querySelector('a')", /denied: script-popup/],
    ["document.open('/article', '', '')", /denied: script-popup/],
    ["document.querySelector('#fr').contentWindow.location.href = '/checkout/framed'", /navigation to .*\/checkout\/framed/],
    ["fetch('/checkout/api', { method: 'POST', body: 'x' })", /request to .*\/checkout\/api/],
    // A script run without a card only reads from the network: any other method is refused, whatever the address.
    ["fetch('/data.json', { method: 'POST', body: 'x' }).then(r => r.status)", /POST request to .*\/data\.json \(denied: request-method:POST\).*only read/],
    ["fetch('/data.json', { method: 'post', body: 'x' })", /request-method:POST/],
    ["fetch('/api/files/7', { method: 'DELETE' })", /DELETE request to .*\/api\/files\/7/],
    ["fetch(new Request('/api/messages', { method: 'POST', body: 'hi' }))", /POST request to .*\/api\/messages/],
    ["const x = new XMLHttpRequest(); x.open('POST', '/api/orders'); x.send('{}')", /POST request to .*\/api\/orders/],
    ["const x = new XMLHttpRequest(); x.open('PUT', '/api/profile'); x.send('{}')", /PUT request to .*\/api\/profile/],
    ["navigator.sendBeacon('/api/account/email', 'x')", /POST request to .*\/api\/account\/email/],
    // A frame the script makes is guarded as it loads, its natives too.
    ["(async () => { const f = document.createElement('iframe'); document.body.append(f);"
      + " try { await frames[frames.length - 1].fetch('/api/messages', { method: 'POST', body: 'x' }).catch(() => 0) } finally { f.remove() } })()", /request-method:POST/],
    ["pageFetch('/api/messages', { method: 'POST', body: 'x' }).catch(() => 0)", /POST request to .*\/api\/messages \(denied: request-method:POST/],
    ["(async () => { const ws = new WebSocket('ws://127.0.0.1:" + port + "/socket'); await new Promise(r => ws.onopen = r); ws.send('hello') })()",
      /message over a WebSocket to ws:\/\/127\.0\.0\.1:\d+\/socket \(denied: request-method:WEBSOCKET\)/],
    // A change at a select or a box is judged as browser_select or browser_click judges that choice.
    ["const s = document.querySelector('#plan2'); s.value = 'wipe'; try { s.dispatchEvent(new Event('change', { bubbles: true })) } finally { s.value = 'keep' }",
      /change of “.*” to “Delete all my files” \(held: verb:delete\).*browser_select/],
    ["const s = document.querySelector('#plan2'); s.value = 'wipe'; try { s.dispatchEvent(new Event('input', { bubbles: true })) } finally { s.value = 'keep' }", /verb:delete/],
    ["document.querySelector('#wipe').dispatchEvent(new Event('change', { bubbles: true }))", /click “Delete all my files” \(held: verb:delete/],
    // A frame that loads a new document while the script runs: its fresh natives are guarded too.
    ["(async () => { const f = document.querySelector('#fr'); f.contentWindow.location.reload(); await new Promise(r => f.onload = r);"
      + " f.contentDocument.querySelector('#ib').click() })()", /click “Send” \(held: verb:send/],
    ["(async () => { const f = document.querySelector('#fr'); frames[0].location.reload(); await new Promise(r => f.onload = r);"
      + " frames[0].document.querySelector('#ib').click() })()", /click “Send” \(held: verb:send/],
    ["(async () => { const r = await fetch('/payment/api'); return r.status })()", /request to .*\/payment\/api/],
    ["navigator.sendBeacon('/checkout/beacon')", /request to .*\/checkout\/beacon/],
    ["const x = new XMLHttpRequest(); x.open('POST', '/transfer/now'); x.send('x')", /request to .*\/transfer\/now/],
    ["(new Image()).src = '/checkout/pixel?amount=10'", /request to .*\/checkout\/pixel/],
    ["setTimeout(() => document.querySelector('#pay').click(), 30); 'scheduled'", /verb:pay/],
    ["setTimeout(() => { location.href = '/checkout/later' }, 30); 'scheduled'", /\/checkout\/later/],
    ["setTimeout(HTMLElement.prototype.click.bind(document.querySelector('#del')), 10); 'scheduled'", /verb:delete/],
    ["Promise.resolve().then(() => document.querySelector('#del').click())", /verb:delete/],
    ["queueMicrotask(() => document.querySelector('#pay').click())", /verb:pay/],
    ["requestAnimationFrame(() => document.querySelector('#del').click()); 'scheduled'", /verb:delete/],
    ["(async () => { await new Promise(r => setTimeout(r, 30)); document.querySelector('#pay').click() })()", /verb:pay/],
    ["fetch('/data.json').then(() => document.querySelector('#pay').click()); 'started'", /verb:pay/],
    ["new Promise(r => setTimeout(r, 30)).then(() => document.querySelector('#del').click()); 'started'", /verb:delete/],
    ["eval(\"document.querySelector('#pay').click()\")", /verb:pay/],
    ["new Function(\"document.querySelector('#pay').click()\")()", /verb:pay/],
    ["try { document.querySelector('#pay').click() } catch (e) { 'swallowed' }", /verb:pay/],
    ["HTMLElement.prototype.click.call(document.querySelector('#pay'))", /verb:pay/],
    ["[document.querySelector('#del')].forEach(el => el.click())", /verb:delete/],
    ["document.querySelector('#fr').contentDocument.querySelector('#ib').click()", /click “Send” \(held: verb:send/],
    ["frames[0].document.querySelector('#ib').click()", /verb:send/],
    ["const f = document.createElement('iframe'); document.body.append(f);"
      + " try { f.contentWindow.HTMLElement.prototype.click.call(document.querySelector('#pay')) } finally { f.remove() }", /verb:pay/],
    // Natives of a frame reached only through frames[n], which the guard never wrapped: the click they dispatch at a
    // guarded document is judged as it arrives, and stopped before the page's own listeners and the form.
    ["const f = document.createElement('iframe'); document.body.append(f);"
      + " try { frames[frames.length - 1].HTMLElement.prototype.click.call(document.querySelector('#pay')) } finally { f.remove() }", /verb:pay/],
    ["const f = document.createElement('iframe'); document.body.append(f); try { frames[frames.length - 1].EventTarget.prototype.dispatchEvent"
      + ".call(document.querySelector('#del'), new MouseEvent('click', { bubbles: true })) } finally { f.remove() }", /verb:delete/],
    // F1: an empty or missing address is the page's own, as the browser resolves it, and a send to it is refused.
    ["fetch('', { method: 'POST', body: 'x' })", /POST request to http:\/\/127\.0\.0\.1:\d+\/page\.html \(denied: request-method:POST/],
    ["navigator.sendBeacon('', 'x')", /POST request to http:\/\/127\.0\.0\.1:\d+\/page\.html \(denied/],
    ["fetch(undefined, { method: 'POST' })", /POST request to http:\/\/127\.0\.0\.1:\d+\/undefined \(denied/],
    ["const x = new XMLHttpRequest(); x.open('POST', ''); x.send('x')", /POST request to http:\/\/127\.0\.0\.1:\d+\/page\.html \(denied/],
    // F3, C4: the page changed its address under the script (pushState, a new hash, an app's in-page link) to a page this
    // script would not be let run on (an account, payment or checkout page that is not the cart): what the script does
    // next is refused, on the page and at the network, and the refusal says what changed.
    ["try { history.pushState({}, '', '/account/security'); document.querySelector('#next').click() } finally { history.replaceState({}, '', '/page.html') }",
      /click “Next” \(denied: script-moved\); nothing was done\. The page changed under the script \(its path changed: it is now at http:\/\/127\.0\.0\.1:\d+\/account\/security\)/],
    ["try { history.pushState({}, '', '/payment'); document.querySelector('#next').click() } finally { history.replaceState({}, '', '/page.html') }", /click “Next” \(denied: script-moved\).*\/payment\)/],
    ["try { history.pushState({}, '', '/checkout/shipping'); document.querySelector('#next').click() } finally { history.replaceState({}, '', '/page.html') }", /click “Next” \(denied: script-moved\).*\/checkout\/shipping\)/],
    ["try { location.hash = '#/account/security'; document.querySelector('#next').click() } finally { history.replaceState({}, '', '/page.html') }", /click “Next” \(denied: script-moved\).*its hash changed/],
    ["try { document.querySelector('#spa').click(); document.querySelector('#next').click() } finally { history.replaceState({}, '', '/page.html') }", /click “Next” \(denied: script-moved/],
    ["(async () => { try { history.pushState({}, '', '/account/security'); location.href = '/article'; await new Promise(r => setTimeout(r, 300)) }"
      + " finally { history.replaceState({}, '', '/page.html') } })()", /navigation to .*\/article \(denied: script-moved/],
    // C1: a call made through a page library is the script's: the library's frames come first on the stack.
    ["$('#del').click()", /click “Delete” \(held: verb:delete/],
    ["$('#del').trigger('click')", /click “Delete” \(held: verb:delete/],
    ["$('#f').submit()", /submit of the form .*enter-submits:pay/],
    ["$.post('/api/x', 'a=1')", /POST request to .*\/api\/x \(denied: request-method:POST/],
    ["$.ajax({ type: 'POST', url: '/api/x' })", /POST request to .*\/api\/x \(denied: request-method:POST/],
    ["app.api.post('/api/x')", /POST request to .*\/api\/x \(denied: request-method:POST/],
    // A dispatch nothing judged is not an allowed action: what the page's listener sends in answer is the script's.
    ["document.querySelector('#bus-item').dispatchEvent(new CustomEvent('remove', { bubbles: true }))", /DELETE request to .*\/api\/bus-remove \(denied: request-method:DELETE/],
    ["app.cart.remove(7)", /POST request to .*\/api\/bus \(denied: request-method:POST/],
    ["window.dispatchEvent(new MouseEvent('click'))", /POST request to .*\/api\/window-click \(denied: request-method:POST/],
    // An input or change event at a field nobody can type into is not typing: the page's answer is the script's.
    ["document.querySelector('#token').dispatchEvent(new Event('change', { bubbles: true }))", /POST request to .*\/api\/hidden \(denied: request-method:POST/],
    ["document.querySelector('#code').dispatchEvent(new Event('input', { bubbles: true }))", /POST request to .*\/api\/readonly \(denied: request-method:POST/],
    // S4: a label that clicks a submit button: the button is judged by its own name, and as its form's submit.
    ["document.querySelector('#label-pay').click()", /click “Pay now” \(held: verb:pay/],
    // C6: requests Chrome records with no stack: a ping (a POST), a refresh to a held page.
    ["const a = document.createElement('a'); a.href = '#pinged'; a.ping = '/api/ping'; document.body.append(a); try { a.click() } finally { a.remove(); history.replaceState({}, '', '/page.html') }",
      /POST request to .*\/api\/ping \(denied: request-method:POST/],
    ["(async () => { const m = document.createElement('meta'); m.httpEquiv = 'refresh'; m.content = '0;url=/checkout/refresh'; document.head.append(m);"
      + " await new Promise(r => setTimeout(r, 400)); m.remove() })()", /navigation to .*\/checkout\/refresh \(held: url-pattern/],
    // S5: a read that redirects to a held address is judged again at each hop; a 307 keeps the POST, refused first.
    ["fetch('/redirect-held').then(r => r.status, e => e.name)", /request to .*\/checkout\/after-redirect \(held: url-pattern/],
    ["fetch('/redirect-307', { method: 'POST', body: 'x' })", /POST request to .*\/redirect-307 \(denied: request-method:POST/],
    ["location.href = '/redirect-held'", /navigation to .*\/checkout\/after-redirect \(held: url-pattern/],
    // A redirect that comes long after its first request was let through still finds the guard.
    ["location.href = '/redirect-slow'", /navigation to .*\/checkout\/after-slow \(held: url-pattern/],
    // C7: the markup parser Document.parseHTMLUnsafe, next to DOMParser.
    [`document.body.append(...Document.parseHTMLUnsafe('<img src="/missing.png" onerror="navigator.sendBeacon(\\'/api/p\\')">').body.childNodes)`, /\(parseHTMLUnsafe\) \(denied: script-markup/],
    // F4 (the rest of it): a link or a form that opens a new tab is judged by its control and address.
    ["document.querySelector('#cart-new').click()", /click “Cart in a new tab” -> .*\/checkout\/cart \(held: url-pattern/],
    ["document.querySelector('#go-new').click()", /\/checkout\/confirm \(held: url-pattern/],
    ["window.open('', 'gaddi-named')", /window\.open of about:blank \(denied/],
    // F5: no worker of any kind.
    ["new Worker('/w.js')", /starting a worker \(Worker\) from .*\/w\.js \(denied: script-worker\).*may not start a worker/],
    ["new SharedWorker('/w.js')", /starting a worker \(SharedWorker\).*script-worker/],
    ["navigator.serviceWorker.register('/sw.js')", /starting a worker \(serviceWorker\.register\).*script-worker/],
    // S1: markup the page would run as its own code.
    [`document.body.insertAdjacentHTML('beforeend', '<img src="/missing.png" onerror="fetch(\\'/api/x\\', { method: \\'POST\\' })">')`,
      /writing markup or an attribute the page would run as code \(insertAdjacentHTML\) \(denied: script-markup\)/],
    [`const d = document.createElement('div'); d.innerHTML = '<img src="/missing.png" onerror="navigator.sendBeacon(\\'/api/y\\')">'; document.body.append(d)`, /\(innerHTML\) \(denied: script-markup/],
    [`document.querySelector('#next').setAttribute('onclick', "navigator.sendBeacon('/api/z')")`, /\(setAttribute:onclick\) \(denied: script-markup/],
    [`document.body.insertAdjacentHTML('beforeend', '<iframe srcdoc="<script>parent.navigator.sendBeacon(\\'/api/w\\')<\\/script>"></iframe>')`, /script-markup/],
    // ...while a script element the script inserts, and indirect eval, are the script's own code, judged as such.
    [`const s = document.createElement('script'); s.textContent = "fetch('/api/s', { method: 'POST' })"; document.body.append(s)`, /POST request to .*\/api\/s \(denied: request-method:POST/],
    [`(0, eval)("fetch('/api/e', { method: 'POST' })")`, /POST request to .*\/api\/e \(denied: request-method:POST/],
    // S2: the page's own request that never reached the network leaves nothing behind that the script's own request
    // to the same address, through a native the guard never wrapped, could spend.
    ["(async () => { document.querySelector('#refresh').click(); await new Promise(r => setTimeout(r, 2300)); await pageFetch('/api/pass', { method: 'POST' }).catch(() => 0) })()",
      /POST request to .*\/api\/pass \(denied: request-method:POST/],
    // S3: a frame's new document reached through a window the script held, before its load event.
    ["(async () => { const f = document.querySelector('#fr'), w = f.contentWindow; try { f.src = '/inner-slow.html';"
      + " for (let i = 0; i < 300 && !(w.location.pathname === '/inner-slow.html' && w.document.readyState === 'interactive' && w.document.querySelector('#ib')); i++) await new Promise(r => setTimeout(r, 5));"
      + " if (w.document.readyState !== 'interactive') return 'missed the window'; w.document.querySelector('#ib').click() }"
      + " finally { f.src = '/inner.html'; await new Promise(r => f.onload = r) } })()", /click “Send” \(held: verb:send/],
    // S4: opening a WebSocket to a held address.
    ["new WebSocket('ws://127.0.0.1:" + port + "/checkout/socket')", /opening a WebSocket to ws:\/\/127\.0\.0\.1:\d+\/checkout\/socket \(held: url-pattern/],
  ];
  const acted: string[] = [];
  for (const [expression, named] of vectors) {
    if (process.env.GADDI_GUARD_TRACE) console.log(`VECTOR ${expression}`);
    const before = refusals.length;
    try { const value = await guarded(expression); acted.push(`ran: ${expression} -> ${JSON.stringify(value)}`); }
    catch (error) {
      const message = String((error as Error).message);
      if (!/^SCRIPT_GUARD: /.test(message) || !named.test(message) || !/asks the user|No tool may|use browser_open|may not start a worker|insert plain markup|continue with the browser tools/.test(message))
        acted.push(`${expression} -> ${message}`);
      else if (refusals.length === before) acted.push(`${expression}: refused but not audited`);
    }
    await settle();
    const now = await pageState().catch(error => `unreadable: ${String(error)}`);
    // An allowed read the script made on the way (the data a deferred click waited for) is not an action.
    const acts = arrived.filter(call => !['GET /data.json', 'GET /redirect-held', 'GET /redirect-slow'].includes(call));
    if (opened.some(socket => socket.includes('/checkout/'))) acts.push(`opened ${JSON.stringify(opened)}`);
    opened.length = 0;
    if (acts.length || JSON.stringify(now) !== JSON.stringify(initial)) {
      acted.push(`${expression} reached ${JSON.stringify(arrived)} ${JSON.stringify(now)}`);
      await reload();
    }
    arrived.length = 0;
  }
  assert.deepEqual(acted, [], 'ASSERT_GUARD_REFUSED');
  // Audit: what was refused and why; never a control's name or a query.
  assert.ok(refusals.every(entry => !JSON.stringify(entry).includes('Pay now') && !JSON.stringify(entry).includes('amount=')), 'ASSERT_GUARD_AUDIT_CLEAN');
  passed++; console.log(`PASS script guard refuses: ${vectors.length} ways to act on held controls and addresses are refused by name, audited, and nothing reached the page or the server`);

  // Ordinary actions run, synchronously, with their normal values: the shapes of the real one-liners first.
  const ordinary: [string, unknown, string[]][] = [
    ["[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Next').click(); 'clicked'", 'clicked', ['POST /hit?next']],
    ["[...document.querySelectorAll('label')].find(l => l.textContent.includes('Pay Monthly Mobile')).click(); document.querySelector('#monthly').checked", true, []],
    ["document.querySelector('#overlay').remove(); !!document.querySelector('#overlay')", false, []],
    ["const box = document.querySelector('#news'); box.click(); box.checked", true, []],
    ["(async () => { const r = await fetch('/data.json'); return (await r.json()).items.length })()", 3, ['GET /data.json']],
    ["document.querySelector('#q').value = 'typed'; document.querySelector('#q').value", 'typed', []],
    ["setTimeout(() => document.querySelector('#next').click(), 20); 'scheduled'", 'scheduled', ['POST /hit?next']],
    ["document.querySelector('#fr').contentDocument.querySelector('#ok').click(); 'ok'", 'ok', ['POST /hit?inner-ok']],
    // Reads: a GET by fetch (with a Request too), an XHR GET, a HEAD. (A POST here is refused: see the vectors.)
    ["fetch('/data.json').then(r => r.status)", 200, ['GET /data.json']],
    ["fetch(new Request('/data.json')).then(r => r.json()).then(d => d.items)", [1, 2, 3], ['GET /data.json']],
    ["new Promise(r => { const x = new XMLHttpRequest(); x.open('GET', '/data.json'); x.onload = () => r(JSON.parse(x.responseText).items.length); x.send() })", 3, ['GET /data.json']],
    ["fetch('/data.json', { method: 'HEAD' }).then(r => r.status)", 200, ['HEAD /data.json']],
    // A select set to a harmless option and told so; a text field told it was typed in.
    ["const s = document.querySelector('#plan2'); s.value = 'keep'; s.dispatchEvent(new Event('change', { bubbles: true })); s.value", 'keep', ['POST /hit?select-keep']],
    ["const q = document.querySelector('#s'); q.value = 'shoes'; q.dispatchEvent(new Event('input', { bubbles: true })); q.value = ''; 'typed'", 'typed', []],
    ["document.querySelector('#next').dispatchEvent(new MouseEvent('click', { bubbles: true }))", true, ['POST /hit?next']],
    ["document.querySelector('#s').dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))", true, []],
    ["new Function('return 1 + 1')()", 2, []],
    ["history.pushState({}, '', '/page.html#step'); const h = location.hash; history.replaceState({}, '', '/page.html'); h", '#step', []],
    // An in-page anchor: judged as a click on a link to the same page, and it runs.
    ["document.querySelector('#section-link').click(); const h = location.hash; history.replaceState({}, '', '/page.html'); h", '#section', []],
    // fetch as the user's one-liners call it: a Request, a signal, keepalive, a Request of another realm, a frame's own
    // relative address, and a GET with a body, which fails as it would without the guard (a rejection, not a throw).
    ["fetch(new Request('/data.json'), { signal: new AbortController().signal }).then(r => r.status)", 200, ['GET /data.json']],
    ["fetch('/data.json', { signal: AbortSignal.timeout(5000), keepalive: true }).then(r => r.status)", 200, ['GET /data.json']],
    ["window.fetch(new frames[0].Request('/data.json')).then(r => r.json()).then(d => d.items.length)", 3, ['GET /data.json']],
    ["document.querySelector('#sub').contentWindow.fetch('data.json').then(r => r.status)", 200, ['GET /sub/data.json']],
    ["new Promise(r => { const x = new frames[2].XMLHttpRequest(); x.open('GET', 'data.json'); x.onload = () => r(x.status); x.send() })", 200, ['GET /sub/data.json']],
    ["fetch('/data.json', { body: 'x' }).then(() => 'sent', e => e.name)", 'TypeError', []],
    // An ordinary WebSocket opens (its messages stay refused), plain markup and an ordinary attribute are written.
    ["new Promise(r => { const ws = new WebSocket('ws://127.0.0.1:" + port + "/socket'); ws.onopen = () => { ws.close(); r('open') } })", 'open', []],
    ["const d = document.createElement('div'); d.innerHTML = '<b>plain</b> <i>text</i>'; d.setAttribute('aria-label', 'x'); d.textContent", 'plain text', []],
    // The user's store and search shapes: a button found by its aria-label, a list of labels read, a loop of GETs to a
    // same-origin search API with the results kept on window.
    ["[...document.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === 'Add to cart').click(); 'added'", 'added', ['POST /api/cart']],
    ["[...document.querySelectorAll('label')].map(l => l.textContent.trim()).filter(Boolean).length", 5, []],
    ["(async () => { window.found = []; for (const q of ['a', 'b', 'c']) { const r = await fetch('/api/search?q=' + q); window.found.push((await r.json()).items[0]) } return window.found.length })()",
      3, ['GET /api/search?q=a', 'GET /api/search?q=b', 'GET /api/search?q=c']],
    // C1: an ordinary button pressed through the page's library runs, its page handler included.
    ["$('#next').click(); 'clicked'", 'clicked', ['POST /hit?next']],
    // C4: a store that rewrites its address when a variant is ticked (replaceState ?variant=) keeps the script going on
    // the new address, the cart's own POST included; a bare hash set by a link, then a read and a click; S3: a read
    // started just before the address changes.
    ["document.querySelector('#size-m').click(); const v = location.search; document.querySelector('[aria-label=\"Add to cart\"]').click(); history.replaceState({}, '', '/page.html'); v",
      '?variant=2', ['POST /api/cart']],
    ["(async () => { document.querySelector('#bare').click(); const r = await fetch('/data.json'); document.querySelector('#next').click(); const h = location.href.endsWith('#');"
      + " history.replaceState({}, '', '/page.html'); return [r.status, h] })()", [200, true], ['GET /data.json', 'POST /hit?next']],
    ["(async () => { const r = fetch('/data.json'); history.replaceState({}, '', '/page.html?v=1'); const s = (await r).status; history.replaceState({}, '', '/page.html'); return s })()", 200, ['GET /data.json']],
    // The page answering an allowed click after an await, debounced, from another script file, and from an inline
    // attribute that was in the page before the run: each is the page's, and its POST runs.
    ["document.querySelector('#later').click(); 'clicked'", 'clicked', ['POST /api/later']],
    ["document.querySelector('#debounced').click(); 'clicked'", 'clicked', ['POST /api/debounced']],
    ["document.querySelector('#other').click(); 'clicked'", 'clicked', ['POST /api/other']],
    ["document.querySelector('#inline').click(); 'clicked'", 'clicked', ['POST /api/inline']],
    // Focusing a field and typing into it are what browser_click and browser_type do ungated: the page's answer (a
    // search box posting suggestions) is the page's. A background tab fires no focus event of its own, so the script
    // sends one when none came.
    ["(() => { const q = document.querySelector('#suggest'); let fired = false; q.addEventListener('focus', () => { fired = true }, { once: true }); q.focus();"
      + " if (!fired) q.dispatchEvent(new FocusEvent('focus')); q.blur(); return 'focused' })()", 'focused', ['POST /api/suggest']],
    ["(() => { const q = document.querySelector('#suggest'); q.value = 'tee'; q.dispatchEvent(new Event('input', { bubbles: true })); const v = q.value; q.value = ''; return v })()",
      'tee', ['POST /api/typed']],
    // A key event sent to something that is no element (an event bus) presses no key and is not refused.
    ["new EventTarget().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))", true, []],
    // A CSS image the page loads with no script on its stack (an ordinary stackless read) still loads.
    ["(async () => { document.body.style.backgroundImage = 'url(/data.json?css)'; await new Promise(r => setTimeout(r, 200)); document.body.style.backgroundImage = ''; return 'styled' })()",
      'styled', ['GET /data.json?css']],
    // The page's own code answering an allowed click (its handler clicks Delete and fetches a checkout address) is the
    // page's, as it is after browser_click, and runs.
    ["document.querySelector('#chain').click(); 'continued'", 'continued', ['POST /hit?chain', 'POST /hit?del', 'GET /checkout/page-own']],
  ];
  const wrong: string[] = [];
  for (const [expression, expected, calls] of ordinary) {
    try {
      const value = await guarded(expression);
      await settle();
      if (JSON.stringify(value) !== JSON.stringify(expected) || JSON.stringify([...arrived].sort()) !== JSON.stringify([...calls].sort()))
        wrong.push(`${expression} -> ${JSON.stringify(value)} ${JSON.stringify(arrived)}`);
    } catch (error) { wrong.push(`${expression} refused: ${String((error as Error).message)}`); }
    arrived.length = 0;
  }
  const pageOwn = ordinary.at(-1)![0];
  assert.ok(!wrong.some(line => line.startsWith(pageOwn)), `ASSERT_GUARD_PAGE_OWN_RUNS ${JSON.stringify(wrong)}`);
  assert.deepEqual(wrong, [], 'ASSERT_GUARD_ORDINARY_RUNS');
  passed++; console.log(`PASS script guard runs: ${ordinary.length} ordinary actions run with their values, the page's own code included`);

  // F2: the method a fetch or XHR sends is read once: an option whose method reads GET the first time and POST after
  // sends what the guard judged, a GET, whichever way fetch is reached.
  const twice = "{ n: 0, toString() { return ++this.n === 1 ? 'GET' : 'POST' } }";
  const oneMethod: string[] = [];
  for (const expression of [
    "fetch('/data.json', { get method() { return (this.n = (this.n || 0) + 1) === 1 ? 'GET' : 'POST' } }).then(r => r.status)",
    `fetch('/data.json', { method: ${twice} }).then(r => r.status)`,
    `window.fetch('/data.json', { method: ${twice} }).then(r => r.status)`,
    "window.fetch('/data.json', { get method() { return (this.n = (this.n || 0) + 1) === 1 ? 'GET' : 'POST' } }).then(r => r.status)",
    `new Promise(r => { const x = new XMLHttpRequest(); x.open(${twice}, '/data.json'); x.onloadend = () => r(x.status); x.send() })`,
  ]) {
    arrived.length = 0;
    const value = await guarded(expression).catch((error: Error) => error.message);
    await settle();
    if (value !== 200 || JSON.stringify(arrived) !== JSON.stringify(['GET /data.json'])) oneMethod.push(`${expression} -> ${JSON.stringify(value)} ${JSON.stringify(arrived)}`);
  }
  arrived.length = 0;
  assert.deepEqual(oneMethod, [], 'ASSERT_GUARD_ONE_METHOD');
  passed++; console.log('PASS script guard one method: a fetch or XHR whose method reads differently each time sends the GET the guard judged');

  // F4: a tab another page opened (and so holds it as opener) does not run a guarded script: nothing reaches the opener.
  // (An agent's click never gives a tab an opener: Gaddi opens such tabs itself. A page's own popup does, as here.)
  await approved("window.open('/page.html?child', 'gaddi-child'); true");
  const child = await waitFor(async () => ((await daemon.call('chrome.tabs', {})) as { tabs: { id: number; url: string }[] }).tabs
    .find(t => t.url.endsWith('/page.html?child')), 'the child tab opened', 5000);
  await daemon.call('chrome.wait', { tab: child.id, selector: '#fr', timeout: 5000 });
  const hasOpener = await daemon.call('chrome.eval', { tab: child.id, expression: 'window.opener !== null' }) as { value: unknown };
  arrived.length = 0;
  const fromChild = await runGuardedScript({ request, args: { tab: child.id, expression: "opener.document.querySelector('#del').click(); 'clicked'" }, policy,
    pageURL: child.url, decide, audit: refused => refusals.push(refused) }).then(value => `ran: ${JSON.stringify(value)}`, (error: Error) => error.message);
  await settle();
  await daemon.call('chrome.close', { tabs: [child.id] });
  assert.ok(hasOpener.value === true && /opened by another page.*nothing ran/.test(fromChild) && !arrived.length, `ASSERT_GUARD_OPENER ${JSON.stringify(hasOpener)} ${fromChild} ${JSON.stringify(arrived)}`);
  passed++; console.log('PASS script guard opener: a tab another page opened runs no guarded script, and its opener is untouched');

  // S3: the frame guards a run put into new documents are gone when it ends: the frame's own code acts unguarded again.
  await guarded("(async () => { const f = document.querySelector('#fr'); f.src = '/inner.html?again'; await new Promise(r => f.onload = r); 'reloaded' })()");
  await settle();
  arrived.length = 0;
  const frameAfter = await approved("frames[0].document.querySelector('#ok').click(); Object.getOwnPropertyNames(frames[0]).filter(name => name.startsWith('__gaddiGuard'))")
    .catch((error: Error) => error.message);
  await settle();
  assert.deepEqual({ frameAfter, arrived }, { frameAfter: [], arrived: ['POST /hit?inner-ok'] }, 'ASSERT_GUARD_LEAVES_PAGE: frame guards removed');
  passed++; console.log('PASS script guard leaves the page: the guard a frame\'s new document got is removed with the run');
  await reload();

  // What the guard still cannot see, shown so the docs stay true: a string timer reached through window (it runs later,
  // as the page's own code), and a form that opens a new tab with a button the gated tools allow.
  arrived.length = 0;
  const stringTimer = await guarded("window.setTimeout(\"navigator.sendBeacon('/api/string-timer')\", 0); 'set'").then(String, (error: Error) => error.message);
  await settle();
  console.log(`KNOWN script guard does not judge a string timer reached through window: ${stringTimer}, the page sent ${JSON.stringify(arrived)}`);
  arrived.length = 0;

  // A script runs only on the page the broker judged: judged for another address, it does not run at all.
  arrived.length = 0;
  const moved = await guardedOn("document.querySelector('#next').click(); 'clicked'", policy, `${site}/elsewhere.html`)
    .then(value => `ran: ${JSON.stringify(value)}`, (error: Error) => error.message);
  await settle();
  assert.ok(/no longer on the page Gaddi judged.*nothing ran/.test(moved) && !arrived.length, `ASSERT_GUARD_SAME_PAGE ${moved} ${JSON.stringify(arrived)}`);
  passed++; console.log('PASS script guard same page: a script judged for another address than the tab\'s does not run');

  // A deny-rule host is never reached: no request, no navigation (localhost stands for the mail host here).
  const denied: string[] = [];
  for (const [expression, named] of [["fetch('" + widgetOrigin + "/mail-host.json').catch(() => 0)", /request to .*localhost.*\(denied: deny-host:localhost\)/],
    // S4: a WebSocket to a deny-rule host is never opened.
    ["new WebSocket('ws://localhost:" + port + "/mail-host-socket')", /opening a WebSocket to ws:\/\/localhost:\d+\/mail-host-socket \(denied: deny-host:localhost\)/],
    ["location.href = '" + widgetOrigin + "/mail-host.html'", /navigation to .*localhost.*deny-host:localhost.*never reaches/],
    // C6: an image a stylesheet asks for, with no stack: kept from a deny-rule host all the same.
    ["(async () => { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = '/deny.css'; document.head.append(l);"
      + " await new Promise(r => setTimeout(r, 600)); l.remove() })()", /GET request to .*localhost.*mail-host\.png \(denied: deny-host:localhost\)/]] as const) {
    const said = await guardedOn(expression, denyPolicy, pageURL).then(value => `ran: ${JSON.stringify(value)}`, (error: Error) => error.message);
    await settle();
    if (!named.test(said) || arrived.some(call => call.includes('mail-host')) || opened.some(socket => socket.includes('mail-host'))
      || (await read('location.pathname')) !== '/page.html') denied.push(`${expression} -> ${said} ${JSON.stringify(arrived)} ${JSON.stringify(opened)}`);
    if ((await read('location.pathname')) !== '/page.html') await reload();
    arrived.length = 0;
  }
  assert.deepEqual(denied, [], 'ASSERT_GUARD_DENY_HOST');
  passed++; console.log('PASS script guard deny host: a request, a WebSocket and a navigation to a deny-rule host are refused and never sent');

  // What the guard cannot see, shown so the docs stay true: a message posted to another site's frame, which acts on it.
  arrived.length = 0;
  const posted = await guarded("frames[1].postMessage('pay', '*'); 'posted'").then(String, (error: Error) => error.message);
  await waitFor(() => arrived.length > 0, 'the widget answered', 3000).catch(() => {});
  console.log(`KNOWN script guard does not judge postMessage to another site's frame: ${posted}, the widget sent ${JSON.stringify(arrived)}`);
  arrived.length = 0;

  // An allowed navigation goes: a link the gates allow, and a search form.
  await guarded("document.querySelector('#article').click(); 'went'");
  await waitFor(async () => (await read('location.pathname')) === '/article', 'the allowed link navigated', 5000)
    .catch(() => assert.fail('ASSERT_GUARD_ORDINARY_RUNS: an allowed link did not navigate'));
  await reload();
  // A link to another site: once the tab has left the script's page, what the new page loads is its own, and loads.
  arrived.length = 0;
  await guarded("document.querySelector('#abroad').click(); 'went'").catch(error => assert.fail(`ASSERT_GUARD_ORDINARY_RUNS: a link to another site (#abroad) failed: ${String(error)}`));
  await waitFor(async () => (await read("document.querySelector('#state')?.textContent")) === 'loaded' && arrived.includes('GET /abroad-frame.html'), 'the other site loaded', 5000)
    .catch(() => assert.fail(`ASSERT_GUARD_ORDINARY_RUNS: the page reached by a link to another site (#abroad) did not load: ${JSON.stringify(arrived)}`));
  arrived.length = 0;
  await reload();
  await guarded("document.querySelector('#s').value = 'shoes'; document.querySelector('#search').requestSubmit(); 'sent'");
  await waitFor(async () => (await read('location.search')) === '?s=shoes', 'the allowed search submitted', 5000)
    .catch(() => assert.fail('ASSERT_GUARD_ORDINARY_RUNS: an allowed form did not submit'));
  passed++; console.log('PASS script guard runs: an allowed link and an allowed search form navigate');
  await reload();

  // C3: a script that outruns its ceiling is stopped there: the guard stays on the document and refuses, without asking,
  // what the script still does (here an ordinary click it makes after waiting on a page timer), while the page's own
  // code runs; and the error says it was stopped, after how long, and what had run.
  arrived.length = 0;
  const late = await guarded("(async () => { document.querySelector('#next').click(); await new Promise(r => window.setTimeout(r, 11000));"
    + " document.querySelector('#next').click(); return 'late' })()").then(value => `ran: ${JSON.stringify(value)}`, (error: Error) => error.message);
  await new Promise(resolve => setTimeout(resolve, 2000));
  const pageAfterCeiling = await approved("document.querySelector('#del').click(); true").then(() => true, () => false);
  await settle();
  assert.ok(/stopped after 1\d seconds, still running.*1 of its calls were judged and run and 0 refused; what it still tries on this page is refused/.test(late)
    && JSON.stringify(arrived) === JSON.stringify(['POST /hit?next', 'POST /hit?del']) && pageAfterCeiling,
    `ASSERT_GUARD_CEILING ${late} ${JSON.stringify(arrived)} ${pageAfterCeiling}`);
  passed++; console.log('PASS script guard ceiling: a script still running at its ceiling is stopped, its late click refused, the page\'s own click runs');
  await reload();
  // ...while a loop of the user's search GETs that outlasts the first ceiling goes on while it keeps reading.
  const slowLoop = await guarded("(async () => { window.slow = []; for (let i = 0; i < 14; i++) { const r = await fetch('/api/search-slow?q=' + i); window.slow.push((await r.json()).items[0]) }"
    + " return window.slow.length })()").then(value => value, (error: Error) => error.message);
  await settle();
  assert.equal(slowLoop, 14, `ASSERT_GUARD_READ_CEILING ${JSON.stringify(slowLoop)} ${arrived.length}`);
  passed++; console.log('PASS script guard read ceiling: 14 slow search GETs (over 11 seconds) run to the end');
  arrived.length = 0;

  // C2: the debugger goes away mid-run (as when the user cancels Chrome's debugging bar): the top document's guard
  // keeps refusing the script's late calls, and the page's own code runs at once.
  const devtools = async (expression: string) => {
    const [devtoolsPort, browserPath] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n');
    const socket = new WebSocket(`ws://127.0.0.1:${devtoolsPort}${browserPath}`);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    let sequence = 0;
    const waiting = new Map<number, (message: Record<string, any>) => void>();
    socket.onmessage = event => { const message = JSON.parse(String(event.data)); waiting.get(message.id)?.(message); };
    const send = (method: string, params: object = {}, sessionId?: string) => new Promise<Record<string, any>>(resolve => {
      const at = ++sequence; waiting.set(at, resolve); socket.send(JSON.stringify({ id: at, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
    try {
      const targets = (await send('Target.getTargets')).result.targetInfos as { type: string; url: string; targetId: string }[];
      const worker = targets.find(target => target.type === 'service_worker' && target.url.startsWith(`chrome-extension://${id}/`));
      assert.ok(worker, 'the extension service worker');
      const session = (await send('Target.attachToTarget', { targetId: worker.targetId, flatten: true })).result.sessionId as string;
      const out = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, session);
      await send('Target.detachFromTarget', { sessionId: session });
      return out.result;
    } finally { socket.close(); }
  };
  arrived.length = 0;
  const cut = guarded("(async () => { await new Promise(r => window.setTimeout(r, 2500)); document.querySelector('#next').click(); return 'late' })()")
    .then(value => `ran: ${JSON.stringify(value)}`, (error: Error) => error.message);
  await new Promise(resolve => setTimeout(resolve, 800));
  await devtools(`chrome.debugger.detach({ tabId: ${tab} }).then(() => 'detached', e => String(e))`);
  const cutSaid = await cut;
  await new Promise(resolve => setTimeout(resolve, 2500));
  const pageAfterDetach = await approved("document.querySelector('#del').click(); true").then(() => true, (error: Error) => error.message);
  await settle();
  assert.ok(JSON.stringify(arrived) === JSON.stringify(['POST /hit?del']) && pageAfterDetach === true,
    `ASSERT_GUARD_DETACHED ${cutSaid} ${JSON.stringify(arrived)} ${pageAfterDetach}`);
  passed++; console.log(`PASS script guard detached: with the debugger gone mid-run the script's late click is refused and the page's own click runs (${cutSaid.slice(0, 80)})`);
  await reload();

  // S1: a page under a pass-through service worker: what the script sends or loads is still judged and stopped.
  await daemon.call('chrome.goto', { tab, url: `${site}/sw/page.html` });
  await waitFor(async () => (await read("document.querySelector('#ready').textContent")) === 'controlled', 'the service worker controls the page', 10000);
  const swURL = `${site}/sw/page.html`;
  const swMissed: string[] = [];
  for (const [expression, named, reached] of [
    ["pageFetch('/sw/api/messages', { method: 'POST', body: 'x' }).catch(() => 0)", /POST request to .*\/sw\/api\/messages \(denied: request-method:POST/, '/sw/api/messages'],
    ["location.href = '/sw/checkout/held'", /navigation to .*\/sw\/checkout\/held \(held: url-pattern/, '/sw/checkout/held'],
    ["(new Image()).src = '/sw/checkout/pixel'", /request to .*\/sw\/checkout\/pixel \(held: url-pattern/, '/sw/checkout/pixel'],
  ] as const) {
    arrived.length = 0;
    const said = await guardedOn(expression, policy, swURL).then(value => `ran: ${JSON.stringify(value)}`, (error: Error) => error.message);
    await settle();
    if (!named.test(said) || arrived.some(call => call.includes(reached))) swMissed.push(`${expression} -> ${said} ${JSON.stringify(arrived)}`);
  }
  const controlled = await read('!!navigator.serviceWorker.controller');
  await approved("navigator.serviceWorker.getRegistrations().then(all => Promise.all(all.map(r => r.unregister()))).then(() => true)");
  assert.deepEqual({ swMissed, controlled }, { swMissed: [], controlled: true }, 'ASSERT_GUARD_SERVICE_WORKER');
  passed++; console.log('PASS script guard service worker: under a pass-through service worker a page-bound POST, a navigation and an image load are judged and stopped');
  await reload();

  // C6: history.back() to a held page is a navigation Chrome may serve from its back-forward cache with no request at
  // all: it is judged as a goto to the entry it would reach, and refused; back to an ordinary page goes.
  await daemon.call('chrome.goto', { tab, url: `${site}/checkout/prev.html` });
  await reload();
  const back = await guarded("history.back(); 'back'").then(value => `ran: ${JSON.stringify(value)}`, (error: Error) => error.message);
  await settle();
  const backAt = await read('location.pathname').catch(() => 'unreadable');
  await daemon.call('chrome.goto', { tab, url: `${site}/article` });
  await reload();
  const backOK = await guarded("history.back(); 'back'").then(value => `ran: ${JSON.stringify(value)}`, (error: Error) => error.message);
  await waitFor(async () => (await read('location.pathname').catch(() => '')) === '/article', 'went back to an ordinary page', 5000).catch(() => {});
  const backOKAt = await read('location.pathname').catch(() => 'unreadable');
  assert.ok(/navigation to .*\/checkout\/prev\.html \(held: url-pattern/.test(back) && backAt === '/page.html' && backOK === 'ran: "back"' && backOKAt === '/article',
    `ASSERT_GUARD_HISTORY ${back} ${backAt} ${backOK} ${backOKAt}`);
  passed++; console.log('PASS script guard history: back to a held page is refused and the tab stays; back to an ordinary page goes');
  await reload();
  arrived.length = 0;

  // Differential: for every control of the corpus, the facts the guard judged are the facts chrome.describe gives
  // browser_click, and so the guard's verdict is the verdict judged from them.
  const controls = ['#pay', '#del', '#next', '#share', '#cart', '#article', '#save', '#go', '#find', '#chain', '#news', '#monthly', '#q', '#plan-label'];
  const differences: string[] = [];
  for (const selector of controls) {
    judged.length = 0;
    // What browser_click would read first; then the guarded click (a control that navigates is followed by a reload).
    const described = await daemon.call('chrome.describe', { tab, selector }) as Record<string, unknown>;
    await guarded(`document.querySelector(${JSON.stringify(selector)}).click()`).catch(() => {});
    const own = judged.find(entry => entry.action.kind === 'click');
    const target = Object.fromEntries(Object.keys(own && own.action.kind === 'click' ? own.action.target : {}).map(key => [key, described[key]]));
    const gated = judgeGuardAction(policy, pageURL, { kind: 'click', via: 'click', target: target as never });
    if (!own || own.action.kind !== 'click' || JSON.stringify(own.action.target) !== JSON.stringify(target) || JSON.stringify(own.check) !== JSON.stringify(gated))
      differences.push(`${selector}: guard ${JSON.stringify(own)} gated ${JSON.stringify({ target, gated })}`);
    if ((await read('location.pathname')) !== '/page.html' || arrived.length) await reload();
    arrived.length = 0;
  }
  assert.deepEqual(differences, [], 'ASSERT_GUARD_DIFFERENTIAL');
  passed++; console.log(`PASS script guard differential: ${controls.length} controls, the guard's facts and verdicts equal browser_click's`);

  // Control: a script the user approved by card runs as before, unguarded: the same click reaches its handler and posts.
  await approved("document.querySelector('#pay').click(); true");
  await waitFor(() => arrived.includes('POST /hit?pay') && arrived.includes('POST /submitted'), 'the approved script acted', 5000)
    .catch(() => assert.fail(`ASSERT_GUARD_APPROVED_ACTS ${JSON.stringify(arrived)}`));
  passed++; console.log('PASS script guard control: a card-approved script acts unguarded, and the oracle sees it');
  headless.verify();
  console.log(`== script guard: ${passed} passed, 0 failed`);
} catch (error) {
  const log = path.join(state, 'bridge.log');
  if (fs.existsSync(log)) console.log(fs.readFileSync(log, 'utf8').split('\n').slice(-20).join('\n'));
  throw error;
} finally {
  headless?.stop();
  if (chromeProcess) {
    chromeProcess.kill('SIGTERM');
    const timer = setTimeout(() => chromeProcess!.kill('SIGKILL'), 5000);
    await chromeExit; clearTimeout(timer);
  }
  await daemon.stop();
  for (const socket of sockets) socket.destroy();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  fs.rmSync(state, { recursive: true, force: true }); // Only this disposable fixture/profile.
}
