// Per-tool adapters for the MCP track. Each adapter opens one agent-facing session and exposes the same ops:
// first (open + first page), nav, snap, click, type, shot, wait, eval (untimed check), close.
// Every timed op returns a call record: { ms, chars, tokensApprox, imageChars, isError, text }. Refs come from the
// latest snapshot text, as an agent reads them. Each adapter uses that tool's own tool names and defaults.
import { mkdtempSync, writeFileSync, readFileSync, statSync, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectMcp } from './mcp-client.mjs';

/** Repository root: this file is evals/lib/mcp-tools.mjs. */
export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..').replace(/\\/g, '/');
// Chrome comes from CHROME_PATH (CI sets it); the default is the Windows install path.
export const CHROME_WIN = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'; // env value
export const CHROME_FWD = CHROME_WIN.replace(/\\/g, '/'); // argv value
// Native agent-browser binary from the npm platform package (the npm shim runs this same binary).
const AB_BIN = `${REPO}/evals/node_modules/@agent-browser/cli-win32-x64-msvc/bin/agent-browser.exe`;
const DT_BIN = `${REPO}/evals/node_modules/chrome-devtools-mcp/out/Default/gen/src/bin/chrome-devtools-mcp.js`;
const PW_BIN = `${REPO}/evals/node_modules/@playwright/mcp/cli.js`;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const rec = (r) => ({ ms: r.ms, chars: r.chars, tokensApprox: r.tokensApprox, imageChars: r.imageChars, isError: r.isError, text: r.text });

/** Find a ref in the latest snapshot text for an element with this role and accessible name. */
export function findRef(kind, text, role, name) {
  const pat = {
    samen: `\\[(\\d+)\\] ${role} "${esc(name)}"`,
    playwright: `${role} "${esc(name)}"[^\\n]*\\[ref=((?:f\\d+)?e\\d+)\\]`,
    devtools: `uid=(\\S+) ${role} "${esc(name)}"`,
    agentbrowser: `${role} "${esc(name)}"[^\\n]*\\[ref=(e\\d+)\\]`,
  }[kind];
  const m = new RegExp(pat).exec(text ?? '');
  if (!m) throw new Error(`no ${role} "${name}" in latest snapshot (${kind})`);
  return m[1];
}

// ---------------------------------------------------------------- Samen (MCP, daemon-backed)
export const samen = {
  id: 'samen',
  label: 'Samen (MCP)',
  async open() {
    const home = mkdtempSync(join(tmpdir(), 'cmp-samen-'));
    // Warm pool off: the default is 2, and the pool is measured only in its own row (see the library track).
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ warmPool: 0 }));
    const port = String(40000 + Math.floor(Math.random() * 20000));
    const c = await connectMcp({
      command: process.execPath,
      args: [`${REPO}/packages/mcp/dist/index.js`],
      env: { SAMEN_HOME: home, SAMEN_PORT: port, SAMEN_CHROME_PATH: CHROME_WIN },
      cwd: home,
    });
    const id = JSON.parse((await c.call('can_create', { name: 'eval' })).text).id;
    return {
      client: c,
      port,
      first: (url) => c.call('navigate', { can_id: id, url, wait_until: 'load' }).then(rec),
      nav: (url) => c.call('navigate', { can_id: id, url, wait_until: 'load' }).then(rec),
      snap: () => c.call('snapshot', { can_id: id }).then(rec),
      click: (role, name, snapText) =>
        c.call('click', { can_id: id, ref: Number(findRef('samen', snapText, role, name)) }).then(rec),
      type: (role, name, text, snapText) =>
        c.call('type', { can_id: id, ref: Number(findRef('samen', snapText, role, name)), text, clear: true }).then(rec),
      shot: () => c.call('screenshot', { can_id: id, quality: 70 }).then(rec),
      wait: (text) => c.call('wait_for', { can_id: id, text, timeout_ms: 10000 }).then(rec),
      eval: (expr) => c.call('evaluate', { can_id: id, expression: expr }).then((r) => r.text),
      close: async () => {
        await c.call('can_close', { can_id: id }).catch(() => {});
        await c.close();
      },
    };
  },
};

// ---------------------------------------------------------------- Playwright MCP (@playwright/mcp)
/** Playwright MCP writes the snapshot to a YAML file by default and names the file in its reply. An agent reads that file,
 *  so the file text is part of the result it pays for, and the refs come from it. */
