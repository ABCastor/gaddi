// The helpers, built only from calls Chrome's side-effect check lets through (querySelector, querySelectorAll,
// parentNode, parentElement, getComputedStyle, Reflect.ownKeys, Set, Map, string and regular-expression methods) and
// writes to objects the read itself created. Serialised with toString into the read's block, so it must stay
// self-contained.
function readHelpers() {
    'use strict';
    const isNode = (x) => x !== null && typeof x === 'object' && typeof x.nodeType === 'number';
    const element = (el, name) => {
        if (!isNode(el) || el.nodeType !== 1)
            throw new TypeError(`gaddi.${name}: not an element`);
        return el;
    };
    const selectorOf = (args, name) => {
        if (args.length < 2)
            throw new TypeError(`gaddi.${name}: a selector is required`);
        const text = String(args[1]);
        // :scope and :host mean the element (or the shadow host) to matches and closest, but the root to querySelectorAll.
        if (/:(scope|host)/i.test(text))
            throw new TypeError(`gaddi.${name}: :scope and :host are not supported`);
        return text;
    };
    // A CSS string holding exactly text: inside double quotes only ", \ and line breaks need escaping. (A string's own
    // iterator is refused by the check; replace is not.)
    const quoted = (text) => `"${text.replace(/["\\]/g, '\\$&').replace(/[\n\r\f]/g, c => `\\${c.charCodeAt(0).toString(16)} `)}"`;
    // getElementById(id) on a document, shadow root or fragment: the first element in tree order whose id is exactly id.
    // byId(id), byId(id, root), or byId(root, id) as the automatic rewrite writes it.
    function byId(a, b) {
        let root = b === undefined ? document : b, id = a;
        if (isNode(a)) {
            if (arguments.length < 2)
                throw new TypeError('gaddi.byId: an id is required');
            root = a;
            id = b;
        }
        if (!isNode(root) || (root.nodeType !== 9 && root.nodeType !== 11))
            throw new TypeError('gaddi.byId: root is not a document or fragment');
        const text = String(id), scope = root;
        if (text === '')
            return null;
        // CSS turns NUL and lone surrogates into U+FFFD; compare such ids directly.
        if (/[\0\ud800-\udfff]/.test(text)) {
            for (const el of scope.querySelectorAll('[id]'))
                if (el.id === text)
                    return el;
            return null;
        }
        return scope.querySelector(`[id=${quoted(text)}]`);
    }
    // Element.matches: the element is among what its own root's querySelectorAll finds (cached per root and selector).
    const found = new Map();
    function matches(el, _selector) {
        const node = element(el, 'matches'), text = selectorOf(arguments, 'matches');
        let root = node;
        while (root.parentNode)
            root = root.parentNode;
        if (root.nodeType !== 9 && root.nodeType !== 11)
            throw new TypeError('gaddi.matches: the element is not in a document');
        let byRoot = found.get(root);
        if (!byRoot)
            found.set(root, byRoot = new Map());
        let set = byRoot.get(text);
        if (!set)
            byRoot.set(text, set = new Set(root.querySelectorAll(text)));
        return set.has(node);
    }
    // Element.closest: the element or its nearest ancestor that matches, within its own tree.
    function closest(el, _selector) {
        const text = selectorOf(arguments, 'closest');
        for (let node = element(el, 'closest'); node; node = node.parentElement)
            if (matches(node, text))
                return node;
        return null;
    }
    // Object.assign (and what object spread does, onto a new object): own enumerable keys, in order, by assignment.
    const assign = (target, ...sources) => {
        if (target === null || target === undefined)
            throw new TypeError('gaddi.assign: target is null or undefined');
        const to = Object(target);
        for (const source of sources) {
            if (source === null || source === undefined)
                continue;
            const from = Object(source);
            for (const key of Reflect.ownKeys(from))
                if (Object.prototype.propertyIsEnumerable.call(from, key))
                    to[key] = from[key];
        }
        return to;
    };
    // Object.fromEntries.
    const fromEntries = (entries) => {
        const out = {};
        for (const entry of entries) {
            if (Object(entry) !== entry)
                throw new TypeError('gaddi.fromEntries: each entry must be an object');
            const pair = entry, key = typeof pair[0] === 'symbol' ? pair[0] : String(pair[0]);
            if (key === '__proto__')
                throw new TypeError('gaddi.fromEntries: __proto__ is not supported');
            out[key] = pair[1];
        }
        return out;
    };
    // Element.checkVisibility, approximately: connected, no display:none on it or an ancestor (crossing shadow roots), not
    // display:contents, not inside content-visibility:hidden or a closed details; options as checkVisibility's.
    const visible = (el, options = {}) => {
        const node = element(el, 'visible');
        if (!node.isConnected)
            return false;
        const own = getComputedStyle(node);
        if (own.display === 'contents')
            return false;
        if ((options.checkVisibilityCSS || options.visibilityProperty) && own.visibility !== 'visible')
            return false;
        let child = null;
        // (Up the tree as it is drawn: a child of a shadow host is drawn where its slot is, and not at all without one.)
        for (let at = node; at; child = at, at = at.assignedSlot ?? at.parentElement ?? (at.parentNode?.host ?? null)) {
            if (at.parentElement?.shadowRoot && !at.assignedSlot)
                return false;
            const style = getComputedStyle(at);
            if (style.display === 'none')
                return false;
            if (at !== node && style.contentVisibility === 'hidden')
                return false;
            if ((options.checkOpacity || options.opacityProperty) && style.opacity === '0')
                return false;
            if (child && at.localName === 'details' && !at.open && child.localName !== 'summary')
                return false;
        }
        return true;
    };
    // new URL, as plain parts: absolute, or resolved against base (default the document's). Not a full URL parser: no
    // percent-encoding, IDNA or IPv6 normalisation, and it throws on what it could read differently from a browser.
    const DEFAULT_PORTS = { 'http:': '80', 'https:': '443', 'ws:': '80', 'wss:': '443', 'ftp:': '21' };
    const PARTS = /^([a-z][a-z\d+.-]*:)(?:\/\/(?:([^:@/?#]*)(?::([^@/?#]*))?@)?(\[[^\]]*\]|[^:/?#]*)(?::(\d*))?)?([^?#]*)(\?[^#]*)?(#.*)?$/i;
    const dotless = (path) => {
        const out = [];
        for (const segment of path.split('/').slice(1)) {
            if (segment === '..') {
                if (out.length)
                    out.pop();
            }
            else if (segment !== '.')
                out.push(segment);
        }
        const last = path.split('/').at(-1);
        return `/${out.join('/')}${last === '.' || last === '..' ? (out.length ? '/' : '') : ''}`;
    };
    const decoded = (text) => { try {
        return decodeURIComponent(text.replace(/\+/g, ' '));
    }
    catch {
        return text;
    } };
    // A wrong host is worse than no answer: what a browser reads differently from these plain parts is refused, not
    // guessed (a backslash, a tab or line break, a web scheme without //, more than one @, a host that is escaped, not
    // ASCII or a number in any form but a plain dotted address, a port that is not plain digits, an escaped dot in the
    // path, blob:).
    const CANONICAL_ADDRESS = /^(?:(?:0|[1-9]\d{0,2})\.){3}(?:0|[1-9]\d{0,2})$/;
    const plain = (text) => {
        const no = (why) => { throw new TypeError(`gaddi.url: ${why}; compare the address as text instead`); };
        if (/[\\\t\n\r]/.test(text))
            no('a backslash, tab or line break is read differently by browsers');
        const at = /^([a-z][a-z\d+.-]*:)?(\/\/([^/?#]*))?([^?#]*)/i.exec(text);
        const scheme = (at[1] ?? '').toLowerCase(), authority = at[3];
        if (scheme === 'blob:')
            no('blob: addresses are not supported');
        if (scheme && (scheme in DEFAULT_PORTS || scheme === 'file:') && at[2] === undefined)
            no('a web address without // is read differently by browsers');
        if (/%2e/i.test(at[4] ?? ''))
            no('an escaped dot in the path is not supported');
        if (authority === undefined)
            return;
        if (/[%\s]|[^\x00-\x7f]/.test(authority))
            no('an escaped or non-ASCII host is not supported');
        if (authority.split('@').length > 2)
            no('more than one @ before the host');
        const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
        if (hostPort.startsWith('['))
            return;
        const colon = hostPort.indexOf(':'), host = (colon < 0 ? hostPort : hostPort.slice(0, colon)).replace(/\.$/, ''), port = colon < 0 ? '' : hostPort.slice(colon + 1);
        if (!/^(?:0|[1-9]\d*)?$/.test(port))
            no('a port that is not plain digits');
        const last = host.slice(host.lastIndexOf('.') + 1);
        if (/^(?:\d+|0x[\da-f]*)$/i.test(last) && !CANONICAL_ADDRESS.test(host))
            no('a numeric host that is not a plain dotted address');
    }; /* READ_URL_PLAIN_TEST_POINT */
    const url = (href, base = document.baseURI) => {
        let text = String(href).trim();
        plain(text);
        if (!/^[a-z][a-z\d+.-]*:/i.test(text)) {
            plain(String(base).trim());
            const at = PARTS.exec(String(base).trim());
            if (!at || at[4] === undefined)
                throw new TypeError('gaddi.url: invalid base');
            const origin = `${at[1]}//${at[2] !== undefined ? `${at[2]}${at[3] !== undefined ? `:${at[3]}` : ''}@` : ''}${at[4]}${at[5] ? `:${at[5]}` : ''}`;
            const basePath = at[6] || '/', baseQuery = at[7] ?? '';
            if (text.startsWith('//'))
                text = `${at[1]}${text}`;
            else if (text.startsWith('/'))
                text = `${origin}${text}`;
            else if (text.startsWith('?'))
                text = `${origin}${basePath}${text}`;
            else if (text.startsWith('#'))
                text = `${origin}${basePath}${baseQuery}${text}`;
            else if (text === '')
                text = `${origin}${basePath}${baseQuery}`;
            else
                text = `${origin}${basePath.slice(0, basePath.lastIndexOf('/') + 1)}${text}`;
        }
        plain(text);
        const at = PARTS.exec(text);
        if (!at)
            throw new TypeError('gaddi.url: invalid URL');
        const protocol = at[1].toLowerCase(), special = protocol in DEFAULT_PORTS || protocol === 'file:';
        const hostname = (at[4] ?? '').toLowerCase(), port = at[5] && at[5] !== DEFAULT_PORTS[protocol] ? at[5] : '';
        const host = `${hostname}${port ? `:${port}` : ''}`;
        let pathname = at[6] ?? '';
        if (special)
            pathname = dotless((pathname || '/').replace(/\\/g, '/'));
        const search = at[7] && at[7] !== '?' ? at[7] : '', hash = at[8] && at[8] !== '#' ? at[8] : '';
        const params = search.slice(1).split('&').filter(Boolean).map(pair => {
            const i = pair.indexOf('=');
            return i < 0 ? [decoded(pair), ''] : [decoded(pair.slice(0, i)), decoded(pair.slice(i + 1))];
        });
        const username = at[2] ?? '', password = at[3] ?? '';
        const auth = username || password ? `${username}${password ? `:${password}` : ''}@` : '';
        // href keeps an empty ? or # as written; search and hash do not.
        return { href: `${protocol}${at[4] !== undefined ? `//${auth}${host}` : ''}${pathname}${at[7] ?? ''}${at[8] ?? ''}`,
            origin: protocol === 'file:' ? 'file://' : special ? `${protocol}//${host}` : 'null', protocol, username, password, host, hostname, port,
            pathname, search, hash, params, param: (name) => params.find(pair => pair[0] === name)?.[1] ?? null };
    };
    return { byId, closest, matches, assign, fromEntries, visible, url };
}
// The read as Chrome evaluates it: the helpers as a block-local `gaddi` (shadowing a page global of that name inside
// the read only), then the read in its own block, so its top-level let, const and class stay local and may even
// redeclare `gaddi`. The completion value is the read's.
const HELPERS = `const gaddi = (${readHelpers.toString()})();`;
export const readSource = (expression) => `{\n${HELPERS}\n{\n${expression}\n}\n}`;
// EVAL-READONLY. Invariant: the only parameters a read is ever evaluated with; throwOnSideEffect is not optional.
export const readEvaluation = (expression) => ({ expression: readSource(expression), returnByValue: true, awaitPromise: true, timeout: 10000,
    throwOnSideEffect: true /* EVAL_READONLY_TEST_POINT */ });
// The automatic rewrite, made by plain text only where it cannot change what ordinary code means (a match inside a
// string literal is rewritten too; the result still runs under the check, and a second try that fails in any way
// leaves the first refusal standing).
//   R.getElementById(  R.closest(  R.matches(   ->  gaddi.byId(R,  gaddi.closest(R,  gaddi.matches(R,
//     where R is a plain receiver: a name, then .name, ('text'), ("text"), () or [digits] parts, with nothing before
//     it that could make it part of a longer expression (a dot, a closing bracket, a name other than a keyword).
//     R is evaluated once, before the arguments, as before; a helper given something that is not a node throws.
//   Object.assign(  Object.fromEntries(  ->  gaddi.assign(  gaddi.fromEntries(
//   var  ->  let, only when every var starts a statement at the top of the read, declares a single plain name not
//     declared twice, and the read has no function or arrow (so no closure can tell the two apart; a use before the
//     declaration becomes an error, not a different value).
// Not rewritten (the refusal advises): object spread, new URL, checkVisibility, matchMedia, document.evaluate,
// function declarations.
const NAME = '[A-Za-z_$][\\w$]*', TEXT = `'[^'\\\\\\n]*'|"[^"\\\\\\n]*"`;
const RECEIVER = `${NAME}(?:\\.${NAME}|\\(\\s*(?:${TEXT})?\\s*\\)|\\[\\s*\\d+\\s*\\])*`;
const METHOD = new RegExp(`(?<![\\w$])(${RECEIVER})\\.(getElementById|closest|matches)\\(`, 'g');
const OBJECT = /(?<![\w$])Object\.(assign|fromEntries)\(/g;
const KEYWORDS = new Set(['return', 'typeof', 'void', 'await', 'yield', 'case', 'in', 'of', 'delete', 'throw', 'else', 'do', 'instanceof']);
const HELPER = { getElementById: 'byId', closest: 'closest', matches: 'matches', assign: 'assign', fromEntries: 'fromEntries' };
// Which characters of a read are inside a string, a template literal or a comment, and the read with its comments
// blanked. Undefined when the read holds what plain text cannot tell apart (a regular-expression literal): such a
// read is not rewritten at all.
const layout = (code) => {
    const inside = new Uint8Array(code.length), bare = code.split('');
    const mark = (from, to, blank) => { for (let k = from; k < to; k++) {
        inside[k] = 1;
        if (blank && bare[k] !== '\n')
            bare[k] = ' ';
    } };
    let last = '';
    for (let i = 0; i < code.length;) {
        const c = code[i], next = code[i + 1];
        if (c === '/' && (next === '/' || next === '*')) {
            let end = next === '/' ? code.indexOf('\n', i) : code.indexOf('*/', i + 2);
            end = end < 0 ? code.length : next === '/' ? end : end + 2;
            mark(i, end, true);
            i = end;
        }
        else if (c === '/') {
            // A slash is a division only after a value: a name that is not a keyword, a number, or a closing ) or ].
            const before = bare.slice(Math.max(0, i - 40), i).join('').trimEnd(), word = /[\w$]+$/.exec(before)?.[0];
            if (!(word ? !KEYWORDS.has(word) : last === ')' || last === ']'))
                return undefined;
            last = c;
            i++;
        }
        else if (c === "'" || c === '"') {
            let end = i + 1;
            while (end < code.length && code[end] !== c && code[end] !== '\n')
                end += code[end] === '\\' ? 2 : 1;
            end = Math.min(end + 1, code.length);
            mark(i, end, false);
            i = end;
            last = c;
        }
        else if (c === '`') {
            // From the first backtick to the last: what templates hold between them is not told apart.
            const end = Math.max(code.lastIndexOf('`'), i) + 1;
            mark(i, end, false);
            i = end;
            last = c;
        }
        else {
            if (!/\s/.test(c))
                last = c;
            i++;
        }
    }
    return { inside, bare: bare.join('') };
};
// Whether what stands before a match leaves it a whole expression of its own.
const standsAlone = (before) => {
    const text = before.trimEnd(), last = text.at(-1);
    if (last === undefined)
        return true;
    if (/[\w$]/.test(last))
        return KEYWORDS.has(/[\w$]+$/.exec(text)[0]);
    return !'.)]}\'"`'.includes(last);
};
const lets = (code, inside) => {
    const starts = [];
    let depth = 0;
    for (let i = 0; i < code.length; i++) {
        const c = code[i];
        if (inside[i])
            continue;
        if (c === '{' || c === '(' || c === '[')
            depth++;
        else if (c === '}' || c === ')' || c === ']')
            depth--;
        else if (code.startsWith('var', i) && !/[\w$]/.test(code[i - 1] ?? '') && /\s/.test(code[i + 3] ?? '')) {
            const before = code.slice(0, i).trimEnd();
            if (depth !== 0 || !(before === '' || before.endsWith(';') || /\n\s*$/.test(code.slice(0, i))))
                return undefined;
            starts.push(i);
        }
    }
    if (!starts.length || /\bfunction\b|=>/.test(code))
        return undefined;
    // (With an initialiser only: `var name;` reads a page global of that name, `let name;` would hide it.)
    const names = starts.map(at => /^var\s+([A-Za-z_$][\w$]*)\s*=(?!=)/.exec(code.slice(at))?.[1]);
    if (names.some(name => !name) || new Set(names).size !== names.length)
        return undefined;
    let out = code;
    for (const at of starts.reverse())
        out = `${out.slice(0, at)}let${out.slice(at + 3)}`;
    return out;
};
// The read rewritten to use the helpers, or undefined when no rewrite applies. A receiver can hold another call to
// rewrite (document.getElementById('a').closest('b')), so the calls are rewritten until nothing changes; a helper
// call already written (gaddi.closest) is never itself a receiver.
// Invariant: a rewrite never changes a string, a template, a regular expression or a comment. A read where a
// rewritable call is written inside one of those (or that holds a regular-expression literal, which plain text
// cannot delimit) is not rewritten at all: its first refusal stands. Nor is a very long read (the matching is not
// linear in a long dotted chain).
export const REWRITE_LIMIT = 20000;
export function rewriteRead(expression) {
    if (expression.length > REWRITE_LIMIT)
        return undefined;
    let out = expression;
    for (let pass = 0; pass < 20; pass++) {
        const before = out, at = layout(out);
        if (!at)
            return undefined;
        let literal = false;
        out = out.replace(METHOD, (match, receiver, method, offset) => {
            if (at.inside[offset] || at.inside[offset + receiver.length] /* REWRITE_LITERAL_TEST_POINT */) {
                literal = true;
                return match;
            }
            return receiver === 'gaddi' || !standsAlone(at.bare.slice(0, offset)) ? match : `gaddi.${HELPER[method]}(${receiver}, `;
        });
        if (literal)
            return undefined;
        const now = layout(out);
        if (!now)
            return undefined;
        out = out.replace(OBJECT, (match, method, offset) => {
            if (now.inside[offset] /* REWRITE_LITERAL_TEST_POINT */) {
                literal = true;
                return match;
            }
            return !standsAlone(now.bare.slice(0, offset)) ? match : `gaddi.${HELPER[method]}(`;
        });
        if (literal)
            return undefined;
        if (out === before)
            break;
    }
    const at = layout(out);
    if (!at)
        return undefined;
    out = lets(out, at.inside) ?? out;
    return out === expression ? undefined : out;
}
