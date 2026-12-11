// Synthetic stand-in for the Gaddi broker's phone methods. It checks clientDataJSON (type, challenge, origin)
// but does not verify signatures: real verification belongs to the broker. Test-only.
import net from 'node:net';
import { randomBytes, createHash } from 'node:crypto';

const b64u = b => Buffer.from(b).toString('base64url');
export function fakeBroker({ socket, origin, rpId, fixtures }) {
  const st = { log: [], challenges: new Map(), reviews: new Map(), used: new Set(), credId: null, comparison: null, revoked: false,
    decisions: [], ready: [], status: { enabled: true, origin } };
  const clientData = (resp, type, key) => {
    const c = JSON.parse(Buffer.from(resp.response.clientDataJSON, 'base64url').toString());
    const expected = st.challenges.get(key); st.challenges.delete(key);
    if (c.type !== type || c.origin !== origin || !expected || c.challenge !== expected) throw ['proof-invalid'];
  };
  const challenge = key => { const c = b64u(randomBytes(32)); st.challenges.set(key, c); return c; };
  const get = key => ({ challenge: challenge(key), rpId, timeout: 60000, userVerification: 'required', allowCredentials: [{ id: st.credId, type: 'public-key' }] });
  const H = {
    'phone.status': () => st.status,
    'phone.ready': p => { st.ready.push(p); return { ok: true }; },
    'phone.register.options': () => ({ challenge: challenge('reg'), rp: { id: rpId, name: 'Gaddi' }, user: { id: b64u(randomBytes(16)), name: 'phone', displayName: 'Phone' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }], timeout: 60000, attestation: 'none',
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' } }),
    'phone.register.finish': p => { clientData(p.response, 'webauthn.create', 'reg'); st.credId = p.response.id;
      st.comparison = createHash('sha256').update(p.response.response.attestationObject).digest('hex'); return { comparison: st.comparison }; },
    'phone.review.options': p => { if (!fixtures[p.id] || st.used.has(p.id)) throw ['not-found']; return get('r:' + p.id); },
    'phone.review.open': p => { if (!fixtures[p.id] || st.used.has(p.id)) throw ['not-found']; clientData(p.response, 'webauthn.get', 'r:' + p.id);
      const review = randomBytes(32).toString('hex'); st.reviews.set(review, p.id); return { ...fixtures[p.id](), id: p.id, review }; },
    'phone.decision.options': p => { if (st.reviews.get(p.review) !== p.id || st.used.has(p.id)) throw ['approval-invalid']; return get(`d:${p.id}:${p.verb}`); },
    'phone.decision.finish': p => { if (st.reviews.get(p.review) !== p.id || st.used.has(p.id)) throw ['approval-invalid'];
      clientData(p.response, 'webauthn.get', `d:${p.id}:${p.verb}`); st.used.add(p.id); st.decisions.push({ id: p.id, verb: p.verb });
      return { status: p.verb === 'grant' ? 'approved-awaiting-retry' : 'denied' }; },
  };
  const server = net.createServer(c => {
    let buf = ''; c.setEncoding('utf8');
    c.on('data', d => {
      buf += d; const e = buf.indexOf('\n'); if (e < 0) return;
      const req = JSON.parse(buf.slice(0, e));
      st.log.push({ method: req.method, keys: Object.keys(req.params || {}).sort() });
      let out;
      try {
        if (st.revoked && req.method !== 'phone.status' && req.method !== 'phone.ready') throw ['revoked'];
        if (!H[req.method]) throw ['unknown-method'];
        out = { id: req.id, result: H[req.method](req.params || {}) };
      } catch (err) { out = { id: req.id, error: { code: Array.isArray(err) ? err[0] : 'error', message: 'x' } }; }
      c.end(JSON.stringify(out) + '\n');
    });
  });
  return new Promise(r => server.listen(socket, () => r({ st, close: () => new Promise(q => server.close(q)) })));
}
