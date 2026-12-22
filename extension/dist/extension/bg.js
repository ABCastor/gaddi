function actionErrorMessage(error) {
    return error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' ? error.message : '';
}
import { waitParams, wheelParams, versionParam, hasErrorCode, isRecord } from '../shared/protocol.js';
import { pageTask } from './content.js';
import { guardOf, guardNext, guardPageOf, guardedEvaluate } from './script-guard.js';
import { readEvaluation, rewriteRead } from './read.js';
import { manageExtensions } from './extensions.js';
import { createRecovery, RECOVERY_KEY } from './recovery.js';
import { createAgentWindow } from './windows.js';
import { armNewContexts, collectNewContexts, hookWindowOpen } from './popups.js';
import { removeSandboxBand } from './sandbox.js';
import { quietLeave, restoreLeave } from './leave.js';
import { enteredInput, asksToStay } from './unsaved.js';
const NATIVE_HOST = 'com.abcastor.gaddi.bridge';
let nativePort, reconnectTimer, retryDelay = 250, nextConnect = 0;
let healthTimer, healthSequence = 0;
let health;
const recovery = createRecovery({
    load: async () => (await chrome.storage.local.get(RECOVERY_KEY))[RECOVERY_KEY],
    save: value => chrome.storage.local.set({ [RECOVERY_KEY]: value }),
    reload: () => chrome.runtime.reload(),
});
const requestSelfReload = recovery.requestSelfReload;
// Invariant: page scripts cannot invoke this bridge. Only the native port supplies
// commands; there is no runtime.onMessage, external listener, or page event bus.
// tabs/scripting + all_urls inspect existing tabs; debugger supplies trusted input;
// nativeMessaging reaches the daemon; alarms revives a suspended reconnect loop.
// tabGroups organizes shared tabs; bookmarks grants read-only tree access here.
function checkHealth() {
    const port = nativePort;
    if (!port)
        return;
    clearTimeout(healthTimer);
    if (health && health.port === port) {
        if (Date.now() >= health.deadline) {
            health = undefined;
            // A native host can remain alive while its broker is absent or stalled.
            // Destroy the transport, never resend an outstanding page action.
            failNative(port, 'broker-unresponsive');
            return;
        }
    }
    else {
        health = { id: `health:${++healthSequence}`, port, deadline: Date.now() + 10000 };
        try {
            port.postMessage({ id: health.id, method: 'bridge.health', params: { lastSelfHeal: recovery.lastSelfHeal() } });
        }
        catch {
            failNative(port, 'native-disconnect');
            return;
        }
    }
    healthTimer = setTimeout(checkHealth, Math.max(0, health.deadline - Date.now()));
}
// Assigned by the live port so stale disconnects cannot affect its replacement.
let failNative = () => { };
function connectNative() {
    if (nativePort || Date.now() < nextConnect)
        return;
    clearTimeout(reconnectTimer);
    let port;
    try {
        port = chrome.runtime.connectNative(NATIVE_HOST);
    }
    catch {
        void recovery.failed('native-disconnect');
        nextConnect = Date.now() + retryDelay;
        reconnectTimer = setTimeout(connectNative, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 30000);
        return;
    }
    nativePort = port;
    port.onMessage.addListener((message) => {
        if (nativePort !== port)
            return;
        if (!message || !['string', 'number'].includes(typeof message.id))
            return;
        if (message.method === 'bridge.health') {
            if (health?.port !== port || message.id !== health.id)
                return;
            const result = isRecord(message) ? message.result : undefined;
            if (Date.now() >= health.deadline || !isRecord(result) || result.connected !== true) {
                failNative(port, 'broker-unresponsive');
                return;
            }
            health = undefined;
            retryDelay = 250;
            void recovery.healthy();
            clearTimeout(healthTimer);
            healthTimer = setTimeout(checkHealth, 15000);
            return;
        }
        if (message.method === 'chrome.selfReload') {
            const check = () => {
                if (nativePort !== port)
                    throw new Error('Self-reload transport disconnected');
                if (typeof message.deadline === 'number' && (!Number.isFinite(message.deadline) || Date.now() >= message.deadline))
                    throw new Error('Self-reload request deadline expired');
            };
            requestSelfReload('broker-requested', check).then(result => reply({ id: message.id, result }), error => reply({ id: message.id, error: { message: actionErrorMessage(error) || 'Self-reload request failed' } }));
            return;
        }
        withinDeadline(scope => dispatch(message, scope), message.deadline, () => nativePort === port).then(result => reply({ id: message.id, result }), error => reply({ id: message.id, error: { message: isSigninMethod(message.method) ? 'Sign-in action failed' : actionErrorMessage(error) || 'Chrome action failed',
                ...(hasErrorCode(error, 'stale') ? { code: 'stale' } : {}) } }));
        function reply(message) {
            if (nativePort !== port)
                return;
            try {
                port.postMessage(message);
            }
            catch { /* Host has disconnected. Never replay an action. */ }
        }
    });
    function disconnected(reason = 'native-disconnect') {
        void chrome.runtime.lastError;
        if (nativePort !== port)
            return;
        nativePort = undefined;
        health = undefined;
        clearTimeout(healthTimer);
        stopRendering();
        void recovery.failed(reason);
        nextConnect = Date.now() + retryDelay;
        reconnectTimer = setTimeout(connectNative, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 30000);
    }
    port.onDisconnect.addListener(() => disconnected());
    failNative = (failed, reason) => {
        if (failed !== port || nativePort !== port)
            return;
        disconnected(reason);
        try {
            port.disconnect();
        }
        catch { /* The transport is already unavailable. */ }
    };
    if (NATIVE_HOST.endsWith('.test'))
        globalThis.__gaddiBridgeTest = {
            disconnectNativePort() { port.disconnect(); disconnected(); },
        };
    void recovery.ready.then(() => { if (nativePort === port)
        checkHealth(); });
}
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'bridge-keepalive') {
    connectNative();
    checkHealth();
    detachLingering();
} });
chrome.runtime.onStartup.addListener(connectNative);
chrome.runtime.onInstalled.addListener(connectNative);
chrome.alarms.create('bridge-keepalive', { periodInMinutes: 0.5 });
connectNative();
const tabQueues = new Map(), attached = new Map(), emulations = new Map();
const PAGE_TASK_TIMEOUT_MS = 25000;
// What an agent reads when its script would have changed something (EVAL-READONLY). The engine does not say which call.
// It names the helpers every read carries (EVAL-READ-HELPERS); it is an error text, not the tool description.
const EVAL_READ_ONLY = 'EVAL_READ_ONLY: eval only reads, and Chrome stopped this script as a possible change to the page or the network'
    + ' (a click, submit, event, navigation, request, storage, timer, or an assignment outside the script). Nothing changed.'
    + ' Some reads count too. Every read has helpers that pass: gaddi.byId(id), gaddi.closest(el, sel), gaddi.matches(el, sel),'
    + ' gaddi.assign({}, ...objects) for Object.assign or object spread, gaddi.fromEntries(pairs), gaddi.url(href) for new URL,'
    + ' gaddi.visible(el) for checkVisibility. Use const or let and arrow functions, not var or function declarations;'
    + ' innerWidth for matchMedia; querySelector for document.evaluate.'
    + ' To click, type or select, use the browser tools: ordinary controls need no approval.'
    + ' write:true is only for changing the page, and may ask the user to approve this exact script.';
// Chrome refused the evaluation as a possible side effect (as opposed to the script failing on its own).
const sideEffect = (evaluated) => !!evaluated.exceptionDetails
    && /side-effect/i.test(`${evaluated.exceptionDetails.exception?.description ?? ''} ${evaluated.exceptionDetails.text ?? ''}`);
const AGENT_GROUP_PREFIX = '● ';
let browser = { window: 'own', show: 'attention' };
const agentWindow = createAgentWindow();
function stopRendering() {
    for (const [tab, session] of attached)
        if (session.inputFocus && !session.closing) {
            const cleanup = session.ready.then(async () => {
                if (attached.get(tab) !== session)
                    return;
                await chrome.debugger.sendCommand({ tabId: tab }, 'Emulation.setFocusEmulationEnabled', { enabled: false });
                session.inputFocus = false;
            }).catch(async () => {
                await chrome.debugger.detach({ tabId: tab }).catch(() => { });
                if (attached.get(tab) === session)
                    attached.delete(tab);
            }).finally(() => { if (session.closing === cleanup)
                delete session.closing; });
            session.closing = cleanup;
        }
}
// Chrome refuses every chrome.debugger call (attach, command, detach) while any frame in
// the tab shows another extension's page, such as a password manager's inline menu, and
// ends a live session (reason target_closed) the moment such a frame starts loading:
// Chromium debugger_api.cc ExtensionMayAttachToURL/ExtensionMayAttachToRenderFrameHost,
// devtools_instrumentation.cc OnNavigationRequestWillBeSent. The check runs before the
// command is sent, so a refused command never reached the page.
const FOREIGN_FRAME = 'Cannot access a chrome-extension:// URL of different extension';
const FOREIGN_FRAME_HELP = "Another extension's frame (such as a password manager's menu) is on this page where Gaddi cannot remove it, "
    + "and Chrome blocks Gaddi's debugger while it is there. Ask the user to close that menu, or reload the page";
const FOREIGN_CLOSED = "Removed another extension's frame (such as a password manager's menu) from the page: Chrome blocks Gaddi's debugger while one is open";
// Page scripts do not run in a frozen tab, and waking it needs the debugger.
const FROZEN_FOREIGN_HELP = "Chrome has frozen this background tab, and another extension's frame (such as a password manager's menu) blocks the debugger Gaddi needs to wake it, "
    + 'so nothing on the page can run. Close the tab and open the page again, or ask the user to bring it forward';
