import { isRecord } from '../shared/protocol.js';
import { pageTask } from './content.js';
const sessions = new Map();
// The longest a guarded script, its awaited promise and what it scheduled may run before it is stopped; a script that
// is only waiting on its own judged reads (a loop of search GETs) may go on, while it keeps reading, up to the second.
const GUARD_CEILING_MS = 10000;
const GUARD_READ_CEILING_MS = 20000;
// The longest the page waits, paused, for the broker's answer about one call; no answer refuses it.
const ANSWER_MS = 8000;
// How long the guard waits for the request of a navigation the page asked for.
const NAVIGATION_WAIT_MS = 3000;
const NO_ANSWER = 'SCRIPT_GUARD: Gaddi had no answer for this call in time, so it was not done.';
const UNREADABLE = 'SCRIPT_GUARD: Gaddi could not read what this call would do, so it was not done.';
// SCRIPT-GUARD invariant 9: the page address the broker judged the script on. The script runs only on that page.
export function guardPageOf(params) {
    const page = params.guard?.page;
    if (typeof page !== 'string' || !page)
        throw new Error('guard must name the page the broker judged');
    return page;
}
const OPENED = 'SCRIPT_GUARD: this tab was opened by another page, which a script here could reach and act in out of Gaddi\'s sight, so nothing ran.'
    + ' Use the browser tools, or a script the user approves on its card.';
const MOVED = 'SCRIPT_GUARD: the tab is no longer on the page Gaddi judged this script for (it navigated in between), so nothing ran.'
    + ' Read the page again and retry.';
