import { execFile, spawn } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { isRecord } from '../shared/protocol.ts';

// Recovery when the Chrome bridge is down because the user's Chrome stopped (crash or quit), or its
// extension/native host died. It runs only when an agent asks for the browser, never on its own timer,
// so a Chrome the user quit stays closed until something needs it.
// Stalls are established by repeated bridge timeouts or a host that does not respawn. Recovery
// gracefully quits Chrome, never signals it, and proves the restored bridge with a tabs request.
// The same tabs request is asked before any restart: an attached socket alone never clears a stall, but
// a Chrome that lists its tabs works, so it is never quit.
// Restart attempts are reserved durably before quitting, so failures cannot create restart loops.
export type HealState = 'stalled' | 'connected' | 'disconnected' | 'waiting-extension' | 'relaunching' | 'needs-owner';
export interface HealLimits {
  stallCount: number; stallWindowMs: number; hostGraceMs: number; quitWaitMs: number; restartCooldownMs: number;
  extensionWaitMs: number; relaunchWaitMs: number; probeWaitMs: number; restartProofMs: number; cooldownMs: number; windowMs: number;
  maxRelaunches: number; ownerRecheckMs: number; reportedWaitMs: number; pollMs: number; maxPollMs: number;
}
export const DEFAULT_HEAL_LIMITS: HealLimits = {
  stallCount: 3, stallWindowMs: 5 * 60 * 1000, hostGraceMs: 15000, quitWaitMs: 20000, restartCooldownMs: 30 * 60 * 1000,
  extensionWaitMs: 15000, relaunchWaitMs: 45000, probeWaitMs: 10000, restartProofMs: 25000, cooldownMs: 10 * 60 * 1000, windowMs: 60 * 60 * 1000,
  maxRelaunches: 3, ownerRecheckMs: 2 * 60 * 1000, reportedWaitMs: 1000, pollMs: 250, maxPollMs: 2000,
};
export const OWNER_RELOAD = 'Open chrome://extensions in Chrome, find Gaddi, make sure its switch is on, and press Reload (the circular arrow).';
// Fixed extension ID derived from extension/manifest.json ("key") and bridge/com.abcastor.gaddi.bridge.json.
export const GADDI_EXTENSION_ID = 'dkdhddaljaegpbloohdplknmghpgkoce';

export interface ChromeProfile {
  /** Chrome profile folder inside the user data dir (e.g. "Default", "Profile 2"). */
  directory: string;
  /** Human-readable profile name from Chrome's Local State (never an email), if known. */
  name?: string;
}

export function formatChromeProfile(profile: ChromeProfile): string {
  const name = profile.name?.trim();
  if (!name || name.toLowerCase() === profile.directory.toLowerCase()) return profile.directory;
  return `${name} (${profile.directory})`;
}

function isSafeProfileDirectory(directory: string): boolean {
  return directory.length > 0 && directory.length <= 128
    && !/[\x00-\x1f\x7f/\\]/.test(directory)
    && directory !== '.' && directory !== '..' && !directory.startsWith('-')
    && directory !== 'System Profile' && directory !== 'Guest Profile';
}

function extensionStateInProfile(profilePath: string, extensionId: string): 'enabled' | 'disabled' | 'absent' {
  let seenDisabled = false;
  for (const filename of ['Secure Preferences', 'Preferences']) {
    let parsed: unknown;
    try { parsed = JSON.parse(fs.readFileSync(path.join(profilePath, filename), 'utf8')); }
    catch { continue; }
    const settings = isRecord(parsed) && isRecord(parsed.extensions) && isRecord(parsed.extensions.settings)
      ? parsed.extensions.settings : undefined;
    const entry = settings && isRecord(settings[extensionId]) ? settings[extensionId] : undefined;
    if (!entry) continue;
    // Chromium Extension::State: 0 = DISABLED, 1 = ENABLED, 2 = EXTERNAL_EXTENSION_UNINSTALLED.
    if (entry.state === 2) continue;
    if (entry.state === 0) { seenDisabled = true; continue; }
    return 'enabled';
  }
  return seenDisabled ? 'disabled' : 'absent';
}

