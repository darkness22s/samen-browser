#!/usr/bin/env node
// MCP track: what an agent sees. Each tool runs as its own stdio MCP server (agent-browser: its CLI, one process per
// call) against the same local Chrome, headless, 1280x800, isolated profile. Same tasks, same fixtures, same checks.
// Usage: node evals/mcp-track.mjs [--rounds 3] [--runs 20] [--quick] [--only samen,playwright-mcp]
// Chrome comes from CHROME_PATH (CI sets it). Tools run one at a time; each tool's processes are cleaned up after it.
import { mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFixtureServer } from './lib/fixture-server.mjs';
import { TOOLS, REPO, CHROME_WIN } from './lib/mcp-tools.mjs';
import { summarize, round1 } from './lib/stats.mjs';
import { freeGB, waitForMemory, headlessBaseline, cleanupAfter } from './lib/guard.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2));
// --round N runs only round N (used by CI, one job per round). Round parity sets the tool order, so it must be kept.
const FIRST_ROUND = Number(args.round ?? 1);
const ROUNDS = args.round ? 1 : Math.max(1, Number(args.rounds ?? 3));
const MIN_FREE_GB = 3;
const skipped = [];
/** Returns false (and records the skip) when free RAM stays under MIN_FREE_GB for a minute. */
async function memoryOk(what) {
  if (await waitForMemory(MIN_FREE_GB, 60000)) return true;
  skipped.push(`${what}: skipped: low memory (${(await freeGB()).toFixed(1)} GB free)`);
  console.log(`  SKIP ${what}: low memory`);
  return false;
}
const QUICK = !!args.quick;
const RUNS = QUICK ? 2 : Math.max(3, Number(args.runs ?? 20)); // iterations per workload, after one untimed warm-up
const STARTUPS = QUICK ? 2 : Math.max(2, Math.round(RUNS / 2)); // fresh server + first page, per round (default 10)
const ONLY = args.only ? new Set(String(args.only).split(',')) : null;
const TEXT40 = 'abcdefghij'.repeat(4);
const LOGIN = { email: 'test-user@example.test', password: 'fixture-pass-123' };

const fx = await startFixtureServer([join(here, 'fixtures'), join(REPO, 'test/fixtures')]);
const u = (p) => `${fx.base}/${p}`;
const assert = (cond, msg) => {
  if (!cond) throw new Error(`check failed: ${msg}`);
};

/** Workloads: setup is untimed, only T(...) calls are timed. A tool-call count is the number of T(...) calls. */
const WORKLOADS = {
  navigate: async (s, T) => {
    await T('navigate', s.nav(u('form.html')));
    assert((await s.eval('document.title')).includes('Form fixture'), 'title');
  },
  snapshot: async (s, T) => {
    await s.nav(u('form.html'));
    const r = await T('snapshot', s.snap());
    assert(r.text.includes('Form fixture'), 'snapshot misses heading');
  },
  'snapshot-long': async (s, T) => {
    await s.nav(u('long.html'));
    const r = await T('snapshot', s.snap());
    assert(r.text.includes('LONG-PAGE-MARKER'), 'long snapshot misses marker');
  },
  click: async (s, T) => {
    await s.nav(u('form.html'));
    const snap = await s.snap();
    await T('click', s.click('button', 'Go', snap.text));
    assert((await s.eval("document.getElementById('out').textContent")).includes('clicked'), 'out not clicked');
  },
  type: async (s, T) => {
    await s.nav(u('form.html'));
    const snap = await s.snap();
    await T('type', s.type('textbox', 'Email', TEXT40, snap.text));
    assert((await s.eval("document.getElementById('email').value")).includes(TEXT40), 'email value');
  },
  screenshot: async (s, T) => {
    await s.nav(u('form.html'));
    const r = await T('screenshot', s.shot());
    assert(!r.isError && r.chars + r.imageChars > 500, 'no screenshot returned');
  },
  'login-flow': async (s, T) => {
    await T('navigate', s.nav(u('login.html')));
    const snap = await T('snapshot', s.snap());
    await T('type-email', s.type('textbox', 'Email', LOGIN.email, snap.text));
    await T('type-password', s.type('textbox', 'Password', LOGIN.password, snap.text));
    await T('click-submit', s.click('button', 'Log in', snap.text));
    await T('wait-welcome', s.wait('Welcome'));
    await T('snapshot-after', s.snap());
    assert((await s.eval('location.pathname')).includes('account.html'), 'not on account.html');
  },
};

