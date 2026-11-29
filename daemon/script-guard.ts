import crypto from 'node:crypto';
import { checkClick, checkNames, checkNavigation, checkPress, hostOf, isContainer, protections, rx, siteKeyVerb } from './policy.ts';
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
  // A select's chosen option, as `chrome.describe` gives the select branch: only for a change or input event at a select.
  chosen?: string[];
}
export type GuardAction =
  | { kind: 'click'; via: string; target: GuardTarget }
  | { kind: 'submit'; via: string; target: GuardTarget; submitter: boolean; url: string }
  | { kind: 'key'; via: string; key: string; target: GuardTarget }
  // A change or input event dispatched at a select: judged as `browser_select` judges the option it now shows.
  | { kind: 'select'; via: string; target: GuardTarget }
  | { kind: 'navigate'; via: string; url: string }
  // The method is what the request would send (a beacon always POSTs; a WebSocket message is `WEBSOCKET`; opening a
  // WebSocket, via `websocket-open`, is its handshake, a GET).
  | { kind: 'request'; via: string; url: string; method: string }
  // `new Worker`, `new SharedWorker` or `navigator.serviceWorker.register`: refused outright (invariant 11).
  | { kind: 'worker'; via: string; url: string }
  // Markup or an attribute the script writes that the page would run as its own code (invariant 12).
  | { kind: 'markup'; via: string };
// What the extension reports with every action: the top document's address at that moment, read with a native.
export type GuardReport = GuardAction & { at?: string };
// What `decide` is given: the action, the tab's own address and the address of the document that would act.
export interface GuardFacts { action: GuardAction; pageURL: string; scopeURL: string }
export type GuardDecision = 'run' | 'refuse';
export type GuardDecide = (check: PolicyCheck, facts: GuardFacts) => GuardDecision;
// Today's behavior, until the user's settings are connected: whatever a gated tool would not run without asking is
// refused; only what it would run without a card runs.
export const refuseHeld: GuardDecide = check => check.outcome === 'allow' ? 'run' : 'refuse';
// The extension's wire for one guarded script (shared/protocol.ts does not declare it: see the round's notes).
export type GuardParams = ChromeParams & { guard: { id: string; page?: string; answer?: { seq: number; run: boolean; message?: string } } };
export interface GuardRefusal { kind: GuardAction['kind'] | 'unknown'; via: string; reason: string; to?: string; message: string }

// SCRIPT-GUARD invariant 1: a writing script reaches this module only when the user's setting for scripts, a site
// entry or this chat's script grant waived its hold (KIND-SCRIPT-SEAM, daemon.ts). A fresh install asks for every one.

