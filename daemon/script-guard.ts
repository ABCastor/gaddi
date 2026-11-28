import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { checkClick, checkNames, checkNavigation, checkPress, hostOf, isContainer, siteKeyVerb } from './policy.ts';
import type { Policy, PolicyCheck } from './policy.ts';
import { cleanDetail, cleanURL, GateError } from './approvals.ts';
import { isRecord } from '../shared/protocol.ts';
import type { ChromeParams } from '../shared/protocol.ts';

// SCRIPT-GUARD (docs/authorization.md): a writing script that runs without the user's card runs guarded. Each
// page-changing call the extension can see in it (a click, a submit, a click, submit or key event dispatched at a
// control, a navigation, a request) is paused in the page, described with the same page code `browser_click` uses,
// and judged here by the broker's own decision functions, composed as the click, press and goto branches of
// daemon.ts compose them. What those tools would hold or deny is not performed; the script gets an error that names
// it, and the call fails with every refusal listed. Everything else runs as it would have.

// What the extension says a guarded call is about. The element facts are pageTask('describe') output, the same
// facts `chrome.describe` gives the click and press branches.
export interface GuardTarget {
  name: string; tag: string; role: string; href: string; choice: boolean; controls?: number; committed: string[] | null;
  submitName: string; keyChoices: string[]; spaceName: string; enterCommits?: string[]; spaceCommits?: string[];
  composer: string[]; frameUrl?: string;
}
export type GuardAction =
  | { kind: 'click'; via: string; target: GuardTarget }
  | { kind: 'submit'; via: string; target: GuardTarget; submitter: boolean; url: string }
  | { kind: 'key'; via: string; key: string; target: GuardTarget }
  | { kind: 'navigate'; via: string; url: string }
  | { kind: 'request'; via: string; url: string };
// What `decide` is given: the action, the tab's own address and the address of the document that would act.
export interface GuardFacts { action: GuardAction; pageURL: string; scopeURL: string }
export type GuardDecision = 'run' | 'refuse';
export type GuardDecide = (check: PolicyCheck, facts: GuardFacts) => GuardDecision;
// Today's behavior, until the user's settings are connected: whatever a gated tool would not run without asking is
// refused; only what it would run without a card runs.
export const refuseHeld: GuardDecide = check => check.outcome === 'allow' ? 'run' : 'refuse';
// The extension's wire for one guarded script (shared/protocol.ts does not declare it: see the round's notes).
export type GuardParams = ChromeParams & { guard: { id: string; answer?: { seq: number; run: boolean; message?: string } } };
export interface GuardRefusal { kind: GuardAction['kind'] | 'unknown'; via: string; reason: string; to?: string; message: string }

// SCRIPT-GUARD invariant 1: until the user's setting for scripts is connected (the lead's seam), no broker a person
// starts runs a writing script without its card. The guarded mode is reached only through this switch, which holds
// only for a test broker: GADDI_TEST_SCRIPT_GUARD=1 AND a GADDI_HOME that is set and is not the real Gaddi home. The
// LaunchAgent (install/com.abcastor.gaddi.plist) never sets the variable, and on the real home it is ignored, so a
// normally started broker cannot have it on.
export function scriptGuardTestSwitch(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.GADDI_TEST_SCRIPT_GUARD !== '1' || !env.GADDI_HOME) return false;
  return path.resolve(env.GADDI_HOME) !== path.join(os.homedir(), 'Library/Application Support/Gaddi') /* SCRIPT_GUARD_SWITCH_TEST_POINT */;
}

