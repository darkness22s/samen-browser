import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const FIXTURES = join(here, 'fixtures');
const HOME = await mkdtemp(join(tmpdir(), 'samen-mcp-home-'));
const PORT = String(20000 + Math.floor(Math.random() * 20000));
process.env.SAMEN_HOME = HOME;
process.env.SAMEN_PORT = PORT;

const { DaemonClient } = await import('../packages/core/dist/index.js');

const PASSWORD = 'fixture-pass-123';
const USERNAME = 'test-user@example.test';

const EXPECTED_TOOLS = [
  'can_create',
  'can_list',
  'can_close',
  'navigate',
  'snapshot',
  'click',
  'type',
  'press',
  'scroll',
  'select_option',
  'hover',
  'screenshot',
  'evaluate',
  'back',
  'forward',
  'reload',
  'wait_for',
  'tabs_list',
  'tab_switch',
  'login',
  'credentials_list',
];

let base = '';
let server;
let mcp;
let boxId;

function textOf(result) {
  return result.content
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('\n');
}

async function call(name, args = {}) {
  return mcp.callTool({ name, arguments: args });
}

/** Call a tool, assert it succeeded, and return its text. */
async function callOk(name, args = {}) {
  const r = await call(name, args);
  assert.notEqual(r.isError, true, `${name} returned an error: ${textOf(r)}`);
  return r;
}

before(async () => {
  server = createServer(async (req, res) => {
    const name = basename(new URL(req.url, 'http://x').pathname) || 'form.html';
    try {
      const body = await readFile(join(FIXTURES, name));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(body);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  mcp = new Client({ name: 'samen-mcp-test', version: '0.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(root, 'packages/mcp/dist/index.js')],
    env: { ...process.env, SAMEN_HOME: HOME, SAMEN_PORT: PORT },
    stderr: 'pipe',
  });
  await mcp.connect(transport);
});

after(async () => {
  try {
    if (mcp) await mcp.close();
  } catch (err) {
    console.error('closing MCP client failed:', err);
  }
  try {
    if (server) await new Promise((resolve) => server.close(resolve));
  } catch (err) {
    console.error('closing fixture server failed:', err);
  }
  try {
    const daemon = await DaemonClient.connect({ dataDir: HOME });
    await daemon.shutdown();
  } catch (err) {
    console.error('daemon shutdown failed:', err);
  }
  await rm(HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
});

test('server lists every expected tool', { timeout: 30_000 }, async () => {
  const { tools } = await mcp.listTools();
  const names = tools.map((t) => t.name);
  for (const name of EXPECTED_TOOLS) {
    assert.ok(names.includes(name), `missing tool ${name}; got ${names.join(', ')}`);
  }
  for (const t of tools) {
    assert.ok(t.description && t.description.length > 10, `tool ${t.name} needs a description`);
  }
});

test('can_create, navigate, snapshot ref, click, screenshot', { timeout: 120_000 }, async () => {
  const created = await callOk('can_create', { name: 'mcp-test' });
  const info = JSON.parse(textOf(created));
  assert.match(info.id, /^b-/);
  boxId = info.id;

  const nav = await callOk('navigate', { can_id: boxId, url: `${base}/form.html` });
  const navText = textOf(nav);
  assert.match(navText, /^ok navigate \d+(\.\d+)?ms/);
  assert.match(navText, /\[1\]/);
  assert.match(navText, /# Form fixture/);

  const goMatch = navText.match(/\[(\d+)\] button "Go"/);
  assert.ok(goMatch, `no Go button in snapshot:\n${navText}`);
  const clicked = await callOk('click', { can_id: boxId, ref: Number(goMatch[1]) });
  assert.match(textOf(clicked), /^ok click/);

  const evaluated = await callOk('evaluate', {
    can_id: boxId,
    expression: "document.getElementById('out').textContent",
  });
  assert.match(textOf(evaluated), /"clicked"/);

  const shot = await callOk('screenshot', { can_id: boxId, quality: 60 });
  const image = shot.content.find((c) => c.type === 'image');
  assert.ok(image, 'screenshot returns an image content item');
  assert.equal(image.mimeType, 'image/jpeg');
  assert.ok(image.data.startsWith('/9j/'), 'screenshot is base64 JPEG');
});

test('errors come back as isError results, not protocol errors', { timeout: 30_000 }, async () => {
  const r = await call('snapshot', { can_id: 'b-nope' });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /^error: /);
});

test('login uses a stored credential without revealing the password', { timeout: 120_000 }, async () => {
  const daemon = await DaemonClient.connect({ dataDir: HOME });
  await daemon.addCredential({
    site: '127.0.0.1',
    label: 'fixture login',
    username: USERNAME,
    password: PASSWORD,
  });

  await callOk('navigate', { can_id: boxId, url: `${base}/login.html`, snapshot: false });
  const r = await callOk('login', { can_id: boxId });
  const text = textOf(r);
  assert.match(text, /Welcome/);
  assert.equal(text.includes(PASSWORD), false, 'login output must not contain the password');
});

test('credentials_list is redacted', { timeout: 30_000 }, async () => {
  const r = await callOk('credentials_list');
  const text = textOf(r);
  assert.equal(text.includes(PASSWORD), false, 'credentials_list must not contain the password');
  const list = JSON.parse(text);
  assert.ok(Array.isArray(list) && list.length >= 1);
  const entry = list.find((c) => c.site === '127.0.0.1');
  assert.ok(entry, 'fixture credential listed');
  assert.equal(entry.username, USERNAME);
  assert.equal(entry.password, undefined);
});

test('can_list and can_close', { timeout: 60_000 }, async () => {
  const listed = JSON.parse(textOf(await callOk('can_list')));
  assert.ok(listed.some((b) => b.id === boxId));
  await callOk('can_close', { can_id: boxId });
  const after = JSON.parse(textOf(await callOk('can_list')));
  assert.equal(
    after.some((b) => b.id === boxId),
    false,
  );
});
