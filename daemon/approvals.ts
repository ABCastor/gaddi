import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DragMarks, ImageBox } from '../shared/protocol.ts';
import type { CoverView } from './grant-origin.ts';
import { isRecord } from '../shared/protocol.ts';
import { redactURLText } from '../shared/url-redaction.ts';
import type { createProofVerifier, approvalMessage } from './proof.ts';
import { signinSite } from './signin.ts';
import { sendRule, uploadSite, UPLOAD_HOLD } from './policy.ts';
import type { SendRule } from './policy.ts';
import type { GrantScope, GrantSpec } from './grants.ts';
import { durationText } from './grants.ts';
import { AT_STAKE, rememberedKind } from './kinds.ts';
import type { Kind } from './kinds.ts';

export interface ApprovalRecord { id: string; kind: string; tab: number | null; caller: string; url: string; detail: string; reason: string; actionHash: string; status: string; createdAt: string; expiresAt: string; resolvedAt?: string; by?: string; decidedAt?: string; usedAt?: string; imagePath?: string; box?: ImageBox;
  // DRAG-PICTURE: a drag's two marks (where it picks up, where it lets go), in place of `box`, never beside it.
  drag?: DragMarks; targetSelector?: string; rememberable?: boolean; grant?: GrantSpec; context?: ApprovalContext; scope?: CoverView;
  // KIND-TABLE and KIND-CARD: what could go wrong, the one at-stake line of an always-asking kind, the "Always allow <kind>
  // on <site>" this card offers, and the session-grant rules an agent may ask for instead. Display and offer only: none of
  // it is in the action hash; an Always allow is signed with its kind and site (proof.ts approvalMessage).
  holdKind?: Kind; atStake?: string; alwaysKind?: { kind: string; site: string }; grantRules?: string[] }
// Who asked and why, as the user reads it on every card: the agent harness, its chat's title, the project and the
// agent's one-line purpose. Invariant: display only. It is not part of the action hash, the remote digest or any
// signed message, so these words can explain a request but never change what an approval allows. Everything but
// `agent` comes from the agent or its harness, so the cards present it as their words, not as a checked fact.
export interface ApprovalContext { agent: string; chat?: string; project?: string; why?: string }
const HARNESS_NAMES: Record<string, string> = { pi: 'Pi', 'claude-code': 'Claude Code', 'claude-desktop': 'Claude Desktop',
  codex: 'Codex', opencode: 'OpenCode', antigravity: 'Antigravity', cli: 'Terminal', 'crossfeed-tools': 'Crossfeed', marcus: 'Marcus' };
// One line of plain text: no control or direction-changing characters, no address queries, at most `limit` characters.
export function contextText(value: unknown, limit: number) {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/(?:https?|file):\/\/[^\s"'<>]+/gi, cleanURL)
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/gu, ' ').replace(/\s+/gu, ' ').trim();
  const chars = [...text];
  return chars.length === 0 ? undefined : chars.length > limit ? chars.slice(0, limit - 1).join('').trimEnd() + '\u2026' : text;
}
export function harnessName(caller: unknown) {
  const raw = contextText(caller, 40) ?? 'unknown';
  return HARNESS_NAMES[raw] ?? raw;
}
export function approvalContext(caller: unknown, params: { why?: unknown; context?: unknown }): ApprovalContext {
  const given = isRecord(params.context) ? params.context : {};
  const chat = contextText(given.chat, 80), project = contextText(given.project, 60), why = contextText(params.why, 160);
  return { agent: harnessName(caller), ...(chat ? { chat } : {}), ...(project ? { project } : {}), ...(why ? { why } : {}) };
}
// What the broker saw when it held an action, for remote approval (remote.ts) to judge again every time it is
// asked. Invariant: this is kept in memory only, beside the record and never in it, so it is not written to
// state.json and cannot reach publicView. It holds the full page address because a query can make a page
// protected, and the raw hold reason, accessible name and link destination the grant scan reads.
export interface RemoteFacts { pageURL: string; reason?: string; scope: GrantScope }
// TX-BIND and FRAME-BIND: the parts of an action's binding a refusal can name. Already keyed by the broker (the
// transaction is an HMAC under a per-run key), so nothing here reveals a value. Kept in memory only, like RemoteFacts.
export interface Binding { transaction?: unknown; frame?: unknown; origin?: unknown }
export type Emit = (event: string, data: unknown) => void;
export type ApprovalAction = { method: string; caller: string; url: string; [key: string]: unknown };
// Persisted JSON is retained verbatim. Only its action binding was historically required.
export type StoredApproval = { [K in keyof ApprovalRecord]?: unknown } & Record<string, unknown>;
// `waited`: the seconds a held call already waited for the user's answer (HELD-WAIT), so the agent is told it did.
export type StoredApprovalRef = { id: unknown; reason: unknown; expires: unknown; waited?: number; holdKind?: unknown; grantRules?: unknown };