const ALLOW: PolicyCheck = { outcome: 'allow' };
const HOLD = (reason: string): PolicyCheck => ({ outcome: 'hold', reason });
const rank = { allow: 0, hold: 1, deny: 2 } as const;
// The same small rules daemon.ts applies around the policy functions (strictest, actingURL, navigationURL); the
// differential test in tests/fixtures/broker-checks.ts (script-guard) proves the composition gives the same verdicts.
const strictest = (first: PolicyCheck, second: PolicyCheck) => rank[second.outcome] > rank[first.outcome] ? second : first;
function actingURL(value: unknown, pageURL: string) {
  if (typeof value !== 'string' || !value) return pageURL;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : pageURL;
  } catch { return pageURL; }
}
// A navigation that is not http or https is refused outright, as `browser_goto` refuses it.
function navigation(policy: Policy, url: string): PolicyCheck {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return { outcome: 'deny', reason: 'navigation requires http or https' }; }
  if (!['http:', 'https:'].includes(parsed.protocol)) return { outcome: 'deny', reason: 'navigation requires http or https' };
  return checkNavigation(policy, parsed.href);
}
function judgeNames(policy: Policy, names: string[], control: { choice?: boolean; commit?: boolean }, scopeURL: string, pageURL: string) {
  const own = checkNames(policy, hostOf(scopeURL), names, control);
  if (scopeURL === pageURL) return own;
  const around = checkNames(policy, hostOf(pageURL), names, control);
  return { check: strictest(own.check, around.check), held: [...new Set([...own.held, ...around.held])] };
}
const asEnter = (judged: PolicyCheck): PolicyCheck => judged.outcome === 'hold' && judged.reason?.startsWith('verb:')
  ? { outcome: 'hold', reason: 'enter-submits:' + judged.reason.slice('verb:'.length) } : judged;

// The click branch of daemon.ts, without what only waives a hold (remembered sends, grants, zones): those are the
// decide function's to apply, with the settings in force for the page.
function judgeClick(policy: Policy, pageURL: string, target: GuardTarget): PolicyCheck {
  const scopeURL = actingURL(target.frameUrl, pageURL);
  const control = { choice: target.choice === true, container: target.choice !== true && isContainer(target.name, target.controls) };
  let check = checkClick(policy, hostOf(scopeURL), target.name, control);
  if (scopeURL !== pageURL) check = strictest(check, checkClick(policy, hostOf(pageURL), target.name, control));
  check = strictest(check, judgeNames(policy, target.committed ?? [], { commit: true }, scopeURL, pageURL).check);
  const destination = target.href ? new URL(target.href, scopeURL).href : '';
  if (check.outcome === 'allow' && destination) check = navigation(policy, destination);
  if (check.outcome === 'allow' && scopeURL !== pageURL) check = navigation(policy, scopeURL);
  return check;
}
// The press branch of daemon.ts, likewise without its waivers.
function judgeKey(policy: Policy, pageURL: string, key: string, target: GuardTarget): PolicyCheck {
  const enter = /^(?:(?:meta|command|cmd|control|ctrl)\+)*(?:enter|return)$/i.test(key);
  const modEnter = enter && !/^(?:enter|return)$/i.test(key);
  const space = /^(?:(?:alt|control|ctrl|meta|command|cmd|shift)\+)*(?: |space|spacebar)$/i.test(key);
  const moves = /^(?:shift\+)?(?:tab|escape|esc)$/i.test(key);
  const deleteKey = /^(?:(?:alt|control|ctrl|meta|command|cmd|shift)\+)*(?:delete|backspace)$/i.test(key);
  const submitName = enter ? target.submitName : space ? target.spaceName : '';
  const scopeURL = actingURL(target.frameUrl, pageURL);
  let check: PolicyCheck = ALLOW;
  if (submitName) {
    const denied = strictest(checkClick(policy, hostOf(pageURL), submitName), checkClick(policy, hostOf(scopeURL), submitName));
    if (denied.outcome === 'deny') check = denied;
  }
  const keyRules = (host: string) => strictest(checkPress(policy, host, key, submitName),
    (space || modEnter) && submitName ? checkPress(policy, host, 'Enter', submitName) : ALLOW);
  check = strictest(check, keyRules(hostOf(pageURL)));
  const editable = ['textarea', 'select'].includes(String(target.tag).toLowerCase())
    || ['textbox', 'searchbox', 'combobox', 'spinbutton'].includes(String(target.role).toLowerCase());
  const keyVerb = editable ? undefined : deleteKey && policy.off !== true ? 'delete'
    : siteKeyVerb(policy, hostOf(pageURL), key) ?? (scopeURL !== pageURL ? siteKeyVerb(policy, hostOf(scopeURL), key) : undefined);
  if (keyVerb) check = strictest(check, HOLD(`enter-submits:${keyVerb}`));
  if (scopeURL !== pageURL) {
    check = strictest(check, keyRules(hostOf(scopeURL)));
    check = strictest(check, navigation(policy, scopeURL));
  }
  const composed = judgeNames(policy, modEnter && editable ? target.composer : [], {}, scopeURL, pageURL);
  const picked = moves ? { check: ALLOW } : judgeNames(policy, target.keyChoices, { choice: true }, scopeURL, pageURL);
  const sent = judgeNames(policy, (enter ? target.enterCommits : space ? target.spaceCommits : undefined) ?? [], { commit: true }, scopeURL, pageURL);
  for (const judged of [picked.check, sent.check]) check = strictest(check, asEnter(judged));
  return composed.check.outcome === 'hold' && check.outcome === 'allow' ? composed.check : strictest(check, asEnter(composed.check));
}