/**
 * Resolves which Chrome profile Gaddi should open. Reads only profile folder keys and display names
 * from Chrome's Local State (never account emails) and checks whether each profile directory exists on disk.
 * When `configured` is omitted, chooses the profile where the Gaddi extension is installed (or the sole profile).
 * Throws a plain error rather than opening another person's profile when the chosen one is missing or ambiguous.
 */
export function resolveChromeProfile({ userDataDir, configured, extensionId = GADDI_EXTENSION_ID }: {
  userDataDir: string; configured?: string; extensionId?: string;
}): ChromeProfile {
  let parsed: unknown;
  try { parsed = JSON.parse(fs.readFileSync(path.join(userDataDir, 'Local State'), 'utf8')); }
  catch { parsed = undefined; }
  const infoCache = isRecord(parsed) && isRecord(parsed.profile) && isRecord(parsed.profile.info_cache)
    ? parsed.profile.info_cache : undefined;
  const wanted = configured?.trim();
  if (!infoCache) {
    if (wanted) throw new Error(`Chosen Chrome profile "${wanted}" no longer exists (Chrome's Local State is missing or unreadable). Gaddi did not open another profile.`);
    throw new Error("Gaddi could not determine which Chrome profile to open (Chrome's Local State is missing or unreadable). Set browser.profile in policy.json or open Chrome yourself.");
  }
  const profiles: ChromeProfile[] = [];
  for (const [directory, meta] of Object.entries(infoCache)) {
    if (!isSafeProfileDirectory(directory)) continue;
    try { if (!fs.statSync(path.join(userDataDir, directory)).isDirectory()) continue; }
    catch { continue; }
    // Read only the display name, never user_name/email or other account fields.
    const name = isRecord(meta) && typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : undefined;
    profiles.push({ directory, ...(name ? { name } : {}) });
  }
  if (wanted) {
    const byDirectory = profiles.find(profile => profile.directory === wanted);
    if (byDirectory) return byDirectory;
    const byName = profiles.filter(profile => profile.name && profile.name.toLowerCase() === wanted.toLowerCase());
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) {
      throw new Error(`Multiple Chrome profiles are named "${wanted}" (${byName.map(formatChromeProfile).join(', ')}). Set browser.profile in policy.json to the profile folder name so Gaddi opens the right one.`);
    }
    const available = profiles.length ? ` (available: ${profiles.map(formatChromeProfile).join(', ')})` : '';
    throw new Error(`Chosen Chrome profile "${wanted}" no longer exists${available}. Gaddi did not open another profile. Update browser.profile in policy.json or open Chrome yourself.`);
  }
  const enabled: ChromeProfile[] = [], installed: ChromeProfile[] = [];
  for (const profile of profiles) {
    const state = extensionStateInProfile(path.join(userDataDir, profile.directory), extensionId);
    if (state === 'enabled') { enabled.push(profile); installed.push(profile); }
    else if (state === 'disabled') installed.push(profile);
  }
  if (enabled.length === 1) return enabled[0];
  if (enabled.length > 1) {
    throw new Error(`Gaddi is installed in more than one Chrome profile (${enabled.map(formatChromeProfile).join(', ')}). Set browser.profile in policy.json so Gaddi always opens yours.`);
  }
  if (installed.length === 1) return installed[0];
  if (installed.length > 1) {
    throw new Error(`Gaddi is installed in more than one Chrome profile (${installed.map(formatChromeProfile).join(', ')}). Set browser.profile in policy.json so Gaddi always opens yours.`);
  }
  if (profiles.length === 1) return profiles[0];
  if (profiles.length > 1) {
    throw new Error(`Chrome has multiple profiles (${profiles.map(formatChromeProfile).join(', ')}) and Gaddi could not tell which one has the Gaddi extension. Set browser.profile in policy.json so Gaddi does not open another person's profile.`);
  }
  throw new Error("No Chrome profile was found in Chrome's Local State. Gaddi did not open Chrome.");
}

export function chromeLaunchCommand(app: string, profile: ChromeProfile): string[] {
  // -g: reopen in the background; --profile-directory pins the chosen profile; --restore-last-session reopens its tabs.
  return ['/usr/bin/open', '-g', '-a', app, '--args', `--profile-directory=${profile.directory}`, '--restore-last-session'];
}