export const FILL_AMBIGUOUS = 'The password may have been written. Gaddi stopped and will not retry this fill. Check the form before doing anything else.';
export class GateError extends Error {
  code: string;
  approval?: StoredApprovalRef;
  constructor(code: string, message: string, approval?: StoredApprovalRef) {
    super(message);
    this.code = code;
    if (approval) this.approval = approval;
  }
}

// Persist only redacted display text and a digest of the exact action, never URL queries.
export function cleanURL(value: unknown) {
  try {
    const url = new URL(String(value));
    url.search = ''; url.hash = ''; url.username = ''; url.password = '';
    return url.href;
  } catch { return ''; }
}
export function cleanDetail(value: unknown) {
  return String(value ?? '').replace(/(?:https?|file):\/\/[^\s"'<>]+/gi, cleanURL)
    .replace(/\?[^\s<>]*/g, '');
}
// Invariant: a session grant request names its chat by session key. That key is the only thing
// that ties the grant to one chat, so it never leaves the broker: not in lists, events or state.
// The user sees and signs the request's `detail` text, which carries everything he decides on.
export function publicView({ actionHash, targetSelector, grant, ...record }: StoredApproval): StoredApproval & { site?: string } {
  const site = record.kind === 'signin' ? signinSite(record.url)
    : record.rememberable === true ? record.kind === 'upload' && record.reason === UPLOAD_HOLD
      ? uploadSite(record.url) : sendRule(record.url, record.kind, record.reason)?.site : undefined;
  return site ? { ...record, site } : record;
}
// The held reply names the kind and, where one exists, the session-grant rules the agent could ask for (KIND-REPLY).
export function approvalRef(a: StoredApproval) {
  return { id: a.id, reason: a.reason, expires: a.expiresAt, ...(a.holdKind ? { holdKind: a.holdKind } : {}),
    ...(Array.isArray(a.grantRules) && a.grantRules.length ? { grantRules: a.grantRules } : {}) };
}
// What a remote approver signs for one request: kind, id and the detail text the user reads, so a decision
// cannot be moved to another request or to a request whose text changed.
export function remoteDigest(a: { kind?: unknown; id?: unknown; detail?: unknown }) {
  return crypto.createHash('sha256').update(`${String(a.kind)}|${String(a.id)}|${String(a.detail)}`, 'utf8').digest('hex');
}
function actionHash(action: ApprovalAction) { return crypto.createHash('sha256').update(JSON.stringify(action)).digest('hex'); }

export function createApprovals({ ttlMinutes = 10, waitMinutes = ttlMinutes, onChange = () => {}, emit = () => {}, imageRoot, log = () => {}, remote = () => false, remoteEpoch = () => undefined, phoneURL = () => undefined }:
  { ttlMinutes?: number; waitMinutes?: number; onChange?: () => void; emit?: Emit; imageRoot?: string; log?: (...args: unknown[]) => void;
    // Whether the user's other device may answer this record right now (remote.ts decides, from live state).
    remote?: (a: StoredApproval, facts: RemoteFacts | undefined) => boolean; remoteEpoch?: () => string | undefined; phoneURL?: (a: StoredApproval) => string | undefined }) {
  const entries = new Map<unknown, StoredApproval>();
  // Invariant: remote approval's facts live here and nowhere else (see RemoteFacts). A record restored after a
  // restart has none, so it can only be answered with Touch ID until the agent's retry attaches them again.
  const facts = new WeakMap<StoredApproval, RemoteFacts>();
  // Only live gate-created one-shot records can enter the passkey flow. Never infer this from restored JSON.
  const livePhone = new WeakSet<StoredApproval>();
  const captureHashes = new WeakMap<StoredApproval, string>();
  // AUTH-WAIT: monotonic deadlines prevent a backward wall-clock correction extending authority.
  const deadlines = new WeakMap<StoredApproval, number>();
  // TX-BIND and FRAME-BIND: what each live record bound, so a refused retry can say what changed. The action hash
  // alone decides; this only explains. A restored record has none and is refused with the plain mismatch.
  const bindings = new WeakMap<StoredApproval, Binding>();
  const activeCount = () => [...entries.values()].filter(a => ['pending', 'granted', 'claimed'].includes(String(a.status))).length;
  // HELD-WAIT: calls waiting in place for the user's answer to one record, woken when that record leaves pending.
  const waiters = new Map<unknown, Set<() => void>>();
  // Every record that leaves this module goes through here: what publicView shows, plus, while the user's other
  // device may answer it, `remote: true` and the digest that device signs. Computed on every call from the live
  // state, never remembered, so turning the feature off removes the flag from the next list and event.
  // `allows` says in plain words what approving gives, so every surface (the Mac card, banners, the phone) says the same.
  const allows = (a: StoredApproval) => a.kind === 'grant'
    ? `Every action listed, without asking, for ${isRecord(a.grant) && typeof a.grant.minutes === 'number' ? durationText(a.grant.minutes) : 'the time shown'}, in this chat only.`
    // "At most": approving late in a short wait leaves less, because approval never extends the request's deadline.
    : `This one action, once, within ${ttlMinutes} minutes at most.`;
  const view = (a: StoredApproval) => {
    const phoneReviewURL = livePhone.has(a) ? phoneURL(a) : undefined;
    const shown = { ...publicView(a), allows: allows(a), ...(phoneReviewURL ? { phoneReviewURL } : {}) };
    return remote(a, facts.get(a)) ? { ...shown, remote: true, epoch: remoteEpoch(), digest: remoteDigest(a) } : shown;
  };
  // Derive file names ourselves; a persisted path never authorizes deletion elsewhere.
  const imageFile = (id: unknown) => imageRoot && typeof id === 'string' && /^[a-f0-9]{16}$/.test(id)
    ? path.join(imageRoot, id + '.jpg') : undefined;
  function removePicture(a: StoredApproval) {
    const file = imageFile(a.id);
    if (file) {
      try { fs.rmSync(file, { force: true }); }
      catch { log('approval capture cleanup failed'); }
    }
    delete a.imagePath; delete a.box; delete a.drag;
  }
  // DRAG-PICTURE: a drag (an action with `to`) keeps its picture only with both of its marks and no lone `box`; any other
  // pictured action keeps it only with one `box` and no drag marks. A picture that could show one end of a drag as the
  // whole action, or two marks for one point, is dropped and the card shows none.
  function savePicture(a: StoredApproval, picture: unknown, drag: boolean) {
    if (picture === undefined || !imageRoot) return;
    try {
      if (!isRecord(picture) || picture.mimeType !== 'image/jpeg' || typeof picture.data !== 'string'
        || picture.data.length > 1400000) throw new Error('invalid capture');
      const marks = drag ? isRecord(picture.drag) && picture.box === undefined ? [picture.drag.from, picture.drag.to] : []
        : picture.drag === undefined ? [picture.box] : [] /* DRAG_PICTURE_TEST_POINT */;
      const { width, height } = picture;
      if (!marks.length || typeof width !== 'number' || typeof height !== 'number' || !Number.isInteger(width) || !Number.isInteger(height)
        || width < 1 || height < 1 || width > 1200 || height > 720
        || !marks.every(box => isRecord(box) && ['x', 'y', 'width', 'height'].every(key => typeof box[key] === 'number' && Number.isFinite(box[key]))))
        throw new Error('invalid capture');
      const [b, end] = (marks as unknown as ImageBox[]).map(m => ({ x: m.x, y: m.y, width: m.width, height: m.height }));
      for (const m of end ? [b, end] : [b])
        if (m.x < 0 || m.y < 0 || m.width <= 0 || m.height <= 0 || m.x + m.width > width + 0.01 || m.y + m.height > height + 0.01) throw new Error('invalid box');
      const bytes = Buffer.from(picture.data, 'base64');
      if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) throw new Error('invalid JPEG');
      fs.mkdirSync(imageRoot, { recursive: true, mode: 0o700 });
      fs.chmodSync(imageRoot, 0o700);
      const file = imageFile(a.id)!;
      fs.writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' });
      captureHashes.set(a, crypto.createHash('sha256').update(bytes).digest('hex'));
      a.imagePath = file;
      if (end) a.drag = { from: b, to: end }; else a.box = b;
    } catch {
      removePicture(a);
      log('approval capture unavailable: invalid image or storage failure');
    }
  }
  function pruneImages() {
    if (!imageRoot || !fs.existsSync(imageRoot)) return;
    expire();
    const keep = new Set([...entries.values()].filter(a => (a.status === 'pending' || a.status === 'granted')
      && a.imagePath === imageFile(a.id) && (isRecord(a.box) || isRecord(a.drag))).map(a => path.basename(String(a.imagePath))));
    for (const name of fs.readdirSync(imageRoot)) if (name.endsWith('.jpg') && !keep.has(name)) {
      try { fs.rmSync(path.join(imageRoot, name), { force: true }); }
      catch { log('approval capture orphan cleanup failed'); }
    }
    for (const a of entries.values()) if (a.imagePath && !keep.has(path.basename(String(a.imagePath)))) {
      delete a.imagePath; delete a.box; delete a.drag;
    }
  }
  // Invariant: a session grant request is never written to disk. It names a chat by its session key,
  // and that chat does not survive a restart, so a restored request could never be honoured.
  function persistable() { return [...entries.values()].filter(a => a.kind !== 'grant'); }
  function restore(list: unknown) {
    // Invariant: approval records without an action binding cannot authorize a tab action.
    if (list && !Array.isArray(list) && typeof list !== 'string') throw new TypeError('(list || []) is not iterable');
    for (const a of Array.isArray(list) || typeof list === 'string' ? list : []) if (isRecord(a) && a.id && /^[a-f0-9]{64}$/.test(String(a.actionHash)) && a.kind !== 'grant') {
      // AUTH-WAIT: malformed persisted timestamps must never produce an immortal request.
      if (typeof a.createdAt !== 'string' || typeof a.expiresAt !== 'string'
        || !Number.isFinite(Date.parse(a.createdAt)) || !Number.isFinite(Date.parse(a.expiresAt))) continue;
      // A restored sign-in must have a valid origin before snapshots or expiry can expose it.
      if (a.kind === 'signin') {
        try { signinSite(a.url); } catch { continue; }
      }
      // Invariant: persisted status alone never restores grant authority. A daemon restart
      // requires a fresh signed app decision; the durable proof journal still rejects replay.
      if (a.status === 'granted') { a.status = 'pending'; delete a.resolvedAt; delete a.by; delete a.decidedAt; }
      // A crashed fill may already have written. Its claim can never be released after restart.
      if (a.status === 'claimed') a.status = 'ambiguous';
      entries.set(a.id, a);
      deadlines.set(a, performance.now() + Math.max(0, Date.parse(String(a.expiresAt)) - Date.now()));
    }
  }
  function resolve(a: StoredApproval, status: string, extra: Partial<ApprovalRecord> = {}) {
    // AUTH-WAIT: waiting for the user never extends usable authority beyond the original TTL.
    if (status === 'granted') {
      a.expiresAt = new Date(Math.min(Date.parse(String(a.expiresAt)), Date.now() + ttlMinutes * 60000)).toISOString();
      deadlines.set(a, Math.min(deadlines.get(a) ?? Infinity, performance.now() + ttlMinutes * 60000));
    }
    else removePicture(a);
    Object.assign(a, extra, { status, resolvedAt: new Date().toISOString() });
    for (const wake of waiters.get(a.id) ?? []) wake();
    onChange();
    emit('approval.resolved', { approval: view(a), tab: a.tab });
  }
  function expire() {
    for (const a of entries.values()) {
      if ((a.status === 'pending' || a.status === 'granted') && (Date.now() >= Date.parse(String(a.expiresAt)) || performance.now() >= (deadlines.get(a) ?? Infinity))) resolve(a, 'expired');
    }
  }
  const timer = setInterval(expire, 1000);
  timer.unref();
  function pendingFor(action: ApprovalAction, targetSelector?: string) {
    expire();
    return [...entries.values()].find(a => a.status === 'pending' && a.actionHash === actionHash(action) && a.targetSelector === targetSelector);
  }
  // SAME-ACTION invariant: a granted, unused approval is found only for the identical action: the same hash (caller, chat
  // when the call has one, tab, page, element, keyed transaction and document) and the same element reference. The
  // caller then spends it through consume, so it stays single use and within its TTL (expire runs first), and a request
  // from another caller or chat, or for changed details, never matches and gets its own card. Session grants and
  // standing requests are acted on by the broker when signed and are never left granted for an agent to spend.
  function grantedFor(action: ApprovalAction, targetSelector?: string) {
    expire();
    const hash = actionHash(action);
    return [...entries.values()].find(a => a.kind !== 'grant' && a.actionHash === hash && a.targetSelector === targetSelector
      && (a.status === 'granted' || a.status === 'claimed' || a.status === 'ambiguous'
        && Date.now() < Date.parse(String(a.expiresAt)) && performance.now() < (deadlines.get(a) ?? 0)));
  }
  // HELD-WAIT: resolves with the record's status once it leaves pending, or as it stands after `ms`, or when `abort`
  // settles (the asking connection closed). Invariant: never longer than the record's own deadline, so a call waiting
  // here cannot outlive the request it waits for; the expiry sweep resolves the record, which wakes the wait.
  function waitFor(id: unknown, ms: number, abort?: Promise<unknown>): Promise<string> {
    const a = entries.get(String(id));
    const status = () => String(entries.get(String(id))?.status ?? 'unknown');
    if (!a || a.status !== 'pending') return Promise.resolve(status());
    const bound = Math.max(0, Math.min(ms, (deadlines.get(a) ?? Infinity) - performance.now(), Date.parse(String(a.expiresAt)) - Date.now()));
    return new Promise(done => {
      const set = waiters.get(a.id) ?? new Set<() => void>();
      waiters.set(a.id, set);
      const finish = () => {
        clearTimeout(timer); set.delete(finish);
        if (!set.size) waiters.delete(a.id);
        done(status());
      };
      const timer = setTimeout(finish, bound);
      set.add(finish);
      abort?.then(finish, finish);
    });
  }
  function hold({ oneShot = false, kind, tab = null, caller, url, detail, reason, action, picture, targetSelector, rememberable = false, grant, remoteFacts, extendedWait = false, context, binding, scope, holdKind, choices, stake }: { oneShot?: boolean; kind: string; tab?: unknown; caller: string; url: unknown; detail: string; reason?: string; action: ApprovalAction; picture?: unknown; targetSelector?: string; rememberable?: boolean; grant?: GrantSpec; remoteFacts?: RemoteFacts; extendedWait?: boolean; context?: ApprovalContext; binding?: Binding; scope?: CoverView;
    holdKind?: Kind; choices?: { alwaysKind?: { kind: string; site: string }; grantRules?: string[] };
    // A fixed line from the broker that replaces the kind's at-stake line. Display only.
    stake?: string }) {
    expire();
    const hash = actionHash(action);
    const existing = pendingFor(action, targetSelector);
    if (existing) return existing;
    // AUTH-WAIT: cap live records and their <=1 MB pictures without evicting a user's request.
    if (activeCount() >= 100) throw new GateError('approval-capacity', '100 requests are waiting; resolve existing requests before adding more');
    const now = Date.now();
    const a = { id: crypto.randomBytes(8).toString('hex'), kind, tab, caller, url: cleanURL(url),
      ...(rememberable ? { rememberable: true } : {}), ...(targetSelector ? { targetSelector } : {}), ...(grant ? { grant: Object.freeze({ ...grant, rules: Object.freeze(grant.rules.map(rule => Object.freeze({ ...rule }))) }) } : {}),
      // Set once, from the request that created the record; a later identical request does not rewrite it.
      context: Object.freeze({ ...(context ?? { agent: harnessName(caller) }) }),
      // GRANT-ORIGIN: the exact site(s) a grant from this card covers, and a plain line naming siblings it leaves out.
      // Display only, like context: not in the action hash or any signed message.
      ...(holdKind ? { holdKind, ...(stake ?? AT_STAKE[holdKind] ? { atStake: stake ?? AT_STAKE[holdKind] } : {}) } : {}),
      ...(choices?.alwaysKind ? { alwaysKind: Object.freeze({ ...choices.alwaysKind }) } : {}),
      ...(choices?.grantRules?.length ? { grantRules: Object.freeze([...choices.grantRules]) } : {}),
      ...(scope ? { scope: Object.freeze({ covers: Object.freeze([...scope.covers]), ...(scope.hint ? { hint: scope.hint } : {}) }) } : {}),
      // A session grant's text is built by the broker from validated parts (no queries; its label is cleaned
      // first) and is exactly what the user signs, so it is stored as built and never rewritten.
      detail: kind === 'grant' ? detail : cleanDetail(detail), reason: cleanDetail(reason), actionHash: hash, status: 'pending',
      createdAt: new Date(now).toISOString(), expiresAt: new Date(now + (extendedWait ? waitMinutes : ttlMinutes) * 60000).toISOString(),
      // EVAL-READONLY: a script to approve is shown as it runs (cleanDetail would eat `?.` and `a ? b : c`), only its
      // credential-bearing URL values redacted, as every broker output is.
      ...(kind === 'eval' ? { detail: redactURLText(detail) } : {}) };
    savePicture(a, picture, action.to !== undefined);
    if (oneShot && kind !== 'grant') livePhone.add(a);
    entries.set(a.id, a);
    deadlines.set(a, performance.now() + (extendedWait ? waitMinutes : ttlMinutes) * 60000);
    // Attached before the event goes out, so the first announcement already says whether it can be answered remotely.
    if (remoteFacts) facts.set(a, remoteFacts);
    if (binding) bindings.set(a, binding);
    const recent = [...entries.values()].filter(x => !['pending', 'granted', 'claimed'].includes(String(x.status)));
    for (const old of recent.slice(0, Math.max(0, recent.length - 40))) entries.delete(old.id);
    onChange();
    emit('approval.pending', { approval: view(a), tab });
    return a;
  }
  // The agent asked again for a request that is still waiting: the verdict is a function of the action the
  // hash binds, so the facts are simply refreshed. This is also how a record restored after a restart gets them
  // back; if that makes it answerable from the user's other device, it is announced again, so a listener that
  // only watches events learns of it.
  function attach(a: StoredApproval, remoteFacts: RemoteFacts | undefined) {
    const before = remote(a, facts.get(a));
    if (remoteFacts) facts.set(a, remoteFacts);
    else facts.delete(a);
    if (!before && remote(a, facts.get(a))) emit('approval.pending', { approval: view(a), tab: a.tab });
  }
  function get(id: unknown) {
    expire();
    const a = entries.get(String(id));
    if (!a) throw new GateError('approval-unknown', `approval ${id}: unknown`);
    return a;
  }
  // Invariant: authority is signed, single use, and bound to the caller, resolved tab,
  // current page, and full action (queries included only in its hash). Files grant nothing.
  // TX-BIND and FRAME-BIND: the hash covers the transaction digest and the acting document, so an approval spent after
  // either changed is refused here, before anything reaches the page.
  function requireGranted(id: unknown, action: ApprovalAction, targetSelector?: string, binding?: Binding) {
    const a = get(id);
    if (a.actionHash !== actionHash(action)) {
      const was = bindings.get(a), same = (key: keyof Binding) => JSON.stringify(was?.[key]) === JSON.stringify(binding?.[key]);
      // Another document is named first: its transaction is then another one too.
      if (was && binding && !(same('frame') && same('origin'))) throw new GateError('approval-mismatch', `approval ${id} no longer matches: `
        + 'the action now falls in a different document (another site, or the page reloaded) than the one approved, so nothing was done; look again and ask for a new approval');
      if (was && binding && !same('transaction')) throw new GateError('approval-mismatch', `approval ${id} no longer matches: the details `
        + 'around that control (amount, recipient, message) changed since it was approved, so nothing was done; look again and ask for a new approval');
      throw new GateError('approval-mismatch', `approval ${id} is for a different action`);
    }
    if (a.targetSelector !== undefined && a.targetSelector !== targetSelector) throw new GateError('approval-mismatch', `approval ${id} is for a different element`);
    if (a.status === 'pending') throw new GateError('held', `approval ${id} still pending`, approvalRef(a));
    if (a.status === 'denied') throw new GateError('denied', `approval ${id} was denied`);
    if (a.status === 'ambiguous') throw new GateError('fill-ambiguous', FILL_AMBIGUOUS);
    if (a.status !== 'granted') throw new GateError(`approval-${a.status}`, `approval ${id} is ${a.status}`);
    return a;
  }
  function consume(id: unknown, action: ApprovalAction, targetSelector?: string, binding?: Binding) {
    const a = requireGranted(id, action, targetSelector, binding);
    resolve(a, 'used', { usedAt: new Date().toISOString() });
    return view(a);
  }
  const fillAttempts = new WeakMap<StoredApproval, number>();
  const revokedClaims = new WeakSet<StoredApproval>();
  // SECRET-FILL: claim synchronously before credential IO. Persist before dispatch; only a
  // confirmed pre-dispatch failure can release this exact claim, without renewing its deadline.
  function claimFill(id: unknown, action: ApprovalAction, targetSelector: string | undefined, binding?: Binding) {
    const a = requireGranted(id, action, targetSelector, binding);
    const attempts = (fillAttempts.get(a) ?? 0) + 1;
    fillAttempts.set(a, attempts);
    a.status = 'claimed';
    onChange();
    const deadline = Math.min(Date.parse(String(a.expiresAt)), Date.now() + (deadlines.get(a) ?? 0) - performance.now());
    let settled = false;
    return { id: String(a.id), deadline, mayDispatch: () => a.status === 'claimed' && !revokedClaims.has(a), settle(outcome: 'not-dispatched' | 'moved' | 'spent' | 'ambiguous') {
      if (settled || a.status !== 'claimed') return false;
      settled = true;
      if (outcome === 'spent' || outcome === 'ambiguous') {
        resolve(a, outcome === 'spent' ? 'used' : 'ambiguous', { usedAt: new Date().toISOString() });
        return false;
      }
      if (Date.now() >= deadline || performance.now() >= (deadlines.get(a) ?? 0)) { resolve(a, 'expired'); return false; }
      if (outcome === 'moved' || attempts >= 5 || revokedClaims.has(a)) { resolve(a, 'cancelled'); return false; }
      resolve(a, 'granted');
      return true;
    } };
  }
  function signed(id: unknown, verb: 'grant' | 'deny', proof: unknown, verifier: ReturnType<typeof createProofVerifier>, message: typeof approvalMessage,
    { remember = false, onRemember }: { remember?: unknown; onRemember?: (site: string, send?: SendRule, kind?: string) => void } = {}) {
    const a = get(id);
    if (a.status !== 'pending') throw new GateError('approval-invalid', `approval ${id} is not pending`);
    const send = a.rememberable === true ? sendRule(a.url, a.kind, a.reason) : undefined;
    const upload = a.rememberable === true && a.kind === 'upload' && a.reason === UPLOAD_HOLD ? uploadSite(a.url) : undefined;
    // KIND-CARD: "Always allow <kind> on <site>" for script, checkout, delete and post.
    const always = rememberedKind(a);
    if (typeof remember !== 'boolean' || remember && (verb !== 'grant' || a.kind !== 'signin' && !send && !upload && !always)) {
      throw new GateError('approval-invalid', 'remember requires a boolean on a sign-in grant, eligible send grant, eligible upload grant or a card that offers Always allow');
    }
    verifier.verify(proof, message(verb, a, isRecord(proof) ? proof.ts : undefined, remember));
    // Verification and journal writes can cross the request deadline.
    if (get(id).status !== 'pending') throw new GateError('approval-invalid', `approval ${id} is not pending`);
    // Durable policy must be saved before a remember decision can resolve the hold.
    if (remember) {
      if (!onRemember) throw new GateError('approval-invalid', 'remember storage unavailable');
      if (always && !send && !upload && a.kind !== 'signin') onRemember(always.site, undefined, always.kind);
      else onRemember(send?.site ?? upload ?? signinSite(a.url), send);
    }
    resolve(a, verb === 'grant' ? 'granted' : 'denied', { by: 'signed-proof' });
    return view(a);
  }
  // The user's other device answered. Its signature was checked and spent by remote.ts before this runs.
  // Invariant: only a pending record is resolved, and `by` says who decided, so the record, the events and the
  // owner's panel can always tell a Touch ID answer from a remote one.
  function resolveRemote(id: unknown, verb: 'grant' | 'deny', by: 'remote' | 'phone-passkey' = 'remote') {
    const a = get(id);
    if (a.status === 'pending') resolve(a, verb === 'grant' ? 'granted' : 'denied', { by, decidedAt: new Date().toISOString() });
    else throw new GateError('approval-invalid', `approval ${id} is not pending`);
    return view(a);
  }
  function cancel(id: unknown) {
    const a = get(id);
    if (!(a.status === 'pending' || a.status === 'granted')) throw new GateError('approval-invalid', `approval ${id} is ${a.status}`);
    resolve(a, 'cancelled');
    return view(a);
  }
  function revokeRemote(by: 'remote' | 'phone-passkey' = 'remote') {
    // AUTH-PHONE: remove every affected authority before any fallible save, cleanup or event.
    // Do not call list/get here: an unrelated expiry sweep may fail while saving its own change.
    // A claimed write already handed to the extension may finish but may never be re-granted on a preparation failure.
    for (const a of entries.values()) if (a.status === 'claimed' && a.by === by) revokedClaims.add(a);
    const revoked = [...entries.values()].filter(a => a.status === 'granted' && a.by === by);
    for (const a of revoked) Object.assign(a, { status: 'cancelled', resolvedAt: new Date().toISOString() });
    for (const a of revoked) removePicture(a);
    if (revoked.length) onChange();
    for (const a of revoked) emit('approval.resolved', { approval: view(a), tab: a.tab });
  }
  // A session grant has no agent retry: the broker acts on the signed decision itself, then closes
  // the record here, so a decision can never be acted on twice.
  function complete(id: unknown) {
    // No expiry sweep here: this closes the very record a signature resolved a moment ago, and a
    // sweep landing in between must not turn a granted decision into an error after it was acted on.
    const a = entries.get(String(id));
    if (!a || a.status !== 'granted') throw new GateError('approval-invalid', `approval ${id} is ${a ? String(a.status) : 'unknown'}`);
    resolve(a, 'used', { usedAt: new Date().toISOString() });
    return view(a);
  }
  // Whether the user's other device may answer this record right now. The very call that decides the `remote`
  // flag in every list and event, so what the device is shown and what the broker accepts cannot disagree.
  function remotable(a: StoredApproval) { return remote(a, facts.get(a)); }
  function pendingMatching(test: (a: StoredApproval) => boolean) {
    expire();
    return [...entries.values()].filter(a => a.status === 'pending' && test(a));
  }
  function list() {
    expire();
    const all = [...entries.values()];
    return { pending: all.filter(a => (a.status === 'pending' || a.status === 'granted')).map(view),
      recent: all.filter(a => !(a.status === 'pending' || a.status === 'granted')).reverse().slice(0, 20).map(view) };
  }
  return { phoneRecord: (id: unknown) => { const a = get(id); if (!livePhone.has(a)) throw new GateError('approval-invalid', 'not a live one-time request'); return { ...a, captureHash: captureHashes.get(a) }; }, pendingFor, grantedFor, waitFor, pendingMatching, pruneImages, hold, attach, remotable, consume, claimFill, signed, resolveRemote, revokeRemote, cancel, complete, get, list, restore, persistable, stop: () => clearInterval(timer) };
}
