#!/usr/bin/env node
import { waitParams, wheelParams, FRAME_TOOLS } from '../shared/protocol.ts';
// Thin user-level broker: the extension operates the user's Chrome; this process gates and audits calls.
import net from 'node:net';
import type { Socket } from 'node:net';
import { isRecord, parseJSON, errorMessage, hasErrorCode, versionParam, pointParam, isControlPosition } from '../shared/protocol.ts';
import type { IncomingParams, ChromeParams, CheckedDescription, WireError, BrokerResults, SigninResult, ControlPosition } from '../shared/protocol.ts';
import type { PolicyCheck, SendRule } from './policy.ts';
import type { ApprovalAction, StoredApprovalRef, StoredApproval, RemoteFacts, ApprovalContext } from './approvals.ts';
// `decision` and `remoteKey` exist only to be written to the audit: who answered from another device and what,
// never the signature or the nonce.
interface CallMeta { ownerFocus?: boolean; caller: string; tab: unknown; url: unknown; tabs?: { tab: unknown; url: string }[]; upload?: { name: string; bytes?: number }; signin?: SigninResult; grantId?: string; zone?: string; reason?: string;
  // SANDBOX and GITHUB-OWN: written to the audit beside `zone` when a sandbox or a standing allowance allowed the action.
  sandbox?: boolean; allowance?: string;
  // The viewport point a click was aimed at, and the embedded document it fell inside. Structured,
  // already cleaned, and the only record of where a point click landed.
  point?: { x: number; y: number; frame?: string };
  // DRAG-HOLD: where a drag let go, and how long the button stayed down.
  to?: { x: number; y: number }; holdMs?: number;
  // The document a screenshot cropped to, so the audit says which document was pictured.
  shot?: { frameId: number; url?: string };
  // SECRET-CAPTURE: what a capture did, for the audit: never the value or its hash.
  capture?: { item_title: string; vault: string; field: string; outcome: string; length?: number; source?: string; category?: string };
  decision?: { approval: string; kind?: string; verb?: string; approver?: 'phone-passkey' }; remoteKey?: string;
  // Shown on the card if this call is held (approvals.ts ApprovalContext); never audited, never part of the action.
  context?: ApprovalContext;
  // The asking chat's session key (as for grants); never audited or shown, only bound into a held action.
  chat?: string;
  // HELD-WAIT and SAME-ACTION: the approval this call spent without naming it (audited, and returned as `approved`).
  approved?: string;
  // KIND-TABLE: the kind of a held action (and its at-stake line), and KIND-SETTINGS: the switch that allowed it, with
  // the site when a site entry decided. Audited.
  holdKind?: Kind; atStake?: string; setting?: Kind; settingSite?: string }

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { coverView, coverLabel } from './grant-origin.ts';
import type { CoverView } from './grant-origin.ts';
import { loadPolicy, setKinds, isContainer, setSigninRemember, setSendRemember, setUploadRemember, setZone, setSandbox, zoneSite, sendRule, uploadSite, checkRememberedSend, checkRememberedUpload, checkNavigation, checkClick, checkNames, checkPress, siteKeyVerb, checkType, checkEval, checkUpload, checkSignin, hostOf, UPLOAD_HOLD } from './policy.ts';
import { runGuardedScript } from './script-guard.ts';
import { signinSite, listLogins, chooseLogin, runSignin, createLogin, getPassword, opDiagnostic, PASSWORD_UNAVAILABLE, vaultTitles, saveSecret, OpFailure } from './signin.ts';
import type { LoginItem } from './signin.ts';
import { createSigninSecrets } from './signin-secrets.ts';
import { captureRequest, shapeOf, receiptFacts, clipboard } from './capture.ts';
import type { CaptureReceipt } from './capture.ts';
import { createOwnerNotices } from './owner-needed.ts';
import { redactURLs, redactURLText } from '../shared/url-redaction.ts';
import { downloadTarget, saveDownload, checkDownload, DOWNLOAD_LIMIT } from './downloads.ts';
import { readUpload, UPLOAD_CHUNK } from './uploads.ts';
import type { UploadFile } from './uploads.ts';
import { createApprovals, GateError, FILL_AMBIGUOUS, approvalRef, cleanURL, cleanDetail, approvalContext } from './approvals.ts';
import { createProofVerifier, approvalMessage, signinRevokeMessage, sendRevokeMessage, uploadRevokeMessage, zoneAddMessage, sandboxAddMessage } from './proof.ts';
import { createGrants, checkGrant, checkZone, checkSandbox, checkGitHubOwn, sandboxCovers, zoneCoversRule, parseGrantRequest, grantDetail, isGrantSpec, ruleString, remoteWaivable } from './grants.ts';
import type { GrantRule } from './grants.ts';
import type { GrantScope } from './grants.ts';
import { checkKindGrant } from './grants.ts';
import { AT_STAKE, KINDS, SWITCHABLE, canonicalKinds, cardChoices, decideKind, kindSettingsShape, kindSite, kindsDigest, kindsLoosen, kindsSetMessage, normalKinds, reasonKind } from './kinds.ts';
import type { Kind, KindFacts, KindSettings } from './kinds.ts';
import { createRemote } from './remote.ts';
import { createBridge } from './bridge.ts';
import { extensionCall } from './extensions.ts';
import { wakeApprovalApp } from './approval-wake.ts';
import { createChromeHeal, chromeControls } from './chrome-heal.ts';