const ALLOW: PolicyCheck = { outcome: 'allow' };
const HOLD = (reason: string): PolicyCheck => ({ outcome: 'hold', reason });
// The guard's own refusals beyond the gated tools' are denies: no setting, grant or decide waives them (they have no
// kind, KIND-TABLE), and the user's way past one is another tool, which the refusal names.
const REFUSE = (reason: string): PolicyCheck => ({ outcome: 'deny', reason });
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
// SCRIPT-GUARD invariant 6 (K5.3): a guarded script never reaches a deny-rule host (the shipped mail host and the
// user's own refused hosts, read as kinds.ts reads them, through `protections`): no load, request, navigation or
// action in a frame of it. `browser_goto` opens one, and the browser tools then judge each action there.
function navigation(policy: Policy, url: string): PolicyCheck {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return { outcome: 'deny', reason: 'navigation requires http or https' }; }
  if (!['http:', 'https:'].includes(parsed.protocol)) return { outcome: 'deny', reason: 'navigation requires http or https' };
  const host = hostOf(parsed.href);
  if (policy.off !== true && protections(policy).hosts.some(rule => rx(rule)?.test(host))) /* SCRIPT_GUARD_DENY_HOST_TEST_POINT */
    return REFUSE(`deny-host:${host}`);
  return checkNavigation(policy, parsed.href);
}
// SCRIPT-GUARD invariant 7: a guarded script only reads from the network. Any request whose method is not GET or HEAD
// (a POST, PUT, PATCH or DELETE by fetch or XMLHttpRequest, every beacon, every WebSocket message) can send a
// message, place an order or delete something without any control being pressed, so it is refused, whatever its
// address. Only the user lets one go: through the gated tool on the page's own control, or a script approved on its card.
const READS = ['GET', 'HEAD'];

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
  if (action.kind === 'select') return judgeSelect(policy, pageURL, action.target);
  // SCRIPT-GUARD invariant 8: a guarded script never gets a window it could act in out of the guard's sight (a popup's
  // window is never wrapped and its tab never watched), so `window.open` is refused, whatever the address; the tab
  // stays as it was. `browser_open` opens one, judged as a goto.
  if (action.kind === 'navigate') return action.via === 'open'
    ? strictest(navigation(policy, action.url), policy.off === true ? ALLOW : REFUSE('script-popup')) : navigation(policy, action.url);
  // SCRIPT-GUARD invariant 11: a worker acts out of the guard's sight (its requests are not tied to the script, and a
  // service worker outlives the guard), so a guarded script may not start one. No honest one-liner needs one.
  if (action.kind === 'worker') return policy.off === true ? ALLOW : REFUSE('script-worker');
  // SCRIPT-GUARD invariant 12: markup with an event-handler attribute or a script element, or an `on…` attribute,
  // runs later as the page's own code, out of the guard's attribution; a guarded script may not write it.
  if (action.kind === 'markup') return policy.off === true ? ALLOW : REFUSE('script-markup');
  if (policy.off === true) return /^(?:https?|wss?):/i.test(action.url) ? navigation(policy, action.url.replace(/^ws/i, 'http')) : ALLOW;
  // Invariant 7, first: a request that is not a read is refused whatever its address and whatever its scheme (an
  // empty or unparsable address, about:, blob: and data: included), before the address is looked at.
  const method = action.method.toUpperCase();
  if (!READS.includes(method) /* SCRIPT_GUARD_METHOD_TEST_POINT */) return REFUSE(`request-method:${method}`);
  // A read leaves the machine only over http, https or a WebSocket; a data:, blob: or about: read stays in the page.
  if (!/^(?:https?|wss?):/i.test(action.url)) return ALLOW;
  // C6: a read Chrome recorded with no stack (a stylesheet's image, a preload) is not tied to the script: it is only kept
  // from a deny-rule host, never judged as a goto.
  if (action.via === 'stackless') { const judged = navigation(policy, action.url.replace(/^ws/i, 'http')); return judged.outcome === 'deny' ? judged : ALLOW; }
  return navigation(policy, action.url.replace(/^ws/i, 'http'));
}
// The select branch of daemon.ts: the select's name and the option it now shows, as a choice, on its own document.
function judgeSelect(policy: Policy, pageURL: string, target: GuardTarget): PolicyCheck {
  const scopeURL = actingURL(target.frameUrl, pageURL);
  const check = judgeNames(policy, [target.name, ...target.chosen ?? []], { choice: true }, scopeURL, pageURL).check;
  return check.outcome === 'allow' && scopeURL !== pageURL ? navigation(policy, scopeURL) : check;
}

