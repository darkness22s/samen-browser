// Workload definitions and the runner. Every workload runs the same steps and assertions on both systems.
// Timing covers only `act`. `setup` and `check` run untimed around it. A check that fails marks the iteration
// as failed. Its latency is kept in the raw data but excluded from latency statistics.
import { chromeTable, treeWorkingSet } from './rss.mjs';
import { round1, sleep, withTimeout } from './stats.mjs';

export const ACTION_TIMEOUT_MS = 30_000;
export const TYPE_TEXT = 'abcdefghij'.repeat(4); // exactly 40 characters
export const LOGIN = { email: 'test-user@example.test', password: 'fixture-pass-123' };
export const REAL_WEB = ['https://example.com/', 'https://sparky.llc/'];

/** Scales a default run count by --runs / 20. Never below 3. */
export const scaleRuns = (n, scale = 1) => Math.max(3, Math.round(n * scale));

const expect = (cond, detail) => {
  if (!cond) throw new Error(`assertion failed: ${detail}`);
};

/** Fixed workloads: persistent browser per workload, or a fresh browser per iteration when mode is 'fresh'. */
export function fixedWorkloads(fx) {
  const u = (p) => `${fx.base}/${p}`;
  return [
    {
      id: 'navigate',
      title: 'Navigate to form.html',
      runs: 20,
      mode: 'persistent',
      systems: ['samen', 'playwright', 'puppeteer', 'floor'],
      act: (s) => s.goto(u('form.html'), 'load'),
      check: async (s, c) => {
        c.result = await s.evaluate('document.title');
        expect(c.result === 'Form fixture', `title ${JSON.stringify(c.result)}`);
      },
    },
    {
      id: 'snapshot-form',
      title: 'Snapshot / ariaSnapshot: form.html',
      runs: 20,
      mode: 'persistent',
      systems: ['samen', 'playwright', 'puppeteer'],
      setup: (s) => s.goto(u('form.html'), 'load'),
      act: async (s, c) => {
        c.text = await s.snapshot();
      },
      check: (s, c) => {
        expect(c.text.includes('Form fixture'), 'snapshot misses page heading');
        c.chars = c.text.length;
      },
    },
    {
      id: 'snapshot-long',
      title: 'Snapshot / ariaSnapshot: long page (~3k DOM nodes)',
      runs: 20,
      mode: 'persistent',
      systems: ['samen', 'playwright', 'puppeteer'],
      setup: async (s, c) => {
        await s.goto(u('long.html'), 'load');
        c.dom = await s.evaluate('document.querySelectorAll("*").length');
      },
      act: async (s, c) => {
        c.text = await s.snapshot();
      },
      check: (s, c) => {
        expect(c.text.includes('LONG-PAGE-MARKER'), 'snapshot misses marker text');
        c.chars = c.text.length;
      },
    },
    {
      id: 'click',
      title: 'Click #go on form.html',
      runs: 20,
      mode: 'persistent',
      systems: ['samen', 'playwright', 'puppeteer', 'floor'],
      setup: (s) => s.goto(u('form.html'), 'load'),
      act: (s) => s.click('#go'),
      check: async (s, c) => {
        c.result = await s.evaluate("document.getElementById('out').textContent");
        expect(c.result === 'clicked', `out ${JSON.stringify(c.result)}`);
      },
    },
    {
      id: 'type',
      title: 'Type 40 chars into #email',
      runs: 20,
      mode: 'persistent',
      systems: ['samen', 'playwright', 'puppeteer', 'floor'],
      setup: (s) => s.goto(u('form.html'), 'load'),
      act: (s) => s.type('#email', TYPE_TEXT),
      check: async (s) => {
        const v = await s.evaluate("document.getElementById('email').value");
        expect(v === TYPE_TEXT, `value ${JSON.stringify(v)}`);
      },
    },
    {
      id: 'form-flow',
      title: 'Login flow: login.html to account.html (type, type, click)',
      runs: 10,
      mode: 'fresh',
      systems: ['samen', 'playwright', 'puppeteer', 'floor'],
      act: async (s) => {
        await s.goto(u('login.html'), 'load');
        await s.type('#email', LOGIN.email);
        await s.type('#password', LOGIN.password);
        await s.click('button[type="submit"]');
        await s.waitForText('Welcome', 10000);
      },
      check: async (s) => {
        const ok = await s.evaluate(
          "location.pathname.endsWith('/account.html') && document.body.textContent.includes('Welcome')",
        );
        expect(ok === true, 'not on account.html with Welcome');
      },
    },
    {
      id: 'login-bonus',
      title: 'BONUS Samen one-call login (vault credential)',
      runs: 10,
      mode: 'fresh',
      systems: ['samen'],
      setup: async (s, c) => {
        await s.goto(u('login.html'), 'load');
        c.cred = await s.addCredential({
          site: '127.0.0.1',
          username: LOGIN.email,
          password: LOGIN.password,
          label: 'eval fixture',
        });
      },
      act: async (s, c) => {
        await s.loginWithCredential(c.cred.id);
        await s.waitForText('Welcome', 10000);
      },
      check: async (s) => {
        const ok = await s.evaluate("location.pathname.endsWith('/account.html')");
        expect(ok === true, 'not on account.html');
      },
    },
    {
      id: 'spa-wait',
      title: 'Wait for dynamic content (SPA renders at 300 ms)',
      runs: 20,
      mode: 'persistent',
      systems: ['samen', 'playwright', 'puppeteer', 'floor'],
      act: async (s) => {
        await s.goto(u('spa.html'), 'domcontentloaded');
        await s.waitForText('SPA content ready', 10000);
      },
      check: async (s) => {
        const ok = await s.evaluate("!!document.getElementById('ready')");
        expect(ok === true, 'ready element missing');
      },
    },
    {
      id: 'shadow-click',
      title: 'Click button inside open shadow DOM',
      runs: 20,
      mode: 'persistent',
      systems: ['samen', 'playwright', 'puppeteer'],
      setup: (s) => s.goto(u('shadow.html'), 'load'),
      act: (s) => s.click('#shadow-btn'),
      check: async (s, c) => {
        c.result = await s.evaluate("document.getElementById('out').textContent");
        expect(c.result === 'shadow-clicked', `out ${JSON.stringify(c.result)}`);
      },
    },
    {
      id: 'screenshot',
      title: 'Viewport screenshot, JPEG q70',
      runs: 20,
      mode: 'persistent',
      systems: ['samen', 'playwright', 'puppeteer', 'floor'],
      setup: (s) => s.goto(u('form.html'), 'load'),
      act: async (s, c) => {
        c.result = await s.screenshot(70);
      },
      check: (s, c) => {
        expect(c.result.startsWith('/9j/') && c.result.length > 1000, 'not a JPEG');
        c.extra = { jpegBytes: Math.round((c.result.length * 3) / 4) };
      },
    },
    {
      id: 'evaluate',
      title: 'Evaluate 1+1 (round trip)',
      runs: 100,
      mode: 'persistent',
      systems: ['samen', 'playwright', 'puppeteer', 'floor'],
      setup: (s) => s.goto(u('form.html'), 'load'),
      act: async (s, c) => {
        c.result = await s.evaluate('1+1');
      },
      check: (s, c) => expect(c.result === 2, `result ${JSON.stringify(c.result)}`),
    },
    {
      id: 'popup',
      title: 'Popup: click target=_blank link, switch tab, read title',
      runs: 10,
      mode: 'fresh',
      systems: ['samen', 'playwright', 'puppeteer'],
      setup: (s) => s.goto(u('form.html'), 'load'),
      act: async (s, c) => {
        c.result = await s.clickPopup('#popup-link');
      },
      check: (s, c) => expect(c.result === 'Popup page', `title ${JSON.stringify(c.result)}`),
    },
    {
      id: 'agent-task',
      title: 'Agent task: navigate, snapshot, type 2 fields, click, wait for result, snapshot',
      runs: 20,
      mode: 'persistent',
      systems: ['samen', 'playwright', 'puppeteer', 'floor'],
      act: async (s, c) => {
        await s.goto(u('login.html'), 'load');
        c.before = await s.snapshot();
        await s.type('#email', LOGIN.email);
        await s.type('#password', LOGIN.password);
        await s.click('button[type="submit"]');
        await s.waitForText('Welcome', 10000);
        c.after = await s.snapshot();
      },
      check: async (s, c) => {
        expect(c.before.length > 20, 'login snapshot is empty');
        expect(c.after.includes('Welcome'), 'result snapshot misses Welcome');
        const ok = await s.evaluate("location.pathname.endsWith('/account.html')");
        expect(ok === true, 'not on account.html');
      },
    },
  ];
}