const home = process.env.GADDI_HOME || path.join(os.homedir(), 'Library/Application Support/Gaddi');
const socket = process.env.GADDI_SOCKET || path.join(home, 'gaddi.sock');
const auditPath = process.env.GADDI_AUDIT || path.join(home, 'audit.jsonl');
const statePath = process.env.GADDI_STATE || path.join(home, 'state.json');
const TEXT_LIMIT = 20000, HTML_LIMIT = 5 * 1024 * 1024;
// HELD-WAIT: how long a held MCP or CLI call waits for the user's answer unless policy sets approvals.held_wait_seconds.
// 45 seconds leaves room for the approved action inside the shortest client limit found: 60 seconds for the CLI's socket
// and for Pi's MCP adapter (Claude Code allows far longer; Gaddi's own MCP adapter waits 120 seconds for the broker).
const HELD_WAIT_DEFAULT_SECONDS = 45;
// EVAL-READONLY: the longest script the user is asked to approve; the card shows all of it.
const EVAL_WRITE_LIMIT = 2000;
// DRAG-HOLD: the longest a held button stays down (a drag moves through the same time), well inside an action's deadline.
const HOLD_MS_MAX = 10000;
// A drop target named like a bin deletes what lands on it, so a drag onto it is a delete.
const dropsInBin = (name: string) => /\b(?:trash|bin|recycle bin|wastebasket|cestino)\b/i.test(name);
const AGENT_GROUP_PREFIX = '● ';
const AUDIT_MAX_BYTES = 10 * 1024 * 1024;
const log = (...args: unknown[]) => console.error(new Date().toISOString(), '[gaddi]', ...redactURLs(args));
fs.mkdirSync(home, { recursive: true, mode: 0o700 });
// Invariant: upgrading cannot re-expose legacy URL credentials from broker-owned JSON/JSONL.
// Rewrite privately and atomically, without retaining an unredacted backup or changing proof hashes.
for (const file of [statePath, `${statePath}.tmp`, auditPath, `${auditPath}.1`]) {
  let previous: string;
  try { previous = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (hasErrorCode(error, 'ENOENT')) continue; throw error; }
  const safe = redactURLText(previous);
  if (safe === previous) continue;
  const temporary = `${file}.redact-${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(temporary, safe, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}
const startedAt = Date.now();
const policyPath = path.join(home, 'policy.json');
let policy = loadPolicy({ overlay: policyPath, log });
const signinSecrets = createSigninSecrets();
// One sink for responses, errors, events and stored metadata, independent of policy or sign-in.
const publicOutput = (value: unknown) => redactURLs(signinSecrets.redact(value, undefined, false));
const subscribers = new Set<Socket>(), connections = new Set<Socket>();
const nonAuditedMethods = new Set(['status', 'approvals.list', 'signin.remembered', 'sends.remembered', 'uploads.remembered', 'zones.list', 'kinds.get', 'kinds.preview', 'bridge.status', 'bridge.health', 'events.subscribe', 'session.begin', 'remote.status', 'owner.notices', 'phone.status', 'phone.ready']);
interface Session { caller: string; owned: Set<number>; lastActivity: number; endedAt?: number }
const sessions = new Map<string, Session>();
// TAB-LIFECYCLE: a tab the user has a stake in is not closed when a chat ends, whichever agent touched it: one put in
// front of him (show, foreground open, an owner notice) and one an agent changed (anything but reading, waiting,
// screenshots, scrolling, hovering, emulation and navigation: a click, typing, a key, a select, an upload, a sign-in,
// a writing script). The name is historical: it began as the set of tabs shown to him.
const shown = new Set<number>();
const sessionConnections = new WeakMap<Socket, string>();
const SESSION_LIMIT = 256, SESSION_TAB_LIMIT = 512;
// STALE-TAB: how many newer tabs agents must have opened since a tab was last used before it counts as left behind.
// Why 32: replayed on 384 real opens (17 to 22 Dec 2026), no tab was used again after 32 newer ones, and 22 of the 28
// tabs left open were past it. At 20 the replay would have closed two tabs that were still needed.
const STALE_AFTER = positiveMillis(process.env.GADDI_STALE_AFTER, 32);
function positiveMillis(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
const SESSION_END_MS = positiveMillis(process.env.GADDI_SESSION_END_MS, 120000);
const SESSION_SWEEP_MS = positiveMillis(process.env.GADDI_SESSION_SWEEP_MS, 30000);
// Test-only: shortens the grant "minute" so expiry can be watched. It can never lengthen a grant
// past what the user saw on the card (60 s per minute is the ceiling).
const GRANT_MINUTE_MS = Math.min(60000, positiveMillis(process.env.GADDI_GRANT_MINUTE_MS, 60000));
function validSession(value: unknown): string | undefined {
  return typeof value === 'string' && value.length >= 1 && value.length <= 64
    && !/[^A-Za-z0-9:_-]/.test(value) ? value : undefined;
}
// The key a session grant is bound to. A CLI call or a malformed ID has none, so it can hold no grant;
// explicit IDs stay disjoint from the `cli:` fallbacks touchSession uses for ordinary bookkeeping.
function grantSession(params: IncomingParams): string | undefined {
  const identity = validSession(params.session);
  return identity === undefined ? undefined : 'session:' + identity;
}
// Chats whose lifetime socket (session.begin) is open right now, with how many sockets that is.
// A grant is only ever requested by, approved for, and served to a chat in this map.
const liveSessions = new Map<string, number>();
// GRANT-ORIGIN: the last few sites each live chat worked on (origins only, in memory, never written), so a card that
// grants one exact site can say which sibling the chat was on and is not covered. Display only: it decides nothing.
const sessionSites = new Map<string, string[]>();
const SESSION_SITES_MAX = 12;
function noteSite(session: string | undefined, url: string) {
  if (session === undefined || !liveSessions.has(session)) return;
  let origin: string;
  try { const parsed = new URL(url); if (!/^https?:$/.test(parsed.protocol)) return; origin = parsed.origin; } catch { return; }
  const sites = (sessionSites.get(session) ?? []).filter(site => site !== origin);
  sessionSites.set(session, [origin, ...sites].slice(0, SESSION_SITES_MAX));
}
// What a held card covers if the user makes it standing (a remembered site, a zone), and the siblings it leaves out.
function actionCover(meta: CallMeta, session: string | undefined, actingURL?: string): CoverView | undefined {
  let origin: string;
  try { const page = new URL(String(meta.url)); if (!/^https?:$/.test(page.protocol)) return undefined; origin = page.origin; } catch { return undefined; }
  return coverView([origin], [...(actingURL ? [actingURL] : []), ...(session === undefined ? [] : sessionSites.get(session) ?? [])]);
}
// Only a socket that was counted may be counted down: one that was already closing when it registered never was.
const countedLifetimes = new WeakSet<Socket>();
function touchSession(params: IncomingParams, caller: string) {
  const identity = validSession(params.session);
  // Keep explicit IDs disjoint from CLI fallbacks, even if an ID itself starts with cli:.
  const key = identity === undefined ? 'cli:' + caller : 'session:' + identity;
  let session = sessions.get(key);
  if (!session) {
    if (sessions.size >= SESSION_LIMIT) {
      const oldest = [...sessions].reduce((a, b) => a[1].lastActivity <= b[1].lastActivity ? a : b);
      sessions.delete(oldest[0]); // Forgetting ownership is the safe direction.
    }
    session = { caller, owned: new Set(), lastActivity: Date.now() };
    sessions.set(key, session);
  }
  session.lastActivity = Date.now();
  return session;
}
// TAB-LIFECYCLE: what an agent may do to a tab it opened and still leave it closable when its chat ends. Everything
// else makes the tab the user's (rememberShown). A read-only eval stays here; a writing one (write: true) does not.
const DISPOSABLE_METHODS = new Set(['look', 'wait', 'html', 'screenshot', 'goto', 'back', 'scroll', 'hover', 'emulate']);
function rememberShown(tab: number) {
  if (!shown.has(tab) && shown.size >= SESSION_TAB_LIMIT) {
    const oldest = shown.values().next().value!;
    shown.delete(oldest);
    // Never turn a forgotten handoff into a cleanup candidate.
    for (const session of sessions.values()) session.owned.delete(oldest);
  }
  shown.add(tab);
}
// STALE-TAB: `opened` counts the tabs agents opened. For each tab, `at` is that count when it was last used and `by` the
// chat that used it. `handed` holds the tabs put in front of the user, a subset of `shown`.
let opened = 0, staleCheckedAt = 0;
const lastUse = new Map<number, { at: number; by?: string }>();
const handed = new Set<number>();
function noteUse(tab: number, by: string | undefined) { lastUse.set(tab, { at: opened, by }); }
function forgetClosed(tabs: unknown[]) {
  ownerNotices.closed(tabs);
  for (const id of tabs) if (typeof id === 'number') {
    signinSecrets.clear(id);
    shown.delete(id); handed.delete(id); lastUse.delete(id);
    for (const session of sessions.values()) session.owned.delete(id);
    for (const [key, entry] of noEffects) if (entry.tab === id) noEffects.delete(key);
  }
}
function emit(event: string, data: unknown) {
  if (event === 'bridge.detach') chromeHeal.detached();
  if (event === 'bridge.outcome' && isRecord(data)) { chromeHeal.outcome(data.ok === true); return; }
  if (event === 'bridge.attach') {
    // Chrome hands out tab ids per browser run, so a restart can reuse an id we still hold.
    // A reattach is the only moment that can follow such a restart: forget which tabs are ours
    // rather than risk closing a stranger's tab that inherited the number.
    for (const session of sessions.values()) session.owned.clear();
    shown.clear(); handed.clear(); lastUse.clear();
    // OWNER-NEEDED: a notice names a tab number, which the new Chrome may give to another page.
    ownerNotices.reattached();
    chromeHeal.attached();
    // SANDBOX: a fresh extension knows no sandbox; it is told the list again (it draws no band, but sweeps an older build's).
    // On the next macrotask, after the attach reply: the native host drops a request that overtakes it, and the lost
    // request would count as a Chrome timeout.
    if ((policy.zones?.sandbox ?? []).length) setImmediate(pushSandbox);
  }
  if (event === 'approval.pending') {
    if (isRecord(data)) wakeApprovalApp([data.approval], { log });
  }
  // OWNER-NEEDED: the app may be asleep; it reads the live notices itself when it starts.
  if (event === 'owner.needed') wakeApprovalApp([], { log, notice: true });
  const line = JSON.stringify(publicOutput({ event, ts: new Date().toISOString(), data })) + '\n';
  for (const conn of subscribers) {
    if (conn.destroyed || conn.writableLength > 1024 * 1024) { subscribers.delete(conn); conn.destroy(); }
    else conn.write(line);
  }
}
const bridge = createBridge({ emit });
// OWNER-NEEDED (owner-needed.ts): "Gaddi needs you on <origin>: <reason>", one per tab and step, ten minutes at most.
const ownerNotices = createOwnerNotices({ emit, ttlMs: positiveMillis(process.env.GADDI_OWNER_NOTICE_MS, 10 * 60_000) });
// A stopped Chrome is reopened when an agent next needs it (chrome-heal.ts holds the guards).
const chromeHeal = createChromeHeal({ ...chromeControls({ profile: policy.browser.profile }), log,
  connected: () => bridge.status().connected,
  auditRestart: (at, reason, profile) => audit({ ts: new Date(at).toISOString(), method: 'chrome.restart', reason, action: 'graceful-quit-relaunch', ...(profile ? { profile: profile.directory } : {}) }),
  tabCount: async deadline => tabList(await bridge.request('chrome.tabs', { browser: policy.browser }, bridge.connection(), deadline)).length,
  // The approval app shows this as one banner per incident.
  notify: text => emit('browser.notice', { kind: 'chrome-recovery', text }) });
function browserBridgeStatus() {
  const recovery = chromeHeal.status();
  return { ...bridge.status(), connected: recovery.state === 'connected', recovery };
}
// SANDBOX: the extension is told the sandbox sites. It draws no band on them (removed 15 Dec 2026); the broker's checks never read what it holds.
function pushSandbox() {
  if (!bridge.status().connected) return;
  bridge.request('chrome.sandbox', { sandbox: policy.zones?.sandbox ?? [] }).catch(() => log('sandbox list not delivered; it is sent again on reconnect'));
}
const proofs = createProofVerifier({ publicKeyPath: process.env.GADDI_APPROVER_PUB || path.join(os.homedir(), 'Library/Application Support/Gaddi/approver.pub'),
  usedPath: path.join(home, 'used-proofs.log') });
// Approving some holds from another device (remote.ts). Off until the user turns it on with Touch ID; the saved
// choice is read back here. The drop-in file is only a candidate key: it authorizes nothing by itself.
const remote = createRemote({ statePath: path.join(home, 'remote.json'),
  keyPath: process.env.GADDI_REMOTE_KEY || path.join(home, 'remote-approver.pub'), proofs, emit, log });
let phone: { url: (a: StoredApproval) => string | undefined; call: (method: string, p: IncomingParams) => Promise<unknown> } | undefined;
const approvals = createApprovals({ phoneURL: a => phone?.url(a), waitMinutes: policy.approvals.wait_minutes, imageRoot: path.join(home, 'approvals'), log, ttlMinutes: Number(policy.approvals.ttl_minutes) > 0 ? Number(policy.approvals.ttl_minutes) : 10,
  onChange: () => {
    fs.writeFileSync(statePath + '.tmp', JSON.stringify(publicOutput({ approvals: approvals.persistable() })), { mode: 0o600 });
    fs.renameSync(statePath + '.tmp', statePath);
  },
  // Whether the user's other device may answer this record right now, judged from the live policy and state.
  remote: (a, facts) => remote.eligible(a, facts, policy), remoteEpoch: remote.epoch, emit });
try {
  const state = parseJSON(fs.readFileSync(statePath, 'utf8'));
  if (state === null) throw new TypeError("Cannot read properties of null (reading 'approvals')");
  approvals.restore(isRecord(state) ? state.approvals : undefined);
}
catch (e) { if (!hasErrorCode(e, 'ENOENT')) throw e; }
approvals.pruneImages();
// Optional dependency island: a fresh or disabled install neither loads a verifier nor starts a network service.
try {
  const config = parseJSON(fs.readFileSync(path.join(home, 'phone-web-config.json'), 'utf8'));
  const moduleURL = new URL('../phone-verifier/broker.mjs', import.meta.url).href;
  const { createPhone } = await import(moduleURL);
  phone = createPhone({ home, config, proofs, get: approvals.phoneRecord, redact: publicOutput,
    ownerPublicKey: () => fs.readFileSync(process.env.GADDI_APPROVER_PUB || path.join(home, 'approver.pub')),
    resolve: (id: string, verb: 'grant' | 'deny') => approvals.resolveRemote(id, verb, 'phone-passkey'),
    revoke: () => approvals.revokeRemote('phone-passkey') });
} catch (e) { if (!hasErrorCode(e, 'ENOENT')) log('Chrome phone approvals unavailable: check configuration and verifier installation'); }
// TX-BIND invariant: an approval binds the transaction around its control only as an HMAC of the page's digest under
// this key, which lives in this process alone and is never written, logged or sent. The approval state on disk therefore
// cannot be brute-forced back into an amount or a recipient, and an approval restored after a restart can never match
// again (fails closed), as a restart already needs a fresh decision.
const TX_KEY = crypto.randomBytes(32) /* TX_KEY_TEST_POINT */;
const keyedTransaction = (digest: string) => crypto.createHmac('sha256', TX_KEY).update(digest, 'utf8').digest('hex');
// What an action binds, as the action hash sees it: the transaction keyed, everything else as the extension checks it.
function boundDescription(description: CheckedDescription | undefined) {
  if (!description || description.transaction === undefined) return description;
  return { ...description, transaction: keyedTransaction(description.transaction) /* TX_BIND_TEST_POINT */ };
}
// The parts of a binding a refusal can name; keyed and non-secret, kept in memory beside the record (approvals.ts).
function bindingOf(action: ApprovalAction) {
  const description = isRecord(action._description) ? action._description : undefined;
  if (!description) return undefined;
  const { transaction, frame, origin } = description;
  return { ...(transaction !== undefined ? { transaction } : {}), ...(frame !== undefined ? { frame } : {}), ...(origin !== undefined ? { origin } : {}) };
}
// TX-BIND: the page's digest is 64 hex characters, or empty for a control that belongs to no transaction.
function transactionFact(value: unknown, required: boolean) {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string' || value !== '' && !/^[0-9a-f]{64}$/.test(value)) throw new Error('chrome.describe must return transaction');
  return value;
}
// Invariant: grants exist only in this process. Nothing is loaded at startup, so a restart ends every one.
const grants = createGrants({ minuteMs: GRANT_MINUTE_MS, emit, audit, log });
// SCRIPT-GUARD-ASK. Invariant: a script the guard refused part of is never run guarded again while this holds; the same
// caller asking for the same script on the same tab gets the user's card for that exact script, as with scripts on Ask.
// It only adds asks. Kept in this process (a restart forgets it, and the script runs guarded and is refused again).
const GUARD_ASK_MS = 10 * 60_000;
const GUARD_ASK_LIMIT = 1000;
// What the card for such a script says, so the user knows it is not a first run.
const GUARD_ASK_STAKE = 'Gaddi already ran this script once and refused part of it. Approving runs all of it.';
const guardRefusedScripts = new Map<string, number>();
// The page is part of the key: after the tab moved, the script is judged afresh there, so a money or account page
// gets its own kind and its own line on the card.
const guardScriptKey = (meta: CallMeta, tab: number, page: string, expression: string) =>
  crypto.createHash('sha256').update(JSON.stringify([meta.caller, meta.chat ?? null, tab, cleanURL(page), expression])).digest('hex');

async function gate({ kind, meta, detail, action, check, approval, capture, targetSelector, remoteScope, kindFacts, onWaive, stake, secretFill }: { kind: string; meta: CallMeta; detail: string; action: ApprovalAction; check: PolicyCheck; approval: unknown; capture?: () => Promise<unknown>; targetSelector?: string; secretFill?: boolean;
  // The page and the raw name and destination the grant scan reads, kept beside the hold for remote approval.
  remoteScope?: Omit<RemoteFacts, 'reason'>;
  // KIND-TABLE: what the action's kinds are judged from (its names and every address it touches). Without it the kind
  // comes from the reason alone and no switch or kind grant applies (extension operations).
  kindFacts?: KindFacts;
  // KIND-SCRIPT-SEAM: told when a switch or a grant waives a writing script's hold, so that script runs guarded.
  onWaive?: () => void;
  // SCRIPT-GUARD-ASK: the one line its card shows instead of the kind's at-stake line.
  stake?: string }) {
  // Invariant: a held action belongs to the chat that asked. Another chat's identical request gets its own card
  // (with its own who and why) and cannot spend this one's approval. A CLI call has no chat and binds as before.
  if (meta.chat) action = { ...action, chat: meta.chat };
  // Only isolated-world references are retained; raw selectors may contain page data.
  const targetRef = typeof targetSelector === 'string' && /^@[A-Za-z0-9_-]{6}:[0-9a-z]+$/.test(targetSelector) ? targetSelector : undefined;
  if (check.outcome === 'deny') throw new GateError('denied', `denied: ${check.reason} (no approval path)`);
  // A supplied retry ID is always checked, even if the current policy would now allow the action.
  const binding = bindingOf(action);
  const spend = (id: unknown) => {
    if (secretFill) return approvals.claimFill(id, action, targetRef, binding);
    approvals.consume(id, action, targetRef, binding);
  };
  if (approval) return spend(approval);
  // Don't raise a fresh card (or fall through to a standing allowance) for an in-flight or uncertain identical fill.
  const fillReceipt = secretFill ? approvals.grantedFor(action, targetRef) : undefined;
  if (fillReceipt && fillReceipt.status !== 'granted') return spend(fillReceipt.id);
  if (check.outcome === 'allow') return;
  // KIND-ORDER: deny rules and a retry with an approval came first. Then the user's switches, then this chat's script
  // or checkout grant (kinds.ts, grants.ts:checkKindGrant); remembered sites, upload/post/delete grants, zones, sandboxes
  // and the GitHub allowance were asked before the gate and are unchanged. With two modes, this order never changes an
  // outcome, only which rule the audit credits.
  const decision = kindFacts ? decideKind(policy, check, kindFacts) : undefined;
  meta.holdKind = decision?.kind ?? reasonKind(policy, check.reason);
  if (AT_STAKE[meta.holdKind]) meta.atStake = AT_STAKE[meta.holdKind];
  if (stake) meta.atStake = stake;
  if (decision?.allow) {
    onWaive?.();
    meta.setting = decision.kind;
    if (decision.site) meta.settingSite = decision.site;
    return;
  }
  const kindGrant = kindFacts ? checkKindGrant(grants.active(meta.chat), policy, check, kindFacts) : check;
  if (kindGrant.outcome === 'allow' && 'grant' in kindGrant && typeof kindGrant.grant === 'string') {
    onWaive?.();
    meta.grantId = kindGrant.grant;
    return;
  }
  // SAME-ACTION: the user already approved this exact action for this caller and chat, and the agent asked again without
  // the id. It spends that approval (consume: single use, within its TTL, the same binding) instead of a second card.
  const granted = approvals.grantedFor(action, targetRef);
  if (granted) {
    const spent = spend(granted.id);
    meta.approved = String(granted.id);
    return spent;
  }
  const existing = approvals.pendingFor(action, targetRef);
  let picture: unknown;
  if (!existing && capture) {
    try { picture = await capture(); }
    catch (error) { log('approval capture unavailable:', /deadline|timeout|within 25 seconds/.test(errorMessage(error)) ? 'deadline exceeded' : 'bridge failed'); }
  }
  const remoteFacts = remoteScope ? { ...remoteScope, reason: check.reason } : undefined;
  const a = existing || approvals.hold({ kind, ...meta, oneShot: true, detail, action, reason: check.reason, rememberable: check.rememberable, picture, targetSelector: targetRef, remoteFacts, context: meta.context, binding,
    // GRANT-ORIGIN: the exact site a remembered permission or a test zone from this card would cover. Display only.
    scope: actionCover(meta, meta.chat, remoteScope?.pageURL),
    // KIND-CARD: the kind, and what the card may offer beyond Allow once (Always allow <kind> on <site>, grant rules).
    holdKind: meta.holdKind, ...(decision ? { choices: cardChoices(policy, decision) } : {}), ...(stake ? { stake } : {}),
    // AUTH-WAIT: only the existing grant-safe tier may wait longer, never money, sign-in or sends.
    extendedWait: remoteFacts !== undefined && remoteWaivable(policy, remoteFacts.pageURL, check, remoteFacts.scope) });
  if (existing) approvals.attach(existing, remoteFacts);
  throw new GateError('held', `held: ${check.reason}; approve ${a.id} in Gaddi, then repeat this call (with or without its id)`, approvalRef(a));
}
const browserMethods = new Set(['tabs', 'bookmarks', 'look', 'wait', 'html', 'screenshot', 'open', 'goto', 'back', 'click', 'type', 'press', 'hover', 'scroll', 'select', 'upload', 'eval', 'emulate', 'close', 'show', 'group', 'signin']);
const requiredString = (value: unknown, name: string) => { if (typeof value !== 'string' || !value) throw new Error(`${name} required`); return value; };
const HOLD = (reason: string): PolicyCheck => ({ outcome: 'hold', reason });
// Two checks of one action at two addresses: the stricter outcome wins, so neither the tab's own
// rules nor the acting document's can be escaped by acting through the other.
function strictest(first: PolicyCheck, second: PolicyCheck): PolicyCheck {
  const rank = { allow: 0, hold: 1, deny: 2 } as const;
  return rank[second.outcome] > rank[first.outcome] ? second : first;
}
// A list of names the extension gave the gates (SELECT-CHOICE, COMMIT-CHOICES, KEY-CHOICE). Absent is none; anything
// else than names refuses the action rather than judging less than the page holds.
function gateNames(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 2000 || value.some(name => typeof name !== 'string'))
    throw new Error(`chrome.describe must return ${field} as a list of names`);
  return value as string[];
}
// The address whose rules judge an action: an embedded document's own address when the action
// happens inside one, and only when it is an ordinary web page (an about:, blob: or data: frame
// has no site of its own, so the tab's address stands).
function actingURL(value: unknown, pageURL: string) {
  if (typeof value !== 'string' || !value) return pageURL;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : pageURL;
  } catch { return pageURL; }
}
function groupTitle(task: unknown, caller: string) {
  if (task !== undefined && typeof task !== 'string') throw new Error('group must be a string');
  const normalize = (value: string) => value.trim().replace(/\s+/gu, ' ');
  const name = normalize(normalize(task ?? '').replace(/^●\s*/u, ''));
  const label = normalize(caller) || 'unknown';
  if ([...name].length > 40) throw new Error('group must be at most 40 characters');
  if (/[\x00-\x1f\x7f]/u.test(name + label)) throw new Error('group and caller must not contain control characters');
  return AGENT_GROUP_PREFIX + (name ? `${name} · ` : '') + label;
}
function navigationURL(value: unknown) {
  const url = new URL(requiredString(value, 'url'));
  // Invariant: navigation cannot smuggle executable javascript/data URLs past eval gates.
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new GateError('denied', 'navigation requires http or https');
  }
  return url.href;
}
type IncomingTab = { discarded?: unknown; id?: unknown; tabId?: unknown; tab?: unknown; url?: unknown; title?: unknown; group?: unknown };
const tabFields = (value: unknown): IncomingTab | undefined => isRecord(value) ? value : undefined;
const tabObject = (value: unknown) => { const fields = tabFields(value); return tabFields(fields?.tab && typeof fields.tab === 'object' ? fields.tab : value); };
const tabId = (value: unknown) => { const tab = tabFields(value); return tab?.id ?? tab?.tabId ?? tab?.tab; };
const tabList = (value: unknown): unknown[] => { const list: unknown = Array.isArray(value) ? value : isRecord(value) ? value.tabs : undefined; if (!Array.isArray(list)) throw new Error('bridge returned invalid tabs'); return list; };
function tabURL(value: unknown): unknown {
  if (value === null || value === undefined) throw new TypeError('Cannot read properties of null or undefined');
  return tabFields(value)?.url;
}
function htmlResult(url: string, full: unknown) {
  if (typeof full !== 'string') throw new Error('bridge returned invalid HTML');
  const bytes = Buffer.from(full);
  let end = Math.min(bytes.length, HTML_LIMIT);
  while (end < bytes.length && end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return { url, html: bytes.subarray(0, end).toString('utf8'), untrusted: true, length: end, truncated: bytes.length > end };
}
const wrap = (url: string, text: string) => `[untrusted page content from ${url}]\n${text}\n[end of page content]`;

const noEffects = new Map<string, { tab: number; url: string; count: number }>();
function observeEffect(method: string, meta: CallMeta, result: unknown) {
  if (typeof meta.tab !== 'number') return;
  const key = JSON.stringify([meta.caller, meta.tab]), previous = noEffects.get(key);
  if (previous && previous.url !== meta.url || method === 'look' || method === 'screenshot') noEffects.delete(key);
  if (!['click', 'hover', 'type', 'press', 'select', 'scroll'].includes(method) || !isRecord(result) || typeof result.changed !== 'boolean') return;
  if (result.changed) { noEffects.delete(key); return; }
  const count = Math.min(3, (noEffects.get(key)?.count || 0) + 1);
  noEffects.delete(key); noEffects.set(key, { tab: meta.tab, url: String(meta.url), count });
  if (noEffects.size > 1024) noEffects.delete(noEffects.keys().next().value!);
  if (count >= 3) result.warning = '3 actions in a row changed nothing on this tab; look or take a screenshot before trying again.';
}
async function browserCall(method: string, params: IncomingParams, meta: CallMeta) {
  const session = touchSession(params, meta.caller);
  // Only chrome.describe can supply the description checked before dispatch.
  delete params.checkedDescription;
  // Invariant: resolve the active tab once, then describe and act on that exact tab through
  // the same bridge connection. Replacing/disconnecting the bridge invalidates the operation.
  const connection = bridge.connection();
  const deadline = Date.now() + 25000;
  const request = async (name: string, args: ChromeParams, until?: number) => {
    try { return await bridge.request('chrome.' + name, { ...args, browser: policy.browser }, connection, until); }
    catch (error) {
      if (errorMessage(error) === "Chrome's own pages cannot be driven") throw new GateError('denied', errorMessage(error));
      throw error;
    }
  };
  if (method === 'tabs') {
    const tabs = tabList(await request('tabs', {}));
    meta.tabs = tabs.map(t => ({ tab: tabId(t), url: cleanURL(tabURL(t)) }));
    for (const [key, entry] of noEffects) if (!tabs.some(t => tabId(t) === entry.tab)) noEffects.delete(key);
    return { tabs };
  }
  if (method === 'bookmarks') {
    if (params.query !== undefined && typeof params.query !== 'string') throw new Error('query must be a string');
    return request('bookmarks', params.query === undefined ? {} : { query: params.query });
  }
  if (['close', 'show', 'group'].includes(method)) {
    // Invariant: nothing closes the tab the user is looking at by omission. All tab
    // management requires explicit IDs and never resolves the active tab.
    const ids = method === 'show' ? [params.tab] : params.tabs;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100
      || ids.some(id => typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0)) throw new Error(method === 'show'
        ? 'tab must be a nonnegative integer' : 'tabs must contain 1 to 100 Chrome tab ids');
    const selected = [...new Set(ids.filter((id): id is number => typeof id === 'number'))];
    const args: ChromeParams = method === 'show' ? { tab: selected[0], ...(meta.ownerFocus ? { focus: true } : {}) } : { tabs: selected };
    if (method === 'group') args.group = groupTitle(requiredString(params.group, 'group'), meta.caller);
    const tabs = tabList(await request('tabs', {}));
    meta.tabs = selected.map(id => ({ tab: id, url: cleanURL(tabFields(tabs.find(t => tabId(t) === id))?.url) }));
    if (method === 'show') { meta.tab = selected[0]; meta.url = meta.tabs[0].url; }
    const result = await request(method, args);
    if (method === 'show') { rememberShown(selected[0]); handed.add(selected[0]); }
    if (method !== 'close') for (const id of selected) noteUse(id, grantSession(params));
    // Grouping existing tabs never grants ownership: these may be the user's tabs.
    if (method === 'close' && isRecord(result) && Array.isArray(result.closed)) {
      forgetClosed(result.closed);
    }
    return result;
  }
  if (method === 'open') {
    const url = navigationURL(params.url);
    const group = groupTitle(params.group, meta.caller);
    if (params.foreground !== undefined && typeof params.foreground !== 'boolean') throw new Error('foreground must be boolean');
    meta.url = url;
    await gate({ kind: method, meta, detail: url, action: { method, caller: meta.caller, url, group, foreground: params.foreground ?? false },
      check: zoneNavigation(checkNavigation(policy, url), url, meta), approval: params.approval,
      kindFacts: { acting: url, urls: [url], navigate: true } });
    const result = await request('open', { url, group, foreground: params.foreground === true });
    meta.tab = tabId(tabObject(result)); meta.url = tabObject(result)?.url || url;
    noteSite(grantSession(params), String(meta.url));
    if (typeof meta.tab === 'number' && Number.isSafeInteger(meta.tab) && meta.tab >= 0) {
      if (session.owned.size < SESSION_TAB_LIMIT) session.owned.add(meta.tab);
      if (params.foreground === true) { rememberShown(meta.tab); handed.add(meta.tab); }
      opened++; noteUse(meta.tab, grantSession(params));
    }
    return result;
  }
  // A refused upload never reaches Chrome; an allowed one is read once, now. The audit
  // names the file even when it is refused.
  if (method === 'upload' && typeof params.path === 'string') meta.upload = { name: path.basename(params.path) };
  const upload: UploadFile | undefined = method === 'upload' ? readUpload(params.path) : undefined;
  let tab;
  if (params.tab == null) tab = tabObject(await request('active', {}));
  else {
    if (typeof params.tab !== 'number' || !Number.isSafeInteger(params.tab) || params.tab < 0) throw new Error('tab must be a nonnegative integer');
    tab = tabFields(tabList(await request('tabs', {})).find(t => tabId(t) === params.tab));
  }
  const resolvedTab = tabId(tab);
  if (typeof resolvedTab !== 'number' || !Number.isSafeInteger(resolvedTab) || typeof tab?.url !== 'string') throw new Error('chrome tab not found or missing URL');
  let pageURL = tab.url;
  meta.tab = resolvedTab; meta.url = pageURL;
  // TAB-LIFECYCLE: marked before the action runs, so a call that fails halfway (a form half typed) still keeps its tab.
  if (!(DISPOSABLE_METHODS.has(method) || method === 'eval' && params.write !== true)) rememberShown(resolvedTab);
  noteUse(resolvedTab, grantSession(params));
  noteSite(grantSession(params), pageURL);
  // The chat's session grant is the one place a hold becomes an allow. A click or a key that
  // happens inside an embedded document is judged on THAT document's address: the site that
  // acts is the one a grant, a zone, a refused host or a protected address must name.
  let grantId: string | undefined, zone: string | undefined, sandbox = false, allowance: string | undefined;
  // What remote approval will judge again if this call becomes a hold: the page as it is now, with its query
  // (a query can make a page protected), and the same raw name and destination the grant scan reads.
  let remoteScope: Omit<RemoteFacts, 'reason'> | undefined;
  const grantCheck = (held: PolicyCheck, scope: GrantScope, scopeURL = pageURL) => {
    const decision = checkGrant(grants.active(grantSession(params)), policy, scopeURL, held, scope);
    grantId = decision.grant;
    remoteScope = { pageURL: scopeURL, scope };
    if (decision.outcome !== 'hold') return decision;
    // SANDBOX: the user's sandbox, for every caller. An embedded document is judged with the tab around it (FRAME-SCOPE).
    const boxed = checkSandbox(policy, scopeURL, held, { ...scope, ...(scopeURL !== pageURL ? { tab: pageURL } : {}) });
    if (boxed.sandbox) { zone = boxed.zone; sandbox = true; return boxed; }
    // GITHUB-OWN: the user's standing allowance on their own GitHub accounts, for every caller.
    const owned = checkGitHubOwn(policy, scopeURL, held, scope);
    if (owned.allowance) { allowance = owned.allowance; return owned; }
    // TEST-ZONE: the user's standing choice for a whole site, for every caller (a CLI call included).
    const zoned = checkZone(policy, scopeURL, held, scope);
    zone = zoned.zone;
    return zoned;
  };
  if (params.download !== undefined && method !== 'click') throw new Error('download applies only to click');
  const download = params.download === undefined ? undefined : downloadTarget(params.download);
  if (download && params.frameId !== undefined) throw new Error('Generated-download capture currently supports the top document only');
  const args: ChromeParams = { tab: resolvedTab };
  // A document inside the tab, named by what `look` listed. Every action on it then
  // resolves selectors and checks inside that document instead of the tab's own page.
  if (params.frameId !== undefined) {
    // html is the broker's own read behind browser_read; it takes a frame as look does.
    if (![...FRAME_TOOLS, 'html'].includes(method))
      throw new Error('frameId applies only to an action inside a tab');
    // Frames are numbered by Chrome; 0 is the tab itself, which needs no frameId.
    if (typeof params.frameId !== 'number' || !Number.isSafeInteger(params.frameId) || params.frameId < 1)
      throw new Error('frameId must be a positive integer from look');
    args.frameId = params.frameId;
  }
  // A close-up is a region of one document, so it needs that document; an unbounded rectangle would
  // be a full-page capture wearing another name.
  if (params.zoom !== undefined) {
    const zoom = params.zoom;
    if (args.frameId === undefined) throw new Error('zoom is a region of an embedded document: give frameId too');
    if (!isRecord(zoom) || !['x', 'y', 'width', 'height'].every(k => typeof zoom[k] === 'number' && Number.isFinite(zoom[k])))
      throw new Error('zoom must be an object with numeric x, y, width and height, in the document own pixels');
    const area = { x: zoom.x as number, y: zoom.y as number, width: zoom.width as number, height: zoom.height as number };
    if (area.width < 8 || area.height < 8 || area.width > 4000 || area.height > 4000 || area.x < 0 || area.y < 0)
      throw new Error('zoom must be a region at least 8 by 8 and at most 4000 by 4000, inside the document');
    args.zoom = area;
  }
  // A point in the tab's own viewport, as a screenshot shows it: the place the user would
  // click. It is never combined with frameId, because the extension follows it into whichever
  // document it falls in; naming a frame as well could only disagree with that.
  const at = method === 'click' && params.at !== undefined ? pointParam(params.at) : undefined;
  if (at) {
    if (args.frameId !== undefined) throw new Error('at is a point in the tab, so it takes no frameId: give at, or frameId with a selector');
    args.at = at;
  }
  // DRAG-HOLD: a click that keeps the button down. A drag goes from the point `at` to the point `to` (both in the tab's
  // viewport, as a screenshot shows them: a reference would be scrolled into view and move the other point); `holdMs`
  // keeps the button down that long, and a drag moves through that time.
  if (method !== 'click' && (params.to !== undefined || params.holdMs !== undefined)) throw new Error('to and holdMs apply only to click');
  const to = method === 'click' && params.to !== undefined ? pointParam(params.to) : undefined;
  if (to && !at) throw new Error('a drag goes from one point to another: give at:{x,y} for its start with to:{x,y}');
  if (params.holdMs !== undefined && (typeof params.holdMs !== 'number' || !Number.isSafeInteger(params.holdMs) || params.holdMs < 1 || params.holdMs > HOLD_MS_MAX))
    throw new Error(`holdMs must be a whole number of milliseconds from 1 to ${HOLD_MS_MAX}`);
  const holdMs = method === 'click' ? params.holdMs : undefined;
  if ((to || holdMs) && params.download !== undefined) throw new Error('download applies to a plain click, not a drag or hold');
  if (to) args.to = to;
  if (holdMs) args.holdMs = holdMs;
  if (method === 'click' && params.save !== undefined) return captureSecret({ params, meta, args, request, resolvedTab, pageURL });
  if (method === 'signin') {
    let site = '';
    // OWNER-NEEDED: every sign-in answer passes here, so a needs_you the user must act on is noticed (once per tab and
    // step) and a later signed_in on the same tab withdraws it. OWNER-DONE: while a notice is live for the tab, the agent
    // is also told how to wait for the user; the outcome and reason it gets are unchanged.
    const finish = (result: SigninResult) => {
      meta.signin = result;
      const notice = ownerNotices.signin(resolvedTab, result, grantSession(params));
      if (notice) { rememberShown(resolvedTab); handed.add(resolvedTab); }
      return ownerNotices.live(resolvedTab) ? { ...result, owner: OWNER_WAIT_HINT } : result;
    };
    try {
      try { site = signinSite(pageURL); }
      catch { return finish({ outcome: 'failed', site, step: 'signin', reason: 'Sign-in needs an HTTPS page (or a local http one) in the tab' }); }
      // Wrong arguments get their own reason, not the generic refusal below: an agent that reads "site refused" stops
      // and hands the sign-in to the user.
      if (params.signup !== undefined && typeof params.signup !== 'boolean') return finish({ outcome: 'failed', site, step: 'signin', reason: 'signup must be true or false' });
      if (params.submit !== undefined && typeof params.submit !== 'boolean') return finish({ outcome: 'failed', site, step: 'signin', reason: 'submit must be true or false' });
      const creating = params.create !== undefined, signup = creating || params.signup === true;
      // SIGNIN-SUBMIT: an ordinary login always submits itself (runSignin presses Enter in the password field and waits
      // for the page to confirm), inside the same sign-in decision. So submit:true there asks for nothing more and is
      // accepted as said; only a sign-up stops at "filled" and needs submit:true to press its button (submitSignup).
      if (creating && (params.item !== undefined || !isRecord(params.create) || typeof params.create.title !== 'string'
        || !params.create.title.trim() || params.create.title.length > 160 || typeof params.create.username !== 'string'
        || !params.create.username.trim() || params.create.username.length > 320
        || typeof params.create.vault!=='string' || !/^[a-z0-9]{26}$/.test(params.create.vault)
        || Object.keys(params.create).some(key=>!['title','username','vault'].includes(key)))) return finish({ outcome: 'failed', site, step: 'signin',
        reason: 'create needs exactly {title, username, vault} (vault: a 26-character 1Password vault ID) and no item' });
      if (creating && checkSignin(policy,site).outcome==='deny') return finish({outcome:'failed',site,reason:'Site refused'});
      let item;
      if (creating) item = { id: 'new', title: String((params.create as Record<string, unknown>).title), urls: [site] };
      else {
        let logins;
        const listed = Date.now();
        try { logins = await listLogins(); }
        catch (error) { return finish({ outcome: 'needs_you', site, step: '1password', reason: PASSWORD_UNAVAILABLE,
          ...opDiagnostic('1password', error, Date.now() - listed, 'list-malformed') }); }
        const selection = chooseLogin(logins, site, params.item);
        if (selection.outcome !== 'selected') return finish(selection);
        item = selection.item;
      }
      const title = cleanDetail(creating ? `Create new login: ${item.title} (${String((params.create as Record<string, unknown>).username)}), vault ${String((params.create as Record<string, unknown>).vault)}` : item.title);
      try {
        await gate({ kind: 'signin', meta, detail: title,
          check: creating ? creationCheck(site) : checkSignin(policy, site), approval: params.approval,
          // A login is filled into the page that is open, so the page's own address is judged too: a password fill on a
          // payment or account page carries that kind and asks, whatever the sign-in switch says.
          kindFacts: { acting: pageURL, urls: [site + '/', pageURL] },
          action: { method: 'signin', caller: meta.caller, url: pageURL, tab: resolvedTab, item: item.id, title, site, signup,
            ...(creating ? { create: params.create } : {}) } });
      } catch (error) {
        if (error instanceof GateError && error.code === 'held' && error.approval) return finish({ outcome: 'needs_you', site,
          item_title: title, step: 'approval', reason: `held: the owner approves ${String(error.approval.id)} in Gaddi (Touch ID); ask them, then retry with approval=${String(error.approval.id)}` });
        return finish({ outcome: 'failed', site, item_title: title, step: 'approval', reason: 'Sign-in approval refused or invalid' });
      }
      // Creation is a separate signed operation; refused/protected sites still win.
      if (creating) {
        const protection = checkSignin(policy, site);
        if (protection.outcome === 'deny') return finish({ outcome: 'failed', site, reason: 'Site refused' });
        const probe = await request('signinProbe', { tab: resolvedTab, signin: { site, signup: true } });
        if (!isRecord(probe) || probe.challenge || !probe.password || signinSite(probe.url) !== site)
          return finish({ outcome: 'needs_you', site, reason: 'No supported signup form. No item created.' });
        try { item = await createLogin(site, params.create); }
        catch { return finish({ outcome: 'needs_you', site, step: '1password', item_title: item.title,
          reason: `${PASSWORD_UNAVAILABLE} Check for the new item before retrying creation; a timed-out save may have completed.` }); }
      }
      // The bridge connection and tab remain pinned while op and the page advance.
      const filled = await runSignin({ site, item, signup, request: (name, values, deadline) => bridge.request('chrome.' + name, { ...values, tab: resolvedTab }, connection, deadline),
        remember: value => signinSecrets.remember(resolvedTab, [value]) });
      if (params.submit !== true || filled.outcome !== 'filled') return finish(filled);
      return finish(await submitSignup(filled, resolvedTab, site, params, meta, request));
    } catch {
      return finish({ outcome: 'failed', site, step: 'signin', reason: 'Sign-in unavailable or site refused' });
    }
  }
  if (['click', 'type', 'press', 'select', 'scroll', 'hover', 'upload'].includes(method)) args.version = versionParam(params.version);
  if (method === 'look' && params.visible !== undefined) {
    if (typeof params.visible !== 'boolean') throw new Error('visible must be boolean');
    args.visible = params.visible;
  }
  if (method === 'wait') {
    const result = await request('wait', { ...args, ...waitParams(params) });
    if (isRecord(result) && typeof result.url === 'string') meta.url = result.url;
    return result;
  }
  let targetSelector: string | undefined;
  let check: PolicyCheck = { outcome: 'allow' }, detail = method, gateKind = method, guarded = false;
  // KIND-TABLE: what this action's kinds are judged from, set by each branch that can hold; and, for a writing script, how
  // a waiver reaches the script guard (KIND-SCRIPT-SEAM).
  let kindFacts: KindFacts | undefined, onWaive: (() => void) | undefined;
  let guardAskKey: string | undefined, guardStake: string | undefined;
  // Names judged together on the document that acts and on the tab around it; neither's rules can be escaped.
  const judgeNames = (names: string[], control: { choice?: boolean; commit?: boolean }, scopeURL: string) => {
    const own = checkNames(policy, hostOf(scopeURL), names, control);
    if (scopeURL === pageURL) return own;
    const around = checkNames(policy, hostOf(pageURL), names, control);
    return { check: strictest(own.check, around.check), held: [...new Set([...own.held, ...around.held])] };
  };
  const quoted = (names: string[]) => names.slice(0, 3).map(name => `“${cleanDetail(name)}”`).join(', ') + (names.length > 3 ? ', …' : '');
  let secretFill: { item: LoginItem; target: NonNullable<ChromeParams['fill']> } | undefined;
  // SECRET-FILL-ELSEWHERE: the card's one line naming where the password comes from and where it goes.
  let fillStake: string | undefined;
  if (['click', 'type', 'hover', 'select', 'upload'].includes(method) && !at) args.selector = requiredString(params.selector, 'selector');
  if (params.write !== undefined && method !== 'eval') throw new Error('write applies only to eval');
  if (method === 'click' || method === 'type') {
    const info = await request('describe', { ...args, ...(method === 'type' ? { denySelectors: policy.deny.type_into || [] } : {}) });
    if (!isRecord(info) || typeof info.name !== 'string' || typeof info.tag !== 'string') throw new Error('bridge returned invalid element description');
    // The document that would act: the frame when the action happens inside an embedded page.
    const scopeURL = actingURL(info.frameUrl, pageURL);
    if (download && scopeURL!==pageURL) throw new Error('Generated-download capture currently supports the top document only');
    if (method === 'click') {
      if (typeof info.href !== 'string') throw new Error('chrome.describe must return href');
      // A point click keeps its point: substituting the element's reference would click
      // its centre, which is exactly what the point exists to avoid.
      targetSelector = at ? undefined : typeof info.selector === 'string' ? info.selector : args.selector;
      // CONTAINER-VERB: a panel whose name is the text of the controls inside it is not each of those controls.
      const control = { choice: info.choice === true, container: info.choice !== true && isContainer(info.name, info.controls) };
      // A point over a document the extension cannot inspect has no name to judge, so the
      // owner decides: the point is still the click they were shown.
      check = info.blind === true ? HOLD('click inside an embedded document Gaddi cannot inspect')
        : checkClick(policy, hostOf(scopeURL), info.name, control);
      // Neither the tab's own rules nor the acting document's can be escaped: the stricter wins.
      if (info.blind !== true && scopeURL !== pageURL) check = strictest(check, checkClick(policy, hostOf(pageURL), info.name, control));
      // COMMIT-CHOICES: a button carries out the choices that are on where it acts ("Delete files older than a month",
      // then "Save"): an instruction among them holds the button as its own name would.
      if (info.blind !== true && info.committed !== null && !Array.isArray(info.committed)) throw new Error('chrome.describe must return committed');
      const committed = gateNames(info.committed ?? undefined, 'committed');
      const commit = info.blind === true ? { check: { outcome: 'allow' } as PolicyCheck, held: [] } : judgeNames(committed, { commit: true }, scopeURL);
      check = strictest(check, commit.check);
      // DRAG-HOLD invariant: a drag is judged on what it picks up (the click above) and on where it lets go: the control
      // under the end point is judged as a click on it would be, on its own document and on the tab, and a drop target
      // named like a bin ("Trash", "Bin", "Cestino") is a delete. Both are bound, so the approved drag drops there or not
      // at all. A drop into another document than the start, or one Gaddi cannot inspect, waits for the user.
      let drop: { name: string; frame: { id: number; origin: string; document: string } } | undefined;
      if (to) {
        const dropped = await request('describe', { ...args, at: to });
        if (!isRecord(dropped) || typeof dropped.name !== 'string' || typeof dropped.origin !== 'string' || typeof dropped.documentId !== 'string')
          throw new Error('chrome.describe must return the name, origin and documentId of the drop point');
        const dropURL = actingURL(dropped.frameUrl, pageURL);
        const frameOf = { id: typeof dropped.frameId === 'number' ? dropped.frameId : 0, origin: String(dropped.origin), document: String(dropped.documentId) };
        drop = { name: dropped.name, frame: frameOf };
        const startFrame = { id: typeof info.frameId === 'number' ? info.frameId : 0, document: String(info.documentId) };
        const dropCheck = dropped.blind === true ? HOLD('drop inside an embedded document Gaddi cannot inspect')
          : frameOf.id !== startFrame.id || frameOf.document !== startFrame.document ? HOLD('drag from one document into another')
          : strictest(strictest(checkClick(policy, hostOf(dropURL), dropped.name), checkClick(policy, hostOf(pageURL), dropped.name)),
            dropsInBin(dropped.name) ? HOLD('verb:delete') : { outcome: 'allow' });
        check = strictest(check, dropCheck);
      }
      const destination = info.href ? new URL(info.href, scopeURL).href : '';
      const generated = download && /^(?:blob:|filesystem:)/.test(destination);
      if (generated && new URL(destination.replace(/^filesystem:/, '')).origin !== new URL(scopeURL).origin)
        throw new GateError('denied', 'Generated download belongs to a different site');
      if (check.outcome === 'allow' && info.href && !generated) check = checkNavigation(policy, navigationURL(destination));
      if (check.outcome === 'allow' && scopeURL !== pageURL) check = checkNavigation(policy, navigationURL(scopeURL));
      kindFacts = { name: [info.name, ...commit.held, ...(drop ? [drop.name] : [])].join(' ; '), acting: scopeURL, urls: [scopeURL, pageURL, destination || undefined] };
      check = checkRememberedSend(policy, scopeURL, method, check, info.name, destination);
      // A grant reads every name the click acts on, so a granted "delete" never carries an ungranted choice with it.
      check = grantCheck(check, { kind: 'click', name: [info.name, ...commit.held, ...(drop ? [drop.name] : [])].join(' ; '), destination }, scopeURL);
      detail = `${cleanDetail(info.name)}${commit.held.length ? `, with ${quoted(commit.held)} chosen` : ''}`
        + `${at ? ` at ${at.x},${at.y}` : ''}${scopeURL !== pageURL ? ` in ${cleanURL(scopeURL)}` : ''}`
        + `${info.href ? ' -> ' + cleanURL(destination) : ''}`;
      // DRAG-HOLD: the card says it is a drag or a hold, where it lets go and for how long.
      if (to && drop) detail = `drag ${detail} to ${cleanDetail(drop.name) || 'the page'} at ${to.x},${to.y}${holdMs ? ` over ${holdMs} ms` : ''}`;
      else if (holdMs) detail = `hold ${detail} for ${holdMs} ms`;
      if (at) meta.point = { x: at.x, y: at.y, ...(scopeURL !== pageURL ? { frame: cleanURL(scopeURL) } : {}) };
      if (to) meta.to = { x: to.x, y: to.y };
      if (holdMs) meta.holdMs = holdMs;
      // FRAME-BIND: a point click is bound to the document it landed in: Chrome's frame id (0 is the tab itself), that
      // document's own origin and Chrome's document id. A selector click inside a frame is bound to that frame's origin.
      if (at && (typeof info.origin !== 'string' || typeof info.documentId !== 'string')) throw new Error('chrome.describe must return origin and documentId for a point');
      if (!at && args.frameId !== undefined && typeof info.origin !== 'string') throw new Error('chrome.describe must return origin inside a frame');
      const frame = at ? { frame: { id: typeof info.frameId === 'number' ? info.frameId : 0, origin: String(info.origin), document: String(info.documentId) } }
        /* FRAME_BIND_TEST_POINT */ : args.frameId !== undefined ? { origin: String(info.origin) } : {};
      const transaction = transactionFact(info.transaction, info.blind !== true);
      // Bind the resolved accessible name and destination too, so a changed button requires new approval.
      args._description = { name: info.name, href: info.href, ...(Array.isArray(info.committed) ? { committed } : {}), ...frame,
        ...(transaction ? { transaction } : {}), ...(drop ? { drop } : {}) };
    } else if (params.secret !== undefined) {
      // SECRET-FILL: the password of one 1Password login goes from op straight into one password field of the site that
      // login belongs to. The agent names the item; it never sees, sends or receives the value. The same rule as a
      // sign-in judges it (remembered site, test zone, or the user's approval), with the same card.
      if (params.text !== undefined || params.mode !== undefined) throw new Error('secret fills the whole field: give secret or text, and no mode');
      if (typeof params.secret !== 'string' || !params.secret.trim() || params.secret.length > 200) throw new Error('secret must name a 1Password item (title or ID)');
      if (args.frameId !== undefined) throw new Error('secret fills a password field of the tab itself, not inside an embedded document');
      if (info.password !== true) throw new Error('secret fills only a password field; type the other fields with text');
      if (typeof info.selector !== 'string' || !/^@[A-Za-z0-9_-]{6}:[0-9a-z]+$/.test(info.selector)
        || typeof info.documentId !== 'string' || !info.documentId || (info.passwordForm !== null && typeof info.passwordForm !== 'string'))
        throw new Error('1Password fill requires an updated Gaddi extension that can identify the password field and form');
      targetSelector = info.selector;
      const site = signinSite(pageURL);
      const target = { site, url: pageURL, documentId: info.documentId, form: info.passwordForm };
      let logins;
      try { logins = await listLogins(); } catch { throw new Error(PASSWORD_UNAVAILABLE); }
      const selection = chooseLogin(logins, site, params.secret);
      // SECRET-FILL-ELSEWHERE: the agent named one login that belongs to another site (a reviewer's demo account typed
      // into a review form). Instead of refusing, the user decides that one fill on a card naming the login, the site it
      // is saved for and this page. Invariants: it always asks; no switch, kind grant, session grant, remembered sign-in
      // site, test zone or sandbox waives it (no kindFacts, no grantCheck, not checkSignin); the card is not a sign-in
      // card (gate kind 'type'), so it offers no Always allow and is not answerable from the phone (remote.ts eligible);
      // its approval is single use and bound to the item, the field and the page (the action hash). The value is read
      // only after the approval and never reaches the agent, as for SECRET-FILL.
      const named = selection.outcome === 'failed' ? logins.filter(item => item.id === params.secret || item.title === params.secret) : [];
      if (named.length > 1) throw new Error('several logins have that title and none is saved for this site: name one by its 1Password item ID');
      if (named.length === 1) {
        const item = named[0];
        const hosts = [...new Set(item.urls.map(url => { try { return new URL(url).host; } catch { return ''; } }).filter(Boolean))];
        const savedFor = hosts.length ? hosts.slice(0, 3).join(', ') + (hosts.length > 3 ? ', …' : '') : 'no website';
        // The page's own origin: the extension refuses the fill if the tab has moved since the decision (content.ts).
        secretFill = { item, target };
        check = { outcome: 'hold', reason: 'fill a password saved for another site' };
        gateKind = 'type';
        // Signed with the card: the login and where it is saved. The page is the card's place line and the action's url.
        detail = cleanDetail(`the password of ${item.title}, saved for ${savedFor}`);
        fillStake = cleanDetail(`A password saved for ${savedFor} goes into ${cleanURL(pageURL)}. Gaddi types it; the agent never sees it.`);
      } else {
        if (selection.outcome === 'failed') throw new Error('No 1Password login has that title or ID in the vaults agents can read (Automation or Shared)');
        if (selection.outcome !== 'selected') throw new Error(selection.outcome === 'choose' ? `several logins match: ${selection.reason}` : String(selection.reason));
        secretFill = { item: selection.item, target };
        check = checkSignin(policy, site);
        gateKind = 'signin';
        kindFacts = { acting: pageURL, urls: [site + '/', pageURL] };
        detail = cleanDetail(`Fill the password of ${selection.item.title}`);
      }
    } else {
      if (typeof params.text !== 'string') throw new Error('text must be a string');
      if (typeof info.type !== 'string' || typeof info.autocomplete !== 'string') throw new Error('chrome.describe must return type and autocomplete');
      const simple = /^(?:[a-z]+|[a-z]*\[(?:type|autocomplete)=["']?[^"'\]]+["']?\])$/i;
      if ((policy.deny.type_into || []).some(sel => !simple.test(sel.trim())) && !Array.isArray(info.matched)) throw new Error('chrome.describe must return matched denySelectors');
      if (params.mode !== undefined) {
        if (params.mode !== 'replace' && params.mode !== 'append') throw new Error('mode must be replace or append');
        args.mode = params.mode;
      }
      check = checkType(policy, info); args.text = params.text; detail = args.selector!;
      // Typed text never reaches a password field, but a password still can: say how, so the agent asks for the fill
      // instead of asking the user to type it.
      if (check.outcome === 'deny' && info.password === true) throw new GateError('denied', `denied: ${check.reason} (no approval path); typed text never goes into a password field. `
        + 'Fill it with secret:<1Password item title or ID> instead: Gaddi types the password from 1Password, and the owner approves that in Gaddi when it asks');
    }
  } else if (method === 'press') {
    args.key = requiredString(params.key, 'key');
    // KEY-EFFECT: Cmd/Ctrl+Enter submits as Enter does (KEY-CHOICE judges both alike). Shift+Enter and Alt+Enter insert a
    // newline in a field, so they are not Enter here.
    const enter = /^(?:(?:meta|command|cmd|control|ctrl)\+)*(?:enter|return)$/i.test(args.key);
    const modEnter = enter && !/^(?:enter|return)$/i.test(args.key);
    // KEY-CHOICE: Space presses the focused button as Enter does; Tab and Escape only move the focus or close.
    const space = /^(?:(?:alt|control|ctrl|meta|command|cmd|shift)\+)*(?: |space|spacebar)$/i.test(args.key);
    const moves = /^(?:shift\+)?(?:tab|escape|esc)$/i.test(args.key);
    // KEY-EFFECT: Delete and Backspace (any modifiers) with no text field focused delete what is selected on the page.
    const deleteKey = /^(?:(?:alt|control|ctrl|meta|command|cmd|shift)\+)*(?:delete|backspace)$/i.test(args.key);
    // Every key is judged on what holds the focus: a key picks options, toggles choices and presses buttons too.
    const info = await request('describe', { ...args, selector: ':focus' });
    if (!isRecord(info) || typeof info.submitName !== 'string') throw new Error('chrome.describe must return submitName');
    if (!Array.isArray(info.keyChoices) || typeof info.spaceName !== 'string') throw new Error('chrome.describe must return keyChoices and spaceName');
    const keyChoices = gateNames(info.keyChoices, 'keyChoices'), enterCommits = gateNames(info.enterCommits, 'enterCommits');
    const spaceCommits = gateNames(info.spaceCommits, 'spaceCommits');
    // Space on a focused button is that button's press; Enter is the focused control's or its form's.
    const submitName = enter ? info.submitName : space ? info.spaceName : '';
    targetSelector = typeof info.selector === 'string' ? info.selector : ':focus';
    // A key inside an embedded document acts on that document's own site.
    const scopeURL = actingURL(info.frameUrl, pageURL);
    if (submitName) {
      const denied = strictest(checkClick(policy, hostOf(pageURL), submitName), checkClick(policy, hostOf(scopeURL), submitName));
      if (denied.outcome === 'deny') check = denied;
    }
    // A key's own rules apply on the tab and on the document that acts; neither can be escaped.
    // Space on a button is judged by the button's name exactly as Enter on it would be; Cmd/Ctrl+Enter as Enter is.
    const keyRules = (host: string) => strictest(checkPress(policy, host, args.key!, submitName),
      (space || modEnter) && submitName ? checkPress(policy, host, 'Enter', submitName) : { outcome: 'allow' });
    check = strictest(check, keyRules(hostOf(pageURL)));
    // The page says what holds the focus: a field, a select or an editable region (roleOf names one textbox) takes text.
    const editable = ['textarea', 'select'].includes(String(info.tag).toLowerCase())
      || ['textbox', 'searchbox', 'combobox', 'spinbutton'].includes(String(info.role).toLowerCase());
    // KEY-EFFECT invariant: with no text field focused, Delete/Backspace is held as a delete and a key in the site table
    // (policy.ts SITE_KEYS, exact host) as its verb. The reason is the Enter-submits verb reason, so a test zone, a delete
    // grant and the phone treat it exactly as they treat a delete they may waive, and nothing else. Every other key with
    // no text field focused (Cmd+K, `/`, `?`, j, k, e, Escape, arrows) runs, audited like every action.
    const keyVerb = editable ? undefined : deleteKey && policy.off !== true ? 'delete'
      : siteKeyVerb(policy, hostOf(pageURL), args.key) ?? (scopeURL !== pageURL ? siteKeyVerb(policy, hostOf(scopeURL), args.key) : undefined);
    if (keyVerb) check = strictest(check, HOLD(`enter-submits:${keyVerb}`));
    if (scopeURL !== pageURL) {
      check = strictest(check, keyRules(hostOf(scopeURL)));
      check = strictest(check, checkNavigation(policy, navigationURL(scopeURL)));
    }
    // KEY-EFFECT: Cmd/Ctrl+Enter in a text field presses the send button of its composer (the nearest form or dialog), so
    // each visible button there is judged as its click would be; a held one holds the key under that button's verb.
    // Invariant: this page evidence only ever adds a hold (strictest); no fact the page gives here can clear one.
    if (modEnter && editable && info.composer !== undefined && !Array.isArray(info.composer)) throw new Error('chrome.describe must return composer');
    const composer = modEnter && editable ? gateNames(info.composer ?? undefined, 'composer') : [];
    const composed = judgeNames(composer, {}, scopeURL);
    // The choices this key could turn on (KEY-CHOICE) and the ones the press would send (COMMIT-CHOICES), each read
    // as its click would be. A press hold carries the Enter reason, so grants and zones treat it as they treat Enter.
    const picked = moves ? { check: { outcome: 'allow' } as PolicyCheck, held: [] as string[] } : judgeNames(keyChoices, { choice: true }, scopeURL);
    const sent = judgeNames(enter ? enterCommits : space ? spaceCommits : [], { commit: true }, scopeURL);
    for (const judged of [picked.check, sent.check]) check = strictest(check, judged.outcome === 'hold' && judged.reason?.startsWith('verb:')
      ? { outcome: 'hold', reason: 'enter-submits:' + judged.reason.slice('verb:'.length) } : judged);
    const held = [...new Set([...picked.held, ...sent.held])];
    // When the composer's button is the only hold, the key is that button's click: remembered sends, grants and zones
    // read it as the click on that button. Alongside any other hold it adds its names, so a mixed press stays held.
    const asButton = composed.check.outcome === 'hold' && check.outcome === 'allow';
    if (asButton) check = composed.check;
    else check = strictest(check, composed.check.outcome === 'hold' && composed.check.reason?.startsWith('verb:')
      ? { outcome: 'hold', reason: 'enter-submits:' + composed.check.reason.slice('verb:'.length) } : composed.check);
    const gateName = [submitName, ...held, ...composed.held].filter(Boolean).join(' ; ');
    kindFacts = { name: gateName, acting: scopeURL, urls: [scopeURL, pageURL] };
    if (asButton) check = checkRememberedSend(policy, scopeURL, 'click', check, composed.held.join(' ; '));
    check = checkRememberedSend(policy, scopeURL, method, check, submitName);
    check = grantCheck(check, { kind: asButton ? 'click' : 'press', name: gateName }, scopeURL);
    detail = held.length ? `${args.key}, with ${quoted(held)} ${sent.held.length ? 'chosen' : 'within reach'}`
      : composed.held.length ? `${args.key}, which sends with ${quoted(composed.held)}`
      : keyVerb ? `Key "${args.key}" with no text field focused (${keyVerb})` : args.key;
    // Bound as judged; a fact that is empty or absent is left out, so a plain key keeps its existing action and wire shape.
    const transaction = transactionFact(info.transaction, true);
    const bound = { ...(enter ? { submitName: info.submitName } : {}), ...(keyChoices.length ? { keyChoices } : {}),
      ...(transaction ? { transaction } : {}),
      ...(space && info.spaceName ? { spaceName: info.spaceName } : {}),
      ...(enter && info.enterCommits !== undefined ? { enterCommits } : {}), ...(space && info.spaceCommits !== undefined ? { spaceCommits } : {}),
      ...(modEnter && editable && info.composer !== undefined ? { composer } : {}) };
    if (Object.keys(bound).length) args._description = bound;
  } else if (method === 'goto') {
    args.url = navigationURL(params.url); detail = args.url; check = zoneNavigation(checkNavigation(policy, args.url), args.url, meta);
    kindFacts = { acting: args.url, urls: [args.url], navigate: true };
  } else if (method === 'eval') {
    args.expression = requiredString(params.expression, 'expression');
    if (params.write !== undefined && typeof params.write !== 'boolean') throw new Error('write must be boolean');
    // EVAL-READONLY: the extension runs a script read-only unless this call carries write. A script that writes can
    // click, submit, send and navigate in ways no gate can read, so it is the user's call every time: held for this
    // exact script (no grant, zone, sandbox, remembered site or phone answers it). With the gates off it runs as before.
    const write = params.write === true || policy.off === true;
    check = checkEval(policy, args.expression, write);
    if (write) {
      if (check.outcome === 'hold' && args.expression.length > EVAL_WRITE_LIMIT)
        throw new Error(`a script to approve must be at most ${EVAL_WRITE_LIMIT} characters, so the card can show all of it`);
      args.write = true; detail = args.expression;
      guardAskKey = guardScriptKey(meta, resolvedTab, pageURL, args.expression);
      // SCRIPT-GUARD-ASK: with no facts no switch, site entry or grant applies (KIND-TABLE), so this call is held for its card.
      // Only a call that a switch, a site entry or a grant would waive loses its facts: where the page's own kind asks
      // anyway (the tab is now on a money or account page), the card keeps that kind and its line.
      const askUser = (guardRefusedScripts.get(guardAskKey) ?? 0) > Date.now() /* SCRIPT_GUARD_ASK_TEST_POINT */;
      const facts: KindFacts = { acting: pageURL, urls: [pageURL] }, evalCheck = check;
      const granted = () => { const g = checkKindGrant(grants.active(meta.chat), policy, evalCheck, facts); return g.outcome === 'allow' && 'grant' in g && typeof g.grant === 'string'; };
      if (askUser && evalCheck.outcome === 'hold' && (decideKind(policy, evalCheck, facts).allow || granted())) guardStake = GUARD_ASK_STAKE;
      else kindFacts = facts;
      // KIND-SCRIPT-SEAM. Invariant: a writing script runs without a card only under the script guard (SCRIPT-GUARD).
      // The gate calls this at the one place a switch, a site entry or a grant waives the hold. It is never called for
      // a deny (the gate refuses first), for a call that carries the user's approval (the card's script runs as
      // approved, unguarded), or on a money or account address, a deny-rule host or an address the user protected
      // (those kinds never allow).
      onWaive = () => { guarded = true; meta.reason = 'script-guard'; };
    }
  } else if (method === 'select') {
    if (typeof params.value !== 'string') throw new Error('value must be a string'); args.value = params.value;
    // SELECT-CHOICE: a page can act the moment its select changes, so the option this value picks, and the select's
    // own name, are judged as a click on that choice would be (CHOICE-PROSE), on the document that holds the select.
    const info = await request('describe', args);
    if (!isRecord(info) || typeof info.name !== 'string' || !Array.isArray(info.chosen)) throw new Error('chrome.describe must return the select name and chosen option');
    const chosen = gateNames(info.chosen, 'chosen');
    targetSelector = typeof info.selector === 'string' ? info.selector : args.selector;
    const scopeURL = actingURL(info.frameUrl, pageURL);
    const judged = judgeNames([info.name, ...chosen], { choice: true }, scopeURL);
    check = judged.check;
    if (check.outcome === 'allow' && scopeURL !== pageURL) check = checkNavigation(policy, navigationURL(scopeURL));
    kindFacts = { name: [info.name, ...chosen].join(' ; '), acting: scopeURL, urls: [scopeURL, pageURL] };
    check = grantCheck(check, { kind: 'click', name: [info.name, ...chosen].join(' ; ') }, scopeURL);
    detail = `${cleanDetail(chosen[0] ?? params.value)}${info.name ? ` (${cleanDetail(info.name)})` : ''}`
      + `${scopeURL !== pageURL ? ` in ${cleanURL(scopeURL)}` : ''}`;
    args._description = { name: info.name, href: typeof info.href === 'string' ? info.href : '', chosen };
  } else if (method === 'scroll') {
    if (params.selector !== undefined) args.selector = requiredString(params.selector, 'selector');
    Object.assign(args, wheelParams(params));
    if (args.selector === undefined && args.dx === undefined && args.dy === undefined) throw new Error('scroll requires dx, dy or selector');
    // A wheel with no selector lands at the tab's corner, on the tab's own page: it cannot scroll a document inside it.
    if (args.frameId !== undefined && args.selector === undefined) throw new Error('scroll inside a frame needs a selector to aim at');
  } else if (method === 'screenshot') {
    if (params.fullPage !== undefined && typeof params.fullPage !== 'boolean') throw new Error('fullPage must be boolean');
    args.fullPage = params.fullPage ?? false;
  } else if (upload) {
    const info = await request('describe', args);
    if (!isRecord(info) || typeof info.name !== 'string') throw new Error('bridge returned invalid element description');
    targetSelector = typeof info.selector === 'string' ? info.selector : args.selector;
    meta.upload = { name: upload.name, bytes: upload.bytes.length };
    // The file goes to the document that holds the field, so that site is what the gates judge.
    const scopeURL = actingURL(info.frameUrl, pageURL);
    check = checkUpload(policy);
    kindFacts = { acting: scopeURL, urls: [scopeURL, pageURL] };
    // A remembered site covers its own pages only: a file into another site's embedded document
    // asks every time, and is never offered as remembered for the tab's site.
    if (scopeURL === pageURL) {
      check = checkRememberedUpload(policy, pageURL, check);
    } else check = strictest(check, checkNavigation(policy, navigationURL(scopeURL)));
    if (check.outcome === 'allow' && !params.approval) meta.reason = check.reason;
    // readUpload already refused secret stores above, so a grant never reaches a refused file.
    check = grantCheck(check, { kind: 'upload' }, scopeURL);
    const size = upload.bytes.length < 1024 * 1024 ? `${Math.ceil(upload.bytes.length / 1024)} KB` : `${(upload.bytes.length / 1024 / 1024).toFixed(1)} MB`;
    // The approval app reads this as: <agent> wants to upload “<file> (<size>)” on <site>.
    detail = `${cleanDetail(upload.name)} (${size})${scopeURL !== pageURL ? ` in ${cleanURL(scopeURL)}` : ''}`;
  } else if (method === 'emulate') {
    for (const key of ['width', 'height'] as const) if (params[key] !== undefined) {
      if (typeof params[key] !== 'number' || !Number.isSafeInteger(params[key]) || params[key] < 1) throw new Error(`${key} must be a positive integer`);
      args[key] = params[key];
    }
    for (const key of ['mobile', 'reset'] as const) if (params[key] !== undefined) {
      if (typeof params[key] !== 'boolean') throw new Error(`${key} must be boolean`); args[key] = params[key];
    }
    if (params.colorScheme !== undefined) {
      if (params.colorScheme !== 'light' && params.colorScheme !== 'dark' && params.colorScheme !== 'no-preference') throw new Error('invalid colorScheme');
      args.colorScheme = params.colorScheme;
    }
    if (params.animationSpeed !== undefined) {
      if (typeof params.animationSpeed !== 'number' || !Number.isFinite(params.animationSpeed) || params.animationSpeed <= 0 || params.animationSpeed > 1) throw new Error('animationSpeed must be greater than 0 and at most 1');
      args.animationSpeed = params.animationSpeed;
    }
  }
  // DOWNLOAD: the capture adds a hold only when policy sets hold.downloads (default off).
  // The original action's stricter deny/hold is always retained; a held click signs the file path too.
  if (download) { check = strictest(check, checkDownload(policy)); detail += ` -> ${download} (up to 20 MB)`; }
  // TX-BIND: the transaction is bound only where there is an approval to protect: an action that is held, or the retry
  // that spends an approval. An allowed click is not bound, so a page that changes by itself never stops ordinary work.
  if (args._description?.transaction !== undefined && check.outcome === 'allow' && params.approval === undefined) {
    delete args._description.transaction;
    if (!Object.keys(args._description).length) delete args._description;
  }
  const fillClaim = await gate({ kind: gateKind, meta, detail, check, approval: params.approval, targetSelector, remoteScope, kindFacts, onWaive,
    secretFill: !!secretFill, ...(guardStake ?? fillStake ? { stake: guardStake ?? fillStake } : {}),
    capture: targetSelector ? () => bridge.request('chrome.approvalCapture', { tab: resolvedTab,
      selector: targetSelector, checkedDescription: args._description, ...(method === 'press' ? { key: args.key } : {}),
      // The picture is of the judged option: the page checks the value's option against it.
      ...(method === 'select' ? { value: args.value } : {}) },
      connection, Math.min(deadline, Date.now() + 3000))
      // POINT-PICTURE: a click at a point is pictured at that point, checked against the same bound facts (frame,
      // name, destination, transaction) its press is. DRAG-PICTURE: a drag is pictured with both of its points marked,
      // its end checked against the drop target it is bound to; the broker keeps a drag's picture only with both marks.
      : at && args._description?.frame && (!to || args._description.drop) ? () => bridge.request('chrome.approvalCapture', { tab: resolvedTab, at,
        ...(to ? { to } : {}), checkedDescription: args._description }, connection, Math.min(deadline, Date.now() + 3000)) : undefined,
    // An approval covers this exact file: its name, size and content digest.
    action: { method, caller: meta.caller, url: pageURL, ...args, ...(args._description ? { _description: boundDescription(args._description) } : {}),
      ...(download ? { download } : {}), ...(secretFill ? { item: secretFill.item.id, vault: secretFill.item.vault, field: 'password', fill: secretFill.target } : {}),
      ...(upload ? { file: { name: upload.name, bytes: upload.bytes.length, sha256: upload.sha256 } } : {}) } });
  // A supplied approval went through consume, so only an action the grant itself waived is credited to it.
  if (grantId && !params.approval) meta.grantId = grantId;
  if (zone && !grantId && !params.approval) { meta.zone = zone; if (sandbox) meta.sandbox = true; }
  if (allowance && !grantId && !params.approval) meta.allowance = allowance;
  // Add the wire field only after gating so existing approval action hashes stay valid.
  if (method === 'click' || method === 'press' || method === 'select') args.checkedDescription = args._description;
  if (targetSelector && targetSelector !== ':focus') args.selector = targetSelector;
  delete args._description;
  if (secretFill) {
    if (fillClaim) meta.approved = fillClaim.id;
    const noDispatch = (reason: string) => {
      const reusable = fillClaim?.settle('not-dispatched');
      return new GateError('fill-not-dispatched', reason + (reusable
        ? ` Nothing was written. Retry this exact fill with approval ${fillClaim!.id}; no new approval is needed.`
        : fillClaim ? ' Nothing was written. This approval has expired or reached its retry limit.' : ' Nothing was written.'));
    };
    // Read only after claiming. A lookup failure cannot have written anything.
    let value: string;
    try { value = await getPassword(secretFill.item); } catch { throw noDispatch(PASSWORD_UNAVAILABLE); }
    const until = Math.min(deadline, fillClaim?.deadline ?? Infinity);
    if (fillClaim && !fillClaim.mayDispatch()) { value = ''; throw noDispatch('Phone authority was revoked.'); }
    if (Date.now() >= until) throw noDispatch('The fill deadline elapsed.');
    // Once handed to the extension, silence, errors, or unknown responses mean it may have written.
    // Only the dedicated extension response can prove that its write command was never attempted.
    let fillResult: unknown;
    try {
      signinSecrets.remember(resolvedTab, [value]);
      fillResult = await request('secretFill', { ...args, text: value, fill: secretFill.target }, until);
    } catch { /* Leave unknown: fail closed rather than replaying a potentially delivered write. */ }
    finally { value = ''; }
    if (isRecord(fillResult)) {
      if (fillResult.fillOutcome === 'not-dispatched') throw noDispatch('Gaddi could not focus or prepare the approved field.');
      if (fillResult.fillOutcome === 'target-unavailable') {
        fillClaim?.settle('moved');
        throw new GateError('fill-target-unavailable', 'Gaddi could not confirm the same page, form and field. Nothing was written; look again and request a new approval.');
      }
      if (fillResult.typed === true && fillResult.fillOutcome === undefined) {
        fillClaim?.settle('spent');
        return fillResult;
      }
    }
    fillClaim?.settle('ambiguous');
    throw new GateError('fill-ambiguous', FILL_AMBIGUOUS);
  }
  if (upload) {
    const id = crypto.randomUUID(), chunks = Math.max(1, Math.ceil(upload.bytes.length / UPLOAD_CHUNK));
    for (let index = 0; index < chunks; index++) await request('uploadChunk', { upload: { id, index,
      data: upload.bytes.subarray(index * UPLOAD_CHUNK, (index + 1) * UPLOAD_CHUNK).toString('base64') } });
    args.upload = { id, chunks, name: upload.name, type: upload.type, lastModified: upload.lastModified, size: upload.bytes.length, sha256: upload.sha256 };
  }
  if (download) {
    const capture = { id: crypto.randomUUID(), site: new URL(pageURL).origin };
    const captureArgs: ChromeParams = { tab: resolvedTab, downloadCapture: capture };
    const until = Math.min(deadline - 1000, Date.now() + 12000);
    try {
      const armed = await request('downloadArm', captureArgs);
      if (!isRecord(armed) || armed.armed !== true) throw new Error('Download capture was not armed');
      const clicked = await request('click', args); // Exactly once, through the same checked trusted-input path.
      let state;
      while (Date.now() < until) {
        state = await request('downloadPoll', captureArgs);
        if (!isRecord(state)) throw new Error('Invalid download status');
        if (state.error) throw new Error(String(state.error));
        if (state.ready === true) break;
        await new Promise(resolve => setTimeout(resolve,100));
      }
      if (!isRecord(state) || state.ready !== true) throw new Error('No generated anchor download captured; the click was not retried');
      if (typeof state.bytes !== 'number' || !Number.isSafeInteger(state.bytes) || state.bytes < 0 || state.bytes > DOWNLOAD_LIMIT
        || typeof state.chunks !== 'number' || state.chunks !== Math.max(1,Math.ceil(state.bytes/(192*1024)))) throw new Error('Invalid download size');
      const pieces: Buffer[] = [];
      for (let index=0;index<state.chunks;index++) {
        const chunk = await request('downloadChunk',{...captureArgs,downloadCapture:{...capture,index}});
        if (!isRecord(chunk) || typeof chunk.data !== 'string' || chunk.data.length>256*1024
          || chunk.data.length%4!==0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(chunk.data)) throw new Error('Invalid download chunk');
        pieces.push(Buffer.from(chunk.data,'base64'));
      }
      const bytes=Buffer.concat(pieces);
      if (bytes.length!==state.bytes) throw new Error('Download size changed');
      // Revalidate after the page acted; an intervening file or link must not be overwritten.
      if (downloadTarget(download)!==download) throw new Error('Download destination changed');
      saveDownload(download,bytes);
      return {...(isRecord(clicked)?clicked:{}),tab:resolvedTab,url:pageURL,downloaded:true,path:download,bytes:bytes.length,
        sha256:crypto.createHash('sha256').update(bytes).digest('hex')};
    } finally { await request('downloadEnd',captureArgs).catch(()=>{}); }
  }
  // SCRIPT-GUARD-ASK: a script that reaches the page unguarded is the card's (or the gates are off): nothing left to ask.
  if (guardAskKey && !guarded) guardRefusedScripts.delete(guardAskKey);
  const rawResult = guarded ? await runGuardedScript({ request, args, policy, pageURL,
    // SCRIPT-GUARD invariant 10 (C4): after the page moved under the script (same origin), it goes on only where this
    // same call would have been waived too: the gate's own decideKind and checkKindGrant on the eval's hold, for the
    // new address alone. A protected, money, account or deny-rule address, or a checkout page other than the cart, never is.
    waivedAt: (url: string) => {
      const facts: KindFacts = { acting: url, urls: [url] };
      if (decideKind(policy, check, facts).allow) return true;
      const granted = checkKindGrant(grants.active(meta.chat), policy, check, facts);
      return granted.outcome === 'allow' && 'grant' in granted && typeof granted.grant === 'string';
    },
    audit: refused => audit({ ts: new Date().toISOString(), caller: meta.caller, method: 'eval.guard', tab: meta.tab, url: cleanURL(pageURL), outcome: 'deny', refused }) })
    .catch((error: unknown) => {
      if (!(error instanceof GateError) || !error.message.startsWith('SCRIPT_GUARD: ') || !guardAskKey) throw error;
      const now = Date.now();
      for (const [key, until] of guardRefusedScripts) if (until <= now) guardRefusedScripts.delete(key);
      // Bounded: the oldest entry goes first (a Map keeps insertion order).
      while (guardRefusedScripts.size >= GUARD_ASK_LIMIT) guardRefusedScripts.delete(guardRefusedScripts.keys().next().value as string);
      guardRefusedScripts.delete(guardAskKey); guardRefusedScripts.set(guardAskKey, now + GUARD_ASK_MS);
      throw new GateError('denied', `${error.message} To ask the user for this exact script instead, call browser_eval again with the same script and write:true: it is then held for the user's card.`);
    })
    : await request(method === 'look' ? 'read' : method, args);
  const result = isRecord(rawResult) ? rawResult : undefined;
  if (typeof result?.url === 'string') { pageURL = result.url; meta.url = pageURL; }
  if (method === 'look') {
    if (result?.note === "Chrome's own page: not readable; pick another tab" && result.text === '' && result.outline === '') {
      return { tab: resolvedTab, url: pageURL, title: result.title ?? tab.title, text: '', outline: '', note: result.note } satisfies BrokerResults['look'];
    }
    if (typeof result?.text !== 'string') throw new Error('bridge returned invalid text');
    const text = result.text.slice(0, TEXT_LIMIT), outline = String(result.outline || '').slice(0, TEXT_LIMIT);
    // Only geometry for refs retained in this bounded outline may cross the bridge. Copy numeric
    // observations, not page-supplied extra fields; this never changes the input authorization path.
    const refs = new Set(outline.split('\n').map(line => line.split(' ').at(-1)));
    const positions = new Map<string, ControlPosition>();
    for (const position of Array.isArray(result.positions) ? result.positions : []) {
      if (isControlPosition(position) && refs.has(position.ref)) {
        const { ref, x, y, width, height } = position;
        positions.set(ref, { ref, x, y, width, height });
      }
      if (positions.size >= refs.size) break;
    }
    return { tab: resolvedTab, url: pageURL, title: result.title ?? tab.title, untrusted: true,
      ...(typeof result.version === 'string' ? { version: result.version } : {}),
      ...(Array.isArray(result.positions) ? { positions: [...positions.values()] } : {}),
      ...(isRecord(result.scroll) && typeof result.scroll.y === 'number' && Number.isFinite(result.scroll.y)
        && typeof result.scroll.height === 'number' && Number.isFinite(result.scroll.height)
        ? { scroll: { y: result.scroll.y, height: result.scroll.height } } : {}),
      ...(isRecord(result.offscreen) && typeof result.offscreen.above === 'number' && Number.isSafeInteger(result.offscreen.above) && result.offscreen.above >= 0
        && typeof result.offscreen.below === 'number' && Number.isSafeInteger(result.offscreen.below) && result.offscreen.below >= 0
        ? { offscreen: { above: result.offscreen.above, below: result.offscreen.below } } : {}),
      ...(Array.isArray(result.frames) ? { frames: result.frames.filter((frame): frame is { frameId: number; url: string; challenge?: boolean } =>
        isRecord(frame) && typeof frame.frameId === 'number' && Number.isSafeInteger(frame.frameId) && frame.frameId > 0
        && typeof frame.url === 'string').map(frame => ({ frameId: frame.frameId, url: frame.url,
          ...(frame.challenge === true ? { challenge: true } : {}) })) } : {}),
      // SANDBOX: the broker says so itself, from the policy, so a page cannot hide it from agents.
      ...(sandboxOf(pageURL) ? { sandbox: sandboxOf(pageURL) } : {}),
      text: wrap(pageURL, text), outline: wrap(pageURL, outline), length: text.length,
      truncated: result.truncated === true || result.text.length > TEXT_LIMIT || String(result.outline || '').length > TEXT_LIMIT } satisfies BrokerResults['look'];
  }
  if (method === 'html') {
    const html = htmlResult(pageURL, result?.html);
    return { tab: resolvedTab, ...html, truncated: html.truncated || result?.truncated === true } satisfies BrokerResults['html'];
  }
  if (method === 'screenshot') {
    if (params.frameId !== undefined) meta.shot = { frameId: params.frameId, ...(typeof result?.frame === 'object' && isRecord(result?.frame) && typeof result.frame.url === 'string' ? { url: cleanURL(result.frame.url) } : {}) };
    const encoded = result?.data;
    if (typeof encoded !== 'string') throw new Error('bridge screenshot must return base64 PNG or JPEG');
    const bytes = Buffer.from(encoded, 'base64');
    const format = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ? 'png'
      : bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) ? 'jpeg' : null;
    if (!format) throw new Error('bridge returned invalid PNG or JPEG');
    const dir = path.join(home, 'shots'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const shot = path.join(dir, `${resolvedTab}-${crypto.randomUUID()}.${format === 'jpeg' ? 'jpg' : 'png'}`);
    fs.writeFileSync(shot, bytes, { mode: 0o600 });
    // A crop of an embedded document also says where it came from and where it sits, because the
    // caller answers what it sees in the picture with a point in the tab.
    const raw = isRecord(result?.box) ? result.box : undefined;
    const box = raw && ['x', 'y', 'width', 'height'].every(k => typeof raw[k] === 'number')
      ? { x: raw.x as number, y: raw.y as number, width: raw.width as number, height: raw.height as number } : undefined;
    const frame = isRecord(result?.frame) && typeof result.frame.frameId === 'number' && typeof result.frame.url === 'string'
      ? { frameId: result.frame.frameId, url: result.frame.url } : undefined;
    return { tab: resolvedTab, url: pageURL, path: shot, mimeType: `image/${format}`,
      ...(typeof result?.width === 'number' && typeof result?.height === 'number' ? { width: result.width, height: result.height } : {}),
      ...(box ? { box } : {}), ...(frame ? { frame } : {}) } satisfies BrokerResults['screenshot'];
  }
  // Eval's arbitrary page object keys are data. Broker contract keys stay intact.
  if (method === 'eval' && isRecord(rawResult)) return { ...rawResult, value: signinSecrets.redact(rawResult.value) };
  return rawResult;
}

