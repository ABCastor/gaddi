// STALE-TAB (docs/authorization.md): what a page would lose if Gaddi closed it now. Both functions are injected into every
// frame, so each is self-contained. Invariant: every doubt answers "something is unsaved". A tab kept by mistake costs a
// little clutter; a tab closed by mistake costs somebody's work.
/** ISOLATED world: is anything entered in this frame? Field attributes cannot tell typed text from prefilled text (React
 *  keeps `value` in step with what is typed), so any filled field the user can see counts, whoever filled it. */
export function enteredInput() {
    const TEXT = new Set(['text', 'email', 'tel', 'url', 'number', 'password', 'date', 'datetime-local', 'month', 'week', 'time']);
    const visible = (el) => el.checkVisibility();
    const filled = (text) => !!text?.replace(/[\s\u200b\ufeff]/g, '');
    const holds = (el) => {
        if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement && TEXT.has(el.type)) {
            if (!filled(el.value) || el.disabled || el.readOnly)
                return false;
            // A hidden filled field is an earlier step of a form when it differs from what the page sent; otherwise page state.
            return visible(el) || el.value !== el.defaultValue;
        }
        if (el instanceof HTMLInputElement) {
            if (el.type === 'file')
                return !!el.files?.length;
            return (el.type === 'checkbox' || el.type === 'radio') && !el.disabled && el.checked !== el.defaultChecked;
        }
        if (el instanceof HTMLSelectElement) {
            if (el.disabled || !visible(el))
                return false;
            const options = [...el.options], preset = options.some(option => option.defaultSelected);
            if (el.multiple || preset)
                return options.some(option => option.selected !== option.defaultSelected);
            return el.selectedIndex > 0;
        }
        return el instanceof HTMLElement && el.isContentEditable && !el.parentElement?.isContentEditable && filled(el.textContent);
    };
    const walk = (root) => {
        for (const el of root.querySelectorAll('*')) {
            if (holds(el))
                return true;
            const shadow = el instanceof HTMLElement ? chrome.dom.openOrClosedShadowRoot(el) : null;
            if (shadow && walk(shadow))
                return true;
        }
        return false;
    };
    return walk(document);
}
/** MAIN world: would the page ask "Leave site?". A real BeforeUnloadEvent, so returnValue and handler results count. */
export function asksToStay() {
    const event = document.createEvent('BeforeUnloadEvent');
    event.initEvent('beforeunload', false, true);
    window.dispatchEvent(event);
    return event.defaultPrevented || !!event.returnValue;
}
