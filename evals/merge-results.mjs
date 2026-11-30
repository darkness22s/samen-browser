#!/usr/bin/env node
// Merges per-round results from CI artifacts into the top-level evals/results files.
// Input: a directory tree (default evals/results/ci) with one library JSON per round (run.mjs output) and one
// competitors-mcp-*.json per round (mcp-track.mjs output). Output: evals/results/<stamp>.json + latest.md (library
// track, pooled across rounds) and evals/results/competitors-mcp.json (MCP track, pooled). Then run build-competitors.mjs.
import { readdirSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildMarkdown, buildSummary } from './lib/report.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const RESULTS = join(here, 'results');
const SRC = process.argv[2] ? resolve(process.argv[2]) : join(RESULTS, 'ci');

/** Every file under dir whose basename matches the pattern. */
function walk(dir, re, out = []) {
  let entries = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, re, out);
    else if (re.test(name)) out.push(p);
  }
  return out;
}

// ---------------------------------------------------------------- library track
const libFiles = walk(SRC, /^\d{4}-\d{2}-\d{2}T.*\.json$/).sort();
if (libFiles.length) {
  const docs = libFiles.map((f) => JSON.parse(readFileSync(f, 'utf8')));
  const store = { workloads: {}, web: {} };
  for (const d of docs) {
    for (const [id, entry] of Object.entries(d.raw.workloads)) {
      store.workloads[id] ??= { title: entry.title, kind: entry.kind };
      for (const [sys, recs] of Object.entries(entry)) {
        if (sys === 'title' || sys === 'kind') continue;
        store.workloads[id][sys] ??= [];
        store.workloads[id][sys].push(...recs);
      }
    }
    for (const [url, entry] of Object.entries(d.raw.web ?? {})) {
      store.web[url] ??= {};
      for (const [sys, recs] of Object.entries(entry)) {
        store.web[url][sys] ??= [];
        store.web[url][sys].push(...recs);
      }
    }
  }
  const meta = {
    ...docs[0].meta,
    rounds: docs.length,
    roundsMerged: libFiles.map((f) => f.split(/[\\/]/).at(-1)),
    durationSec: docs.reduce((a, d) => a + (d.meta.durationSec ?? 0), 0),
    leftoverProcessesKilled: docs.flatMap((d) => d.meta.leftoverProcessesKilled ?? []),
  };
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  mkdirSync(RESULTS, { recursive: true });
  writeFileSync(join(RESULTS, `${stamp}.json`), JSON.stringify({ meta, summary: buildSummary(store), raw: store }, null, 2));
  writeFileSync(join(RESULTS, 'latest.md'), buildMarkdown(store, meta));
  console.log(`Library: merged ${docs.length} round file(s) into ${stamp}.json and latest.md`);
} else {
  console.log('Library: no round files found');
}

// ---------------------------------------------------------------- MCP track
const mcpFiles = walk(SRC, /^competitors-mcp-.+\.json$/).sort();
if (mcpFiles.length) {
  const docs = mcpFiles.map((f) => JSON.parse(readFileSync(f, 'utf8')));
  const out = { meta: { ...docs[0].meta, rounds: docs.length, tools: [], skipped: [] }, startup: {}, workloads: {} };
  for (const d of docs) {
    for (const t of d.meta.tools ?? []) if (!out.meta.tools.some((x) => x.id === t.id)) out.meta.tools.push(t);
    out.meta.skipped.push(...(d.meta.skipped ?? []));
    for (const [id, recs] of Object.entries(d.startup ?? {})) (out.startup[id] ??= []).push(...recs);
    for (const [id, byW] of Object.entries(d.workloads ?? {})) {
      out.workloads[id] ??= {};
      for (const [wid, recs] of Object.entries(byW)) (out.workloads[id][wid] ??= []).push(...recs);
    }
  }
  mkdirSync(RESULTS, { recursive: true });
  writeFileSync(join(RESULTS, 'competitors-mcp.json'), JSON.stringify(out, null, 2));
  console.log(`MCP: merged ${docs.length} round file(s) into competitors-mcp.json`);
} else {
  console.log('MCP: no round files found');
}
