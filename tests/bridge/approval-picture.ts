import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { BrowserContext } from 'playwright-core';
import type { ApprovalCapture, DragCapture } from '../../shared/protocol.ts';
import { isRecord } from '../../shared/protocol.ts';
import { callsFor } from './extension-types.ts';
import { waitFor, type FakeDaemon } from './fake-daemon.ts';

export async function approvalPicture({ context, daemon, url, pass, captureDirectory }: {
  context: BrowserContext; daemon: FakeDaemon; url: string; pass: (message: string) => void; captureDirectory: string;
}) {
  const call = callsFor(daemon), active = await call('chrome.active');
  const tab = await call('chrome.open', { url: `${url}approval.html` });
  const page = await waitFor(() => context.pages().find(page => page.url() === `${url}approval.html`), 'approval fixture page');
  await page.evaluate(() => { document.querySelector<HTMLElement>('#near')!.focus({ preventScroll: true }); scrollTo(60, 90); });
  const before = await page.evaluate(() => ({ x: scrollX, y: scrollY, focus: document.activeElement?.id, hidden: document.hidden }));
  for (const [selector, colour] of [['#near', [214, 35, 143]], ['#far', [20, 170, 100]], [':focus', [214, 35, 143]]] as const) {
    const target = await call('chrome.describe', { tab: tab.id, selector });
    const start = Date.now();
    const raw = await daemon.call('chrome.approvalCapture', { tab: tab.id, selector: target.selector,
      ...(selector === ':focus' ? { key: 'Enter', checkedDescription: { submitName: target.submitName } }
        : { checkedDescription: { name: target.name, href: target.href } }) });
    const ms = Date.now() - start;
    assert.ok(isRecord(raw) && isRecord(raw.box), 'ASSERT_CAPTURE_BOX: exact target box is required');
    const box = raw.box;
    assert.ok(['x', 'y', 'width', 'height'].every(key => typeof box[key] === 'number' && Number.isFinite(box[key])), 'ASSERT_CAPTURE_BOX: numeric box');
    const shot = raw as unknown as ApprovalCapture;
    assert.equal(shot.mimeType, 'image/jpeg');
    const jpeg = Buffer.from(shot.data, 'base64');
    assert.equal(jpeg.subarray(0, 3).toString('hex'), 'ffd8ff');
    assert.deepEqual(await page.evaluate(() => ({ x: scrollX, y: scrollY, focus: document.activeElement?.id, hidden: document.hidden })), before,
      'ASSERT_CAPTURE_NO_SCROLL: capture must preserve scroll, focus and visibility');
    assert.equal((await call('chrome.active')).id, active.id, 'ASSERT_CAPTURE_BACKGROUND');
    assert.equal((await call('chrome.tabs')).tabs.find(info => info.id === tab.id)!.active, false);
    const decoded = await page.evaluate(async shot => {
      const bitmap = await createImageBitmap(await (await fetch(`data:image/jpeg;base64,${shot.data}`)).blob());
      const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d')!; ctx.drawImage(bitmap, 0, 0); bitmap.close();
      const { box } = shot;
      const pixels = [.2, .8].flatMap(x => [.2, .8].map(y => [...ctx.getImageData(Math.floor(box.x + x * box.width), Math.floor(box.y + y * box.height), 1, 1).data]));
      return { width: canvas.width, height: canvas.height, pixels };
    }, shot);
    assert.equal(decoded.width, shot.width); assert.equal(decoded.height, shot.height);
    assert.ok(shot.width <= 960 && shot.height <= 720);
    assert.ok(Math.abs(shot.box.width - 240) <= 1 && Math.abs(shot.box.height - 80) <= 1, 'ASSERT_CAPTURE_BOX: fixture target dimensions');
    for (const pixel of decoded.pixels) assert.ok(colour.every((component, index) => Math.abs(pixel[index] - component) < 12),
      `ASSERT_CAPTURE_COLOUR: ${selector} ${pixel} expected ${colour}`);
    assert.ok(ms < 3000, 'ASSERT_CAPTURE_DEADLINE');
    console.log(`CAPTURE_FIXTURE ${selector} ${ms}ms ${jpeg.length}bytes ${shot.width}x${shot.height} box=${JSON.stringify(shot.box)} hidden=${before.hidden}`);
  }
  const clipped = await daemon.request('chrome.approvalCapture', { tab: tab.id, selector: '#clipped' });
  assert.match(clipped.error?.message || '', /clipped/, 'ASSERT_CAPTURE_CLIPPED: nested scrolling target must not outline unrelated pixels');
  assert.equal(await page.locator('#clipping').evaluate(el => el.scrollTop), 0);
  const scaled = await daemon.request('chrome.approvalCapture', { tab: tab.id, selector: '#scaled-clipped' });
  assert.match(scaled.error?.message || '', /clipp/, 'ASSERT_CAPTURE_SCALED_CLIPPED');
  assert.equal(await page.locator('#scaled-clipping').evaluate(el => el.scrollTop), 0);
  assert.deepEqual(await page.evaluate(() => ({ x: scrollX, y: scrollY, focus: document.activeElement?.id, hidden: document.hidden })), before);
  for (const [property, value] of [['transform', 'rotate(10deg)'], ['translate', '10px'], ['scale', '1.1'], ['zoom', '1.1']]) {
    await page.locator('#small').evaluate((el, [property, value]) => (el as HTMLElement).style.setProperty(property, value), [property, value]);
    const transformed = await daemon.request('chrome.approvalCapture', { tab: tab.id, selector: '#small' });
    assert.match(transformed.error?.message || '', /transformed/, `ASSERT_CAPTURE_TRANSFORMED: ${property}`);
    await page.locator('#small').evaluate((el, property) => (el as HTMLElement).style.removeProperty(property), property);
  }
  // Pin the checked Enter reference, then change focus to another button with
  // the same submission name before dispatch. No key may reach that new target.
  const focused = await call('chrome.describe', { tab: tab.id, selector: ':focus' });
  await page.evaluate(() => {
    document.querySelector('#far')!.setAttribute('aria-label', 'Pay now');
    document.querySelector<HTMLElement>('#far')!.focus({ preventScroll: true });
    document.addEventListener('keydown', () => document.body.dataset.keyDelivered = 'yes');
  });
  const movedFocus = await daemon.request('chrome.press', { tab: tab.id, key: 'Enter', selector: focused.selector,
    checkedDescription: { submitName: focused.submitName } });
  assert.match(movedFocus.error?.message || '', /Focused target changed/);
  assert.equal(await page.evaluate(() => document.body.dataset.keyDelivered), undefined, 'ASSERT_CAPTURE_ENTER_REFERENCE');
  // Real document context, including two document edges and an already-scrolled
  // viewport. Observers detect transient changes, not only the final position.
  const measurements = [];
  fs.mkdirSync(captureDirectory, { recursive: true });
  for (const [name, selector, scroll] of [
    ['small', '#small', 0], ['wide', '#wide', 0], ['top-left', '#top-left', 0],
    ['bottom-right', '#bottom-right', 0], ['scrolled', '#small', 1080],
    ['oversized', '#oversized', 0],
  ] as const) {
    await page.evaluate(scroll => { scrollTo(60, scroll); }, scroll);
    // Paint the fixture's deliberate scroll before installing observers. Hidden
    // tabs defer its scroll event until a paint; a timer/rAF cannot drain it.
    // This setup screenshot is discarded and never changes the active tab.
    await page.screenshot({ timeout: 3000 });
    const geometry = await page.locator(selector).evaluate(el => {
      const rect = el.getBoundingClientRect();
      return { x: rect.left + scrollX, y: rect.top + scrollY, width: rect.width, height: rect.height,
        documentWidth: Math.max(document.documentElement.scrollWidth, innerWidth),
        documentHeight: Math.max(document.documentElement.scrollHeight, innerHeight) };
    });
    await page.evaluate(() => {
      document.body.dataset.captureEvents = '';
      document.body.dataset.captureMutations = '';
      const events = ['scroll', 'focusin', 'focusout', 'click', 'input', 'keydown'];
      const record = (event: Event) => { document.body.dataset.captureEvents += event.type + ','; };
      const observer = new MutationObserver(records => {
        if (records.some(record => !(record.target === document.body && record.attributeName?.startsWith('data-capture'))))
          document.body.dataset.captureMutations = 'changed';
      });
      observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
      events.forEach(event => document.addEventListener(event, record, true));
      // Only the fixture owns this cleanup function, never the capture code.
      Object.assign(window, { endCaptureObservation: () => {
        observer.disconnect(); events.forEach(event => document.removeEventListener(event, record, true));
      } });
    });
    const initial = await page.evaluate(() => ({ x: scrollX, y: scrollY, focus: document.activeElement?.id, hidden: document.hidden }));
    const raw = await daemon.call('chrome.approvalCapture', { tab: tab.id, selector });
    assert.ok(isRecord(raw) && isRecord(raw.box), `ASSERT_CAPTURE_BOX: ${name}`);
    const shot = raw as unknown as ApprovalCapture;
    assert.deepEqual(await page.evaluate(() => ({ x: scrollX, y: scrollY, focus: document.activeElement?.id, hidden: document.hidden })), initial,
      `ASSERT_CAPTURE_NO_SCROLL: ${name}`);
    assert.deepEqual(await page.evaluate(() => [document.body.dataset.captureEvents, document.body.dataset.captureMutations]), ['', ''],
      `ASSERT_CAPTURE_NO_MUTATION: ${name}`);
    await page.evaluate(() => (window as unknown as { endCaptureObservation: () => void }).endCaptureObservation());
    assert.equal((await call('chrome.active')).id, active.id, `ASSERT_CAPTURE_BACKGROUND: ${name}`);
    const scale = shot.box.width / geometry.width;
    const region = { x: geometry.x - shot.box.x / scale, y: geometry.y - shot.box.y / scale,
      width: shot.width / scale, height: shot.height / scale };
    const expectedRegions = {
      small: [310, 1060, 700, 320], wide: [100, 1650, 1200, 480],
      'top-left': [0, 0, 418, 188], 'bottom-right': [982, 3412, 418, 188], scrolled: [310, 1060, 700, 320],
    };
    if (name === 'oversized') {
      // The 120px surround wins over both preferred caps; raster scaling must
      // retain the complete target even when integer JPEG dimensions round.
      [40, 2080, 1320, 740].forEach((value, index) => assert.ok(Math.abs(Object.values(region)[index] - value) < 1,
        `ASSERT_CAPTURE_REGION: oversized dimension ${index}`));
      assert.equal(shot.width, 1200, 'ASSERT_CAPTURE_DOWNSCALE');
      assert.ok(scale < 1, 'ASSERT_CAPTURE_DOWNSCALE: oversized raster is reduced');
    } else assert.deepEqual(Object.values(region), expectedRegions[name], `ASSERT_CAPTURE_REGION: ${name}`);
    assert.ok(shot.width <= 1200 && shot.height <= 720, `ASSERT_CAPTURE_LIMIT: ${name}`);
    assert.ok(region.x >= -1 && region.y >= -1 && region.x + region.width <= geometry.documentWidth + 1
      && region.y + region.height <= geometry.documentHeight + 1, `ASSERT_CAPTURE_DOCUMENT: ${name}`);
    const margins = [shot.box.x / scale, shot.box.y / scale,
      (shot.width - shot.box.x - shot.box.width) / scale, (shot.height - shot.box.y - shot.box.height) / scale];
    const available = [geometry.x, geometry.y, geometry.documentWidth - geometry.x - geometry.width,
      geometry.documentHeight - geometry.y - geometry.height];
    margins.forEach((margin, index) => assert.ok(margin >= Math.min(120, available[index]) - 1,
      `ASSERT_CAPTURE_CONTEXT: ${name} side ${index} has ${margin}px`));
    assert.ok(Math.abs(shot.box.height / scale - geometry.height) < 1, `ASSERT_CAPTURE_BOX: ${name} aspect ratio`);
    const pixel = await page.evaluate(async shot => {
      const bitmap = await createImageBitmap(await (await fetch(`data:image/jpeg;base64,${shot.data}`)).blob());
      const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d')!; ctx.drawImage(bitmap, 0, 0); bitmap.close();
      return [...ctx.getImageData(Math.floor(shot.box.x + shot.box.width * .2), Math.floor(shot.box.y + shot.box.height * .8), 1, 1).data];
    }, shot);
    const colour = name === 'wide' || name === 'oversized' ? [20, 170, 100] : [214, 35, 143];
    assert.ok(colour.every((component, index) => Math.abs(pixel[index] - component) < 12), `ASSERT_CAPTURE_COLOUR: ${name} ${pixel}`);
    const imagePath = path.join(captureDirectory, `${name}.jpg`);
    fs.writeFileSync(imagePath, Buffer.from(shot.data, 'base64'));
    const measurement = { name, imagePath, geometry, region, width: shot.width, height: shot.height, box: shot.box,
      targetImageShare: shot.box.width * shot.box.height / (shot.width * shot.height) };
    measurements.push(measurement);
    console.log(`CAPTURE_CONTEXT ${JSON.stringify(measurement)}`);
  }
  fs.writeFileSync(path.join(captureDirectory, 'measurements.json'), JSON.stringify(measurements, null, 2));
  pass('small, wide, document-edge and scrolled captures include real context without page input, focus, scroll or DOM changes');
  // Fixed/sticky captures stay inside the current viewport so CDP does not
  // repaint those controls at a different location in an expanded viewport.
  for (const position of ['fixed', 'sticky']) {
    await page.evaluate(position => {
      const el = document.querySelector<HTMLElement>('#near')!;
      el.style.position = position; el.style.top = '140px'; el.style.left = '260px';
      el.focus({ preventScroll: true }); scrollTo(0, 300);
    }, position);
    const initial = await page.evaluate(() => ({ y: scrollY, focus: document.activeElement?.id }));
    const raw = await daemon.call('chrome.approvalCapture', { tab: tab.id, selector: focused.selector });
    assert.ok(isRecord(raw) && isRecord(raw.box));
    const shot = raw as unknown as ApprovalCapture;
    const pixel = await page.evaluate(async shot => {
      const bitmap = await createImageBitmap(await (await fetch(`data:image/jpeg;base64,${shot.data}`)).blob());
      const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d')!; ctx.drawImage(bitmap, 0, 0); bitmap.close();
      return [...ctx.getImageData(Math.floor(shot.box.x + shot.box.width * .2), Math.floor(shot.box.y + shot.box.height * .8), 1, 1).data];
    }, shot);
    assert.ok([214, 35, 143].every((value, i) => Math.abs(value - pixel[i]) < 12), `ASSERT_CAPTURE_PINNED: ${position}: ${pixel}`);
    assert.deepEqual(await page.evaluate(() => ({ y: scrollY, focus: document.activeElement?.id })), initial);
    assert.equal((await call('chrome.active')).id, active.id);
  }
  await call('chrome.close', { tabs: [tab.id] });
  pass('approval JPEG target colours and boxes, including offscreen and focused targets, preserve scroll/focus/background');
  await pointPicture({ context, daemon, url, pass });
}