/** Iteration: setup (untimed), act (timed), check (untimed). */
async function runIteration(w, s) {
  const c = { extra: {} };
  const rec = { ms: null, ok: false, error: null };
  try {
    if (w.setup) await withTimeout(Promise.resolve(w.setup(s, c)), ACTION_TIMEOUT_MS, 'setup');
    const t0 = performance.now();
    await withTimeout(Promise.resolve(w.act(s, c)), ACTION_TIMEOUT_MS, w.id);
    rec.ms = round1(performance.now() - t0);
    await withTimeout(Promise.resolve(w.check(s, c)), ACTION_TIMEOUT_MS, 'check');
    rec.ok = true;
  } catch (err) {
    rec.error = String(err?.message ?? err).slice(0, 300);
  }
  if (c.chars !== undefined) rec.chars = c.chars;
  if (c.dom !== undefined) rec.dom = c.dom;
  if (Object.keys(c.extra).length) rec.extra = c.extra;
  return rec;
}

/** Run a fixed workload on one driver. Returns iteration records (warm-up excluded). */
export async function runFixed(w, driver, { quick, round, scale = 1 }) {
  const runs = quick ? Math.min(w.runs, 3) : scaleRuns(w.runs, scale);
  const out = [];
  const tag = (rec) => ({ round, ...rec });
  if (w.mode === 'fresh') {
    for (let i = -1; i < runs; i++) {
      let s;
      try {
        s = await withTimeout(driver.launch(), ACTION_TIMEOUT_MS, 'launch');
      } catch (err) {
        if (i >= 0) out.push(tag({ ms: null, ok: false, error: `launch: ${err.message}` }));
        continue;
      }
      try {
        const rec = await runIteration(w, s);
        if (i >= 0) out.push(tag(rec));
      } finally {
        await s.close().catch(() => {});
      }
    }
    return out;
  }
  let s;
  try {
    s = await withTimeout(driver.launch(), ACTION_TIMEOUT_MS, 'launch');
  } catch (err) {
    for (let i = 0; i < runs; i++) out.push(tag({ ms: null, ok: false, error: `launch: ${err.message}` }));
    return out;
  }
  try {
    await runIteration(w, s); // warm-up, not recorded
    for (let i = 0; i < runs; i++) out.push(tag(await runIteration(w, s)));
  } finally {
    await s.close().catch(() => {});
  }
  return out;
}

