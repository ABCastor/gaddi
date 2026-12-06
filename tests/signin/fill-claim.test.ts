import assert from 'node:assert/strict';
import test from 'node:test';
import { createApprovals } from '../../daemon/approvals.ts';

const target = '@abcdef:1';
const action = { method: 'type', caller: 'fixture', tab: 1, url: 'https://form.example/sign-in',
  item: 'test-item', vault: 'test-vault', field: 'password' };
function setup(ttlMinutes?: number) {
  const approvals = createApprovals({ ttlMinutes });
  const a = approvals.hold({ kind: 'type', caller: action.caller, tab: action.tab, url: action.url, detail: 'fixture',
    action, targetSelector: target });
  approvals.resolveRemote(a.id, 'grant');
  return { approvals, a, claim: () => approvals.claimFill(a.id, action, target) };
}

test('fill claim is exclusive; no-dispatch release preserves the same deadline and only one write can be spent', t => {
  const { approvals, a, claim } = setup();
  t.after(approvals.stop);
  const originalExpiry = a.expiresAt;
  for (let i = 0; i < 4; i++) {
    const attempt = claim();
    assert.throws(claim, { code: 'approval-claimed' });
    assert.equal(attempt.settle('not-dispatched'), true);
    assert.equal(a.expiresAt, originalExpiry);
    assert.equal(approvals.grantedFor(action, target)?.id, a.id);
    assert.equal(attempt.settle('not-dispatched'), false);
  }
  claim().settle('spent');
  assert.throws(claim, { code: 'approval-used' });
});

test('retry budget runs out without another use of the approval', t => {
  const { approvals, claim } = setup();
  t.after(approvals.stop);
  for (let i = 0; i < 5; i++) assert.equal(claim().settle('not-dispatched'), i < 4);
  assert.throws(claim, { code: 'approval-cancelled' });
});

test('changed action, credential, field, caller, tab or origin cannot claim a released approval', t => {
  const { approvals, a, claim } = setup();
  t.after(approvals.stop);
  claim().settle('not-dispatched');
  for (const change of [{ method: 'click' }, { item: 'other-item' }, { vault: 'other-vault' }, { field: 'username' },
    { caller: 'other' }, { tab: 2 }, { url: 'https://other.example/sign-in' }]) {
    assert.throws(() => approvals.claimFill(a.id, { ...action, ...change }, target), { code: 'approval-mismatch' });
  }
  assert.throws(() => approvals.claimFill(a.id, action, '@abcdef:2'), { code: 'approval-mismatch' });
  claim().settle('spent');
});

test('ambiguous and interrupted claims refuse replay and cannot be revived after restart', t => {
  const { approvals, a, claim } = setup();
  const restarted = createApprovals({});
  t.after(approvals.stop);
  t.after(restarted.stop);
  const attempt = claim();
  restarted.restore(JSON.parse(JSON.stringify(approvals.persistable())));
  assert.throws(() => restarted.claimFill(a.id, action, target), { code: 'fill-ambiguous' });
  attempt.settle('ambiguous');
  assert.equal(approvals.grantedFor(action, target)?.status, 'ambiguous');
  assert.equal(attempt.settle('not-dispatched'), false);
  assert.throws(claim, { code: 'fill-ambiguous' });
});

test('pre-dispatch failure cannot renew an expired approval', t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { approvals, claim } = setup(1);
  t.after(approvals.stop);
  const attempt = claim();
  now += 60_001;
  assert.equal(attempt.settle('not-dispatched'), false);
  assert.throws(claim, { code: 'approval-expired' });
});

test('a moved destination cannot release the approval', t => {
  const { approvals, claim } = setup();
  t.after(approvals.stop);
  assert.equal(claim().settle('moved'), false);
  assert.throws(claim, { code: 'approval-cancelled' });
});