// SECRET-CAPTURE invariants: (1) the value reaches the broker only (from the page's isolated world, or from the
// clipboard after the copy button's own gated click) and leaves it only for op's stdin and the extension's masking;
// (2) it is registered for redaction before anything can answer, so no reply, error, event or audit row carries it;
// (3) it is written only into a vault listed in capture.vaults, into a new item, never over an existing title;
// (4) the agent gets a receipt (item, vault, field, length, 8 hex of SHA-256, the shape it matched, where it came from);
// (5) the clipboard is put back as it was when the capture changed it. Reading needs no card: look reads the same page.
// The click on a copy button is an ordinary click through every gate.
async function captureSecret({ params, meta, args, request, resolvedTab, pageURL }: { params: IncomingParams; meta: CallMeta; args: ChromeParams;
  request: (name: string, args: ChromeParams, until?: number) => Promise<unknown>; resolvedTab: number; pageURL: string }): Promise<BrokerResults['click']> {
  const save = captureRequest(params.save, policy.capture?.vaults ?? []);
  if (params.at !== undefined || params.to !== undefined || params.holdMs !== undefined || params.download !== undefined)
    throw new Error('save reads the element a selector names or the save.nth copy button: no point, drag, hold or download');
  if ((params.selector === undefined) === (save.nth === undefined)) throw new Error('save needs exactly one target: selector (a ref from look) or save.nth (the Nth copy button)');
  if (params.selector !== undefined && (typeof params.selector !== 'string' || !params.selector)) throw new Error('selector must be a ref or CSS selector');
  meta.capture = { item_title: save.item, vault: save.vault, field: save.field, outcome: 'started' };
  const found = await request('captureSecret', { ...args, ...(typeof params.selector === 'string' ? { selector: params.selector } : {}),
    capture: { ...(save.nth ? { nth: save.nth } : {}), ...(save.clipboard ? { clipboard: true } : {}) } });
  if (!isRecord(found)) throw new Error('bridge returned an invalid capture');
  let value: string, source: CaptureReceipt['source'];
  if (typeof found.value === 'string') { value = found.value.trim(); source = 'element'; }
  else if (typeof found.button === 'string') {
    source = 'clipboard';
    const before = await clipboard.read().catch(() => { throw new Error('Gaddi could not read the clipboard, so it did not press the copy button'); });
    let copied: string | undefined;
    try {
      // The copy button is pressed exactly as browser_click would press it: described, gated and bound.
      const { save: _save, ...click } = params;
      await browserCall('click', { ...click, selector: found.button }, meta);
      copied = await clipboard.changed(before, 3000);
    } finally {
      // Put the user's clipboard back if the capture changed it, so the secret does not stay there to be pasted.
      const now = await clipboard.read().catch(() => undefined);
      if (now !== undefined && now !== before) await clipboard.write(before).catch(() => log('capture could not restore the clipboard'));
    }
    if (copied === undefined) throw new Error('The copy button did not change the clipboard within 3 seconds; nothing was saved. Try save with the value element\'s ref instead');
    value = copied.trim();
  } else throw new Error('bridge returned an invalid capture');
  if (!value) throw new Error('The target shows no value; nothing was saved');
  // Invariant 2: registered before any reply is written, including the errors below.
  signinSecrets.remember(resolvedTab, [value]);
  let masked = false;
  try { masked = isRecord(await request('captureMark', { tab: resolvedTab, ...(args.frameId !== undefined ? { frameId: args.frameId } : {}), text: value })); }
  catch { masked = false; }
  const shape = shapeOf(value, save.pattern), facts = receiptFacts(value);
  const receipt: CaptureReceipt = { saved: false, item: save.item, vault: save.vault, field: save.field, ...facts,
    shape: shape.shape, matched: shape.matched, source, masked };
  const finish = (outcome: string, extra: Partial<CaptureReceipt> = {}) => {
    value = '';
    meta.capture = { item_title: save.item, vault: save.vault, field: save.field, outcome, length: facts.length, source };
    return { tab: resolvedTab, url: pageURL, changed: false, clicked: source === 'clipboard', capture: { ...receipt, ...extra } };
  };
  if (!shape.matched) return finish('shape-mismatch', { note: save.pattern ? 'The value does not match save.pattern; nothing was saved.'
    : 'The value is not one run of 8 to 4096 non-space characters; nothing was saved. Give save.pattern if this secret has another shape.' });
  let site: string | undefined;
  try { const page = new URL(pageURL); if (/^https?:$/.test(page.protocol)) site = page.origin; } catch { site = undefined; }
  try {
    if ((await vaultTitles(save.vault)).includes(save.item)) return finish('title-taken', { note: 'An item with that title already exists in the vault; nothing was saved. Choose another title.' });
    const saved = await saveSecret({ vault: save.vault, title: save.item, field: save.field, value, site });
    return finish('saved', { saved: true, itemId: saved.id });
  } catch (error) {
    value = '';
    const category = error instanceof OpFailure ? error.kind : 'save-exit';
    meta.capture = { item_title: save.item, vault: save.vault, field: save.field, outcome: 'failed', category, length: facts.length, source };
    throw new Error(`1Password did not save the capture (${category}); a timeout may still have saved it, so check the vault before trying again`);
  }
}