// Every field is checked: what the extension sends is page-derived, so anything out of shape refuses the action.
const names = (value: unknown) => Array.isArray(value) && value.length <= 2000 && value.every(name => typeof name === 'string');
function guardTarget(value: unknown): GuardTarget {
  if (!isRecord(value) || typeof value.name !== 'string' || typeof value.tag !== 'string' || typeof value.role !== 'string'
    || typeof value.href !== 'string' || typeof value.submitName !== 'string' || typeof value.spaceName !== 'string'
    || !(value.committed === null || names(value.committed)) || !names(value.keyChoices) || !names(value.composer)
    || (value.enterCommits !== undefined && !names(value.enterCommits)) || (value.spaceCommits !== undefined && !names(value.spaceCommits))
    || (value.controls !== undefined && typeof value.controls !== 'number') || (value.frameUrl !== undefined && typeof value.frameUrl !== 'string')
    || (value.chosen !== undefined && !names(value.chosen)))
    throw new Error('the extension described a guarded control out of shape');
  return { name: value.name, tag: value.tag, role: value.role, href: value.href, choice: value.choice === true,
    ...(typeof value.controls === 'number' ? { controls: value.controls } : {}), committed: value.committed as string[] | null,
    submitName: value.submitName, keyChoices: value.keyChoices as string[], spaceName: value.spaceName,
    ...(value.enterCommits !== undefined ? { enterCommits: value.enterCommits as string[] } : {}),
    ...(value.spaceCommits !== undefined ? { spaceCommits: value.spaceCommits as string[] } : {}),
    composer: value.composer as string[], ...(value.frameUrl !== undefined ? { frameUrl: value.frameUrl } : {}),
    ...(value.chosen !== undefined ? { chosen: value.chosen as string[] } : {}) };
}
export function guardAction(value: unknown): GuardReport {
  if (!isRecord(value) || typeof value.kind !== 'string' || typeof value.via !== 'string') throw new Error('guarded action out of shape');
  if (value.at !== undefined && typeof value.at !== 'string') throw new Error('guarded action out of shape');
  const at = typeof value.at === 'string' ? { at: value.at } : {};
  return { ...parseAction(value, value.via), ...at };
}
function parseAction(value: Record<string, unknown>, via: string): GuardAction {
  if (value.kind === 'click') return { kind: 'click', via, target: guardTarget(value.target) };
  if (value.kind === 'key' && typeof value.key === 'string' && value.key.length <= 64) return { kind: 'key', via, key: value.key, target: guardTarget(value.target) };
  if (value.kind === 'submit' && typeof value.url === 'string' && typeof value.submitter === 'boolean')
    return { kind: 'submit', via, target: guardTarget(value.target), submitter: value.submitter, url: value.url };
  if (value.kind === 'select') { const target = guardTarget(value.target); if (target.chosen) return { kind: 'select', via, target }; }
  if (value.kind === 'navigate' && typeof value.url === 'string') return { kind: 'navigate', via, url: value.url };
  if (value.kind === 'worker' && typeof value.url === 'string') return { kind: 'worker', via, url: value.url };
  if (value.kind === 'markup') return { kind: 'markup', via };
  // A request names its method; one that does not is out of shape, and refused. A beacon always POSTs.
  const method = via === 'beacon' ? 'POST' : value.method;
  if (value.kind === 'request' && typeof value.url === 'string' && typeof method === 'string' && /^[A-Za-z]{1,16}$/.test(method))
    return { kind: 'request', via, url: value.url, method: method.toUpperCase() };
  throw new Error('guarded action out of shape');
}

