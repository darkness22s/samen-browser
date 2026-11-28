import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(here, 'fixtures');
const HOME = await mkdtemp(join(tmpdir(), 'samen-core-home-'));
process.env.SAMEN_HOME = HOME;

const { BoxManager } = await import('../packages/core/dist/index.js');

const PASSWORD = 'fixture-pass-123';
const USERNAME = 'test-user@example.test';

const timings = { create: [], navigate: [], snapshot: [], click: [] };
const logs = [];
const seenPids = new Set();
let base = '';
let server;
let manager;
let credential;

function track(manager) {
  for (const pid of manager.processIds()) seenPids.add(pid);
}

/** Run an action, assert it succeeded, and return its result. Records the in-core timing per action. */
async function act(id, name, args = {}) {
  const r = await manager.action(id, name, args);
  assert.equal(r.ok, true, `${name} failed: ${r.ok ? '' : r.error}`);
  if (timings[name]) timings[name].push(r.ms);
  track(manager);
  return r.result;
}

function refOf(text, pattern) {
  const m = text.match(pattern);
  assert.ok(m, `snapshot has no line matching ${pattern}:\n${text}`);
  return Number(m[1]);
}

async function createBox(opts) {
  const t0 = performance.now();
  const info = await manager.create(opts);
  timings.create.push(Math.round(performance.now() - t0));
  track(manager);
  return info;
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
  manager = new BoxManager({ dataDir: HOME });
  manager.on('box:log', (e) => logs.push(e));
  credential = manager.vault.add({
    site: '127.0.0.1',
    label: 'fixture login',
    username: USERNAME,
    password: PASSWORD,
  });
});

