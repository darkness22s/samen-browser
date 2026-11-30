import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { daemonInfoPath, type DaemonInfo } from './daemon.js';
import { getDataDir } from './paths.js';
import type { BoxInfo, InputArgs } from './box.js';
import type { ActionResult, BoxLogEntry, CreateBoxOptions } from './manager.js';
import type { Settings, SettingsPatch } from './settings.js';
import type { CredentialInput, CredentialPatch, Redacted } from './vault.js';
import type { ProfileInfo } from './profiles.js';
import type { ChromeProfileInfo, ChromeProfileList } from './chrome-profiles.js';
import type { AppInfo, AppUpdatePatch } from './apps.js';

const LOCK_STALE_MS = 10_000;
const RECONNECT_MIN_MS = 250;
const RECONNECT_MAX_MS = 5000;
/** After this many failed reconnects, ensureDaemon() is called again (the daemon may have died). */
const REFRESH_AFTER_FAILURES = 2;

export interface DaemonEndpoint {
  port: number;
  token: string;
  pid: number;
  baseUrl: string;
}

export interface EnsureDaemonOptions {
  dataDir?: string;
  timeoutMs?: number;
}

export interface DaemonClientOptions {
  dataDir?: string;
  timeoutMs?: number;
}

export interface HealthInfo {
  ok: boolean;
  version: string;
  pid: number;
  boxes: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readDaemonInfo(dataDir: string): DaemonInfo | null {
  try {
    const info = JSON.parse(readFileSync(daemonInfoPath(dataDir), 'utf8'));
    return typeof info.port === 'number' && typeof info.token === 'string' ? (info as DaemonInfo) : null;
  } catch {
    return null;
  }
}

async function isHealthy(info: DaemonInfo, timeoutMs = 500): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/health`, {
      headers: { authorization: `Bearer ${info.token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.text();
    return res.ok;
  } catch {
    return false;
  }
}

function toEndpoint(info: DaemonInfo): DaemonEndpoint {
  return {
    port: info.port,
    token: info.token,
    pid: info.pid,
    baseUrl: `http://127.0.0.1:${info.port}`,
  };
}

function lockPath(dataDir: string): string {
  return join(dataDir, 'daemon.lock');
}

/** Take the spawn lock with `wx`. A lock older than LOCK_STALE_MS is considered abandoned. */
function tryLock(path: string): boolean {
  const attempt = (): boolean => {
    try {
      writeFileSync(path, String(process.pid), { flag: 'wx' });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw err;
    }
  };
  if (attempt()) return true;
  let age: number;
  try {
    age = Date.now() - statSync(path).mtimeMs;
  } catch {
    return attempt();
  }
  if (age <= LOCK_STALE_MS) return false;
  try {
    unlinkSync(path);
  } catch {
    // raced with another client; fall through to attempt
  }
  return attempt();
}

function releaseLock(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // already gone
  }
}

/** Start a detached daemon from this package's build. Works under Node and under Electron's main process. */
function spawnDaemon(dataDir: string): void {
  const script = fileURLToPath(new URL('./daemon-cli.js', import.meta.url));
  // No inherited handles: stdio is ignored (no pipes to the parent shell or MCP client), the child is
  // detached and unref'd, and no shell is involved. Otherwise a parent waiting on our pipes would hang.
  const child = spawn(process.execPath, [script], {
    detached: true,
    stdio: 'ignore',
    shell: false,
    windowsHide: true,
    env: { ...process.env, SAMEN_HOME: dataDir, ELECTRON_RUN_AS_NODE: '1' },
  });
  child.on('error', () => {});
  child.unref();
}

/**
 * Return a healthy daemon, starting one if needed. Reuses the daemon named in daemon.json when its
 * /health answers with the stored token. Otherwise spawns one (guarded by daemon.lock) and polls.
 */
