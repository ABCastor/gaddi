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

// STALE-TAB against real pages: a stale close goes through only when the page would lose nothing. Real extension and
// native host, disposable headless Chrome. Each page below either holds something (it must stay) or nothing (it must go).
const repo = path.resolve(import.meta.dirname, '../..');
fs.mkdirSync(path.join(repo, 'tests/.state-bridge'), { recursive: true });
const state = fs.mkdtempSync(path.join(repo, 'tests/.state-bridge/stale-'));
const profile = path.join(state, 'profile'), extension = path.join(state, 'extension');
const socket = path.join(os.tmpdir(), `gaddi-stale-${process.pid}.sock`);
const daemon = new FakeDaemon(socket, { window: 'own', show: 'attention' });
let crossOrigin = '';
const KEEP: Record<string, () => string> = {
  typed: () => `<input id="f"><script>f.value = 'Emanuele'</script>`,
  // React keeps the attribute in step with what was typed, so value equals defaultValue.
  react: () => `<input id="f"><script>f.value = 'typed'; f.setAttribute('value', 'typed')</script>`,
  textarea: () => `<textarea id="f"></textarea><script>f.value = 'a cover letter'</script>`,
  editable: () => `<div contenteditable="true"><p>a draft</p></div>`,
  checkbox: () => `<input type="checkbox" id="f"><script>f.checked = true</script>`,
  select: () => `<select id="f"><option>Choose</option><option>Italy</option></select><script>f.selectedIndex = 1</script>`,
  file: () => `<input type="file" id="f"><script>const d = new DataTransfer(); d.items.add(new File(['x'], 'cv.pdf')); f.files = d.files</script>`,
  earlierstep: () => `<div style="display:none"><input id="f"></div><p>Step 2</p><script>f.value = 'step one answer'</script>`,
  openshadow: () => `<div id="h"></div><script>h.attachShadow({mode:'open'}).innerHTML = '<input>'; h.shadowRoot.firstChild.value = 'x'</script>`,
  closedshadow: () => `<div id="h"></div><script>const s = h.attachShadow({mode:'closed'}); s.innerHTML = '<input>'; s.firstChild.value = 'x'</script>`,
  frame: () => `<iframe src="${crossOrigin}/typed.html"></iframe>`,
  asks: () => `<script>addEventListener('beforeunload', e => e.preventDefault())</script>`,
  asksvalue: () => `<script>onbeforeunload = e => { e.returnValue = 'stay' }</script>`,
};
const GO: Record<string, () => string> = {
  article: () => `<h1>Read</h1><p>Nothing to lose</p>`,
  emptyform: () => `<form><input><textarea>\n</textarea><select><option>Choose</option><option>Italy</option></select><input type="checkbox"></form>`,
  // A chat page after its message was sent: an empty composer, a filled search box, hidden page state.
  composer: () => `<div contenteditable="true"><p><br></p></div><input type="search" value="old query"><input type="hidden" value="token"><textarea style="display:none">state</textarea>`,
  readonly: () => `<input readonly value="share link"><input disabled value="x"><input type="checkbox" checked>`,
};
const pages = { ...KEEP, ...GO };
const server = http.createServer((req, res) => {
  const html = pages[new URL(req.url ?? '/', 'http://x').pathname.slice(1).replace(/\.html$/, '')]?.();
  if (html === undefined) { res.writeHead(404); res.end(); return; }
  res.setHeader('Content-Type', 'text/html'); res.end(`<!doctype html><title>fixture</title><body>${html}</body>`);
});
let chromeProcess: ReturnType<typeof spawn> | undefined, chromeExit: Promise<unknown> | undefined;
let guard: ReturnType<typeof watchHeadless> | undefined;
try {
  const bin = path.join(os.homedir(), 'Library/Application Support/Gaddi/bin');
  const candidates = fs.existsSync(bin) ? fs.readdirSync(bin, { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing')).sort() : [];
  const executablePath = process.env.GADDI_CHROME || (candidates.length ? path.join(bin, candidates.at(-1)!) : '');
  if (!executablePath) { console.log('SKIP stale tabs: Chrome for Testing is not installed under Gaddi/bin'); process.exit(77); }
  assert.ok(fs.realpathSync(executablePath).startsWith(fs.realpathSync(bin) + path.sep));
  fs.cpSync(path.join(repo, 'extension'), extension, { recursive: true });
  const hostName = 'com.abcastor.gaddi.bridge.test', bg = path.join(extension, 'dist/extension/bg.js');
  let source = fs.readFileSync(bg, 'utf8').replace("const NATIVE_HOST = 'com.abcastor.gaddi.bridge';", `const NATIVE_HOST = '${hostName}';`);
  // Disposable copy only: FIELDS and ASKS each switch one of the two questions off.
  const broken = process.env.GADDI_STALE_BREAK;
  if (broken) {
    const point = broken === 'FIELDS' ? "!await ask('ISOLATED', enteredInput)" : broken === 'ASKS' ? "!await ask('MAIN', asksToStay)" : assert.fail('unknown mutation');
    assert.equal(source.split(point).length, 2, 'stale mutation point'); source = source.replace(point, 'false');
  }
  fs.writeFileSync(bg, source);
  const manifest = JSON.parse(fs.readFileSync(path.join(extension, 'manifest.json'), 'utf8')) as { key: string };
  const id = [...crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32)].map(c => String.fromCharCode(97 + parseInt(c, 16))).join('');
  const nativeDir = path.join(profile, 'NativeMessagingHosts');
  fs.mkdirSync(nativeDir, { recursive: true });
  fs.writeFileSync(path.join(nativeDir, `${hostName}.json`), JSON.stringify({ name: hostName, description: 'Stale tab test host', type: 'stdio',
    path: path.join(repo, 'bridge/host.sh'), allowed_origins: [`chrome-extension://${id}/`] }));
  await daemon.start();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port, site = `http://127.0.0.1:${port}`;
  crossOrigin = `http://localhost:${port}`;
  const args = ['--headless=new', `--user-data-dir=${profile}`, `--load-extension=${extension}`, `--disable-extensions-except=${extension}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', 'about:blank'];
  requireHeadless(args);
  guard = watchHeadless(executablePath, [profile]);
  chromeProcess = spawn(executablePath, args, { env: { ...process.env, GADDI_SOCKET: socket, GADDI_BRIDGE_LOG: path.join(state, 'bridge.log') }, stdio: 'ignore' });
  chromeExit = new Promise(resolve => chromeProcess!.once('close', resolve));
  await waitFor(() => daemon.attachments.length, 'stale native host', 20000);
  const wrong: string[] = [];
  for (const name of Object.keys(pages)) {
    const tab = (await daemon.call('chrome.open', { url: `${site}/${name}.html`, group: '● stale test' }) as { id: number }).id;
    if (name === 'frame') await new Promise(resolve => setTimeout(resolve, 500));
    const reply = await daemon.call('chrome.cleanup', { tabs: [tab], cleanup: 'close-stale' }) as { closed: number[]; failed: { reason: string }[] };
    const open = (await daemon.call('chrome.tabs') as { tabs: { id: number }[] }).tabs.some(info => info.id === tab);
    assert.equal(open, !reply.closed.includes(tab), `${name}: the reply says what happened`);
    if (open !== name in KEEP) wrong.push(name);
    console.log(`  ${name}: ${open ? `kept (${reply.failed[0]?.reason})` : 'closed'}`);
  }
  assert.deepEqual(wrong, [], 'ASSERT_STALE_PAGE');
  guard.verify();
  console.log(`== stale pages: ${Object.keys(pages).length} passed, 0 failed`);
} finally {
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
