// Client for the Gaddi broker's Unix socket, limited to a fixed list of phone methods.
// Invariant: this is not a tunnel. Only the methods below can be called, each with params the gateway
// built itself from validated fields; the browser never names a method or passes raw params.
import net from 'node:net';
import { randomBytes } from 'node:crypto';

export const METHODS = Object.freeze(['phone.status', 'phone.ready', 'phone.register.options', 'phone.register.finish',
  'phone.review.options', 'phone.review.open', 'phone.decision.options', 'phone.decision.finish']);

export class BrokerError extends Error {
  constructor(code, transport = false) { super(code); this.code = code; this.transport = transport; }
}

export function brokerClient(socketPath, { timeoutMs = 15000, maxBytes = 8 * 1024 * 1024 } = {}) {
  return function call(method, params) {
    if (!METHODS.includes(method)) return Promise.reject(new BrokerError('method-not-allowed'));
    return new Promise((resolve, reject) => {
      const id = 'pw-' + randomBytes(6).toString('hex');
      const s = net.connect(socketPath); let buf = ''; let done = false;
      const finish = (err, val) => { if (done) return; done = true; clearTimeout(t); s.destroy(); err ? reject(err) : resolve(val); };
      const t = setTimeout(() => finish(new BrokerError('broker-timeout', true)), timeoutMs);
      s.setEncoding('utf8');
      s.on('connect', () => s.write(JSON.stringify({ id, method, params }) + '\n'));
      s.on('error', () => finish(new BrokerError('broker-unavailable', true)));
      s.on('close', () => finish(new BrokerError('broker-unavailable', true)));
      s.on('data', chunk => {
        buf += chunk;
        if (buf.length > maxBytes) return finish(new BrokerError('broker-oversize', true));
        const end = buf.indexOf('\n'); if (end < 0) return;
        let msg; try { msg = JSON.parse(buf.slice(0, end)); } catch { return finish(new BrokerError('broker-garbled', true)); }
        if (msg?.id !== id) return finish(new BrokerError('broker-garbled', true));
        if (msg.error) {
          const code = typeof msg.error.code === 'string' && /^[a-z][a-z0-9_.-]{0,39}$/i.test(msg.error.code) ? msg.error.code : 'error';
          return finish(new BrokerError(code));
        }
        finish(null, msg.result);
      });
    });
  };
}