export interface HealStatus {
  state: HealState; message?: string; since?: string; lastRelaunch?: string;
  lastRecovery?: { at: string; action: 'reconnect' | 'relaunch'; message: string; profile?: ChromeProfile };
}
export interface HealDeps {
  /** Off: ensure() never probes or launches, callers keep the plain bridge error. */
  enabled?: boolean;
  connected(): boolean;
  chromeRunning(): Promise<boolean>;
  /** Resolves the Chrome profile to open before quitting or relaunching; throws if missing or ambiguous. */
  resolveProfile?(): ChromeProfile;
  launch(profile?: ChromeProfile): Promise<void>;
  quit?(): Promise<void>;
  /** Wakes a Chrome that macOS paused when memory ran out; harmless to one that runs. False: nothing was woken. */
  wake?(): Promise<boolean>;
  reserveRestart?(at: number, cooldownMs: number): boolean;
  auditRestart?(at: number, reason: string, profile?: ChromeProfile): void;
  /** Lists Chrome's tabs, giving up at `deadline` (epoch ms) when one is given. */
  tabCount?(deadline?: number): Promise<number>;
  notify(text: string): void;
  log?(...args: unknown[]): void;
  now?(): number;
  limits?: Partial<HealLimits>;
}

export function createChromeHeal(deps: HealDeps) {
  const limits = { ...DEFAULT_HEAL_LIMITS, ...deps.limits };
  const now = deps.now ?? Date.now, log = deps.log ?? (() => {});
  let state: HealState = 'connected', message: string | undefined, since: number | undefined;
  let stalled = false, stallReason = '', failures: number[] = [], detachedAt: number | undefined;
  let lastRestart: number | undefined;
  function detectStall() {
    if (detachedAt !== undefined && !deps.connected() && now() - detachedAt >= limits.hostGraceMs)
      markStalled('The Chrome native host disconnected and did not respawn.');
  }
  function markStalled(reason: string) {
    if (stalled) return;
    incident++; since = now();
    stalled = true; stallReason = reason;
    if (!inflight) set('stalled', reason);
  }
  let incident = 0, notified = 0, recheckAt = 0;
  let relaunches: number[] = [];
  let lastRecovery: { at: number; action: 'reconnect' | 'relaunch'; message: string; profile?: ChromeProfile } | undefined;
  let inflight: Promise<string | undefined> | undefined;
  const waiters = new Set<() => void>();
  const iso = (at: number) => new Date(at).toISOString();
  const profileSession = (profile?: ChromeProfile) =>
    profile ? `profile ${formatChromeProfile(profile)} and its last session` : 'your profile and last session';
  const profileOnly = (profile?: ChromeProfile) =>
    profile ? ` with profile ${formatChromeProfile(profile)}` : '';

  function set(next: HealState, text?: string) { state = next; message = text; }
  function notifyOnce(text: string) {
    if (notified === incident) return;
    notified = incident;
    try { deps.notify(text); } catch (error) { log('recovery notice failed:', isRecord(error) ? error.code : undefined); }
  }
  // Event-driven, with a bounded polling backoff as a backstop for a missed attach event.
  function wait(ms: number): Promise<boolean> {
    if (deps.connected()) return Promise.resolve(true);
    return new Promise(resolve => {
      const deadline = now() + ms;
      let delay = limits.pollMs, timer: NodeJS.Timeout | undefined;
      const done = (value: boolean) => { clearTimeout(timer); waiters.delete(wake); resolve(value); };
      const wake = () => done(true);
      const poll = () => {
        if (deps.connected()) return done(true);
        const left = deadline - now();
        if (left <= 0) return done(false);
        timer = setTimeout(poll, Math.min(delay, left));
        delay = Math.min(delay * 2, limits.maxPollMs);
      };
      waiters.add(wake);
      timer = setTimeout(poll, Math.min(delay, ms));
    });
  }
  function recovered(action: 'reconnect' | 'relaunch', text: string, profile?: ChromeProfile) {
    lastRecovery = { at: now(), action, message: text, ...(profile ? { profile } : {}) };
    set('connected');
    // A self-reconnected extension is routine; a reopened Chrome is news to the user.
    if (action === 'relaunch') notifyOnce(text);
    log('chrome recovery:', action);
    return text;
  }
  function owner(text: string): never {
    set('needs-owner', text);
    recheckAt = now() + limits.ownerRecheckMs;
    notifyOnce(text);
    log('chrome recovery needs the owner');
    throw new Error(`chrome bridge not connected: ${text}`);
  }
  // The one proof that ends a stall: Chrome lists its tabs within `ms`. An error is not an
  // answer, but it is asked again until then: right after a start the extension can fail for a moment.
  async function tabsAnswer(ms: number): Promise<number | undefined> {
    const until = Date.now() + ms;
    let delay = limits.pollMs;
    while (deps.tabCount && deps.connected()) {
      const left = until - Date.now();
      if (left <= 0) break;
      let timer: NodeJS.Timeout | undefined;
      try {
        const tabs = await Promise.race([deps.tabCount(until),
          new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), left); })]);
        if (tabs === undefined) break;
        stalled = false; failures = []; detachedAt = undefined;
        return tabs;
      } catch (error) { log('tabs check failed:', error instanceof Error ? error.message.split('\n')[0] : 'error'); }
      finally { clearTimeout(timer); }
      await new Promise(resolve => setTimeout(resolve, Math.min(delay, Math.max(0, until - Date.now()))));
      delay = Math.min(delay * 2, limits.maxPollMs);
    }
    return undefined;
  }
  async function wakeChrome(): Promise<boolean> {
    try { return await deps.wake?.() ?? false; }
    catch (error) { log('waking Chrome failed:', error instanceof Error ? error.message.split('\n')[0] : 'error'); return false; }
  }
  const answersAgain = () => recovered('reconnect', 'Chrome answers Gaddi again; it was not restarted.');
  async function restartStalled(): Promise<string> {
    if (await tabsAnswer(limits.probeWaitMs) !== undefined) return answersAgain();
    // macOS pauses apps when memory runs out. A paused Chrome looks stalled and cannot quit either: wake it and ask
    // again before any restart, also inside the restart cooldown.
    if (await wakeChrome() && await wait(limits.probeWaitMs) && await tabsAnswer(limits.restartProofMs) !== undefined)
      return recovered('reconnect', 'Chrome had stopped answering. Gaddi woke it and it answers again; nothing was restarted.');
    const at = now();
    if (lastRestart !== undefined && at - lastRestart < limits.restartCooldownMs)
      return owner('Chrome is stalled. Gaddi already attempted a graceful restart within 30 minutes; no further restart will be attempted yet.');
    // Resolve the target profile before reserving a restart or quitting Chrome, so a missing profile
    // leaves the running Chrome untouched and never opens another person's profile.
    let profile: ChromeProfile | undefined;
    if (deps.resolveProfile) {
      try { profile = deps.resolveProfile(); }
      catch (error) { return owner(error instanceof Error ? error.message : 'Chosen Chrome profile is unavailable; Chrome was left untouched.'); }
    }
    let reserved = true;
    try { reserved = deps.reserveRestart?.(at, limits.restartCooldownMs) ?? true; }
    catch { return owner('Gaddi could not safely record a Chrome restart; Chrome was left untouched.'); }
    if (!reserved)
      return owner('Chrome is stalled. A graceful restart was already attempted within 30 minutes; no further restart will be attempted yet.');
    lastRestart = at;
    try { deps.auditRestart?.(at, stallReason, profile); }
    catch { return owner('Gaddi could not audit the Chrome restart; Chrome was left untouched.'); }
    set('relaunching', `Chrome stopped answering Gaddi. Gaddi is gracefully restarting Chrome with ${profileSession(profile)}.`);
    try {
      if (await deps.chromeRunning()) {
        if (!deps.quit) throw new Error('graceful quit unavailable');
        await deps.quit();
      }
      const deadline = now() + limits.quitWaitMs;
      while (await deps.chromeRunning()) {
        if (now() >= deadline) return owner('Chrome did not quit within the time limit. Gaddi stopped recovery and will never force-kill Chrome. Please quit and reopen Chrome yourself.');
        await new Promise(resolve => setTimeout(resolve, limits.pollMs));
      }
      await deps.launch(profile);
      if (!await wait(limits.relaunchWaitMs)) return owner(`Gaddi gracefully restarted Chrome${profileOnly(profile)} but the extension did not reconnect. ${OWNER_RELOAD}`);
      const tabs = await tabsAnswer(limits.restartProofMs);
      if (tabs === undefined) throw new Error('tabs check unanswered');
      return recovered('relaunch', `Chrome stopped answering Gaddi; Gaddi gracefully restarted it with ${profileSession(profile)}. The tabs check answered (${tabs} tabs).`, profile);
    } catch (error) {
      if (state === 'needs-owner') throw error;
      return owner('Chrome recovery could not complete the graceful restart and tabs check. Gaddi will never force-kill Chrome. Please check Chrome.');
    }
  }
  async function recover(): Promise<string | undefined> {
    if (state === 'connected') { incident++; since = now(); }
    if (state === 'needs-owner' && now() < recheckAt) {
      // Already reported: answer fast instead of making every call wait out the full budget again.
      if (stalled) { if (await tabsAnswer(limits.reportedWaitMs) !== undefined) return answersAgain(); }
      else if (await wait(limits.reportedWaitMs)) return recovered('reconnect', 'The Gaddi extension reconnected to Chrome.');
      throw new Error(`chrome bridge not connected: ${message}`);
    }
    if (stalled) return restartStalled();
    let running: boolean;
    try { running = await deps.chromeRunning(); }
    catch { return owner(`Gaddi cannot tell whether Chrome is running. Open Google Chrome; if it is already open, ${OWNER_RELOAD.charAt(0).toLowerCase()}${OWNER_RELOAD.slice(1)}`); }
    if (running) {
      set('waiting-extension', 'Chrome is open; waiting for the Gaddi extension to reconnect.');
      if (await wait(limits.extensionWaitMs)) return recovered('reconnect', 'The Gaddi extension reconnected to Chrome.');
      detectStall();
      if (stalled) return restartStalled();
      return owner(`Chrome is open but the Gaddi extension is not connected. ${OWNER_RELOAD}`);
    }
    const at = now();
    relaunches = relaunches.filter(time => time > at - limits.windowMs);
    const last = relaunches.at(-1);
    if (last !== undefined && (at - last < limits.cooldownMs || relaunches.length >= limits.maxRelaunches))
      return owner(`Chrome is not running. Gaddi already reopened it at ${iso(last)} and will not reopen it again so soon. Open Google Chrome yourself.`);
    // Resolve the target profile before consuming a relaunch slot or opening Chrome, so a missing
    // profile refuses cleanly and never opens another person's profile.
    let profile: ChromeProfile | undefined;
    if (deps.resolveProfile) {
      try { profile = deps.resolveProfile(); }
      catch (error) { return owner(error instanceof Error ? error.message : 'Chosen Chrome profile is unavailable; Gaddi did not open Chrome.'); }
    }
    relaunches.push(at);
    set('relaunching', `Chrome had stopped (crash or quit). Gaddi is reopening it with ${profileSession(profile)}.`);
    try { await deps.launch(profile); }
    catch { return owner(`Chrome had stopped and Gaddi could not reopen it${profileOnly(profile)}. Open Google Chrome yourself.`); }
    if (await wait(limits.relaunchWaitMs)) {
      let tabs: number | undefined;
      try { tabs = await deps.tabCount?.(); } catch (error) { tabs = undefined; log('tab count after relaunch unavailable:', error instanceof Error ? error.message.split('\n')[0] : 'error'); }
      const restored = typeof tabs === 'number' ? `; ${tabs} tab${tabs === 1 ? '' : 's'} open again` : '';
      return recovered('relaunch', `Chrome had stopped (crash or quit); Gaddi reopened it with ${profileSession(profile)}${restored}.`, profile);
    }
    let still: boolean | undefined;
    try { still = await deps.chromeRunning(); } catch { still = undefined; }
    return owner(still
      ? `Gaddi reopened Chrome${profileOnly(profile)} but the Gaddi extension has not connected. ${OWNER_RELOAD}`
      : `Gaddi tried to reopen Chrome${profileOnly(profile)} but it is not running. Open Google Chrome yourself; Gaddi will not reopen it again before ${iso(at + limits.cooldownMs)}.`);
  }
  return {
    /** Resolve when the bridge is usable. Returns a recovery note when it had to recover, throws a plain instruction when it cannot. */
    ensure(): Promise<string | undefined> {
      if (deps.enabled === false) return Promise.resolve(undefined);
      detectStall();
      if (deps.connected() && !stalled) {
        if (state !== 'connected') set('connected');
        return Promise.resolve(undefined);
      }
      inflight ??= recover().finally(() => { inflight = undefined; });
      return inflight;
    },
    outcome(ok: boolean) {
      if (deps.enabled === false) return;
      if (ok) { failures = []; return; }
      failures = failures.filter(at => now() - at <= limits.stallWindowMs);
      failures.push(now());
      if (failures.length >= limits.stallCount) markStalled(`${failures.length} consecutive Chrome bridge requests timed out within five minutes.`);
    },
    detached() { detachedAt ??= now(); },
    /** The bridge attached: end the incident and release anyone waiting. */
    attached() {
      detachedAt = undefined;
      // Called inside bridge.attach, before its reply is written; the native host drops any request that
      // overtakes that reply. Wake waiters on the next macrotask so their first request follows it.
      const woken = [...waiters];
      setImmediate(() => { for (const wake of woken) wake(); });
      if (!inflight && !stalled && state !== 'connected') {
        if (state === 'needs-owner') lastRecovery = { at: now(), action: 'reconnect', message: 'The Gaddi extension reconnected to Chrome.' };
        set('connected');
      }
    },
    status(): HealStatus {
      detectStall();
      const live = deps.connected() && !stalled;
      const shown: HealState = stalled && state !== 'relaunching' && state !== 'needs-owner' ? 'stalled' : live ? 'connected' : state === 'connected' ? 'disconnected' : state;
      if (deps.enabled === false) return { state: live ? 'connected' : 'disconnected', ...(live ? {} : { message: 'Chrome bridge not connected; Chrome recovery is off for this broker.' }) };
      const text = live ? undefined : state === 'connected'
        ? 'Chrome bridge not connected; the next browser call checks Chrome and reopens it if it has stopped.' : message;
      return {
        state: shown, ...(text ? { message: text } : {}),
        ...(!live && since !== undefined && state !== 'connected' ? { since: iso(since) } : {}),
        ...(relaunches.length ? { lastRelaunch: iso(relaunches.at(-1)!) } : {}),
        ...(lastRecovery ? { lastRecovery: { at: iso(lastRecovery.at), action: lastRecovery.action, message: lastRecovery.message, ...(lastRecovery.profile ? { profile: lastRecovery.profile } : {}) } } : {}),
      };
    },
  };
}