const results = { meta: {}, startup: {}, workloads: {} };
const toolList = Object.values(TOOLS).filter((t) => !ONLY || ONLY.has(t.id));
const note = (m) => console.log(m);
const startedAt = Date.now();
note(`MCP track: ${ROUNDS} round(s), ${RUNS} runs per workload, ${STARTUPS} startups per round${QUICK ? ' (quick)' : ''}`);

try {
  for (let round = FIRST_ROUND; round < FIRST_ROUND + ROUNDS; round++) {
    const order = round % 2 === 1 ? toolList : [...toolList].reverse();
    note(`== round ${round}`);
    for (const tool of order) {
      const id = tool.id;
      results.startup[id] ??= [];
      results.workloads[id] ??= {};
      // 1. Startup: fresh server, first page ready (form.html loaded and checked). Untimed warm-up first.
      for (let i = -1; i < STARTUPS; i++) {
        if (!(await memoryOk(`${id} startup`))) break;
        const base = await headlessBaseline();
        const t0 = performance.now();
        let s = null;
        let rec = { round, ok: false, ms: null };
        try {
          s = await tool.open();
          const r = await s.first(u('form.html'));
          rec.ms = round1(performance.now() - t0);
          rec.calls = id === 'samen' ? 2 : 1; // Samen: can_create + navigate; others: one call to a first page
          rec.ok = !r.isError && (await s.eval('document.title')).includes('Form fixture');
          rec.firstChars = r.chars;
          rec.firstTokens = r.tokensApprox;
        } catch (err) {
          rec.error = String(err.message ?? err).slice(0, 240);
        } finally {
          if (s) await s.close().catch(() => {});
          await cleanupAfter({ baseline: base, ports: s?.port ? [s.port] : [] });
        }
        if (i >= 0) results.startup[id].push(rec);
      }
      note(`  ${id.padEnd(18)} startup median ${summarize(results.startup[id]).median?.toFixed(0)} ms`);

      // 2. Workloads on one persistent session per tool. One untimed warm-up pass, then RUNS iterations each.
      if (!(await memoryOk(`${id} workloads`))) continue;
      const base = await headlessBaseline();
      let s;
      try {
        s = await tool.open();
      } catch (err) {
        // One tool failing to start must not stop the others: record it as skipped and move on.
        skipped.push(`${id}: workloads skipped: could not open (${String(err.message ?? err).slice(0, 200)})`);
        console.log(`  SKIP ${id} workloads: ${String(err.message ?? err).slice(0, 160)}`);
        continue;
      }
      try {
        for (const [wid, run] of Object.entries(WORKLOADS)) {
          if (!(await memoryOk(`${id} ${wid}`))) continue;
          const recs = [];
          for (let i = -1; i < RUNS; i++) {
            const ops = [];
            const T = async (op, p) => {
              const r = await p;
              ops.push({ op, ms: r.ms, chars: r.chars, tokensApprox: r.tokensApprox, imageChars: r.imageChars, isError: r.isError });
              if (r.isError) throw new Error(`${op} returned an error: ${String(r.text).slice(0, 160)}`);
              return r;
            };
            const t0 = performance.now();
            let ok = true;
            let error = null;
            try {
              await run(s, T);
            } catch (err) {
              ok = false;
              error = String(err.message ?? err).slice(0, 240);
            }
            if (i < 0) continue; // warm-up
            const taskMs = ops.reduce((a, o) => a + o.ms, 0);
            recs.push({ round, ok, error, taskMs: round1(taskMs), wallMs: round1(performance.now() - t0), calls: ops.length, ops });
          }
          results.workloads[id][wid] ??= [];
          results.workloads[id][wid].push(...recs);
          const okN = recs.filter((r) => r.ok).length;
          note(`  ${id.padEnd(18)} ${wid.padEnd(14)} ok ${okN}/${recs.length}  task median ${summarize(recs.map((r) => ({ ok: r.ok, ms: r.taskMs }))).median?.toFixed(0)} ms${recs.find((r) => r.error) ? `  first error: ${recs.find((r) => r.error).error.slice(0, 120)}` : ''}`);
        }
      } finally {
        await s.close().catch(() => {});
        const k = await cleanupAfter({ baseline: base, ports: s.port ? [s.port] : [] });
        console.log(`  cleanup ${id}: listeners ${k.listeners}, chrome ${k.chrome}`);
      }
    }
  }
} finally {
  await fx.close();
}