// What the script and the agent read: the control or address, the gate's reason, and the tool that asks the user.
// Which part of the address changed under the script: another origin, or on the same origin its path, query or hash.
type MovedPart = 'origin' | 'path' | 'query' | 'hash';
function movedPart(judged: string, now: string): MovedPart {
  let from: URL, to: URL;
  try { from = new URL(judged); to = new URL(now); } catch { return 'origin'; }
  if (from.origin !== to.origin || from.username !== to.username || from.password !== to.password) return 'origin';
  if (from.pathname !== to.pathname) return 'path';
  return from.search !== to.search ? 'query' : 'hash';
}
const MOVED_WORDS: Record<MovedPart, string> = { origin: 'it is now on another site', path: 'its path changed', query: 'its query changed', hash: 'its hash changed' };
function refusal(action: GuardReport | undefined, check: PolicyCheck, pageURL: string, movedTo?: MovedPart): GuardRefusal {
  // The address without its query or hash (cleanURL), so a query string is never printed; the words say what changed.
  const moved = action?.at && movedTo ? `${MOVED_WORDS[movedTo]}: it is now at ${cleanURL(action.at)}${movedTo === 'query' ? ' with another query'
    : movedTo === 'hash' ? ' with another hash' : ''}` : action?.at ? `it is now at ${cleanURL(action.at)}` : '';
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
  } else if (action?.kind === 'select') {
    what = `change of “${cleanDetail(action.target.name)}” to “${cleanDetail(action.target.chosen?.[0] ?? '')}”`; tool = 'browser_select';
  } else if (action?.kind === 'navigate') {
    to = cleanURL(action.url); what = `${action.via === 'open' ? 'window.open of' : 'navigation to'} ${to || 'an address that is not a web page'}`;
    tool = action.via === 'open' ? 'browser_open' : 'browser_goto';
  } else if (action?.kind === 'request') {
    to = cleanURL(action.url);
    what = action.via === 'websocket' ? `message over a WebSocket to ${to}` : action.via === 'websocket-open' ? `opening a WebSocket to ${to}`
      : `${action.method} request to ${to || 'the page\'s own address'}`;
    tool = 'the browser tools (a click or goto the user approves)';
  } else if (action?.kind === 'worker') {
    to = cleanURL(action.url); what = `starting a worker (${action.via})${to ? ` from ${to}` : ''}`;
  } else if (action?.kind === 'markup') {
    what = `writing markup or an attribute the page would run as code (${action.via})`;
  }
  const why = check.reason ?? '';
  const advice = why.startsWith('request-method:') ? 'A script run without the user\'s card may only read from the network (GET or HEAD), and none may send this'
      + ' without the user: use the browser tools on the page\'s own control (browser_click asks the user when it must), or a script the user approves on its card.'
    : why.startsWith('deny-host:') ? 'A script run without the user\'s card never reaches a site the user\'s rules protect: use browser_goto, and the browser tools there, which judge each action.'
    : why === 'script-popup' ? 'A script run without the user\'s card may not open a window, because it would act in it out of Gaddi\'s sight: use browser_open.'
    : why === 'script-worker' ? 'A script run without the user\'s card may not start a worker, which would act out of Gaddi\'s sight: use the browser tools, or a script the user approves on its card.'
    : why === 'script-markup' ? 'A script run without the user\'s card may not write an event-handler attribute or a script element, which the page would run as its own code out of Gaddi\'s sight:'
      + ' insert plain markup (or set textContent), or use the browser tools.'
    : why.startsWith('script-moved') ? `The page changed under the script${moved ? ` (${moved})` : ''}, and this script would not be let run there without`
      + ' the user\'s card: look at the page again and continue with the browser tools.'
    : check.outcome === 'deny' ? 'No tool may do this.' : `Use ${tool}, which asks the user.`;
  const message = `SCRIPT_GUARD: Gaddi refused ${what} (${outcome}: ${reason}); nothing was done. ${advice}`;
  return { kind: action?.kind ?? 'unknown', via: action?.via ?? 'unknown', reason: `${outcome}: ${reason}`, ...(to ? { to } : {}), message };
}