// NEW-LOGIN: creating a login follows the site's sign-in rule. A site the user chose "Always allow" for (or a test
// zone) creates and fills without a card; anywhere else the card asks, and offers Always allow (owner, 12 Nov 2026:
// "be as autonomous as possible when appropriate"). Refused and protected sites still win (checkSignin).
function creationCheck(site: string): PolicyCheck {
  const check = checkSignin(policy, site);
  return check.outcome === 'hold' ? { ...check, reason: 'create and save a new 1Password login' } : check;
}
// SIGNUP-SUBMIT: after a sign-up fill, the form's own button is pressed through the ordinary click path, so every
// payment, send, delete and account hold still applies; a held press is handed back, never retried here.
async function submitSignup(filled: SigninResult, tab: number, site: string, params: IncomingParams, meta: CallMeta,
  request: (name: string, args: ChromeParams) => Promise<unknown>): Promise<SigninResult> {
  const done = (outcome: SigninResult['outcome'], reason: string): SigninResult => ({ ...filled, outcome, step: 'submit', reason });
  let probe: unknown;
  try { probe = await request('signinProbe', { tab, signin: { site, signup: true } }); } catch { probe = undefined; }
  const button = isRecord(probe) && typeof probe.submit === 'string' && /^@[A-Za-z0-9_-]{6}:[0-9a-z]+$/.test(probe.submit) ? probe.submit : undefined;
  if (!button) return done('filled', 'Filled. Gaddi found no single submit button: look, then click it.');
  const clickMeta: CallMeta = { caller: meta.caller, tab: null, url: null, context: meta.context, chat: meta.chat };
  const start = Date.now();
  let outcome = 'allow', approval: string | undefined, changed: boolean | undefined;
  try {
    const clicked = await browserCall('click', { tab, selector: button, caller: params.caller, session: params.session, why: params.why, context: params.context }, clickMeta);
    changed = isRecord(clicked) && typeof clicked.changed === 'boolean' ? clicked.changed : undefined;
    return done('submitted', changed === false ? 'Filled and pressed the submit button; the page did not change yet: look before acting again.'
      : 'Filled and submitted: look to see what the site asks next.');
  } catch (error) {
    if (error instanceof GateError && error.code === 'held' && error.approval) {
      outcome = 'hold'; approval = String(error.approval.id);
      return done('filled', `Filled. Pressing ${button} is held: approve ${approval} in Gaddi, then browser_click selector=${button} approval=${approval}.`);
    }
    outcome = error instanceof GateError && error.code === 'denied' ? 'deny' : 'error';
    return done('filled', `Filled. Pressing ${button} failed (${errorMessage(error).split('\n')[0]}): look, then click it.`);
  } finally {
    audit({ ts: new Date().toISOString(), caller: meta.caller, method: 'click', tab, url: cleanURL(clickMeta.url), via: 'signin-submit',
      ...(changed === undefined ? {} : { changed }), outcome, ...(approval ? { approval } : {}), ms: Date.now() - start });
  }
}
// STANDING: an agent asks once for the user's standing permission on whole sites (uploads, sign-in). Each becomes
// an ordinary held card of that kind; nothing is done now. Only the user's "Always allow" (Touch ID) saves it, the
// same signed remember choice the first held upload or sign-in offers. "Allow once" on such a card allows nothing.
function requestStanding(params: IncomingParams, meta: CallMeta) {
  const caller = typeof params.caller === 'string' ? params.caller : 'unknown';
  if (!Array.isArray(params.rules) || params.rules.length < 1 || params.rules.length > 20) throw new Error('standing needs 1 to 20 rules: <upload|signin> <https origin>');
  return { standing: params.rules.map(rule => {
    const match = typeof rule === 'string' ? /^(upload|signin) (\S+)$/.exec(rule.trim()) : null;
    if (!match) throw new Error(`invalid standing rule (use <upload|signin> <https origin>): ${String(rule).slice(0, 80)}`);
    const kind = match[1];
    let site: string | undefined;
    try { site = kind === 'upload' ? uploadSite(match[2]) : signinSite(match[2]); } catch { site = undefined; }
    if (!site || new URL(match[2]).origin !== site || kind === 'signin' && checkSignin(policy, site).outcome === 'deny') throw new Error(`that site cannot have standing ${kind} permission: ${cleanURL(match[2])}`);
    if (kind === 'upload' ? policy.uploads?.remember.includes(site) : checkSignin(policy, site).outcome === 'allow') return { kind, site, status: 'already allowed' };
    const action = { method: 'standing', caller, url: site, kind };
    const record = approvals.pendingFor(action) ?? approvals.hold({ kind, tab: null, caller, url: site + '/', action, rememberable: true,
      scope: coverView([site], sessionSites.get(grantSession(params) ?? '') ?? []),
      detail: `Standing request: always allow ${kind === 'upload' ? 'uploads' : 'sign-in'} on ${site}. Nothing is done now; Allow once allows nothing.`,
      reason: kind === 'upload' ? UPLOAD_HOLD : 'standing sign-in permission', context: meta.context ?? approvalContext(caller, params) });
    return { kind, site, status: 'waiting for the owner', approval: String(record.id) };
  }), note: 'The owner answers each card with Always allow (Touch ID). It applies to every agent from then on; browser_approvals shows standing permissions. Do not retry: keep working, and your held actions on those sites will run once allowed.' };
}
// Saves the user's signed "Always allow" for the kind of the approval being answered.
function rememberSite(id: unknown) {
  return (site: string, send?: SendRule, kind?: string) => {
    // KIND-CARD: "Always allow <kind> on <site>": the site joins that kind's list, signed with the answer (proof.ts).
    if (kind) {
      const settings = policy.kinds ?? {}, entry = settings[kind as keyof KindSettings] ?? {};
      policy = setKinds(policyPath, { ...settings, [kind]: { ...entry, sites: [...(entry.sites ?? []), site] } }, policy.off);
      emit('kinds.changed', kindsView());
    } else if (send) {
      policy = setSendRemember(policyPath, send, true, policy.off);
      emit('sends.remembered', { rules: policy.sends?.remember ?? [] });
    } else if (approvals.get(id).kind === 'upload') {
      policy = setUploadRemember(policyPath, site, true, policy.off);
      emit('uploads.remembered', { sites: policy.uploads?.remember ?? [] });
    } else {
      policy = setSigninRemember(policyPath, site, true, policy.off);
      emit('signin.remembered', { sites: policy.signin?.remember ?? [] });
    }
  };
}
// A standing request's card has no tab (every real upload or sign-in hold has one) and the broker's own words.
function isStandingRequest(a: StoredApproval) {
  return a.tab === null && (a.kind === 'upload' || a.kind === 'signin') && String(a.detail).startsWith('Standing request: ');
}
// What the user already allows without asking, for every agent: shown with the approvals so an agent can see it.
function standingView() {
  return { signin: policy.signin?.remember ?? [], uploads: policy.uploads?.remember ?? [],
    sends: (policy.sends?.remember ?? []).map(rule => ({ site: rule.site, kind: rule.kind, reason: rule.reason })),
    zones: policy.zones?.sites ?? [],
    // KIND-SETTINGS: the six switches and where each is allowed, so an agent sees what runs without asking.
    kinds: Object.fromEntries(SWITCHABLE.map(kind => [kind, { mode: policy.kinds?.[kind]?.mode ?? 'ask', sites: kindSites(kind) }])) };
}
// KIND-SETTINGS: the sites where a switchable kind is allowed. Upload and signin keep their remembered lists as theirs.
function kindSites(kind: typeof SWITCHABLE[number]) {
  return kind === 'upload' ? policy.uploads?.remember ?? [] : kind === 'signin' ? policy.signin?.remember ?? [] : policy.kinds?.[kind]?.sites ?? [];
}
// KIND-SETTINGS: how many distinct requests of each kind waited for the user in the last seven days, from the audit.
function askedCounts() {
  const since = Date.now() - 7 * 24 * 3600 * 1000, seen = new Map<string, Set<string>>();
  for (const file of [`${auditPath}.1`, auditPath]) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch (error) { if (hasErrorCode(error, 'ENOENT')) continue; throw error; }
    for (const line of text.split('\n')) {
      if (!line.includes('"holdKind"')) continue;
      let entry: unknown;
      try { entry = parseJSON(line); } catch { continue; }
      if (!isRecord(entry) || entry.outcome !== 'hold' || typeof entry.holdKind !== 'string' || typeof entry.approval !== 'string'
        || !(Date.parse(String(entry.ts)) >= since)) continue;
      seen.set(entry.holdKind, (seen.get(entry.holdKind) ?? new Set()).add(entry.approval));
    }
  }
  return (kind: string) => seen.get(kind)?.size ?? 0;
}
// KIND-SETTINGS: what the app's settings pane reads (kinds.get) and every kinds.changed event carries.
function kindsView() {
  const asked = askedCounts(), settings = normalKinds(policy.kinds ?? {});
  return { switches: SWITCHABLE.map(kind => ({ kind, mode: settings[kind]?.mode ?? 'ask', sites: kindSites(kind), asked7d: asked(kind),
      // Upload and signin sites are the remembered lists: added by a card's Always allow, removed by uploads.revoke or signin.revoke.
      ...(kind === 'upload' || kind === 'signin' ? { sitesFrom: kind === 'upload' ? 'uploads.remember' : 'signin.remember' } : {}) })),
    alwaysAsks: KINDS.filter(kind => !(SWITCHABLE as readonly string[]).includes(kind)).map(kind => ({ kind, asked7d: asked(kind) })),
    settings, canonical: canonicalKinds(settings), digest: kindsDigest(settings) };
}
// KIND-SIGNED: a proposed change, checked as kinds.set checks it, before any signature is looked at. Invariant: a kind
// without a switch, a mode other than ask or allow, or a site on a refused host or a protected address is refused here,
// so no signature can lower those floors.
function proposedKinds(value: unknown): KindSettings {
  if (!kindSettingsShape(value)) throw new GateError('approval-invalid', 'kinds must name only script, checkout, upload, delete, post or signin, each with mode ask or allow, and sites (exact origins) only for script, checkout, delete and post');
  for (const entry of Object.values(value)) {
    if ((entry?.sites ?? []).some(site => !kindSite(policy, site))) throw new GateError('approval-invalid', 'a refused host or an address the user protected cannot be allowed');
  }
  return normalKinds(value);
}