results.meta = {
  generatedAt: new Date().toISOString(),
  rounds: ROUNDS,
  runsPerWorkload: RUNS,
  startupsPerRound: STARTUPS,
  quick: QUICK,
  durationSec: Math.round((Date.now() - startedAt) / 1000),
  chrome: `${CHROME_WIN} (headless, 1280x800, isolated profile per server)`,
  tools: toolList.map((t) => ({ id: t.id, label: t.label })),
  skipped,
  minFreeGB: MIN_FREE_GB,
  samenSettings: 'warmPool 0, headless true (defaults otherwise)',
};
const outDir = join(here, 'results');
mkdirSync(outDir, { recursive: true });
// One file per invocation (tools run one at a time), then merge every per-tool file into the report.
const tag = ONLY ? [...ONLY].join('-') : 'all';
writeFileSync(join(outDir, `competitors-mcp-${tag}.json`), JSON.stringify(results, null, 2));
const merged = mergeRuns(outDir);
writeFileSync(join(outDir, 'competitors-mcp.json'), JSON.stringify(merged, null, 2));
writeFileSync(join(outDir, 'competitors-mcp.md'), buildMarkdown(merged));
note(`Wrote ${join(outDir, `competitors-mcp-${tag}.json`)} and merged report`);

function mergeRuns(dir) {
  const out = { meta: { tools: [], skipped: [] }, startup: {}, workloads: {} };
  for (const f of readdirSync(dir).filter((x) => /^competitors-mcp-.+\.json$/.test(x)).sort()) {
    const r = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    Object.assign(out.meta, { generatedAt: r.meta.generatedAt, rounds: r.meta.rounds, runsPerWorkload: r.meta.runsPerWorkload, startupsPerRound: r.meta.startupsPerRound, minFreeGB: r.meta.minFreeGB, samenSettings: r.meta.samenSettings, chrome: r.meta.chrome });
    out.meta.tools.push(...r.meta.tools.filter((t) => !out.meta.tools.some((x) => x.id === t.id)));
    out.meta.skipped.push(...(r.meta.skipped ?? []));
    Object.assign(out.startup, r.startup);
    Object.assign(out.workloads, r.workloads);
  }
  return out;
}