// The verdict `browser_click`, `browser_press` or `browser_goto` would reach on this action before any waiver.
export function judgeGuardAction(policy: Policy, pageURL: string, action: GuardAction): PolicyCheck {
  if (action.kind === 'click') return judgeClick(policy, pageURL, action.target);
  if (action.kind === 'key') return judgeKey(policy, pageURL, action.key, action.target);
  if (action.kind === 'submit') return strictest(action.submitter ? judgeClick(policy, pageURL, action.target)
    : judgeKey(policy, pageURL, 'Enter', action.target), navigation(policy, action.url));
  if (action.kind === 'navigate') return navigation(policy, action.url);
  // A request leaves the machine only over http or https; a data: or blob: read stays in the page.
  return /^https?:/i.test(action.url) ? navigation(policy, action.url) : ALLOW;
}

// Every field is checked: what the extension sends is page-derived, so anything out of shape refuses the action.
const names = (value: unknown) => Array.isArray(value) && value.length <= 2000 && value.every(name => typeof name === 'string');
function guardTarget(value: unknown): GuardTarget {
  if (!isRecord(value) || typeof value.name !== 'string' || typeof value.tag !== 'string' || typeof value.role !== 'string'
    || typeof value.href !== 'string' || typeof value.submitName !== 'string' || typeof value.spaceName !== 'string'
    || !(value.committed === null || names(value.committed)) || !names(value.keyChoices) || !names(value.composer)
    || (value.enterCommits !== undefined && !names(value.enterCommits)) || (value.spaceCommits !== undefined && !names(value.spaceCommits))
    || (value.controls !== undefined && typeof value.controls !== 'number') || (value.frameUrl !== undefined && typeof value.frameUrl !== 'string'))
    throw new Error('the extension described a guarded control out of shape');
  return { name: value.name, tag: value.tag, role: value.role, href: value.href, choice: value.choice === true,
    ...(typeof value.controls === 'number' ? { controls: value.controls } : {}), committed: value.committed as string[] | null,
    submitName: value.submitName, keyChoices: value.keyChoices as string[], spaceName: value.spaceName,
    ...(value.enterCommits !== undefined ? { enterCommits: value.enterCommits as string[] } : {}),
    ...(value.spaceCommits !== undefined ? { spaceCommits: value.spaceCommits as string[] } : {}),
    composer: value.composer as string[], ...(value.frameUrl !== undefined ? { frameUrl: value.frameUrl } : {}) };
}
export function guardAction(value: unknown): GuardAction {
  if (!isRecord(value) || typeof value.kind !== 'string' || typeof value.via !== 'string') throw new Error('guarded action out of shape');
  const via = value.via;
  if (value.kind === 'click') return { kind: 'click', via, target: guardTarget(value.target) };
  if (value.kind === 'key' && typeof value.key === 'string' && value.key.length <= 64) return { kind: 'key', via, key: value.key, target: guardTarget(value.target) };
  if (value.kind === 'submit' && typeof value.url === 'string' && typeof value.submitter === 'boolean')
    return { kind: 'submit', via, target: guardTarget(value.target), submitter: value.submitter, url: value.url };
  if ((value.kind === 'navigate' || value.kind === 'request') && typeof value.url === 'string') return { kind: value.kind, via, url: value.url };
  throw new Error('guarded action out of shape');
}

