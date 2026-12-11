// HTTPS request handling for the phone review page.
// Order on every request (invariants, each fails closed):
//   1. Host header and TLS SNI equal the configured origin host  -> else 421, nothing else said.
//   2. The TCP peer is the configured phone node (identify())     -> else 403, nothing else said.
//   3. Only fixed routes exist; API calls are POST, same-origin, JSON, size-bounded, and map 1:1 to one
//      broker method with params rebuilt from validated fields.
// Request content (action, site, screenshot) only comes from phone.review.open, which the broker answers
// only for a fresh WebAuthn assertion bound to that request; the gateway stores none of it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrokerError } from './broker.mjs';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const STATIC = {
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};
const SHELL = 'index.html';
const ID = /^[0-9a-f]{16}$/, REVIEW = /^[0-9a-f]{64}$/, B64URL = /^[A-Za-z0-9_-]*$/;

export const SECURITY_HEADERS = Object.freeze({
  'Cache-Control': 'no-store, max-age=0',
  'Pragma': 'no-cache',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'X-Robots-Tag': 'noindex, nofollow',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), publickey-credentials-get=(self), publickey-credentials-create=(self)',
  // No inline script or style, no third-party anything; the screenshot is shown from a blob: URL.
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'; manifest-src 'none'",
});

// --- validation of what the phone sends -------------------------------------------------------------
class Bad extends Error { constructor(code = 'bad-request') { super(code); this.code = code; } }
const b64 = (v, max = 16384, optional = false) => {
  if (optional && (v === undefined || v === null)) return v;
  if (typeof v !== 'string' || v.length > max || !B64URL.test(v)) throw new Bad(); return v;
};
// Rebuild a PublicKeyCredential JSON with only the standard fields; nothing else reaches the broker.
export function cleanCredential(c, kind) {
  if (!c || typeof c !== 'object' || c.type !== 'public-key') throw new Bad();
  const r = c.response; if (!r || typeof r !== 'object') throw new Bad();
  const out = { id: b64(c.id, 1366), rawId: b64(c.rawId, 1366), type: 'public-key',
    clientExtensionResults: {}, response: { clientDataJSON: b64(r.clientDataJSON, 4096) } };
  if (c.id !== c.rawId) throw new Bad();
  if (['platform', 'cross-platform'].includes(c.authenticatorAttachment)) out.authenticatorAttachment = c.authenticatorAttachment;
  const ext = c.clientExtensionResults;
  if (ext && typeof ext === 'object' && ext.credProps && typeof ext.credProps.rk === 'boolean') out.clientExtensionResults.credProps = { rk: ext.credProps.rk };
  if (kind === 'create') {
    out.response.attestationObject = b64(r.attestationObject, 16384);
    if (r.authenticatorData !== undefined) out.response.authenticatorData = b64(r.authenticatorData, 8192);
    if (r.publicKey !== undefined) out.response.publicKey = b64(r.publicKey, 2048);
    if (Number.isInteger(r.publicKeyAlgorithm)) out.response.publicKeyAlgorithm = r.publicKeyAlgorithm;
    if (Array.isArray(r.transports)) out.response.transports = r.transports.filter(t => typeof t === 'string' && /^[a-z-]{1,20}$/.test(t)).slice(0, 8);
  } else {
    out.response.authenticatorData = b64(r.authenticatorData, 8192);
    out.response.signature = b64(r.signature, 2048);
    const uh = b64(r.userHandle, 256, true); if (uh !== undefined) out.response.userHandle = uh;
  }
  return out;
}
const str = (v, max) => typeof v === 'string' && v.length <= max ? v : undefined;
const num = v => typeof v === 'number' && Number.isFinite(v) ? v : undefined;
const plainJSON = (v, max) => { if (v === undefined || v === null) return v; const s = JSON.stringify(v); return s && s.length <= max ? JSON.parse(s) : undefined; };
const options = v => { const o = plainJSON(v, 16384); if (!o || typeof o !== 'object' || typeof o.challenge !== 'string') throw new BrokerError('broker-garbled', true); return o; };
const isJPEG = s => { try { const b = Buffer.from(s.slice(0, 8), 'base64'); return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff; } catch { return false; } };

