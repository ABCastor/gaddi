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

// LEAVE-QUIET against real pages: when Gaddi closes a tab, navigates it or goes back, no page may raise Chrome's
// "Leave site?" dialog, however it asks: the onbeforeunload handler, a bubble listener, a capture listener registered
// first, a cross-origin child frame, a same-origin srcdoc child. Real extension and native host, disposable headless
// Chrome. The oracle is a second DevTools client on each page: Chrome tells it about every beforeunload dialog
// (Page.javascriptDialogOpening), whoever caused it. It never answers one until the action under test has returned,
// so a dialog cannot hide behind the oracle. A control proves each fixture really asks when an ordinary navigation
// leaves it, so a silent oracle means a quiet page, not a broken fixture.
const repo = path.resolve(import.meta.dirname, '../..');
fs.mkdirSync(path.join(repo, 'tests/.state-bridge'), { recursive: true });
const state = fs.mkdtempSync(path.join(repo, 'tests/.state-bridge/leave-'));
const profile = path.join(state, 'profile'), extension = path.join(state, 'extension');
const socket = path.join(os.tmpdir(), `gaddi-leave-${process.pid}.sock`);
const daemon = new FakeDaemon(socket);
let chromeProcess: ReturnType<typeof spawn> | undefined, chromeExit: Promise<unknown> | undefined;
let guard: ReturnType<typeof watchHeadless> | undefined, passed = 0;
const page = (title: string, head: string, body = '') =>
  `<!doctype html><html><head><title>${title}</title><script>${head}</script></head><body style="margin:0">${body}<div style="height:400px">${title}</div></body></html>`;
const ASK = "e => { e.preventDefault(); e.returnValue = 'stay'; }";
let crossOrigin = '';
const FIXTURES: Record<string, () => string> = {
  // (a) the handler attribute, returning a value.
  inline: () => page('inline', "window.onbeforeunload = () => 'stay';"),
  // (b) a bubble listener that cancels the event and sets returnValue.
  listener: () => page('listener', `addEventListener('beforeunload', ${ASK});`),
  // (c) a capture listener registered before any script of Gaddi's could run.
  capture: () => page('capture', `addEventListener('beforeunload', ${ASK}, true);`),
  // (d) only a cross-origin child frame asks (an out-of-process frame).
  frame: () => page('frame', '', `<iframe id="child" src="${crossOrigin}/child.html" style="position:absolute;left:0;top:0;width:300px;height:200px;border:0"></iframe>`),
  // (e) only a same-origin srcdoc child asks.
  srcdoc: () => page('srcdoc', '', `<iframe id="child" srcdoc="<body style='height:300px'><script>addEventListener('beforeunload', ${ASK.replaceAll("'", '&quot;')}, true); onbeforeunload = () => 1;</script>srcdoc</body>" style="position:absolute;left:0;top:0;width:300px;height:200px;border:0"></iframe>`),
};
// A page that kept its own copy of preventDefault before Gaddi arrived defeats the in-page layer by design; the
// debugger answer (goto, back) and the discard (close) must still finish the action.
const CACHED = page('cached', "const keep = Event.prototype.preventDefault; addEventListener('beforeunload', e => keep.call(e), true);");
const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const name = url.pathname.slice(1).replace(/\.html$/, '');
  const html = FIXTURES[name]?.() ?? (name === 'cached' ? CACHED : name === 'child' ? page('child', `addEventListener('beforeunload', ${ASK});`)
    : name === 'cachedchild' ? CACHED
    : name === 'cachedframe' ? page('cachedframe', '', `<iframe id="child" src="${crossOrigin}/cachedchild.html" style="position:absolute;left:0;top:0;width:300px;height:200px;border:0"></iframe>`)
    : name === 'start' || name === 'next' ? page(name, '') : undefined);
  if (html === undefined) { res.writeHead(404); res.end(); return; }
  res.setHeader('Content-Type', 'text/html'); res.end(html);
});

