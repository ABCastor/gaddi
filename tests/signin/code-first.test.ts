// SIGNIN-CODE-FIRST: a sign-in called while the page asks only for the one-time code fills the code and nothing
// else. A fake op answers; the page is a small state machine.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runSignin } from '../../daemon/signin.ts';
import type { LoginItem } from '../../daemon/signin.ts';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gaddi-code-first-'));
const site = 'https://example.test', digits = '001234';
const item: LoginItem = { id: 'fixture-item', title: 'Fixture login', urls: [site] };
const receipt = path.join(home, 'calls.jsonl');
fs.writeFileSync(path.join(home, 'op'), `#!${process.execPath}
const args = process.argv.slice(2);
require('fs').appendFileSync(${JSON.stringify(receipt)}, JSON.stringify(args) + '\\n');
if (!args.includes('--otp') || process.env.CODE_FIRST_MODE === 'none') process.exit(1);
console.log('${digits}');
`, { mode: 0o755 });
fs.writeFileSync(path.join(home, 'agent-value'), 'fixture');
Object.assign(process.env, { PATH: home, GADDI_OP_FALLBACK_DIRS: '', GADDI_OP_TOKEN_FILE: path.join(home, 'agent-value'), GADDI_OP_HOME: path.join(home, 'op-home') });

async function flow(options: { accepts?: boolean; signup?: boolean; itemSite?: string; lands?: string } = {}) {
  let stage = 'code'; const typed: string[] = []; const remembered: string[] = [];
  fs.writeFileSync(receipt, '');
  const result = await runSignin({ site, item: { ...item, urls: [options.itemSite ?? site] }, signup: options.signup, budgetMs: 4000, remember: value => { remembered.push(value); },
    request: async (name, args) => {
      if (stage === 'home' && options.lands) {
        if (name === 'wait') return { met: false, ms: 0, url: options.lands };
        throw new Error('Sign-in refused'); // The page side refuses a page of another site.
      }
      if (name === 'signinProbe') return { url: `${site}/${stage}`, signature: stage, passwordPresent: false, ...(stage === 'code' ? { otp: '#code' } : {}) };
      if (name === 'signinType') { typed.push(`${args.signin?.kind}=${args.text}`); return {}; }
      if (name === 'signinSubmit') { if (options.accepts !== false) stage = 'home'; return {}; }
      throw new Error(`unexpected ${name}`);
    } });
  const calls = fs.readFileSync(receipt, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]);
  return { result, typed, remembered, calls };
}
try {
  const good = await flow();
  assert.equal(good.result.outcome, 'signed_in', 'ASSERT_CODE_FIRST');
  assert.deepEqual(good.typed, [`otp=${digits}`]);
  assert.deepEqual(good.remembered, [digits]);
  assert.ok(good.calls.length === 1 && good.calls[0].includes('--otp'), 'the password is never read');
  assert.equal(JSON.stringify(good.result).includes(digits), false);
  console.log('PASS a page asking only for the code is filled and confirmed, the password never read');

  const handedOver = await flow({ lands: 'https://app.example.org/home' });
  assert.equal(handedOver.result.outcome, 'signed_in', 'ASSERT_CODE_HANDOVER');
  assert.match(handedOver.result.reason ?? '', /Look at it to confirm/);
  assert.equal((await flow({ lands: 'http://app.example.org/home' })).result.outcome, 'failed');
  assert.equal((await flow({ lands: `${site}/error` })).result.outcome, 'failed');
  console.log('PASS a move to another secure site after the code is a sign-in; an insecure one or a broken page is not');

  const refused = await flow({ accepts: false });
  assert.equal(refused.result.outcome, 'needs_you');
  assert.equal(refused.result.reason, 'Sign-in not confirmed');
  process.env.CODE_FIRST_MODE = 'none';
  const none = await flow();
  assert.equal(none.result.reason, 'One-time code required'); assert.deepEqual(none.typed, []);
  delete process.env.CODE_FIRST_MODE;
  console.log('PASS a refused code and an item without one still ask the owner');

  const signup = await flow({ signup: true });
  assert.equal(signup.result.reason, 'No supported login form'); assert.deepEqual(signup.typed, []); assert.deepEqual(signup.calls, []);
  const other = await flow({ itemSite: 'https://other.test' });
  assert.equal(other.result.outcome, 'failed'); assert.deepEqual(other.typed, []); assert.deepEqual(other.calls, []);
  console.log('PASS a sign-up and a login of another site get no code');
} finally { fs.rmSync(home, { recursive: true, force: true }); }
