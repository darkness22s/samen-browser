// Two adapters with the same session interface. Each method is one agent-level operation.
// Timing wraps these methods in the workload runner, so adapters must not add hidden work.
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import puppeteer from 'puppeteer-core';
import { sleep } from './stats.mjs';
import { chromeTable } from './rss.mjs';

export const VIEWPORT = { width: 1280, height: 800 };

async function pollPopupTitle(evaluate) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const st = await evaluate('({ r: document.readyState, t: document.title })');
    if (st.r === 'complete' && st.t) return st.t;
    if (Date.now() > deadline) throw new Error(`popup not ready: ${JSON.stringify(st)}`);
    await sleep(10);
  }
}

/**
 * Samen driver: in-process BoxManager from packages/core/dist (no daemon, no MCP). One manager per session,
 * so each session's Chrome PID is known exactly. The daemon on port 47821 is never contacted.
 */
export function samenDriver(core, { pool = 0 } = {}) {
  // pool: pre-launched cans kept by the manager (0 = pool off). The settings cap is 4.
  const owned = new Set(); // Chrome root PIDs this harness started and has not closed
  // One session on a manager: create a can and return the adapter. Timed by the caller where it matters.
  const session = async (manager) => {
    const info = await manager.create({ name: 'eval' });
    for (const pid of manager.processIds()) owned.add(pid);
    const id = info.id;
    const act = async (name, args = {}) => {
      const r = await manager.action(id, name, args);
      if (!r.ok) throw new Error(`${name}: ${r.error}`);
      return r.result;
    };
    const evaluate = (expression) => act('evaluate', { expression });
    return {
      kind: 'samen',
      goto: (url, waitUntil = 'load') => act('navigate', { url, waitUntil }),
      snapshot: (maxChars = 1_000_000) => act('snapshot', { maxChars }),
      click: (selector) => act('click', { selector }),
      type: (selector, text) => act('type', { selector, text, clear: true }),
      waitForText: (text, timeoutMs = 10000) => act('wait_for', { text, timeoutMs }),
      evaluate,
      // Samen returns { data: <base64 jpeg> }
      screenshot: async (quality = 70) => (await act('screenshot', { quality, fullPage: false })).data,
      // Click a link that opens a new tab, switch to the newest tab, and return its title once loaded.
      clickPopup: async (selector) => {
        await act('click', { selector });
        const deadline = Date.now() + 5000;
        let tabs = [];
        while (Date.now() < deadline) {
          tabs = await act('tabs_list');
          if (tabs.length > 1) break;
          await sleep(10);
        }
        if (tabs.length < 2) throw new Error('no popup tab appeared');
        await act('tab_switch', { index: tabs[tabs.length - 1].index });
        return pollPopupTitle(evaluate);
      },
      // Bonus: one-call login with a vault credential (Samen only).
      addCredential: (input) => manager.vault.add(input),
      loginWithCredential: (credentialId) => act('login', { credentialId }),
      close: async () => {
        const pids = manager.processIds();
        await manager.closeAll('eval finished');
        for (const pid of pids) owned.delete(pid);
      },
    };
  };
  return {
    id: pool ? `samen-pool${pool === 2 ? '' : pool}` : 'samen',
    label: pool ? `Samen (warm pool of ${pool})` : 'Samen',
    /**
     * Untimed: a manager ready to create a can. With the pool, the pool is full first, so the timed create() takes a
     * pre-launched can. Without it, the pool is off, so the timed create() launches Chrome.
     */
    async prepare() {
      const manager = new core.BoxManager();
      if (pool) {
        manager.settings.update({ warmPool: pool });
        manager.warm();
        const deadline = Date.now() + 30_000;
        while (manager.poolSize() < pool) {
          if (Date.now() > deadline) throw new Error('warm pool did not fill');
          await sleep(20);
        }
      } else {
        manager.settings.update({ warmPool: 0 });
      }
      return manager;
    },
    /** Timed by the caller: create a can on a prepared manager and return its session. */
    open: (manager) => session(manager),
    /** A session on a fresh manager (prepare and open together). */
    async launch() {
      return session(await this.prepare());
    },
    ownedRoots: (table) => table.filter((r) => owned.has(r.pid)).map((r) => r.pid),
  };
}

