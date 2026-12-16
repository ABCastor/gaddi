import type { BrowserContext } from 'playwright-core';
import type { FakeDaemon } from './fake-daemon.ts';
import assert from 'node:assert/strict';
import { callsFor } from './extension-types.ts';
import { waitFor } from './fake-daemon.ts';

// SANDBOX: there is no red band on sandbox pages any more (owner decision, 15 Dec 2026: it covered the top of the page),
// in a real Chrome with the real extension. Two things must hold: a page of a sandbox site never gets a band, and a band an
// older build left in an already-open page is swept away the first time the broker sends its sandbox list. The broker's own
// sandbox checks are unaffected and still tested in tests/fixtures/broker-checks.ts (ASSERT_SANDBOX).
export async function sandboxBandChecks({ context, daemon, url, pass }: {
  context: BrowserContext; daemon: FakeDaemon; url: string; pass: (label: string) => void;
}) {
  const call = callsFor(daemon);
  const site = new URL(url).origin;
  const tab = (await call('chrome.open', { url: `${url}next.html#sandbox`, group: '● Sandbox band · tests' })).id;
  const page = await waitFor(() => context.pages().find(p => p.url().endsWith('#sandbox')), 'sandbox band fixture');
  await page.waitForLoadState('load');
  const bands = () => page.evaluate(() => document.querySelectorAll('gaddi-sandbox-band').length);
  assert.equal(await bands(), 0, 'ASSERT_SANDBOX_BAND_GONE: no band before the site is a sandbox');

  // Stand-in for the band an older build left in a page that stays open across the update.
  await page.evaluate(() => document.documentElement.append(document.createElement('gaddi-sandbox-band')));
  assert.equal(await bands(), 1);
  assert.deepEqual(await call('chrome.sandbox', { sandbox: ['https://elsewhere.example', site] }), { sandbox: 2 });
  await waitFor(async () => (await bands()) === 0, 'ASSERT_SANDBOX_BAND_SWEPT: a band left by an older build is removed', 3000)
    .catch(async () => assert.fail(`ASSERT_SANDBOX_BAND_SWEPT: ${await bands()} band(s) left`));
  pass('SANDBOX: a band left in an open page by an older build is swept away');

  // The list is delivered and the page is a sandbox page; still no band, now or after a navigation or a list change.
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(await bands(), 0, 'ASSERT_SANDBOX_BAND_GONE: a sandbox page shows no band');
  await call('chrome.goto', { tab, url: `${url}next.html?again#sandbox` });
  await page.waitForLoadState('load');
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(await bands(), 0, 'ASSERT_SANDBOX_BAND_GONE: a new page of the sandbox shows no band');
  assert.deepEqual(await call('chrome.sandbox', { sandbox: [site] }), { sandbox: 1 });
  assert.deepEqual(await call('chrome.sandbox', { sandbox: [] }), { sandbox: 0 });
  assert.equal(await bands(), 0, 'ASSERT_SANDBOX_BAND_GONE: changing the list draws nothing');
  await call('chrome.close', { tabs: [tab] });
  pass('SANDBOX: a sandbox page, a new page of it and a list change draw no band');
}