function withSnapshotFile(r, cwd) {
  const m = /([^\s()\[\]"'`]+\.ya?ml)/.exec(r.text ?? '');
  if (!m) return r;
  const p = /^([A-Za-z]:|\/)/.test(m[1]) ? m[1] : join(cwd, m[1]);
  if (!existsSync(p)) return r;
  const text = `${r.text}\n${readFileSync(p, 'utf8')}`;
  return { ...r, text, chars: text.length, tokensApprox: Math.round(text.length / 4) };
}

export const playwrightMcp = {
  id: 'playwright-mcp',
  label: '@playwright/mcp',
  async open() {
    const pwCwd = mkdtempSync(join(tmpdir(), 'cmp-pw-')); // its snapshot files land in cwd, so keep them out of the repo
    const c = await connectMcp({
      command: process.execPath,
      args: [PW_BIN, '--headless', '--isolated', '--executable-path', CHROME_FWD, '--viewport-size', '1280x800'],
      cwd: pwCwd,
    });
    return {
      client: c,
      first: (url) => c.call('browser_navigate', { url }).then(rec),
      nav: (url) => c.call('browser_navigate', { url }).then(rec),
      snap: () => c.call('browser_snapshot', {}).then((r) => rec(withSnapshotFile(r, pwCwd))),
      click: (role, name, snapText) =>
        c.call('browser_click', { element: name, ref: findRef('playwright', snapText, role, name) }).then(rec),
      type: (role, name, text, snapText) =>
        c.call('browser_type', { element: name, ref: findRef('playwright', snapText, role, name), text }).then(rec),
      shot: () => c.call('browser_take_screenshot', { type: 'jpeg' }).then(rec),
      wait: (text) => c.call('browser_wait_for', { text }).then(rec),
      eval: (expr) => c.call('browser_evaluate', { function: `() => (${expr})` }).then((r) => r.text),
      close: async () => {
        await c.call('browser_close', {}).catch(() => {});
        await c.close();
      },
    };
  },
};

// ---------------------------------------------------------------- Chrome DevTools MCP (chrome-devtools-mcp)
export const devtoolsMcp = {
  id: 'chrome-devtools-mcp',
  label: 'chrome-devtools-mcp',
  async open() {
    const c = await connectMcp({
      command: process.execPath,
      args: [DT_BIN, '--headless', '--isolated', '--executablePath', CHROME_FWD, '--viewport', '1280x800'],
      env: { CI: '1' }, // turns off its usage statistics upload
      cwd: mkdtempSync(join(tmpdir(), 'cmp-dt-')),
    });
    let pageId = null;
    // new_page prints "## Pages" with "N: url" lines; the new page is the last one listed.
    const lastPageId = (text) => {
      const lines = text.split('\n').filter((l) => /^\d+: /.test(l));
      return Number(lines[lines.length - 1].split(':')[0]);
    };
    // The page is created here so every workload can navigate it. open() is timed in startup and untimed elsewhere.
    pageId = lastPageId((await c.call('new_page', { url: 'about:blank' })).text);
    return {
      client: c,
      first: (url) => c.call('navigate_page', { pageId, type: 'url', url }).then(rec),
      nav: (url) => c.call('navigate_page', { pageId, type: 'url', url }).then(rec),
      snap: () => c.call('take_snapshot', { pageId }).then(rec),
      click: (role, name, snapText) => c.call('click', { pageId, uid: findRef('devtools', snapText, role, name) }).then(rec),
      type: (role, name, text, snapText) =>
        c.call('fill', { pageId, uid: findRef('devtools', snapText, role, name), value: text }).then(rec),
      shot: () => c.call('take_screenshot', { pageId, format: 'jpeg', quality: 70 }).then(rec),
      wait: (text) => c.call('wait_for', { pageId, text: [text], timeout: 10000 }).then(rec),
      eval: (expr) => c.call('evaluate_script', { pageId, function: `() => (${expr})` }).then((r) => r.text),
      close: () => c.close(),
    };
  },
};

// ---------------------------------------------------------------- agent-browser (CLI only, no MCP mode)
const fileSize = (p) => {
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
};

/** One CLI call = one process. Wall time includes process start, as an agent's shell tool sees it. */
function ab(session, args) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    execFile(
      AB_BIN,
      args,
      {
        windowsHide: true,
        timeout: 60000,
        env: { ...process.env, AGENT_BROWSER_SESSION: session, AGENT_BROWSER_EXECUTABLE_PATH: CHROME_FWD },
      },
      (err, stdout, stderr) => {
        const ms = performance.now() - t0;
        const text = `${stdout ?? ''}${err ? stderr || String(err.message) : ''}`;
        resolve({ ms, chars: text.length, tokensApprox: Math.round(text.length / 4), imageChars: 0, isError: !!err, text });
      },
    );
  });
}
export const agentBrowser = {
  id: 'agent-browser',
  label: 'agent-browser (CLI)',
  async open() {
    const session = `cmp${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`;
    const shotDir = mkdtempSync(join(tmpdir(), 'cmp-ab-'));
    let lastSnap = '';
    return {
      client: null,
      first: (url) => ab(session, ['open', url]).then(rec),
      nav: (url) => ab(session, ['open', url]).then(rec),
      snap: async () => {
        const r = await ab(session, ['snapshot']);
        lastSnap = r.text;
        return rec(r);
      },
      click: (role, name, snapText) => ab(session, ['click', `@${findRef('agentbrowser', snapText || lastSnap, role, name)}`]).then(rec),
      type: (role, name, text, snapText) =>
        ab(session, ['fill', `@${findRef('agentbrowser', snapText || lastSnap, role, name)}`, text]).then(rec),
      // agent-browser saves the image to a file and prints only the path, so the image size is the file's size.
      shot: () => {
        const p = join(shotDir, `s${Date.now()}.jpg`);
        return ab(session, ['screenshot', p]).then((r) => rec({ ...r, imageChars: fileSize(p) }));
      },
      wait: (text) => ab(session, ['wait', '--fn', `document.body.innerText.includes(${JSON.stringify(text)})`]).then(rec),
      eval: (expr) => ab(session, ['eval', expr]).then((r) => r.text),
      close: () => ab(session, ['close']).then(() => undefined),
    };
  },
};

