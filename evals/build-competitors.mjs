#!/usr/bin/env node
// Builds evals/results/competitors.md from the newest library-track JSON and the MCP-track JSON.
// Ratio = Samen median / best other tool median. Below 1: Samen leads. Above 1: Samen is beaten.
// Floor (raw CDP) is shown for context and is not counted as a competitor.
import { readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const RESULTS = join(here, 'results');

const median = (xs) => {
  const a = xs.filter((x) => typeof x === 'number').sort((p, q) => p - q);
  if (!a.length) return null;
  return a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
};
const f1 = (x) => (x == null ? 'n/a' : x.toFixed(1));
const f2 = (x) => (x == null ? 'n/a' : x.toFixed(2));
const ratioOf = (samen, other) => (samen && other ? samen / other : null);

// ---------------------------------------------------------------- library track
const libFiles = existsSync(RESULTS)
  ? readdirSync(RESULTS).filter((f) => /^\d{4}-\d{2}-\d{2}T.*\.json$/.test(f)).sort()
  : [];
const lib = libFiles.length ? JSON.parse(readFileSync(join(RESULTS, libFiles.at(-1)), 'utf8')) : null;

const libRows = [];
if (lib) {
  for (const [id, w] of Object.entries(lib.summary.workloads)) {
    if (id === 'login-bonus') continue; // Samen-only bonus row
    const sy = w.systems;
    const samen = sy.samen ?? sy['samen-pool'] ?? sy['samen-pool4'];
    const others = ['playwright', 'puppeteer'].filter((k) => sy[k]?.median != null).map((k) => ({ k, m: sy[k].median }));
    others.sort((a, b) => a.m - b.m);
    const best = others[0] ?? null;
    libRows.push({
      title: w.title,
      samen: samen?.median ?? null,
      samenSuccess: samen ? `${samen.ok}/${samen.attempts}` : 'n/a',
      playwright: sy.playwright?.median ?? null,
      puppeteer: sy.puppeteer?.median ?? null,
      floor: sy.floor?.median ?? null,
      best: best ? { name: best.k === 'playwright' ? 'Playwright' : 'Puppeteer', m: best.m } : null,
      ratio: best ? ratioOf(samen?.median, best.m) : null,
    });
  }
}

// ---------------------------------------------------------------- MCP track
const mcpPath = join(RESULTS, 'competitors-mcp.json');
const mcp = existsSync(mcpPath) ? JSON.parse(readFileSync(mcpPath, 'utf8')) : null;
const mcpLabel = Object.fromEntries((mcp?.meta?.tools ?? []).map((t) => [t.id, t.label]));
const okOf = (recs) => (recs ?? []).filter((r) => r.ok);
const tokensOf = (r) => r.ops.reduce((a, o) => a + (o.tokensApprox ?? 0), 0);

const mcpRows = [];
const mcpStartRows = [];
if (mcp) {
  const ids = Object.keys(mcpLabel);
  const samenId = 'samen';
  // Startup
  {
    const per = {};
    for (const id of ids) per[id] = { med: median(okOf(mcp.startup[id]).map((r) => r.ms)), n: okOf(mcp.startup[id]).length, of: (mcp.startup[id] ?? []).length };
    const best = ids.filter((i) => i !== samenId && per[i].med != null).sort((a, b) => per[a].med - per[b].med)[0];
    mcpStartRows.push({ title: 'Startup: spawn to first page', samen: per[samenId]?.med ?? null, best: best ? { name: mcpLabel[best], m: per[best].med } : null, ratio: best ? ratioOf(per[samenId]?.med, per[best].med) : null, table: per });
  }
  const wids = [...new Set(ids.flatMap((id) => Object.keys(mcp.workloads[id] ?? {})))];
  for (const wid of wids) {
    const per = {};
    for (const id of ids) {
      const recs = okOf(mcp.workloads[id]?.[wid]);
      per[id] = { med: median(recs.map((r) => r.taskMs)), tokens: median(recs.map(tokensOf)), calls: recs[0]?.calls ?? null, n: recs.length, of: (mcp.workloads[id]?.[wid] ?? []).length };
    }
    const best = ids.filter((i) => i !== samenId && per[i].med != null).sort((a, b) => per[a].med - per[b].med)[0];
    mcpRows.push({ title: wid, samen: per[samenId]?.med ?? null, best: best ? { name: mcpLabel[best], m: per[best].med } : null, ratio: best ? ratioOf(per[samenId]?.med, per[best].med) : null, table: per });
  }
}

// ---------------------------------------------------------------- write
const L = [];
L.push('# Samen vs other browser tools: competitors report');
L.push('');
L.push(`Generated ${new Date().toISOString()}. Library track: ${lib ? `\`${libFiles.at(-1)}\`, ${lib.meta.rounds} round(s), ${lib.meta.runs ?? 20} runs per workload` : 'not run'}. MCP track: ${mcp ? `${mcp.meta.rounds} round(s), ${mcp.meta.runsPerWorkload} runs per workload` : 'not run'}.`);
L.push('');
L.push('**Ratio** = Samen median ÷ best other tool median (for that row). Below 1.00×: Samen is faster and **leads**. Above 1.00×: Samen is slower and is **beaten**. Raw CDP floor is a measured lower bound, shown for context only, and is not counted as a competitor. Latency in ms, medians over successful runs pooled across rounds.');
L.push('');
L.push('See `evals/COMPETITORS.md` for what each tool is, and which were tested and which were skipped.');
L.push('');

const section = (title, rows, extraCols) => {
  const beaten = rows.filter((r) => r.ratio != null && r.ratio > 1).sort((a, b) => b.ratio - a.ratio);
  const leads = rows.filter((r) => r.ratio != null && r.ratio <= 1).sort((a, b) => a.ratio - b.ratio);
  L.push(`## ${title}`);
  L.push('');
  L.push('### Where Samen is beaten');
  L.push('');
  if (!beaten.length) L.push('None in this run.');
  else {
    L.push(`| Workload | Samen | Best other | Best other tool | Samen ÷ best other |`);
    L.push('|---|---:|---:|---|---:|');
    for (const r of beaten) L.push(`| ${r.title} | ${f1(r.samen)} | ${f1(r.best.m)} | ${r.best.name} | **${f2(r.ratio)}×** |`);
  }
  L.push('');
  L.push('### Where Samen leads');
  L.push('');
  if (!leads.length) L.push('None in this run.');
  else {
    L.push(`| Workload | Samen | Best other | Best other tool | Samen ÷ best other |`);
    L.push('|---|---:|---:|---|---:|');
    for (const r of leads) L.push(`| ${r.title} | ${f1(r.samen)} | ${f1(r.best.m)} | ${r.best.name} | ${f2(r.ratio)}× |`);
  }
  L.push('');
  if (extraCols) extraCols();
};

