import assert from 'node:assert/strict';
import { quietLeave, restoreLeave } from '../../extension/leave.ts';

// LEAVE-QUIET logic, without a browser: the in-page half (extension/leave.ts) on a stand-in window built from Node's
// own EventTarget and Event. Chrome decides on a "Leave site?" dialog from what this models: the event ends cancelled,
// its returnValue is not empty, or the onbeforeunload handler returned a value. The real proof is the browser suite
// (leave-quiet.ts); this one keeps the logic honest in fake-only runs, and each check has a control that asks.
// Chrome's BeforeUnloadEvent: an Event whose returnValue is a string, on its own prototype.
const value = new WeakMap<object, string>();
class BeforeUnloadEvent extends Event {}
Object.defineProperty(BeforeUnloadEvent.prototype, 'returnValue', { configurable: true, enumerable: true,
  get(this: object) { return value.get(this) ?? ''; }, set(this: object, text: unknown) { value.set(this, String(text)); } });
type Asking = Omit<Event, 'returnValue'> & { returnValue: unknown };
// The handler attribute's value is read natively, past any setter: modelled by `handled`.
type Stand = EventTarget & { Event: typeof Event; BeforeUnloadEvent: typeof BeforeUnloadEvent; Proxy: ProxyConstructor;
  onbeforeunload: ((event: Event) => unknown) | null; frames: Stand[]; setTimeout: typeof setTimeout } & Record<string, unknown>;
function stand(children: Stand[] = []): Stand {
  const win = new EventTarget() as Stand;
  Object.assign(win, { Event, BeforeUnloadEvent, Proxy, onbeforeunload: null, frames: children, setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms).unref() });
  return win;
}
/** What Chrome does when leaving the page: dispatch, then ask if anything kept it. */
function asks(win: Stand) {
  const event = new BeforeUnloadEvent('beforeunload', { cancelable: true });
  let handled: unknown;
  const attribute = (e: Event) => { handled = win.onbeforeunload?.call(win, e); };
  win.addEventListener('beforeunload', attribute);
  win.dispatchEvent(event);
  win.removeEventListener('beforeunload', attribute);
  return event.defaultPrevented || (event as unknown as Asking).returnValue !== '' || (handled !== undefined && handled !== null);
}
const run = (win: Stand, ms = 30000, probe = false) => {
  (globalThis as Record<string, unknown>).window = win;
  try { return quietLeave('__gaddiLeaveTest', ms, probe); } finally { delete (globalThis as Record<string, unknown>).window; }
};
const undo = (win: Stand) => {
  (globalThis as Record<string, unknown>).window = win;
  try { return restoreLeave('__gaddiLeaveTest'); } finally { delete (globalThis as Record<string, unknown>).window; }
};
// Node's Event is shared by every stand-in window, so each case restores the prototypes before the next.
const original = { preventDefault: Event.prototype.preventDefault, set: Object.getOwnPropertyDescriptor(Event.prototype, 'returnValue')!.set };
let passed = 0;
const fixtures: Record<string, (win: Stand) => void> = {
  inline: win => { win.onbeforeunload = () => 'stay'; },
  listener: win => win.addEventListener('beforeunload', e => { e.preventDefault(); (e as unknown as Asking).returnValue = 'stay'; }),
  capture: win => win.addEventListener('beforeunload', e => { e.preventDefault(); }, true),
  legacy: win => win.addEventListener('beforeunload', e => { (e as unknown as Asking).returnValue = false; }),
};
for (const [name, add] of Object.entries(fixtures)) {
  const control = stand(); add(control);
  assert.equal(asks(control), true, `ASSERT_LEAVE_LOGIC_CONTROL ${name}`);
  const win = stand(); add(win);
  run(win);
  assert.equal(asks(win), false, `ASSERT_LEAVE_LOGIC_QUIET ${name}`);
  undo(win);
  assert.equal(asks(win), true, `ASSERT_LEAVE_LOGIC_RESTORED ${name}`);
  assert.equal(Event.prototype.preventDefault, original.preventDefault, 'ASSERT_LEAVE_LOGIC_RESTORED prototypes');
  assert.equal(Object.getOwnPropertyDescriptor(Event.prototype, 'returnValue')!.set, original.set, 'ASSERT_LEAVE_LOGIC_RESTORED prototypes');
}
passed++; console.log(`PASS leave logic: ${Object.keys(fixtures).length} ways to ask are quiet while Gaddi leaves, and back afterwards`);

// Same-origin children are covered from their parent; a restored page has no trace of the key.
{
  const child = stand(), top = stand([child]);
  fixtures.listener(child);
  run(top);
  assert.equal(asks(child), false, 'ASSERT_LEAVE_LOGIC_CHILD');
  undo(top);
  assert.equal(asks(child), true, 'ASSERT_LEAVE_LOGIC_CHILD restored');
  assert.equal(Object.prototype.hasOwnProperty.call(top, '__gaddiLeaveTest'), false, 'ASSERT_LEAVE_LOGIC_CHILD key removed');
}
passed++; console.log('PASS leave logic: a same-origin child is quieted from its parent and restored with it');

// The patches are inert after their deadline, even if the restore timer never ran (a page frozen in the back/forward cache).
{
  const win = stand(); fixtures.listener(win); fixtures.inline(win);
  run(win, 30);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(asks(win), true, 'ASSERT_LEAVE_LOGIC_EXPIRES');
  undo(win);
}
passed++; console.log('PASS leave logic: a quieted page asks again once the deadline passes');

// The probe: patches cover every listener except one that kept its own preventDefault; the probe reports exactly that.
{
  const plain = stand(); fixtures.listener(plain); fixtures.capture(plain);
  assert.equal(run(plain, 30000, true), true, 'ASSERT_LEAVE_LOGIC_PROBE plain');
  undo(plain);
  const held = stand();
  const keep = Event.prototype.preventDefault;
  held.addEventListener('beforeunload', e => keep.call(e), true);
  assert.equal(run(held, 30000, true), false, 'ASSERT_LEAVE_LOGIC_PROBE held');
  undo(held);
}
passed++; console.log('PASS leave logic: the close probe finds only a page that kept its own preventDefault');
console.log(`== leave logic: ${passed} passed, 0 failed`);