const detachReasons = new Map();
// Pieces of a file the broker vetted and is sending for an upload, by upload id.
const uploads = new Map();
// Sessions Chrome would not let Gaddi detach because such a frame arrived meanwhile.
const lingering = new Set();
function detachLingering() {
    for (const tab of lingering)
        if (!attached.has(tab))
            chrome.debugger.detach({ tabId: tab })
                .then(() => lingering.delete(tab), error => { if (actionErrorMessage(error) !== FOREIGN_FRAME)
                lingering.delete(tab); });
}
chrome.tabs.onRemoved.addListener(tab => { attached.delete(tab); emulations.delete(tab); detachReasons.delete(tab); lingering.delete(tab); });
chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
    if (tabId === undefined)
        return;
    detachReasons.set(tabId, reason);
    const hadMotion = emulations.get(tabId)?.animationSpeed !== undefined;
    attached.delete(tabId);
    emulations.delete(tabId);
    if (hadMotion)
        forTab(tabId, check => !emulations.has(tabId)
            && onPage(tabId, 'animationSpeed', { reset: true }, check)).catch(() => { });
});
// SANDBOX: Gaddi draws no band on sandbox pages (owner decision, 15 Dec 2026: it covered the top of the page). The broker
// still sends its sandbox list; the first time it does after this extension starts, every open web page is swept once
// for a band an older build left behind (a reload of the extension leaves the old element in the page). New pages never
// get one. The broker's policy, not anything here, decides what agents may do on a sandbox.
let sandboxSites = [];
let bandSwept = false;
async function sweepSandboxBands() {
    if (bandSwept)
        return;
    bandSwept = true;
    const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
    await Promise.all(tabs.map(async (tab) => {
        if (tab.id === undefined)
            return;
        try {
            await chrome.scripting.executeScript({ target: { tabId: tab.id }, injectImmediately: true, world: 'ISOLATED', func: removeSandboxBand });
        }
        catch { /* Chrome's own page, or one not ready yet: nothing was drawn there. */ }
    }));
}
chrome.tabs.onUpdated.addListener((tab, change) => {
    if (change.status === 'complete' && emulations.get(tab)?.animationSpeed !== undefined) {
        forTab(tab, check => emulations.get(tab)?.animationSpeed !== undefined
            && onPage(tab, 'animationSpeed', { animationSpeed: emulations.get(tab).animationSpeed }, check)).catch(() => { });
    }
});
function withinDeadline(task, deadline = Date.now() + PAGE_TASK_TIMEOUT_MS, connected = () => true) {
    const end = Math.min(deadline, Date.now() + PAGE_TASK_TIMEOUT_MS);
    const error = new Error('Chrome did not respond within 25 seconds; inspect the tab before retrying');
    let expired = false, timer;
    const scope = {
        error, end,
        check() {
            // Invariant: a delayed delivery/API result cannot start or continue an expired
            // action, even if Chrome delayed the timer itself. Reconnect never replays it.
            if (expired || !Number.isFinite(end) || Date.now() >= end)
                throw error;
            if (!connected())
                throw new Error('Chrome bridge disconnected; inspect the tab before retrying');
        },
        expired: new Promise((_, reject) => {
            timer = setTimeout(() => { expired = true; reject(error); }, Math.max(0, end - Date.now()));
        }),
    };
    const work = (async () => { scope.check(); const result = await task(scope); scope.check(); return result; })();
    return Promise.race([work, scope.expired]).finally(() => clearTimeout(timer));
}
function forTab(tab, task, scope) {
    if (!scope)
        return withinDeadline(scope => forTab(tab, task, scope));
    const { check } = scope;
    const work = (tabQueues.get(tab) || Promise.resolve()).catch(() => { }).then(() => { check(); return task(check); });
    const running = Promise.race([work, scope.expired]);
    // Include lookup and queue wait in the same request budget. Group mutations
    // stay serialized until the outstanding API settles, including after expiry.
    const queued = tab === 'groups' ? work : running;
    tabQueues.set(tab, queued);
    queued.finally(() => { if (tabQueues.get(tab) === queued)
        tabQueues.delete(tab); }).catch(() => { });
    return running;
}
async function tabInfo(tab, groups) {
    groups ??= await chrome.tabGroups.query({});
    const group = groups.find(group => group.id === tab.groupId);
    return { ...(group ? { group: group.title || '' } : {}), ...(tab.frozen === true ? { frozen: true } : {}),
        ...(tab.discarded === true ? { discarded: true } : {}), id: tab.id, windowId: tab.windowId, index: tab.index, active: tab.active, title: tab.title || '', url: tab.url || '' };
}
function tabIds(value) {
    if (!Array.isArray(value) || value.length < 1 || value.length > 100
        || value.some(id => !Number.isSafeInteger(id) || id < 0))
        throw new Error('tabs must contain 1 to 100 Chrome tab ids');
    return [...new Set(value)];
}
async function findGroup(title, check) {
    if (typeof title !== 'string' || !title.startsWith(AGENT_GROUP_PREFIX) || !title.slice(AGENT_GROUP_PREFIX.length).trim())
        throw new Error('group must have the agent prefix and a label');
    const groups = await chrome.tabGroups.query({});
    if (browser.window === 'shared')
        return groups.find(group => group.title === title);
    const id = await agentWindow.get(check);
    return groups.find(group => group.title === title && group.windowId === id);
}
// HANDOFF-SHOW: an explicit handoff (show, or open with foreground:true) must put the tab where the user can see it.
// Agents work in Gaddi's own window, which the user may keep minimized; an active tab in a minimized window is still
// invisible, so the handoff restores that one window from minimized. Invariants: only the window holding the tab is
// touched (no other window is restored or focused); `state: 'normal'` with no bounds keeps the user's own size and
// position; focus itself stays the show policy's choice. Background calls (open without foreground, look, click, type)
// never come here, so the window stays as the user left it.
async function handOff(windowId, update, check) {
    const current = await chrome.windows.get(windowId);
    check();
    await chrome.windows.update(windowId, { ...(current.state === 'minimized' ? { state: 'normal' } : {}), ...update });
}
// Call under the shared groups queue so open and group cannot create duplicate titles.
async function joinGroup(ids, title, group, foreground, check) {
    const groupOperation = async () => {
        check();
        const tabs = await Promise.all(ids.map(id => getTab(id)));
        check();
        const windowId = group?.windowId ?? (browser.window === 'own' ? await agentWindow.get(check) : tabs[0].windowId);
        for (const tab of tabs)
            if (tab.windowId !== windowId) {
                check();
                await chrome.tabs.move(tab.id, { windowId, index: -1 });
            }
        check();
        const groupId = await chrome.tabs.group({ tabIds: ids, ...(group ? { groupId: group.id } : { createProperties: { windowId } }) });
        check();
        if (!group)
            await chrome.tabGroups.update(groupId, { title, color: 'cyan', collapsed: !foreground });
        else if (foreground)
            await chrome.tabGroups.update(groupId, { collapsed: false });
        if (browser.window === 'own') {
            await agentWindow.remember(check);
        }
        return groupId;
    };
    return browser.window === 'own' ? agentWindow.groupTabs(ids, groupOperation) : groupOperation();
}
async function getTab(id) {
    if (id !== undefined && id !== null) {
        if (!Number.isInteger(id) || id < 0)
            throw new Error('tab must be a Chrome tab id');
        return await chrome.tabs.get(id);
    }
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tabs.length)
        throw new Error('No active Chrome tab');
    return tabs[0];
}
// The document an action was aimed at, carried to every page task that serves it.
const frameOf = (params) => params.frameId === undefined ? {} : { frameId: params.frameId };
async function onPage(tab, action, params = {}, check) {
    // Version guards run before in-page effects. Trusted CDP input follows this
    // promise asynchronously, so this is a preflight check, not atomic native input.
    check();
    // Invariant: a frame-targeted action runs only inside that document, so its
    // selectors, checks and version guard describe the page the input will reach.
    const target = params.fill ? { tabId: tab, documentIds: [params.fill.documentId] }
        : params.frameId === undefined ? { tabId: tab } : { tabId: tab, frameIds: [params.frameId] };
    const [injection] = await chrome.scripting.executeScript({ target, injectImmediately: true, world: 'ISOLATED', func: pageTask, args: [action, params] });
    const response = injection;
    // Invariant: a late injection result cannot authorize follow-up input after expiry.
    check();
    if (!response || response.error)
        throw new Error(response?.error?.message || 'Page script failed');
    if (response.result === undefined)
        throw new Error('Page script returned no result');
    if (response.result?.__gaddiError)
        throw Object.assign(new Error(response.result.__gaddiError), response.result.__gaddiCode === 'stale' ? { code: 'stale' } : {});
    // FRAME-BIND: which document answered comes from Chrome, not from the page, so a page cannot claim another's identity.
    if (action === 'pointTarget' || action === 'describe')
        return { ...response.result, documentId: response.documentId };
    // pageTask checks each producer against the same action-specific contract.
    return response.result;
}
// Every document in the tab that the extension may act on. A cross-origin embed is
// unreachable from the page's own script but not from the extension, which holds
// host permissions; frameId 0 is the tab itself and is left out of the list. A frame that
// shows a human-verification widget is named as one: pressing its checkbox is a person's
// own click, and nothing here answers a challenge. (The sign-in probe has its own, separate
// text scan for the same widgets: content.ts:signinChallenge.)
const VERIFICATION = /(?:recaptcha|hcaptcha|turnstile|arkoselabs|funcaptcha|geetest|datadome|perimeterx)/i;
// Only the address of the document itself counts: a query string that merely mentions a widget
// must not make an ordinary page look like a challenge.
function verificationFrame(url) {
    try {
        const parsed = new URL(url);
        return VERIFICATION.test(parsed.hostname + parsed.pathname);
    }
    catch {
        return false;
    }
}
async function tabFrames(tab) {
    const results = await chrome.scripting.executeScript({ target: { tabId: tab, allFrames: true }, injectImmediately: true,
        world: 'ISOLATED', func: () => location.href, args: [] });
    return results.filter(result => result.frameId !== 0 && typeof result.result === 'string')
        .map(result => ({ frameId: result.frameId, ...(verificationFrame(result.result) ? { challenge: true } : {}),
        url: result.result }));
}
// ---------------------------------------------------------------- documents inside a tab
// Trusted input is delivered in the tab's own coordinates, and a selector inside an embedded
// document is measured in that document's coordinates. A cross-origin child cannot read where
// it sits inside another origin's page, and the page that owns it cannot read which Chrome frame
// id the child is. So the parent measures the box, hands the child a random nonce, and the child
// hands the nonce back from its own isolated world: the two halves meet without either side
// guessing. A frame that never answers (another extension's page, a sandboxed document, one still
// loading, one nested deeper than FRAME_DEPTH_LIMIT) is reported as present but unreadable, never
// clicked at a guessed point.
const ZERO = { x: 0, y: 0 };
const FRAME_DEPTH_LIMIT = 4, FRAME_COUNT_LIMIT = 40, FRAME_PROBE_TRIES = 8;
const frameToken = () => `${Date.now().toString(36)}.${[...crypto.getRandomValues(new Uint8Array(8))]
    .map(byte => byte.toString(16).padStart(2, '0')).join('')}`;