// Production probe: his everyday Chrome is the browser root running the app's own executable without a
// separate --user-data-dir (agents' disposable Chromes always pass one) and without a helper --type.
function mainChromeRow(psOutput: string, executable: string) {
  return psOutput.split('\n').map(row => row.trim()).find(row => {
    const command = row.replace(/^\d+\s+/, '');
    return (command === executable || command.startsWith(executable + ' '))
      && !/(?:^|\s)--(?:type|user-data-dir|headless)(?:=|\s|$)/.test(command);
  });
}
export function mainChromeRunning(psOutput: string, executable: string) {
  return mainChromeRow(psOutput, executable) !== undefined;
}
export function mainChromePid(psOutput: string, executable: string): number | undefined {
  const pid = /^(\d+)\s/.exec(mainChromeRow(psOutput, executable) ?? '')?.[1];
  return pid === undefined ? undefined : Number(pid);
}
function processList(): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile('/bin/ps', ['-axww', '-o', 'pid=,command='], { timeout: 5000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => error ? reject(error) : resolve(stdout)));
}

function ownHome() {
  const home = process.env.GADDI_HOME;
  return !home || path.resolve(home) === path.join(os.homedir(), 'Library/Application Support/Gaddi');
}
function argv(name: string): string[] | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const value: unknown = JSON.parse(raw);
  if (!Array.isArray(value) || !value.length || !value.every(part => typeof part === 'string')) throw new Error(`${name} must be a JSON array of strings`);
  return value;
}
function run(command: string[], timeoutMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command[0], command.slice(1), { stdio: 'ignore', timeout: timeoutMs });
    child.once('error', reject);
    child.once('exit', code => resolve(code ?? -1));
  });
}

