// LEAVE-QUIET: when Gaddi closes, navigates or goes back in a tab, the page must not stop it with Chrome's "Leave site?"
// dialog. That dialog is modal, takes the keyboard from whatever the user is typing in, and waits for a person.
//
// Chrome shows it when, in any frame of the page, the beforeunload event ends cancelled: a listener called
// preventDefault(), set event.returnValue, or the onbeforeunload handler returned a value. Chrome asks every frame,
// cross-origin ones included, and only frames the user (or Gaddi's trusted input) has interacted with may ask.
// chrome.tabs.remove, chrome.tabs.update and the debugger's Page.navigate all run beforeunload; only a discard does not.
//
// The page's listeners live in its MAIN world. The extension's ISOLATED world sees other wrappers of the same window,
// so `window.onbeforeunload = null` set there leaves the page's own handler in place, and no world can list or remove
// a listener added with addEventListener. quietLeave therefore runs in the MAIN world of every frame and, for a short
// while, makes cancelling impossible instead of hunting listeners:
//   - preventDefault and the returnValue setters ignore a beforeunload event (prototype patches, so listeners added
//     before Gaddi, in either phase, are covered);
//   - the onbeforeunload handler still runs, but its return value is dropped (Chrome reads that value natively,
//     past any setter);
//   - a capture listener on window stops the event before every bubble listener and the handler (at the target
//     Chrome runs capture listeners first).
// Every patch is inert once its deadline passes, and restoreLeave puts the page back when it stayed (a same-document
// navigation, a failed one). A page that kept its own copy of preventDefault, in a capture listener added before
// Gaddi's, is the one case left. Before a close, `probe` finds it: a synthetic beforeunload reaches only those early
// capture listeners (Gaddi's stops it there), so if it still ends cancelled the frame is held, and the caller discards
// the tab before Chrome can open a dialog. Goto and back answer such a dialog through the debugger they already hold.
//
// Both functions are serialized by chrome.scripting.executeScript: everything they need lives inside them.
/** MAIN world, every frame: for `ms` milliseconds nothing in this frame (or a same-origin child) can keep the page.
 *  Returns false when `probe` finds a listener that can still keep it. */
export function quietLeave(key, ms, probe = false) {
    let quietAll = true;
    const until = Date.now() + ms, live = () => Date.now() < until;
    const quiet = (win) => {
        try {
            if (Object.prototype.hasOwnProperty.call(win, key))
                return;
            const restores = [];
            const leaving = (event) => live() && event instanceof win.Event && event.type === 'beforeunload';
            // A Proxy keeps the original's name, length and native-code source text.
            const guarded = (original) => new win.Proxy(original, {
                apply: (target, self, args) => leaving(self) ? undefined : Reflect.apply(target, self, args),
            });
            const patchMethod = (proto, name) => {
                const original = proto[name];
                if (typeof original !== 'function')
                    return;
                const patched = guarded(original);
                proto[name] = patched;
                restores.push(() => { if (proto[name] === patched)
                    proto[name] = original; });
            };
            const patchSetter = (proto, name) => {
                const descriptor = proto && Object.getOwnPropertyDescriptor(proto, name);
                if (!proto || !descriptor?.set || !descriptor.configurable)
                    return;
                const set = guarded(descriptor.set);
                Object.defineProperty(proto, name, { ...descriptor, set });
                restores.push(() => {
                    if (Object.getOwnPropertyDescriptor(proto, name)?.set === set)
                        Object.defineProperty(proto, name, descriptor);
                });
            };
            patchMethod(win.Event.prototype, 'preventDefault');
            patchSetter(win.BeforeUnloadEvent?.prototype, 'returnValue');
            patchSetter(win.Event.prototype, 'returnValue');
            const handler = win.onbeforeunload;
            if (typeof handler === 'function') {
                const wrapped = function (event) {
                    const value = Reflect.apply(handler, this, [event]);
                    return live() ? undefined : value;
                };
                win.onbeforeunload = wrapped;
                restores.push(() => { if (win.onbeforeunload === wrapped)
                    win.onbeforeunload = handler; });
            }
            const stop = (event) => { if (live())
                event.stopImmediatePropagation(); };
            win.addEventListener('beforeunload', stop, true);
            restores.push(() => win.removeEventListener('beforeunload', stop, true));
            let restored = false;
            const restore = () => {
                if (restored)
                    return;
                restored = true;
                for (const undo of restores.reverse()) {
                    try {
                        undo();
                    }
                    catch { /* The page changed it since; leave theirs. */ }
                }
                try {
                    delete win[key];
                }
                catch { /* Gone with the page. */ }
            };
            Object.defineProperty(win, key, { value: restore, configurable: true, enumerable: false, writable: false });
            win.setTimeout(restore, ms + 50);
            if (probe) {
                const test = new win.Event('beforeunload', { cancelable: true });
                win.dispatchEvent(test);
                if (test.defaultPrevented)
                    quietAll = false;
            }
        }
        catch { /* A frame that refuses the patch is left as it was; the callers' second layer covers it. */ }
        // Same-origin children (about:blank, srcdoc, same-site frames) may be out of the injection's reach; cover them here.
        try {
            for (let i = 0; i < win.frames.length; i++)
                quiet(win.frames[i]);
        }
        catch { /* Cross-origin: injected on its own. */ }
    };
    quiet(window);
    return quietAll;
}
/** MAIN world, every frame: undo quietLeave in a page that is still there. A new document has nothing to undo. */
export function restoreLeave(key) {
    // Children first: the reverse of quietLeave's order, so a patch is never restored to another patch.
    const undo = (win) => {
        try {
            for (let i = 0; i < win.frames.length; i++)
                undo(win.frames[i]);
        }
        catch { /* Cross-origin: injected on its own. */ }
        try {
            const restore = win[key];
            if (typeof restore === 'function' && Object.prototype.hasOwnProperty.call(win, key))
                restore();
        }
        catch { /* Cross-origin or gone. */ }
    };
    undo(window);
    return true;
}