// Only the documented fields of phone.review.open reach the phone; a malformed field is dropped or refused.
export function cleanReview(r, id) {
  if (!r || typeof r !== 'object' || r.id !== id || !REVIEW.test(r.review ?? '')) throw new BrokerError('broker-garbled', true);
  const out = { id, review: r.review, kind: str(r.kind, 40) ?? '', detail: str(r.detail, 2000) ?? '', url: str(r.url, 4096) ?? '',
    reason: str(r.reason, 2000) ?? '', atStake: str(r.atStake, 2000) ?? plainJSON(r.atStake, 4000) ?? '',
    context: str(r.context, 2000) ?? plainJSON(r.context, 4000) ?? null,
    expiresAt: num(r.expiresAt) ?? str(r.expiresAt, 40) ?? null };
  if (out.expiresAt === null) throw new BrokerError('broker-garbled', true);
  const box = b => b && typeof b === 'object' && ['x', 'y', 'width', 'height'].every(k => num(b[k]) !== undefined)
    ? { x: b.x, y: b.y, width: b.width, height: b.height } : undefined;
  if (box(r.box)) out.box = box(r.box);
  // DRAG-PICTURE: a drag's two marks travel together or not at all; the page refuses a click with both kinds or neither.
  if (r.drag !== undefined) out.drag = box(r.drag?.from) && box(r.drag?.to) ? { from: box(r.drag.from), to: box(r.drag.to) } : null;
  if (typeof r.jpeg === 'string' && r.jpeg.length <= 6 * 1024 * 1024 && /^[A-Za-z0-9+/]+={0,2}$/.test(r.jpeg) && isJPEG(r.jpeg)) out.jpeg = r.jpeg;
  return out;
}

// --- route table: one browser route -> one broker method ---------------------------------------------
const VERB = new Set(['grant', 'deny']);
const needId = b => { if (!ID.test(b.id ?? '')) throw new Bad(); return b.id; };
const needReview = b => { if (!REVIEW.test(b.review ?? '')) throw new Bad(); return b.review; };
const needVerb = b => { if (!VERB.has(b.verb)) throw new Bad(); return b.verb; };
export const ROUTES = {
  'status': [() => ['phone.status', {}], (r, cfg) => ({ enabled: r?.enabled === true && r?.origin === cfg.origin })],
  'register/options': [() => ['phone.register.options', {}], r => options(r)],
  'register/finish': [b => ['phone.register.finish', { response: cleanCredential(b.response, 'create') }],
    r => { const c = r?.comparison; if (typeof c !== 'string' || !/^[0-9a-f]{32,128}$/.test(c)) throw new BrokerError('broker-garbled', true); return { comparison: c }; }],
  'review/options': [b => ['phone.review.options', { id: needId(b) }], r => options(r)],
  'review/open': [b => ['phone.review.open', { id: needId(b), response: cleanCredential(b.response, 'get') }], (r, cfg, b) => cleanReview(r, b.id)],
  'decision/options': [b => ['phone.decision.options', { id: needId(b), review: needReview(b), verb: needVerb(b) }], r => options(r)],
  'decision/finish': [b => ['phone.decision.finish', { id: needId(b), review: needReview(b), verb: needVerb(b), response: cleanCredential(b.response, 'get') }],
    r => { const s = str(r?.status, 40); if (!s || !/^[a-z][a-z0-9_.-]*$/i.test(s)) throw new BrokerError('broker-garbled', true); return { status: s }; }],
};