export async function ensureDaemon(opts: EnsureDaemonOptions = {}): Promise<DaemonEndpoint> {
  const dataDir = opts.dataDir ?? getDataDir();
  const timeoutMs = opts.timeoutMs ?? 8000;
  mkdirSync(dataDir, { recursive: true });

  const existing = readDaemonInfo(dataDir);
  if (existing && (await isHealthy(existing))) return toEndpoint(existing);

  const lock = lockPath(dataDir);
  const deadline = Date.now() + timeoutMs;
  let holding = false;
  let spawned = false;
  try {
    for (;;) {
      const info = readDaemonInfo(dataDir);
      if (info && (await isHealthy(info))) return toEndpoint(info);
      if (!spawned && tryLock(lock)) {
        holding = true;
        spawned = true;
        spawnDaemon(dataDir);
      }
      if (Date.now() >= deadline) break;
      await sleep(100);
    }
  } finally {
    if (holding) releaseLock(lock);
  }
  throw new Error(`Samen daemon did not become healthy within ${timeoutMs} ms`);
}

/** Typed client for the daemon's HTTP API and /events WebSocket. */
export class DaemonClient extends EventEmitter {
  #endpoint: DaemonEndpoint;
  readonly #dataDir: string;
  readonly #timeoutMs: number;
  #ws: WebSocket | null = null;
  #subs = new Set<string>();
  #wantEvents = false;
  #closed = false;
  #connected = false;
  #backoff = RECONNECT_MIN_MS;
  #failures = 0;
  #timer: NodeJS.Timeout | null = null;

  constructor(endpoint: DaemonEndpoint, opts: DaemonClientOptions = {}) {
    super();
    this.#endpoint = endpoint;
    this.#dataDir = opts.dataDir ?? getDataDir();
    this.#timeoutMs = opts.timeoutMs ?? 8000;
  }

  /** Ensure a daemon is running and return a client for it. */
  static async connect(opts: DaemonClientOptions = {}): Promise<DaemonClient> {
    const dataDir = opts.dataDir ?? getDataDir();
    const timeoutMs = opts.timeoutMs ?? 8000;
    const endpoint = await ensureDaemon({ dataDir, timeoutMs });
    return new DaemonClient(endpoint, { dataDir, timeoutMs });
  }

  get baseUrl(): string {
    return this.#endpoint.baseUrl;
  }

  get pid(): number {
    return this.#endpoint.pid;
  }

  // ------------------------------------------------------------------ HTTP