// ---------------------------------------------------------------- agent-browser in MCP mode (`agent-browser mcp`, stdio)
// Tool names come from https://agent-browser.dev/commands (MCP server section). Refs come from the snapshot text as
// `[ref=eN]`, passed back as selector `@eN`. Two details are not in the docs and are unverified until a CI run:
// the executable flag position (global `--executable-path` before `mcp`) and the eval argument name (`expression`).
export const agentBrowserMcp = {
  id: 'agent-browser-mcp',
  label: 'agent-browser (MCP mode)',
  async open() {
    const session = `mcp${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`;
    const c = await connectMcp({
      command: AB_BIN,
      args: ['--executable-path', CHROME_FWD, 'mcp'],
      env: { AGENT_BROWSER_SESSION: session },
      cwd: mkdtempSync(join(tmpdir(), 'cmp-abm-')),
    });
    const call = (name, a = {}) => c.call(name, { session, ...a });
    // The eval argument is `script` (the server rejected `expression` in CI).
    const evalText = (expression) => call('agent_browser_eval', { script: expression }).then((r) => r.text);
    return {
      client: c,
      port: null,
      first: (url) => call('agent_browser_open', { url }).then(rec),
      nav: (url) => call('agent_browser_open', { url }).then(rec),
      snap: () => call('agent_browser_snapshot').then(rec),
      click: (role, name, snapText) =>
        call('agent_browser_click', { selector: `@${findRef('agentbrowser', snapText, role, name)}` }).then(rec),
      type: (role, name, text, snapText) =>
        call('agent_browser_fill', { selector: `@${findRef('agentbrowser', snapText, role, name)}`, text }).then(rec),
      shot: () => call('agent_browser_screenshot').then(rec),
      // No text-wait tool in the MCP profile: poll the page through eval, as an agent would with the CLI.
      wait: async (text) => {
        const t0 = performance.now();
        let rr;
        for (let i = 0; i < 200; i++) {
          rr = await call('agent_browser_eval', { script: `document.body.innerText.includes(${JSON.stringify(text)})` });
          if (/true/.test(rr.text)) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        return { ...rec(rr), ms: performance.now() - t0 };
      },
      eval: evalText,
      close: async () => {
        await call('agent_browser_close').catch(() => {});
        await c.close();
      },
    };
  },
};

export const TOOLS = { samen, playwrightMcp, devtoolsMcp, agentBrowser, agentBrowserMcp };
