// Builds the JSON summary and the Markdown report from raw iteration records.
import { summarize, round1 } from './stats.mjs';

const fmt = (x, digits = 1) => (x === null || x === undefined ? 'n/a' : Number(x).toFixed(digits));
const pct = (x) => (x === null || x === undefined ? 'n/a' : `${Math.round(x * 100)}%`);
const ratio = (num, den) => (num && den ? num / den : null);
const times = (x) => (x === null ? 'n/a' : `${x.toFixed(2)}×`);

const SYSTEMS = ['samen', 'samen-pool', 'samen-pool4', 'playwright', 'puppeteer', 'floor'];
const LABEL = {
  samen: 'Samen',
  'samen-pool': 'Samen (warm pool 2)',
  'samen-pool4': 'Samen (warm pool 4)',
  playwright: 'Playwright',
  puppeteer: 'Puppeteer',
  floor: 'Raw CDP floor',
};
// Workloads left out of the headline geometric mean: no Playwright counterpart (bonus row), or a pool row whose
// Playwright baseline is the unpooled cold start (reported next to it, not averaged in).
const NOT_IN_GEOMEAN = new Set(['login-bonus', 'cold-start-pool', 'parallel-pool2', 'parallel-pool4']);
// Pool rows that share the Playwright and floor baselines of an unpooled row (see buildSummary).
const BASELINE_FROM = { 'cold-start-pool': 'cold-start', 'parallel-pool2': 'parallel', 'parallel-pool4': 'parallel' };

/**
 * Speedup = Playwright median / Samen median (above 1: Samen faster). "Samen vs floor" = Samen median / floor median
 * (1.00 means Samen is as fast as the raw CDP steps; below 1 is impossible for the same steps).
 */
export function buildSummary(store) {
  const workloads = {};
  for (const [id, entry] of Object.entries(store.workloads)) {
    workloads[id] = { title: entry.title, kind: entry.kind, systems: {} };
    for (const sys of SYSTEMS) {
      const recs = entry[sys];
      if (!recs) continue;
      const s = summarize(recs);
      const chars = recs.filter((r) => r.ok && typeof r.chars === 'number').map((r) => r.chars);
      const peak = recs.filter((r) => r.ok && r.extra?.peakRssMB).map((r) => r.extra.peakRssMB);
      workloads[id].systems[sys] = {
        ...s,
        median: round1(s.median),
        p95: round1(s.p95),
        min: round1(s.min),
        mean: round1(s.mean),
        successRate: s.successRate,
        chars: chars.length ? chars[Math.floor(chars.length / 2)] : null,
        peakRssMB: peak.length ? Math.max(...peak) : null,
      };
    }
    const sy = workloads[id].systems;
    // The pool row has no Playwright run of its own: Playwright has no pool, so its unpooled cold start is the baseline.
    if (BASELINE_FROM[id]) {
      const base = BASELINE_FROM[id];
      for (const sys of ['playwright', 'floor']) {
        const recs = store.workloads[base]?.[sys];
        if (recs && !sy[sys]) {
          const sum2 = summarize(recs);
          sy[sys] = { ...sum2, median: round1(sum2.median), p95: round1(sum2.p95) };
        }
      }
    }
    const own = sy.samen ?? sy['samen-pool'] ?? sy['samen-pool4'];
    workloads[id].speedup = own && sy.playwright ? round2(ratio(sy.playwright.median, own.median)) : null;
    workloads[id].vsFloor = own && sy.floor ? round2(ratio(own.median, sy.floor.median)) : null;
    // The most any driver on this Chrome can reach: Playwright's time over the raw floor's time.
    workloads[id].maxPossible = sy.playwright && sy.floor ? round2(ratio(sy.playwright.median, sy.floor.median)) : null;
  }
  const geo = geometricMean(
    Object.entries(workloads)
      .filter(([id, w]) => !NOT_IN_GEOMEAN.has(id) && w.speedup)
      .map(([, w]) => w.speedup),
  );
  // Rows where Samen is the cost: no floor, or a floor that still leaves room for 5x over Playwright.
  const geoCost = geometricMean(
    Object.entries(workloads)
      .filter(([id, w]) => !NOT_IN_GEOMEAN.has(id) && w.speedup && (w.maxPossible === null || w.maxPossible >= 5))
      .map(([, w]) => w.speedup),
  );
  const floorBound = Object.entries(workloads)
    .filter(([id, w]) => !NOT_IN_GEOMEAN.has(id) && w.speedup && w.maxPossible !== null && w.maxPossible < 5)
    .map(([id]) => id);
  const web = {};
  for (const [url, entry] of Object.entries(store.web)) {
    web[url] = {};
    for (const sys of ['samen', 'playwright', 'puppeteer']) if (entry[sys]) web[url][sys] = summarize(entry[sys]);
  }
  const headline = {
    geomeanSpeedup: geo.value === null ? null : round2(geo.value),
    geomeanCount: geo.n,
    geomeanSamenCost: geoCost.value === null ? null : round2(geoCost.value),
    geomeanSamenCostCount: geoCost.n,
    floorBoundIds: floorBound,
    agentTaskSpeedup: workloads['agent-task']?.speedup ?? null,
  };
  return { headline, workloads, web };
}