/** Playwright driver: playwright-core on the same Chrome binary, headless, same viewport, fresh profile. */
export function playwrightDriver({ chromePath }) {
  const markers = []; // unique argv marker per browser, so its processes can be found and counted
  return {
    id: 'playwright',
    label: 'Playwright',
    async launch() {
      const marker = `--samen-eval-marker=${randomUUID()}`;
      markers.push(marker);
      const browser = await chromium.launch({ executablePath: chromePath, headless: true, args: [marker] });
      const context = await browser.newContext({ viewport: VIEWPORT });
      const page = await context.newPage();
      const evaluate = (expression) => page.evaluate(expression);
      return {
        kind: 'playwright',
        goto: async (url, waitUntil = 'load') => {
          await page.goto(url, { waitUntil });
        },
        snapshot: () => page.locator('body').ariaSnapshot(),
        click: (selector) => page.click(selector),
        type: (selector, text) => page.locator(selector).fill(text),
        waitForText: (text, timeoutMs = 10000) =>
          page.getByText(text).first().waitFor({ state: 'visible', timeout: timeoutMs }),
        evaluate,
        screenshot: async (quality = 70) => (await page.screenshot({ type: 'jpeg', quality })).toString('base64'),
        clickPopup: async (selector) => {
          const [popup] = await Promise.all([context.waitForEvent('page'), page.click(selector)]);
          await popup.waitForLoadState('load');
          return popup.title();
        },
        close: () => browser.close(),
      };
    },
    ownedRoots: (table) =>
      table.filter((r) => markers.some((m) => r.cmd.includes(m)) && !r.cmd.includes('--type=')).map((r) => r.pid),
  };
}

/**
 * Puppeteer driver: puppeteer-core on the same Chrome binary, headless, same viewport, fresh temp profile per browser.
 * Snapshot is the accessibility tree (page.accessibility.snapshot, flattened to role/name lines). Type is
 * locator.fill(), the same operation as the Playwright row. Waiting for text polls in the page (waitForFunction).
 */
export function puppeteerDriver({ chromePath }) {
  const markers = [];
  return {
    id: 'puppeteer',
    label: 'Puppeteer',
    async launch() {
      const marker = `--samen-eval-marker=${randomUUID()}`;
      markers.push(marker);
      const browser = await puppeteer.launch({
        executablePath: chromePath,
        headless: true,
        args: [marker],
        defaultViewport: VIEWPORT,
      });
      const page = await browser.newPage();
      const evaluate = (expression) => page.evaluate(expression);
      return {
        kind: 'puppeteer',
        goto: (url, waitUntil = 'load') => page.goto(url, { waitUntil }),
        snapshot: async () => {
          const tree = await page.accessibility.snapshot({ interestingOnly: true });
          const lines = [];
          const walk = (node, depth) => {
            if (!node) return;
            if (node.name || node.value) lines.push(`${'  '.repeat(depth)}${node.role} "${node.name ?? ''}"${node.value ? ` = ${node.value}` : ''}`);
            for (const c of node.children ?? []) walk(c, depth + 1);
          };
          walk(tree, 0);
          return lines.join('\n');
        },
        click: (selector) => page.locator(selector).click(),
        type: (selector, text) => page.locator(selector).fill(text),
        waitForText: (text, timeoutMs = 10000) =>
          page.waitForFunction((t) => !!document.body && document.body.innerText.includes(t), { timeout: timeoutMs, polling: 'raf' }, text),
        evaluate,
        screenshot: async (quality = 70) => page.screenshot({ type: 'jpeg', quality, encoding: 'base64' }),
        clickPopup: async (selector) => {
          const [popupTarget] = await Promise.all([
            new Promise((res) => browser.once('targetcreated', res)),
            page.locator(selector).click(),
          ]);
          const popup = await popupTarget.page();
          await popup.waitForFunction(() => document.readyState === 'complete' && !!document.title, { timeout: 5000 });
          return popup.title();
        },
        close: () => browser.close(),
      };
    },
    ownedRoots: (table) =>
      table.filter((r) => markers.some((m) => r.cmd.includes(m)) && !r.cmd.includes('--type=')).map((r) => r.pid),
  };
}