/** Cold start: launch the browser and load form.html; the clock covers launch through the page's load event. */
export async function runColdStart({ driver, fx, quick, round, scale = 1 }) {
  const runs = quick ? 2 : scaleRuns(10, scale);
  const out = [];
  for (let i = -1; i < runs; i++) {
    let t0 = performance.now();
    let s = null;
    let rec;
    try {
      // Drivers with prepare()/open() get their manager (and any warm pool) before the clock starts.
      const prepared = driver.prepare ? await withTimeout(driver.prepare(), ACTION_TIMEOUT_MS, 'prepare') : null;
      t0 = performance.now();
      s = await withTimeout(driver.open ? driver.open(prepared) : driver.launch(), ACTION_TIMEOUT_MS, 'launch');
      await withTimeout(s.goto(`${fx.base}/form.html`, 'load'), ACTION_TIMEOUT_MS, 'first navigate');
      const ms = performance.now() - t0;
      const title = await s.evaluate('document.title');
      expect(title === 'Form fixture', `title ${JSON.stringify(title)}`);
      rec = { ms: round1(ms), ok: true, error: null };
    } catch (err) {
      rec = { ms: null, ok: false, error: String(err?.message ?? err).slice(0, 300) };
    } finally {
      if (s) await s.close().catch(() => {});
    }
    if (i >= 0) out.push({ round, ...rec });
  }
  return out;
}