/** Wiring for the daemon. Tests replace the probe/launcher/quitter with GADDI_CHROME_PROBE / GADDI_CHROME_LAUNCH / GADDI_CHROME_QUIT (JSON argv). */
export function chromeControls(options: { profile?: string; userDataDir?: string; extensionId?: string } = {}) {
  const app = process.env.GADDI_CHROME_APP || '/Applications/Google Chrome.app';
  const executable = `${app}/Contents/MacOS/${app.split('/').at(-1)!.replace(/\.app$/, '')}`;
  const probe = argv('GADDI_CHROME_PROBE'), launcher = argv('GADDI_CHROME_LAUNCH'), quitter = argv('GADDI_CHROME_QUIT');
  const isOwner = ownHome();
  const restartPath = path.join(process.env.GADDI_HOME || path.join(os.homedir(), 'Library/Application Support/Gaddi'), 'chrome-restart.json');
  // Invariant: only the installed broker reads ~/Library/Application Support/Google/Chrome.
  // Any test broker (non-default GADDI_HOME) reads Chrome's Local State only from an explicitly supplied userDataDir.
  const userDataDir = options.userDataDir ?? process.env.GADDI_CHROME_USER_DATA_DIR
    ?? (isOwner && !probe && !launcher ? path.join(os.homedir(), 'Library/Application Support/Google/Chrome') : undefined);
  const resolveProfile = userDataDir !== undefined || options.profile !== undefined
    ? () => {
      if (!userDataDir) throw new Error(`Chosen Chrome profile "${options.profile}" cannot be checked without a Chrome user data directory.`);
      return resolveChromeProfile({ userDataDir, configured: options.profile, extensionId: options.extensionId });
    }
    : undefined;
  return {
    // Invariant: only the user's own broker (the default Gaddi home, which the installed service names
    // explicitly) may probe or open his Chrome. A broker with any other GADDI_HOME (every test) recovers
    // only through an explicitly supplied probe AND launcher.
    enabled: process.env.GADDI_CHROME_HEAL !== '0' && (probe && launcher ? true : !probe && !launcher && isOwner),
    ...(resolveProfile ? { resolveProfile } : {}),
    async chromeRunning() {
      if (probe) {
        const code = await run(probe, 5000);
        if (code === 0) return true;
        if (code === 1) return false;
        throw new Error('chrome probe failed');
      }
      return mainChromeRunning(await processList(), executable);
    },
    async wake() {
      // Test brokers must never signal the normal Chrome.
      if (probe || launcher || !isOwner) return false;
      const pid = mainChromePid(await processList(), executable);
      if (pid === undefined) return false;
      process.kill(pid, 'SIGCONT');
      return true;
    },
    reserveRestart(at: number, cooldownMs: number) {
      try {
        const saved = JSON.parse(fs.readFileSync(restartPath, 'utf8'));
        if (!Number.isFinite(saved.at) || at - saved.at < cooldownMs) return false;
      } catch (error) { if (!isRecord(error) || error.code !== 'ENOENT') return false; }
      fs.writeFileSync(restartPath + '.tmp', JSON.stringify({ at }), { mode: 0o600 });
      fs.renameSync(restartPath + '.tmp', restartPath);
      return true;
    },
    async quit() {
      if (quitter && probe && launcher) {
        const code = await run(quitter, 20000);
        if (code !== 0) throw new Error('Chrome refused graceful quit');
        return;
      }
      // Test brokers must never quit the normal Chrome profile, even with a fake launcher.
      if (probe || launcher || !isOwner) throw new Error('graceful quit requires the owner broker');
      const code = await run(['/usr/bin/osascript', '-e', 'quit app "Google Chrome"'], 20000);
      if (code !== 0) throw new Error('Chrome refused graceful quit');
    },
    async launch(profile?: ChromeProfile) {
      let command: string[];
      if (launcher) {
        command = profile ? [...launcher, `--profile-directory=${profile.directory}`] : launcher;
      } else {
        if (!profile) throw new Error('Chrome profile not resolved');
        command = chromeLaunchCommand(app, profile);
      }
      const code = await run(command, 20000);
      if (code !== 0) throw new Error(`chrome launcher exited ${code}`);
    },
  };
}