after(async () => {
  await manager.closeAll();
  await new Promise((resolve) => server.close(resolve));
  // Every Chrome we launched must be gone.
  for (const pid of seenPids) {
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, `Chrome process ${pid} is still running after closeAll`);
  }
  console.log(`chrome processes launched and confirmed gone: ${seenPids.size}`);
  console.log('timings (ms):', JSON.stringify(timings));
  await rm(HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('box actions on the form fixture: navigate, snapshot, click, type, select, press, evaluate, screenshot, wait_for', { timeout: 120_000 }, async () => {
  const info = await createBox({ name: 'main' });
  assert.equal(info.status, 'idle');
  assert.equal(info.persistent, false);

  await act(info.id, 'navigate', { url: `${base}/form.html` });
  const snap = await act(info.id, 'snapshot', {});
  assert.match(snap, /# Form fixture/);
  assert.match(snap, /\[\d+\] link "Docs link" -> \/account\.html/);
  assert.match(snap, /\[\d+\] textbox "Email" value=""/);
  assert.match(snap, /\[\d+\] checkbox "Remember me"/);
  assert.match(snap, /\[\d+\] combobox "Country/);
  assert.match(snap, /Some visible text here\./);
  assert.ok(snap.length < 12000);

  const goRef = refOf(snap, /\[(\d+)\] button "Go"/);
  const emailRef = refOf(snap, /\[(\d+)\] textbox "Email"/);
  const countryRef = refOf(snap, /\[(\d+)\] combobox "Country/);

  const clicked = await act(info.id, 'click', { ref: goRef, snapshot: true });
  assert.equal(clicked.clicked, true);
  assert.match(clicked.snapshot, /clicked/);
  const out = await act(info.id, 'evaluate', { expression: "document.getElementById('out').textContent" });
  assert.equal(out, 'clicked');

  await act(info.id, 'type', { ref: emailRef, text: 'hello@example.test' });
  const typed = await act(info.id, 'evaluate', { expression: "document.getElementById('email').value" });
  assert.equal(typed, 'hello@example.test');

  await act(info.id, 'press', { key: 'Tab' });
  const focused = await act(info.id, 'evaluate', { expression: 'document.activeElement.id' });
  assert.equal(focused, 'remember');

  await act(info.id, 'select', { ref: countryRef, value: 'Netherlands' });
  const selected = await act(info.id, 'evaluate', { expression: "document.getElementById('country').value" });
  assert.equal(selected, 'NL');

  const sum = await act(info.id, 'evaluate', { expression: '1 + 1' });
  assert.equal(sum, 2);

  const shot = await act(info.id, 'screenshot', { quality: 60 });
  assert.equal(shot.mime, 'image/jpeg');
  assert.ok(shot.data.startsWith('/9j/'), 'screenshot is a base64 JPEG');
  assert.ok(shot.data.length > 1000);

  const waited = await act(info.id, 'wait_for', { text: 'clicked', timeoutMs: 2000 });
  assert.equal(waited.found, true);
  await assert.rejects(() => act(info.id, 'wait_for', { text: 'never-there', timeoutMs: 200 }), /Timed out/);

  // A target=_blank link opens a popup that becomes the active tab.
  const snap2 = await act(info.id, 'snapshot', {});
  const popupRef = refOf(snap2, /\[(\d+)\] link "Open popup"/);
  await act(info.id, 'click', { ref: popupRef });
  const tabs = await act(info.id, 'tabs_list', {});
  assert.equal(tabs.length, 2, `expected 2 tabs, got ${JSON.stringify(tabs)}`);
  const active = tabs.find((t) => t.active);
  assert.equal(active.title, 'Popup page');
  assert.equal(manager.get(info.id).tabs, 2);

  await act(info.id, 'tab_switch', { index: 0 });
  const title = await act(info.id, 'evaluate', { expression: 'document.title' });
  assert.equal(title, 'Form fixture');

  const after = manager.get(info.id);
  assert.equal(after.status, 'idle');
  assert.ok(after.lastAction && after.lastAction.ok);
  await manager.close(info.id);
});

test('login fills a saved credential in place; the password never leaves the engine', { timeout: 120_000 }, async () => {
  const info = await createBox({ name: 'login' });
  await act(info.id, 'navigate', { url: `${base}/login.html` });
  const result = await act(info.id, 'login', { snapshot: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.match(result.url, /\/account\.html$/);
  assert.match(result.snapshot, /Welcome/);
  assert.equal(result.site, '127.0.0.1');
  assert.equal(result.username, USERNAME);
  assert.ok(!JSON.stringify(result).includes(PASSWORD), 'password leaked into login result');
  await manager.close(info.id);
});

test('two-step login reveals the password field after the username step', { timeout: 120_000 }, async () => {
  const info = await createBox({ name: 'two-step' });
  await act(info.id, 'navigate', { url: `${base}/login-two-step.html` });
  const result = await act(info.id, 'login', { credentialId: credential.id, snapshot: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.steps.includes('next'), `steps: ${result.steps}`);
  assert.match(result.url, /\/account\.html$/);
  assert.match(result.snapshot, /Welcome/);
  assert.ok(!JSON.stringify(result).includes(PASSWORD), 'password leaked into two-step login result');
  await manager.close(info.id);
});

test('profiles: persistence is off by default and opt-in per settings', { timeout: 180_000 }, async () => {
  // Persistence off: a profile name still gives an ephemeral box.
  manager.settings.update({ persistProfiles: false });
  const a = await createBox({ name: 'a', profile: 'p1' });
  assert.equal(a.persistent, false);
  await act(a.id, 'navigate', { url: `${base}/login.html` });
  assert.equal((await act(a.id, 'login', {})).ok, true);
  await manager.close(a.id);

  const b = await createBox({ name: 'b', profile: 'p1' });
  await act(b.id, 'navigate', { url: `${base}/account.html` });
  const bSnap = await act(b.id, 'snapshot', {});
  assert.match(bSnap, /Signed out/);
  await manager.close(b.id);

  // Persistence on: the second box with the same profile is still logged in.
  manager.settings.update({ persistProfiles: true });
  const c = await createBox({ name: 'c', profile: 'p1' });
  assert.equal(c.persistent, true);
  await act(c.id, 'navigate', { url: `${base}/login.html` });
  assert.equal((await act(c.id, 'login', {})).ok, true);
  await manager.close(c.id);

  const d = await createBox({ name: 'd', profile: 'p1' });
  await act(d.id, 'navigate', { url: `${base}/account.html` });
  assert.match(await act(d.id, 'snapshot', {}), /Welcome/);

  // A persistent profile can be used by one open box at a time.
  await assert.rejects(() => manager.create({ name: 'e', profile: 'p1' }), /already used|in use/);
  const listed = await manager.profiles.list();
  const p1 = listed.find((p) => p.name === 'p1');
  assert.ok(p1, 'p1 is listed');
  assert.equal(p1.inUse, true);
  assert.ok(p1.sizeBytes > 0);
  await assert.rejects(() => manager.profiles.remove('p1'), /in use/);

  await manager.close(d.id);
  await manager.profiles.remove('p1');
  assert.equal((await manager.profiles.list()).some((p) => p.name === 'p1'), false);
  manager.settings.update({ persistProfiles: false });
});

test('vault: redacted listings, host matching, and no password in any event', { timeout: 30_000 }, async () => {
  const listed = manager.vault.list();
  assert.ok(listed.length >= 1);
  for (const c of listed) {
    assert.equal(c.password, undefined);
    assert.equal(typeof c.hasPassword, 'boolean');
  }
  assert.equal(manager.vault.matchForHost('www.127.0.0.1').id, credential.id);
  assert.equal(manager.vault.matchForHost('example.test'), null);
  const updated = manager.vault.update(credential.id, { password: '' });
  assert.equal(updated.hasPassword, true);
  assert.equal(manager.vault.getSecret(credential.id).password, PASSWORD);
  assert.equal(manager.vault.getSecret(credential.id).password, PASSWORD);

  // No box:log event may contain the password, and none may be missing timings.
  assert.ok(logs.length > 0);
  for (const e of logs) {
    assert.ok(!JSON.stringify(e).includes(PASSWORD), `password found in box:log ${JSON.stringify(e)}`);
    assert.equal(typeof e.ms, 'number');
  }
});