/** Samples total working set of the Chrome trees a driver owns, while a function runs. */
export function startRssSampler(driver, intervalMs = 400) {
  const state = { peak: 0, samples: 0, stop: false };
  const sampleOnce = async () => {
    const table = await chromeTable();
    const roots = driver.ownedRoots(table);
    if (!roots.length) return;
    const { bytes } = treeWorkingSet(roots, table);
    state.peak = Math.max(state.peak, bytes);
    state.samples++;
  };
  const loop = (async () => {
    while (!state.stop) {
      await sampleOnce().catch(() => {});
      await sleep(intervalMs);
    }
  })();
  return {
    sampleOnce,
    async stop() {
      state.stop = true;
      await loop;
      return state;
    },
  };
}

/**
 * Parallel: five browsers launched at once, each does navigate + snapshot + click. Wall time covers launch
 * through the last click. Peak RSS is the sum of the working sets of the Chrome trees this run started.
 */
export async function runParallel({ driver, fx, quick, round, scale = 1 }) {
  const N = 5;
  const runs = quick ? 1 : scaleRuns(3, scale);
  const out = [];
  for (let i = -1; i < runs; i++) {
    // Untimed: Samen takes one manager for all five cans (one daemon, five agents); its pool, if any, is full before the
    // clock starts. Drivers without prepare()/open() launch five independent browsers, as before.
    const handle = driver.prepare ? await withTimeout(driver.prepare(), ACTION_TIMEOUT_MS, "prepare") : null;
    const sampler = startRssSampler(driver);
    const t0 = performance.now();
    const launched = await Promise.allSettled(
      Array.from({ length: N }, () => (driver.open ? driver.open(handle) : driver.launch())),
    );
    const sessions = launched.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    const work = await Promise.allSettled(
      sessions.map(async (s) => {
        await withTimeout(s.goto(`${fx.base}/form.html`, 'load'), ACTION_TIMEOUT_MS, 'navigate');
        await withTimeout(s.snapshot(), ACTION_TIMEOUT_MS, 'snapshot');
        await withTimeout(s.click('#go'), ACTION_TIMEOUT_MS, 'click');
      }),
    );
    const wall = performance.now() - t0;
    await sampler.sampleOnce().catch(() => {});
    const { peak, samples } = await sampler.stop();
    const failures = [...launched, ...work].filter((r) => r.status === 'rejected').map((r) => r.reason?.message);
    let verified = 0;
    for (const s of sessions) {
      try {
        if ((await s.evaluate("document.getElementById('out').textContent")) === 'clicked') verified++;
      } catch {
        // counted as not verified
      }
    }
    await Promise.allSettled(sessions.map((s) => s.close()));
    if (handle?.closeAll) await handle.closeAll('parallel done').catch(() => {});
    if (i < 0) continue; // warm-up
    const ok = verified === N && failures.length === 0;
    out.push({
      round,
      ms: ok ? round1(wall) : null,
      ok,
      error: ok ? null : `${N - verified} of ${N} not verified; ${failures.slice(0, 2).join(' | ')}`.slice(0, 300),
      extra: { peakRssMB: round1(peak / 1048576), rssSamples: samples, browsers: N },
    });
  }
  return out;
}

/** Real web track: navigate + full snapshot, network-dependent. */
export async function runWeb({ driver, url, quick, round, scale = 1 }) {
  const runs = quick ? 1 : scaleRuns(5, scale);
  const out = [];
  let s;
  try {
    s = await withTimeout(driver.launch(), ACTION_TIMEOUT_MS, 'launch');
  } catch (err) {
    for (let i = 0; i < runs; i++) out.push({ round, ms: null, ok: false, error: `launch: ${err.message}` });
    return out;
  }
  try {
    for (let i = -1; i < runs; i++) {
      const rec = { round, ms: null, ok: false, error: null };
      try {
        const t0 = performance.now();
        await withTimeout(s.goto(url, 'load'), ACTION_TIMEOUT_MS, 'navigate');
        const text = await withTimeout(s.snapshot(), ACTION_TIMEOUT_MS, 'snapshot');
        rec.ms = round1(performance.now() - t0);
        expect(typeof text === 'string' && text.length > 20, 'snapshot empty');
        rec.chars = text.length;
        rec.ok = true;
      } catch (err) {
        rec.error = String(err?.message ?? err).slice(0, 300);
      }
      if (i >= 0) out.push(rec);
    }
  } finally {
    await s.close().catch(() => {});
  }
  return out;
}