// ---------------------------------------------------------------- session grants
// A chat asks once. The user answers in Gaddi with Touch ID. The broker acts on his signed answer
// itself, so the agent never retries and never holds a token that could be replayed.
// TEST-ZONE: opening a zone's own account or security page is not held there (grants.ts:checkZone).
function zoneNavigation(check: PolicyCheck, url: string, meta: CallMeta) {
  // SANDBOX: opening a sandbox's own payment page, or a Stripe test Checkout session, is not held either.
  const boxed = checkSandbox(policy, url, check, { kind: 'navigate' });
  if (boxed.sandbox) { meta.zone = boxed.zone; meta.sandbox = true; return boxed; }
  const zoned = checkZone(policy, url, check, { kind: 'navigate' });
  if (zoned.zone) meta.zone = zoned.zone;
  return zoned;
}
function sandboxOf(url: string) {
  try { return sandboxCovers(policy, new URL(url)); } catch { return undefined; }
}
function zonesView() { return { sites: policy.zones?.sites ?? [], sandbox: policy.zones?.sandbox ?? [] }; }
function pendingGrantsOf(session: string) {
  return approvals.pendingMatching(a => a.kind === 'grant' && isRecord(a.grant) && a.grant.session === session);
}
function requestGrant(params: IncomingParams) {
  const caller = typeof params.caller === 'string' ? params.caller : 'unknown';
  const session = grantSession(params);
  if (session === undefined || !liveSessions.has(session)) {
    throw new Error('a session grant needs a live agent chat (its MCP connection); a CLI call or an ended chat cannot ask for one');
  }
  const parsed = parseGrantRequest(params, policy);
  const { minutes } = parsed;
  // The label is stored exactly as the card will show it (addresses lose their queries), so what the
  // owner signs and what the grant later lists are the same words.
  let label = parsed.label === undefined ? undefined : cleanDetail(parsed.label).trim() || undefined;
  // GRANT-FOLD: a rule the chat already holds for long enough, or that a test zone already gives everyone, needs no card.
  const until = Date.now() + (minutes - Math.min(10, minutes / 2)) * GRANT_MINUTE_MS;
  const held = grants.active(session);
  const needed = parsed.rules.filter(rule => !zoneCoversRule(policy, rule)
    && !held.some(grant => grant.expiresAt >= until && grant.rules.some(r => ruleString(r) === ruleString(rule))));
  if (needed.length === 0) {
    return { granted: true, waiting: false, message: 'already allowed: every rule is covered by a test zone or by a grant this chat already has. Keep working.' };
  }
  // GRANT-FOLD: one pending card per chat bounds notification volume. A chat's new
  // request folds into the one it already has waiting: the card shows every rule it asked for and the longest time.
  // Nothing it asked for is dropped, the user still signs exactly what the card shows, and a fold that would pass
  // the card limit queues as its own request instead.
  const max = policy.approvals.grant_rules_max ?? 20;
  const waiting = pendingGrantsOf(session);
  const union = new Map<string, GrantRule>(needed.map(rule => [ruleString(rule), rule]));
  let longest = minutes;
  for (const request of waiting) {
    const spec = request.grant;
    if (!isGrantSpec(spec)) continue;
    for (const rule of spec.rules) if (!zoneCoversRule(policy, rule)) union.set(ruleString(rule), rule);
    longest = Math.max(longest, spec.minutes);
    // A label describes the request it came with; when folded requests say different things, the card shows none.
    if (spec.label !== label) label = undefined;
  }
  const folded = union.size <= max;
  const rules = folded ? [...union].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, rule]) => rule) : needed;
  const time = folded ? longest : minutes;
  const action = { method: 'grant.request', caller, url: '', session, rules: rules.map(ruleString), minutes: time, label: label ?? null };
  let request = approvals.pendingFor(action);
  if (!request) {
    // A grant's purpose is its label (signed with the rules); the card shows it as the agent's why.
    request = approvals.hold({ kind: 'grant', tab: null, caller, url: '', detail: grantDetail(rules, time, label),
      reason: 'session grant', action, extendedWait: true, grant: { session, rules, minutes: time, ...(label ? { label } : {}) },
      // GRANT-ORIGIN: each rule's exact scope, and the chat's sibling sites it leaves out. Display only, never signed.
      scope: coverView(rules.map(rule => coverLabel(rule.origin, rule.path)), sessionSites.get(session) ?? []),
      context: approvalContext(caller, { context: params.context, why: label ?? params.why }) });
  }
  // The folded requests are now inside the new one: they leave the user's list.
  if (folded) for (const older of waiting) if (older.id !== request.id) approvals.cancel(older.id);
  throw new GateError('held', `held: session grant; approve ${String(request.id)} in Gaddi. It takes effect as soon as the owner approves: do not retry. Ask once per chat with every rule you need: a later request from this chat joins this one`, approvalRef(request));
}
function activateGrant(id: unknown, proof: unknown, remember: unknown) {
  // Refused before the proof is looked at, so a refused choice never uses a signature up.
  if (remember === true) throw new GateError('approval-invalid', 'a session grant cannot be remembered');
  // Invariant: a grant exists only after a valid, fresh, single-use Touch ID signature over this
  // record's id, kind and a digest of its detail text. The record is immutable while pending, so the
  // owner signed exactly the rules, duration and label the grant is made from.
  const record = approvals.get(id);
  approvals.signed(id, 'grant', proof, proofs, approvalMessage, { remember });
  return startGrant(id, record);
}
// The record is "granted" now, by a Touch ID signature or by the user's remote approver (remote.ts, which may
// approve only a request of two hours or less). Everything below is synchronous: nothing can slip in between.
function startGrant(id: unknown, record: StoredApproval, approver?: 'remote') {
  const spec = record.grant;
  if (!isGrantSpec(spec) || !liveSessions.has(spec.session)) {
    approvals.cancel(id);
    throw new GateError('approval-invalid', 'the chat that asked has ended, so nothing was granted');
  }
  // If the grant cannot start (for instance its audit line cannot be written), the signed answer is
  // spent and the request closed: nothing runs unrecorded. A remote grant says so in its list and its audit line.
  try { grants.activate({ ...spec, caller: String(record.caller), ...(approver ? { approver } : {}) }); }
  catch (error) { approvals.cancel(id); throw error; }
  return approvals.complete(id);
}
// The chat's last lifetime socket closed: its grants end, and what it asked for can no longer be approved.
function releaseSession(key: string) {
  const open = (liveSessions.get(key) ?? 0) - 1;
  if (open > 0) { liveSessions.set(key, open); return; }
  liveSessions.delete(key);
  sessionSites.delete(key);
  grants.endSession(key);
  ownerNotices.sessionEnded(key);
  for (const request of pendingGrantsOf(key)) approvals.cancel(request.id);
}

