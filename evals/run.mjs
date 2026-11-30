#!/usr/bin/env node
// Library track: Samen vs Playwright vs Puppeteer vs raw CDP floor, same Chrome binary, local fixtures.
// Usage: node evals/run.mjs [--rounds 3] [--runs 20] [--quick] [--only id,id] [--no-web]
//   --rounds N  repeat the whole suite N times (default 3)
//   --runs N    iterations per workload; the per-workload counts scale by N / 20 (default 20 = the full counts)
// Chrome comes from CHROME_PATH (CI sets it); the default is the Windows install path.
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir, cpus, totalmem, release, arch, platform } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(here, '..');
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
if (!existsSync(CHROME)) {
  console.error(`Chrome not found at ${CHROME}. Set CHROME_PATH.`);
  process.exit(1);
}

// Set these before the Samen core module is imported, so it never touches the user's data directory.
process.env.SAMEN_HOME = mkdtempSync(join(tmpdir(), 'samen-evals-home-'));
process.env.SAMEN_CHROME_PATH = CHROME;

const args = parseArgs(process.argv.slice(2));
// --round N runs only round N (used by CI, one job per round). Round parity sets the system order, so it must be kept.
const FIRST_ROUND = Number(args.round ?? 1);
const ROUNDS = args.round ? 1 : Math.max(1, Number(args.rounds ?? 3));
const RUNS = Math.max(3, Number(args.runs ?? 20));
const SCALE = RUNS / 20;
const QUICK = !!args.quick;
const ONLY = args.only ? new Set(String(args.only).split(',')) : null;

const { startFixtureServer } = await import('./lib/fixture-server.mjs');
const { samenDriver, playwrightDriver, puppeteerDriver, floorDriver } = await import('./lib/drivers.mjs');
const { fixedWorkloads, runFixed, runColdStart, runParallel, runWeb, REAL_WEB, ACTION_TIMEOUT_MS } = await import(
  './lib/workloads.mjs'
);
const { chromeTable } = await import('./lib/rss.mjs');
const { buildMarkdown, buildSummary } = await import('./lib/report.mjs');
const { summarize } = await import('./lib/stats.mjs');
const core = await import(pathToFileURL(join(REPO, 'packages/core/dist/index.js')).href);
const cdp = await import(pathToFileURL(join(REPO, 'packages/cdp/dist/index.js')).href);

const fx = await startFixtureServer([join(here, 'fixtures'), join(REPO, 'test/fixtures')]);
const samen = samenDriver(core);
const samenPool = samenDriver(core, { pool: 2 });
const samenPool4 = samenDriver(core, { pool: 4 });
const playwright = playwrightDriver({ chromePath: CHROME });
const puppeteer = puppeteerDriver({ chromePath: CHROME });
const floor = floorDriver({ cdp, chromePath: CHROME });
const drivers = { samen, 'samen-pool': samenPool, 'samen-pool4': samenPool4, playwright, puppeteer, floor };

const store = { workloads: {}, web: {} };
const put = (id, title, kind, sys, recs) => {
  store.workloads[id] ??= { title, kind };
  store.workloads[id][sys] ??= [];
  store.workloads[id][sys].push(...recs);
};

const special = [
  { id: 'cold-start', title: 'Cold start: launch to first page loaded', kind: 'startup', systems: ['samen', 'playwright', 'puppeteer', 'floor'],
    run: (d, round) => runColdStart({ driver: d, fx, quick: QUICK, round, scale: SCALE }) },
  { id: 'cold-start-pool', title: 'Can create with warm pool (2 pre-launched): create to first page loaded', kind: 'startup', systems: ['samen-pool'],
    run: (d, round) => runColdStart({ driver: d, fx, quick: QUICK, round, scale: SCALE }) },
  { id: 'parallel', title: 'Parallel: 5 browsers, navigate + snapshot + click (wall time)', kind: 'parallel', systems: ['samen', 'playwright', 'puppeteer', 'floor'],
    run: (d, round) => runParallel({ driver: d, fx, quick: QUICK, round, scale: SCALE }) },
  { id: 'parallel-pool2', title: 'Parallel, Samen with warm pool 2 (default): 5 cans, pool full before the clock', kind: 'parallel', systems: ['samen-pool'],
    run: (d, round) => runParallel({ driver: d, fx, quick: QUICK, round, scale: SCALE }) },
  { id: 'parallel-pool4', title: 'Parallel, Samen with warm pool 4 (the settings maximum; 4 pooled + 1 launched)', kind: 'parallel', systems: ['samen-pool4'],
    run: (d, round) => runParallel({ driver: d, fx, quick: QUICK, round, scale: SCALE }) },
];

const fixed = fixedWorkloads(fx).map((w) => ({ ...w, kind: 'fixed', run: (d, round) => runFixed(w, d, { quick: QUICK, round, scale: SCALE }) }));
let workloads = [...special.slice(0, 2), ...fixed, ...special.slice(2)];
if (ONLY) workloads = workloads.filter((w) => ONLY.has(w.id));