// A minimal DevTools client over the browser endpoint: one flat session per page.
class Oracle {
  private ws!: WebSocket; private seq = 0;
  private pending = new Map<number, { yes: (value: Record<string, unknown>) => void; no: (error: Error) => void }>();
  dialogs: { sessionId: string; type: string; url: string }[] = [];
  /** Out-of-process child frames, by the page session that reported them. */
  children = new Map<string, string[]>();
  /** Pages watched without the Page domain: Chrome treats their dialogs as it does with no DevTools client at all. */
  quiet = new Set<string>();
  async connect(portFile: string) {
    const [port, wsPath] = (await waitFor(() => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').trim(), 'DevToolsActivePort')).split('\n');
    this.ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
    await new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = message => {
      const data = JSON.parse(String(message.data));
      if (data.id) {
        const waiter = this.pending.get(data.id); this.pending.delete(data.id);
        if (data.error) waiter?.no(new Error(`${data.error.message}`)); else waiter?.yes(data.result);
      } else if (data.method === 'Page.javascriptDialogOpening') this.dialogs.push({ sessionId: data.sessionId, type: data.params.type, url: data.params.url });
      // A cross-origin child runs in its own process: Chrome reports it, and its dialog, on a session of its own.
      else if (data.method === 'Target.attachedToTarget' && data.params.targetInfo.type === 'iframe') {
        const child = data.params.sessionId as string, parent = data.sessionId as string;
        this.children.set(parent, [...this.children.get(parent) ?? [], child]);
        if (!this.quiet.has(parent)) void this.send('Page.enable', {}, child).catch(() => {});
        void this.send('Runtime.runIfWaitingForDebugger', {}, child).catch(() => {});
      }
    };
  }
  send(method: string, params: object = {}, sessionId?: string, timeout = 10000) {
    return new Promise<Record<string, unknown>>((yes, no) => {
      const id = ++this.seq;
      const timer = setTimeout(() => { this.pending.delete(id); no(new Error(`DevTools ${method} timed out`)); }, timeout);
      this.pending.set(id, { yes: value => { clearTimeout(timer); yes(value); }, no: error => { clearTimeout(timer); no(error); } });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  /** Attach to the page whose URL carries `marker`, and give it (and its child frame) a user gesture. */
  async watch(marker: string, child = false, observe = true) {
    const target = await waitFor(async () => ((await this.send('Target.getTargets')).targetInfos as { targetId: string; type: string; url: string }[])
      .find(info => info.type === 'page' && info.url.includes(marker)), `target ${marker}`);
    const { sessionId } = await this.send('Target.attachToTarget', { targetId: target.targetId, flatten: true }) as { sessionId: string };
    if (observe) await this.send('Page.enable', {}, sessionId);
    else this.quiet.add(sessionId);
    await this.send('Runtime.enable', {}, sessionId);
    await this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
    // A trusted click is the gesture Chrome requires before a page may ask; Gaddi's own clicks give the same.
    const click = async (x: number, y: number, session = sessionId) => {
      for (const type of ['mousePressed', 'mouseReleased']) await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, session);
    };
    const evaluate = async (expression: string) => ((await this.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId)).result as { value: unknown }).value;
    await waitFor(async () => { await click(150, 350); return evaluate('navigator.userActivation.hasBeenActive'); }, 'page activated', 5000);
    if (child) {
      // Give the child its own gesture: wait until it has loaded, then click inside it until Chrome counts it.
      await waitFor(() => evaluate("document.querySelector('#child').contentWindow && new Promise(resolve => { const frame = document.querySelector('#child'); "
        + "try { if (frame.contentDocument?.readyState === 'complete') resolve(true); } catch {} frame.addEventListener('load', () => resolve(true)); setTimeout(() => resolve(false), 300); })"), 'child frame loaded');
      const activated = async () => {
        for (const session of this.children.get(sessionId) ?? []) {
          const value = await this.send('Runtime.evaluate', { expression: 'navigator.userActivation.hasBeenActive', returnByValue: true }, session, 1000).catch(() => undefined);
          if ((value?.result as { value?: boolean } | undefined)?.value === true) return true;
        }
        try { if (await evaluate("document.querySelector('#child').contentWindow.navigator.userActivation.hasBeenActive")) return true; } catch { /* Cross-origin. */ }
        return false;
      };
      let round = 0;
      await waitFor(async () => {
        // A background tab may not hit-test into an out-of-process child; then the child's own session takes the click.
        if (round++ % 2) for (const session of this.children.get(sessionId) ?? []) await click(20, 20, session).catch(() => {});
        else await click(150, 100);
        return activated();
      }, 'child frame activated', 5000);
    }
    await new Promise(resolve => setTimeout(resolve, 150));
    return { sessionId, targetId: target.targetId };
  }
  /** Answer every dialog the action left behind, so a failing case cannot hang the next one. */
  async release(from: number) {
    for (const dialog of this.dialogs.slice(from)) await this.send('Page.handleJavaScriptDialog', { accept: true }, dialog.sessionId, 2000).catch(() => {});
  }
  close() { this.ws?.close(); }
}
const oracle = new Oracle();
try {
  const bin = path.join(os.homedir(), 'Library/Application Support/Gaddi/bin');
  const candidates = fs.existsSync(bin) ? fs.readdirSync(bin, { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing')).sort() : [];
  const executablePath = process.env.GADDI_CHROME || (candidates.length ? path.join(bin, candidates.at(-1)!) : '');
  if (!executablePath) { console.log('SKIP leave quiet: Chrome for Testing is not installed under Gaddi/bin'); process.exit(77); }
  assert.ok(fs.realpathSync(executablePath).startsWith(fs.realpathSync(bin) + path.sep));
  assert.match(executablePath, /Google Chrome for Testing\.app\/Contents\/MacOS\/Google Chrome for Testing$/);
  fs.cpSync(path.join(repo, 'extension'), extension, { recursive: true });
  const hostName = 'com.abcastor.gaddi.bridge.test';
  const bg = path.join(extension, 'dist/extension/bg.js');
  let source = fs.readFileSync(bg, 'utf8').replace("const NATIVE_HOST = 'com.abcastor.gaddi.bridge';", `const NATIVE_HOST = '${hostName}';`);
  // Disposable copy only. QUIET: the in-page layer expires at once. ISOLATED: it runs where an earlier attempt ran it,
  // in the extension's own world, which cannot reach the page's listeners. Both must bring the dialog back. PROBE: the
  // close probe never reports a held page, so the one the in-page layer cannot cover must ask.
  const mutation = process.env.GADDI_LEAVE_BREAK, point = "world: 'MAIN', func: quietLeave, args: [key, LEAVE_QUIET_MS, probe] /* LEAVE_QUIET_TEST_POINT */";
  if (mutation) {
    assert.equal(source.split(point).length, 2, 'leave quiet mutation point');
    source = source.replace(point, mutation === 'QUIET' ? "world: 'MAIN', func: quietLeave, args: [key, 0, probe]"
      : mutation === 'ISOLATED' ? "world: 'ISOLATED', func: quietLeave, args: [key, LEAVE_QUIET_MS, probe]"
      : mutation === 'PROBE' ? "world: 'MAIN', func: quietLeave, args: [key, LEAVE_QUIET_MS, false]" : assert.fail(`unknown mutation ${mutation}`));
  }
  fs.writeFileSync(bg, source);
  const manifest = JSON.parse(fs.readFileSync(path.join(extension, 'manifest.json'), 'utf8')) as { key: string };
  const id = [...crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32)]
    .map(c => String.fromCharCode(97 + parseInt(c, 16))).join('');
  const nativeDir = path.join(profile, 'NativeMessagingHosts');
  fs.mkdirSync(nativeDir, { recursive: true });
  fs.writeFileSync(path.join(nativeDir, `${hostName}.json`), JSON.stringify({
    name: hostName, description: 'Leave quiet test host', type: 'stdio', path: path.join(repo, 'bridge/host.sh'), allowed_origins: [`chrome-extension://${id}/`],
  }));
  await daemon.start();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port, site = `http://127.0.0.1:${port}`;
  crossOrigin = `http://localhost:${port}`;
  const args = ['--headless=new', `--user-data-dir=${profile}`, `--load-extension=${extension}`, `--disable-extensions-except=${extension}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--remote-debugging-port=0', 'about:blank'];
  requireHeadless(args);
  guard = watchHeadless(executablePath, [profile]);
  chromeProcess = spawn(executablePath, args, { env: { ...process.env, GADDI_SOCKET: socket, GADDI_BRIDGE_LOG: path.join(state, 'bridge.log') }, stdio: 'ignore' });
  let launchError: Error | undefined;
  chromeProcess.on('error', error => { launchError = error; });
  chromeExit = new Promise(resolve => chromeProcess!.once('close', resolve));
  await waitFor(() => { if (launchError) throw launchError; return daemon.attachments.length; }, 'leave quiet native host', 20000);
  await oracle.connect(path.join(profile, 'DevToolsActivePort'));
  let serial = 0;
  const open = async (name: string) => {
    const marker = `n=${++serial}`, url = `${site}/${name}.html?${marker}`;
    const tab = (await daemon.call('chrome.open', { url }) as { id: number }).id;
    return { tab, url, marker };
  };
  const exists = async (tab: number) => (await daemon.call('chrome.tabs') as { tabs: { id: number }[] }).tabs.some(info => info.id === tab);
  const timed = async <T>(work: Promise<T>, ms: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([work, new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error(`still waiting after ${ms} ms`)), ms); })]); }
    finally { clearTimeout(timer); }
  };

  // Control: every fixture asks when something other than Gaddi leaves it. Without this the silence below would prove nothing.
  for (const name of [...Object.keys(FIXTURES), 'cached']) {
    const { marker } = await open(name);
    const { sessionId } = await oracle.watch(marker, name === 'frame' || name === 'srcdoc');
    const before = oracle.dialogs.length;
    const leaving = oracle.send('Page.navigate', { url: `${site}/next.html` }, sessionId).catch(() => undefined);
    await waitFor(() => oracle.dialogs.length > before, `${name} control dialog`, 5000)
      .catch(() => assert.fail(`ASSERT_LEAVE_FIXTURE_ASKS: the ${name} fixture never asked to stay, so it cannot test anything`));
    assert.equal(oracle.dialogs.at(-1)!.type, 'beforeunload', 'ASSERT_LEAVE_FIXTURE_ASKS');
    await oracle.release(before); await leaving;
  }
  passed++; console.log(`PASS leave control: all ${Object.keys(FIXTURES).length + 1} fixtures raise "Leave site?" when an ordinary navigation leaves them`);

  // Gaddi's three ways of leaving a page, against every fixture: no dialog, and the action completes.
  const results: string[] = [];
  for (const name of Object.keys(FIXTURES)) {
    const child = name === 'frame' || name === 'srcdoc';
    for (const action of ['close', 'goto', 'back'] as const) {
      let tab: number, marker: string;
      if (action === 'back') {
        ({ tab, marker } = await open('start'));
        marker = `n=${++serial}`;
        await daemon.call('chrome.goto', { tab, url: `${site}/${name}.html?${marker}` });
      } else ({ tab, marker } = await open(name));
      await oracle.watch(marker, child);
      const before = oracle.dialogs.length, started = Date.now();
      let outcome = '';
      try {
        if (action === 'close') {
          const closed = await timed(daemon.call('chrome.close', { tabs: [tab] }), 10000) as { closed: number[]; failed: unknown[] };
          outcome = JSON.stringify(closed.closed) === JSON.stringify([tab]) && !await exists(tab) ? 'closed' : `not closed ${JSON.stringify(closed)}`;
        } else if (action === 'goto') {
          const info = await timed(daemon.call('chrome.goto', { tab, url: `${site}/next.html` }), 10000) as { url: string };
          outcome = info.url === `${site}/next.html` ? 'navigated' : `stayed at ${info.url}`;
        } else {
          const info = await timed(daemon.call('chrome.back', { tab }), 10000) as { url: string };
          outcome = info.url.startsWith(`${site}/start.html`) ? 'went back' : `stayed at ${info.url}`;
        }
      } catch (error) { outcome = `failed: ${(error as Error).message}`; }
      const asked = oracle.dialogs.slice(before).map(dialog => dialog.type);
      await oracle.release(before);
      results.push(`${name} ${action}: ${outcome}${asked.length ? `, dialog ${asked.join('+')}` : ''} (${Date.now() - started} ms)`);
      console.log(`  ${results.at(-1)}`);
      if (action !== 'close' && await exists(tab)) await daemon.call('chrome.close', { tabs: [tab] }).catch(() => {});
    }
  }
  assert.deepEqual(results.filter(line => /dialog|failed|not closed|stayed/.test(line)), [], 'ASSERT_NO_LEAVE_DIALOG');
  passed++; console.log(`PASS leave quiet: close, goto and back complete on all ${Object.keys(FIXTURES).length} fixtures with no "Leave site?" dialog`);

  // The page gets its own protection back when Gaddi did not leave it: a same-document goto (a fragment) keeps the
  // page, and afterwards an ordinary navigation must be asked about again, by the page's original handler.
  {
    const { tab, url, marker } = await open('inline');
    const { sessionId } = await oracle.watch(marker);
    await daemon.call('chrome.goto', { tab, url: `${url}#stay` });
    const kept = await oracle.send('Runtime.evaluate', { expression: "[location.hash, String(window.onbeforeunload), Object.getOwnPropertyNames(window).filter(name => name.startsWith('__gaddiLeave')).length]", returnByValue: true }, sessionId);
    assert.deepEqual((kept.result as { value: unknown }).value, ['#stay', "() => 'stay'", 0], 'ASSERT_LEAVE_RESTORED');
    const before = oracle.dialogs.length;
    const leaving = oracle.send('Page.navigate', { url: `${site}/next.html` }, sessionId).catch(() => undefined);
    await waitFor(() => oracle.dialogs.length > before, 'restored page asks again', 5000).catch(() => assert.fail('ASSERT_LEAVE_RESTORED: the page no longer asks after Gaddi stayed'));
    await oracle.release(before); await leaving;
    await daemon.call('chrome.close', { tabs: [tab] }).catch(() => {});
  }
  passed++; console.log('PASS leave restore: a page Gaddi did not leave keeps its own "Leave site?" behaviour');

  // The page that outwits the in-page layer. Close: the probe finds it and the tab is discarded before it can ask, in
  // the background and as the active tab. Goto: the debugger Gaddi already holds answers the dialog at once.
  for (const foreground of [false, true]) {
    const marker = `n=${++serial}`;
    const tab = (await daemon.call('chrome.open', { url: `${site}/cached.html?${marker}`, foreground }) as { id: number }).id;
    await oracle.watch(marker);
    const before = oracle.dialogs.length, started = Date.now();
    const closed = await timed(daemon.call('chrome.close', { tabs: [tab] }), 8000).catch(error => ({ error: String(error) }));
    const asked = oracle.dialogs.length - before;
    await oracle.release(before);
    assert.deepEqual({ closed, asked, open: await exists(tab) }, { closed: { closed: [tab], failed: [] }, asked: 0, open: false }, 'ASSERT_LEAVE_FALLBACK_CLOSE');
    console.log(`  cached ${foreground ? 'active' : 'background'} close: closed (${Date.now() - started} ms)`);
  }
  {
    const moving = await open('cached');
    await oracle.watch(moving.marker);
    const before = oracle.dialogs.length;
    const moved = await timed(daemon.call('chrome.goto', { tab: moving.tab, url: `${site}/next.html` }), 8000).catch(error => ({ url: String(error) })) as { url: string };
    console.log(`  cached goto: ${moved.url === `${site}/next.html` ? 'navigated' : moved.url}, dialog answered by Gaddi: ${oracle.dialogs.length - before}`);
    await oracle.release(before);
    assert.equal(moved.url, `${site}/next.html`, 'ASSERT_LEAVE_FALLBACK_GOTO');
    await daemon.call('chrome.close', { tabs: [moving.tab] }).catch(() => {});
  }
  passed++; console.log('PASS leave fallback: a page that kept its own preventDefault is closed with no dialog (discard), and left (debugger answer)');

  // The close fallback, as it runs on the user's Chrome with no DevTools client watching: a cross-origin child that
  // outwits the in-page layer holds the close, the fallback ends it, and that site's other frames still take input.
  {
    const held = await open('cachedframe');
    await oracle.watch(held.marker, true, false);
    const started = Date.now();
    const closed = await timed(daemon.call('chrome.close', { tabs: [held.tab] }), 8000).catch(error => ({ error: String(error) }));
    assert.deepEqual(closed, { closed: [held.tab], failed: [] }, 'ASSERT_LEAVE_FALLBACK_FRAME');
    console.log(`  cached cross-origin child close: closed (${Date.now() - started} ms)`);
    const next = await open('frame');
    await oracle.watch(next.marker, true).catch(() => assert.fail("ASSERT_LEAVE_SITE_INPUT: after the fallback close, the child's site no longer takes input"));
    await daemon.call('chrome.close', { tabs: [next.tab] });
  }
  passed++; console.log("PASS leave fallback frame: a held cross-origin child is closed and its site keeps taking input");
  guard.verify();
  console.log(`== leave quiet: ${passed} passed, 0 failed`);
} catch (error) {
  const log = path.join(state, 'bridge.log');
  if (fs.existsSync(log)) console.log(fs.readFileSync(log, 'utf8').split('\n').slice(-20).join('\n'));
  throw error;
} finally {
  oracle.close();
  guard?.stop();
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