// --- the handler ---------------------------------------------------------------------------------------
export function createHandler({ config, identify, broker, log = () => {}, limitPerMinute = 120 }) {
  const files = new Map(Object.entries(STATIC).map(([route, [f, type]]) => [route, [fs.readFileSync(path.join(PUBLIC, f)), type]]));
  const shell = fs.readFileSync(path.join(PUBLIC, SHELL));
  const hostHeader = `${config.host}:${config.port}`;
  const buckets = new Map();
  let health = { ok: true }; // set by the runner (origin mismatch with broker => everything 503)

  const handler = async (req, res) => {
    const t0 = Date.now(); let route = 'other';
    const send = (status, body, type = 'text/plain; charset=utf-8') => {
      res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
      log({ route, status, ms: Date.now() - t0 }); // never ids, bodies, keys or node names
    };
    const json = (status, obj) => send(status, JSON.stringify(obj), 'application/json; charset=utf-8');
    try {
      // 1. Exact host, both in HTTP and in TLS SNI.
      if (req.headers.host !== hostHeader || req.socket.servername !== config.host) return send(421, 'Misdirected request');
      // 2. Phone identity from the connection itself.
      const who = await identify(req.socket);
      if (!who.ok) { route = 'identity:' + who.reason; return send(403, 'This device is not authorized by Gaddi. If this is your iPad, finish adding it on the Mac, then reload this page.'); }
      if (!health.ok) return send(503, 'Gaddi phone review is not available right now.');
      const minute = Math.floor(Date.now() / 60000), key = minute, n = (buckets.get(key) || 0) + 1;
      buckets.clear(); buckets.set(key, n);
      if (n > limitPerMinute) return send(429, 'Too many requests');
      const url = new URL(req.url, config.origin);
      // Only canonical paths: no query, no dot segments, no encoded tricks the URL parser would rewrite.
      if (url.search || url.pathname !== req.url) return send(400, 'Bad request');
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (/^\/r\/[0-9a-f]{16}$/.test(url.pathname)) { route = 'page:review'; return send(200, shell, 'text/html; charset=utf-8'); }
        if (url.pathname === '/enroll') { route = 'page:enroll'; return send(200, shell, 'text/html; charset=utf-8'); }
        const f = files.get(url.pathname); if (f) { route = 'static'; return send(200, f[0], f[1]); }
        return send(url.pathname.startsWith('/api/') ? 405 : 404, url.pathname.startsWith('/api/') ? 'Method not allowed' : 'Not found');
      }
      const name = url.pathname.startsWith('/api/') ? url.pathname.slice(5) : null;
      if (!name || !Object.hasOwn(ROUTES, name)) return send(404, 'Not found');
      route = 'api:' + name;
      if (req.method !== 'POST') return send(405, 'Method not allowed');
      // CSRF / cross-origin: the page itself must be the caller.
      if (req.headers.origin !== config.origin) return json(403, { error: 'cross-origin' });
      const site = req.headers['sec-fetch-site']; if (site && site !== 'same-origin') return json(403, { error: 'cross-origin' });
      if (!/^application\/json(;|$)/.test(req.headers['content-type'] || '')) return json(415, { error: 'bad-request' });
      const body = await readBody(req, 64 * 1024);
      let b; try { b = body.length ? JSON.parse(body) : {}; } catch { return json(400, { error: 'bad-request' }); }
      if (!b || typeof b !== 'object' || Array.isArray(b)) return json(400, { error: 'bad-request' });
      const [build, shape] = ROUTES[name];
      const [method, params] = build(b);
      // Only a connection-derived second node travels to the broker; never accept it from the JSON body.
      if (who.secondNode) params.secondNode = who.secondNode;
      const result = await broker(method, params);
      return json(200, shape(result, config, b));
    } catch (e) {
      if (e instanceof Bad) return json(400, { error: e.code });
      if (e?.code === 'too-large') return json(413, { error: 'too-large' });
      if (e instanceof BrokerError) return json(e.transport ? 503 : 409, { error: e.code });
      log({ route, status: 500, error: e?.name || 'Error' });
      try { return json(500, { error: 'internal' }); } catch { res.destroy(); }
    }
  };
  handler.setHealth = h => { health = h; };
  return handler;
}

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > max) { req.destroy(); const e = new Error('too-large'); e.code = 'too-large'; reject(e); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