  async #request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.#endpoint.token}` };
    let payload: string | undefined;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(this.#endpoint.baseUrl + path, { method, headers, body: payload });
    const text = await res.text();
    let data: any = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!res.ok) throw new Error(data?.error ?? `${method} ${path} failed with HTTP ${res.status}`);
    return data as T;
  }

  health(): Promise<HealthInfo> {
    return this.#request('GET', '/health');
  }

  async listBoxes(): Promise<BoxInfo[]> {
    return (await this.#request<{ boxes: BoxInfo[] }>('GET', '/boxes')).boxes;
  }

  createBox(opts: CreateBoxOptions = {}): Promise<BoxInfo> {
    return this.#request('POST', '/boxes', opts);
  }

  getBox(id: string): Promise<BoxInfo> {
    return this.#request('GET', `/boxes/${encodeURIComponent(id)}`);
  }

  /** Action history of a box (oldest first, at most 200 entries). Survives viewers coming and going. */
  async getLogs(id: string): Promise<BoxLogEntry[]> {
    return (await this.#request<{ logs: BoxLogEntry[] }>('GET', `/boxes/${encodeURIComponent(id)}/logs`)).logs;
  }

  async closeBox(id: string): Promise<void> {
    await this.#request('DELETE', `/boxes/${encodeURIComponent(id)}`);
  }

  /** Run a box action. Resolves with `{ ok, result, ms }` or `{ ok: false, error, ms }`; does not throw on ok:false. */
  action(id: string, action: string, args: Record<string, any> = {}): Promise<ActionResult> {
    return this.#request('POST', `/boxes/${encodeURIComponent(id)}/action`, { action, args });
  }

  /**
   * Forward a pointer, key or text event to a can (the `input` action). Fast path: no status change, no log, no
   * snapshot. Resolves with `{ ok, result, ms }`; ok:false is returned, not thrown.
   */
  input(id: string, args: InputArgs): Promise<ActionResult> {
    return this.action(id, 'input', args);
  }

  getSettings(): Promise<Settings> {
    return this.#request('GET', '/settings');
  }

  updateSettings(patch: SettingsPatch): Promise<Settings> {
    return this.#request('PUT', '/settings', patch);
  }

  async listCredentials(): Promise<Redacted[]> {
    return (await this.#request<{ credentials: Redacted[] }>('GET', '/credentials')).credentials;
  }

  addCredential(cred: CredentialInput): Promise<Redacted> {
    return this.#request('POST', '/credentials', cred);
  }

  updateCredential(id: string, cred: CredentialPatch): Promise<Redacted> {
    return this.#request('PUT', `/credentials/${encodeURIComponent(id)}`, cred);
  }

  async deleteCredential(id: string): Promise<void> {
    await this.#request('DELETE', `/credentials/${encodeURIComponent(id)}`);
  }

  async listProfiles(): Promise<ProfileInfo[]> {
    return (await this.#request<{ profiles: ProfileInfo[] }>('GET', '/profiles')).profiles;
  }

  async deleteProfile(name: string): Promise<void> {
    await this.#request('DELETE', `/profiles/${encodeURIComponent(name)}`);
  }

  /** Your Chrome profiles and their import state. Never includes cookies or other profile contents. */
  listChromeProfiles(): Promise<ChromeProfileList> {
    return this.#request('GET', '/chrome-profiles');
  }

  /** Import (or refresh) a Chrome profile by its directory name, e.g. 'Default'. */
  importChromeProfile(dir: string): Promise<ChromeProfileInfo> {
    return this.#request('POST', `/chrome-profiles/${encodeURIComponent(dir)}/import`);
  }

  /** Remove an imported Chrome profile. Refused while an open can uses it. */
  async removeChromeProfile(dir: string): Promise<void> {
    await this.#request('DELETE', `/chrome-profiles/${encodeURIComponent(dir)}`);
  }

  async listApps(): Promise<AppInfo[]> {
    return (await this.#request<{ apps: AppInfo[] }>('GET', '/apps')).apps;
  }

  /** Install an app from a page URL. Installing a start URL that is already installed returns that app. */
  installApp(url: string): Promise<AppInfo> {
    return this.#request('POST', '/apps', { url });
  }

  updateApp(id: string, patch: AppUpdatePatch): Promise<AppInfo> {
    return this.#request('PUT', `/apps/${encodeURIComponent(id)}`, patch);
  }

  /** Closes the app's running can first. Deletes its saved profile if one exists and no can uses it. */
  async removeApp(id: string): Promise<void> {
    await this.#request('DELETE', `/apps/${encodeURIComponent(id)}`);
  }

  /** Open the app in a can. If the app already has a running can, returns that can's info instead. */
  launchApp(id: string): Promise<BoxInfo> {
    return this.#request('POST', `/apps/${encodeURIComponent(id)}/launch`);
  }

  /**
   * Run an installed app in an existing can, as an installed app (see BoxManager.openApp). Give `appId`, or a web app
   * `url` to install first.
   */
  openApp(canId: string, target: { appId?: string; url?: string }): Promise<BoxInfo> {
    return this.#request('POST', `/boxes/${encodeURIComponent(canId)}/app`, target);
  }

  /** Return a can from app mode to normal browsing. */
  closeApp(canId: string): Promise<BoxInfo> {
    return this.#request('DELETE', `/boxes/${encodeURIComponent(canId)}/app`);
  }

  /** The app's icon as base64, or null when it has none. */
  async getAppIcon(id: string): Promise<{ mime: string; data: string } | null> {
    const res = await fetch(`${this.#endpoint.baseUrl}/apps/${encodeURIComponent(id)}/icon`, {
      headers: { authorization: `Bearer ${this.#endpoint.token}` },
    });
    const text = await res.text();
    if (res.status === 404) return null;
    const data = text ? (JSON.parse(text) as { error?: string } & Partial<{ mime: string; data: string }>) : null;
    if (!res.ok || !data?.mime || typeof data.data !== 'string') {
      throw new Error(data?.error ?? `GET /apps/${id}/icon failed with HTTP ${res.status}`);
    }
    return { mime: data.mime, data: data.data };
  }

  /** Ask the daemon to shut down. This client stops reconnecting afterwards. */
  async shutdown(): Promise<void> {
    try {
      await this.#request('POST', '/shutdown');
    } finally {
      this.close();
    }
  }

  // ------------------------------------------------------------------ events

  /**
   * Open the /events socket. Resolves once connected; rejects if the first attempt fails. After that,
   * drops are retried with backoff (250 ms doubling to 5 s). Every message is emitted under its `type`
   * and as 'event'. Also emits 'connection' with { connected }.
   */
  async connectEvents(): Promise<void> {
    this.#closed = false;
    if (this.#ws?.readyState === WebSocket.OPEN) return;
    this.#wantEvents = true;
    try {
      await this.#connectOnce();
    } catch (err) {
      this.#wantEvents = false;
      throw err;
    }
  }

  subscribe(boxId: string): void {
    if (this.#subs.has(boxId)) return;
    this.#subs.add(boxId);
    this.#send({ type: 'subscribe', boxId });
  }

  unsubscribe(boxId: string): void {
    if (!this.#subs.delete(boxId)) return;
    this.#send({ type: 'unsubscribe', boxId });
  }

  /** Stop the event socket and any reconnect attempts. */
  close(): void {
    this.#closed = true;
    this.#wantEvents = false;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    const ws = this.#ws;
    this.#ws = null;
    ws?.close();
    this.#setConnected(false);
  }

  #send(msg: object): void {
    if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify(msg));
  }

  #setConnected(connected: boolean): void {
    if (this.#connected === connected) return;
    this.#connected = connected;
    this.emit('connection', { connected });
  }

  #connectOnce(): Promise<void> {
    const { port, token } = this.#endpoint;
    const url = `ws://127.0.0.1:${port}/events?token=${encodeURIComponent(token)}`;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      this.#ws = ws;
      let opened = false;

      ws.on('open', () => {
        opened = true;
        this.#failures = 0;
        this.#backoff = RECONNECT_MIN_MS;
        for (const boxId of this.#subs) ws.send(JSON.stringify({ type: 'subscribe', boxId }));
        this.#setConnected(true);
        resolve();
      });

      ws.on('message', (raw) => this.#dispatch(raw));

      // 'error' is always followed by 'close'; handle the outcome there.
      ws.on('error', () => {});

      ws.on('close', () => {
        if (this.#ws === ws) this.#ws = null;
        if (!opened) {
          reject(new Error('Could not connect to the daemon event socket'));
          return;
        }
        this.#setConnected(false);
        if (this.#wantEvents && !this.#closed) this.#scheduleReconnect();
      });
    });
  }

  #dispatch(raw: Buffer | ArrayBuffer | Buffer[]): void {
    let msg: any;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;
    // Server-side errors go only to 'event' so they cannot clash with EventEmitter's 'error'.
    if (msg.type !== 'error') this.emit(msg.type, msg);
    this.emit('event', msg);
  }

  #scheduleReconnect(): void {
    if (this.#timer || this.#closed) return;
    const delay = this.#backoff;
    this.#backoff = Math.min(this.#backoff * 2, RECONNECT_MAX_MS);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#reconnect();
    }, delay);
  }

  async #reconnect(): Promise<void> {
    if (!this.#wantEvents || this.#closed) return;
    try {
      if (this.#failures >= REFRESH_AFTER_FAILURES) {
        const fresh = await ensureDaemon({ dataDir: this.#dataDir, timeoutMs: this.#timeoutMs });
        if (this.#closed) return;
        this.#endpoint = fresh;
      }
      await this.#connectOnce();
    } catch {
      this.#failures += 1;
      this.#scheduleReconnect();
    }
  }
}
