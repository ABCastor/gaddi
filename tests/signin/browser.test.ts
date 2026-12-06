import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import type { Browser } from 'playwright-core';
import { chromium } from 'playwright-core';
import { runSignin, createLogin } from '../../daemon/signin.ts';
import { downloadTarget, saveDownload } from '../../daemon/downloads.ts';
import { FakeDaemon, waitFor } from '../bridge/fake-daemon.ts';
import { requireHeadless, watchHeadless } from '../bridge/background.ts';
import { writeForeignExtension } from '../bridge/foreign-frame.ts';
import { exerciseHelperBroker } from './helper-broker.ts';

// Real extension/native host and disposable Chrome; credentials come only from a fake op.
const repo = path.resolve(import.meta.dirname, '../..');
const state = fs.mkdtempSync(path.join(repo, 'tests/.state-signin-'));
const profile = path.join(state, 'profile'), extension = path.join(state, 'extension');
const socket = path.join(os.tmpdir(), `gaddi-signin-browser-${process.pid}.sock`);
const daemon = new FakeDaemon(socket);
const originalEnv = { ...process.env };
const username = `${crypto.randomUUID()}@example.test`, password = crypto.randomUUID();
const secrets = [username, password];
const noSecrets = (value: unknown) => assert.ok(secrets.every(secret => !JSON.stringify(value).includes(secret)), 'credential leaked in result');
let browser: Browser | undefined, passed = 0, submissions = 0, credentialsAccepted = false;
let signedIn = false;
// A value a page put into its own password field, which the broker never saw: eval must not return it.
const prefilled = `page-held-${crypto.randomUUID()}`;
secrets.push(prefilled);
const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/register') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      submissions++;
      const fields = JSON.parse(body) as Record<string, unknown>;
      credentialsAccepted = fields.email === username && fields.confirmEmail === username && fields.password === password && fields.privacy === true;
      body = '';
      signedIn = credentialsAccepted;
      res.writeHead(credentialsAccepted ? 204 : 400); res.end();
    });
    return;
  }
  // The details-recovery fixture's script posts JSON with fetch and moves on by itself.
  if (req.method === 'POST' && req.url === '/api/chiave/entra-password') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      submissions++;
      const fields = JSON.parse(body) as Record<string, unknown>;
      credentialsAccepted = fields.email === username && fields.pw === password;
      body = '';
      signedIn = credentialsAccepted;
      res.writeHead(credentialsAccepted ? 200 : 401, { 'Content-Type': 'application/json' }); res.end('{}');
    });
    return;
  }
  if (req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      submissions++;
      const fields = new URLSearchParams(body);
      credentialsAccepted = fields.get('username') === username && fields.get('password') === password
        && (!req.url?.includes('signup') || fields.get('confirmation') === password);
      body = '';
      signedIn = credentialsAccepted;
      // Same URL, new document: covers sites that reload on successful submission.
      res.writeHead(303, { Location: req.url! }); res.end();
    });
    return;
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (req.url?.startsWith('/download')) { res.end(`<!doctype html><title>Export fixture</title><button id="export">${req.url.includes('delete')?'Delete export':'Export ZIP'}</button><script>
    document.querySelector('button').onclick=()=>{const a=document.createElement('a');a.download='page-export.zip';a.href=URL.createObjectURL(new Blob(['fixture generated export'],{type:'application/zip'}));document.body.append(a);a.click();};
    </script>`); return; }
  if (req.url?.includes('signup') && !signedIn) { res.end(fs.readFileSync(path.join(repo,'tests/signin/fixtures/signup.html'))); return; }
  if (req.url?.startsWith('/register') && !signedIn) { res.end(fs.readFileSync(path.join(repo,'tests/signin/fixtures/register.html'))); return; }
  if (req.url?.startsWith('/fill-retry')) {
    res.end(`<!doctype html><title>Fill retry fixture</title><form id="first">
      <label>First password <input id="credential" type="password"></label></form><form id="other">
      <label>Second password <input id="other-field" type="password"></label></form>
      <button id="fallback">Focus fallback</button><button id="move">Move field</button><output>Writes: 0</output>
      <script>
      const field = document.querySelector('#credential'), mode = new URL(location.href).search;
      let failedFocuses = 0, writes = 0;
      field.addEventListener('focus', () => {
        if (mode === '?focus' && failedFocuses++ < 4) document.querySelector('#fallback').focus();
      });
      field.addEventListener('input', event => {
        document.querySelector('output').textContent = event.isTrusted ? 'Writes: ' + ++writes : 'Untrusted input';
        if (mode === '?ambiguous') field.value = '';
      });
      document.querySelector('#move').onclick = () => field.setAttribute('form', 'other');
      </script>`);
    return;
  }
  if (req.url?.startsWith('/prefilled')) { res.end(`<!doctype html><title>Prefilled</title><label>Email <input name="username" type="email" value="someone@example.test"></label>
    <label>Password <input name="password" type="password"></label><script>document.querySelector('[name=password]').value=${JSON.stringify(prefilled)};</script>`); return; }
  if (signedIn) { res.end('<!doctype html><title>Account</title><main>Signed in</main>'); return; }
  if (req.url?.includes('aura')) { res.end(fs.readFileSync(path.join(repo, 'tests/signin/fixtures/aura-login.html'))); return; }
  if (req.url?.includes('details')) { res.end(fs.readFileSync(path.join(repo, 'tests/signin/fixtures/details-recovery-login.html'))); return; }
  res.end(`<!doctype html><title>Login</title><form method="post">
    <label>Email <input name="username" type="email" autocomplete="username" ${req.url?.includes('sticky') ? '' : 'data-menu'}></label>
    <label>Password <input name="password" type="password" autocomplete="current-password" data-menu></label>
    <button type="submit">Sign in</button></form>`);
});
let chromeProcess: ReturnType<typeof spawn> | undefined;
let chromeExit: Promise<unknown> | undefined;
let guard: ReturnType<typeof watchHeadless> | undefined;
try {
  const bin = path.join(os.homedir(), 'Library/Application Support/Gaddi/bin');
  const candidates = fs.readdirSync(bin, { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing')).sort();
  const executablePath = process.env.GADDI_CHROME || path.join(bin, candidates.at(-1)!);
  assert.ok(fs.realpathSync(executablePath).startsWith(fs.realpathSync(bin) + path.sep));
  assert.match(executablePath, /Google Chrome for Testing\.app\/Contents\/MacOS\/Google Chrome for Testing$/);
  fs.cpSync(path.join(repo, 'extension'), extension, { recursive: true });
  const hostName = 'com.abcastor.gaddi.bridge.test';
  const bg = path.join(extension, 'dist/extension/bg.js');
  let source = fs.readFileSync(bg, 'utf8').replace("const NATIVE_HOST = 'com.abcastor.gaddi.bridge';", `const NATIVE_HOST = '${hostName}';`);
  if (process.env.GADDI_SIGNIN_BREAK_LANDED === '1') {
    const marker = "action !== 'signinType' || !isForeignFrameError(error)";
    assert.ok(source.includes(marker), 'sign-in recovery mutation point');
    source = source.replace(marker, 'true');
  }
  fs.writeFileSync(bg, source);
  // Disposable copy only: one sign-up guarantee removed, so the Ombudsman-shaped journey must go red.
  const contentMutation = process.env.GADDI_SIGNIN_BREAK_CONTENT;
  if (contentMutation) {
    const content = path.join(extension, 'dist/extension/content.js');
    const markers: Record<string, [string, string]> = {
      CONFIRM: ['return (confirmationFound ??= { el: findUsernameConfirmation() }).el;', 'return undefined;'],
      CAPTCHA: ["!el.closest('.grecaptcha-badge') && ", ''],
    };
    assert.ok(contentMutation in markers, 'known sign-up content mutation');
    const [marker, replacement] = markers[contentMutation];
    const original = fs.readFileSync(content, 'utf8');
    assert.equal(original.split(marker).length, 2, 'sign-up content mutation point');
    fs.writeFileSync(content, original.replace(marker, replacement));
  }
  const auraMutation = process.env.GADDI_SIGNIN_BREAK_AURA;
  if (auraMutation) {
    const content = path.join(extension, 'dist/extension/content.js');
    const markers: Record<string, [string, string]> = {
      NAME: ['/* SIGNIN_ACCESSIBLE_NAME_TEST_POINT */', 'return;'],
      FORM: ['/* SIGNIN_NO_FORM_TEST_POINT */', "throw new Error('Sign-in refused');"],
    };
    assert.ok(auraMutation in markers, 'known component sign-in mutation');
    const [marker, replacement] = markers[auraMutation];
    const original = fs.readFileSync(content, 'utf8');
    assert.equal(original.split(marker).length, 2, 'component sign-in mutation point');
    fs.writeFileSync(content, original.replace(marker, replacement));
  }
  // Disposable copy only: a field Chrome lays out but does not show (a closed <details>) counts as a login field again,
  // so the recovery form's email box makes the real login form ambiguous.
  const detailsMutation = process.env.GADDI_SIGNIN_BREAK_DETAILS === '1';
  if (detailsMutation) {
    const content = path.join(extension, 'dist/extension/content.js');
    const marker = '/* SIGNIN_UNSEEN_TEST_POINT */';
    const original = fs.readFileSync(content, 'utf8');
    assert.equal(original.split(marker).length, 2, 'unseen-field mutation point');
    fs.writeFileSync(content, original.replace(marker, 'return false;'));
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(extension, 'manifest.json'), 'utf8')) as { key: string };
  const id = [...crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32)]
    .map(c => String.fromCharCode(97 + parseInt(c, 16))).join('');
  const nativeDir = path.join(profile, 'NativeMessagingHosts');
  fs.mkdirSync(nativeDir, { recursive: true });
  fs.writeFileSync(path.join(nativeDir, `${hostName}.json`), JSON.stringify({
    name: hostName, description: 'Sign-in test host', type: 'stdio', path: path.join(repo, 'bridge/host.sh'), allowed_origins: [`chrome-extension://${id}/`],
  }));
  fs.writeFileSync(path.join(state, 'op'), `#!${process.execPath}\nif(process.argv[3]==='create'){let data='';process.stdin.on('data',c=>data+=c);process.stdin.on('end',()=>console.log(JSON.stringify({id:'created-fixture',title:JSON.parse(data).title,vault:{id:'aaaaaaaaaaaaaaaaaaaaaaaaaa'}})));}else console.log(${JSON.stringify(JSON.stringify([{ label: 'username', value: username }, { label: 'password', value: password }]))});\n`, { mode: 0o700 });
  await daemon.start();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const foreign = writeForeignExtension(state);
  const args = ['--headless=new', `--user-data-dir=${profile}`, `--load-extension=${extension},${foreign}`,
    `--disable-extensions-except=${extension},${foreign}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--remote-debugging-port=0', 'about:blank'];
  requireHeadless(args);
  guard = watchHeadless(executablePath, [profile]);
  chromeProcess = spawn(executablePath, args, {
    env: { ...process.env, GADDI_SOCKET: socket, GADDI_BRIDGE_LOG: path.join(state, 'bridge.log') }, stdio: 'ignore',
  });
  let launchError: Error | undefined;
  chromeProcess.on('error', error => { launchError = error; });
  chromeExit = new Promise(resolve => chromeProcess!.once('close', resolve));
  await waitFor(() => { if (launchError) throw launchError; return daemon.attachments.length; }, 'sign-in native host', 20000);
  const devtoolsPort = await waitFor(() => {
    const file = path.join(profile, 'DevToolsActivePort');
    return fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n')[0];
  }, 'sign-in test Chrome port');
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${devtoolsPort}`, { noDefaults: true });
  const context = browser.contexts()[0];
  process.env.PATH = `${state}:${process.env.PATH}`;
fs.writeFileSync(path.join(state, 'agent-cred'), 'agent-value-from-file\n', { mode: 0o600 });
process.env.GADDI_OP_TOKEN_FILE = path.join(state, 'agent-cred'); process.env.GADDI_OP_HOME = path.join(state, 'op-home');
  // GADDI_SIGNIN_HELPER_ONLY=1: only the public-broker journeys (falsification runs of their guarantees).
  const cases = process.env.GADDI_SIGNIN_HELPER_ONLY === '1' ? [] : process.env.GADDI_SIGNIN_CASE ? [process.env.GADDI_SIGNIN_CASE]
    : process.env.GADDI_SIGNIN_BREAK_LANDED === '1' ? ['?sticky']
    : auraMutation ? ['?aura'] : detailsMutation ? ['?details'] : ['?plain', '?persistent', '?focus', '?sticky', '?aura', '?aura-sticky', '?details', '?signup'];
  for (const suffix of cases) {
    submissions = 0; credentialsAccepted = false; signedIn = false;
    const url = `${site}/${suffix === '?plain' ? 'login' : 'foreign'}.html${suffix}`;
    const opened = await daemon.call('chrome.open', { url }) as { id: number };
    const tab = opened.id;
    const page = await waitFor(() => context.pages().find(page => page.url() === url), 'sign-in fixture');
    if (suffix === '?persistent') await waitFor(() => page.frames().some(frame => frame.url().startsWith('chrome-extension://')), 'inline frame');
    const methods: string[] = [];
    const item = suffix==='?signup' ? await createLogin(site,{title:'Fixture signup',username,vault:'aaaaaaaaaaaaaaaaaaaaaaaaaa'}) : {id:'test-login',title:'Test login',urls:[site]};
    const result = await runSignin({ site, item, signup:suffix==='?signup', tab,
      remember(value) { assert.ok(secrets.includes(value)); },
      async request(name, params, deadline) {
        methods.push(name);
        const response = await daemon.request(`chrome.${name}`, params, 15000, undefined, deadline);
        noSecrets(response);
        if (response.error) throw new Error('Sign-in fixture action failed');
        return response.result;
      },
    });
    noSecrets(result); noSecrets(daemon.responses);
    console.log(`TRACE signin ${suffix}: ${JSON.stringify(result)} methods=${methods.join(',')} submissions=${submissions} accepted=${credentialsAccepted}`);
    if (result.outcome !== 'signed_in') console.log(`TRACE signin fields: ${JSON.stringify(await page.evaluate(({ username, password }) => ({
      usernameAccepted: document.querySelector<HTMLInputElement>('input:not([type="password"])')?.value === username,
      usernameEmpty: document.querySelector<HTMLInputElement>('input:not([type="password"])')?.value === '',
      passwordAccepted: document.querySelector<HTMLInputElement>('input[type="password"]')?.value === password,
    }), { username, password }))}`);
    if (suffix.includes('aura') && result.outcome !== 'signed_in') console.log(`TRACE signin component events: ${JSON.stringify(await page.evaluate(() => (window as Window & { signinEvents?: unknown[] }).signinEvents))}`);
    if(suffix==='?signup') {
      assert.equal(result.outcome,'filled','ASSERT_SIGNUP_FILL');
      assert.equal(submissions,0,'privileged signup never submits');
      assert.equal(await page.locator('[name=confirmation]').evaluate((el,p)=>(el as HTMLInputElement).value===p,password),true);
      const button = await daemon.call('chrome.describe',{tab,selector:'button'}) as {selector:string;name:string;href:string};
      await daemon.call('chrome.click',{tab,selector:button.selector,checkedDescription:{name:button.name,href:button.href}});
      await page.waitForSelector('main');
    } else assert.equal(result.outcome, 'signed_in', `ASSERT_SIGNIN_RELOAD ${suffix}`);
    assert.equal(submissions, 1, 'submit must not be replayed');
    assert.ok(credentialsAccepted, 'submitted credentials must match without exposing values');
    assert.equal(await page.locator('main').innerText(), 'Signed in');
    if (suffix.includes('aura')) {
      const events = await page.evaluate(() => JSON.parse(sessionStorage.getItem('signinEvents')!) as { type: string; field: string; trusted: boolean }[]);
      for (const field of ['username', 'password']) {
        assert.equal(events.filter(event => event.field === field && event.type === 'input').length, 1, 'credential insert must not be replayed');
        assert.equal(events.filter(event => event.field === field && event.type === 'change' && event.trusted).length, 1, 'native change must commit component state');
      }
      assert.ok(events.every(event => event.trusted), 'component events use native browser input');
      assert.equal(events.filter(event => event.type === 'keyup').length, 1, 'Enter must not be replayed');
    }
    await daemon.call('chrome.close', { tabs: [tab] });
    passed++; console.log(`PASS real sign-in reload ${suffix}, one submit, no secrets`);
  }
  if (!process.env.GADDI_SIGNIN_CASE && !process.env.GADDI_SIGNIN_BREAK_LANDED && !auraMutation && !detailsMutation) {
    await exerciseHelperBroker({site,daemon,state,username,password,prefilled,reset(){signedIn=false;submissions=0;credentialsAccepted=false;}});
    signedIn=false;
    const opened=await daemon.call('chrome.open',{url:site+'/download'}) as {id:number};
    const tab=opened.id, downloadCapture={id:crypto.randomUUID(),site};
    await daemon.call('chrome.downloadArm',{tab,downloadCapture});
    await daemon.call('chrome.click',{tab,selector:'#export'});
    const status=await waitFor(async()=>{const s=await daemon.call('chrome.downloadPoll',{tab,downloadCapture}) as {ready:boolean;error?:string;bytes:number;chunks:number}; assert.equal(s.error,undefined); return s.ready&&s;},'blob download captured');
    const pieces:Buffer[]=[];
    for(let index=0;index<status.chunks;index++) { const c=await daemon.call('chrome.downloadChunk',{tab,downloadCapture:{...downloadCapture,index}}) as {data:string};pieces.push(Buffer.from(c.data,'base64')); }
    const target=downloadTarget(path.join(os.tmpdir(),`gaddi-export-${crypto.randomUUID()}.zip`));
    try {saveDownload(target,Buffer.concat(pieces));assert.equal(fs.readFileSync(target,'utf8'),'fixture generated export');}
    finally {if(fs.existsSync(target))fs.unlinkSync(target);}
    await daemon.call('chrome.downloadEnd',{tab,downloadCapture});
    await daemon.call('chrome.close',{tabs:[tab]});
    passed++;console.log('PASS real extension captures JS-generated blob ZIP and saves exact bytes on disk');
  }
  guard.verify();
  console.log(`== signin browser: ${passed} passed, 0 failed`);
} catch(error) {
  const log=path.join(state,'bridge.log');
  if(fs.existsSync(log)) console.log(fs.readFileSync(log,'utf8').split('\n').filter(line=>!secrets.some(s=>line.includes(s))).slice(-30).join('\n'));
  throw error;
} finally {
  process.env = originalEnv;
  guard?.stop();
  await browser?.close();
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