export function guardOf(params) {
    const id = params.guard?.id;
    if (params.guard === undefined)
        return undefined;
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id))
        throw new Error('guard must name a broker id');
    return id;
}
// The broker's side of the dialogue: answer the previous question (if any), then wait for the next one or the end.
export async function guardNext(params, check) {
    const id = guardOf(params);
    if (!id)
        throw new Error('guard is required');
    let session = sessions.get(id);
    for (let waited = 0; !session && waited < 3000; waited += 20) {
        await new Promise(resolve => setTimeout(resolve, 20));
        check();
        session = sessions.get(id);
    }
    if (!session)
        throw new Error('No guarded script with that id');
    const answer = params.guard?.answer;
    if (isRecord(answer) && typeof answer.seq === 'number') {
        const resolve = session.answers.get(answer.seq);
        session.answers.delete(answer.seq);
        resolve?.({ run: answer.run === true, ...(typeof answer.message === 'string' ? { message: answer.message.slice(0, 600) } : {}) });
    }
    while (!session.queue.length && !session.done) {
        await new Promise(resolve => { session.wake = resolve; setTimeout(resolve, 1000); });
        check();
    }
    return session.queue.shift() ?? { done: true };
}
function ask(session, action) {
    if (session.done)
        return Promise.resolve({ run: false, message: NO_ANSWER });
    const seq = ++session.seq;
    return new Promise(resolve => {
        const timer = setTimeout(() => { session.answers.delete(seq); resolve({ run: false, message: NO_ANSWER }); }, ANSWER_MS);
        session.answers.set(seq, verdict => { clearTimeout(timer); resolve(verdict); });
        session.queue.push({ seq, action });
        session.wake?.();
    });
}
// Runs in the page's own world, serialized: everything it needs is inside it. It wraps the calls a script acts
// with, in this window and in every same-origin frame it can reach, and returns the handle the extension drains and
// removes it with. Each wrapper reads what it needs with natives taken here, before the script runs, so a script
// cannot make the guard see one control or address and the page act on another.
export function pageGuard(nonce, frame = false, ceiling = 0, secret = '') {
    const top = globalThis;
    // Frame mode (SCRIPT-GUARD S3): run by Page.addScriptToEvaluateOnNewDocument in every new document of a frame of the
    // tab while a guarded script runs, before any of that document's own code, so its natives are guarded from its
    // first moment, not from its load event. The top document is guarded by the instance the script runs with.
    if (frame && top === top.top)
        return undefined;
    const O = Object, R = Reflect, P = Proxy, now = Date.now, realSetTimeout = top.setTimeout.bind(top);
    const getter = (proto, key) => {
        for (let at = proto; at; at = O.getPrototypeOf(at)) {
            const get = O.getOwnPropertyDescriptor(at, key)?.get;
            if (get)
                return get;
        }
        throw new TypeError(`no native ${key}`);
    };
    const trustedOf = (win) => { const value = win.TrustedHTML; return typeof value === 'function' ? value : undefined; };
    const natives = {
        target: getter(Event.prototype, 'target'), type: getter(Event.prototype, 'type'), key: getter(KeyboardEvent.prototype, 'key'),
        meta: getter(KeyboardEvent.prototype, 'metaKey'), ctrl: getter(KeyboardEvent.prototype, 'ctrlKey'),
        alt: getter(KeyboardEvent.prototype, 'altKey'), shift: getter(KeyboardEvent.prototype, 'shiftKey'),
        submitter: getter(SubmitEvent.prototype, 'submitter'), nodeType: getter(Node.prototype, 'nodeType'),
        ownerDocument: getter(Node.prototype, 'ownerDocument'), defaultView: getter(Document.prototype, 'defaultView'),
        frameElement: getter(top, 'frameElement'), baseURI: getter(Node.prototype, 'baseURI'),
        activeElement: getter(Document.prototype, 'activeElement'), shadowRoot: getter(Element.prototype, 'shadowRoot'),
        shadowActive: getter(ShadowRoot.prototype, 'activeElement'), body: getter(Document.prototype, 'body'),
        formAction: getter(HTMLFormElement.prototype, 'action'),
        hasAttribute: Element.prototype.hasAttribute, matches: Element.prototype.matches, parentElement: getter(Node.prototype, 'parentElement'),
        shadowHost: getter(ShadowRoot.prototype, 'host'), buttonAction: getter(HTMLButtonElement.prototype, 'formAction'),
        inputAction: getter(HTMLInputElement.prototype, 'formAction'), requestURL: getter(Request.prototype, 'url'),
        requestMethod: getter(Request.prototype, 'method'), socketURL: getter(WebSocket.prototype, 'url'),
        tagName: getter(Element.prototype, 'tagName'), inputType: getter(HTMLInputElement.prototype, 'type'),
        frameWindow: getter(HTMLIFrameElement.prototype, 'contentWindow'), attrName: getter(Attr.prototype, 'name'),
        buttonType: getter(HTMLButtonElement.prototype, 'type'), buttonForm: getter(HTMLButtonElement.prototype, 'form'),
        inputForm: getter(HTMLInputElement.prototype, 'form'), labelControl: getter(HTMLLabelElement.prototype, 'control'),
        URL, href: getter(URL.prototype, 'href'), String, Error, WeakSet, Set, Map, AbortController, AbortSignal,
        trustedToString: trustedOf(top)?.prototype.toString,
    };
    const CLICKS = ['click', 'auxclick', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup'];
    const KEYS = ['keydown', 'keypress', 'keyup'];
    // A change or input event tells the page a choice was made: at a select it is judged as browser_select, at a box or
    // a radio as a click on it; at a text field it is typing, which is not judged.
    const CHANGES = ['change', 'input'];
    const EVENTS = [...CLICKS, ...KEYS, ...CHANGES, 'submit'];
    const restores = [];
    // Keyed on each realm's own HTMLElement.prototype, not on its window: a frame that loads a new document keeps its
    // WindowProxy but gets fresh natives, which are guarded in their turn.
    const guarded = new natives.WeakSet(), judged = new natives.WeakSet();
    let active = true, passing = 0, lingering = false, ended = false;
    // SCRIPT-GUARD C1: every native a call the guard allowed runs through this one named function. On a stack, its frame
    // below the page's own code means the page is answering an action the guard let through (its click handler posting
    // to the cart), so the extension attributes what that code does to the page, as after browser_click.
    function gaddiAllowed(target, self, args) { return R.apply(target, self, args); }
    // SCRIPT-GUARD C2, C3: once the debugger is gone (the user cancelled Chrome's debugging bar, the extension restarted)
    // or the script outran its ceiling, nothing can be asked any more: the guard stays and refuses, without asking,
    // every call whose stack holds the script's own code (its sourceURL marks every frame of it, and of eval and
    // new Function code it made; its timers run through gaddiScriptTimer), until the document unloads. The page's own
    // code runs untouched. A script that hides its frames (a native handed to a page timer) is out of this reach.
    const SCRIPT_MARK = `gaddi-script-${nonce}`, TIMER_MARK = 'gaddiScriptTimer';
    function fromScript() {
        const E = natives.Error;
        let limit, prepare;
        try {
            limit = E.stackTraceLimit;
            prepare = E.prepareStackTrace;
            E.stackTraceLimit = 500;
            E.prepareStackTrace = undefined;
            const stack = natives.String(new E().stack);
            return stack.includes(SCRIPT_MARK) || stack.includes(TIMER_MARK) /* SCRIPT_GUARD_LINGER_TEST_POINT */;
        }
        catch {
            return true;
        }
        finally {
            try {
                E.stackTraceLimit = limit;
                E.prepareStackTrace = prepare;
            }
            catch { /* the page froze them */ }
        }
    }
    const LATE = 'SCRIPT_GUARD: the script was stopped (its time ran out, or Gaddi lost the page), so Gaddi refuses what it still does; nothing was done.';
    // SCRIPT_GUARD_PAUSE: the extension, attached as the debugger, reads `box`, judges, and writes `box.verdict`.
    // Fail closed: without its answer (no debugger, no verdict) the script's call is refused, and the guard lingers.
    function gate(info, node) {
        const box = { info, node, frame: null };
        if (node) {
            try {
                box.frame = R.apply(natives.frameElement, R.apply(natives.defaultView, R.apply(natives.ownerDocument, node, []), []), []);
            }
            catch {
                box.frame = null;
            }
        }
        debugger; // eslint-disable-line no-debugger
        void natives;
        return box.verdict;
    }
    function judge(info, node) {
        if (!active)
            return;
        if (lingering) {
            if (fromScript())
                throw new natives.Error(LATE);
            return;
        }
        const verdict = gate(info, node);
        if (verdict && verdict.run === true)
            return;
        if (!verdict) {
            // No debugger answered: it is gone (C2). From now on only the script's own calls are refused.
            linger();
            if (fromScript())
                throw new natives.Error('SCRIPT_GUARD: Gaddi could not judge this call, so it was not done.' /* SCRIPT_GUARD_FAIL_CLOSED_TEST_POINT */);
            return;
        }
        throw new natives.Error(typeof verdict.message === 'string' ? verdict.message : 'SCRIPT_GUARD: Gaddi could not judge this call, so it was not done.');
    }
    // What lingering stops at once: the script's own timers not yet run, and its requests still open.
    const stopScript = [];
    function linger() {
        if (lingering || ended)
            return;
        lingering = true;
        for (const stop of stopScript) {
            try {
                stop();
            }
            catch { /* gone */ }
        }
    }
    // A click on a label also clicks the control it labels (S4): that control is judged as the click target too, a
    // submit button by its own name and as the submit of its form.
    function labelled(node) {
        if (!node)
            return null;
        try {
            return R.apply(natives.tagName, node, []) === 'LABEL' ? element(R.apply(natives.labelControl, node, [])) : null;
        }
        catch {
            return null;
        }
    }
    const element = (value) => { try {
        return value != null && R.apply(natives.nodeType, value, []) === 1 ? value : null;
    }
    catch {
        return null;
    } };
    // An address resolved as the browser resolves it, against the document's base. The caller converts the argument to
    // a string exactly once (undefined is "undefined", as the browser reads it) and hands that string to the native.
    function resolve(text, win) {
        try {
            return R.apply(natives.href, new natives.URL(text, R.apply(natives.baseURI, win.document, [])), []);
        }
        catch {
            return text;
        }
    }
    function deepActive(doc) {
        let el = R.apply(natives.activeElement, doc, []);
        for (let depth = 0; el && depth < 50; depth++) {
            const root = R.apply(natives.shadowRoot, el, []);
            const inner = root ? R.apply(natives.shadowActive, root, []) : null;
            if (!inner)
                break;
            el = inner;
        }
        return el || R.apply(natives.body, doc, []);
    }
    function submitURL(form, submitter) {
        if (submitter && R.apply(natives.hasAttribute, submitter, ['formaction'])) {
            try {
                return R.apply(submitter.tagName === 'INPUT' ? natives.inputAction : natives.buttonAction, submitter, []);
            }
            catch { /* the form's own */ }
        }
        return R.apply(natives.formAction, form, []);
    }
    // A click on a submit button also submits its form: it is judged as that submit too (its button and its action
    // address), so a form that posts into another tab (target=_blank), which this tab's network never sees, is judged.
    function judgeSubmits(node, via) {
        if (!node || !active)
            return;
        let form = null;
        try {
            const tag = R.apply(natives.tagName, node, []);
            if (tag === 'BUTTON' && R.apply(natives.buttonType, node, []) === 'submit')
                form = R.apply(natives.buttonForm, node, []);
            else if (tag === 'INPUT' && ['submit', 'image'].includes(R.apply(natives.inputType, node, [])))
                form = R.apply(natives.inputForm, node, []);
        }
        catch {
            form = null;
        }
        if (form /* SCRIPT_GUARD_SUBMITS_TEST_POINT */)
            judge({ action: 'submit', via: `${via}:submits`, submitter: true, url: submitURL(form, node) }, node);
    }
    // Returns whether the broker judged the event (and allowed it: a refusal throws). An event nothing judged, such as
    // a click aimed at the window, is not an allowed action.
    function judgeEvent(target, event, type, via, win) {
        const node = element(target);
        if (CLICKS.includes(type)) {
            if (!node)
                return false;
            judge({ action: 'click', via: `${via}:${type}` }, node);
            if (type === 'click') {
                judgeSubmits(node, via);
                const control = labelled(node) /* SCRIPT_GUARD_LABEL_TEST_POINT */;
                if (control) {
                    judge({ action: 'click', via: `${via}:label` }, control);
                    judgeSubmits(control, `${via}:label`);
                }
            }
            return true;
        }
        if (CHANGES.includes(type)) {
            if (!node)
                return false;
            let tag = '', kind = '';
            try {
                tag = R.apply(natives.tagName, node, []);
                kind = tag === 'INPUT' ? R.apply(natives.inputType, node, []) : '';
            }
            catch {
                tag = '';
            }
            if (tag === 'SELECT') {
                judge({ action: 'select', via: `${via}:${type}` }, node);
                return true;
            }
            if (kind === 'checkbox' || kind === 'radio') {
                judge({ action: 'click', via: `${via}:${type}` }, node);
                return true;
            }
            return false;
        }
        if (type === 'submit') {
            const form = node && node.tagName === 'FORM' ? node : null;
            if (!form)
                return false;
            let submitter = null;
            try {
                submitter = element(R.apply(natives.submitter, event, []));
            }
            catch {
                submitter = null;
            }
            judge({ action: 'submit', via: `${via}:submit`, submitter: !!submitter, url: submitURL(form, submitter) }, submitter || form);
            return true;
        }
        let key = '', meta = false, ctrl = false, alt = false, shift = false;
        try {
            key = R.apply(natives.key, event, []);
            meta = R.apply(natives.meta, event, []);
            ctrl = R.apply(natives.ctrl, event, []);
            alt = R.apply(natives.alt, event, []);
            shift = R.apply(natives.shift, event, []);
        }
        catch {
            key = '';
        }
        const name = key === ' ' ? 'Space' : key || 'Unidentified';
        const chord = `${meta ? 'Meta+' : ''}${ctrl ? 'Control+' : ''}${alt ? 'Alt+' : ''}${shift ? 'Shift+' : ''}${name}`;
        // A key event aimed at something that is not in the page (an event bus) presses no key: it is the script's own
        // event, and what the page does in answer is judged where it acts. One aimed at a text node or a shadow root reaches
        // the listeners around it, so it is judged at the element that holds it.
        let aimed = node ?? (target === win || target === win.document ? deepActive(win.document) : null);
        if (!aimed) {
            try {
                aimed = element(R.apply(natives.parentElement, target, []));
            }
            catch {
                aimed = null;
            }
            if (!aimed)
                try {
                    aimed = element(R.apply(natives.shadowHost, target, []));
                }
                catch {
                    aimed = null;
                }
        }
        if (!aimed)
            return false; /* SCRIPT_GUARD_KEY_BUS_TEST_POINT */
        judge({ action: 'key', via: `${via}:${type}`, key: chord }, aimed);
        return true;
    }
    // What the browser tools themselves cause ungated when they type into or focus a field: an input or change event at
    // a text field, and the focus events. The page's answer to these is the page's, as after browser_type.
    const FOCUS = ['focus', 'blur', 'focusin', 'focusout'];
    function typedInto(target, type) {
        const node = element(target);
        if (!node)
            return false;
        if (FOCUS.includes(type))
            return true;
        if (!CHANGES.includes(type))
            return false;
        let tag = '', kind = '';
        try {
            tag = R.apply(natives.tagName, node, []);
            kind = tag === 'INPUT' ? R.apply(natives.inputType, node, []) : '';
            // Only a field a person could type into: not a hidden one, nor one the page has made read-only or disabled.
            if (R.apply(natives.hasAttribute, node, ['readonly']) || R.apply(natives.matches, node, [':disabled']))
                return false; /* SCRIPT_GUARD_TYPED_STATE_TEST_POINT */
        }
        catch {
            return false;
        }
        return tag === 'TEXTAREA' || tag === 'INPUT' && !['checkbox', 'radio', 'submit', 'button', 'image', 'reset', 'file', 'hidden', 'password' /* SCRIPT_GUARD_TYPED_KINDS_TEST_POINT */].includes(kind);
    }
    function wrap(owner, key, apply) {
        const desc = O.getOwnPropertyDescriptor(owner, key);
        if (!desc || typeof desc.value !== 'function')
            return;
        // A Proxy keeps the native's name and length (its toString reads `function () { [native code] }`, without the name).
        const wrapped = new P(desc.value, { apply });
        O.defineProperty(owner, key, { ...desc, value: wrapped });
        restores.push(() => { if (O.getOwnPropertyDescriptor(owner, key)?.value === wrapped)
            O.defineProperty(owner, key, desc); });
    }
    function wrapGetter(owner, key, after) {
        const desc = O.getOwnPropertyDescriptor(owner, key);
        if (!desc || typeof desc.get !== 'function')
            return;
        const get = new P(desc.get, { apply(target, self, args) { const value = R.apply(target, self, args); if (active)
                after(value); return value; } });
        O.defineProperty(owner, key, { ...desc, get });
        restores.push(() => { if (O.getOwnPropertyDescriptor(owner, key)?.get === get)
            O.defineProperty(owner, key, desc); });
    }
    function wrapSetter(owner, key, before) {
        const desc = O.getOwnPropertyDescriptor(owner, key);
        if (!desc || typeof desc.set !== 'function')
            return;
        const set = new P(desc.set, { apply(target, self, args) { return R.apply(target, self, active ? [before(self, args[0])] : args); } });
        O.defineProperty(owner, key, { ...desc, set });
        restores.push(() => { if (O.getOwnPropertyDescriptor(owner, key)?.set === set)
            O.defineProperty(owner, key, desc); });
    }
    function wrapConstruct(owner, key, construct) {
        const desc = O.getOwnPropertyDescriptor(owner, key);
        if (!desc || typeof desc.value !== 'function')
            return;
        const wrapped = new P(desc.value, { construct });
        O.defineProperty(owner, key, { ...desc, value: wrapped });
        restores.push(() => { if (O.getOwnPropertyDescriptor(owner, key)?.value === wrapped)
            O.defineProperty(owner, key, desc); });
    }
    // SCRIPT-GUARD invariant 12: markup with an event-handler attribute, a script element or a srcdoc frame runs later as
    // the page's own code, which the guard cannot tie to the script; a script may not write it. Only a string that
    // could hold one stops at the guard (the page's own markup almost never does), and is judged as the script's or the page's.
    const RUNS_AS_CODE = /<\s*script\b|[\s"'\/]on[a-z]+\s*=|\bsrcdoc\s*=/i;
    function markupText(value, win) {
        // A TrustedHTML is passed on as it is (a page that enforces Trusted Types needs it); its text is read with the native.
        const Trusted = trustedOf(win);
        if (natives.trustedToString && Trusted && value instanceof Trusted)
            return { text: R.apply(natives.trustedToString, value, []), pass: value };
        // null is passed on as it is: innerHTML and outerHTML read it as '' and the rest as "null", as without the guard.
        if (value === null || typeof value === 'string')
            return { text: value ?? '', pass: value };
        const text = natives.String(value);
        return { text, pass: text };
    }
    function guardWindow(win) {
        const realm = win.HTMLElement.prototype;
        if (guarded.has(realm))
            return;
        guarded.add(realm);
        wrap(win.HTMLElement.prototype, 'click', (target, self, args) => {
            judge({ action: 'click', via: 'click' }, element(self));
            judgeSubmits(element(self), 'click');
            const control = active ? labelled(element(self)) /* SCRIPT_GUARD_LABEL_TEST_POINT */ : null;
            if (control) {
                judge({ action: 'click', via: 'click:label' }, control);
                judgeSubmits(control, 'click:label');
            }
            passing++;
            try {
                return gaddiAllowed(target, self, args);
            }
            finally {
                passing--;
            }
        });
        wrap(win.HTMLFormElement.prototype, 'submit', (target, self, args) => {
            if (active)
                judge({ action: 'submit', via: 'submit', submitter: false, url: submitURL(self, null) }, element(self));
            return R.apply(target, self, args);
        });
        wrap(win.HTMLFormElement.prototype, 'requestSubmit', (target, self, args) => {
            const submitter = element(args[0]);
            if (active)
                judge({ action: 'submit', via: 'requestSubmit', submitter: !!submitter, url: submitURL(self, submitter) }, submitter || element(self));
            passing++;
            try {
                return gaddiAllowed(target, self, args);
            }
            finally {
                passing--;
            }
        });
        wrap(win.EventTarget.prototype, 'dispatchEvent', (target, self, args) => {
            const event = args[0];
            let type = '';
            try {
                type = R.apply(natives.type, event, []);
            }
            catch {
                type = '';
            }
            let allowed = false;
            if (active && EVENTS.includes(type)) {
                allowed = judgeEvent(self, event, type, 'dispatchEvent', win);
                judged.add(event);
            }
            // Invariant (C1): only an action the broker judged and allowed, or one the tools cause ungated, is "an allowed
            // action" whose page-side answer is the page's. Any other dispatch (a custom event, an event-bus emit, a click
            // aimed at the window) stays the script's: what the page's listener sends in answer is judged as the script's.
            if (allowed || typedInto(self, type) /* SCRIPT_GUARD_DISPATCH_TEST_POINT */)
                return gaddiAllowed(target, self, args);
            return R.apply(target, self, args);
        });
        // Focusing a field is something browser_click and browser_type do ungated; the page's answer to it (a search box
        // that loads suggestions on focus) is the page's. Nothing is judged here.
        for (const owner of [win.HTMLElement.prototype, win.SVGElement.prototype])
            for (const key of ['focus', 'blur'])
                wrap(owner, key, (target, self, args) => gaddiAllowed(target, self, args) /* SCRIPT_GUARD_FOCUS_TEST_POINT */);
        // A synthetic event that reached here without passing a wrapper (a function taken from a frame the guard never saw)
        // is judged as it arrives, and stopped before the page's own listeners if refused.
        for (const type of EVENTS) {
            const listener = (event) => {
                if (!active || event.isTrusted || passing > 0 || judged.has(event))
                    return;
                judged.add(event);
                try {
                    judgeEvent(R.apply(natives.target, event, []), event, type, 'event', win);
                }
                catch {
                    event.preventDefault();
                    event.stopImmediatePropagation();
                }
            };
            win.addEventListener(type, listener, true);
            restores.push(() => win.removeEventListener(type, listener, true));
        }
        // SCRIPT-GUARD invariant 8: window.open (and document.open with a window's three arguments) is refused by the
        // broker whatever the address, so the script never holds a window the guard does not watch. No address (a blank
        // popup the script could point anywhere afterwards) is judged as about:blank.
        const open = (target, self, args) => {
            if (active) {
                const given = args[0], blank = given === undefined || given === null || given === '';
                const url = blank ? 'about:blank' : resolve(natives.String(given), win);
                if (!blank)
                    args = [url, ...args.slice(1)];
                judge({ action: 'open', via: 'open', url }, null);
            }
            return R.apply(target, self, args);
        };
        // XHR and beacons: each argument the guard reads is converted once, and that string is what the native gets, so
        // the guard and Chrome see one method and one address (F1, F2). An empty address is the document's own, as the
        // browser resolves it. Too few arguments: the native throws, as it would.
        const request = (via, index) => (target, self, args) => {
            if (active && args.length > index) {
                args = [...args];
                const method = via === 'xhr' ? natives.String(args[0]) : 'POST';
                if (via === 'xhr')
                    args[0] = method;
                const url = resolve(natives.String(args[index]), win);
                args[index] = url;
                judge({ action: 'request', via, url, method }, null);
            }
            return R.apply(target, self, args);
        };
        // fetch: the request is built once with this realm's own Request, as fetch itself would build it from the same
        // arguments; its method and address are read through the native getters, and that Request object is what the
        // native fetch sends. Chrome's record of a fetch shows the wrapper, not the script, so the network half does not
        // check it again: what is read here is what goes out.
        const NativeRequest = win.Request, NativePromise = win.Promise, reject = win.Promise.reject;
        wrap(win, 'fetch', (target, self, args) => {
            if (!active)
                return R.apply(target, self, args);
            let built;
            try {
                built = R.construct(NativeRequest, args.slice(0, 2));
            }
            catch (error) {
                return R.apply(reject, NativePromise, [error]);
            }
            judge({ action: 'request', via: 'fetch', url: R.apply(natives.requestURL, built, []), method: R.apply(natives.requestMethod, built, []) }, null);
            return R.apply(target, self, [built]);
        });
        wrap(win, 'open', open);
        // C6: going back or forward in the tab's history is a navigation (one Chrome may serve from its back-forward cache,
        // with no request at all): it is judged as a goto to the entry it would reach, which the extension reads from the
        // tab's own history.
        for (const key of ['back', 'forward', 'go'])
            wrap(win.History.prototype, key, (target, self, args) => {
                const delta = key === 'back' ? -1 : key === 'forward' ? 1 : Math.trunc(Number(args[0]) || 0);
                if (active && delta /* SCRIPT_GUARD_HISTORY_TEST_POINT */)
                    judge({ action: 'history', via: `history.${key}`, delta }, null);
                return R.apply(target, self, args);
            });
        wrap(win.Document.prototype, 'open', (target, self, args) => args.length >= 3 ? open(target, self, args) : R.apply(target, self, args));
        wrap(win.XMLHttpRequest.prototype, 'open', request('xhr', 1));
        wrap(win.Navigator.prototype, 'sendBeacon', request('beacon', 0));
        // Opening a WebSocket is its handshake, judged as a read of its address (S4): a deny-rule host or a held address is
        // never reached. The address is converted once and resolved, and that is what the native gets.
        wrapConstruct(win, 'WebSocket', (target, args, newTarget) => {
            if (active && args.length) {
                args = [...args];
                const url = resolve(natives.String(args[0]), win).replace(/^http(s?):/i, 'ws$1:');
                args[0] = url;
                judge({ action: 'request', via: 'websocket-open', url, method: 'GET' }, null);
            }
            return R.construct(target, args, newTarget);
        });
        // SCRIPT-GUARD invariant 11: a worker of any kind is refused (F5).
        const worker = (via) => (args) => {
            if (!active)
                return args;
            const url = args.length ? resolve(natives.String(args[0]), win) : '';
            judge({ action: 'worker', via, url }, null);
            return args.length ? [url, ...args.slice(1)] : args;
        };
        for (const key of ['Worker', 'SharedWorker']) {
            const judged = worker(key);
            wrapConstruct(win, key, (target, args, newTarget) => R.construct(target, judged(args), newTarget));
        }
        if (win.ServiceWorkerContainer) {
            const judged = worker('serviceWorker.register');
            wrap(win.ServiceWorkerContainer.prototype, 'register', (target, self, args) => R.apply(target, self, judged(args)));
        }
        // Invariant 12: the markup sinks and `on…` attributes.
        const markup = (via, value, node) => {
            const { text, pass } = markupText(value, win);
            if (RUNS_AS_CODE.test(text) /* SCRIPT_GUARD_MARKUP_TEST_POINT */)
                judge({ action: 'markup', via }, element(node));
            return pass;
        };
        for (const [owner, key] of [[win.Element.prototype, 'innerHTML'], [win.Element.prototype, 'outerHTML'], [win.ShadowRoot.prototype, 'innerHTML'],
            [win.HTMLIFrameElement.prototype, 'srcdoc']])
            wrapSetter(owner, key, (self, value) => key === 'srcdoc' ? (judge({ action: 'markup', via: 'srcdoc' }, element(self)), value) : markup(key, value, self));
        wrap(win.Element.prototype, 'insertAdjacentHTML', (target, self, args) => R.apply(target, self, active && args.length > 1 ? [args[0], markup('insertAdjacentHTML', args[1], self), ...args.slice(2)] : args));
        for (const [owner, key] of [[win.Element.prototype, 'setHTMLUnsafe'], [win.ShadowRoot.prototype, 'setHTMLUnsafe'],
            [win.Range.prototype, 'createContextualFragment'], [win.DOMParser.prototype, 'parseFromString'], [win.Document, 'parseHTMLUnsafe']])
            wrap(owner, key, (target, self, args) => R.apply(target, self, active && args.length ? [markup(key, args[0], self), ...args.slice(1)] : args));
        for (const key of ['write', 'writeln'])
            wrap(win.Document.prototype, key, (target, self, args) => R.apply(target, self, active ? args.map(arg => markup(`document.${key}`, arg, null)) : args));
        const attribute = (via, name, self) => {
            if (!active)
                return name;
            const text = natives.String(name);
            if (/^\s*(?:on|srcdoc$)/i.test(text))
                judge({ action: 'markup', via: `${via}:${text.slice(0, 40)}` }, element(self));
            return text;
        };
        wrap(win.Element.prototype, 'setAttribute', (target, self, args) => R.apply(target, self, args.length ? [attribute('setAttribute', args[0], self), ...args.slice(1)] : args));
        wrap(win.Element.prototype, 'setAttributeNS', (target, self, args) => R.apply(target, self, args.length > 1 ? [args[0], attribute('setAttributeNS', args[1], self), ...args.slice(2)] : args));
        for (const key of ['setAttributeNode', 'setAttributeNodeNS'])
            wrap(win.Element.prototype, key, (target, self, args) => {
                if (active) {
                    let name = '';
                    try {
                        name = R.apply(natives.attrName, args[0], []);
                    }
                    catch {
                        name = '';
                    }
                    attribute(key, name, self);
                }
                return R.apply(target, self, args);
            });
        wrapSetter(win.Attr.prototype, 'value', (self, value) => {
            let name = '';
            try {
                name = R.apply(natives.attrName, self, []);
            }
            catch {
                name = '';
            }
            attribute('Attr.value', name, null);
            return value;
        });
        // A WebSocket's messages never pass Chrome's request interception: each one the script sends is judged here.
        wrap(win.WebSocket.prototype, 'send', (target, self, args) => {
            if (active) {
                let url = '';
                try {
                    url = R.apply(natives.socketURL, self, []);
                }
                catch {
                    url = '';
                }
                judge({ action: 'request', via: 'websocket', url, method: 'WEBSOCKET' }, null);
            }
            return R.apply(target, self, args);
        });
        // Frames: the ones already here, and any the script reaches later through its element.
        const into = (value) => { try {
            if (value)
                guardWindow(value);
        }
        catch { /* another site's document */ } };
        wrapGetter(win.HTMLIFrameElement.prototype, 'contentWindow', value => { try {
            into(value?.HTMLElement && value);
        }
        catch { /* cross-origin */ } });
        wrapGetter(win.HTMLIFrameElement.prototype, 'contentDocument', value => { if (value)
            into(R.apply(natives.defaultView, value, [])); });
        for (let index = 0; index < win.frames.length; index++) {
            try {
                const child = win.frames[index];
                into(child.HTMLElement && child);
            }
            catch { /* cross-origin */ }
        }
        // A frame that loads a new document while the script runs gets fresh natives: they are guarded as it loads, before
        // the load listeners the script set on it (this listener is on the way down to the frame's element).
        const reloaded = (event) => {
            if (!active)
                return;
            try {
                const frame = element(R.apply(natives.target, event, []));
                if (frame && ['IFRAME', 'FRAME'].includes(R.apply(natives.tagName, frame, [])))
                    into(R.apply(natives.frameWindow, frame, []));
            }
            catch { /* another site's document */ }
        };
        // (A load event never reaches the window, so the listener is on the document.)
        const doc = win.document;
        doc.addEventListener('load', reloaded, true);
        restores.push(() => doc.removeEventListener('load', reloaded, true));
    }
    // A frame's guard is removed when the top guard is torn down (which calls it with the run's secret, unknown to the
    // page), or lingers when the top one does (C3). Should the extension never reach it again (C2), it lingers by itself
    // two seconds after the ceiling, and from the first call no debugger answers: the script's own calls stay refused,
    // the frame's own code runs.
    const frameTeardown = `__gaddiGuardFrame_${nonce}`;
    if (frame) {
        guardWindow(top);
        const remove = (key, mode) => {
            if (key !== secret || ended)
                return false;
            if (mode === 'linger') {
                linger();
                return true;
            }
            ended = true;
            active = false;
            for (const restore of restores.splice(0).reverse()) {
                try {
                    restore();
                }
                catch { /* the document went away */ }
            }
            delete top[frameTeardown];
            return true;
        };
        O.defineProperty(top, frameTeardown, { value: remove, configurable: true, enumerable: false, writable: false });
        realSetTimeout(() => remove(secret, 'linger'), ceiling);
        return undefined;
    }
    // Every frame guard below this window, in same-origin frames at any depth.
    const removeFrameGuards = (win, depth = 0, mode) => {
        if (depth > 20)
            return;
        for (let index = 0; index < win.frames.length; index++) {
            try {
                const child = win.frames[index];
                const remove = O.getOwnPropertyDescriptor(child, frameTeardown)?.value;
                if (typeof remove === 'function')
                    remove(secret, mode);
                removeFrameGuards(child, depth + 1, mode);
            }
            catch { /* another site's frame */ }
        }
    };
    // Timers and requests the script itself starts are its own: they are waited for (up to the ceiling) and what is
    // still pending when the guard ends is cancelled, so an action cannot be put off until the guard is gone.
    const timers = new natives.Map();
    const requests = new natives.Set();
    let lastSettled = 0;
    const scope = O.create(null);
    const timer = (set, clear, repeats) => {
        const real = top[set].bind(top), cancel = top[clear].bind(top);
        scope[set] = (callback, delay, ...rest) => {
            if (typeof callback !== 'function')
                throw new TypeError('SCRIPT_GUARD: pass a function, not a string, to ' + set);
            // Named, so that a lingering guard knows what runs from here as the script's (TIMER_MARK).
            const id = real(function gaddiScriptTimer(...args) {
                if (!repeats)
                    timers.delete(id);
                return R.apply(callback, this, args);
            }, ...(set === 'requestAnimationFrame' ? [] : [delay, ...rest]));
            timers.set(id, { due: repeats ? Infinity : now() + (set === 'setTimeout' ? Math.max(0, Number(delay) || 0) : 0), clear: cancel });
            return id;
        };
        scope[clear] = (id) => { timers.delete(id); cancel(id); };
    };
    timer('setTimeout', 'clearTimeout', false);
    timer('setInterval', 'clearInterval', true);
    timer('requestAnimationFrame', 'cancelAnimationFrame', false);
    timer('requestIdleCallback', 'cancelIdleCallback', false);
    scope.fetch = (input, init) => {
        const controller = new natives.AbortController();
        const own = [init?.signal, input instanceof Request ? input.signal : undefined].filter((s) => !!s);
        const signal = own.length ? natives.AbortSignal.any([...own, controller.signal]) : controller.signal;
        const done = () => { requests.delete(controller); lastSettled = now(); };
        requests.add(controller);
        let response;
        try {
            response = top.fetch(input, { ...init, signal });
        }
        catch (error) {
            done();
            throw error;
        }
        response.then(done, done);
        return response;
    };
    const scopeName = `__gaddiGuard_${nonce}`;
    O.defineProperty(top, scopeName, { value: scope, configurable: true, enumerable: false, writable: false });
    // The page the guard was installed on (Location's href cannot be redefined by the page).
    const page = top.location.href;
    restores.push(() => { delete top[scopeName]; });
    const stopOwn = () => {
        for (const [id, entry] of timers)
            entry.clear(id);
        timers.clear();
        for (const controller of requests)
            controller.abort();
        requests.clear();
    };
    stopScript.push(stopOwn, () => removeFrameGuards(top, 0, 'linger'));
    guardWindow(top);
    // C2: should the extension never tear this guard down (the debugger went away mid-run), it lingers by itself two
    // seconds after the ceiling, with a timer the page cannot reach: the script's late calls stay refused, the page's run.
    if (ceiling > 0)
        realSetTimeout(() => linger(), ceiling) /* SCRIPT_GUARD_SELF_LINGER_TEST_POINT */;
    return {
        page,
        // How many of the script's own fetches are still open (the extension lets a script that only waits on its own
        // judged reads go on past the first ceiling, up to the second).
        reading() { return requests.size; },
        // C3: the script outran its ceiling and is still running: the guard stays, refusing what the script still does.
        linger() { linger(); return true; },
        // Resolves once the script's own timers due before the ceiling have fired and its requests have settled (and
        // 100 ms have passed since the last, for what follows a response), or at the ceiling.
        drain(ms) {
            const end = now() + ms;
            return new Promise(resolve => {
                const tick = () => {
                    const busy = [...timers.values()].some(t => t.due <= end) || requests.size > 0 || now() - lastSettled < 100;
                    if (!busy || now() >= end)
                        realSetTimeout(resolve, 0);
                    else
                        realSetTimeout(tick, 10);
                };
                tick();
            });
        },
        // SCRIPT-GUARD invariant 3: the page is left as it was found. Every wrapper, listener and the scope are removed
        // (a wrapper the page itself wrapped since stays inside the page's, inert: it passes every call through), what
        // the script scheduled and did not run is cancelled, and requests it started and that are still open are aborted.
        teardown() {
            // A guard that already lingers stays: the script it guards may still be running.
            if (lingering)
                return false;
            ended = true;
            active = false;
            for (const restore of restores.splice(0).reverse()) {
                try {
                    restore();
                }
                catch { /* a frame that went away */ }
            }
            // After this instance's own wrappers (one it put around a frame guard's is gone first, so that one restores the native).
            removeFrameGuards(top);
            stopOwn();
            return true;
        },
    };
}
// The guard's facts about one element: the same pageTask('describe') browser_click reads, run in an isolated world of
// the element's own document while the page is paused, so the page's own code cannot change what it reports.
// For a select, the option it now shows is read in the isolated world too, and described as browser_select's is.
const DESCRIBE = (select) => `function () {
  const task = globalThis.__gaddiGuardTask;
  task('typeCleanup', {});
  const state = globalThis.__gaddiElements;
  const ref = state.prefix + 'g' + (++state.next).toString(36);
  state.nodes.set(ref, this);
  return task('describe', { selector: ref, denySelectors: []${select ? ", value: this.tagName === 'SELECT' ? this.value : undefined" : ''} });
}`;
const TARGET_FIELDS = ['name', 'tag', 'role', 'href', 'choice', 'controls', 'committed', 'submitName', 'keyChoices', 'spaceName',
    'enterCommits', 'spaceCommits', 'composer', 'frameUrl'];
export async function guardedEvaluate(tab, send, expression, id, page, check, end) {
    const session = { seq: 0, done: false, queue: [], answers: new Map() };
    sessions.set(id, session);
    const random = () => [...crypto.getRandomValues(new Uint8Array(12))].map(n => n.toString(16).padStart(2, '0')).join('');
    const nonce = random(), secret = random();
    const guardURL = `gaddi-guard-${nonce}`, scriptURL = `gaddi-script-${nonce}`;
    const guardScripts = new Set(), ownScripts = new Set();
    const initiators = new Map(), worlds = new Map();
    const pendingRequests = new Map();
    const verdicts = new Map();
    // S2: no pass. With Runtime enabled for the run, Chrome records the whole stack under a fetch's or beacon's
    // initiator, the guard's wrapper and then the code that called it, so the page's own request is known as the page's
    // at the network by its own frames, and nothing the page leaves behind can be spent by the script. (Without Runtime,
    // Chrome records only the wrapper's frame, which earlier versions answered with one-shot passes.)
    let topFrame = '', currentTop = '', paused, lastRequest = Date.now();
    // The navigations the page asked for whose request has not reached the network yet, by frame (Chrome says one was
    // asked for before its request exists), and the last document request seen per frame (the two can arrive either way
    // round). `flying`: the script's document requests let through and not answered yet, whose redirects are still to come.
    const asked = new Map();
    const lastDocument = new Map();
    const flying = new Map();
    // The requests waiting on a verdict that are navigations, and whether the tab has left the script's document: once it
    // has, nothing of the script is left in the tab, and the new page loads as after browser_goto.
    const pendingDocuments = new Set();
    let gone = false;
    // What the script's judged calls came to (for the ceiling's message), and when it last read from the network.
    let allowedCalls = 0, refusedCalls = 0, lastOwnRead = 0;
    const ownReads = new Set();
    // Whose call this is (C1): the whole synchronous stack is read, from the call down. A frame of the script (or of
    // code it created by eval or new Function) means the call is the script's, even under the page's own code (a page
    // library the script called: `$('#delete').click()`, `$.post(...)`, `app.api.post(...)`), unless a guard wrapper
    // that let an action through (gaddiAllowed: a click, requestSubmit or dispatchEvent the broker allowed) comes first
    // below the page's own code: then the page is answering an allowed action, as after browser_click, and it is the
    // page's. The stack that scheduled the call (a native the page or the script scheduled) is read the same way, only
    // when the synchronous stack holds no code but the guard's. Anything else is the page's own and runs untouched.
    const ours = (scriptId) => ownScripts.has(scriptId) /* SCRIPT_GUARD_OWNER_TEST_POINT */;
    const ownerOf = (frames) => {
        let page = false;
        for (const frame of frames) {
            if (guardScripts.has(frame.scriptId)) {
                if (page && frame.functionName === 'gaddiAllowed')
                    return 'page';
                continue;
            }
            if (ours(frame.scriptId))
                return 'script';
            page = true; /* SCRIPT_GUARD_WHOLE_STACK_TEST_POINT */
        }
        return page ? 'page' : undefined;
    };
    const owned = (frames, parents) => {
        const own = ownerOf(frames);
        if (own)
            return own === 'script';
        for (let trace = parents; trace; trace = trace.parent) {
            const parent = ownerOf(trace.callFrames);
            if (parent)
                return parent === 'script';
        }
        return false;
    };
    const verdictFor = (action) => {
        const key = JSON.stringify(action);
        if (!verdicts.has(key))
            verdicts.set(key, ask(session, action));
        return verdicts.get(key);
    };
    async function world(frameId) {
        if (!worlds.has(frameId)) {
            const { executionContextId } = await send('Page.createIsolatedWorld', { frameId, worldName: `gaddi-guard-${nonce}` });
            await send('Runtime.evaluate', { contextId: executionContextId, expression: `globalThis.__gaddiGuardTask = (${pageTask.toString()})` });
            worlds.set(frameId, executionContextId);
        }
        return worlds.get(frameId);
    }
    // F3: the top document's address right now, from Chrome's own frame tree (its address and fragment as the document
    // has them now, a pushState or a new hash included; no page code is run or consulted, and none can change it). The
    // broker refuses any action whose address is not the one it judged the script for. Unreadable is ''.
    // At the network the frame tree cannot be asked (Chrome holds commands to the page while a navigation is pending),
    // so the network half uses the address Chrome last reported for the top document: where the guard was installed,
    // then each same-document navigation (pushState, replaceState, a new hash), in the order Chrome sent them.
    async function topAddress() {
        try {
            const { frameTree: { frame } } = await send('Page.getFrameTree');
            return currentTop = `${frame.url}${frame.urlFragment ?? ''}` /* SCRIPT_GUARD_AT_TEST_POINT */;
        }
        catch {
            return '';
        }
    }
    async function describe(callFrameId, select = false) {
        const node = await send('Debugger.evaluateOnCallFrame', { callFrameId, expression: 'box.node' });
        const frame = await send('Debugger.evaluateOnCallFrame', { callFrameId, expression: 'box.frame' });
        if (!node.result.objectId)
            throw new Error('no element');
        const owner = frame.result.objectId ? (await send('DOM.describeNode', { objectId: frame.result.objectId })).node.frameId : topFrame;
        if (!owner)
            throw new Error('no document');
        const { node: { backendNodeId } } = await send('DOM.describeNode', { objectId: node.result.objectId });
        const { object } = await send('DOM.resolveNode', { backendNodeId, executionContextId: await world(owner) });
        const promise = await send('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: DESCRIBE(select) });
        const internal = (await send('Runtime.getProperties', { objectId: promise.result.objectId, ownProperties: true })).internalProperties ?? [];
        const state = internal.find(entry => entry.name === '[[PromiseState]]')?.value?.value;
        const value = internal.find(entry => entry.name === '[[PromiseResult]]')?.value;
        if (state !== 'fulfilled' || !value?.objectId)
            throw new Error('describe did not finish');
        const described = (await send('Runtime.callFunctionOn', { objectId: value.objectId, functionDeclaration: 'function () { return this; }', returnByValue: true })).result.value;
        if (!isRecord(described) || described.__gaddiError)
            throw new Error('describe failed');
        return Object.fromEntries([...TARGET_FIELDS, ...select ? ['chosen'] : []].filter(key => described[key] !== undefined).map(key => [key, described[key]]));
    }
    // The action the broker judges, from what the guard read with its own natives and the element's description.
    async function actionOf(callFrameId, info) {
        const via = String(info.via);
        if (info.action === 'click')
            return { kind: 'click', via, target: await describe(callFrameId) };
        if (info.action === 'key')
            return { kind: 'key', via, key: String(info.key), target: await describe(callFrameId) };
        if (info.action === 'submit')
            return { kind: 'submit', via, submitter: info.submitter === true, url: String(info.url), target: await describe(callFrameId) };
        if (info.action === 'open')
            return { kind: 'navigate', via, url: String(info.url) };
        if (info.action === 'history') {
            // The entry the move would reach; none (nothing to go back to) leaves the page where it is.
            const { currentIndex, entries } = await send('Page.getNavigationHistory');
            const entry = entries[currentIndex + Number(info.delta)];
            return { kind: 'navigate', via, url: entry ? entry.url : currentTop };
        }
        if (info.action === 'select')
            return { kind: 'select', via, target: await describe(callFrameId, true) };
        if (info.action === 'request')
            return { kind: 'request', via, url: String(info.url), method: String(info.method) };
        if (info.action === 'worker')
            return { kind: 'worker', via, url: String(info.url) };
        if (info.action === 'markup')
            return { kind: 'markup', via };
        throw new Error('unknown guarded action');
    }
    async function onPaused(event) {
        const top = event.callFrames[0];
        let verdict = { run: true };
        if (!top || !guardScripts.has(top.location.scriptId) || top.functionName !== 'gate') {
            // The page's own debugger statement: carry on as if nothing were attached.
            await send('Debugger.resume').catch(() => { });
            return;
        }
        paused = top.callFrameId;
        try {
            if (owned(event.callFrames.slice(1).map(frame => ({ scriptId: frame.location.scriptId, functionName: frame.functionName })), event.asyncStackTrace)) {
                const read = await send('Debugger.evaluateOnCallFrame', { callFrameId: top.callFrameId, expression: 'box.info', returnByValue: true, throwOnSideEffect: true });
                if (!isRecord(read.result.value))
                    throw new Error('unreadable');
                const action = { ...await actionOf(top.callFrameId, read.result.value), at: await topAddress() };
                verdict = await verdictFor(action);
                if (verdict.run)
                    allowedCalls++;
                else
                    refusedCalls++;
                if (verdict.run && action.kind === 'request')
                    lastOwnRead = Date.now();
                if (verdict.run && action.kind === 'request')
                    verdicts.set(JSON.stringify({ kind: 'request', via: 'network', url: action.url, method: String(action.method).toUpperCase(), at: action.at }), Promise.resolve(verdict));
            }
        }
        catch {
            verdict = { run: false, message: UNREADABLE };
        }
        try {
            await send('Debugger.evaluateOnCallFrame', { callFrameId: top.callFrameId, expression: `box.verdict = ${JSON.stringify(verdict)}` });
        }
        finally {
            paused = undefined;
            await send('Debugger.resume').catch(() => { });
        }
    }
    // A load the script started (location, a link it clicked, an element it inserted, a request through a function the
    // guard never wrapped) is judged as a goto to that address would be. The page's own loads pass untouched.
    async function onRequest(event) {
        if (gone /* SCRIPT_GUARD_GONE_TEST_POINT */) {
            await send('Fetch.continueRequest', { requestId: event.requestId }).catch(() => { });
            return;
        }
        pendingRequests.set(event.requestId, false); /* SCRIPT_GUARD_LATE_TEST_POINT */
        lastRequest = Date.now();
        // The request answers the navigation that was asked for in its frame; one nothing asked for is remembered once, for
        // the case where Chrome reports the asking after the request.
        if (event.resourceType === 'Document') {
            pendingDocuments.add(event.requestId);
            if (!asked.delete(event.frameId))
                lastDocument.set(event.frameId, { url: event.request.url, at: Date.now() });
        }
        let initiator = event.networkId ? initiators.get(event.networkId) : undefined;
        for (let waited = 0; !initiator && event.networkId && waited < 150; waited += 10) {
            await new Promise(resolve => setTimeout(resolve, 10));
            initiator = initiators.get(event.networkId);
        }
        let run = true;
        const document = event.resourceType === 'Document';
        if (initiator?.stack && owned(initiator.stack.callFrames, initiator.stack.parent)) {
            pendingRequests.set(event.requestId, true);
            // A form's POST is a navigation, judged by its submit; any other request is judged with the method Chrome sends.
            const at = currentTop /* SCRIPT_GUARD_NETWORK_AT_TEST_POINT */;
            run = (await verdictFor(document ? { kind: 'navigate', via: 'network', url: event.request.url, at }
                : { kind: 'request', via: 'network', url: event.request.url, method: event.request.method.toUpperCase(), at })).run;
            if (run && !document && event.networkId) {
                ownReads.add(event.networkId);
                lastOwnRead = Date.now();
            }
        }
        else if (initiator ? !initiator.stack && initiator.type !== 'preflight' /* SCRIPT_GUARD_STACKLESS_TEST_POINT */ : document /* SCRIPT_GUARD_NO_INITIATOR_TEST_POINT */) {
            // (A navigation whose initiator Chrome has not reported in time is treated the same way: judged by its address.)
            // C6: a request Chrome records with no stack at all (a link's ping, a refresh, a back to another document, a
            // stylesheet's image) cannot be tied to the script or the page. While a script runs, one that navigates is judged
            // as a navigation, one that sends is refused, and a read to another origin is judged only against the deny-rule
            // hosts; an ordinary read from the page's own origin (its images, styles, preloads) runs untouched.
            const method = event.request.method.toUpperCase();
            let sameOrigin = false;
            try {
                sameOrigin = new URL(event.request.url).origin === new URL(currentTop).origin;
            }
            catch {
                sameOrigin = false;
            }
            if (document || !['GET', 'HEAD', 'OPTIONS'].includes(method) || !sameOrigin) {
                pendingRequests.set(event.requestId, true);
                const at = currentTop;
                run = (await verdictFor(document ? { kind: 'navigate', via: 'stackless', url: event.request.url, at }
                    : { kind: 'request', via: 'stackless', url: event.request.url, method, at })).run;
            }
        }
        const judged = pendingRequests.get(event.requestId);
        pendingDocuments.delete(event.requestId);
        if (!pendingRequests.delete(event.requestId))
            return;
        lastRequest = Date.now();
        // A navigation of the script's that was let through is followed until it is answered: a redirect is a new request,
        // judged again, and must find the guard still there.
        if (run && judged && document && event.networkId /* SCRIPT_GUARD_FLYING_TEST_POINT */)
            flying.set(event.networkId, event.frameId);
        if (run)
            await send('Fetch.continueRequest', { requestId: event.requestId }).catch(() => { });
        // An aborted navigation leaves the page where it is; a blocked load fails as an ad blocker's would.
        else
            await send('Fetch.failRequest', { requestId: event.requestId, errorReason: event.resourceType === 'Document' ? 'Aborted' : 'BlockedByClient' }).catch(() => { });
    }
    const listener = (source, method, data) => {
        if (source.tabId !== tab || !data)
            return;
        if (method === 'Debugger.scriptParsed') {
            const parsed = data;
            if (parsed.url === guardURL)
                guardScripts.add(parsed.scriptId);
            // A script the guarded script made (eval, new Function) is the script's too.
            else if (parsed.url === scriptURL || parsed.stackTrace?.callFrames.some(frame => ownScripts.has(frame.scriptId)))
                ownScripts.add(parsed.scriptId);
        }
        else if (method === 'Debugger.paused')
            void onPaused(data);
        else if (method === 'Page.frameRequestedNavigation') {
            const want = data;
            // Only a navigation of this tab to a web address makes a request to wait for: not a new tab or a download, not
            // a javascript:, blob: or mailto: link, not a move within the document, and not one whose request already came.
            const seen = lastDocument.get(want.frameId);
            // (A request carries no fragment. A reload or a form sent to the page's own address is a real request.)
            const came = seen !== undefined && seen.url === want.url.split('#')[0] && Date.now() - seen.at < 2000;
            if (came)
                lastDocument.delete(want.frameId);
            const within = want.frameId === topFrame && want.url.includes('#') && want.url.split('#')[0] === currentTop.split('#')[0]
                && (want.reason === 'anchorClick' || want.reason === 'scriptInitiated');
            if (want.disposition === 'currentTab' && /^https?:/i.test(want.url) && !within && !came)
                asked.set(want.frameId, { url: want.url, at: Date.now() });
        }
        else if (method === 'Page.frameDetached') {
            const { frameId } = data;
            asked.delete(frameId);
            for (const [request, frame] of flying)
                if (frame === frameId)
                    flying.delete(request);
        }
        else if (method === 'Page.navigatedWithinDocument') {
            const moved = data;
            // The page's own replaceState is not the navigation that was asked for: only a move to that address answers it.
            if (asked.get(moved.frameId)?.url === moved.url)
                asked.delete(moved.frameId);
            if (moved.frameId === topFrame)
                currentTop = moved.url;
        }
        else if (method === 'Page.frameNavigated') {
            const { frame } = data;
            if (frame.id === topFrame) {
                currentTop = `${frame.url}${frame.urlFragment ?? ''}`;
                // The tab has a new document: the script's is gone, with its frames, timers and requests. What the new page
                // loads is its own (it was reached by a navigation that was judged), so nothing more is waited for or judged.
                gone = true;
                asked.clear();
                flying.clear();
            }
        }
        else if (method === 'Network.responseReceived')
            flying.delete(data.requestId);
        else if (method === 'Runtime.executionContextCreated') {
            // A frame's own world, which may hold a frame guard to remove at the end (one of another origin on this site
            // included, which the top document cannot reach).
            const { context } = data;
            const aux = context.auxData;
            if (aux?.isDefault && aux.frameId !== topFrame)
                frameContexts.add(context.id);
        }
        else if (method === 'Network.requestWillBeSent') {
            const sent = data;
            if (!initiators.has(sent.requestId))
                initiators.set(sent.requestId, sent.initiator);
        }
        else if (method === 'Fetch.requestPaused')
            void onRequest(data);
        else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
            const { requestId } = data;
            flying.delete(requestId);
            if (ownReads.delete(requestId))
                lastOwnRead = Date.now();
        }
    };
    chrome.debugger.onEvent.addListener(listener);
    let handle, newDocument;
    const frameContexts = new Set();
    const started = Date.now();
    const hardCeiling = Math.min(GUARD_READ_CEILING_MS, end - started - 3000);
    const ceiling = Math.min(GUARD_CEILING_MS, hardCeiling);
    let until = started + ceiling;
    // C3: past the first ceiling a script goes on only while it is reading: one of its own judged reads is open, or one
    // settled in the last 1.5 s. It is never let run past the second ceiling, nor past the call's own deadline.
    const reading = async () => {
        if (ownReads.size || Date.now() - lastOwnRead < 1500)
            return true;
        if (!handle)
            return false;
        const open = await send('Runtime.callFunctionOn', { objectId: handle, functionDeclaration: 'function () { return this.reading(); }', returnByValue: true }).catch(() => undefined);
        return typeof open?.result.value === 'number' && open.result.value > 0;
    };
    const atCeiling = async () => {
        for (;;) {
            const left = until - Date.now();
            if (left > 0) {
                await new Promise(resolve => setTimeout(resolve, Math.min(left, 100)));
                continue;
            }
            if (Date.now() < started + hardCeiling && await reading() /* SCRIPT_GUARD_READ_CEILING_TEST_POINT */) {
                until = Math.min(started + hardCeiling, Date.now() + 250);
                continue;
            }
            return 'ceiling';
        }
    };
    const bounded = (work) => Promise.race([work, atCeiling()]);
    let lingered = false, bypassed = false;
    try {
        // A script is never started without the time to judge and remove what it does.
        if (ceiling < 1000)
            throw new Error('SCRIPT_GUARD: too little time is left in this call to run a guarded script; nothing ran');
        topFrame = (await send('Page.getFrameTree')).frameTree.frame.id;
        // F4: a tab another page opened holds that page as `opener`, a window out of the guard's sight (same-origin, the
        // script could press its buttons; any origin, it could send it elsewhere). A guarded script does not run there.
        const opened = await send('Runtime.evaluate', { contextId: await world(topFrame), expression: 'window.opener !== null', returnByValue: true });
        if (opened.result.value !== false /* SCRIPT_GUARD_OPENER_TEST_POINT */)
            throw new Error(OPENED);
        // (Page stays enabled afterwards, as after any goto: other work on this tab relies on its events.)
        await send('Page.enable');
        await topAddress();
        // Runtime also makes Chrome record a request's whole initiator stack (without it, only the top frame): the network
        // half then sees who called a wrapped fetch or beacon and judges the script's again with the method Chrome sends.
        await send('Runtime.enable') /* SCRIPT_GUARD_RUNTIME_TEST_POINT */;
        await send('Debugger.enable');
        await send('Debugger.setAsyncCallStackDepth', { maxDepth: 32 });
        await send('Network.enable');
        // S1: a page a service worker controls sends its requests through the worker, out of this tab's interception; for
        // the run they go straight to the network, where they are judged. Restored when the run ends, on every path.
        await send('Network.setBypassServiceWorker', { bypass: true }) /* SCRIPT_GUARD_BYPASS_SW_TEST_POINT */;
        bypassed = true;
        await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
        // S3: every new document of a frame is guarded before its own code runs, until the end of the run.
        newDocument = (await send('Page.addScriptToEvaluateOnNewDocument', {
            source: `(${pageGuard.toString()})(${JSON.stringify(nonce)}, true, ${hardCeiling + 2000}, ${JSON.stringify(secret)})\n//# sourceURL=${guardURL}` /* SCRIPT_GUARD_NEW_DOCUMENT_TEST_POINT */,
        })).identifier;
        check();
        // C2: the top guard's own fallback, two seconds after the second ceiling (measured from here).
        const installed = await send('Runtime.evaluate', { expression: `(${pageGuard.toString()})(${JSON.stringify(nonce)}, false, ${hardCeiling + 2000}, ${JSON.stringify(secret)})\n//# sourceURL=${guardURL}` });
        if (installed.exceptionDetails || !installed.result.objectId)
            throw new Error('The script guard could not be installed; nothing ran');
        handle = installed.result.objectId;
        // SCRIPT-GUARD invariant 9: the script runs on the page the broker judged, or not at all. Should the tab navigate
        // after this, the script finds no guard scope in the new document and fails before its first statement.
        const at = await send('Runtime.callFunctionOn', { objectId: handle, functionDeclaration: 'function () { return this.page; }', returnByValue: true });
        // The hash included: each action is checked against this same address, hash included (invariant 10).
        if (typeof at.result.value !== 'string' || at.result.value !== page /* SCRIPT_GUARD_PAGE_TEST_POINT */)
            throw new Error(MOVED);
        // The script's own timers and fetch are the guard's (a with scope is the one way to give a script its own
        // globals and keep its completion value); everything else it names is the page's.
        const evaluated = await bounded(send('Runtime.evaluate', { expression: `with (__gaddiGuard_${nonce}) {\n${expression}\n}\n//# sourceURL=${scriptURL}`,
            returnByValue: true, awaitPromise: true, timeout: hardCeiling }));
        if (evaluated === 'ceiling') {
            // C3: the script is still running. The guard stays on this document and refuses, without asking, everything the
            // script still does (its timers are cancelled and its open requests aborted); the page's own code runs.
            lingered = (await send('Runtime.callFunctionOn', { objectId: handle, functionDeclaration: 'function () { return this.linger(); }', returnByValue: true })
                .catch(() => undefined))?.result.value === true /* SCRIPT_GUARD_CEILING_LINGER_TEST_POINT */;
            const seconds = Math.round((Date.now() - started) / 1000);
            throw new Error(`SCRIPT_GUARD: the script was stopped after ${seconds} seconds, still running (a script may run for ${Math.round(ceiling / 1000)} seconds,`
                + ` or up to ${Math.round(hardCeiling / 1000)} while it keeps reading from the network). Before that, ${allowedCalls} of its calls were judged and run`
                + ` and ${refusedCalls} refused; ${lingered ? 'what it still tries on this page is refused until the page is reloaded' : 'Gaddi could not keep guarding the page'}.`
                + ' Split the work into shorter scripts.');
        }
        await bounded(send('Runtime.callFunctionOn', { objectId: handle, functionDeclaration: 'function (ms) { return this.drain(ms); }',
            arguments: [{ value: Math.max(0, until - Date.now()) }], awaitPromise: true })
            // An allowed navigation took the document, and the guard with it: nothing is left to wait for.
            .catch(() => undefined));
        // A navigation the script asked for reaches the network a moment after the script returns: the guard stays until
        // the tab's requests have been quiet for 200 ms and none waits on a verdict, so it is judged, not lost.
        // Aim: a navigation asked for during the run is judged before the guard goes (limits: docs/authorization.md). Chrome
        // says when one is asked for, before its request exists; the guard waits for that request (on a busy machine it can
        // come seconds later) and judges it, and follows one it let through until it is answered or the tab has moved.
        const awaited = () => [...asked.values()].some(want => Date.now() - want.at < NAVIGATION_WAIT_MS) /* SCRIPT_GUARD_ASKED_TEST_POINT */;
        while (!gone && Date.now() < until && (pendingRequests.size || flying.size || Date.now() - lastRequest < 200 || awaited()))
            await new Promise(resolve => setTimeout(resolve, 20));
        // One whose request never came cannot be told the script's from the page's: it is judged by its address, as a
        // navigation Chrome records with no stack is. Allowed, it is left to happen; refused, it is cancelled (which also
        // stops what the page is still loading) and the refusal is reported with the others.
        let stop = false;
        for (const want of [...asked.values()] /* SCRIPT_GUARD_LATE_JUDGE_TEST_POINT */) {
            // (Raced against the ceiling: no answer in time is a refusal.)
            const verdict = await bounded(verdictFor({ kind: 'navigate', via: 'late', url: want.url, at: currentTop }));
            if (verdict === 'ceiling' || !verdict.run) {
                refusedCalls++;
                stop = true;
            }
        }
        // (Raced against the ceiling: a page's "leave this page?" dialog can hold Chrome's answer.)
        if (stop)
            await bounded(send('Page.stopLoading').catch(() => undefined));
        return evaluated;
    }
    finally {
        session.done = true;
        // Nothing stays waiting on an answer that will not come: a pending question is refused.
        for (const resolve of session.answers.values())
            resolve({ run: false, message: NO_ANSWER });
        session.answers.clear();
        if (paused)
            await send('Debugger.evaluateOnCallFrame', { callFrameId: paused, expression: `box.verdict = ${JSON.stringify({ run: false, message: NO_ANSWER })}` }).catch(() => { });
        if (newDocument)
            await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: newDocument }).catch(() => { });
        if (handle && !lingered)
            await send('Runtime.callFunctionOn', { objectId: handle, functionDeclaration: 'function () { return this.teardown(); }' }) /* SCRIPT_GUARD_TEARDOWN_TEST_POINT */.catch(() => { });
        // Then every frame guard the run put into a new document, in each frame's own world.
        for (const contextId of frameContexts)
            await send('Runtime.evaluate', { contextId,
                expression: `(globalThis[${JSON.stringify(`__gaddiGuardFrame_${nonce}`)}] || (() => 0))(${JSON.stringify(secret)}${lingered ? ", 'linger'" : ''})` /* SCRIPT_GUARD_FRAME_TEARDOWN_TEST_POINT */ }).catch(() => { });
        // A request still waiting on its verdict was the script's: it fails. So does a navigation nobody has judged yet
        // (the run ended at its ceiling while Chrome had not said who asked for it). The page's own were already let through.
        const waiting = [...pendingRequests];
        pendingRequests.clear();
        for (const [requestId, script] of waiting) {
            const fail = script || pendingDocuments.has(requestId) && !gone;
            await send(fail ? 'Fetch.failRequest' : 'Fetch.continueRequest', fail ? { requestId, errorReason: pendingDocuments.has(requestId) ? 'Aborted' : 'BlockedByClient' } : { requestId }).catch(() => { });
        }
        await send('Fetch.disable').catch(() => { });
        if (bypassed)
            await send('Network.setBypassServiceWorker', { bypass: false }).catch(() => { });
        await send('Network.disable').catch(() => { });
        await send('Debugger.disable').catch(() => { });
        await send('Runtime.disable').catch(() => { });
        chrome.debugger.onEvent.removeListener(listener);
        session.wake?.();
        setTimeout(() => { if (sessions.get(id) === session)
            sessions.delete(id); }, 30000);
    }
}
