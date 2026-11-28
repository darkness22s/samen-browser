import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(here, 'fixtures');
const HOME = await mkdtemp(join(tmpdir(), 'samen-daemon-home-'));
const DAEMON_JSON = join(HOME, 'daemon.json');
const PORT_BASE = 40000 + Math.floor(Math.random() * 20000);
process.env.SAMEN_HOME = HOME;
process.env.SAMEN_PORT = String(PORT_BASE);

const { ensureDaemon, DaemonClient } = await import('../packages/core/dist/index.js');

const CRED_PASSWORD = 'daemon-fixture-pass-456';

let base = '';
let fixtureServer;
let endpoint = null;
let client = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(pred, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await sleep(100);
  }
  assert.fail(`timed out: ${label}`);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Resolve with the next event of `type` matching `pred`; rejects after timeoutMs. */
function waitForEvent(emitter, type, pred = () => true, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const onEvt = (e) => {
      if (!pred(e)) return;
      clearTimeout(timer);
      emitter.off(type, onEvt);
      resolve(e);
    };
    const timer = setTimeout(() => {
      emitter.off(type, onEvt);
      reject(new Error(`timed out waiting for event ${type}`));
    }, timeoutMs);
    emitter.on(type, onEvt);
  });
}

/** Raw HTTP request, so tests can send headers a fetch client would not (Origin, Host). */
function rawRequest(path, headers = {}, port = endpoint.port) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

function readDaemonFile() {
  try {
    return JSON.parse(readFileSync(DAEMON_JSON, 'utf8'));
  } catch {
    return null;
  }
}