// ---------------------------------------------------------------- approving from another device
// The user's phone approver (remote.ts) answers a request this broker says it may answer: an upload, post or delete
// on a page a session grant could cover, or a session-grant request of two hours or less. Everything from the first
// check to the decision runs without an await, so nothing can change in between.
function remoteDecision(params: IncomingParams, meta: CallMeta) {
  const verb = params.verb === 'grant' || params.verb === 'deny' ? params.verb : undefined;
  const id = typeof params.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(params.id) ? params.id : undefined;
  if (id !== undefined) meta.decision = { approval: id, ...(verb ? { verb } : {}) };
  if (!remote.enabled()) throw new GateError('denied', 'approving from another device is turned off');
  // One answer for a request that is unknown, already answered, expired, or not one a remote device may answer,
  // so a caller learns nothing about records it may not decide.
  const refuse = () => new GateError('approval-invalid', 'that request is not waiting, or cannot be answered from another device');
  const record = id === undefined ? undefined : pendingRecord(id);
  if (id === undefined || !record || !approvals.remotable(record)) throw refuse();
  meta.tab = record.tab; meta.url = record.url;
  meta.decision = { approval: id, kind: String(record.kind), ...(verb ? { verb } : {}) };
  // Signature, freshness and single use. After this line the decision is spent, whatever happens next.
  const decided = remote.verify(record, params);
  if (decided === 'deny') return approvals.resolveRemote(id, 'deny');
  if (record.kind !== 'grant') return approvals.resolveRemote(id, 'grant');
  approvals.resolveRemote(id, 'grant');
  return startGrant(id, record, 'remote');
}
function pendingRecord(id: string): StoredApproval | undefined {
  try { return approvals.get(id); } catch { return undefined; }
}