// Installed idempotently in every frame the extension can reach. It records only the nonce a
// parent handed it: it performs no action, reads no page content, and a page script cannot use it
// to reach anything, because the nonce is random per request and only names a frame back to us.
function frameProbeInstall() {
    const scope = globalThis;
    if (scope.__gaddiProbeReady)
        return true;
    scope.__gaddiProbeReady = true;
    addEventListener('message', event => {
        const value = event.data?.gaddiFrameProbe;
        if (typeof value === 'string' && value.length <= 80)
            scope.__gaddiProbeToken = value;
    });
    return true;
}
// Measures this document's child frames in its own viewport and hands each one its nonce.
function frameProbeChildren(token) {
    const boxes = [];
    let index = 0;
    for (const element of Array.from(document.querySelectorAll('iframe, frame'))) {
        const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
        const left = (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.paddingLeft) || 0);
        const top = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.paddingTop) || 0);
        const childToken = `${token}.${index++}`;
        try {
            element.contentWindow?.postMessage({ gaddiFrameProbe: childToken }, '*');
        }
        catch { /* A frame that is gone answers nothing. */ }
        let url = '';
        try {
            url = element.src ? new URL(element.src, location.href).href : '';
        }
        catch { /* Named by its box alone. */ }
        boxes.push({ token: childToken, x: rect.left + left, y: rect.top + top,
            width: Math.max(0, rect.width - left - (parseFloat(style.borderRightWidth) || 0) - (parseFloat(style.paddingRight) || 0)),
            height: Math.max(0, rect.height - top - (parseFloat(style.borderBottomWidth) || 0) - (parseFloat(style.paddingBottom) || 0)), url });
    }
    return boxes;
}
function frameProbeRead() {
    return { token: globalThis.__gaddiProbeToken || '', url: location.href };
}
async function installFrameProbes(tab, check) {
    check();
    // A frame that refuses injection is simply not in the answer; it never fails the walk.
    await chrome.scripting.executeScript({ target: { tabId: tab, allFrames: true }, injectImmediately: true, world: 'ISOLATED',
        func: frameProbeInstall, args: [] }).catch(() => []);
    check();
}
// The child frames of one document, in that document's own viewport coordinates.
async function probeDocument(tab, owner, check) {
    const token = frameToken();
    const target = owner === undefined ? { tabId: tab } : { tabId: tab, frameIds: [owner] };
    const [probe] = await chrome.scripting.executeScript({ target, injectImmediately: true, world: 'ISOLATED', func: frameProbeChildren, args: [token] });
    const boxes = Array.isArray(probe?.result) ? probe.result : [];
    if (!boxes.length)
        return [];
    const owners = new Map();
    for (let attempt = 0; attempt < FRAME_PROBE_TRIES && owners.size < boxes.length; attempt++) {
        check();
        const results = await chrome.scripting.executeScript({ target: { tabId: tab, allFrames: true }, injectImmediately: true,
            world: 'ISOLATED', func: frameProbeRead, args: [] }).catch(() => []);
        for (const entry of results) {
            const answer = entry.result;
            if (entry.frameId && answer && typeof answer.token === 'string' && answer.token.startsWith(`${token}.`))
                owners.set(answer.token, entry.frameId);
        }
        if (owners.size < boxes.length)
            await new Promise(resolve => setTimeout(resolve, 20));
    }
    const found = [];
    for (const box of boxes) {
        const frameId = owners.get(box.token);
        if (frameId === undefined || frameId === 0)
            continue;
        found.push({ frameId, url: box.url, x: box.x, y: box.y, width: box.width, height: box.height });
    }
    return found;
}
// One frame's content box in the tab's viewport, walking down from the tab's own document.
async function frameBox(tab, wanted, check) {
    await installFrameProbes(tab, check);
    let level = [{ frameId: undefined, ...ZERO }];
    let seen = 0;
    for (let depth = 0; depth <= FRAME_DEPTH_LIMIT && level.length; depth++) {
        const next = [];
        for (const owner of level) {
            for (const box of await probeDocument(tab, owner.frameId, check)) {
                if (box.frameId === wanted)
                    return { ...box, x: owner.x + box.x, y: owner.y + box.y };
                next.push({ frameId: box.frameId, x: owner.x + box.x, y: owner.y + box.y });
                if (++seen >= FRAME_COUNT_LIMIT)
                    return undefined;
            }
        }
        level = next;
    }
    return undefined;
}
// The tab's own coordinates for a control measured inside a document. Scrolling inside a frame
// can also scroll the page around it, so wait for that layout to settle, aim, and look the point
// up from the tab's side: the press goes only where the very control that was checked sits. A
// point that no longer holds it is re-measured, and a page that keeps moving is refused.
async function aimIntoFrame(tab, frameId, measured, send, check) {
    for (let attempt = 0;; attempt++) {
        await send('Runtime.evaluate', { expression: 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))',
            awaitPromise: true, returnByValue: true, timeout: 1000 });
        check();
        const box = await frameBox(tab, frameId, check);
        if (!box)
            throw new Error('That embedded document is off the page or nested too deep; look again and click it by point');
        const point = { x: measured.x + box.x, y: measured.y + box.y };
        // A control can be visible inside its document while the document itself is off the tab's
        // screen; input aimed there would land on nothing, and a caller could not tell.
        const view = await onPage(tab, 'viewport', {}, check);
        if (point.x < 0 || point.y < 0 || point.x > view.width || point.y > view.height)
            throw new Error('That control is outside the visible part of the tab; scroll the page to it and try again');
        const aimed = await resolvePoint(tab, point, check);
        // The point may land on the control itself or on a part of it, such as an icon inside a button.
        if (!aimed.blind && aimed.frameId === frameId && aimed.target.chain.includes(measured.selector))
            return { x: box.x, y: box.y };
        if (attempt >= 2)
            throw new Error('That control inside the embedded document moved while it was measured; scroll the page to it and try again');
    }
}
// Where a point really lands, following it into embedded documents: the deepest element is
// what the gates judge, and `frameId` names the document that holds it. `blind` means the point
// is over a document this extension cannot inspect, so no name can be checked for it.
async function resolvePoint(tab, at, check) {
    await installFrameProbes(tab, check);
    let frameId, frameUrl, point = { ...at };
    let last;
    for (let depth = 0; depth <= FRAME_DEPTH_LIMIT; depth++) {
        let target;
        try {
            target = await onPage(tab, 'pointTarget', { ...(frameId === undefined ? {} : { frameId }), at: point }, check);
        }
        catch (error) {
            // The document below is real but out of reach: describe what is visible and say so.
            if (!last)
                throw error;
            return { target: last, frameId, frameUrl, blind: true };
        }
        last = target;
        const here = { target, ...(frameId === undefined ? {} : { frameId }), ...(frameUrl ? { frameUrl } : {}) };
        if (!target.frame)
            return here;
        const children = await probeDocument(tab, frameId, check);
        const child = children.find(box => point.x >= box.x && point.x < box.x + box.width
            && point.y >= box.y && point.y < box.y + box.height);
        if (!child)
            return { ...here, blind: true };
        point = { x: point.x - child.x, y: point.y - child.y };
        frameId = child.frameId;
        frameUrl = child.url || here.frameUrl;
    }
    throw new Error('That point is inside more than four nested documents; click it with a selector inside the frame instead');
}
// POINT-PICTURE: the approval picture of a click at a point, which has no selector because the point is the click.
// Invariants: (1) the picture is taken only while the point still holds what the gate judged, by the same FRAME-BIND
// and TX-BIND facts the click checks before its press (same Chrome frame, origin and document; same name, destination,
// transaction and chosen options), so a changed target leaves the card without a picture; (2) it shows the tab's own
// viewport as it is now: no scroll, focus, emulation or input, and the region never leaves the visible viewport;
// (3) the mark is the point itself, in the image's pixels, and the app draws it, not the page; (4) a target, scroll or
// zoom that changes while the picture is taken discards it; (5) a drag is pictured only by DRAG-PICTURE, never with
// one mark. A picture is only shown on the card: it never authorizes, aims or changes the click.
// DRAG-PICTURE: a drag from `at` to `to` is pictured with both points marked, its start as `drag.from` and where it lets
// go as `drag.to`, never as a lone `box`. Both points must lie in the visible viewport, the start must hold what the
// gate judged (POINT-PICTURE above) and the end the drop target it judged (the same document, origin, frame and name the
// press checks, DRAG-HOLD); a drag without its checked drop, a blind or changed end point, or either point moving while
// the picture is taken leaves the card without a picture. The region grows to show both ends, never past the viewport.
const POINT_MARK = 28, POINT_CLIP = { width: 720, height: 420 }, DRAG_CONTEXT = 120;
function pointHolds(resolved, checked) {
    const frame = checked?.frame;
    if (!checked || !frame || typeof checked.name !== 'string' || resolved.blind)
        return false;
    const target = resolved.target;
    return (resolved.frameId ?? 0) === frame.id && target.origin === frame.origin && target.documentId === frame.document
        && target.name === checked.name
        && (checked.transaction === undefined || target.transaction === checked.transaction)
        && (checked.href === undefined || target.href === checked.href)
        && (checked.committed === undefined || JSON.stringify(target.committed ?? null) === JSON.stringify(checked.committed));
}
// DRAG-PICTURE: the end point still falls on the drop target the gate judged, as the press checks it (DROP_CHECK).
function dropHolds(resolved, drop) {
    return !!drop && typeof drop.name === 'string' && !resolved.blind && (resolved.frameId ?? 0) === drop.frame.id
        && resolved.target.origin === drop.frame.origin && resolved.target.documentId === drop.frame.document
        && resolved.target.name === drop.name;
}
// The facts of a point that must not change while its picture is taken (the page's signature may: a clock ticks).
const pointFacts = ({ target: { signature, ...target }, frameId, frameUrl, blind }) => JSON.stringify({ target, frameId, frameUrl, blind });
async function pointCapture(tab, params, check, route, result) {
    const at = params.at, to = params.to;
    if (to && !params.checkedDescription?.drop)
        throw new Error('A drag is pictured only with the drop target it was checked on');
    for (const point of to ? [at, to] : [at])
        if (!isRecord(point) || !Number.isFinite(point.x) || !Number.isFinite(point.y))
            throw new Error('Capture point is not a point');
    return withDebugger(tab, async (send) => {
        // The tab's viewport in document CSS pixels, which is where a viewport point lies in the page and what the clip
        // is measured in. A pinch zoom (visual viewport moved or scaled against the layout one) or a page zoom would
        // put the press and the picture in different pixels, so neither is pictured.
        const viewport = async () => {
            const { cssLayoutViewport: layout, cssVisualViewport: visual } = await send('Page.getLayoutMetrics');
            if (visual.scale !== 1 || (visual.zoom ?? 1) !== 1 || visual.offsetX !== 0 || visual.offsetY !== 0)
                throw new Error('Capture viewport is zoomed');
            return { x: layout.pageX, y: layout.pageY, width: visual.clientWidth, height: visual.clientHeight };
        };
        const view = await viewport();
        const outside = (point) => point.x < 0 || point.y < 0 || point.x >= view.width || point.y >= view.height;
        if (outside(at) || (to && outside(to)) || view.width < POINT_MARK || view.height < POINT_MARK)
            throw new Error('Capture point is outside the viewport');
        const before = await resolvePoint(tab, at, check);
        if (!pointHolds(before, params.checkedDescription))
            throw new Error('Capture point changed since it was checked');
        const beforeEnd = to ? await resolvePoint(tab, to, check) : undefined;
        if (beforeEnd && !dropHolds(beforeEnd, params.checkedDescription?.drop))
            throw new Error('Capture drop point changed since it was checked');
        // The device pixel ratio from the extension's own world, where the page cannot redefine it.
        const [ratio] = await chrome.scripting.executeScript({ target: { tabId: tab }, injectImmediately: true, world: 'ISOLATED',
            func: () => devicePixelRatio, args: [] });
        check();
        const pixelRatio = ratio?.result;
        if (typeof pixelRatio !== 'number' || !Number.isFinite(pixelRatio) || pixelRatio <= 0 || pixelRatio > 8)
            throw new Error('Capture pixel ratio unknown');
        // Around the point, inside the visible viewport; the point stays in the picture even at an edge. A drag's region is
        // around both points, grown (never past the viewport) until each end has DRAG_CONTEXT pixels of page around it.
        const page = { x: view.x + at.x, y: view.y + at.y };
        const end = to ? { x: view.x + to.x, y: view.y + to.y } : page;
        const width = Math.min(view.width, Math.max(POINT_CLIP.width, Math.abs(end.x - page.x) + 2 * DRAG_CONTEXT));
        const height = Math.min(view.height, Math.max(POINT_CLIP.height, Math.abs(end.y - page.y) + 2 * DRAG_CONTEXT));
        const middle = { x: (page.x + end.x) / 2, y: (page.y + end.y) / 2 };
        const clip = { x: Math.min(Math.max(view.x, middle.x - width / 2), view.x + view.width - width),
            y: Math.min(Math.max(view.y, middle.y - height / 2), view.y + view.height - height), width, height };
        const scale = Math.min(1, 1200 / clip.width, 720 / clip.height) / pixelRatio;
        const { data } = await send('Page.captureScreenshot', { format: 'jpeg', quality: 70, captureBeyondViewport: false, clip: { ...clip, scale } });
        const after = await resolvePoint(tab, at, check);
        const afterEnd = to ? await resolvePoint(tab, to, check) : undefined;
        if (pointFacts(after) !== pointFacts(before) || (beforeEnd && afterEnd && pointFacts(afterEnd) !== pointFacts(beforeEnd))
            || JSON.stringify(await viewport()) !== JSON.stringify(view))
            throw new Error('Capture target moved');
        const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], { type: 'image/jpeg' }));
        const { width: pixelsWide, height: pixelsHigh } = bitmap;
        bitmap.close();
        check();
        const markAt = (point) => {
            const mark = { x: Math.min(Math.max(clip.x, point.x - POINT_MARK / 2), clip.x + clip.width - POINT_MARK),
                y: Math.min(Math.max(clip.y, point.y - POINT_MARK / 2), clip.y + clip.height - POINT_MARK) };
            return { x: (mark.x - clip.x) * pixelsWide / clip.width, y: (mark.y - clip.y) * pixelsHigh / clip.height,
                width: POINT_MARK * pixelsWide / clip.width, height: POINT_MARK * pixelsHigh / clip.height };
        };
        const picture = { ...result, data, mimeType: 'image/jpeg', width: pixelsWide, height: pixelsHigh };
        return to ? { ...picture, drag: { from: markAt(page), to: markAt(end) } } : { ...picture, box: markAt(page) };
    }, check, false, route);
}
// While an agent's input runs in a tab the user is not looking at, a tab the page asks
// for opens behind their work instead of bringing Chrome to the front (popups.ts).
const NEW_CONTEXT_MS = 10000, NEW_CONTEXT_WAIT_MS = 500;
// How long a click on a choice waits for a page that answers late (afterInput patientMs).
const CHOICE_PATIENCE_MS = 1200;
// DRAG-HOLD: a drag without a duration takes 300 ms, in steps of about one frame (10 to 200 of them).
const DRAG_MS = 300, DRAG_STEPS_MIN = 10, DRAG_STEPS_MAX = 200;
// A frame that never answers (still loading, or a busy renderer) must not hold up the input.
const bounded = (work, fallback, ms = NEW_CONTEXT_WAIT_MS) => {
    let timer;
    return Promise.race([work.catch(() => fallback), new Promise(resolve => { timer = setTimeout(() => resolve(fallback), ms); })])
        .finally(() => clearTimeout(timer));
};
// LEAVE-QUIET (leave.ts): how long a page stays unable to stop Gaddi leaving it, and how long a close waits before it
// takes a still-open tab to be held by a "Leave site?" dialog.
const LEAVE_QUIET_MS = 30000, LEAVE_CLOSE_MS = 1000;
const STALE_PROBE_MS = 3000;
/** Every frame of the tab, in the page's own world: nothing may keep it while Gaddi leaves. Returns the key that
 *  undoes it, and, with `probe`, whether some frame still holds the page (leave.ts). Never fails the leaving itself. */