// SCRIPT-GUARD: run one writing script guarded. The extension pauses the page at each guarded call and waits on a
// `chrome.guardNext` answer; this loop judges each and answers it, until the extension says the script has ended
// (its awaited promise and what it scheduled included, within its ceiling). The caller has already applied the eval
// deny patterns (invariant 4: checkEval runs first and a deny never reaches here) and decided that this script may
// run without a card. A deny is refused whatever decide says: no setting lowers a deny.
export async function runGuardedScript({ request, args, policy, pageURL, decide = refuseHeld, audit, waivedAt }: {
  request: (name: string, args: ChromeParams) => Promise<unknown>;
  args: ChromeParams; policy: Policy; pageURL: string; decide?: GuardDecide;
  audit: (refused: Omit<GuardRefusal, 'message'>) => void;
  // SCRIPT-GUARD invariant 10 (C4): whether a fresh guarded call of this same script, by the same caller and chat, would
  // also have been waived on this address of the same origin (the same switch, site entry or grant, judged by the
  // gate's own decideKind and checkKindGrant; never a money, account, deny-rule or protected address, never a checkout
  // page other than the cart). Without it, any move is refused.
  waivedAt?: (url: string) => boolean;
}): Promise<unknown> {
  const id = crypto.randomUUID();
  // The address judged here goes with the script: the extension runs it only on that page (invariant 9).
  const run = request('eval', { ...args, write: true, guard: { id, page: pageURL } } as GuardParams);
  run.catch(() => {});
  const refused: GuardRefusal[] = [];
  let answer: GuardParams['guard']['answer'];
  const waivers = new Map<string, boolean>();
  const waived = (url: string) => {
    if (!waivers.has(url)) { let yes = false; try { yes = waivedAt?.(url) === true; } catch { yes = false; } waivers.set(url, yes); }
    return waivers.get(url)!;
  };
  for (;;) {
    // A script that never started (a refused password expression, a closed tab) says so through its own call.
    const next = await request('guardNext', { tab: args.tab, guard: { id, ...(answer ? { answer } : {}) } } as GuardParams)
      .catch(async error => { await run; throw error; });
    if (!isRecord(next) || next.done === true) break;
    if (typeof next.seq !== 'number') throw new Error('the extension asked about a guarded action out of shape');
    let action: GuardReport | undefined, check: PolicyCheck, judgedOn = pageURL, movedTo: MovedPart | undefined;
    try {
      action = guardAction(next.action);
      // SCRIPT-GUARD invariant 10: every action is judged on the page it happens on. The extension reports the top
      // document's address at the moment of each action (Chrome's frame tree, hash included). When the page changed
      // under the script (an in-app link, `pushState`, `replaceState`, a new hash) the action runs only if this script
      // would have been let run guarded on the new address of the same origin too (`waivedAt`: the same switch, site
      // entry or grant), and is then judged there; otherwise it is refused, because the new address may be a money,
      // account or protected page the script would never have been let run on.
      if (typeof action.at !== 'string') throw new Error('the extension did not say which page the action is on');
      judgedOn = pageURL;
      if (action.at !== pageURL && policy.off !== true) {
        const part = movedPart(pageURL, action.at);
        // A request is judged by its own address (a read as a goto to it, a send refused by its method), wherever the
        // page now is on the same origin.
        const own = action.kind === 'request';
        // Same origin only (SCRIPT_GUARD_SAME_ORIGIN_TEST_POINT): on a new address the script goes on exactly when it
        // would have been let run there too, and each action is then judged on that address.
        const sameOrigin = part !== 'origin' /* SCRIPT_GUARD_SAME_ORIGIN_TEST_POINT */;
        if (sameOrigin && !own && waived(action.at) /* SCRIPT_GUARD_MOVED_TEST_POINT */) judgedOn = action.at;
        else if (!sameOrigin || !own) movedTo = part;
      }
      check = movedTo ? REFUSE('script-moved') : judgeGuardAction(policy, judgedOn, action);
    } catch (error) { check = { outcome: 'deny', reason: error instanceof Error ? error.message : 'guarded action out of shape' }; }
    const scopeURL = action && 'target' in action ? actingURL(action.target.frameUrl, judgedOn) : judgedOn;
    const decision = check.outcome === 'deny' || !action ? 'refuse' : decide(check, { action, pageURL: judgedOn, scopeURL });
    if (decision === 'run') { answer = { seq: next.seq, run: true }; continue; }
    const refusedAction = refusal(action, check, judgedOn, movedTo);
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
