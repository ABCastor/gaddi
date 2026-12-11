// Gaddi phone review page. No framework, no storage, no inline code; every string from the broker goes in
// through textContent, never as HTML. Request details exist only in memory after a passkey unlock.
'use strict';
(() => {
  const $main = document.getElementById('main');
  const $where = document.getElementById('where');
  const $clock = document.getElementById('clock');
  const path = location.pathname;
  const reviewId = (/^\/r\/([0-9a-f]{16})$/.exec(path) || [])[1];
  let blobURL = null, timer = null;

  // ---------- small DOM helpers ----------
  const el = (tag, props = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v);
    }
    for (const k of kids) if (k) n.append(k);
    return n;
  };
  const svgEl = (tag, attrs = {}, ...kids) => {
    const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    for (const k of kids) n.append(k);
    return n;
  };
  const show = (...nodes) => { $main.replaceChildren(...nodes.filter(Boolean)); document.querySelector('.actions')?.remove(); };
  const actions = (rows, note) => {
    document.querySelector('.actions')?.remove();
    document.body.append(el('div', { class: 'actions' }, rows, note ? el('p', { text: note }) : null));
  };

  // ---------- WebAuthn JSON <-> binary (fallback when parse*FromJSON / toJSON are missing) ----------
  const fromB64u = s => { const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)); return Uint8Array.from(b, c => c.charCodeAt(0)); };
  const toB64u = buf => { const a = new Uint8Array(buf); let s = ''; for (const x of a) s += String.fromCharCode(x); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
  const creationOptions = o => {
    if (window.PublicKeyCredential?.parseCreationOptionsFromJSON) return PublicKeyCredential.parseCreationOptionsFromJSON(o);
    return { ...o, challenge: fromB64u(o.challenge), user: { ...o.user, id: fromB64u(o.user.id) },
      excludeCredentials: (o.excludeCredentials || []).map(c => ({ ...c, id: fromB64u(c.id) })) };
  };
  const requestOptions = o => {
    if (window.PublicKeyCredential?.parseRequestOptionsFromJSON) return PublicKeyCredential.parseRequestOptionsFromJSON(o);
    return { ...o, challenge: fromB64u(o.challenge), allowCredentials: (o.allowCredentials || []).map(c => ({ ...c, id: fromB64u(c.id) })) };
  };
  const credentialJSON = c => {
    try { if (typeof c.toJSON === 'function') return c.toJSON(); } catch { /* fall through */ }
    const r = c.response, out = { id: c.id, rawId: toB64u(c.rawId), type: c.type, clientExtensionResults: c.getClientExtensionResults?.() || {},
      authenticatorAttachment: c.authenticatorAttachment || undefined, response: { clientDataJSON: toB64u(r.clientDataJSON) } };
    if (r.attestationObject) {
      out.response.attestationObject = toB64u(r.attestationObject);
      if (r.getTransports) out.response.transports = r.getTransports();
      if (r.getAuthenticatorData) out.response.authenticatorData = toB64u(r.getAuthenticatorData());
      if (r.getPublicKeyAlgorithm) out.response.publicKeyAlgorithm = r.getPublicKeyAlgorithm();
      const pk = r.getPublicKey?.(); if (pk) out.response.publicKey = toB64u(pk);
    } else {
      out.response.authenticatorData = toB64u(r.authenticatorData); out.response.signature = toB64u(r.signature);
      if (r.userHandle) out.response.userHandle = toB64u(r.userHandle);
    }
    return out;
  };
  const passkeyGet = async opts => credentialJSON(await navigator.credentials.get({ publicKey: requestOptions(opts) }));
  const passkeyCreate = async opts => credentialJSON(await navigator.credentials.create({ publicKey: creationOptions(opts) }));

  // ---------- gateway API ----------
  class ApiError extends Error { constructor(code) { super(code); this.code = code; } }
  async function api(name, body = {}) {
    let res;
    try {
      res = await fetch('/api/' + name, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' });
    } catch { throw new ApiError('offline'); }
    let data = null; try { data = await res.json(); } catch { /* non-JSON refusal */ }
    if (!res.ok) throw new ApiError(data?.error || (res.status === 403 ? 'not-this-phone' : 'http-' + res.status));
    return data;
  }

  const MESSAGES = {
    'not-found': 'This request is no longer waiting. It was answered, withdrawn or it ran out of time. Nothing will happen from here.',
    'approval-invalid': 'This request is no longer waiting. It was answered, withdrawn or it ran out of time. Nothing will happen from here.',
    expired: 'This request ran out of time. Nothing will happen from here.',
    revoked: 'This phone is no longer allowed to answer Gaddi. Use the Mac.',
    disabled: 'Answering from the phone is turned off on the Mac. Use the Mac.',
    denied: 'Gaddi refused this from the phone. Use the Mac.',
    'proof-invalid': 'The passkey answer was not accepted. Nothing was approved. Try again.',
    'review-expired': 'This view is too old. Unlock again to see the current request.',
    'broker-unavailable': 'Gaddi on the Mac is not answering. Check the Mac is awake, then try again.',
    'broker-timeout': 'Gaddi on the Mac took too long to answer. Nothing was approved. Try again.',
    offline: 'Cannot reach the Mac. Open Tailscale on this device and check it says Connected. Then return to Chrome and try again. The Mac must be awake and online.',
    'not-this-phone': 'This page only opens on the phone enrolled with Gaddi.',
    cancelled: 'Passkey cancelled. Nothing was sent.',
    // An iPad only reuses the iPhone's synced passkey (PHONE-DEVICE-SLOT); WebAuthn reports a missing one as a cancel.
    'no-synced-passkey': 'No Gaddi passkey was used. On an iPad this passkey must sync from your iPhone: use the same Apple Account with iCloud Keychain (Settings > Apple Account > iCloud > Passwords), or the same Google Password Manager account in Chrome on both, then try again. Do not create a new passkey here; your iPhone stays the paired device.',
    'already-paired': 'Gaddi already has a paired passkey. This page cannot add a second one or replace your iPhone. To use an iPad, let the passkey sync to it and add the iPad on the Mac.',
    'no-passkey': 'This browser cannot use a passkey here. Open the link in Chrome, not inside Telegram.',
  };
  const explain = e => {
    if (e?.name === 'NotAllowedError' || e?.name === 'AbortError') return /iPad/.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent)) ? MESSAGES['no-synced-passkey'] : MESSAGES.cancelled;
    if (e?.name === 'SecurityError' || e?.name === 'NotSupportedError') return MESSAGES['no-passkey'];
    return MESSAGES[e?.code] || `Something went wrong (${String(e?.code || e?.name || 'error').slice(0, 40)}). Nothing was approved.`;
  };
  const failure = (title, e, retry) => {
    show(el('h1', { text: title }), el('p', { class: 'error', text: explain(e) }));
    if (retry) actions(el('div', { class: 'row one' }, el('button', { text: 'Try again', onclick: retry })));
  };
  const busy = (btn, label) => { document.querySelectorAll('button').forEach(b => { b.disabled = true; }); btn.textContent = label; };
  const passkeyOK = () => !!(window.PublicKeyCredential && navigator.credentials && window.isSecureContext);

  // ---------- review ----------
  function locked() {
    $where.textContent = 'Approval';
    show(el('h1', { text: 'A request is waiting for you' }),
      el('p', { class: 'lede', text: 'First, unlock the private screenshot and request details. This does not approve anything. After you review them, your passkey confirms your answer.' }));
    if (!passkeyOK()) { show(el('h1', { text: 'Open this in Chrome' }), el('p', { text: MESSAGES['no-passkey'] })); return; }
    const btn = el('button', { class: 'primary', text: 'Unlock with passkey', onclick: () => unlock(btn) });
    actions(el('div', { class: 'row one' }, btn));
  }

  async function unlock(btn) {
    busy(btn, 'Waiting for passkey…');
    try {
      const opts = await api('review/options', { id: reviewId });
      const response = await passkeyGet(opts);
      btn.textContent = 'Opening…';
      render(await api('review/open', { id: reviewId, response }));
    } catch (e) { failure('Could not open the request', e, locked); }
  }

  const expiryMs = v => typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : Date.parse(v);
  const host = u => { try { return new URL(u).host; } catch { return ''; } };
  const humanize = k => k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]/g, ' ').replace(/^./, c => c.toUpperCase());
  const contextParts = c => {
    if (!c) return [];
    if (typeof c === 'string') return [['', c]];
    return Object.entries(c).filter(([, v]) => typeof v === 'string' || typeof v === 'number').slice(0, 6).map(([k, v]) => [k, String(v)]);
  };
  const stakeText = s => typeof s === 'string' ? s : s && typeof s === 'object' ? Object.values(s).filter(v => typeof v === 'string').join(' ') : '';
  const KIND_WORD = { click: 'Click', press: 'Key press', type: 'Typing', upload: 'Upload', select: 'Choice', grant: 'Session grant', open: 'Open page', goto: 'Go to page' };

  function render(r) {
    const expires = expiryMs(r.expiresAt);
    // A click (or anything with a target box) is only approvable with the real screenshot showing the target.
    // DRAG-PICTURE: a drag shows both of its points, where it picks up and where it lets go, or it is not approvable here.
    const isDrag = r.drag !== undefined;
    const needsPicture = r.kind === 'click' || !!r.box || isDrag;
    const hasPicture = !!r.jpeg;
    let pictureReady = !needsPicture, answering = false;
    const canGrant = () => pictureReady && Date.now() < expires;
    const normalNote = 'Your next passkey check signs your choice for this request only.';
    const unavailableNote = 'Denying asks for your passkey. Approving this one needs the Mac.';
    const pictureChecked = () => {
      pictureReady = true;
      if (!answering && canGrant()) { approve.disabled = false; const note = document.querySelector('.actions p'); if (note) note.textContent = normalNote; }
    };
    $where.textContent = KIND_WORD[r.kind] || 'Approval';

    const ctx = contextParts(r.context);
    const from = ctx.length ? el('p', { class: 'from' }, ...ctx.flatMap(([k, v], i) =>
      [i ? document.createTextNode(' · ') : null, k ? document.createTextNode(humanize(k) + ' ') : null, el('b', { text: v })])) : null;
    const site = el('p', { class: 'site' }, el('span', { class: 'host', text: host(r.url) || 'Unknown site' }), el('span', { class: 'url', text: r.url }));

    let figure;
    if (hasPicture) {
      const bytes = fromB64u(r.jpeg.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
      blobURL = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
      const img = el('img', { alt: 'Screenshot of the page as Gaddi sees it now' });
      const shot = el('div', { class: 'shot' }, img);
      figure = el('figure', { class: 'section' }, shot, el('figcaption', { text: isDrag
        ? 'Real screenshot from the browser Gaddi drives, taken for this request. The drag picks up at box 1 and lets go at box 2, along the arrow.'
        : r.box
        ? 'Real screenshot from the browser Gaddi drives, taken for this request. The orange box is where it would act.'
        : 'Real screenshot from the browser Gaddi drives, taken for this request.' }));
      img.addEventListener('load', () => {
        const W = img.naturalWidth, H = img.naturalHeight;
        const inside = b => !!b && b.width > 0 && b.height > 0 && b.x >= 0 && b.y >= 0 && b.x + b.width <= W + 1 && b.y + b.height <= H + 1;
        // CSSOM assignment, not a style attribute: allowed under style-src 'self'.
        const place = (node, b) => { shot.append(node);
          Object.assign(node.style, { left: (b.x / W * 100) + '%', top: (b.y / H * 100) + '%', width: (b.width / W * 100) + '%', height: (b.height / H * 100) + '%' }); };
        if (isDrag) {
          // Both marks or none: a drag with a lone box, a missing end or a mark off the picture is only approvable on the Mac.
          const d = r.drag;
          if (r.box || !d || !inside(d.from) || !inside(d.to)) { markUnreliable(); return; }
          const centre = b => [b.x + b.width / 2, b.y + b.height / 2];
          const [x1, y1] = centre(d.from), [x2, y2] = centre(d.to), length = Math.hypot(x2 - x1, y2 - y1);
          // The arrow runs from the edge of mark 1 to the edge of mark 2, in the picture's own pixels.
          const gap = Math.max(d.from.width, d.from.height, d.to.width, d.to.height) * 0.6;
          if (length > 2 * gap) {
            const ux = (x2 - x1) / length, uy = (y2 - y1) / length, head = Math.min(Math.max(gap * 1.2, W / 40), length / 3);
            const sx = x1 + ux * gap, sy = y1 + uy * gap, ex = x2 - ux * gap, ey = y2 - uy * gap;
            const bx = ex - ux * head, by = ey - uy * head, nx = -uy * head * 0.55, ny = ux * head * 0.55;
            const svg = svgEl('svg', { class: 'path', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' },
              svgEl('line', { x1: sx, y1: sy, x2: bx, y2: by, class: 'halo', 'vector-effect': 'non-scaling-stroke' }),
              svgEl('line', { x1: sx, y1: sy, x2: bx, y2: by, class: 'stroke', 'vector-effect': 'non-scaling-stroke' }),
              svgEl('polygon', { points: `${ex},${ey} ${bx + nx},${by + ny} ${bx - nx},${by - ny}`, class: 'head' }));
            shot.append(svg);
          }
          place(el('div', { class: 'box drag from', 'aria-label': 'Drag starts here' }), d.from);
          place(el('div', { class: 'box drag to', 'aria-label': 'Drag lets go here' }), d.to);
          // Each number sits just outside its mark at the corner away from the arrow; at the picture's edge, at a corner
          // beside the arrow; in a corner of the picture, pulled inside it. Never on the arrow itself.
          const size = img.clientWidth ? 22 * W / img.clientWidth : W / 18;
          const tag = (text, b, other) => {
            const [cx, cy] = centre(b), [ox, oy] = centre(other), ax = cx < ox ? -1 : 1, ay = cy < oy ? -1 : 1;
            const at = ([sx, sy]) => [cx + sx * (b.width / 2 + size * 0.6), cy + sy * (b.height / 2 + size * 0.6)];
            const fits = ([x, y]) => x >= size / 2 && y >= size / 2 && x <= W - size / 2 && y <= H - size / 2;
            const [x, y] = [[ax, ay], [ax, -ay], [-ax, ay]].map(at).find(fits)
              ?? at([ax, ay]).map((v, i) => Math.min(Math.max(v, size / 2), (i ? H : W) - size / 2));
            const n = el('span', { class: 'tag', text }); shot.append(n);
            Object.assign(n.style, { left: (x / W * 100) + '%', top: (y / H * 100) + '%' });
          };
          tag('1', d.from, d.to); tag('2', d.to, d.from);
          pictureChecked();
          return;
        }
        const b = r.box;
        if (!b) { if (r.kind === 'click') markUnreliable(); return; }
        if (!inside(b)) { markUnreliable(); return; }
        place(el('div', { class: 'box' }), b); pictureChecked();
      }, { once: true });
      img.addEventListener('error', () => markUnreliable(), { once: true });
      img.src = blobURL;
    } else if (needsPicture) {
      figure = el('div', { class: 'section noshot' }, el('b', { text: 'No screenshot came with this request. ' }),
        document.createTextNode('You cannot see where it would click, so it can only be approved on the Mac. You can still deny it here.'));
    }

    const stake = stakeText(r.atStake);
    show(from, el('h1', { text: r.detail || 'Approve this action?' }), site, figure,
      stake ? el('div', { class: 'section' }, el('p', { class: 'label', text: 'If you approve' }), el('p', { class: 'stake', text: stake })) : null,
      r.reason ? el('div', { class: 'section' }, el('p', { class: 'label', text: 'The agent says' }), el('p', { class: 'said', text: '“' + r.reason + '”' })) : null);

    const answer = async (verb, btn) => {
      if (answering || Date.now() >= expires || (verb === 'grant' && !canGrant())) return;
      answering = true;
      try { await decide(r, verb, btn, canGrant); } finally { answering = false; }
    };
    const deny = el('button', { text: 'Deny', onclick: () => answer('deny', deny) });
    const approve = el('button', { class: 'primary', text: 'Approve once', onclick: () => answer('grant', approve) });
    approve.disabled = !canGrant();
    actions(el('div', { class: 'row' }, deny, approve), !needsPicture ? normalNote : hasPicture ? 'Checking the marked screenshot…' : unavailableNote);

    function markUnreliable() {
      if (!needsPicture) return;
      pictureReady = false; approve.disabled = true;
      const n = document.querySelector('.actions p'); if (n) n.textContent = unavailableNote;
      figure.append(el('p', { class: 'error small', text: 'The mark does not fit this screenshot, so this can only be approved on the Mac.' }));
    }
    tick(expires, [deny, approve]);
  }

  function tick(expires, buttons) {
    clearInterval(timer);
    const update = () => {
      const left = expires - Date.now();
      if (!(left > 0)) {
        clearInterval(timer); $clock.hidden = false; $clock.textContent = 'Expired'; $clock.className = 'clock soon';
        buttons.forEach(b => { b.disabled = true; });
        const n = document.querySelector('.actions p'); if (n) n.textContent = MESSAGES.expired;
        return;
      }
      const m = Math.floor(left / 60000), s = Math.floor(left / 1000) % 60;
      $clock.hidden = false; $clock.textContent = `${m}:${String(s).padStart(2, '0')} left`;
      $clock.className = left < 60000 ? 'clock soon' : 'clock';
    };
    update(); timer = setInterval(update, 1000);
  }

  async function decide(r, verb, btn, canGrant) {
    const label = btn.textContent;
    busy(btn, 'Waiting for passkey…');
    try {
      const opts = await api('decision/options', { id: r.id, review: r.review, verb });
      const response = await passkeyGet(opts);
      btn.textContent = 'Sending…';
      const { status } = await api('decision/finish', { id: r.id, review: r.review, verb, response });
      done(verb, status);
    } catch (e) {
      const final = ['not-found', 'approval-invalid', 'expired', 'revoked', 'disabled', 'denied'].includes(e?.code);
      const n = el('p', { class: 'error', text: explain(e) });
      document.querySelector('#main .error')?.remove();
      $main.prepend(n);
      document.querySelectorAll('.actions button').forEach(b => { b.disabled = final || Date.now() >= expiryMs(r.expiresAt) || (b.classList.contains('primary') && !canGrant()); });
      btn.textContent = label;
      window.scrollTo(0, 0);
    }
  }

  function done(verb, status) {
    clearInterval(timer); $clock.hidden = true;
    // Honest receipt: a grant is permission, not the action. Gaddi acts only when the agent retries.
    const box = verb === 'grant'
      ? el('div', { class: 'outcome granted' }, el('h1', { text: 'Approved once' }),
        el('p', { text: 'Gaddi has not done it yet. It will happen only when the agent tries again, once, before the request runs out.' }))
      : el('div', { class: 'outcome denied' }, el('h1', { text: 'Denied' }), el('p', { text: 'The agent cannot do this. Nothing happened.' }));
    box.append(el('p', { class: 'receipt', text: 'Gaddi: ' + status }));
    const keep = [...$main.children].filter(n => !n.classList.contains('error'));
    show(box, ...keep);
  }

  // ---------- enrollment ----------
  function enroll() {
    $where.textContent = 'Add this phone';
    show(el('h1', { text: 'Add this phone to Gaddi' }),
      el('p', { class: 'lede', text: 'This creates a passkey for Gaddi on this phone. It allows nothing until you confirm it on the Mac.' }));
    if (!passkeyOK()) { show(el('h1', { text: 'Open this in Chrome' }), el('p', { text: MESSAGES['no-passkey'] })); return; }
    // Never offer to create a second credential while one is enrolled (the broker refuses it too).
    api('status').then(s => {
      if (s.enabled) return failure('Already paired', { code: 'already-paired' });
      const btn = el('button', { class: 'primary', text: 'Create passkey', onclick: () => create(btn) });
      actions(el('div', { class: 'row one' }, btn));
    }).catch(e => failure('Not available', e, () => location.reload()));
  }
  async function create(btn) {
    busy(btn, 'Waiting for passkey…');
    try {
      const opts = await api('register/options');
      const response = await passkeyCreate(opts);
      btn.textContent = 'Sending…';
      const { comparison } = await api('register/finish', { response });
      const groups = comparison.match(/.{1,4}/g);
      show(el('h1', { text: 'Now check the Mac' }),
        el('p', { class: 'lede', text: 'Confirm on the Mac only if it shows exactly this code. Until then this phone can approve nothing.' }),
        el('div', { class: 'code', 'aria-label': 'Comparison code ' + groups.join(' ') }, ...groups.map(g => el('span', { text: g }))),
        el('p', { class: 'quiet small', text: 'If the codes differ, do not confirm. Start again from the Mac.' }));
    } catch (e) { failure('The passkey was not added', e, enroll); }
  }

  // ---------- start ----------
  window.addEventListener('pagehide', () => { if (blobURL) URL.revokeObjectURL(blobURL); clearInterval(timer); $main.replaceChildren(); });
  if (reviewId) {
    api('status').then(s => s.enabled ? locked() : failure('Not available', { code: 'disabled' })).catch(e => failure('Not available', e, () => location.reload()));
  } else if (path === '/enroll') enroll();
  else show(el('h1', { text: 'Nothing here' }));
})();