function round2(x) {
  return x === null || x === undefined ? null : Math.round(x * 100) / 100;
}

/** Geometric mean of positive numbers. */
export function geometricMean(values) {
  const v = values.filter((x) => typeof x === 'number' && x > 0);
  if (!v.length) return { value: null, n: 0 };
  return { value: Math.exp(v.reduce((a, b) => a + Math.log(b), 0) / v.length), n: v.length };
}

function errorTable(store) {
  const rows = [];
  const add = (label, sys, recs) => {
    const counts = new Map();
    for (const r of recs) if (!r.ok) counts.set(r.error ?? 'unknown', (counts.get(r.error ?? 'unknown') ?? 0) + 1);
    for (const [err, n] of counts) rows.push(`| ${label} | ${sys} | ${n} | ${err.replace(/\|/g, '/').slice(0, 220)} |`);
  };
  for (const [, entry] of Object.entries(store.workloads))
    for (const sys of SYSTEMS) if (entry[sys]) add(entry.title, LABEL[sys], entry[sys]);
  for (const [url, entry] of Object.entries(store.web))
    for (const sys of ['samen', 'playwright', 'puppeteer']) if (entry[sys]) add(`web ${url}`, LABEL[sys], entry[sys]);
  return rows;
}

export function buildMarkdown(store, meta) {
  const sum = buildSummary(store);
  const L = [];
  L.push('# Samen vs Playwright: evaluation report');
  L.push('');
  L.push(`Generated ${meta.generatedAt}. ${meta.rounds} round(s), ${meta.quick ? 'QUICK mode (reduced runs, not for publication)' : 'full run counts'}.`);
  L.push('');
  L.push('Latency is in milliseconds. Medians and p95 use successful iterations only, pooled across all rounds.');
  L.push('');
  L.push('- **Speedup (×)** = Playwright median ÷ Samen median. Above 1 means Samen is faster.');
  L.push('- **Floor** = the same steps as raw CDP on the same Chrome (`Page.navigate` + `Page.loadEventFired`, `Input.dispatchMouseEvent`, `Runtime.evaluate`, `Page.captureScreenshot`, polling for text), with the fewest protocol round trips. It is a measured lower bound for what Chrome and the page cost, not a competitor.');
  L.push('- **Samen ÷ floor** = Samen median ÷ floor median. 1.00× means Samen adds nothing on top of the raw steps. A workload whose floor is close to Playwright cannot reach 5× however fast Samen is.');
  L.push('');

  L.push('## Headline');
  L.push('');
  const h = sum.headline;
  L.push(
    `- **Geometric-mean speedup over ${h.geomeanCount} timed workloads: ${h.geomeanSpeedup === null ? 'n/a' : `${h.geomeanSpeedup.toFixed(2)}×`}** (each workload counts once; the bonus Samen-only login row is excluded).`,
  );
  L.push(
    `- **Geometric-mean speedup where Samen is the cost: ${h.geomeanSamenCost === null ? 'n/a' : `${h.geomeanSamenCost.toFixed(2)}×`}** over ${h.geomeanSamenCostCount} workloads: those with no floor, or whose max possible (Playwright ÷ floor) is at least 5×. Floor-bound rows (max possible below 5×) are left out: ${h.floorBoundIds.length ? h.floorBoundIds.map((id) => sum.workloads[id]?.title ?? id).join('; ') : 'none'}.`,
  );
  L.push(`- **Agent task (navigate, snapshot, type, type, click, wait, snapshot): ${times(h.agentTaskSpeedup)}** vs Playwright (max possible ${times(sum.workloads['agent-task']?.maxPossible ?? null)}).`);
  L.push('');

  L.push('## Latency per workload');
  L.push('');
  L.push('| Workload | Samen median | Samen p95 | Playwright median | Playwright p95 | Floor median | Speedup (×) | Max possible (PW ÷ floor) | Samen ÷ floor | Success Samen | Success Playwright |');
  L.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const [id, w] of Object.entries(sum.workloads)) {
    if (id === 'parallel' || id === 'cold-start' || id === 'cold-start-pool' || id === 'parallel-pool2' || id === 'parallel-pool4') continue;
    const a = w.systems.samen;
    const b = w.systems.playwright;
    const f = w.systems.floor;
    L.push(
      `| ${w.title} | ${a ? fmt(a.median) : 'n/a'} | ${a ? fmt(a.p95) : 'n/a'} | ${b ? fmt(b.median) : 'n/a'} | ${b ? fmt(b.p95) : 'n/a'} | ${f ? fmt(f.median) : 'n/a'} | ${times(w.speedup)} | ${w.maxPossible === null ? 'n/a' : `${w.maxPossible.toFixed(2)}×`} | ${w.vsFloor === null ? 'n/a' : `${w.vsFloor.toFixed(2)}×`} | ${a ? `${pct(a.successRate)} (${a.ok}/${a.attempts})` : 'n/a'} | ${b ? `${pct(b.successRate)} (${b.ok}/${b.attempts})` : 'n/a'} |`,
    );
  }
  L.push('');
  L.push('Samen has no Playwright counterpart for the bonus login row, so it has no speedup. Floors are only measured where a raw CDP equivalent exists. For the agent task, the floor reads the page with `innerText` in place of a snapshot, so Samen ÷ floor there includes the cost of the snapshots.');
  L.push('');

  L.push('## Puppeteer (library track)');
  L.push('');
  L.push('Puppeteer uses `page.accessibility.snapshot()` for snapshots and `locator.fill()` for typing. Ratio = Samen median ÷ Puppeteer median (below 1 means Samen is faster).');
  L.push('');
  L.push('| Workload | Samen median | Puppeteer median | Puppeteer p95 | Success Puppeteer | Samen ÷ Puppeteer |');
  L.push('|---|---:|---:|---:|---:|---:|');
  for (const [id, w] of Object.entries(sum.workloads)) {
    const p = w.systems.puppeteer;
    if (!p || id === 'parallel-pool2' || id === 'parallel-pool4' || id === 'cold-start-pool') continue;
    const a = w.systems.samen ?? w.systems['samen-pool'] ?? w.systems['samen-pool4'];
    const ratio = a?.median && p.median ? `${(a.median / p.median).toFixed(2)}×` : 'n/a';
    L.push(
      `| ${w.title} | ${a ? fmt(a.median) : 'n/a'} | ${fmt(p.median)} | ${fmt(p.p95)} | ${pct(p.successRate)} (${p.ok}/${p.attempts}) | ${ratio} |`,
    );
  }
  L.push('');

  L.push('## Startup and parallel use');
  L.push('');
  L.push('| Workload | Samen median | Samen p95 | Playwright median | Playwright p95 | Floor median | Speedup (×) | Samen ÷ floor | Success Samen | Success Playwright | Peak RSS Samen | Peak RSS Playwright |');
  L.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const id of ['cold-start', 'cold-start-pool', 'parallel', 'parallel-pool2', 'parallel-pool4']) {
    const w = sum.workloads[id];
    if (!w) continue;
    const a = w.systems.samen ?? w.systems['samen-pool'] ?? w.systems['samen-pool4'];
    const b = w.systems.playwright;
    const f = w.systems.floor;
    const rss = (x) => (x?.peakRssMB ? `${fmt(x.peakRssMB, 0)} MB` : 'n/a');
    L.push(
      `| ${w.title} | ${a ? fmt(a.median) : 'n/a'} | ${a ? fmt(a.p95) : 'n/a'} | ${b ? fmt(b.median) : 'n/a'} | ${b ? fmt(b.p95) : 'n/a'} | ${f ? fmt(f.median) : 'n/a'} | ${times(w.speedup)} | ${w.vsFloor === null ? 'n/a' : `${w.vsFloor.toFixed(2)}×`} | ${a ? pct(a.successRate) : 'n/a'} | ${b ? pct(b.successRate) : 'n/a'} | ${rss(a)} | ${rss(b)} |`,
    );
  }
  L.push('');
  L.push('Parallel = five browsers launched at once, each doing navigate, snapshot and click. Peak RSS is the largest sum of working sets of the Chrome process trees that the run started, sampled about every 0.4 s and once at the end.');
  L.push('');

  L.push('## Page understanding: output size');
  L.push('');
  L.push('Tokens are approximated as characters / 4. The two formats are not identical (see caveats).');
  L.push('');
  L.push('| Page | Samen chars | Samen ~tokens | Samen median ms | Playwright chars | Playwright ~tokens | Playwright median ms | DOM nodes |');
  L.push('|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const [id, label] of [
    ['snapshot-form', 'form.html'],
    ['snapshot-long', 'long.html (~3k DOM nodes)'],
  ]) {
    const w = sum.workloads[id];
    if (!w) continue;
    const a = w.systems.samen;
    const b = w.systems.playwright;
    const dom = store.workloads[id]?.samen?.find((r) => r.dom)?.dom ?? store.workloads[id]?.playwright?.find((r) => r.dom)?.dom;
    L.push(
      `| ${label} | ${a?.chars ?? 'n/a'} | ${a?.chars ? Math.round(a.chars / 4) : 'n/a'} | ${a ? fmt(a.median) : 'n/a'} | ${b?.chars ?? 'n/a'} | ${b?.chars ? Math.round(b.chars / 4) : 'n/a'} | ${b ? fmt(b.median) : 'n/a'} | ${dom ?? 'n/a'} |`,
    );
  }
  L.push('');

  if (Object.keys(sum.web).length) {
    L.push('## Real web track (network-dependent, reported separately)');
    L.push('');
    L.push('Each site: navigate (load) then full snapshot. These depend on network and remote servers, so they are not comparable to the local numbers above.');
    L.push('');
    L.push('| Site | Samen median | Samen success | Playwright median | Playwright success |');
    L.push('|---|---:|---:|---:|---:|');
    for (const [url, w] of Object.entries(sum.web)) {
      const a = w.samen;
      const b = w.playwright;
      L.push(
        `| ${url} | ${a ? fmt(a.median) : 'n/a'} | ${a ? `${pct(a.successRate)} (${a.ok}/${a.attempts})` : 'n/a'} | ${b ? fmt(b.median) : 'n/a'} | ${b ? `${pct(b.successRate)} (${b.ok}/${b.attempts})` : 'n/a'} |`,
      );
    }
    L.push('');
  }

  L.push('## Failures and errors');
  L.push('');
  const errs = errorTable(store);
  if (errs.length) {
    L.push('| Workload | System | Count | Error |');
    L.push('|---|---|---:|---|');
    L.push(...errs);
  } else {
    L.push('No failed iterations.');
  }
  L.push('');

  L.push('## Method');
  L.push('');
  L.push(`- Machine: ${meta.machine.cpu} (${meta.machine.cores} logical cores), ${meta.machine.ramGB} GB RAM, ${meta.machine.os}, ${meta.machine.arch}. Node ${meta.machine.node}.`);
  L.push(`- Browser: the same Chrome binary for all three rows, ${meta.chrome.version}, at \`${meta.chrome.path}\`. Headless, viewport 1280×800, fresh temp profile per browser.`);
  L.push(`- Samen: ${meta.samen.label}, git ${meta.samen.git}. No daemon, no MCP, no IPC: the timings are the library's action cost. \`SAMEN_HOME\` is a fresh temp dir. The daemon on port 47821 and the user's Samen data are never touched.`);
  L.push(`- Playwright: playwright-core ${meta.playwright.version}, \`chromium.launch({ executablePath })\`. Browsers are not downloaded.`);
  L.push(`- Puppeteer: puppeteer-core ${meta.puppeteer?.version ?? 'unknown'}, \`puppeteer.launch({ executablePath, headless: true })\`, fresh temp profile per browser.`);
  if (meta.chromeArgs) L.push(`- Extra Chrome flags for Samen and the floor: \`${meta.chromeArgs}\`. Playwright and Puppeteer are not given these flags.`);
  L.push('- Raw CDP floor: `launchChrome` from `packages/cdp` and direct protocol calls, one connection per browser. Same steps and assertions as the other rows, without any library above CDP.');
  L.push('- Local fixtures: a Node `http` server on 127.0.0.1 with an ephemeral port, in the same process as the harness, serving `evals/fixtures` and `test/fixtures`. All systems see identical responses.');
  L.push(`- Runs per workload: ${meta.runCounts}. Each persistent workload uses one browser per round, with one untimed warm-up iteration. Fresh-per-iteration workloads start a new browser for each iteration (launch is untimed, except in cold start). Systems alternate order between rounds.`);
  L.push(`- Each iteration: untimed setup, a timed action, then an untimed assertion. An iteration fails if the action throws, times out (${meta.actionTimeoutMs} ms), or the assertion fails. Failed iterations are kept in the raw JSON but excluded from latency statistics.`);
  L.push('- Median and p95 are pooled across rounds. p95 is nearest-rank. Geometric mean = exp(mean(ln(speedup))) over the workloads that have both Samen and Playwright medians.');
  L.push('');

  L.push('## Caveats');
  L.push('');
  L.push('- Playwright auto-waits (actionability checks, visibility, stable boxes) on every action. Some of its extra time is the price of those checks, and in some cases it buys reliability on pages that move.');
  L.push('- Samen settles an input with one barrier round trip. Navigations started by a link, a form (click or Enter) or a label are waited for with one macrotask turn and a short quiet window. A timer that starts a navigation after a click on a plain button (no link, form or label around it) is not waited for. Use `wait_for` or the next action for that case.');
  L.push('- A mouse move onto a new element costs about one frame in Chrome (about 16 ms here). Samen sends that move without waiting for its answer, then presses and releases. Playwright waits for the move.');
  L.push('- The first evaluate right after a navigation costs about 8 ms in raw CDP on the same page, because Chrome is still finishing post-load work. Both systems pay it, and the floor row includes it.');
  L.push('- `type` is not the same operation on both sides. Samen uses `Input.insertText` after clearing, and the Playwright row uses `locator.fill()`, which is the closest equivalent. Neither sends per-key events.');
  L.push("- Snapshot formats differ. Samen emits `[N] role \"name\"` lines with stable refs. Playwright emits `ariaSnapshot` YAML. Character counts are comparable as a cost proxy, not as equal information. Samen's default `maxChars` is 12000 and was raised to 1,000,000 here so the long page is not truncated.");
  L.push('- The first snapshot in a new document is slower than later ones (about 75 ms against 25 ms on the long page). Each harness iteration navigates first, so the timed snapshot is a first snapshot. The per-document engine cannot keep JIT-compiled code across documents.');
  L.push('- Samen timings exclude the MCP stdio hop and daemon IPC an agent would pay. Those would add cost to Samen in real agent use. This harness measures the library path only.');
  L.push('- Popup and shadow DOM use the same CSS selectors for both systems. The Samen popup step (`clickPopup` in `drivers.mjs`) polls `tabs_list` for the new tab and then the readyState of the new tab, each every 10 ms, so the popup row carries up to two poll intervals on top of the work. Playwright waits on the `page` event and the load state instead.');
  L.push('- Parallel RSS is sampled with PowerShell CIM queries, which themselves use CPU, and the sampling interval is coarse. Treat peak RSS as an estimate.');
  L.push('- Machine noise: this is one workstation, with Defender and other background software running. Single-digit millisecond differences are not meaningful.');
  L.push('- Results are for this machine, this Chrome build, and the current code in `packages/core/dist`. They are not a general claim about either tool.');
  L.push('');
  return L.join('\n');
}

export { round1 };