const methods: Record<string, (params: IncomingParams, conn: Socket, meta: CallMeta) => unknown> = {
  // PARALLEL-LANES: no lane. Registering a chat only updates broker memory, so it never waits behind browser calls.
  'session.begin': (params, conn) => {
    const key = validSession(params.session);
    if (key && !sessionConnections.has(conn)) {
      const session = touchSession(params, typeof params.caller === 'string' ? params.caller : 'unknown');
      if (conn.destroyed) session.endedAt = Date.now();
      else delete session.endedAt;
      sessionConnections.set(conn, 'session:' + key);
      // Counted only while open, so a socket that closed before this ran can never keep a chat "live".
      if (!conn.destroyed) {
        countedLifetimes.add(conn);
        liveSessions.set('session:' + key, (liveSessions.get('session:' + key) ?? 0) + 1);
      }
    }
    return {};
  },
  // OWNER-NEEDED: the live notices, for the app's snapshot. Read-only.
  'owner.notices': () => ({ notices: ownerNotices.list() }),
  // OWNER-NEEDED: the user clicked a notice. It shows that notice's tab through the same path as browser_show and
  // nothing else: it is not consent, it answers no approval, and it does not end the notice (signed_in, close,
  // session end or expiry do). A notice that has ended shows nothing.
  // OWNER-SHOW: the user requested to see it, so the window holding the tab is restored and focused (meta.ownerFocus, which
  // no wire parameter can set); the app then brings Chrome forward. An agent's own show still only asks for attention.
  // OWNER-FIRST: it takes no lane. The user's click never waits for an agent's call on that tab, and showing a tab changes
  // nothing on its page. Why: on 30 Dec 2026 two clicks waited 9.6 s and 11.2 s behind an agent's wait and looked dead.
  'owner.show': (params, _conn, meta) => {
    const notice = ownerNotices.get(params.id);
    if (!notice) throw new Error('that notice has ended');
    meta.ownerFocus = true;
    return browserCall('show', { tab: notice.tab, caller: 'Gaddi' }, meta);
  },
  // OWNER-DONE: the user pressed Done. The notice ends and the agent waiting on it (wait with owner: true) hears 'done'
  // and looks again. Not consent: it approves nothing, and the agent's next look or signin judges the real page.
  'owner.done': (params, _conn, meta) => {
    const notice = ownerNotices.get(params.id);
    if (notice) { meta.tab = notice.tab; meta.url = notice.origin; }
    return { done: ownerNotices.done(params.id) };
  },
  status: () => ({ version: 3, pid: process.pid, uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    socket, audit: auditPath, bridge: browserBridgeStatus(), pendingApprovals: approvals.list().pending.length,
    policy: { off: policy.off, sources: policy.sources } }),
  'bridge.attach': ({ kind }, conn) => bridge.attach(conn, kind),
  'bridge.status': () => browserBridgeStatus(),
  'bridge.health': ({ lastSelfHeal }, conn) => bridge.health(conn, { lastSelfHeal }),
  extensions: (params, _conn, meta) => serial(async () => {
    const operation = params.operation ?? 'list';
    const connection = operation === 'install' ? undefined : bridge.connection();
    return extensionCall(params, typeof params.caller === 'string' ? params.caller : 'unknown', policy,
      args => bridge.request('chrome.extensions', args, connection), options => gate({ ...options, meta: { ...options.meta, context: meta.context, chat: meta.chat } }));
  }),
  // `mine` marks the grants of the asking chat; the session key itself is never sent.
  'approvals.list': params => ({ ...approvals.list(), grants: grants.list(grantSession(params)), standing: standingView() }),
  'grant.request': (params, _conn, meta) => params.standing === true ? requestStanding(params, meta) : requestGrant(params),
  // Ending a grant only removes authority, so it needs no proof and any client may do it.
  'grants.revoke': ({ id }) => {
    if (typeof id !== 'string' || !grants.revoke(id)) throw new Error('no such active session grant');
    return { revoked: id, grants: grants.list() };
  },
  'approval.grant': ({ id, proof, remember }) => {
    if (approvals.get(id).kind === 'grant') return activateGrant(id, proof, remember);
    // STANDING: nothing retries a standing request, so its card closes as soon as it is answered.
    if (isStandingRequest(approvals.get(id))) {
      approvals.signed(id, 'grant', proof, proofs, approvalMessage, { remember, onRemember: rememberSite(id) });
      return approvals.complete(id);
    }
    return approvals.signed(id, 'grant', proof, proofs, approvalMessage, { remember, onRemember: rememberSite(id) });
  },
  'approval.deny': ({ id, proof, remember }) => approvals.signed(id, 'deny', proof, proofs, approvalMessage, { remember }),
  // Approving from another device. Status is read-only; turning ON needs the user's Touch ID signature over the
  // key's fingerprint; turning OFF only removes authority, so it needs no proof and any client may do it.
  'remote.status': () => remote.status(),
  'remote.enable': ({ fingerprint, proof }, _conn, meta) => {
    if (typeof fingerprint === 'string' && /^[a-f0-9]{64}$/.test(fingerprint)) meta.remoteKey = fingerprint.slice(0, 16);
    return remote.enable(fingerprint, proof);
  },
  'remote.disable': () => {
    // Turning off the signer also revokes unconsumed authority derived from that signer.
    try { return remote.disable(); }
    finally {
      try { grants.revokeRemote(); }
      finally { approvals.revokeRemote(); }
    }
  },
  'approval.remote': (params, _conn, meta) => remoteDecision(params, meta),
  'signin.remembered': () => ({ sites: policy.signin?.remember ?? [] }),
  'signin.revoke': ({ site, proof }) => {
    if (typeof site !== 'string' || signinSite(site) !== site) throw new GateError('approval-invalid', 'exact sign-in origin required');
    proofs.verify(proof, signinRevokeMessage(site, isRecord(proof) ? proof.ts : undefined));
    policy = setSigninRemember(policyPath, site, false, policy.off);
    emit('signin.remembered', { sites: policy.signin?.remember ?? [] });
    return { sites: policy.signin?.remember ?? [] };
  },
  'sends.remembered': () => ({ rules: policy.sends?.remember ?? [] }),
  'uploads.remembered': () => ({ sites: policy.uploads?.remember ?? [] }),
  'uploads.revoke': ({ site, proof }) => {
    if (typeof site !== 'string' || uploadSite(site) !== site) throw new GateError('approval-invalid', 'exact upload origin required');
    proofs.verify(proof, uploadRevokeMessage(site, isRecord(proof) ? proof.ts : undefined));
    policy = setUploadRemember(policyPath, site, false, policy.off);
    emit('uploads.remembered', { sites: policy.uploads?.remember ?? [] });
    return { sites: policy.uploads?.remember ?? [] };
  },
  'sends.revoke': ({ site, kind, reason, proof }) => {
    const rule = sendRule(site, kind, reason);
    if (!rule || rule.site !== site) throw new GateError('approval-invalid', 'exact send scope required');
    proofs.verify(proof, sendRevokeMessage(rule, isRecord(proof) ? proof.ts : undefined));
    policy = setSendRemember(policyPath, rule, false, policy.off);
    emit('sends.remembered', { rules: policy.sends?.remember ?? [] });
    return { rules: policy.sends?.remember ?? [] };
  },
  // TEST-ZONE. Adding needs the user's signature; removing only takes authority away. A waiting grant request
  // that asks only for what the zones now give is closed: the chat already has it.
  'zones.list': () => zonesView(),
  'zones.add': ({ site, proof }) => {
    if (typeof site !== 'string' || zoneSite(site) !== site) throw new GateError('approval-invalid', 'a test zone must be a whole site (https, or http on this Mac) that is not protected');
    proofs.verify(proof, zoneAddMessage(site, isRecord(proof) ? proof.ts : undefined));
    policy = setZone(policyPath, site, true, policy.off);
    for (const request of approvals.pendingMatching(a => a.kind === 'grant' && isGrantSpec(a.grant)
      && a.grant.rules.every(rule => zoneCoversRule(policy, rule)))) approvals.cancel(request.id);
    emit('zones.changed', zonesView());
    return zonesView();
  },
  'zones.remove': ({ site }) => {
    if (typeof site !== 'string') throw new GateError('approval-invalid', 'site required');
    const boxed = (policy.zones?.sandbox ?? []).includes(site);
    if ((policy.zones?.sites ?? []).includes(site)) policy = setZone(policyPath, site, false, policy.off);
    if (boxed) pushSandbox();
    emit('zones.changed', zonesView());
    return zonesView();
  },
  // SANDBOX. Turning a zone into a sandbox needs the user's signature over sandbox.add; turning it off only takes
  // authority away, so it needs none.
  'sandbox.add': ({ site, proof }) => {
    if (typeof site !== 'string' || zoneSite(site) !== site || !(policy.zones?.sites ?? []).includes(site))
      throw new GateError('approval-invalid', 'a sandbox must be a test zone already');
    proofs.verify(proof, sandboxAddMessage(site, isRecord(proof) ? proof.ts : undefined));
    policy = setSandbox(policyPath, site, true, policy.off);
    pushSandbox();
    emit('zones.changed', zonesView());
    return zonesView();
  },
  'sandbox.remove': ({ site }) => {
    if (typeof site !== 'string') throw new GateError('approval-invalid', 'site required');
    if ((policy.zones?.sandbox ?? []).includes(site)) { policy = setSandbox(policyPath, site, false, policy.off); pushSandbox(); }
    emit('zones.changed', zonesView());
    return zonesView();
  },
  // KIND-SETTINGS and KIND-SIGNED. Reading is open; a change that allows more (a switch to allow, a site added) needs the
  // user's Touch ID signature over kinds.set|<digest of the exact new settings>|<ts>; one that only takes authority away
  // (back to ask, a site removed) needs none, like ending a zone. A signature that is sent is always verified.
  'kinds.get': () => kindsView(),
  'kinds.preview': ({ kinds }) => {
    const next = proposedKinds(kinds);
    return { settings: next, canonical: canonicalKinds(next), digest: kindsDigest(next), loosens: kindsLoosen(policy.kinds ?? {}, next) };
  },
  'kinds.set': ({ kinds, proof }) => {
    const next = proposedKinds(kinds);
    if (proof !== undefined || kindsLoosen(policy.kinds ?? {}, next)) proofs.verify(proof, kindsSetMessage(next, isRecord(proof) ? proof.ts : undefined));
    policy = setKinds(policyPath, next, policy.off);
    const view = kindsView();
    emit('kinds.changed', view);
    return view;
  },
  'approval.cancel': ({ id }) => ({ cancelled: approvals.cancel(id) }),
  // Article extraction can decode entities after HTML leaves the broker. Sanitize its final text too.
  'output.redact': ({ text }) => {
    if (typeof text !== 'string') throw new Error('text required');
    return signinSecrets.redact(text);
  },
  'audit.tail': ({ n = 20 }) => {
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || n > 1000) throw new Error('n must be an integer from 1 to 1000');
    try { return { entries: fs.readFileSync(auditPath, 'utf8').trim().split('\n').filter(Boolean).slice(-n).map(parseJSON) }; }
    catch (e) { if (hasErrorCode(e, 'ENOENT')) return { entries: [] }; throw e; }
  },
  'events.subscribe': (_params, conn) => { subscribers.add(conn); return { subscribed: true }; },
};
function rotateAudit() {
  try {
    if (fs.statSync(auditPath).size <= AUDIT_MAX_BYTES) return;
  } catch (e) { if (hasErrorCode(e, 'ENOENT')) return; throw e; }
  fs.renameSync(auditPath, `${auditPath}.1`);
}
function audit(entry: unknown) {
  rotateAudit();
  fs.appendFileSync(auditPath, JSON.stringify(publicOutput(entry)) + '\n', { mode: 0o600 });
}
// PARALLEL-LANES invariant: calls on the same tab run one at a time, in arrival order, so a tab's resolution, its
// describe, its gate and its action stay together; calls on different tabs, opens and tab listings run side by side,
// so one chat's page load, wait or sign-in never holds up another chat. Anything that resolves "the active tab", acts
// on several tabs at once (close, group) or manages the extension is exclusive (`serial`): it waits for every call already running
// and everything after it waits for it. Approval and event calls, chat registration and the session sweep take no lane.
// The extension keeps its own per-tab queue and serializes group creation, so concurrent opens cannot duplicate a group.
// Why: until 4 Dec 2026 every browser call from every chat shared one queue, and in the week before, 310 calls waited
// more than two seconds behind another chat's call (a tabs listing 15 s behind a wait; five opens one after another).
let exclusive: Promise<unknown> = Promise.resolve();
const running = new Set<Promise<unknown>>();
const lanes = new Map<string, Promise<unknown>>();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const next = Promise.allSettled([exclusive, ...running]).then(fn);
  exclusive = next.catch(() => {});
  return next;
}
function lane<T>(key: string | undefined, fn: () => Promise<T>): Promise<T> {
  if (key === undefined) return serial(fn);
  const next = Promise.allSettled([exclusive, lanes.get(key)]).then(fn);
  const settled = next.then(() => {}, () => {});
  running.add(settled); lanes.set(key, settled);
  void settled.then(() => { running.delete(settled); if (lanes.get(key) === settled) lanes.delete(key); });
  return next;
}
let laneSequence = 0;
// Which lane a browser call runs in; undefined is exclusive.
function laneFor(method: string, params: IncomingParams): string | undefined {
  if (method === 'tabs' || method === 'bookmarks' || method === 'open') return `free:${++laneSequence}`;
  // A close or group of one tab is that tab's business; a list of tabs is exclusive.
  if (method === 'close' || method === 'group') return Array.isArray(params.tabs) && params.tabs.length === 1
    && typeof params.tabs[0] === 'number' && Number.isSafeInteger(params.tabs[0]) && params.tabs[0] >= 0 ? `tab:${params.tabs[0]}` : undefined;
  return typeof params.tab === 'number' && Number.isSafeInteger(params.tab) && params.tab >= 0 ? `tab:${params.tab}` : undefined;
}
const OWNER_WAIT_HINT = 'Gaddi asked the owner to act on this tab ("Gaddi needs you"). Wait with browser_wait {tab, owner: true}: '
  + 'it returns when they press Done or the page finishes (owner: "done", "resolved", "signed_in"), or "waiting" after the timeout; then look again.';
