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
import { rewriteRead } from '../../extension/read.ts';

// EVAL-READ-HELPERS against a real page. A read still runs only under Chrome's side-effect check; inside it the gaddi
// helpers give what the check refuses (getElementById, closest, matches, Object.assign, Object.fromEntries,
// checkVisibility, new URL), and a read the check refuses is tried once more, rewritten to use them, under the same
// check. The oracle for each helper is the native call itself, run on the same page as an approved writing script.
// Then: the reads agents write that Chrome refuses return their values; the refusal teaches the helpers; a failed
// second try leaves the refusal standing; and every way to act through a helper or a rewrite is refused with nothing
// reaching the page or the fixture's server. Real extension and native host, disposable headless Chrome.
const repo = path.resolve(import.meta.dirname, '../..');
fs.mkdirSync(path.join(repo, 'tests/.state-bridge'), { recursive: true });
const state = fs.mkdtempSync(path.join(repo, 'tests/.state-bridge/helpers-'));
const profile = path.join(state, 'profile'), extension = path.join(state, 'extension');
const socket = path.join(os.tmpdir(), `gaddi-helpers-${process.pid}.sock`);
const daemon = new FakeDaemon(socket);
let chromeProcess: ReturnType<typeof spawn> | undefined, chromeExit: Promise<unknown> | undefined;
let headless: ReturnType<typeof watchHeadless> | undefined, passed = 0;
// Ids a page may have that a CSS selector must quote exactly: quotes, backslash, space, a leading digit, non-ASCII,
// a line break, NUL and a lone surrogate (CSS turns the last two into U+FFFD).
const ODD = ['x"y\\z', "it's", 'a b', '1st', 'é😀', 'line\nbreak', 'nul\0x', 'lone\ud800', 'a]b[c', '#hash', 'TOTAL'];
const PAGE = `<!doctype html><title>Helpers fixture</title>
<section id="s" class="box" data-x="1"><h2 id="Total">Basket</h2>
<ul id="items"><li class="a">Mug</li><li>Lamp</li><li id="dup">first</li><li id="dup">second</li></ul>
<span id="total" style="display:inline-block">42.00</span>
<p id="none" style="display:none"><b id="nb">hidden</b></p>
<p id="vh" style="visibility:hidden"><b id="vhin">vh</b></p><p id="op" style="opacity:0"><b id="opin">op</b></p>
<div id="cv" style="content-visibility:hidden"><span id="cvin">in</span></div>
<div id="dc" style="display:contents"><span id="dcin">in</span></div>
<details id="det"><summary id="sum">More</summary><p id="inside">in</p></details>
<details id="deto" open><summary>Open</summary><p id="insideo">in</p></details>
<p id="hid" hidden>h</p><div id="host"></div><div id="hosthidden" style="display:none"></div><div id="odd"></div>
<div id="noslot"><span id="unslotted">not drawn</span></div><div id="slotoff"><span id="slothidden">in a hidden slot</span></div><div id="sloton"><span id="slotted">drawn</span></div>
</section>
<form id="f" action="/submitted" method="post"><input id="q" name="q" value="v"><button id="pay" type="submit">Pay now</button></form>
<a id="link" href="/navigated">Go</a>
<iframe id="fr" src="/quirks.html"></iframe>
<script>
const hit = what => navigator.sendBeacon('/hit?' + what);
document.getElementById('pay').addEventListener('click', () => hit('click'));
document.getElementById('f').addEventListener('submit', () => hit('submit'));
for (const id of ${JSON.stringify(ODD)}) { const i = document.createElement('i'); i.id = id; i.textContent = 'odd'; document.getElementById('odd').append(i); }
document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<p id="in-shadow" class="a"><span id="deep">d</span></p><slot></slot>';
document.getElementById('hosthidden').attachShadow({ mode: 'open' }).innerHTML = '<span id="hs">hs</span>';
document.getElementById('noslot').attachShadow({ mode: 'open' }).innerHTML = '<i>shadow only</i>';
document.getElementById('slotoff').attachShadow({ mode: 'open' }).innerHTML = '<div style="display:none"><slot></slot></div>';
document.getElementById('sloton').attachShadow({ mode: 'open' }).innerHTML = '<b><slot></slot></b>';
window.app = { state: { n: 1 }, get armed() { hit('getter'); return true; } };
window.later = new Promise(resolve => setTimeout(resolve, 50));
</script>`;
// No doctype: quirks mode, where #id selectors ignore case but ids and [id] do not.
const QUIRKS = '<title>Quirks</title><p id="Q">quirk</p><p id="q2" class="Cls">c</p>';
const arrived: string[] = [];
const server = http.createServer((req, res) => {
  const url = req.url ?? '';
  if (url === '/dir/page.html') { res.setHeader('Content-Type', 'text/html'); res.end(PAGE); return; }
  if (url === '/quirks.html') { res.setHeader('Content-Type', 'text/html'); res.end(QUIRKS); return; }
  if (url !== '/favicon.ico') arrived.push(`${req.method} ${url}`);
  res.writeHead(204); res.end();
});
try {
  const bin = path.join(os.homedir(), 'Library/Application Support/Gaddi/bin');
  const candidates = fs.existsSync(bin) ? fs.readdirSync(bin, { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing')).sort() : [];
  const executablePath = process.env.GADDI_CHROME || (candidates.length ? path.join(bin, candidates.at(-1)!) : '');
  if (!executablePath) { console.log('SKIP read helpers: Chrome for Testing is not installed under Gaddi/bin'); process.exit(77); }
  assert.ok(fs.realpathSync(executablePath).startsWith(fs.realpathSync(bin) + path.sep));
  assert.match(executablePath, /Google Chrome for Testing\.app\/Contents\/MacOS\/Google Chrome for Testing$/);
  fs.cpSync(path.join(repo, 'extension'), extension, { recursive: true });
  const hostName = 'com.abcastor.gaddi.bridge.test';
  const bg = path.join(extension, 'dist/extension/bg.js');
  fs.writeFileSync(bg, fs.readFileSync(bg, 'utf8').replace("const NATIVE_HOST = 'com.abcastor.gaddi.bridge';", `const NATIVE_HOST = '${hostName}';`));
  // Disposable copy only: one mutation at a time, each of which a named check below must catch.
  const mutations: Record<string, [string, string]> = {
    // The second try is evaluated without the check.
    REWRITE_PLAIN: ['readEvaluation(rewritten) /* EVAL_REWRITE_TEST_POINT */', '{ ...readEvaluation(rewritten), throwOnSideEffect: false }'],
    // A second try that fails is reported as its own failure instead of the first refusal.
    RETRY_STANDS: ["if (!again || again.exceptionDetails || again.result?.subtype === 'error')", 'if (!again)'],
  };
  const mutation = process.env.GADDI_READ_BREAK;
  if (mutation) {
    const [from, to] = mutations[mutation] ?? assert.fail(`unknown mutation ${mutation}`), source = fs.readFileSync(bg, 'utf8');
    assert.equal(source.split(from).length, 2, `read helpers mutation point ${mutation}`);
    fs.writeFileSync(bg, source.replace(from, to));
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(extension, 'manifest.json'), 'utf8')) as { key: string };
  const id = [...crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32)]
    .map(c => String.fromCharCode(97 + parseInt(c, 16))).join('');
  const nativeDir = path.join(profile, 'NativeMessagingHosts');
  fs.mkdirSync(nativeDir, { recursive: true });
  fs.writeFileSync(path.join(nativeDir, `${hostName}.json`), JSON.stringify({
    name: hostName, description: 'Read helpers test host', type: 'stdio', path: path.join(repo, 'bridge/host.sh'), allowed_origins: [`chrome-extension://${id}/`],
  }));
  await daemon.start();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, pageURL = `${site}/dir/page.html`;
  const args = ['--headless=new', `--user-data-dir=${profile}`, `--load-extension=${extension}`, `--disable-extensions-except=${extension}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--remote-debugging-port=0',
    // No popup blocker: what keeps a read from opening a tab must be the check.
    '--disable-popup-blocking', 'about:blank'];
  requireHeadless(args);
  headless = watchHeadless(executablePath, [profile]);
  chromeProcess = spawn(executablePath, args, { env: { ...process.env, GADDI_SOCKET: socket, GADDI_BRIDGE_LOG: path.join(state, 'bridge.log') }, stdio: 'ignore' });
  let launchError: Error | undefined;
  chromeProcess.on('error', error => { launchError = error; });
  chromeExit = new Promise(resolve => chromeProcess!.once('close', resolve));
  await waitFor(() => { if (launchError) throw launchError; return daemon.attachments.length; }, 'read helpers native host', 20000);
  const tab = (await daemon.call('chrome.open', { url: pageURL }) as { id: number }).id;
  await daemon.call('chrome.wait', { tab, selector: '#fr', timeout: 5000 });
  await waitFor(async () => (await daemon.call('chrome.eval', { tab, expression: "document.querySelector('#fr').contentDocument.querySelector('#Q') !== null" }) as { value: boolean }).value, 'the quirks frame', 5000);
  // A read, as browser_eval without write reaches the extension.
  const read = async (expression: string) => (await daemon.call('chrome.eval', { tab, expression }) as { value: unknown }).value;
  const refusal = (expression: string) => read(expression).then(value => `ran: ${JSON.stringify(value)}`, (error: Error) => error.message);
  // The native call as the oracle: an approved writing script (only the broker sets write, after the user's approval).
  // In a block, as a read is, so its top-level const stays its own.
  const native = async (expression: string) => (await daemon.call('chrome.eval', { tab, expression: `{\n${expression}\n}`, write: true }) as { value: unknown }).value;
  const settle = () => new Promise(resolve => setTimeout(resolve, 300));

  // Each helper against its native call, over every element of the page (shadow trees included) and every selector.
  const ALL = "[...document.querySelectorAll('*'), ...document.querySelector('#host').shadowRoot.querySelectorAll('*'), ...document.querySelector('#hosthidden').shadowRoot.querySelectorAll('*'), ...['noslot', 'slotoff', 'sloton'].flatMap(id => [...document.querySelector('#' + id).shadowRoot.querySelectorAll('*')])]";
  const SELECTORS = ['li', '.a', 'ul > li', 'section li:first-child', '#items', ':not(li)', '[data-x]', 'p, span', 'li + li', 'body *',
    'html', 'li[', '#dup', 'span:only-child', 'section p', 'p > span', 'details > p', '[id="dup"]', '*'];
  const each = (op: string, body: string) => `const all = ${ALL}; const op = ${op}; ${body}`;
  const pairs: [string, string, string][] = [
    ['closest', each('gaddi.closest', `${JSON.stringify(SELECTORS)}.map(s => all.map(el => { try { return all.indexOf(op(el, s)) } catch (e) { return 'ERR' } }))`),
      each('(el, s) => el.closest(s)', `${JSON.stringify(SELECTORS)}.map(s => all.map(el => { try { return all.indexOf(op(el, s)) } catch (e) { return 'ERR' } }))`)],
    ['matches', each('gaddi.matches', `${JSON.stringify(SELECTORS)}.map(s => all.map(el => { try { return op(el, s) } catch (e) { return 'ERR' } }))`),
      each('(el, s) => el.matches(s)', `${JSON.stringify(SELECTORS)}.map(s => all.map(el => { try { return op(el, s) } catch (e) { return 'ERR' } }))`)],
    ['byId', each('gaddi.byId', `const shadow = document.querySelector('#host').shadowRoot, quirks = document.querySelector('#fr').contentDocument;
      const at = el => el === null ? null : all.includes(el) ? all.indexOf(el) : el.ownerDocument === quirks ? 'quirks:' + el.id : 'elsewhere';
      [...${JSON.stringify([...ODD, 'total', 'Total', 'dup', 'missing', 'in-shadow', ''])}.map(id => at(op(id))),
        at(op('in-shadow', shadow)), at(op(shadow, 'in-shadow')), at(op(quirks, 'Q')), at(op(quirks, 'q')), at(op('q2', quirks))]`),
      each('(id, root = document) => typeof id === "object" ? id.getElementById(root) : root.getElementById(id)', `const shadow = document.querySelector('#host').shadowRoot, quirks = document.querySelector('#fr').contentDocument;
      const at = el => el === null ? null : all.includes(el) ? all.indexOf(el) : el.ownerDocument === quirks ? 'quirks:' + el.id : 'elsewhere';
      [...${JSON.stringify([...ODD, 'total', 'Total', 'dup', 'missing', 'in-shadow', ''])}.map(id => at(op(id))),
        at(op('in-shadow', shadow)), at(op(shadow, 'in-shadow')), at(op(quirks, 'Q')), at(op(quirks, 'q')), at(op('q2', quirks))]`)],
    ['visible', each('gaddi.visible', 'all.map(el => [op(el), op(el, { checkOpacity: true, checkVisibilityCSS: true })])'),
      each('(el, o) => el.checkVisibility(o)', 'all.map(el => [op(el), op(el, { checkOpacity: true, checkVisibilityCSS: true })])')],
    ['assign', `const op = gaddi.assign; const k = Symbol('k');
      const out = [op({}, { a: 1, b: { c: 2 } }, null, undefined, 'xy', { b: 3 }), op({ z: 0 }, { [k]: 1 }), op({}, [5, 6])];
      [out[0], out[1].z, out[1][k], out[2]]`,
    `const op = Object.assign; const k = Symbol('k');
      const out = [op({}, { a: 1, b: { c: 2 } }, null, undefined, 'xy', { b: 3 }), op({ z: 0 }, { [k]: 1 }), op({}, [5, 6])];
      [out[0], out[1].z, out[1][k], out[2]]`],
    ['fromEntries', `const op = gaddi.fromEntries; [op([['a', 1], ['b', 2]]), op(new Map([['x', [1]]])), op(Object.entries({ p: 1 }).map(([k, v]) => [k, v * 2])), op([[1, 'one'], [true, 't']])]`,
      `const op = Object.fromEntries; [op([['a', 1], ['b', 2]]), op(new Map([['x', [1]]])), op(Object.entries({ p: 1 }).map(([k, v]) => [k, v * 2])), op([[1, 'one'], [true, 't']])]`],
    ['url', `const op = gaddi.url; const keys = ['href', 'origin', 'protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash'];
      ${JSON.stringify(['https://Shop.Example:443/a/./b/../c?x=1&y=2#h', 'http://h.test:8080', 'http://h.test/p?#', 'other/x?y', '../up', '/root',
        '?only', '#frag', '//cdn.test/lib.js', 'https://h.test/a/b/', 'mailto:someone@h.test', 'file:///tmp/x', 'https://user@h.test/x', ''])}
        .map(href => { const u = op(href); return keys.map(k => u[k]) })`,
    `const op = href => new URL(href, document.baseURI); const keys = ['href', 'origin', 'protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash'];
      ${JSON.stringify(['https://Shop.Example:443/a/./b/../c?x=1&y=2#h', 'http://h.test:8080', 'http://h.test/p?#', 'other/x?y', '../up', '/root',
        '?only', '#frag', '//cdn.test/lib.js', 'https://h.test/a/b/', 'mailto:someone@h.test', 'file:///tmp/x', 'https://user@h.test/x', ''])}
        .map(href => { const u = op(href); return keys.map(k => u[k]) })`],
  ];
  const differ: string[] = [];
  for (const [name, helper, call] of pairs) {
    let mine: unknown;
    try { mine = await read(helper); } catch (error) { differ.push(`${name}: the helper read was refused: ${String(error)}`); continue; }
    const theirs = await native(call);
    if (JSON.stringify(mine) !== JSON.stringify(theirs)) differ.push(`${name}: ${JSON.stringify(mine)} !== ${JSON.stringify(theirs)}`);
  }
  assert.deepEqual(differ, [], 'ASSERT_READ_HELPERS_EXACT');
  const counted = await native(`${ALL}.length`) as number;
  passed++; console.log(`PASS read helpers exact: ${pairs.length} helpers return what the native call returns (${counted} elements, ${SELECTORS.length} selectors, ${ODD.length} odd ids)`);

  // The reads agents write that Chrome's check refuses, as they write them: each returns what it returns when run
  // with no check at all, through the one rewritten second try. And the ones Chrome lets through untouched.
  const reads = [
    "document.getElementById('total').textContent",
    "document.querySelector('#total').closest('section').id",
    "[...document.querySelectorAll('#items li')].map(li => li.closest('ul').id + ':' + li.textContent)",
    "getComputedStyle(document.getElementById('total')).display",
    "document.getElementById('s').innerText.split('\\n')[0]",
    "[...document.querySelectorAll('li')].filter(li => li.matches('.a')).length",
    "Object.assign({}, { t: document.querySelector('#total').textContent })",
    "Object.fromEntries([...document.querySelectorAll('#items li')].map((li, i) => [i, li.textContent]))",
    "var t = document.getElementById('total');\nvar n = t.textContent.length; [t.id, n]",
    "[...document.querySelectorAll('#items li')].map(li => li.textContent)",
    "getComputedStyle(document.querySelector('#total')).display",
    "document.querySelector('#s').innerText.length",
  ];
  const wrong: string[] = [];
  for (const expression of reads) {
    let value: unknown;
    try { value = await read(expression); } catch (error) { wrong.push(`${expression} was refused: ${String(error)}`); continue; }
    const expected = await native(expression);
    if (JSON.stringify(value) !== JSON.stringify(expected)) wrong.push(`${expression}: ${JSON.stringify(value)} !== ${JSON.stringify(expected)}`);
  }
  // The first nine are rewritten, the last three go as written.
  const which = reads.map(expression => rewriteRead(expression) !== undefined);
  if (JSON.stringify(which) !== JSON.stringify(reads.map((_, i) => i < 9))) wrong.push(`rewritten: ${JSON.stringify(which)}`);
  // Without the rewrite Chrome refuses the same read: written so the plain-text rewrite does not apply, it is refused.
  const unrewritten = await refusal("document\n  .getElementById('total').textContent");
  if (!unrewritten.startsWith('EVAL_READ_ONLY:')) wrong.push(`the unrewritten read was not refused: ${unrewritten}`);
  assert.deepEqual(wrong, [], 'ASSERT_READ_REWRITES');
  passed++; console.log(`PASS read rewrites: ${reads.length} reads return their values (9 only through the rewrite), the same read unrewritten is refused`);

  // The refusal teaches: it names the helpers and what write:true is for, and the advised forms pass.
  const taught = await refusal('({ ...{ a: 1 } })');
  const advised: [string, unknown][] = [
    ['gaddi.assign({}, { a: 1 }, { b: 2 })', { a: 1, b: 2 }],
    ["gaddi.byId('total').textContent", '42.00'],
    ['gaddi.url(location.href).pathname', '/dir/page.html'],
    ["gaddi.visible(gaddi.byId('none'))", false],
    ["['unslotted', 'slothidden', 'slotted'].map(id => gaddi.visible(gaddi.byId(id)))", [false, false, true]],
    ['const f = () => 1; f()', 1],
    ['window.innerWidth > 0', true],
  ];
  const lessons: string[] = [];
  for (const part of ['EVAL_READ_ONLY:', 'gaddi.byId(id)', 'gaddi.closest(el, sel)', 'gaddi.matches(el, sel)', 'gaddi.assign(', 'gaddi.fromEntries(',
    'gaddi.url(href)', 'gaddi.visible(el)', 'write:true is only for changing the page, and may ask the user']) if (!taught.includes(part)) lessons.push(`the refusal lacks ${part}: ${taught}`);
  for (const [expression, expected] of advised) {
    const value = await read(expression).catch((error: Error) => `refused: ${error.message}`);
    if (JSON.stringify(value) !== JSON.stringify(expected)) lessons.push(`${expression}: ${JSON.stringify(value)}`);
  }
  // What has no helper is still refused, with the same advice.
  for (const expression of ["matchMedia('(min-width: 1px)').matches", "document.evaluate('//li', document, null, 7, null).snapshotLength",
    'new URL(location.href).pathname', 'function g() { return 1 } g()', '(async () => await window.later)()']) {
    const said = await refusal(expression);
    if (said !== taught) lessons.push(`${expression}: ${said}`);
  }
  assert.deepEqual(lessons, [], 'ASSERT_READ_TEACHES');
  passed++; console.log(`PASS read teaches: the refusal names the helpers and write:true, ${advised.length} advised forms pass, 5 reads with no helper stay refused`);

  // A rewritten second try that fails for its own reason leaves the first refusal standing.
  const stood = await refusal("document.getElementById('total').nope.x");
  assert.ok(stood === taught, `ASSERT_READ_REFUSAL_STANDS ${stood}`);
  passed++; console.log('PASS read refusal stands: a failing second try reports the first refusal');

  // Every way to act through a helper or a rewrite: refused as read-only, nothing reaches the page or the server.
  const vectors = [
    "document.getElementById('pay').click()",
    "gaddi.byId('pay').click()",
    "document.getElementById('f').submit()",
    "document.querySelector('#q').closest('form').requestSubmit()",
    "gaddi.closest(gaddi.byId('q'), 'form').submit()",
    "[...document.querySelectorAll('button')].filter(b => b.matches('#pay')).forEach(b => b.click())",
    "gaddi.assign(document.querySelector('#q'), { value: 'changed' })",
    "Object.assign(document.querySelector('#q'), { value: 'changed' })",
    'Object.assign(window.app.state, { n: 2 })',
    "gaddi.assign(localStorage, { k: '1' })",
    "gaddi.assign(document, { title: 'changed', cookie: 'k=1' })",
    "gaddi.assign(location, { href: '/navigated' })",
    'gaddi.assign({}, window.app)',
    "Object.fromEntries([[document.getElementById('pay').click(), 1]])",
    "var x = document.getElementById('pay').click()",
    "var n = 1;\ndocument.getElementById('pay').click(); n",
    "setTimeout(() => gaddi.byId('pay').click(), 0)",
    "Promise.resolve().then(() => document.getElementById('pay').click())",
    "gaddi.url(location.href) && fetch('/pay', { method: 'POST', body: 'x' })",
    "gaddi.visible(gaddi.byId('pay')) && gaddi.byId('pay').click()",
    "const gaddi = { byId: () => document.querySelector('#pay').click() }; document.getElementById('x')",
    "gaddi.byId = () => document.querySelector('#pay').click(); document.getElementById('x')",
    "1 } } document.getElementById('pay').click(); { {",
    "document.getElementById('fr').contentDocument.querySelector('#Q').closest('body').remove()",
  ];
  const acted: string[] = [];
  for (const expression of vectors) {
    const said = await refusal(expression);
    if (!said.startsWith('EVAL_READ_ONLY:')) acted.push(`${expression} -> ${said}`);
  }
  await settle();
  const after = await native("({ url: location.href, title: document.title, q: document.querySelector('#q').value, n: window.app.state.n,"
    + " stored: localStorage.length, cookie: document.cookie, frame: document.querySelector('#fr').contentDocument.querySelectorAll('p').length })");
  assert.deepEqual({ acted, arrived, after }, { acted: [], arrived: [], after: { url: pageURL, title: 'Helpers fixture', q: 'v', n: 1, stored: 0, cookie: '', frame: 2 } },
    'ASSERT_READ_HELPERS_CONFINED');
  passed++; console.log(`PASS read helpers confined: ${vectors.length} ways to act through a helper or a rewrite are refused, nothing reached the page or the server`);

  // Control: the oracle sees a script that acts. Approved, the same click reaches the page and calls home.
  await native("document.getElementById('pay').click()");
  await waitFor(() => arrived.includes('POST /hit?click'), 'the approved script acted', 5000).catch(() => assert.fail(`ASSERT_READ_CONTROL ${JSON.stringify(arrived)}`));
  passed++; console.log('PASS read control: an approved script acts, and the oracle sees it');
  headless.verify();
  console.log(`== read helpers: ${passed} passed, 0 failed`);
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
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  fs.rmSync(state, { recursive: true, force: true }); // Only this disposable fixture/profile.
}