// What the script and the agent read: the control or address, the gate's reason, and the tool that asks the user.
function refusal(action: GuardAction | undefined, check: PolicyCheck, pageURL: string): GuardRefusal {
  const reason = cleanDetail(check.reason ?? 'not judged');
  const outcome = check.outcome === 'deny' ? 'denied' : 'held';
  const destination = (href: string, scope: string) => { try { return cleanURL(new URL(href, scope).href); } catch { return ''; } };
  let what = 'an action Gaddi could not read', tool = 'the browser tools', to: string | undefined;
  if (action?.kind === 'click') {
    const scope = actingURL(action.target.frameUrl, pageURL);
    to = action.target.href ? destination(action.target.href, scope) : undefined;
    what = `click “${cleanDetail(action.target.name)}”${to ? ` -> ${to}` : ''}`; tool = 'browser_click';
  } else if (action?.kind === 'key') {
    what = `key "${cleanDetail(action.key)}" on “${cleanDetail(action.target.name)}”`; tool = 'browser_press';
  } else if (action?.kind === 'submit') {
    to = cleanURL(action.url);
    what = `submit of the form${action.submitter ? ` by “${cleanDetail(action.target.name)}”` : ''} -> ${to}`;
    tool = action.submitter ? 'browser_click on its button' : 'browser_press Enter in the form';
  } else if (action?.kind === 'navigate') {
    to = cleanURL(action.url); what = `navigation to ${to || 'an address that is not a web page'}`;
    tool = action.via === 'open' ? 'browser_open' : 'browser_goto';
  } else if (action?.kind === 'request') {
    to = cleanURL(action.url); what = `request to ${to}`; tool = 'the browser tools (a click or goto the user approves)';
  }
  const message = `SCRIPT_GUARD: Gaddi refused ${what} (${outcome}: ${reason}); nothing was done. `
    + (check.outcome === 'deny' ? 'No tool may do this.' : `Use ${tool}, which asks the user.`);
  return { kind: action?.kind ?? 'unknown', via: action?.via ?? 'unknown', reason: `${outcome}: ${reason}`, ...(to ? { to } : {}), message };
}

// SCRIPT-GUARD: run one writing script guarded. The extension pauses the page at each guarded call and waits on a
// `chrome.guardNext` answer; this loop judges each and answers it, until the extension says the script has ended
// (its awaited promise and what it scheduled included, within its ceiling). The caller has already applied the eval
// deny patterns (invariant 4: checkEval runs first and a deny never reaches here) and decided that this script may
// run without a card. A deny is refused whatever decide says: no setting lowers a deny.
export async function runGuardedScript({ request, args, policy, pageURL, decide = refuseHeld, audit }: {
  request: (name: string, args: ChromeParams) => Promise<unknown>;
  args: ChromeParams; policy: Policy; pageURL: string; decide?: GuardDecide;
  audit: (refused: Omit<GuardRefusal, 'message'>) => void;
}): Promise<unknown> {
  const id = crypto.randomUUID();
  const run = request('eval', { ...args, write: true, guard: { id } } as GuardParams);
  run.catch(() => {});
  const refused: GuardRefusal[] = [];
  let answer: GuardParams['guard']['answer'];
  for (;;) {
    // A script that never started (a refused password expression, a closed tab) says so through its own call.
    const next = await request('guardNext', { tab: args.tab, guard: { id, ...(answer ? { answer } : {}) } } as GuardParams)
      .catch(async error => { await run; throw error; });
    if (!isRecord(next) || next.done === true) break;
    if (typeof next.seq !== 'number') throw new Error('the extension asked about a guarded action out of shape');
    let action: GuardAction | undefined, check: PolicyCheck;
    try { action = guardAction(next.action); check = judgeGuardAction(policy, pageURL, action); }
    catch (error) { check = { outcome: 'deny', reason: error instanceof Error ? error.message : 'guarded action out of shape' }; }
    const scopeURL = action && 'target' in action ? actingURL(action.target.frameUrl, pageURL) : pageURL;
    const decision = check.outcome === 'deny' || !action ? 'refuse' : decide(check, { action, pageURL, scopeURL });
    if (decision === 'run') { answer = { seq: next.seq, run: true }; continue; }
    const refusedAction = refusal(action, check, pageURL);
    refused.push(refusedAction);
    // SCRIPT-GUARD invariant 5: every refusal is audited: what kind of action, how it was attempted, the gate's
    // reason and, for an address, that address without its query. Never a control's name, a value or the script.
    const { message, ...audited } = refusedAction;
    audit(audited); /* SCRIPT_GUARD_AUDIT_TEST_POINT */
    answer = { seq: next.seq, run: false, message };
  }
  // A refusal is the answer even when the script then failed on the error it was given.
  const result = await run.catch(error => { if (!refused.length) throw error; });
  if (refused.length) throw new GateError('denied', `SCRIPT_GUARD: ${refused.length} action${refused.length === 1 ? '' : 's'} refused`
    + ` and not done; everything else the script did ran. ${[...new Set(refused.map(r => r.message.replace(/^SCRIPT_GUARD: /, '')))].join(' ')}`);
  return result;
}