if (lib) {
  section('Library track (same Chrome, local fixtures)', libRows.map((r) => ({ ...r, title: r.title })), () => {
    L.push('### Full library table');
    L.push('');
    L.push('| Workload | Samen | Playwright | Puppeteer | Raw CDP floor (context) | Samen success | Samen ÷ best other |');
    L.push('|---|---:|---:|---:|---:|---:|---:|');
    for (const r of libRows) L.push(`| ${r.title} | ${f1(r.samen)} | ${f1(r.playwright)} | ${f1(r.puppeteer)} | ${f1(r.floor)} | ${r.samenSuccess} | ${f2(r.ratio)}× |`);
    L.push('');
  });
} else {
  L.push('## Library track');
  L.push('');
  L.push('Not run.');
  L.push('');
}

if (mcp) {
  section('MCP track (what an agent experiences: task time)', mcpRows, () => {
    L.push('### Startup and per-task detail');
    L.push('');
    L.push('| Row | Tool | Median ms | Successful runs | Calls | Tokens in results (~) |');
    L.push('|---|---|---:|---:|---:|---:|');
    for (const st of mcpStartRows) {
      for (const [id, v] of Object.entries(st.table)) L.push(`| ${st.title} | ${mcpLabel[id]} | ${f1(v.med)} | ${v.n}/${v.of} | - | - |`);
    }
    for (const r of mcpRows) {
      for (const [id, v] of Object.entries(r.table)) L.push(`| ${r.title} | ${mcpLabel[id]} | ${f1(v.med)} | ${v.n}/${v.of} | ${v.calls ?? '-'} | ${v.tokens != null ? Math.round(v.tokens) : '-'} |`);
    }
    L.push('');
    if (mcp.meta.skipped?.length) {
      L.push('Skipped during the MCP run:');
      for (const s of mcp.meta.skipped) L.push(`- ${s}`);
      L.push('');
    }
  });
  L.push('MCP-track startup (spawn to first page, median ms): ' + mcpStartRows.map((r) => `Samen ${f1(r.samen)} vs best other ${r.best ? `${r.best.name} ${f1(r.best.m)}` : 'n/a'}`).join('; ') + '.');
  L.push('');
}

L.push('## Tools');
L.push('');
L.push('| Tool | Track | Ran in CI | Notes |');
L.push('|---|---|---|---|');
L.push('| Samen (in-process BoxManager) | Library | yes | `packages/core/dist`, no daemon or MCP hop |');
L.push('| Samen (MCP server) | MCP | yes | `packages/mcp/dist/index.js`, temp SAMEN_HOME, warm pool 0 |');
L.push('| Playwright (playwright-core 1.65.1) | Library | yes | `chromium.launch({ executablePath })` |');
L.push('| Puppeteer (puppeteer-core 25.19.0) | Library | yes | `puppeteer.launch({ executablePath, headless: true })` |');
L.push('| Raw CDP floor | Library (context) | yes | direct protocol calls, not a competitor |');
L.push('| @playwright/mcp 0.0.86 | MCP | yes | `--headless --isolated --executable-path` |');
L.push('| chrome-devtools-mcp 1.14.0 | MCP | yes | `--headless --isolated --executablePath` |');
L.push('| agent-browser 0.45.0 (CLI) | MCP | yes | one CLI process per call |');
L.push('| agent-browser 0.45.0 (`mcp` mode) | MCP | yes | tool names from its docs; eval argument and flag placement unverified until CI |');
L.push('');
L.push('Method notes: one Chrome binary (`CHROME_PATH`), headless, 1280x800, fresh profile per browser. Samen MCP runs warm pool 0. Tools run one at a time. Results describe this CI runner, not a general claim about any tool.');
L.push('');

writeFileSync(join(RESULTS, 'competitors.md'), L.join('\n'));
console.log(`Wrote ${join(RESULTS, 'competitors.md')} (library: ${lib ? libFiles.at(-1) : 'none'}, mcp: ${mcp ? 'yes' : 'none'})`);
