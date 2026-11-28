import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchChrome, getFirstPageTarget, attachToPage } from '../packages/cdp/dist/index.js';

test('launches Chrome, navigates a data: page, evaluates, and measures round-trips', { timeout: 120_000 }, async () => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'samen-cdp-test-'));
  try {
    const t0 = performance.now();
    const chrome = await launchChrome({ userDataDir, headless: true });
    const launchMs = performance.now() - t0;
    console.log(`launch time: ${launchMs.toFixed(0)} ms (pid ${chrome.pid})`);

    try {
      const target = await getFirstPageTarget(chrome.connection);
      const session = await attachToPage(chrome.connection, target.targetId);
      await session.send('Page.enable');

      const loaded = session.waitForEvent('Page.loadEventFired', () => true, 15_000);
      loaded.catch(() => {});
      const nav = await session.send('Page.navigate', { url: 'data:text/html,<h1>hi</h1>' });
      assert.equal(nav.errorText, undefined, `navigation failed: ${nav.errorText}`);
      await loaded;

      const heading = await session.send('Runtime.evaluate', {
        expression: "document.querySelector('h1').textContent",
        returnByValue: true,
      });
      assert.equal(heading.result.value, 'hi');

      const N = 50;
      const start = performance.now();
      for (let i = 0; i < N; i++) {
        const r = await session.send('Runtime.evaluate', { expression: '1+1', returnByValue: true });
        assert.equal(r.result.value, 2);
      }
      const avg = (performance.now() - start) / N;
      console.log(`Runtime.evaluate('1+1') round-trip average over ${N}: ${avg.toFixed(3)} ms`);
    } finally {
      await chrome.close();
    }
  } finally {
    await rm(userDataDir, { recursive: true, force: true, maxRetries: 5 });
  }
});