before(async () => {
  fixtureServer = createServer(async (req, res) => {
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
  await new Promise((resolve) => fixtureServer.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${fixtureServer.address().port}`;
});

after(async () => {
  try {
    if (client) client.close();
  } catch {
    // ignore
  }
  const info = readDaemonFile();
  if (info && alive(info.pid)) {
    try {
      await new DaemonClient({ ...info, baseUrl: `http://127.0.0.1:${info.port}` }, { dataDir: HOME }).shutdown();
    } catch {
      // fall through to a hard kill
    }
    await waitUntil(async () => !alive(info.pid), 10_000, 'daemon exit').catch(() => {});
    if (alive(info.pid)) {
      try {
        process.kill(info.pid);
      } catch {
        // gone
      }
    }
  }
  await new Promise((resolve) => fixtureServer.close(resolve));
  await rm(HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('ensureDaemon spawns a detached daemon and a second call reuses it', { timeout: 30_000 }, async () => {
  endpoint = await ensureDaemon({ dataDir: HOME, timeoutMs: 8000 });
  assert.ok(endpoint.port >= PORT_BASE && endpoint.port <= PORT_BASE + 20, `port ${endpoint.port}`);
  assert.equal(endpoint.baseUrl, `http://127.0.0.1:${endpoint.port}`);
  assert.match(endpoint.token, /^[0-9a-f]{64}$/);

  const info = readDaemonFile();
  assert.ok(info, 'daemon.json written');
  assert.equal(info.pid, endpoint.pid);
  assert.equal(info.token, endpoint.token);
  assert.equal(info.port, endpoint.port);
  assert.ok(alive(endpoint.pid));

  const again = await ensureDaemon({ dataDir: HOME, timeoutMs: 8000 });
  assert.equal(again.pid, endpoint.pid, 'second ensureDaemon reuses the same daemon');
  assert.equal(again.port, endpoint.port);
});

test('HTTP auth: token required, Origin and Host rejected', { timeout: 30_000 }, async () => {
  const noToken = await rawRequest('/health');
  assert.equal(noToken.status, 401);
  assert.equal(JSON.parse(noToken.body).ok, false);

  const badToken = await rawRequest('/health', { authorization: 'Bearer nope' });
  assert.equal(badToken.status, 401);

  const good = await rawRequest('/health', { authorization: `Bearer ${endpoint.token}` });
  assert.equal(good.status, 200);
  const health = JSON.parse(good.body);
  assert.equal(health.ok, true);
  assert.equal(health.pid, endpoint.pid);
  assert.equal(typeof health.version, 'string');

  const evilOrigin = await rawRequest(
    '/health',
    { authorization: `Bearer ${endpoint.token}`, origin: 'http://evil.example' },
    endpoint.port,
  );
  assert.equal(evilOrigin.status, 403);

  const nullOrigin = await rawRequest('/health', { authorization: `Bearer ${endpoint.token}`, origin: 'null' });
  assert.equal(nullOrigin.status, 200);

  const badHost = await rawRequest('/health', {
    authorization: `Bearer ${endpoint.token}`,
    host: `evil.example:${endpoint.port}`,
  });
  assert.equal(badHost.status, 403);

  const notFound = await rawRequest('/nope', { authorization: `Bearer ${endpoint.token}` });
  assert.equal(notFound.status, 404);

  const wsStatus = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${endpoint.port}/events?token=wrong`);
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.on('error', () => {});
    ws.on('open', () => resolve('open'));
  });
  assert.equal(wsStatus, 401);
});

test('DaemonClient: create box, navigate, snapshot, and events over WebSocket', { timeout: 60_000 }, async () => {
  client = await DaemonClient.connect({ dataDir: HOME });
  assert.equal(client.pid, endpoint.pid);
  await client.connectEvents();

  const health = await client.health();
  assert.equal(health.ok, true);

  const createdP = waitForEvent(client, 'box:created');
  const box = await client.createBox({ name: 'main' });
  const created = await createdP;
  assert.equal(created.box.id, box.id);
  assert.equal(box.status, 'idle');

  const logP = waitForEvent(client, 'box:log', (e) => e.boxId === box.id && e.action === 'navigate');
  const nav = await client.action(box.id, 'navigate', { url: `${base}/form.html` });
  assert.equal(nav.ok, true, nav.error);
  await logP;

  const snap = await client.action(box.id, 'snapshot', {});
  assert.equal(snap.ok, true, snap.error);
  assert.match(snap.result, /\[1\]/);

  const bad = await client.action(box.id, 'no-such-action', {});
  assert.equal(bad.ok, false);
  assert.equal(typeof bad.error, 'string');

  const got = await client.getBox(box.id);
  assert.equal(got.id, box.id);
  assert.equal(got.url, `${base}/form.html`);
});

test('subscribe to a box delivers box:frame events', { timeout: 60_000 }, async () => {
  const boxes = await client.listBoxes();
  assert.equal(boxes.length, 1);
  const boxId = boxes[0].id;

  const frameP = waitForEvent(client, 'box:frame', (e) => e.boxId === boxId, 5000);
  client.subscribe(boxId);
  await sleep(300);
  const nav = await client.action(boxId, 'navigate', { url: `${base}/account.html` });
  assert.equal(nav.ok, true, nav.error);
  const frame = await frameP;
  assert.equal(typeof frame.data, 'string');
  assert.ok(frame.data.length > 0);
  client.unsubscribe(boxId);
});

test('credentials are stored and listed without passwords', { timeout: 30_000 }, async () => {
  await assert.rejects(
    () => client.addCredential({ site: '127.0.0.1', username: 'someone', password: '' }),
    /password/i,
  );

  const cred = await client.addCredential({
    site: '127.0.0.1',
    label: 'daemon fixture',
    username: 'test-user@example.test',
    password: CRED_PASSWORD,
  });
  assert.equal(cred.hasPassword, true);
  assert.equal('password' in cred, false);

  const list = await client.listCredentials();
  assert.equal(list.length, 1);
  const dump = JSON.stringify(list);
  assert.equal(/"password"/.test(dump), false, 'no password key in listing');
  assert.equal(dump.includes(CRED_PASSWORD), false, 'no password value in listing');

  const renamed = await client.updateCredential(cred.id, { label: 'renamed' });
  assert.equal(renamed.label, 'renamed');
  assert.equal(renamed.hasPassword, true);

  await client.deleteCredential(cred.id);
  assert.equal((await client.listCredentials()).length, 0);
});

test('PUT /settings round-trips and emits settings:changed', { timeout: 30_000 }, async () => {
  const changedP = waitForEvent(client, 'settings:changed', (e) => e.settings.persistProfiles === true);
  const next = await client.updateSettings({ persistProfiles: true });
  assert.equal(next.persistProfiles, true);
  await changedP;
  assert.equal((await client.getSettings()).persistProfiles, true);

  await client.updateSettings({ persistProfiles: false });
  assert.equal((await client.getSettings()).persistProfiles, false);
});

test('closing a box emits box:closed and removes it', { timeout: 60_000 }, async () => {
  const boxId = (await client.listBoxes())[0].id;
  const closedP = waitForEvent(client, 'box:closed', (e) => e.box.id === boxId);
  await client.closeBox(boxId);
  const evt = await closedP;
  assert.equal(evt.box.id, boxId);
  assert.equal((await client.listBoxes()).length, 0);
  await assert.rejects(() => client.getBox(boxId), /No box/);
});

test('shutdown exits the daemon and removes daemon.json', { timeout: 30_000 }, async () => {
  const pid = endpoint.pid;
  await client.shutdown();
  client = null;
  await waitUntil(async () => !alive(pid), 10_000, 'daemon process exits');
  assert.equal(existsSync(DAEMON_JSON), false, 'daemon.json removed');
});