async function quietTab(tab, probe = false) {
    try {
        const key = `__gaddiLeave${crypto.randomUUID().replaceAll('-', '')}`;
        const frames = await bounded(chrome.scripting.executeScript({ target: { tabId: tab, allFrames: true }, injectImmediately: true,
            world: 'MAIN', func: quietLeave, args: [key, LEAVE_QUIET_MS, probe] /* LEAVE_QUIET_TEST_POINT */ }), []);
        return { key: frames.length ? key : undefined, held: frames.some(frame => frame.result === false) };
    }
    catch {
        return { held: false };
    }
}
/** A page Gaddi did not leave after all (same-document or failed navigation) gets its own leave behaviour back. */
async function unquietTab(tab, key) {
    if (key)
        await bounded(chrome.scripting.executeScript({ target: { tabId: tab, allFrames: true }, injectImmediately: true,
            world: 'MAIN', func: restoreLeave, args: [key] }).then(() => true), false);
}
/** A discard ends the renderer without beforeunload. Returns the tab's id afterwards: older Chrome gives it a new one. */
const discard = (tab) => chrome.tabs.discard(tab).then(after => after?.id ?? tab, () => tab);
/** Every Gaddi close goes through here: chrome.tabs.remove alone runs beforeunload and can raise the dialog. */
async function closeTab(tab) {
    // Only a web page that is running can ask; Chrome's own pages, error pages and a discarded tab get no injection.
    const current = await chrome.tabs.get(tab).catch(() => undefined);
    const page = !!current?.url && !current.discarded && /^https?:\/\//i.test(current.url) && !unreadableURL(current.url);
    // A held page is discarded before it can ask. Not the default, because a discard also skips the page's unload work
    // (a course player saving progress).
    let id = tab;
    if (page && (await quietTab(tab, true)).held)
        id = await discard(tab);
    const removal = chrome.tabs.remove(id);
    let timer;
    const removed = await Promise.race([removal.then(() => true),
        new Promise(resolve => { timer = setTimeout(() => resolve(false), LEAVE_CLOSE_MS); })]).finally(() => clearTimeout(timer));
    if (removed)
        return;
    // Still open: a page the probe could not see into, or a slow unload. Discard it now. The debugger cannot help:
    // Chrome lets a client answer only a dialog that opened while it was attached, and a frame showing the dialog
    // cannot answer Page.enable.
    id = await discard(id);
    if (await chrome.tabs.get(id).then(() => true, () => false))
        await chrome.tabs.remove(id).catch(() => undefined);
    await removal.catch(error => { if (!/No tab with id/.test(actionErrorMessage(error)))
        throw error; });
}
/** STALE-TAB: why this tab must stay, or undefined when closing it loses nothing. A page that cannot be asked stays. */
async function staleKeep(tab, check) {
    const current = await chrome.tabs.get(tab);
    check();
    if (current.audible)
        return 'playing sound';
    // Chrome never discards a page with a partly filled form, so a discarded one holds nothing.
    if (current.discarded || /^(about|chrome|chrome-extension|chrome-error):/.test(current.url || 'about:blank'))
        return undefined;
    if (current.frozen)
        await withDebugger(tab, send => send('Page.setWebLifecycleState', { state: 'active' }), check);
    const ask = async (world, func) => {
        const frames = await bounded(chrome.scripting.executeScript({ target: { tabId: tab, allFrames: true }, injectImmediately: true,
            world, func }), [], STALE_PROBE_MS);
        check();
        // The top page must answer, and no frame may answer anything but a plain no.
        return frames.some(frame => frame.frameId === 0) && frames.every(frame => frame.result === false);
    };
    if (!await ask('ISOLATED', enteredInput))
        return 'something entered in the page, or the page did not answer';
    if (!await ask('MAIN', asksToStay))
        return 'the page asks before leaving, or did not answer';
    return undefined;
}
async function catchNewContexts(tab) {
    const nonce = crypto.randomUUID(), target = { tabId: tab, allFrames: true };
    await bounded(Promise.all([
        chrome.scripting.executeScript({ target, injectImmediately: true, world: 'MAIN', func: hookWindowOpen, args: [nonce, NEW_CONTEXT_MS] }),
        chrome.scripting.executeScript({ target, injectImmediately: true, world: 'ISOLATED', func: armNewContexts, args: [nonce, NEW_CONTEXT_MS] }),
    ]).then(() => true), false);
    return nonce;
}
// Runs after the input reached the page, so it never fails the action: a failed action
// invites a retry, and a retried click would land twice.
async function openCaughtContexts(tab, nonce) {
    try {
        return await openCaught(tab, nonce);
    }
    catch {
        return [];
    }
}
async function openCaught(tab, nonce) {
    const target = { tabId: tab, allFrames: true };
    const frames = await bounded(chrome.scripting.executeScript({ target, injectImmediately: true, world: 'ISOLATED', func: collectNewContexts, args: [nonce] }), []);
    const url = frames.flatMap(frame => Array.isArray(frame.result) ? frame.result : []).find((value) => typeof value === 'string' && /^https?:/i.test(value));
    if (!url)
        return [];
    const opener = await chrome.tabs.get(tab).catch(() => undefined);
    const opened = await agentWindow.createTab({ url, active: false, openerTabId: tab,
        ...(opener ? { windowId: opener.windowId, index: opener.index + 1 } : {}) });
    if (opened.id === undefined)
        return [];
    if (opener && opener.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE)
        await chrome.tabs.group({ groupId: opener.groupId, tabIds: [opened.id] }).catch(() => { });
    return [{ tab: opened.id, url }];
}
function withOpened(value, opened) {
    if (!opened.length)
        return value;
    return { ...value, changed: true, opened, note: `The page opened ${opened[0].url}; Gaddi opened it as background tab ${opened[0].tab} so Chrome stayed behind the user's work (a download closes that tab by itself). If the page needs its own popup, such as a sign-in window that reports back, show this tab and click again once the user has it in front.` };
}
async function waitOnTab(tab, params, scope) {
    const args = waitParams(params), start = Date.now(), end = start + args.timeout;
    let wake;
    const updated = (id, change) => {
        if (id === tab && (change.url !== undefined || change.status !== undefined))
            wake?.();
    };
    chrome.tabs.onUpdated.addListener(updated);
    try {
        do {
            scope.check();
            const current = await getTab(tab);
            if (args.url !== undefined) {
                if ((current.url || '').includes(args.url))
                    return { met: true, ms: Date.now() - start, url: current.url || '' };
                if (Date.now() >= end)
                    break;
                await new Promise(resolve => {
                    const timer = setTimeout(done, Math.min(250, end - Date.now()));
                    function done() { clearTimeout(timer); wake = undefined; resolve(); }
                    wake = done;
                });
            }
            else {
                let timer;
                try {
                    const remaining = Math.max(0, end - Date.now());
                    const result = await Promise.race([
                        onPage(tab, 'wait', { ...args, ...frameOf(params), timeout: Math.min(2000, remaining) }, scope.check),
                        new Promise(resolve => {
                            const done = () => { wake = undefined; resolve(null); };
                            // A busy renderer can take hundreds of ms to answer even a check-now wait.
                            wake = done;
                            timer = setTimeout(done, Math.min(2000, remaining) + 1000);
                        }),
                    ]);
                    if (result?.met)
                        return { met: true, ms: Date.now() - start, url: (await getTab(tab)).url || '' };
                }
                catch (error) {
                    // A destroyed document loses its injection; malformed CSS is still an error.
                    if (/selector|SyntaxError/i.test(actionErrorMessage(error)))
                        throw error;
                    if ((await getTab(tab)).status !== 'loading' && Date.now() < end) {
                        // Chrome may finish loading before reporting a destroyed execution context.
                        await new Promise(resolve => setTimeout(resolve, Math.min(50, Math.max(0, end - Date.now()))));
                    }
                }
                finally {
                    clearTimeout(timer);
                    wake = undefined;
                }
            }
        } while (Date.now() < end);
        return { met: false, ms: Date.now() - start, url: (await getTab(tab)).url || '' };
    }
    finally {
        chrome.tabs.onUpdated.removeListener(updated);
    }
}
// Password field values (EVAL-PASSWORDS) removed from an evaluation's result, wherever they appear in it.
// Values under 4 characters are left alone: replacing every "a" would wreck any result and protect nothing.
function hideValues(value, values) {
    const hidden = [...new Set(values.filter(entry => entry.length >= 4))].sort((a, b) => b.length - a.length);
    if (!hidden.length)
        return value;
    const text = (entry) => hidden.reduce((out, secret) => out.split(secret).join('(hidden)'), entry);
    const walk = (entry) => typeof entry === 'string' ? text(entry)
        : typeof entry === 'number' || typeof entry === 'bigint' ? (text(String(entry)) === String(entry) ? entry : '(hidden)')
            : Array.isArray(entry) ? entry.map(walk)
                : entry && typeof entry === 'object' ? Object.fromEntries(Object.entries(entry).map(([key, item]) => [text(key), walk(item)]))
                    : entry;
    return walk(value);
}
// patientMs: a choice (a radio, a checkbox, an option) on a page that answers late. A controlled radio is put back
// at once and the page moves on only after its own request returns; without patience such a click reads as no change.
async function afterInput(tab, before, url, scope, combobox = false, frameId, patientMs = 0) {
    // Observation cannot reject an input already sent. Bound even a lost injection
    // reply (navigation or a busy renderer); do not leave agents waiting to replay it.
    const maxWait = (combobox ? 450 : 300) + patientMs;
    // Preserve the request deadline and leave the same budget for debugger cleanup.
    if (scope.end - Date.now() <= maxWait * 2)
        return { changed: true, url };
    let timer;
    try {
        return await Promise.race([
            (async () => {
                try {
                    let after = await onPage(tab, 'settle', { settleMs: combobox ? 200 : 50, ...(frameId === undefined ? {} : { frameId }) }, scope.check);
                    for (const until = Date.now() + patientMs; /* PATIENT_TEST_POINT */ after.signature === before.signature && Date.now() < until;) {
                        await new Promise(resolve => setTimeout(resolve, 120));
                        after = await onPage(tab, 'settle', { settleMs: 50, ...(frameId === undefined ? {} : { frameId }) }, scope.check);
                    }
                    // An embedded document's address is not the tab's, so only its change is used.
                    return { changed: before.signature !== after.signature, url: frameId === undefined ? after.url : url,
                        ...(after.version ? { version: after.version } : {}) };
                }
                catch {
                    const current = await getTab(tab).catch(() => null);
                    return { changed: true, url: current?.url || url,
                        ...(current?.status === 'loading' || current?.pendingUrl ? { navigating: true } : {}) };
                }
            })(),
            new Promise(resolve => {
                timer = setTimeout(() => resolve({ changed: true, url }), maxWait);
            }),
        ]);
    }
    finally {
        clearTimeout(timer);
    }
}
// A wheel scroll keeps animating after the input returns. Follow the scroller until it holds still,
// within a small budget; a page that vanished or cannot be read simply has no position to report.
async function settledOffset(tab, scroller, before, scope, frameId) {
    const read = async () => {
        const offset = await onPage(tab, 'scrollPosition', { selector: scroller, ...(frameId === undefined ? {} : { frameId }) }, scope.check);
        return typeof offset.left === 'number' && typeof offset.top === 'number' ? { left: offset.left, top: offset.top } : undefined;
    };
    try {
        let last = await read();
        for (let i = 0; last && i < 8 && scope.end - Date.now() > 600; i++) {
            await new Promise(resolve => setTimeout(resolve, 40));
            const next = await read();
            if (!next)
                break;
            const still = next.left === last.left && next.top === last.top;
            const moved = next.left !== before.left || next.top !== before.top;
            last = next;
            // Still after moving: it landed. Still without moving for 5 reads: nothing there to scroll.
            if (still && (moved || i >= 4))
                break;
        }
        return last;
    }
    catch {
        scope.check();
        return undefined;
    }
}
// These answers mean Chrome did not send the command at all.
const unsent = (error) => /^(?:Cannot access a chrome-extension:\/\/ URL of different extension|Debugger is not attached)/.test(actionErrorMessage(error));
async function endedByForeignFrame(tab, error) {
    const message = actionErrorMessage(error);
    if (message === FOREIGN_FRAME)
        return true;
    if (!/^(?:Debugger is not attached|Detached while handling command)/.test(message))
        return false;
    // A frame that starts loading ends the session before it commits, so the failed command
    // does not name it; Chrome reports the end (target_closed) separately, sometimes later.
    // Any other end, such as the person cancelling the debugging bar, is not overridden.
    for (let i = 0; i < 15 && !detachReasons.has(tab); i++)
        await new Promise(resolve => setTimeout(resolve, 20));
    return detachReasons.get(tab) === 'target_closed';
}
const foreignFrameError = (maybeDelivered) => Object.assign(new Error(maybeDelivered
    ? "Another extension's frame opened on this page during the input and Chrome stopped Gaddi's debugger; part of the input may have landed. "
        + 'Look before retrying; type focuses its field itself, so a field needs no click first' : FOREIGN_FRAME_HELP), { foreignFrame: true, maybeDelivered });