// POINT-PICTURE: a click at a point is pictured at that point, in the tab's own viewport, including a scrolled one, and
// only while the point still holds what the gate judged. Every refusal leaves the card without a picture, never the
// click without its checks (the click re-checks the same facts before its press).
export async function pointPicture({ context, daemon, url, pass, captureDirectory }: {
  context: BrowserContext; daemon: FakeDaemon; url: string; pass: (message: string) => void; captureDirectory?: string;
}) {
  const call = callsFor(daemon), active = await call('chrome.active');
  const tab = await call('chrome.open', { url: `${url}approval.html#point` });
  const page = await waitFor(() => context.pages().find(page => page.url() === `${url}approval.html#point`), 'point picture fixture page');
  await page.waitForLoadState('load');
  const background = [242, 236, 216];
  const near = (pixel: readonly number[], colour: readonly number[]) => colour.every((component, index) => Math.abs(pixel[index] - component) < 14);
  // What the gate binds for a point click (daemon.ts FRAME-BIND, TX-BIND), read from the same describe the broker uses.
  const checkedAt = async (at: { x: number; y: number }) => {
    const d = await daemon.call('chrome.describe', { tab: tab.id, at }) as Record<string, unknown>;
    assert.equal(typeof d.documentId, 'string', 'describe by point names its document');
    return { name: d.name, href: d.href, ...(Array.isArray(d.committed) ? { committed: d.committed } : {}),
      frame: { id: typeof d.frameId === 'number' ? d.frameId : 0, origin: d.origin, document: d.documentId },
      ...(typeof d.transaction === 'string' && d.transaction ? { transaction: d.transaction } : {}) };
  };
  const state = () => page.evaluate(() => ({ x: scrollX, y: scrollY, focus: document.activeElement?.id, hidden: document.hidden }));
  const sample = (shot: ApprovalCapture, points: [number, number][]) => page.evaluate(async ({ shot, points }) => {
    const bitmap = await createImageBitmap(await (await fetch(`data:image/jpeg;base64,${shot.data}`)).blob());
    const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d')!; ctx.drawImage(bitmap, 0, 0); bitmap.close();
    return { width: canvas.width, height: canvas.height,
      pixels: points.map(([x, y]) => [...ctx.getImageData(Math.floor(x), Math.floor(y), 1, 1).data]) };
  }, { shot, points });
  for (const [name, selector, scroll, colour] of [
    ['top', '#near', [0, 0], [214, 35, 143]],
    ['scrolled', '#small', [60, 1080], [214, 35, 143]],
    ['scrolled-wide', '#wide', [200, 1700], [20, 170, 100]],
    ['bottom-right-edge', '#bottom-right', [1400, 3600], [214, 35, 143]],
  ] as const) {
    await page.evaluate(([x, y]) => { scrollTo(x, y); }, scroll);
    await page.screenshot({ timeout: 3000 }); // Paint the deliberate scroll; discarded.
    const geometry = await page.locator(selector).evaluate(el => {
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height, viewWidth: document.documentElement.clientWidth, viewHeight: document.documentElement.clientHeight, scrollX, scrollY };
    });
    // A point inside the target away from its label, or near the viewport's edge for the edge case, so the mark is clamped into the picture.
    const at = name === 'bottom-right-edge'
      ? { x: Math.round(Math.min(geometry.left + geometry.width - 6, geometry.viewWidth - 3)), y: Math.round(Math.min(geometry.top + geometry.height - 6, geometry.viewHeight - 3)) }
      : { x: Math.round(geometry.left + geometry.width * .2), y: Math.round(geometry.top + geometry.height * .8) };
    assert.ok(at.x > geometry.left && at.y > geometry.top && at.x < geometry.viewWidth && at.y < geometry.viewHeight, `point fixture ${name} lies on its target ${JSON.stringify([at, geometry])}`);
    if (name !== 'top') assert.ok(geometry.scrollY > 0, `ASSERT_POINT_CAPTURE_SCROLLED: ${name} fixture is scrolled`);
    const checkedDescription = await checkedAt(at);
    const initial = await state();
    await page.evaluate(() => {
      document.body.dataset.captureEvents = '';
      const events = ['scroll', 'focusin', 'focusout', 'click', 'input', 'keydown', 'pointerdown', 'mousedown', 'mousemove'];
      const record = (event: Event) => { document.body.dataset.captureEvents += event.type + ','; };
      events.forEach(event => document.addEventListener(event, record, true));
      Object.assign(window, { endPointObservation: () => events.forEach(event => document.removeEventListener(event, record, true)) });
    });
    const raw = await daemon.call('chrome.approvalCapture', { tab: tab.id, at, checkedDescription });
    assert.ok(isRecord(raw) && isRecord(raw.box), `ASSERT_POINT_CAPTURE_BOX: ${name}`);
    const shot = raw as unknown as ApprovalCapture;
    assert.deepEqual(await state(), initial, `ASSERT_POINT_CAPTURE_NO_SCROLL: ${name}`);
    assert.equal(await page.evaluate(() => document.body.dataset.captureEvents), '', `ASSERT_POINT_CAPTURE_NO_INPUT: ${name}`);
    await page.evaluate(() => (window as unknown as { endPointObservation: () => void }).endPointObservation());
    assert.equal((await call('chrome.active')).id, active.id, `ASSERT_POINT_CAPTURE_BACKGROUND: ${name}`);
    assert.equal(shot.mimeType, 'image/jpeg');
    assert.ok(shot.width >= 1 && shot.height >= 1 && shot.width <= 1200 && shot.height <= 720, `ASSERT_POINT_CAPTURE_LIMIT: ${name}`);
    const { box } = shot;
    assert.ok(box.x >= 0 && box.y >= 0 && box.width > 0 && box.height > 0 && box.x + box.width <= shot.width + 0.01 && box.y + box.height <= shot.height + 0.01,
      `ASSERT_POINT_CAPTURE_BOX: ${name} mark inside the picture ${JSON.stringify(box)} in ${shot.width}x${shot.height}`);
    // Pixels per CSS pixel; the mark is 28 CSS pixels square around the point.
    const scale = box.width / 28;
    // Where the point itself is in the picture: the mark's centre unless the viewport edge clamped it.
    const pointInImage: [number, number] = name === 'bottom-right-edge'
      ? [shot.width - (geometry.viewWidth - at.x) * scale, shot.height - (geometry.viewHeight - at.y) * scale]
      : [box.x + box.width / 2, box.y + box.height / 2];
    assert.ok(pointInImage[0] >= box.x - 0.5 && pointInImage[0] <= box.x + box.width + 0.5 && pointInImage[1] >= box.y - 0.5 && pointInImage[1] <= box.y + box.height + 0.5,
      `ASSERT_POINT_CAPTURE_MARK: ${name} the point lies inside its mark ${JSON.stringify([pointInImage, box])}`);
    // Above the target's top edge is page background: the mark sits on the target, not merely on some pink.
    const above: [number, number] = [pointInImage[0], pointInImage[1] - (at.y - geometry.top + 12) * scale];
    const decoded = await sample(shot, above[1] >= 0 ? [pointInImage, above] : [pointInImage]);
    assert.equal(decoded.width, shot.width); assert.equal(decoded.height, shot.height);
    assert.ok(near(decoded.pixels[0], colour), `ASSERT_POINT_CAPTURE_COLOUR: ${name} point pixel ${decoded.pixels[0]} expected ${colour}`);
    if (decoded.pixels[1]) assert.ok(near(decoded.pixels[1], background), `ASSERT_POINT_CAPTURE_COLOUR: ${name} above the target ${decoded.pixels[1]} expected page background`);
    if (captureDirectory) {
      fs.mkdirSync(captureDirectory, { recursive: true });
      fs.writeFileSync(path.join(captureDirectory, `${name}.jpg`), Buffer.from(shot.data, 'base64'));
      fs.writeFileSync(path.join(captureDirectory, `${name}.json`), JSON.stringify({ at, scroll, width: shot.width, height: shot.height, box }));
    }
    console.log(`POINT_CAPTURE ${name} at=${JSON.stringify(at)} scroll=${JSON.stringify(scroll)} ${shot.width}x${shot.height} box=${JSON.stringify(box)}`);
  }
  pass('point picture: top, scrolled and edge points are marked on their own target without scroll, focus or input');
  // Refusals: each leaves the card without a picture.
  await page.evaluate(() => { scrollTo(60, 1080); });
  await page.screenshot({ timeout: 3000 });
  const small = await page.locator('#small').evaluate(el => { const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width * .2), y: Math.round(r.top + r.height * .8) }; });
  const checked = await checkedAt(small);
  const refused = async (params: Record<string, unknown>, pattern: RegExp, assertion: string) => {
    const reply = await daemon.request('chrome.approvalCapture', { tab: tab.id, ...params });
    assert.equal(reply.result, undefined, `${assertion}: no picture`);
    assert.match(reply.error?.message || '', pattern, `${assertion}: ${reply.error?.message}`);
  };
  await page.locator('#small').evaluate(el => el.setAttribute('aria-label', 'Keep forever'));
  await refused({ at: small, checkedDescription: checked }, /changed since it was checked/, 'ASSERT_POINT_CAPTURE_CHANGED');
  await page.locator('#small').evaluate(el => el.removeAttribute('aria-label'));
  await refused({ at: small, checkedDescription: { ...checked, frame: { ...checked.frame, document: 'another-document' } } }, /changed since it was checked/, 'ASSERT_POINT_CAPTURE_DOCUMENT');
  await refused({ at: small, checkedDescription: { ...checked, href: 'https://elsewhere.example/' } }, /changed since it was checked/, 'ASSERT_POINT_CAPTURE_CHANGED');
  await refused({ at: small, checkedDescription: { name: checked.name, href: checked.href } }, /changed since it was checked/, 'ASSERT_POINT_CAPTURE_UNBOUND');
  await refused({ at: small, to: { x: small.x + 40, y: small.y }, checkedDescription: checked }, /drag/, 'ASSERT_POINT_CAPTURE_DRAG');
  await refused({ at: { x: 5000, y: 10 }, checkedDescription: checked }, /outside the viewport/, 'ASSERT_POINT_CAPTURE_OUTSIDE');
  // The unchanged point is still pictured afterwards: the refusals above were the changes, not the page.
  assert.ok(isRecord(await daemon.call('chrome.approvalCapture', { tab: tab.id, at: small, checkedDescription: checked })), 'ASSERT_POINT_CAPTURE_CONTROL');
  assert.deepEqual(await page.evaluate(() => ({ x: scrollX, y: scrollY })), { x: 60, y: 1080 }, 'ASSERT_POINT_CAPTURE_NO_SCROLL: refusals');
  pass('point picture: a changed name, destination or document, an unbound point, a drag and an off-viewport point get no picture');

  // DRAG-PICTURE: a drag is pictured with both of its points marked, in a scrolled viewport, the region grown to hold
  // both; only while the start still holds what it picks up and the end the drop target the gate judged.
  // The bin is placed in this window's own viewport (its size differs between the emulated and the native window), far
  // enough from the card that the region must grow where the viewport allows it.
  const dragView = await page.evaluate(() => {
    scrollTo(0, 1100);
    const view = { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight };
    Object.assign(document.getElementById('drag-bin')!.style, { left: `${Math.round(view.width * .95) - 180}px`, top: `${1100 + Math.round(view.height * .9) - 70}px` });
    return view;
  });
  await page.screenshot({ timeout: 3000 });
  const spot = (selector: string, fx: number, fy: number) => page.locator(selector).evaluate((el, [fx, fy]) => {
    const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width * fx), y: Math.round(r.top + r.height * fy) };
  }, [fx, fy] as const);
  const dragAt = await spot('#drag-card', .15, .8), dragTo = await spot('#drag-bin', .85, .8); // Away from their labels.
  const dropOf = async (at: { x: number; y: number }) => {
    const d = await daemon.call('chrome.describe', { tab: tab.id, at }) as Record<string, unknown>;
    return { name: d.name as string, frame: { id: typeof d.frameId === 'number' ? d.frameId : 0, origin: d.origin as string, document: d.documentId as string } };
  };
  const dragChecked = { ...await checkedAt(dragAt), drop: await dropOf(dragTo) };
  assert.equal(dragChecked.drop.name, 'Trash', 'drag fixture: the end lands on the bin');
  const dragInitial = await state();
  const dragRaw = await daemon.call('chrome.approvalCapture', { tab: tab.id, at: dragAt, to: dragTo, checkedDescription: dragChecked });
  assert.ok(isRecord(dragRaw) && isRecord(dragRaw.drag) && dragRaw.box === undefined, 'ASSERT_DRAG_CAPTURE_MARKS: a drag has two marks and no lone box');
  const dragShot = dragRaw as unknown as DragCapture;
  assert.deepEqual(await state(), dragInitial, 'ASSERT_DRAG_CAPTURE_NO_SCROLL');
  assert.equal((await call('chrome.active')).id, active.id, 'ASSERT_DRAG_CAPTURE_BACKGROUND');
  assert.ok(dragShot.width <= 1200 && dragShot.height <= 720, 'ASSERT_DRAG_CAPTURE_LIMIT');
  for (const mark of [dragShot.drag.from, dragShot.drag.to])
    assert.ok(mark.x >= 0 && mark.y >= 0 && mark.width > 0 && mark.x + mark.width <= dragShot.width + 0.01 && mark.y + mark.height <= dragShot.height + 0.01,
      `ASSERT_DRAG_CAPTURE_MARKS: both marks inside the picture ${JSON.stringify(dragShot.drag)} in ${dragShot.width}x${dragShot.height}`);
  // The two marks are as far apart, and in the same direction, as the drag's two points (scaled into the picture).
  const dragScale = dragShot.drag.from.width / 28;
  const centreOf = (b: { x: number; y: number; width: number; height: number }): [number, number] => [b.x + b.width / 2, b.y + b.height / 2];
  const [fromX, fromY] = centreOf(dragShot.drag.from), [toX, toY] = centreOf(dragShot.drag.to);
  assert.ok(Math.abs((toX - fromX) - (dragTo.x - dragAt.x) * dragScale) < 2 && Math.abs((toY - fromY) - (dragTo.y - dragAt.y) * dragScale) < 2,
    `ASSERT_DRAG_CAPTURE_DIRECTION: from ${[fromX, fromY]} to ${[toX, toY]} for ${JSON.stringify([dragAt, dragTo])}`);
  // The region grew past the usual 720 by 420 CSS pixels to show 120 pixels of page around each end, never past the viewport.
  const grown = { width: Math.min(dragView.width, Math.max(720, Math.abs(dragTo.x - dragAt.x) + 240)), height: Math.min(dragView.height, Math.max(420, Math.abs(dragTo.y - dragAt.y) + 240)) };
  assert.ok(Math.abs(dragShot.width / dragScale - grown.width) < 2 && Math.abs(dragShot.height / dragScale - grown.height) < 2,
    `ASSERT_DRAG_CAPTURE_MARKS: the region holds both ends (${dragShot.width / dragScale}x${dragShot.height / dragScale} CSS px, expected ${JSON.stringify(grown)} in ${JSON.stringify(dragView)})`);
  assert.ok(grown.width > 720 || grown.height > 420 || dragView.width <= 720, 'drag fixture: the ends are far enough apart to grow the region');
  const dragPixels = await sample(dragShot as unknown as ApprovalCapture, [[fromX, fromY], [toX, toY], [fromX, fromY - (dragAt.y - (await spot('#drag-card', 0, 0)).y + 12) * dragScale]]);
  assert.ok(near(dragPixels.pixels[0], [40, 90, 220]), `ASSERT_DRAG_CAPTURE_COLOUR: the start mark is on the card ${dragPixels.pixels[0]}`);
  assert.ok(near(dragPixels.pixels[1], [240, 140, 20]), `ASSERT_DRAG_CAPTURE_COLOUR: the end mark is on the bin ${dragPixels.pixels[1]}`);
  assert.ok(near(dragPixels.pixels[2], background), `ASSERT_DRAG_CAPTURE_COLOUR: above the card is page background ${dragPixels.pixels[2]}`);
  if (captureDirectory) {
    fs.mkdirSync(captureDirectory, { recursive: true });
    fs.writeFileSync(path.join(captureDirectory, 'drag.jpg'), Buffer.from(dragShot.data, 'base64'));
    fs.writeFileSync(path.join(captureDirectory, 'drag.json'), JSON.stringify({ at: dragAt, to: dragTo, width: dragShot.width, height: dragShot.height, drag: dragShot.drag }));
  }
  console.log(`DRAG_CAPTURE at=${JSON.stringify(dragAt)} to=${JSON.stringify(dragTo)} ${dragShot.width}x${dragShot.height} drag=${JSON.stringify(dragShot.drag)}`);
  pass('drag picture: both points of a scrolled drag are marked on their own targets, without scroll, focus or input');
  // Refusals: a changed drop, an end on something else, an end in another document, an end off the viewport, a
  // changed start and a drag with no checked drop all leave the card without a picture.
  await page.locator('#drag-bin').evaluate(el => el.setAttribute('aria-label', 'Archive'));
  await refused({ at: dragAt, to: dragTo, checkedDescription: dragChecked }, /drop point changed since it was checked/, 'ASSERT_DRAG_CAPTURE_CHANGED');
  await page.locator('#drag-bin').evaluate(el => el.removeAttribute('aria-label'));
  await refused({ at: dragAt, to: { x: dragTo.x, y: dragTo.y - 120 }, checkedDescription: dragChecked }, /drop point changed since it was checked/, 'ASSERT_DRAG_CAPTURE_CHANGED');
  await refused({ at: dragAt, to: dragTo, checkedDescription: { ...dragChecked, drop: { ...dragChecked.drop, frame: { ...dragChecked.drop.frame, document: 'another-document' } } } },
    /drop point changed since it was checked/, 'ASSERT_DRAG_CAPTURE_DOCUMENT');
  await refused({ at: dragAt, to: { x: 5000, y: dragTo.y }, checkedDescription: dragChecked }, /outside the viewport/, 'ASSERT_DRAG_CAPTURE_OUTSIDE');
  await refused({ at: dragAt, to: dragTo, checkedDescription: { ...dragChecked, name: 'Something else' } }, /changed since it was checked/, 'ASSERT_DRAG_CAPTURE_START');
  await refused({ at: dragAt, to: dragTo, checkedDescription: { ...dragChecked, drop: undefined } }, /drag/, 'ASSERT_POINT_CAPTURE_DRAG');
  assert.ok(isRecord(await daemon.call('chrome.approvalCapture', { tab: tab.id, at: dragAt, to: dragTo, checkedDescription: dragChecked })), 'ASSERT_DRAG_CAPTURE_CONTROL');
  assert.deepEqual(await page.evaluate(() => ({ x: scrollX, y: scrollY })), { x: 0, y: 1100 }, 'ASSERT_DRAG_CAPTURE_NO_SCROLL: refusals');
  await call('chrome.close', { tabs: [tab.id] });
  pass('drag picture: a changed drop, a moved or off-viewport end, another document, a changed start and an unbound drop get no picture');
}