/**
 * Floor driver: raw CDP on the same Chrome, with the fewest protocol steps each operation needs. It is what a
 * client with no library on top of CDP could reach for the same steps. Each method is one agent-level operation,
 * like the other drivers. A lookup of the element's point is one evaluate, as in Samen. Waiting for text polls
 * every 5 ms, because raw CDP has no other event for a DOM change. Floors are not Samen features: they show how
 * much of a workload Chrome and the page cost before any library does work.
 */
export function floorDriver({ cdp, chromePath }) {
  return {
    id: 'floor',
    label: 'Raw CDP floor',
    async launch() {
      // Same launch as a headless Samen can: no startup window, the page is created below.
      const ch = await cdp.launchChrome({
        userDataDir: mkdtempSync(join(tmpdir(), 'samen-floor-')),
        headless: true,
        startupWindow: false,
        executablePath: chromePath,
      });
      const c = ch.connection;
      const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
      const s = (m, p = {}) => c.send(m, p, sessionId);
      await s('Page.enable');
      await s('Runtime.enable');
      const evaluate = async (expression) => {
        const r = await s('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.text ?? 'evaluate failed');
        return r.result?.value ?? null;
      };
      const pointOf = (sel) =>
        evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null;
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      return {
        kind: 'floor',
        goto: (url, waitUntil = 'load') => {
          const event = waitUntil === 'domcontentloaded' ? 'Page.domContentEventFired' : 'Page.loadEventFired';
          const loaded = c.waitForEvent(event, () => true, sessionId, 15_000);
          // Handled at once: if the wait times out before navigate settles, it must not be an unhandled rejection
          // (that killed the whole process in CI). The rejection still reaches the caller through the chain below.
          loaded.catch(() => {});
          return s('Page.navigate', { url }).then(() => loaded);
        },
        evaluate,
        click: async (sel) => {
          const p = await pointOf(sel);
          if (!p) throw new Error(`no element ${sel}`);
          // Same ordering as Samen: the move is not awaited (its answer waits for a frame on a new hover target).
          s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y }).catch(() => {});
          await Promise.all([
            s('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', buttons: 1, clickCount: 1 }),
            s('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', buttons: 0, clickCount: 1 }),
          ]);
        },
        type: async (sel, text) => {
          const ok = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false;
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); el.focus(); el.select(); return true; })()`);
          if (!ok) throw new Error(`no element ${sel}`);
          await s('Input.insertText', { text });
        },
        waitForText: async (text, timeoutMs = 10000) => {
          const deadline = Date.now() + timeoutMs;
          for (;;) {
            if (await evaluate(`!!document.body && document.body.innerText.includes(${JSON.stringify(text)})`)) return;
            if (Date.now() > deadline) throw new Error(`text not found: ${text}`);
            await sleep(5);
          }
        },
        // The cheapest raw way to read the page's text. A stand-in for a snapshot, not the same output.
        snapshot: () => evaluate('document.body ? document.body.innerText : ""'),
        screenshot: async (quality = 70) => (await s('Page.captureScreenshot', { format: 'jpeg', quality, fromSurface: true })).data,
        close: () => ch.close(),
      };
    },
    ownedRoots: () => [],
  };
}