const isForeignFrameError = (error) => isRecord(error) && error.foreignFrame === true;
const surelyUndelivered = (error) => isForeignFrameError(error) && isRecord(error) && error.maybeDelivered === false;
async function attachDebugger(tab, check, route) {
    const target = { tabId: tab };
    // A retry after a frame ended the session: that frame may still be loading, so Chrome
    // allows the attach and then ends this session too. Remove it before attaching.
    if (route?.foreign && (await onPage(tab, 'closeForeignFrames', {}, check)).closed)
        route.note = FOREIGN_CLOSED;
    for (let until = 0;;) {
        try {
            await chrome.debugger.attach(target, '1.3');
            detachReasons.delete(tab);
            lingering.delete(tab);
            return;
        }
        catch (error) {
            if (route && actionErrorMessage(error) === FOREIGN_FRAME)
                route.foreign = true;
            // Chrome names only this extension's own session here: a lingering one is adopted.
            if (lingering.has(tab) && actionErrorMessage(error).startsWith('Another debugger is already attached')) {
                detachReasons.delete(tab);
                lingering.delete(tab);
                return;
            }
            // Without a route (waking a frozen tab) page scripts cannot run, so nothing is removed.
            if (!route || actionErrorMessage(error) !== FOREIGN_FRAME)
                throw error;
            // Remove the frame and attach again, as a person dismisses the menu and acts. Chrome
            // drops a removed frame a moment later, and the other extension may put it back, so
            // each refusal within the second removes again.
            if (until) {
                if (Date.now() >= until)
                    throw error;
                await new Promise(resolve => setTimeout(resolve, 50));
                check();
            }
            if ((await onPage(tab, 'closeForeignFrames', {}, check)).closed)
                route.note = FOREIGN_CLOSED;
            until ||= Date.now() + 1000;
        }
    }
}
async function withDebugger(tab, fn, check, input = false, route) {
    check();
    const target = { tabId: tab };
    let session = attached.get(tab);
    if (session?.closing) {
        await session.closing;
        check();
        session = attached.get(tab);
    }
    if (!session) {
        session = { ready: attachDebugger(tab, check, route) };
        attached.set(tab, session);
    }
    const owner = {};
    session.owner = owner;
    let delivered = false;
    // A pointer move changes nothing a second move would not, so it never blocks a retry.
    const counts = (method, params) => method.startsWith('Input.')
        && !(method === 'Input.dispatchMouseEvent' && params?.type === 'mouseMoved');
    const send = async (method, params) => {
        check();
        try {
            const result = await chrome.debugger.sendCommand(target, method, params ?? {});
            if (counts(method, params))
                delivered = true;
            check();
            return result;
        }
        catch (error) {
            // Only an unsent command is known not to have reached the page.
            if (counts(method, params) && !unsent(error))
                delivered = true;
            throw error;
        }
    };
    try {
        await session.ready;
        check();
        // Hidden tabs need frames for trusted mouse/key delivery. This changes the
        // renderer's focus/visibility, never the selected Chrome tab or window.
        if (input || session.inputFocus) {
            session.inputFocus = true; // Track even an enable whose reply arrives late.
            await send('Emulation.setFocusEmulationEnabled', { enabled: input });
            session.inputFocus = input;
        }
        return await fn(send);
    }
    catch (error) {
        if (!await endedByForeignFrame(tab, error))
            throw error;
        if (route)
            route.foreign = true;
        // Invariant: a retry may follow only input known not to have reached the page;
        // anything else is reported as possibly delivered, never repeated.
        throw foreignFrameError(delivered);
    }
    finally {
        // Detaching clears CDP overrides. An emulated tab retains its attachment
        // until reset or a human detaches it; transient actions reuse that session.
        // Invariant: an expired task cannot detach a session adopted by its successor.
        if (emulations.has(tab) && session.inputFocus && attached.get(tab) === session && session.owner === owner) {
            // Cleanup must work after expiry; successors wait for it before reusing
            // this retained session. A non-input successor also clears inherited focus.
            session.closing = chrome.debugger.sendCommand(target, 'Emulation.setFocusEmulationEnabled', { enabled: false })
                .then(() => { session.inputFocus = false; })
                .catch(async (error) => {
                if (attached.get(tab) === session && session.owner === owner) {
                    const hadMotion = emulations.get(tab)?.animationSpeed !== undefined;
                    emulations.delete(tab);
                    await chrome.debugger.detach(target).catch(() => { });
                    if (attached.get(tab) === session)
                        attached.delete(tab);
                    if (hadMotion)
                        forTab(tab, cleanupCheck => !emulations.has(tab)
                            && onPage(tab, 'animationSpeed', { reset: true }, cleanupCheck)).catch(() => { });
                }
                throw error;
            }).finally(() => { delete session.closing; });
            await session.closing;
        }
        if (!emulations.has(tab) && attached.get(tab) === session && session.owner === owner) {
            session.closing = chrome.debugger.detach(target).catch(error => {
                if (actionErrorMessage(error) !== FOREIGN_FRAME)
                    return;
                if (route)
                    route.foreign = true;
                if (!detachReasons.has(tab))
                    lingering.add(tab);
            }).finally(() => {
                if (attached.get(tab) === session)
                    attached.delete(tab);
            });
            await session.closing;
        }
    }
}
async function navigate(tab, send, url, entryId) {
    await send('Page.enable');
    await send('Page.setLifecycleEventsEnabled', { enabled: true });
    const { frameTree: { frame: before } } = await send('Page.getFrameTree');
    let response, committed, sameDocument = false, preserveTab = false, settled = false;
    const ready = new Set();
    const inAppLoaders = new Set();
    let appRedirect;
    let userNavigation = false;
    const sameOrigin = (value) => { try {
        return new URL(value).origin === new URL(url).origin;
    }
    catch {
        return false;
    } };
    let resolve, reject;
    const completion = new Promise((yes, no) => { resolve = yes; reject = no; });
    // Attach a rejection handler before invoking CDP; navigation events can precede
    // the command response, and the deadline must also bound a stalled command.
    completion.catch(() => { });
    function finish(error) {
        if (settled)
            return;
        settled = true;
        if (error)
            reject(error);
        else
            resolve();
    }
    function check() {
        if (!response)
            return;
        if (userNavigation) {
            preserveTab = true;
            finish(new Error('Navigation was superseded; inspect the tab before retrying'));
            return;
        }
        // The target can finish and then be replaced before Page.navigate replies.
        // Compare the latest commit, not a cached earlier successful document.
        if (response.loaderId && committed && committed.loaderId !== response.loaderId && !inAppLoaders.has(committed.loaderId)) {
            preserveTab = true;
            finish(new Error('Navigation was superseded; inspect the tab before retrying'));
            return;
        }
        if (committed && (ready.has(committed.loaderId) || committed.restored) || sameDocument && !response.loaderId)
            finish();
    }
    function onEvent(source, method, data) {
        if (source.tabId !== tab || !data)
            return;
        // LEAVE-QUIET, second layer: a page that still asked to stay during Gaddi's own navigation is answered at once,
        // so the dialog never waits for a person. Gaddi holds the debugger here already: no new banner.
        if (method === 'Page.javascriptDialogOpening' && data.type === 'beforeunload') {
            send('Page.handleJavaScriptDialog', { accept: true }).catch(() => { });
            return;
        }
        if (method === 'Page.frameRequestedNavigation' && data.frameId === before.id) {
            preserveTab = true;
            const event = data;
            if (event.reason !== 'scriptInitiated')
                userNavigation = true;
            // A loaded app may route to another same-origin document. A user's link
            // navigation and redirects before load still count as superseding it.
            appRedirect = !userNavigation && event.reason === 'scriptInitiated' && committed && ready.has(committed.loaderId) && sameOrigin(event.url) ? event.url : undefined;
        }
        if (method === 'Page.frameNavigated' && !data.frame.parentId) {
            const event = data;
            const frame = { ...event.frame, restored: event.type === 'BackForwardCacheRestore' };
            if (frame.unreachableUrl) {
                finish(new Error('Navigation failed to load a document'));
                return;
            }
            if (appRedirect === frame.url) {
                inAppLoaders.add(frame.loaderId);
                appRedirect = undefined;
            }
            if (frame.loaderId !== before.loaderId) {
                if (committed && committed.loaderId !== frame.loaderId)
                    preserveTab = true;
                committed = frame;
            }
            if (response?.loaderId && frame.loaderId !== response.loaderId && !inAppLoaders.has(frame.loaderId)) {
                preserveTab = true;
                finish(new Error('Navigation was superseded; inspect the tab before retrying'));
            }
        }
        if (method === 'Page.lifecycleEvent') {
            const event = data;
            if (event.frameId === before.id && ['DOMContentLoaded', 'load'].includes(event.name))
                ready.add(event.loaderId);
        }
        if (method === 'Page.navigatedWithinDocument' && data.frameId === before.id) {
            const event = data;
            const destination = event.url;
            const appRoute = event.navigationType === 'historyApi' || appRedirect === destination;
            // DOMContentLoaded handlers can rewrite history before Chrome reports
            // that lifecycle event. The new document has already committed; check()
            // still waits for its readiness before returning it to the caller.
            if (!userNavigation && (destination === url || appRoute && sameOrigin(destination)
                && (sameDocument || committed && (event.navigationType === 'historyApi' || ready.has(committed.loaderId)))))
                sameDocument = true;
            else {
                preserveTab = true;
                finish(new Error('Navigation was superseded; inspect the tab before retrying'));
            }
        }
        check();
    }
    function removed(id) { if (id === tab) {
        preserveTab = true;
        finish(new Error('Tab closed during navigation'));
    } }
    chrome.debugger.onEvent.addListener(onEvent);
    chrome.tabs.onRemoved.addListener(removed);
    const timer = setTimeout(() => finish(new Error('Navigation did not produce a readable document within 20 seconds')), 20000);
    try {
        const command = (async () => {
            response = await send(entryId === undefined ? 'Page.navigate' : 'Page.navigateToHistoryEntry', entryId === undefined ? { url } : { entryId });
            if (response.errorText || response.isDownload)
                throw new Error(response.isDownload
                    ? 'Navigation started a download instead of a document' : `Navigation failed: ${response.errorText}`);
            // A history traversal can restore a cached document without load events.
            // Same-document navigation is identified by its own event, never by a
            // readyState/status value left over from the previous document.
            check();
            await completion;
        })();
        await Promise.race([command, completion]);
        return await getTab(tab);
    }
    catch (caught) {
        const error = caught instanceof Error ? caught : new Error(actionErrorMessage(caught));
        error.preserveTab = preserveTab;
        error.navigationURL = committed?.url || url;
        throw error;
    }
    finally {
        settled = true;
        clearTimeout(timer);
        chrome.debugger.onEvent.removeListener(onEvent);
        chrome.tabs.onRemoved.removeListener(removed);
    }
}
async function emulate(tab, params, check, route) {
    const previous = emulations.get(tab);
    if (params.reset !== undefined && typeof params.reset !== 'boolean')
        throw new Error('reset must be boolean');
    for (const key of ['width', 'height'])
        if (params[key] !== undefined
            && (!Number.isInteger(params[key]) || params[key] < 1 || params[key] > 10000))
            throw new Error(`${key} must be an integer from 1 to 10000`);
    if (params.mobile !== undefined && typeof params.mobile !== 'boolean')
        throw new Error('mobile must be boolean');
    if (params.colorScheme !== undefined && !['light', 'dark', 'no-preference'].includes(params.colorScheme))
        throw new Error('Unsupported colorScheme');
    if (params.animationSpeed !== undefined && (typeof params.animationSpeed !== 'number'
        || !Number.isFinite(params.animationSpeed) || params.animationSpeed <= 0 || params.animationSpeed > 1))
        throw new Error('animationSpeed must be greater than 0 and at most 1');
    return withDebugger(tab, async (send) => {
        try {
            if (params.reset) {
                await onPage(tab, 'animationSpeed', { reset: true }, check);
                await send('Emulation.clearDeviceMetricsOverride');
                // An empty features list does not undo an earlier prefers-color-scheme override; an empty value does.
                await send('Emulation.setEmulatedMedia', { media: '', features: [{ name: 'prefers-color-scheme', value: '' }] });
                emulations.delete(tab);
                return;
            }
            const next = { ...emulations.get(tab) };
            for (const key of ['width', 'height', 'mobile', 'colorScheme', 'animationSpeed'])
                if (params[key] !== undefined)
                    Object.assign(next, { [key]: params[key] });
            if (['width', 'height', 'mobile'].some(key => next[key] !== undefined)) {
                // Zero means unchanged viewport dimension, not an arbitrary device preset.
                await send('Emulation.setDeviceMetricsOverride', { width: next.width || 0, height: next.height || 0,
                    mobile: next.mobile || false, deviceScaleFactor: 0 });
            }
            if (next.colorScheme !== undefined)
                await send('Emulation.setEmulatedMedia', {
                    features: [{ name: 'prefers-color-scheme', value: next.colorScheme }],
                });
            if (next.animationSpeed !== undefined)
                await onPage(tab, 'animationSpeed', { animationSpeed: next.animationSpeed }, check);
            emulations.set(tab, next);
        }
        catch (error) {
            // A partial override must not outlive a failed emulate request. Detach in
            // withDebugger clears it, including any previous override on this tab.
            // A late failure must preserve settings installed by a successor.
            if (emulations.get(tab) === previous)
                emulations.delete(tab);
            try {
                check();
            }
            catch (expired) {
                // Detach clears CDP overrides, but a late injection can have installed
                // page-side motion. Reset it on the queue unless a successor replaced it.
                forTab(tab, cleanupCheck => !emulations.has(tab)
                    && onPage(tab, 'animationSpeed', { reset: true }, cleanupCheck)).catch(() => { });
                throw expired;
            }
            await onPage(tab, 'animationSpeed', { reset: true }, check).catch(() => { });
            check();
            emulations.delete(tab);
            throw error;
        }
    }, check, false, route);
}
function navigationURL(value) {
    if (typeof value !== 'string')
        throw new Error('url is required');
    const url = new URL(value);
    // Invariant: navigation is not an alternative script-execution or local-file API.
    if (!['http:', 'https:'].includes(url.protocol))
        throw new Error('Only http and https navigation is supported');
    return url.href;
}
function unreadableURL(value) {
    const url = new URL(value);
    return ['chrome:', 'chrome-extension:', 'edge:', 'about:', 'view-source:', 'file:'].includes(url.protocol)
        || url.hostname === 'chromewebstore.google.com'
        || (url.hostname === 'chrome.google.com' && /^\/webstore(?:\/|$)/.test(url.pathname));
}
function keyEvent(value) {
    if (typeof value !== 'string' || !value)
        throw new Error('key is required');
    const parts = value.split('+'), raw = parts.pop();
    const bits = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Command: 4, Cmd: 4, Shift: 8 };
    let modifiers = 0;
    for (const part of parts) {
        if (!bits[part])
            throw new Error(`Unsupported modifier: ${part}`);
        modifiers |= bits[part];
    }
    const aliases = { Esc: 'Escape', Return: 'Enter', Space: ' ', Spacebar: ' ', Left: 'ArrowLeft', Right: 'ArrowRight', Up: 'ArrowUp', Down: 'ArrowDown' };
    const key = aliases[raw] || raw;
    const codes = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowLeft: 37, ArrowUp: 38,
        ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, PageUp: 33, PageDown: 34, ' ': 32 };
    const vk = codes[key] || (/^F(?:[1-9]|1[0-2])$/.test(key) ? 111 + Number(key.slice(1)) : key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
    if (!vk)
        throw new Error(`Unsupported key: ${key}`);
    const code = key === ' ' ? 'Space' : /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : /^\d$/.test(key) ? `Digit${key}` : key;
    const text = modifiers & 7 ? '' : key === 'Enter' ? '\r' : key.length === 1 ? key : '';
    return { key, code, modifiers, windowsVirtualKeyCode: vk, ...(text ? { text, unmodifiedText: text } : {}) };
}
function isSigninMethod(method) { return ['chrome.signinProbe', 'chrome.signinType', 'chrome.signinSubmit'].includes(method); }
async function dispatch(request, scope) {
    try {
        return await dispatchAction(request, scope);
    }
    catch (error) {
        if (isSigninMethod(request.method))
            throw new Error('Sign-in action failed');
        throw error;
    }
}
async function dispatchAction({ method, params = {} }, scope) {
    if (['chrome.click', 'chrome.type', 'chrome.secretFill', 'chrome.press', 'chrome.select', 'chrome.scroll', 'chrome.hover'].includes(method))
        params.version = versionParam(params.version);
    const { check } = scope;
    const queued = (tab, task) => forTab(tab, task, scope);
    check();
    if (!params || typeof params !== 'object' || Array.isArray(params))
        throw new Error('params must be an object');
    if (params.browser)
        browser = params.browser;
    if (params.browser)
        await agentWindow.setMode(browser.window);
    if (method === 'chrome.sandbox') {
        if (!Array.isArray(params.sandbox) || params.sandbox.length > 1000 || params.sandbox.some(site => typeof site !== 'string'))
            throw new Error('sandbox must list sites');
        sandboxSites = [...params.sandbox];
        await sweepSandboxBands();
        return { sandbox: sandboxSites.length };
    }
    // SCRIPT-GUARD: the broker's half of a guarded script's dialogue. It must not wait in the tab's queue, which the
    // guarded script itself holds until it ends.
    if (method === 'chrome.guardNext')
        return guardNext(params, check);
    if (method === 'chrome.extensions')
        return manageExtensions(params, check, () => recovery.requestSelfReload('broker-requested', check));
    if (method === 'chrome.tabs') {
        const groups = await chrome.tabGroups.query({});
        return { tabs: await Promise.all((await chrome.tabs.query({})).filter(tab => !agentWindow.isPlaceholder(tab)).map(tab => tabInfo(tab, groups))) };
    }
    if (method === 'chrome.cleanup') {
        const eligible = await agentWindow.cleanupTabs();
        check();
        if (!params.cleanup)
            return { tabs: await Promise.all(eligible.map(tab => tabInfo(tab))) };
        const ids = tabIds(params.tabs), closed = [], failed = [];
        for (const tab of ids) {
            try {
                // Recheck protection/focus/scope immediately before each mutation.
                const current = (await agentWindow.cleanupTabs()).find(candidate => candidate.id === tab);
                check();
                if (!current)
                    throw new Error('Tab belongs to the owner or is no longer an agent tab');
                if (params.cleanup === 'close') {
                    await closeTab(tab);
                    closed.push(tab);
                }
                else if (params.cleanup === 'close-stale') {
                    // In the tab's own queue, so no agent's action runs between the look and the close.
                    await queued(tab, async (check) => {
                        const keep = await staleKeep(tab, check);
                        if (keep)
                            throw new Error(keep);
                        if (!(await agentWindow.cleanupTabs()).some(candidate => candidate.id === tab))
                            throw new Error('Tab belongs to the owner or is no longer an agent tab');
                        check();
                        await closeTab(tab);
                    });
                    closed.push(tab);
                }
                else
                    throw new Error('Invalid cleanup operation');
            }
            catch (error) {
                failed.push({ tab, reason: actionErrorMessage(error) });
            }
        }
        return { closed, failed };
    }
    if (method === 'chrome.bookmarks') {
        if (params.query !== undefined && typeof params.query !== 'string')
            throw new Error('query must be a string');
        const bookmarks = [], query = (params.query || '').toLowerCase();
        function visit(nodes, folders = []) {
            for (const node of nodes) {
                if (node.url) {
                    const bookmark = { path: folders.join('/'), title: node.title || '', url: node.url };
                    if (Object.values(bookmark).some(value => value.toLowerCase().includes(query)))
                        bookmarks.push(bookmark);
                }
                else
                    visit(node.children || [], node.title ? [...folders, node.title] : folders);
            }
        }
        visit(await chrome.bookmarks.getTree());
        return { bookmarks };
    }
    if (method === 'chrome.active')
        return tabInfo(await getTab());
    if (method === 'chrome.uploadChunk') {
        // Invariant: file bytes arrive only over the native port, from the broker that read and
        // vetted the file. No page, and no path, can reach this store.
        const { id, index, data } = params.upload || {};
        if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id) || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= 64
            || typeof data !== 'string' || data.length > 800000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data))
            throw new Error('invalid upload piece');
        for (const [key, entry] of uploads)
            if (Date.now() - entry.at > 60000)
                uploads.delete(key);
        if (!uploads.has(id) && uploads.size >= 4)
            throw new Error('too many uploads in progress');
        const entry = uploads.get(id) || { parts: [], at: Date.now() };
        entry.parts[index] = data;
        uploads.set(id, entry);
        return { stored: index };
    }
    if (method === 'chrome.close') {
        // Invariant: nothing closes the tab the user is looking at by omission; IDs are explicit.
        const ids = tabIds(params.tabs), closed = [], failed = [];
        for (const tab of ids) {
            check();
            try {
                if (agentWindow.isPlaceholder(await chrome.tabs.get(tab)))
                    throw new Error('Gaddi placeholder is reserved');
                check();
                await closeTab(tab);
                closed.push(tab);
            }
            catch (error) {
                failed.push({ tab, reason: actionErrorMessage(error) || 'Tab could not be closed' });
            }
        }
        return { closed, failed };
    }
    if (method === 'chrome.show') {
        if (typeof params.tab !== 'number' || !Number.isSafeInteger(params.tab) || params.tab < 0)
            throw new Error('tab must be a Chrome tab id');
        if (browser.window === 'own')
            await agentWindow.cleanupTabs(params.tab);
        check();
        const tab = (await chrome.tabs.update(params.tab, { active: true }));
        // macOS may refuse focus (locked screen, another app in front); drawAttention then bounces the Dock icon.
        // OWNER-SHOW: `focus` comes only from the broker when the user explicitly asked to see the tab; it focuses the window.
        check();
        await handOff(tab.windowId, { ...(browser.show === 'front' || params.focus === true ? { focused: true } : {}), drawAttention: true }, check);
        return tabInfo(tab);
    }
    if (method === 'chrome.group') {
        const ids = tabIds(params.tabs);
        return queued('groups', async () => {
            const group = await findGroup(params.group, check);
            if (browser.window === 'own')
                for (const id of ids)
                    if (!await agentWindow.isAgent(await getTab(id)))
                        await agentWindow.cleanupTabs(id);
            const groupId = await joinGroup(ids, params.group, group, false, check);
            return { tabs: await Promise.all(ids.map(async (id) => tabInfo(await getTab(id)))), group: params.group, groupId };
        });
    }
    // Tab management above injects nothing, including on Chrome's own pages.
    if (method === 'chrome.open') {
        // Existing tabs stay in their window/order; only the new tab joins a group.
        const url = navigationURL(params.url), title = params.group ?? `${AGENT_GROUP_PREFIX}unknown`;
        // Serialize just group creation so concurrent opens cannot create duplicates.
        const opened = await queued('groups', async () => {
            const group = await findGroup(title, check);
            check();
            const windowId = group?.windowId ?? (browser.window === 'own' ? await agentWindow.get(check) : undefined);
            check();
            const opened = await agentWindow.createTab({ url: 'about:blank', active: params.foreground === true,
                ...(windowId !== undefined ? { windowId } : {}) });
            scope.error.message = `Chrome did not respond within 25 seconds; tab ${opened.id} was preserved; inspect it before retrying`;
            try {
                await joinGroup([opened.id], title, group, params.foreground === true, check);
            }
            catch (error) {
                // Before expiry, remove our blank tab if grouping fails. After expiry,
                // creation may already have happened; preserve it for inspection, never
                // continue cleanup against a tab the user may since have taken over.
                check();
                await closeTab(opened.id);
                throw error;
            }
            if (browser.window === 'own')
                await agentWindow.cleanupTabs(params.foreground === true ? opened.id : undefined);
            check();
            // HANDOFF-SHOW: a foreground open is a handoff; it restores the window but takes no focus.
            if (params.foreground === true)
                await handOff(opened.windowId, {}, check);
            return opened;
        });
        return await queued(opened.id, async (check) => {
            try {
                return await tabInfo(await withDebugger(opened.id, send => navigate(opened.id, send, url), check, true));
            }
            catch (caught) {
                const error = caught instanceof Error ? caught : new Error(actionErrorMessage(caught));
                check();
                const current = await getTab(opened.id).catch(() => null);
                check();
                // Invariant: failed-open cleanup applies only to our original navigation.
                // If the user took over, preserve their tab and surface its ID explicitly.
                const ours = current && !error.preserveTab
                    && (!current.pendingUrl || current.pendingUrl === url || current.pendingUrl === error.navigationURL)
                    && ['about:blank', url, error.navigationURL].includes(current.url);
                let preserved = !!current;
                if (ours) {
                    try {
                        await closeTab(opened.id);
                        preserved = false;
                    }
                    catch { /* Report the retained tab below. */ }
                }
                throw new Error(`${error.message}${preserved ? `; tab ${opened.id} was preserved` : ''}`);
            }
        });
    }
    // OWNER-DONE: the broker's look at a page the user is working on, to see when they have finished. Read only: one probe of
    // the sign-in fields in the isolated world, in the tab's queue; no debugger (no banner, no focus emulation), no reload
    // of a discarded tab, no thaw of a frozen one, never Chrome's own pages.
    if (method === 'chrome.ownerProbe') {
        if (typeof params.tab !== 'number')
            throw new Error('tab must be a Chrome tab id');
        const current = await getTab(params.tab);
        check();
        if (current.discarded || current.frozen || !current.url || unreadableURL(current.url))
            throw new Error('Tab not readable now');
        return queued(current.id, check => onPage(current.id, 'signinProbe', params, check));
    }
    const operations = ['describe', 'read', 'html', 'screenshot', 'approvalCapture', 'click', 'type', 'secretFill', 'press', 'goto',
        'hover', 'scroll', 'select', 'upload', 'back', 'eval', 'emulate', 'wait', 'signinProbe', 'signinType', 'signinSubmit',
        'downloadArm', 'downloadPoll', 'downloadChunk', 'downloadEnd', 'captureSecret', 'captureMark'];
    const action = typeof method === 'string' && method.startsWith('chrome.') ? method.slice(7) : '';
    if (!operations.includes(action))
        throw new Error('Unsupported Chrome method');
    if (params.fill && action !== 'secretFill')
        throw new Error('1Password fill requires the dedicated browser action');
    if (action === 'wait')
        waitParams(params);
    const tab = (await getTab(params.tab)).id;
    const route = {};
    // Focus emulation only lets a hidden tab render; the action itself is page-level.
    const emulatedFocus = (fn) => withDebugger(tab, fn, scope.check, true, route)
        .catch(error => { if (!surelyUndelivered(error))
        throw error; return fn(); });
    // A menu that opens on focus can end the session before any input was sent. Such an
    // action runs once more, and its attach removes the new frame; sent input never repeats.
    const trusted = (fn, input = true, retryInput = input) => withDebugger(tab, fn, scope.check, input, route)
        .catch(error => { if (!surelyUndelivered(error))
        throw error; return withDebugger(tab, fn, scope.check, retryInput, route); });
    const value = await queued(tab, async (check) => {
        let current = await getTab(tab);
        check();
        if (current.discarded && browser.window === 'own' && await agentWindow.isAgent(current)) {
            await chrome.tabs.reload(tab);
            // Reload never selects or focuses the tab; wait for the restored renderer.
            while (true) {
                check();
                current = await getTab(tab);
                if (!current.discarded && current.status === 'complete')
                    break;
                await new Promise(resolve => setTimeout(resolve, 50));
            }
        }
        const result = { tab, url: current.url || '' };
        check();
        if (action === 'wait' && params.url !== undefined)
            return waitOnTab(tab, params, scope);
        if (current.discarded)
            throw new Error(`Tab ${tab} is discarded; reload it explicitly before working on the page`);
        // Invariant: restricted tabs remain discoverable, but never reach injection or debugger actions.
        if (current.url && unreadableURL(current.url)) {
            if (action === 'read')
                return { ...result, title: current.title || '', text: '', outline: '',
                    note: "Chrome's own page: not readable; pick another tab" };
            throw new Error("Chrome's own pages cannot be driven");
        }
        if (current.frozen && action === 'approvalCapture')
            throw new Error('Capture tab is frozen');
        if (current.frozen)
            await withDebugger(tab, send => send('Page.setWebLifecycleState', { state: 'active' }), check)
                .catch(error => { throw isForeignFrameError(error) ? new Error(FROZEN_FOREIGN_HELP) : error; });
        const background = !current.active || !(await chrome.windows.get(current.windowId)).focused;
        check();
        // Render in the target renderer, never by selecting Chrome's window. Briefly
        // keep it drawing after reads so their late DOM work can settle, then restore.
        const rendered = (fn) => withDebugger(tab, async (send) => {
            if (background)
                await send('Runtime.evaluate', { expression: 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))',
                    awaitPromise: true, returnByValue: true, timeout: 1000 });
            const value = await fn(send);
            if (background && scope.end - Date.now() > 200) {
                await new Promise(resolve => setTimeout(resolve, 100));
                check();
            }
            return value;
        }, check, background, route);
        if (action === 'downloadArm' || action === 'downloadPoll' || action === 'downloadChunk' || action === 'downloadEnd')
            return onPage(tab, action, params, check);
        if (action === 'signinProbe')
            return emulatedFocus(() => onPage(tab, 'signinProbe', params, check));
        // SECRET-CAPTURE: read in the page's isolated world; the value goes to the broker only.
        if (action === 'captureSecret' || action === 'captureMark')
            return onPage(tab, action, params, check);
        if (action === 'signinType' || action === 'signinSubmit') {
            if (action === 'signinType' && typeof params.text !== 'string')
                throw new Error('Sign-in action failed');
            if (action === 'signinSubmit' && params.key !== undefined && params.key !== 'Enter')
                throw new Error('Sign-in action failed');
            return trusted(async (send) => {
                // These guards are intentionally separate from ordinary typing. Only the
                // native broker can request this origin-bound, role-bound password path.
                await onPage(tab, action === 'signinType' ? 'signinFocus' : 'signinSubmitFocus', params, check);
                await onPage(tab, action === 'signinType' ? 'signinCheck' : 'signinSubmitCheck', params, check);
                if (action === 'signinType') {
                    await send('Input.insertText', { text: params.text });
                    return { typed: true };
                }
                const event = keyEvent('Enter');
                await send('Input.dispatchKeyEvent', { type: 'keyDown', ...event });
                const { text, unmodifiedText, ...up } = event;
                await send('Input.dispatchKeyEvent', { type: 'keyUp', ...up });
                return { pressed: true };
            }, true, false).catch(async (error) => {
                // A password manager can cut the debugger while the insert is returning.
                // Confirm the checked field holds the credential, without exporting it
                // or replaying the input. Submission keeps its separate no-replay path.
                if (action !== 'signinType' || !isForeignFrameError(error)
                    || !(await onPage(tab, 'signinLanded', params, check)).landed)
                    throw error;
                return { typed: true };
            });
        }
        if (action === 'wait')
            return emulatedFocus(() => waitOnTab(tab, params, scope));
        if (action === 'describe' || action === 'read' || action === 'html') {
            // A describe by point follows the point into embedded documents, so the gates judge the
            // control the user would press, not the frame element that surrounds it.
            if (action === 'describe' && params.at) {
                const resolved = await (background ? rendered(() => resolvePoint(tab, params.at, check)) : resolvePoint(tab, params.at, check));
                const target = resolved.target;
                return { ...result, selector: target.selector, name: target.name, tag: target.tag, type: target.type,
                    autocomplete: target.autocomplete, href: target.href, submitName: target.submitName, matched: [], role: target.role,
                    password: target.secret, disabled: target.disabled, choice: target.choice,
                    committed: target.committed, transaction: target.transaction, controls: target.controls,
                    // FRAME-BIND: the document the point landed in, which the broker binds and the click checks again.
                    origin: target.origin, ...(target.documentId ? { documentId: target.documentId } : {}),
                    ...(resolved.frameId !== undefined ? { frameId: resolved.frameId } : {}),
                    ...(resolved.frameUrl ? { frameUrl: resolved.frameUrl } : {}), ...(resolved.blind ? { blind: true } : {}) };
            }
            const page = { ...result, ...await (background ? rendered(() => onPage(tab, action, params, check)) : onPage(tab, action, params, check)) };
            // A read of the tab also names the documents inside it, so the agent can act on
            // one; a read of a frame stays that frame's own page.
            return action === 'read' && params.frameId === undefined ? { ...page, frames: await tabFrames(tab) } : page;
        }
        // LEAVE-QUIET: the page is quieted just before Gaddi leaves it, and given back if it is still there afterwards.
        const leaving = async (fn) => {
            const { key } = await quietTab(tab);
            try {
                return await fn();
            }
            finally {
                await unquietTab(tab, key);
            }
        };
        if (action === 'goto') {
            const url = navigationURL(params.url);
            return rendered(send => leaving(async () => tabInfo(await navigate(tab, send, url))));
        }
        if (action === 'back')
            return rendered(async (send) => {
                const history = await send('Page.getNavigationHistory');
                const previous = history.entries[history.currentIndex - 1];
                if (!previous)
                    throw new Error('No previous history entry');
                navigationURL(previous.url);
                return leaving(async () => tabInfo(await navigate(tab, send, previous.url, previous.id)));
            });
        if (action === 'emulate') {
            await emulate(tab, params, check, route);
            return { ...result, emulated: !params.reset };
        }
        if (action === 'eval') {
            if (typeof params.expression !== 'string' || !params.expression.trim())
                throw new Error('expression is required');
            // Invariant: password expressions are refused in addition to the page's password-field check.
            if (/password/i.test(params.expression))
                throw new Error('Refusing password access');
            // EVAL-READONLY: an evaluation only reads, unless the broker approved this exact script to write. V8 itself runs
            // it in side-effect-free mode (the mode DevTools uses to preview an expression as you type): any call or store
            // the engine cannot prove harmless is aborted before it happens, uncatchably, wherever it is reached from (a
            // click, submit, dispatched event, navigation, request, storage, timer, promise callback, getter, eval, another
            // frame, or the serialisation of the result). The block lets top-level let/const/class stay local to the script.
            const write = params.write === true;
            // SCRIPT-GUARD: a writing script the broker runs without the user's card runs inside the guard; it is never run
            // plainly in its place. A card-approved script carries no guard and runs as before.
            const guard = guardOf(params);
            if (guard && !write)
                throw new Error('guard applies only to a writing script');
            const guardPage = guard ? guardPageOf(params) : '';
            return rendered(async (send) => {
                // Invariant: what password fields hold, before and after the evaluation, never leaves in its result.
                const before = await onPage(tab, 'evalCheck', {}, check);
                let evaluated = guard ? await guardedEvaluate(tab, send, params.expression, guard, guardPage, check, scope.end)
                    : await send('Runtime.evaluate', write
                        ? { expression: params.expression, returnByValue: true, awaitPromise: true, timeout: 10000 }
                        : readEvaluation(params.expression));
                if (!write && sideEffect(evaluated)) {
                    // EVAL-READ-HELPERS: one retry with the read rewritten to use the helpers, again only through
                    // readEvaluation (throwOnSideEffect). If it fails in any way, the first refusal stands.
                    const rewritten = rewriteRead(params.expression);
                    const again = rewritten === undefined ? undefined : await send('Runtime.evaluate', readEvaluation(rewritten) /* EVAL_REWRITE_TEST_POINT */);
                    if (!again || again.exceptionDetails || again.result?.subtype === 'error')
                        throw new Error(EVAL_READ_ONLY);
                    evaluated = again;
                }
                if (evaluated.exceptionDetails)
                    throw new Error('Page evaluation failed');
                if (evaluated.result?.subtype === 'error')
                    throw new Error('Page evaluation failed');
                const after = await onPage(tab, 'evalCheck', {}, check);
                return { ...result, value: hideValues(evaluated.result?.value ?? evaluated.result?.unserializableValue ?? null, [...before.hidden ?? [], ...after.hidden ?? []]) };
            });
        }
        if (action === 'upload') {
            // The page gets the file through its own file field or drop events; no debugger, so
            // this also works while another extension's frame is open.
            const meta = params.upload, entry = meta ? uploads.get(meta.id) : undefined;
            if (meta)
                uploads.delete(meta.id);
            if (!meta || !entry || typeof meta.chunks !== 'number' || entry.parts.length !== meta.chunks || [...entry.parts].some(part => typeof part !== 'string')
                || typeof meta.name !== 'string' || typeof meta.sha256 !== 'string' || typeof meta.size !== 'number')
                throw new Error('Upload data is incomplete; retry');
            const data = entry.parts.join(''), bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
            const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
            if (digest !== meta.sha256 || bytes.length !== meta.size)
                throw new Error('Upload data did not arrive intact; retry');
            const before = await onPage(tab, 'upload', { selector: params.selector, version: params.version, ...frameOf(params),
                file: { name: meta.name, type: meta.type || 'application/octet-stream', lastModified: meta.lastModified ?? Date.now(), data } }, check);
            return { ...result, uploaded: true, via: before.via, ...await afterInput(tab, before, result.url, scope, false, params.frameId) };
        }
        if (action === 'select')
            return emulatedFocus(async () => {
                const before = await onPage(tab, 'select', params, check);
                return { ...result, selected: true, ...await afterInput(tab, before, result.url, scope, false, params.frameId) };
            });
        if (action === 'scroll') {
            const { dx, dy } = wheelParams(params), wheel = dx !== undefined || dy !== undefined;
            if (!wheel && params.selector === undefined)
                throw new Error('Supply dx, dy or selector');
            // A selector alone brings the element into view; it sends no wheel.
            if (!wheel)
                return emulatedFocus(async () => {
                    const before = await onPage(tab, 'scroll', params, check);
                    return { ...result, scrolled: true, ...await afterInput(tab, before, result.url, scope, false, params.frameId) };
                });
            if (params.selector === undefined)
                return trusted(async (send) => {
                    const before = await onPage(tab, 'snapshot', params, check);
                    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 1, y: 1, deltaX: dx ?? 0, deltaY: dy ?? 0 });
                    return { ...result, scrolled: true, ...await afterInput(tab, before, result.url, scope, false, params.frameId) };
                });
            // The wheel goes to whatever is under the pointer, so move the pointer onto the element first.
            return trusted(async (send) => {
                const target = await onPage(tab, 'scrollPoint', params, check);
                // Inside an embedded document the wheel's point needs that document's place, aimed and
                // checked the same way a click's is: a wheel at a stale point scrolls something else.
                const offset = params.frameId === undefined ? ZERO : await aimIntoFrame(tab, params.frameId, target, send, check);
                const point = { x: target.x + offset.x, y: target.y + offset.y }, before = { left: target.left, top: target.top };
                await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
                await send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: dx ?? 0, deltaY: dy ?? 0 });
                const observed = await afterInput(tab, target, result.url, scope, false, params.frameId);
                const after = await settledOffset(tab, target.scroller, before, scope, params.frameId);
                const moved = !!after && (after.left !== before.left || after.top !== before.top);
                // A scroller's own offset is not in the page signature, so a moved carousel counts as a change.
                return { ...result, scrolled: true, ...observed, ...(moved ? { changed: true } : {}),
                    ...(after ? { position: { before, after } } : {}) };
            });
        }
        if (action === 'approvalCapture' && params.at)
            return pointCapture(tab, params, check, route, result);
        if (action === 'approvalCapture')
            return withDebugger(tab, async (send) => {
                const target = await onPage(tab, 'captureBox', params, check);
                const { clip } = target;
                const scale = Math.min(1, 1200 / clip.width, 720 / clip.height) / target.pixelRatio;
                const { data } = await send('Page.captureScreenshot', { format: 'jpeg', quality: 70,
                    captureBeyondViewport: target.beyondViewport, clip: { ...clip, scale } });
                // Keep coordinates tied to the same isolated-world node. A layout or focus
                // change during capture makes the optional picture unusable, never an input.
                const after = await onPage(tab, 'captureBox', { ...params, selector: target.selector }, check);
                if (JSON.stringify(after) !== JSON.stringify(target))
                    throw new Error('Capture target moved');
                const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
                const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
                const { width, height } = bitmap;
                bitmap.close();
                check();
                const box = { x: (target.box.x - clip.x) * width / clip.width,
                    y: (target.box.y - clip.y) * height / clip.height,
                    width: target.box.width * width / clip.width, height: target.box.height * height / clip.height };
                return { ...result, data, mimeType: 'image/jpeg', width, height, box /* CAPTURE_BOX_TEST_POINT */ };
            }, check, false, route);
        if (action === 'screenshot')
            return rendered(async (send) => {
                const { cssContentSize, cssVisualViewport } = await send('Page.getLayoutMetrics');
                // A picture drawn inside an embedded document, such as a challenge, is only readable from
                // the document itself: crop to it, and report where the crop sits in the tab so a pixel in
                // the image maps back to a point that can be pressed.
                const frame = params.frameId === undefined ? undefined : await frameBox(tab, params.frameId, check);
                if (params.frameId !== undefined && !frame)
                    throw new Error('That embedded document is off the page or nested too deep; look again and read it by frame');
                if (frame && (frame.width < 2 || frame.height < 2))
                    throw new Error('That embedded document has no visible area to capture; scroll the page to it and try again');
                // A widget parks its frame far off the page between rounds; cropping it would hand a model a
                // blank picture to reason about, which is worse than saying nothing is there.
                if (frame && (frame.y < -100 || frame.x < -100))
                    throw new Error('That embedded document is not on the page any more; look again and take the picture afresh');
                // A close-up of part of the document: the region is in the document's own pixels, and what
                // comes back says where that region sits in the tab, so the mapping from picture to point
                // does not change. Drawn at up to four times its size, which is what makes a small letter
                // readable.
                const region = params.zoom && frame
                    ? { x: frame.x + params.zoom.x, y: frame.y + params.zoom.y, width: params.zoom.width, height: params.zoom.height }
                    : undefined;
                const area = region ?? (frame
                    ? { x: frame.x, y: frame.y, width: frame.width, height: frame.height }
                    : params.fullPage === true ? cssContentSize : {
                        x: cssVisualViewport.pageX, y: cssVisualViewport.pageY,
                        width: cssVisualViewport.clientWidth, height: cssVisualViewport.clientHeight,
                    });
                const bounds = frame
                    ? { x: area.x + cssVisualViewport.pageX, y: area.y + cssVisualViewport.pageY, width: area.width, height: area.height }
                    : area;
                const { result: { value: pixelRatio } } = await send('Runtime.evaluate', { expression: 'window.devicePixelRatio', returnByValue: true });
                const scale = Math.min(region ? 4 : frame ? 2 : 1, 1568 / Math.max(bounds.width, bounds.height)) / pixelRatio;
                // A picture challenge is read letter by letter, and JPEG artefacts sit exactly on the shapes
                // a model has to recognise; only a plain page shot stays compressed.
                const format = frame ? 'png' : 'jpeg';
                // SECRET-MASK: credential-looking and captured values are hidden in the pictured document while it is drawn.
                // Best effort: a document the mask cannot reach (a cross-origin embed in a tab shot) is pictured as it is.
                const maskTarget = params.frameId === undefined ? {} : { frameId: params.frameId };
                const mask = await onPage(tab, 'shotMask', { ...maskTarget, shotMask: true }, check).catch(() => undefined);
                let data;
                try {
                    ({ data } = await send('Page.captureScreenshot', { format, ...(format === 'jpeg' ? { quality: 85 } : {}),
                        captureBeyondViewport: params.fullPage === true || frame !== undefined, clip: { ...bounds, scale } }));
                }
                finally {
                    if (mask?.masked)
                        await onPage(tab, 'shotMask', { ...maskTarget, shotMask: false }, check).catch(() => undefined);
                }
                const mimeType = format === 'png' ? 'image/png' : 'image/jpeg';
                if (!frame)
                    return { ...result, data, mimeType };
                const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], { type: mimeType }));
                const { width, height } = bitmap;
                bitmap.close();
                check();
                return { ...result, data, mimeType, width, height,
                    box: { x: area.x, y: area.y, width: area.width, height: area.height },
                    frame: { frameId: frame.frameId, url: frame.url } };
            });
        // Set when a click's press and release both reached Chrome before a session ended.
        let handed = false;
        // Set when a background click is armed to catch a tab the page asks for (popups.ts).
        let caught;
        const opened = async (value) => caught ? withOpened(value, await openCaughtContexts(tab, caught)) : value;
        // A click is delivered as a person's own: pointer move, press, release, in one breath.
        const press = async (send, point) => {
            if (background /* NEW_CONTEXT_GUARD_TEST_POINT */)
                caught = await catchNewContexts(tab);
            const halves = await Promise.allSettled(['mousePressed', 'mouseReleased']
                .map(type => send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })));
            const failed = halves.find(half => half.status === 'rejected');
            if (!failed)
                return;
            handed = halves.every(half => half.status === 'fulfilled' || !unsent(half.reason));
            throw failed.reason;
        };
        // DRAG-HOLD: a press that keeps the button down, as a person's own pointer: down at the start, then either a wait of
        // holdMs or a path to the end point in small steps with the button held, then up. Invariant: it is the same trusted
        // input as a click (Input.dispatchMouseEvent on the point the gates judged), never a synthesised page event. A native
        // HTML5 drag the page starts is intercepted by Chrome (Input.setInterceptDrags) and carried to the end point with
        // Input.dispatchDragEvent, because a real drag session would wait for the operating system's own pointer.
        const gesture = async (send, start, end, holdMs) => {
            let data;
            const intercepted = (source, method, event) => {
                if (source.tabId === tab && method === 'Input.dragIntercepted' && event)
                    data = event.data;
            };
            if (end) {
                chrome.debugger.onEvent.addListener(intercepted);
                await send('Input.setInterceptDrags', { enabled: true });
            }
            try {
                if (background)
                    caught = await catchNewContexts(tab);
                await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...start, button: 'left', buttons: 1, clickCount: 1 });
                let last = start;
                if (!end)
                    await new Promise(resolve => setTimeout(resolve, holdMs));
                else {
                    const duration = holdMs || DRAG_MS, steps = Math.max(DRAG_STEPS_MIN, Math.min(DRAG_STEPS_MAX, Math.round(duration / 16)));
                    let entered = false;
                    for (let step = 1; step <= steps; step++) {
                        last = { x: start.x + (end.x - start.x) * step / steps, y: start.y + (end.y - start.y) * step / steps };
                        if (data) {
                            await send('Input.dispatchDragEvent', { type: entered ? 'dragOver' : 'dragEnter', ...last, data });
                            entered = true;
                        }
                        else
                            await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...last, button: 'left', buttons: 1 });
                        await new Promise(resolve => setTimeout(resolve, duration / steps));
                    }
                    if (data)
                        await send('Input.dispatchDragEvent', { type: 'drop', ...end, data });
                    last = end;
                }
                await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...last, button: 'left', buttons: 0, clickCount: 1 });
                return data ? 'html5' : 'pointer';
            }
            finally {
                if (end) {
                    chrome.debugger.onEvent.removeListener(intercepted);
                    await send('Input.setInterceptDrags', { enabled: false }).catch(() => { });
                }
            }
        };
        const handedNote = async (error) => {
            if (!handed || !isForeignFrameError(error))
                throw error;
            route.note = "Another extension's frame opened as the click went in and Chrome stopped Gaddi's debugger after both press and release were sent; look to confirm the result";
            return opened({ ...result, clicked: true, changed: true });
        };
        // A click at a point the user saw: the point goes to Chrome as it is, and the element the
        // gates judged is read again from that same point immediately before the press.
        if (action === 'click' && params.at)
            return trusted(async (send) => {
                const at = params.at, checked = params.checkedDescription;
                const target = await resolvePoint(tab, at, check);
                // FRAME-BIND invariant: the point still falls in the very document the gate judged (the same Chrome frame, the
                // same origin, the same document), or nothing is pressed. Another site's frame, or the frame reloaded, at the same
                // spot with a button of the same name is another click, so it needs its own approval.
                if (checked?.frame && (target.blind || (target.frameId ?? 0) !== checked.frame.id /* FRAME_CHECK_TEST_POINT */
                    || target.target.origin !== checked.frame.origin || target.target.documentId !== checked.frame.document))
                    throw new Error('That point now falls in a different document than the one checked; look again');
                // Invariant: the point still holds the control the gate named, or nothing is pressed. TX-BIND: and the transaction
                // around it is the one the user approved.
                if (checked && (target.blind || target.target.name !== checked.name
                    || checked.transaction !== undefined && target.target.transaction !== checked.transaction
                    || checked.href !== undefined && target.target.href !== checked.href
                    || checked.committed !== undefined && JSON.stringify(target.target.committed ?? null) !== JSON.stringify(checked.committed)))
                    throw new Error('What sits at that point changed since it was checked; look again');
                // DRAG-HOLD invariant: a drag's end point still falls on the drop target the gate judged, in the same document.
                if (params.to && checked?.drop) {
                    const drop = await resolvePoint(tab, params.to, check);
                    if (drop.blind || (drop.frameId ?? 0) !== checked.drop.frame.id || drop.target.origin !== checked.drop.frame.origin
                        || drop.target.documentId !== checked.drop.frame.document || drop.target.name !== checked.drop.name /* DROP_CHECK_TEST_POINT */)
                        throw new Error('What sits at the drop point changed since it was checked; look again');
                }
                const before = await onPage(tab, 'snapshot', params, check);
                await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
                const dragged = params.to || params.holdMs ? await gesture(send, at, params.to, params.holdMs ?? 0) : await press(send, at);
                const observed = await afterInput(tab, before, result.url, scope);
                // A point inside an embedded document changes that document, not the tab's own page.
                const nestedBefore = target.frameId === undefined ? undefined : target.target.signature;
                const nestedAfter = nestedBefore === undefined ? undefined
                    : await onPage(tab, 'snapshot', { frameId: target.frameId }, check).then(after => after.signature).catch(() => undefined);
                return opened({ ...result, clicked: true, ...observed, ...(nestedAfter !== undefined && nestedAfter !== nestedBefore ? { changed: true } : {}),
                    ...(params.to && dragged ? { dragged } : {}) });
            }).catch(handedNote);
        if (action === 'click' || action === 'hover')
            return trusted(async (send) => {
                const measured = await onPage(tab, action === 'hover' ? 'hoverPoint' : 'clickPoint', params, check);
                const patience = action === 'click' && measured.choice ? CHOICE_PATIENCE_MS : 0;
                if (action === 'click' && measured.domClick) {
                    // A hidden choice or option: the page's own click, after the same name check (content.ts domClick).
                    const before = await onPage(tab, 'domClick', params, check);
                    return opened({ ...result, clicked: true, note: 'The control is hidden, so Gaddi clicked it through the page; look to confirm the result',
                        ...await afterInput(tab, before, result.url, scope, false, params.frameId, patience) });
                }
                // Trusted input goes to the tab's own viewport, so a point measured inside an embedded
                // document is moved by that document's place in the page first.
                // Aiming inside a document also holds the point to the visible part of the tab.
                const offset = params.frameId === undefined ? ZERO : await aimIntoFrame(tab, params.frameId, measured, send, check);
                const point = { x: measured.x + offset.x, y: measured.y + offset.y };
                await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
                if (action === 'click') {
                    // Pointer movement can run handlers that change the gated name or href.
                    if (params.checkedDescription || params.version) {
                        const { x, y } = await onPage(tab, 'clickCheck', params, check);
                        Object.assign(point, { x: x + offset.x, y: y + offset.y });
                    }
                    // DRAG-HOLD: a hold by reference presses the control's centre for holdMs (a drag always names two points).
                    if (params.holdMs)
                        await gesture(send, point, undefined, params.holdMs);
                    else
                        await press(send, point);
                }
                return opened({ ...result, [action === 'click' ? 'clicked' : 'hovered']: true,
                    ...await afterInput(tab, measured, result.url, scope, false, params.frameId, patience) });
            }).catch(handedNote);
        if (action === 'secretFill') {
            if (!params.fill?.documentId || !params.fill.url || params.frameId !== undefined || params.mode !== undefined
                || typeof params.text !== 'string' || !/^@[A-Za-z0-9_-]{6}:[0-9a-z]+$/.test(params.selector ?? ''))
                throw new Error('Invalid 1Password fill');
            const target = { selector: params.selector, fill: params.fill };
            let dispatched = false;
            try {
                return await withDebugger(tab, async (send) => {
                    const before = await onPage(tab, 'typeFocus', { ...target, version: params.version }, check);
                    await onPage(tab, 'typeCheck', { ...target, version: params.version }, check);
                    // Invariant: once the write command is attempted, no exception or timeout can authorize another insert.
                    dispatched = true;
                    await send('Input.insertText', { text: params.text });
                    if (!(await onPage(tab, 'typeLanded', { ...target, text: params.text }, check)).landed)
                        throw new Error('Password fill could not be verified');
                    return { ...result, typed: true, ...await afterInput(tab, before, result.url, scope, before.combobox) };
                }, check, true, route);
            }
            catch {
                if (dispatched)
                    return { fillOutcome: 'ambiguous' };
                // A scope change is not a focus failure. Confirm the original field and form in the same document before
                // certifying a safe retry. An expired/disconnected extension cannot send such a certificate.
                try {
                    await onPage(tab, 'describe', { ...target, version: params.version }, check);
                }
                catch {
                    return { fillOutcome: 'target-unavailable' };
                }
                return { fillOutcome: 'not-dispatched' };
            }
        }
        if (action === 'type') {
            if (typeof params.text !== 'string')
                throw new Error('text must be a string');
            if (params.mode !== undefined && params.mode !== 'replace' && params.mode !== 'append')
                throw new Error('mode must be replace or append');
            // Every follow-up runs in the same document the focus was checked in: the field's
            // reference belongs to that frame's element map.
            const frame = frameOf(params);
            const target = { ...await onPage(tab, 'typeFocus', params, check), mode: params.mode, ...frame };
            return trusted(async (send) => {
                try {
                    await onPage(tab, 'typeCheck', { ...target, version: params.version }, check);
                    if (target.appendNeedsEnd) {
                        // Email/number inputs have no DOM selection API. A trusted End key
                        // moves their native caret, then focus/writability is checked again.
                        const end = keyEvent('End');
                        await send('Input.dispatchKeyEvent', { type: 'keyDown', ...end });
                        await send('Input.dispatchKeyEvent', { type: 'keyUp', ...end });
                        await onPage(tab, 'typeCheck', { ...target, version: params.version }, check);
                    }
                    await send('Input.insertText', { text: params.text });
                }
                finally {
                    // Restore layout even when input fails or its deadline has expired.
                    if (target.appendCleanup)
                        await onPage(tab, 'typeCleanup', { ...frame, appendCleanup: target.appendCleanup }, () => { }).catch(() => { });
                }
                return { ...result, typed: true, ...await afterInput(tab, target, result.url, scope, target.combobox, params.frameId) };
            }, true, false).catch(async (error) => {
                // A menu that opens on the typed text can end the session while the insert is in
                // flight. The field then shows whether it landed; text is never inserted twice.
                if (!isForeignFrameError(error) || !(await onPage(tab, 'typeLanded', { ...frame, selector: target.selector, text: target.expectedText ?? params.text }, check)).landed)
                    throw error;
                return { ...result, typed: true, ...await afterInput(tab, target, result.url, scope, target.combobox, params.frameId) };
            });
        }
        if (action === 'press') {
            const event = keyEvent(params.key);
            return trusted(async (send) => {
                // Invariant: keys reach the document that holds the focus. A press aimed inside an
                // embedded document is sent only while the tab's own page has handed it the focus.
                if (params.frameId !== undefined && !(await onPage(tab, 'pressFocus', {}, check)).embedded)
                    throw new Error('That embedded document does not hold the focus; type into it or click inside it first, then press');
                const before = await onPage(tab, 'pressCheck', params, check);
                const caught = background ? await catchNewContexts(tab) : undefined;
                await send('Input.dispatchKeyEvent', { type: 'keyDown', ...event });
                const { text, unmodifiedText, ...up } = event;
                await send('Input.dispatchKeyEvent', { type: 'keyUp', ...up });
                const observed = { ...result, pressed: true, ...await afterInput(tab, before, result.url, scope, false, params.frameId) };
                return caught ? withOpened(observed, await openCaughtContexts(tab, caught)) : observed;
            });
        }
    });
    // In a tab nobody has in front, Chrome may freeze the page with such a frame open, and
    // waking a frozen tab needs the debugger the frame blocks: remove it while the page runs.
    if (route.foreign)
        await queued(tab, async (check) => !(await getTab(tab)).active
            && onPage(tab, 'closeForeignFrames', {}, check)).catch(() => { });
    return route.note && isRecord(value) ? { ...value, note: route.note } : value;
}