// ------------------------------------------------------------------ report
function buildMarkdown(r) {
  const ids = r.meta.tools.map((t) => t.id);
  const label = Object.fromEntries(r.meta.tools.map((t) => [t.id, t.label]));
  const L = [];
  L.push('# MCP track: what an agent experiences');
  L.push('');
  L.push(`Generated ${r.meta.generatedAt}. ${r.meta.rounds} round(s), ${r.meta.runsPerWorkload} runs per workload (one untimed warm-up each), ${r.meta.startupsPerRound} fresh-server startups per round. Latency is milliseconds: median and p95 over successful runs pooled across rounds. Tokens are approximate (characters / 4) for text results. Screenshot images are not text: their size is shown as base64 characters and is not a token count.`);
  L.push('');
  L.push('## Startup: spawn to first page ready');
  L.push('');
  L.push('| Tool | Median ms | p95 ms | Success | Calls to first page | First result ~tokens |');
  L.push('|---|---:|---:|---:|---:|---:|');
  for (const id of ids) {
    const recs = r.startup[id] ?? [];
    const s = summarize(recs);
    const tok = recs.find((x) => x.ok)?.firstTokens;
    L.push(`| ${label[id]} | ${fmt(s.median)} | ${fmt(s.p95)} | ${pct(s.successRate)} (${s.ok}/${s.attempts}) | ${recs[0]?.calls ?? '-'} | ${tok ?? '-'} |`);
  }
  L.push('');
  const wids = Object.keys(WORKLOADS);
  for (const wid of wids) {
    L.push(`## Workload: ${wid}`);
    L.push('');
    L.push('| Tool | Task median ms | Task p95 ms | Success | Calls | Tokens in results (~) | Per-call median ms (op: ms / tokens) |');
    L.push('|---|---:|---:|---:|---:|---:|---|');
    const best = {};
    for (const id of ids) {
      const recs = r.workloads[id]?.[wid] ?? [];
      const s = summarize(recs.map((x) => ({ ok: x.ok, ms: x.taskMs })));
      const okRecs = recs.filter((x) => x.ok);
      const calls = okRecs[0]?.calls ?? '-';
      const tokens = okRecs.length ? Math.round(median(okRecs.map((x) => x.ops.reduce((a, o) => a + o.tokensApprox, 0)))) : '-';
      const byOp = {};
      for (const x of okRecs) for (const o of x.ops) (byOp[o.op] ??= []).push(o);
      const per = Object.entries(byOp).map(([op, arr]) => `${op}: ${fmt(median(arr.map((o) => o.ms)))} / ${Math.round(median(arr.map((o) => o.tokensApprox)))}`).join('; ');
      best[id] = s.median;
      L.push(`| ${label[id]} | ${fmt(s.median)} | ${fmt(s.p95)} | ${pct(s.successRate)} | ${calls} | ${tokens} | ${per || '-'} |`);
    }
    const nonSamen = ids.filter((id) => id !== 'samen' && best[id] != null);
    const top = nonSamen.sort((a, b) => best[a] - best[b])[0];
    if (best.samen != null && top) {
      L.push('');
      L.push(`Best non-Samen: ${label[top]} (${fmt(best[top])} ms). Samen ÷ best = ${(best.samen / best[top]).toFixed(2)}×.`);
    }
    L.push('');
  }
  L.push('## Skipped');
  L.push('');
  L.push(r.meta.skipped?.length ? r.meta.skipped.map((x) => `- ${x}`).join('\n') : '- none (every tool and workload ran in full)');
  L.push('');
  L.push('## Method and caveats');
  L.push('');
  L.push('- Each tool runs as its own stdio MCP server through the official `@modelcontextprotocol/sdk` client. Samen runs `packages/mcp/dist/index.js` with a temp `SAMEN_HOME` and a random `SAMEN_PORT`; its daemon is per-server.');
  L.push('- agent-browser has no MCP mode: each call is one CLI process (native binary from its npm platform package) with `AGENT_BROWSER_SESSION` set. Its wall time includes process start on every call, which is what a shell-based agent pays.');
  L.push('- Refs are read from the latest snapshot, as an agent does. Each tool uses its own default arguments: Samen `navigate` returns a snapshot by default, so its navigate results are larger; Playwright MCP writes its snapshot to a file and returns a short summary, but the `browser_snapshot` call returns the YAML inline.');
  L.push('- `type` is `fill`-style for every tool (clear and set). Checks (title, value, text, URL) run after each timed call through each tool\'s own evaluate call, and are not timed or counted.');
  L.push('- Startup includes the MCP handshake and the first page load. Browser launch happens inside the first call for Playwright MCP and chrome-devtools-mcp.');
  L.push('- Screenshots: each tool uses its default format and quality where the flag exists; agent-browser saves a file, so its text output is small but the agent must open the file to see it.');
  L.push('');
  return L.join('\n');
}

function median(xs) {
  const a = xs.filter((x) => typeof x === 'number').sort((p, q) => p - q);
  if (!a.length) return null;
  return a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
}
function fmt(x) {
  return x == null ? 'n/a' : x.toFixed(1);
}
function pct(x) {
  return x == null ? 'n/a' : `${Math.round(x * 100)}%`;
}
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const key = argv[i].slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else {
      out[key] = next;
      i++;
    }
  }
  return out;
}