// OWNER-DONE: an agent waiting for the user (wait with owner: true). Takes no lane and asks Chrome nothing: it only
// listens for the notice on that tab to end, so it never holds up any other call.
async function ownerWait(params: IncomingParams, meta: CallMeta, conn: Socket) {
  if (params.owner !== true) throw new Error('owner must be true');
  if ([params.text, params.selector, params.url, params.gone].some(value => value !== undefined)) throw new Error('owner waits alone: no text, selector, url or gone');
  if (typeof params.tab !== 'number' || !Number.isSafeInteger(params.tab) || params.tab < 0) throw new Error('owner wait needs the tab');
  const timeout = params.timeout ?? 20000;
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 0 || timeout > 20000) throw new Error('timeout must be between 0 and 20000 ms');
  touchSession(params, meta.caller);
  meta.tab = params.tab;
  let onClose = () => {};
  const closed = new Promise<void>(resolve => { onClose = resolve; conn.once('close', onClose); });
  try { return { tab: params.tab, owner: await ownerNotices.wait(params.tab, timeout, closed) }; }
  finally { conn.off('close', onClose); }
}
// OWNER-DONE: while a notice is live, the broker looks at its page every OWNER_WATCH_MS with the sign-in probe (read only,
// in the page's isolated world, no debugger, no input) and ends the notice as `resolved` once the sign-in fields, code
// field and challenge are gone from a page that changed since the notice (ownerNotices.observe). A page it cannot read
// (another site in between, a closed tab) only resets the count. A tab an agent call is working on is skipped.
const OWNER_WATCH_MS = positiveMillis(process.env.GADDI_OWNER_WATCH_MS, 2000);
let ownerWatching = false;
async function watchOwner() {
  if (ownerWatching || !ownerNotices.size() || !bridge.status().connected) return;
  ownerWatching = true;
  try {
    for (const notice of ownerNotices.watched()) {
      // While an agent's call works on that tab (its lane is busy), the agent's own result speaks for the page.
      if (lanes.has(`tab:${notice.tab}`)) continue;
      let page: { url: string; signature: string; clean: boolean } | undefined;
      try {
        const probe = await bridge.request('chrome.ownerProbe', { tab: notice.tab, signin: { site: notice.origin }, browser: policy.browser });
        if (isRecord(probe) && typeof probe.url === 'string' && typeof probe.signature === 'string') page = { url: probe.url, signature: probe.signature,
          clean: probe.challenge !== true && probe.passwordPresent !== true && !['username', 'usernameConfirmation', 'password', 'confirmation', 'otp']
            .some(field => probe[field] !== undefined) };
      } catch { page = undefined; }
      ownerNotices.observe(notice.id, page);
    }
  } finally { ownerWatching = false; }
}
// Idle unless a notice is live: then one look per live notice each tick, never two passes at once.
const ownerTimer = setInterval(() => { void watchOwner().catch(() => log('owner notice watch failed; will retry')); }, OWNER_WATCH_MS);
ownerTimer.unref();
// TAB-LIFECYCLE invariant: at a chat's end the broker closes a tab only when ALL of these hold (left-behind tabs are
// sweepStale's, below): an agent opened it (owned),
// that agent's chat has explicitly ended (its lifetime socket closed, session.begin) at least SESSION_END_MS ago, no
// chat that is still open owns it, nobody changed it or showed it to the user (shown), and Chrome still lists it where
// agents work (an agent group in a shared window; the extension's own eligibility check in Gaddi's window, which also
// spares the tab he is looking at and any he moved). Time alone never closes anything: a chat that is quiet for hours
// keeps its tabs, a tab whose owner was forgotten (a restart, a reattach, the session limit, a page's popup) is not
// closed here, and a chat closes its own tabs with browser_close. Why: on 4 Dec 2026 the old idle rule (15 minutes without a
// call) closed a half-filled job application that a live chat was still working on.
async function sweepSessions() {
  // OWNER-NEEDED: a tab the user closed in Chrome ends its notice; only asked while a notice is live. A failed or
  // malformed answer ends nothing (tabList throws) and never stops the session sweep below.
  if (ownerNotices.size() && bridge.status().connected) {
    try { ownerNotices.present(tabList(await bridge.request('chrome.tabs', { browser: policy.browser })).map(tabId)); }
    catch { log('owner notice tab check failed; will retry'); }
  }
  const now = Date.now();
  // Ended means the chat's lifetime socket closed at least SESSION_END_MS ago. Never: quiet for a while.
  const hasEnded = (session: Session) => session.endedAt !== undefined && now - session.endedAt >= SESSION_END_MS;
  const ended = [...sessions].filter(([, session]) => hasEnded(session));
  if (!ended.length || !bridge.status().connected) return;
  const connection = bridge.connection(), shared = policy.browser.window === 'shared';
  // A tab a chat that is still open also owns stays: closing it would pull it from under that chat.
  const liveOwner = (id: number) => [...sessions.values()].some(session => !hasEnded(session) && session.owned.has(id));
  for (const [key, session] of ended) {
    const start = Date.now();
    try {
      const listed = tabList(await bridge.request(shared ? 'chrome.tabs' : 'chrome.cleanup', { browser: policy.browser }, connection));
      const eligible = shared ? listed.filter(t => {
        const group = tabFields(t)?.group;
        return typeof group === 'string' && group.startsWith(AGENT_GROUP_PREFIX);
      }) : listed;
      if (shared) {
        // Owned tabs Chrome no longer lists as agent tabs were closed or taken over by the user: stop claiming them.
        const present = new Set(eligible.map(tabId));
        for (const id of session.owned) if (!present.has(id)) session.owned.delete(id);
      }
      const candidates = eligible.filter(t => {
        const id = tabId(t);
        return typeof id === 'number' && session.owned.has(id) && !shown.has(id) && !liveOwner(id);
      }).map(t => ({ tab: tabId(t) as number, url: cleanURL(tabURL(t)) }));
      const closed: typeof candidates = [];
      try {
        // The extension accepts at most 100 IDs per close, even for broker cleanup.
        for (let offset = 0; offset < candidates.length; offset += 100) {
          // Checked again here: while the sweep awaited Chrome, another chat may have changed one of these tabs or the
          // chat may have come back (session.begin clears endedAt).
          if (!hasEnded(session)) break;
          const batch = candidates.slice(offset, offset + 100).filter(t => session.owned.has(t.tab) && !shown.has(t.tab) && !liveOwner(t.tab));
          if (!batch.length) continue;
          const result = await bridge.request(shared ? 'chrome.close' : 'chrome.cleanup',
            shared ? { tabs: batch.map(t => t.tab) } : { tabs: batch.map(t => t.tab), cleanup: 'close', browser: policy.browser }, connection);
          if (!isRecord(result) || !Array.isArray(result.closed)) throw new Error('invalid session close result');
          const ids: unknown[] = result.closed;
          closed.push(...batch.filter(t => ids.includes(t.tab)));
          // A tab Chrome refuses to close is one we stop claiming, rather than one we ask
          // about every thirty seconds for as long as it stays open.
          forgetClosed(shared ? batch.map(t => t.tab) : ids);
        }
      } finally {
        if (closed.length) audit({ ts: new Date().toISOString(), caller: session.caller, method: 'session.sweep',
          tab: null, url: '', tabs: closed, outcome: 'allow', ms: Date.now() - start });
      }
      if (hasEnded(session)) sessions.delete(key);
    } catch (error) { log('session sweep failed; will retry:', cleanDetail(errorMessage(error))); }
  }
}
// STALE-TAB invariant: an agent tab is also closed once work has moved on: agents have opened STALE_AFTER newer tabs since
// anyone last used it. Counted in tabs, never in minutes, so a quiet night closes nothing. All of these must hold too: no
// chat that is still open owns it or used it last; it was not put in front of the user (handed, and the extension's own
// eligibility check); no approval or notice on it is waiting for them; and the page itself, asked right before closing,
// has nothing entered in it and does not ask to stay (extension/unsaved.ts). It covers what sweepSessions cannot: tabs
// from the command line (no chat to end), tabs an agent clicked or typed in, popups, and tabs whose owner was forgotten.
// A tab first seen here, and one that was kept, count as used now, so each is asked again only after more work.
async function sweepStale() {
  if (opened === staleCheckedAt || policy.browser.window === 'shared' || !bridge.status().connected) return;
  const at = opened, connection = bridge.connection();
  const listed = tabList(await bridge.request('chrome.cleanup', { browser: policy.browser }, connection));
  for (const tab of listed) { const id = tabId(tab); if (typeof id === 'number' && !lastUse.has(id)) noteUse(id, undefined); }
  const stale = (id: number) => {
    const use = lastUse.get(id);
    return !!use && opened - use.at >= STALE_AFTER && !handed.has(id) && !ownerNotices.live(id)
      && !(use.by && liveSessions.has(use.by)) && ![...liveSessions.keys()].some(key => sessions.get(key)?.owned.has(id))
      && !approvals.list().pending.some(approval => approval.tab === id);
  };
  // One tab per request: each has the whole deadline for its page to answer, and each is checked again when its turn comes.
  for (const tab of listed) {
    const id = tabId(tab), start = Date.now();
    if (typeof id !== 'number' || !stale(id)) continue;
    const result = await bridge.request('chrome.cleanup', { tabs: [id], cleanup: 'close-stale', browser: policy.browser }, connection);
    if (!isRecord(result) || !Array.isArray(result.closed)) throw new Error('invalid stale close result');
    if (!result.closed.includes(id)) { const use = lastUse.get(id); if (use) use.at = opened; continue; }
    forgetClosed([id]);
    audit({ ts: new Date().toISOString(), caller: 'gaddi', method: 'stale.sweep', tab: null, url: '',
      tabs: [{ tab: id, url: cleanURL(tabURL(tab)) }], outcome: 'allow', ms: Date.now() - start });
  }
  staleCheckedAt = at;
}
let sweepPending = false;
const sessionTimer = setInterval(() => {
  if (sweepPending) return;
  sweepPending = true;
  // PARALLEL-LANES: the sweep takes no lane; it closes only tabs of chats that have ended, and checks each batch again
  // right before closing it (sweepSessions), so it never waits behind, or holds up, a running call.
  void sweepSessions().catch(error => log('session sweep failed; will retry:', cleanDetail(errorMessage(error))))
    .then(sweepStale).catch(error => log('stale tab sweep failed; will retry:', cleanDetail(errorMessage(error))))
    .finally(() => { sweepPending = false; });
}, SESSION_SWEEP_MS);
sessionTimer.unref();
async function handle(input: unknown, conn: Socket) {
  const req = isRecord(input) ? input : undefined;
  const start = Date.now(), id = req?.id ?? null, method = req?.method;
  const params: IncomingParams = isRecord(req?.params) ? req.params : {};
  const meta: CallMeta = { caller: typeof params.caller === 'string' ? params.caller : 'unknown', tab: null, url: null };
  meta.context = approvalContext(meta.caller, params);
  meta.chat = grantSession(params);
  let result: unknown, error: (Omit<WireError, 'approval'> & { approval?: StoredApprovalRef }) | undefined;
  try {
    const methodName = typeof method === 'string' ? method : String(method);
    if (method === 'wait' && params.owner !== undefined) result = await ownerWait(params, meta, conn);
    else if (typeof method === 'string' && browserMethods.has(method)) {
      // Outside the lanes, so every waiting call shares one recovery instead of queueing behind it.
      const recovery = await chromeHeal.ensure();
      const run = (args: IncomingParams) => lane(laneFor(methodName, args), async () => {
        const value = await browserCall(methodName, args, meta);
        observeEffect(methodName, meta, value);
        return value;
      });
      try { result = await run(params); }
      catch (held) {
        // HELD-WAIT: the user's answer is awaited here, outside the serial queue, so other calls run meanwhile.
        const approved = await answerFor(held, params, start, conn, () => audit(callAudit(method, params, meta, undefined, wireError(held), start)));
        // Approved within the wait: the same call goes again with the approval's id, through every check a retry meets
        // (a fresh describe, the action hash with TX-BIND and FRAME-BIND, consume, the extension's last check).
        for (const key of Object.keys(meta)) if (!['caller', 'context', 'chat'].includes(key)) Reflect.deleteProperty(meta, key);
        meta.tab = null; meta.url = null;
        await chromeHeal.ensure();
        try { result = await run({ ...params, approval: approved }); }
        catch (error) {
          // Two identical calls waited on one card: the first spent it, so this one did nothing, which is what was asked.
          if (error instanceof GateError && error.code === 'approval-used') throw new GateError('approval-used',
            `approval ${approved} was spent by an identical call that waited on the same card: the action may already have run; look before acting again`);
          throw error;
        }
        meta.approved = approved;
      }
      if (meta.approved && isRecord(result)) result = { ...result, approved: meta.approved };
      if (recovery && isRecord(result)) result = { ...result, recovery };
    }
    else if (methodName.startsWith('phone.')) {
      if (!phone) { if (methodName === 'phone.status') result = { enabled: false, ready: false }; else throw new GateError('denied', 'Chrome phone approvals are not configured'); }
      else {
        try {
          result = await phone.call(methodName, params);
          if (methodName === 'phone.decision.finish' && typeof params.id === 'string' && isRecord(result)) {
            const row = approvals.get(params.id);
            meta.decision = { approval: params.id, kind: String(row.kind), verb: result.status === 'granted' ? 'grant' : 'deny', approver: 'phone-passkey' };
            if (typeof result.fingerprint === 'string') meta.remoteKey = result.fingerprint;
            result = { status: result.status };
          }
        } catch { throw new GateError('denied', 'Phone request refused. Reopen the current review link or check pairing at the Mac.'); }
      }
    }
    else if (Object.hasOwn(methods, methodName)) {
      if (typeof method === 'string' && ['approval.grant', 'approval.deny', 'approval.cancel'].includes(method)) {
        const record = approvals.get(params.id); meta.tab = record.tab; meta.url = record.url;
      }
      result = await methods[methodName](params, conn, meta);
    }
    else throw new Error(`unknown method: ${method}`);
  } catch (e) {
    error = wireError(e);
  }
  if (!(typeof method === 'string' && nonAuditedMethods.has(method))) audit(callAudit(method, params, meta, result, error, start));
  // The caller's correlation ID and wire keys are protocol, never page-derived credentials.
  if (!conn.destroyed) conn.write(JSON.stringify(error ? { id, error: publicOutput(error) }
    : { id, result: publicOutput(result) }) + '\n');
}
type CallError = Omit<WireError, 'approval'> & { approval?: StoredApprovalRef };
function wireError(e: unknown): CallError {
  return { code: e instanceof GateError ? e.code : hasErrorCode(e, 'stale') ? 'stale' : 'error', message: errorMessage(e).split('\n')[0],
    ...(e instanceof GateError && e.approval ? { approval: e.approval } : {}) };
}
// HELD-WAIT invariant: a held MCP or CLI call (the adapter sends heldWait) waits for the user's answer to its own card,
// at most `held_wait_seconds` counted from the call's start and never past that card's deadline (approvals.waitFor), so
// the call ends inside the shortest client limit and cannot outlive the request. Granted: returns the id, and the caller
// retries through the normal checks. Denied: denied. Still pending, an answer that arrives after the agent stopped
// listening, or the wait turned off: the original held reply, so the approval is left for the agent's own retry.
async function answerFor(held: unknown, params: IncomingParams, start: number, conn: Socket, auditHold: () => void): Promise<string> {
  const waitMs = (policy.approvals.held_wait_seconds ?? HELD_WAIT_DEFAULT_SECONDS) * 1000;
  if (!(held instanceof GateError) || held.code !== 'held' || !held.approval || params.heldWait !== true || policy.off === true) throw held;
  const id = String(held.approval.id), budget = start + waitMs - Date.now();
  if (budget <= 0) throw held;
  let onClose = () => {};
  const closed = new Promise<void>(resolve => { onClose = resolve; conn.once('close', onClose); });
  let status: string;
  try { status = await approvals.waitFor(id, budget, closed); } finally { conn.off('close', onClose); }
  if (conn.destroyed || status !== 'granted' && status !== 'denied') {
    held.approval = { ...held.approval, waited: Math.round((Date.now() - start) / 1000) };
    throw held;
  }
  auditHold();
  if (status === 'denied') throw new GateError('denied', `approval ${id} was denied`);
  return id;
}
// Invariant: audit never stores page content, typed text, eval source, selectors or URL queries.
// An upload records the file's name and size, never its folder or content.
function callAudit(method: unknown, params: IncomingParams, meta: CallMeta, result: unknown, error: CallError | undefined, start: number) {
  if (method === 'signin') return { ts: new Date().toISOString(), site: meta.signin?.site ?? '',
    item_title: meta.signin?.item_title ?? '', outcome: meta.signin?.outcome ?? 'failed',
    // OP-DIAGNOSTICS: a 1Password failure adds its step, fixed category and elapsed ms, never a value.
    ...(meta.signin?.category ? { step: meta.signin.step, category: meta.signin.category, elapsed_ms: meta.signin.elapsed_ms } : {}) };
  return { ts: new Date().toISOString(), caller: meta.caller,
    ...(typeof params.harness === 'string' ? { harness: params.harness } : {}), method, tab: meta.tab,
    url: cleanURL(meta.url), ...(meta.tabs ? { tabs: meta.tabs } : {}), ...(meta.upload ? { upload: meta.upload } : {}),
    ...(meta.grantId ? { grant: meta.grantId } : {}),
    ...(meta.zone ? { zone: meta.zone } : {}),
    ...(meta.sandbox ? { sandbox: true } : {}),
    ...(meta.allowance ? { allowance: meta.allowance } : {}),
    ...(meta.holdKind ? { holdKind: meta.holdKind } : {}), ...(meta.atStake ? { atStake: meta.atStake } : {}),
    ...(meta.setting ? { setting: meta.setting } : {}), ...(meta.settingSite ? { settingSite: meta.settingSite } : {}),
    ...(meta.point ? { point: meta.point } : {}),
    ...(meta.to ? { to: meta.to } : {}), ...(meta.holdMs ? { holdMs: meta.holdMs } : {}),
    ...(meta.shot ? { shot: meta.shot } : {}),
    ...(meta.reason ? { reason: meta.reason } : {}),
    // SECRET-CAPTURE: the item, vault, field, outcome, length and source of a capture; never the value or its hash.
    ...(meta.capture ? { capture: meta.capture } : {}),
    // A decision from another device names who, which request and what was decided: never its signature or nonce.
    ...(meta.decision ? { approver: meta.decision.approver ?? 'remote', kind: meta.decision.kind, verb: meta.decision.verb } : {}),
    ...(meta.remoteKey ? { fingerprint: meta.remoteKey } : {}),
    ...(typeof method === 'string' && ['click', 'hover', 'type', 'press', 'select', 'scroll', 'upload'].includes(method)
      && isRecord(result) && typeof result.changed === 'boolean' ? { changed: result.changed } : {}),
    outcome: error ? error.code === 'held' ? 'hold' : error.code === 'denied' ? 'deny' : 'error' : 'allow',
    approval: error?.approval?.id ?? meta.decision?.approval ?? meta.approved ?? params.approval, error: error?.code, ms: Date.now() - start };
}

const server = net.createServer(conn => {
  connections.add(conn); let buffer = ''; conn.setEncoding('utf8');
  conn.on('close', () => {
    connections.delete(conn); subscribers.delete(conn);
    const key = sessionConnections.get(conn), session = key === undefined ? undefined : sessions.get(key);
    if (session) session.endedAt = Date.now();
    if (key !== undefined && countedLifetimes.delete(conn)) releaseSession(key);
  });
  conn.on('error', e => log('connection error:', isRecord(e) ? e.code : undefined));
  conn.on('data', data => {
    buffer += data;
    if (buffer.length > 32 * 1024 * 1024) { conn.destroy(); return; }
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      if (!line.trim()) continue;
      let req: unknown;
      try { req = parseJSON(line); }
      catch { conn.write(JSON.stringify({ id: null, error: { code: 'error', message: 'invalid JSON' } }) + '\n'); continue; }
      if (bridge.receive(conn, req)) continue;
      handle(req, conn).catch(e => { log('request failed:', cleanDetail(errorMessage(e))); conn.destroy(); });
    }
  });
});
server.on('error', e => { log('server error:', e.message); process.exit(1); });
async function main() {
  if (fs.existsSync(socket)) {
    const live = await new Promise(resolve => {
      const conn = net.connect(socket);
      conn.once('connect', () => { conn.destroy(); resolve(true); });
      conn.once('error', error => {
        if (hasErrorCode(error, 'ECONNREFUSED') || hasErrorCode(error, 'ENOENT')) resolve(false);
        else { log('cannot probe existing socket:', error.message); process.exit(1); }
      });
    });
    if (live) { log('another daemon is live on', socket); process.exit(2); }
    fs.unlinkSync(socket);
  }
  server.listen(socket, () => {
    fs.chmodSync(socket, 0o600); log(`listening on ${socket}, pid ${process.pid}`);
    wakeApprovalApp(approvals.list().pending, { log });
  });
}
function shutdown() {
  clearInterval(sessionTimer); clearInterval(ownerTimer);
  signinSecrets.stop();
  ownerNotices.stop();
  approvals.stop();
  grants.stop();
  for (const conn of connections) conn.destroy();
  server.close(() => process.exit(0));
}
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
main().catch(e => { log('fatal:', e.message); process.exit(1); });