const meta = {
  generatedAt: new Date().toISOString(),
  rounds: ROUNDS,
  runs: RUNS,
  quick: QUICK,
  chromeArgs: process.env.SAMEN_CHROME_ARGS?.trim() || null,
  actionTimeoutMs: ACTION_TIMEOUT_MS,
  machine: await machineInfo(),
  chrome: { path: CHROME, version: await chromeVersion() },
  samen: { label: 'Samen (packages/core, in-process BoxManager)', git: await gitHead() },
  playwright: { version: readJson(join(here, 'node_modules/playwright-core/package.json')).version },
  puppeteer: { version: readJson(join(here, 'node_modules/puppeteer-core/package.json')).version },
  runCounts: `at --runs ${RUNS} (default 20): cold start 10, navigate 20, snapshot 20 (form and long), click 20, type 20, form flow 10, agent task 20, SPA 20, shadow 20, screenshot 20, evaluate 100, popup 10, parallel 3 x 5 browsers (Samen pool 2 and pool 4 rows too), bonus login 10, web 5 per site; the counts scale by runs/20`,
  fixtures: 'local (127.0.0.1), evals/fixtures and test/fixtures',
};

console.log(`Samen evals: ${ROUNDS} round(s), ${RUNS} runs per workload${QUICK ? ' (quick)' : ''}, ${workloads.length} workloads`);
const startedAt = Date.now();

try {
  for (let round = FIRST_ROUND; round < FIRST_ROUND + ROUNDS; round++) {
    console.log(`\n== round ${round}`);
    for (const w of workloads) {
      const systems = round % 2 === 1 ? w.systems : [...w.systems].reverse();
      for (const sys of systems) {
        const recs = await w.run(drivers[sys], round);
        put(w.id, w.title, w.kind, sys, recs);
        report(w.id, sys, recs);
      }
    }
    if (!args['no-web'] && !ONLY) {
      for (const url of REAL_WEB) {
        for (const sys of ['samen', 'playwright', 'puppeteer']) {
          const recs = await runWeb({ driver: drivers[sys], url, quick: QUICK, round, scale: SCALE });
          store.web[url] ??= {};
          store.web[url][sys] ??= [];
          store.web[url][sys].push(...recs);
          report(`web ${url}`, sys, recs);
        }
      }
    }
  }
} finally {
  await fx.close();
}

const leftovers = await killLeftovers([samen, samenPool, samenPool4, playwright, puppeteer]);
meta.leftoverProcessesKilled = leftovers;
meta.durationSec = Math.round((Date.now() - startedAt) / 1000);
meta.domNodesLongPage = store.workloads['snapshot-long']?.samen?.find((r) => r.dom)?.dom ?? null;

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const resultsDir = join(here, 'results');
mkdirSync(resultsDir, { recursive: true });
const jsonPath = join(resultsDir, `${stamp}.json`);
writeFileSync(jsonPath, JSON.stringify({ meta, summary: buildSummary(store), raw: store }, null, 2));
writeFileSync(join(resultsDir, 'latest.md'), buildMarkdown(store, meta));

try {
  rmSync(process.env.SAMEN_HOME, { recursive: true, force: true });
} catch {
  // temp dir may be locked briefly by Chrome shutdown; harmless
}

console.log(`\nWrote ${jsonPath}`);
console.log(`Wrote ${join(resultsDir, 'latest.md')}`);
console.log(`Leftover Chrome trees killed: ${leftovers.length}`);

function report(id, sys, recs) {
  const ok = recs.filter((r) => r.ok).length;
  const med = summarize(recs).median;
  const errs = recs.filter((r) => !r.ok).slice(0, 1).map((r) => r.error);
  console.log(`  ${id.padEnd(16)} ${sys.padEnd(10)} ok ${ok}/${recs.length}  median ${med === null ? 'n/a' : med.toFixed(1)} ms${errs.length ? `  first error: ${errs[0]}` : ''}`);
}

/** Kill only Chrome trees this harness started and that are still alive (matched by PID or unique argv marker). */
async function killLeftovers(drivers) {
  const table = await chromeTable();
  const killed = [];
  for (const d of drivers) {
    for (const pid of d.ownedRoots(table)) {
      await new Promise((r) => execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => r()));
      killed.push({ system: d.id, pid });
    }
  }
  return killed;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return {};
  }
}

function execText(file, a, opts = {}) {
  return new Promise((res) =>
    execFile(file, a, { windowsHide: true, timeout: 10000, ...opts }, (err, out) => res(err ? null : String(out).trim())),
  );
}

async function chromeVersion() {
  return (await execText(CHROME, ['--version'])) ?? 'unknown';
}

async function gitHead() {
  return (await execText('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO })) ?? 'unknown';
}

async function machineInfo() {
  const cpu = cpus()[0]?.model?.trim() ?? 'unknown CPU';
  return {
    cpu,
    cores: cpus().length,
    ramGB: Math.round(totalmem() / 1024 ** 3),
    os: `${platform()} ${release()}`,
    arch: arch(),
    node: process.version,
  };
}
