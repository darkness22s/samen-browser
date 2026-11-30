import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { getDataDir } from './paths.js';
import { BoxManager, type ActionResult } from './manager.js';
import { SettingsStore, DEFAULT_SETTINGS, type SettingsPatch } from './settings.js';
import { CredentialVault, type CredentialInput, type CredentialPatch } from './vault.js';
import { ProfileStore } from './profiles.js';
import type { AppUpdatePatch } from './apps.js';

export const DAEMON_VERSION = '0.1.0';
export const DEFAULT_PORT = 47821;

const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
/** Preferred port plus the next 20. */
const PORT_ATTEMPTS = 21;

export interface StartDaemonOptions {
  port?: number;
  dataDir?: string;
}

export interface DaemonInfo {
  port: number;
  token: string;
  pid: number;
  startedAt: string;
  version: string;
}

export interface DaemonHandle {
  port: number;
  token: string;
  pid: number;
  dataDir: string;
  /** Stops listening, closes WebSocket clients and all boxes, removes daemon.json. Idempotent. */
  close(): Promise<void>;
  /** Resolves once shutdown has completed. */
  closed: Promise<void>;
}

export function daemonInfoPath(dataDir: string): string {
  return join(dataDir, 'daemon.json');
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Reply {
  status: number;
  body: unknown;
  after?: () => void;
}

const noop = () => {};

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Map an engine error to an HTTP status by its message. Unknown errors are 500. */
function classify(err: unknown): number {
  if (err instanceof HttpError) return err.status;
  const msg = errorMessage(err);
  if (/^No (box|can|credential|app)\b/.test(msg)) return 404;
  if (/limit reached|in use|already used|dedicated can|is being imported|already being imported/.test(msg)) return 409;
  if (/^No Chrome profile|is not installed here/.test(msg)) return 404;
  if (/required|^Invalid|not both|not imported yet/i.test(msg)) return 400;
  return 500;
}

function requireObject(v: unknown, name = 'body'): Record<string, any> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    throw new HttpError(400, `${name} must be a JSON object`);
  }
  return v as Record<string, any>;
}

function optString(v: unknown, name: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new HttpError(400, `${name} must be a string`);
  return v;
}

function settingsPatch(body: unknown): SettingsPatch {
  const src = requireObject(body);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (key in src) out[key] = src[key];
  }
  if ('persistProfiles' in out && typeof out.persistProfiles !== 'boolean') {
    throw new HttpError(400, 'persistProfiles must be a boolean');
  }
  if ('headless' in out && typeof out.headless !== 'boolean') {
    throw new HttpError(400, 'headless must be a boolean');
  }
  if ('maxBoxes' in out && (!Number.isInteger(out.maxBoxes) || (out.maxBoxes as number) < 1)) {
    throw new HttpError(400, 'maxBoxes must be a positive integer');
  }
  if ('warmPool' in out && (!Number.isInteger(out.warmPool) || (out.warmPool as number) < 0 || (out.warmPool as number) > 4)) {
    throw new HttpError(400, 'warmPool must be an integer from 0 to 4');
  }
  if ('screencast' in out && (typeof out.screencast !== 'object' || out.screencast === null)) {
    throw new HttpError(400, 'screencast must be an object');
  }
  if ('defaultChromeProfile' in out) {
    const v = out.defaultChromeProfile;
    if (v !== null && (typeof v !== 'string' || !v.trim())) {
      throw new HttpError(400, 'defaultChromeProfile must be a Chrome profile name or null');
    }
  }
  return out as SettingsPatch;
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, 'Malformed URL path');
  }
}

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk: Buffer) => {
      if (failed) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        failed = true;
        reject(new HttpError(413, 'Request body exceeds 5 MB'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new HttpError(400, 'Request body is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown, after?: () => void): void {
  const data = JSON.stringify(body);
  if (res.headersSent) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
  });
  res.end(data, after);
}

function writeDaemonInfo(dataDir: string, info: DaemonInfo): void {
  const file = daemonInfoPath(dataDir);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(info, null, 2), { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // best effort where POSIX modes do not apply
  }
  renameSync(tmp, file);
}

/** Remove daemon.json, but only if it still belongs to this process. */
function removeDaemonInfo(dataDir: string, pid: number): void {
  const file = daemonInfoPath(dataDir);
  try {
    const info = JSON.parse(readFileSync(file, 'utf8'));
    if (info.pid !== pid) return;
    unlinkSync(file);
  } catch {
    // already gone or unreadable
  }
}

function portFromEnv(): number | undefined {
  const raw = process.env.SAMEN_PORT;
  if (!raw || !raw.trim()) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`Invalid SAMEN_PORT: "${raw}"`);
  return n;
}

function listenOn(
  candidate: number,
  onRequest: (req: IncomingMessage, res: ServerResponse) => void,
  onUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void,
): Promise<Server> {
  const server = createServer(onRequest);
  server.on('upgrade', onUpgrade);
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once('error', onError);
    server.listen(candidate, '127.0.0.1', () => {
      server.off('error', onError);
      resolve(server);
    });
  });
}

/**
 * Start the Samen daemon in this process: one BoxManager with shared settings, vault and profile
 * stores, an HTTP API and a /events WebSocket, all bound to 127.0.0.1 and guarded by a bearer token.
 */
export async function startDaemon(opts: StartDaemonOptions = {}): Promise<DaemonHandle> {
  const dataDir = opts.dataDir ?? getDataDir();
  const token = randomBytes(32).toString('hex');
  const settings = new SettingsStore(dataDir);
  const vault = new CredentialVault(dataDir);
  const profiles = new ProfileStore(dataDir);
  const manager = new BoxManager({ dataDir, settings, vault, profiles });
  manager.warm();
  const apps = manager.apps;
  const preferred = opts.port ?? portFromEnv() ?? DEFAULT_PORT;

  let port = 0;
  const clients = new Map<WebSocket, { subs: Set<string> }>();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

  let markClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });

  // ------------------------------------------------------------------ auth

  const hostOk = (host: string | undefined) => host === `127.0.0.1:${port}` || host === `localhost:${port}`;

  const originOk = (origin: string | undefined) =>
    origin === undefined || origin === 'null' || origin.startsWith('file://');

  const tokenOk = (given: string | null | undefined): boolean => {
    if (!given) return false;
    const a = Buffer.from(given, 'utf8');
    const b = Buffer.from(token, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  };

  /** Returns an error reply if the request must be refused before routing. */
  const gate = (req: IncomingMessage): { status: number; error: string } | null => {
    if (!originOk(req.headers.origin)) return { status: 403, error: 'Cross-origin requests are not allowed' };
    if (!hostOk(req.headers.host)) return { status: 403, error: 'Invalid Host header' };
    const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '');
    if (!m || !tokenOk(m[1])) return { status: 401, error: 'Unauthorized' };
    return null;
  };

  // ------------------------------------------------------------------ HTTP routes

  const ok = (body: unknown): Reply => ({ status: 200, body });

  const route = async (method: string, parts: string[], body: unknown): Promise<Reply> => {
    const [head, id, sub] = parts;

    if (head === 'health' && parts.length === 1 && method === 'GET') {
      return ok({ ok: true, version: DAEMON_VERSION, pid: process.pid, boxes: manager.list().length });
    }

    if (head === 'boxes') {
      if (parts.length === 1 && method === 'GET') return ok({ boxes: manager.list() });
      if (parts.length === 1 && method === 'POST') {
        const b = requireObject(body);
        const info = await manager.create({
          name: optString(b.name, 'name'),
          profile: optString(b.profile, 'profile'),
          chromeProfile: optString(b.chromeProfile, 'chromeProfile'),
        });
        return { status: 201, body: info };
      }
      if (parts.length === 2 && id && method === 'GET') return ok(manager.get(id));
      if (parts.length === 3 && id && sub === 'logs' && method === 'GET') return ok({ logs: manager.logs(id) });
      if (parts.length === 3 && id && sub === 'app' && method === 'POST') {
        const b = requireObject(body);
        const appId = optString(b.appId, 'appId');
        const url = optString(b.url, 'url');
        return ok(await manager.openApp(id, { appId, url }));
      }
      if (parts.length === 3 && id && sub === 'app' && method === 'DELETE') {
        return ok(await manager.closeApp(id));
      }
      if (parts.length === 2 && id && method === 'DELETE') {
        await manager.close(id, 'closed by client (DELETE /boxes/:id)');
        return ok({ ok: true });
      }
      if (parts.length === 3 && id && sub === 'action' && method === 'POST') {
        const b = requireObject(body);
        if (typeof b.action !== 'string' || !b.action) throw new HttpError(400, 'action must be a non-empty string');
        const args = b.args === undefined ? {} : requireObject(b.args, 'args');
        manager.get(id); // 404 for an unknown box
        const result: ActionResult = await manager.action(id, b.action, args);
        return ok(result);
      }
    }

    if (head === 'apps') {
      if (parts.length === 1 && method === 'GET') return ok({ apps: apps.list() });
      if (parts.length === 1 && method === 'POST') {
        const url = optString(requireObject(body).url, 'url');
        if (!url) throw new HttpError(400, 'url is required');
        try {
          return ok(await apps.install(url));
        } catch (err) {
          // Bad input stays a 400; anything else is a failed fetch of the page, manifest or icon.
          if (/^(Invalid|Only http)/.test(errorMessage(err))) throw err;
          throw new HttpError(502, errorMessage(err));
        }
      }
      if (parts.length === 2 && id && method === 'PUT') {
        const b = requireObject(body);
        const patch: AppUpdatePatch = {};
        if ('name' in b) patch.name = b.name;
        if ('persist' in b) patch.persist = b.persist;
        return ok(apps.update(id, patch));
      }
      if (parts.length === 2 && id && method === 'DELETE') {
        await apps.remove(id);
        return ok({ ok: true });
      }
      if (parts.length === 3 && id && sub === 'launch' && method === 'POST') {
        return ok(await apps.launch(id));
      }
      if (parts.length === 3 && id && sub === 'icon' && method === 'GET') {
        const icon = apps.icon(id);
        if (!icon) throw new HttpError(404, 'App has no icon');
        return ok(icon);
      }
    }

    if (head === 'settings' && parts.length === 1) {
      if (method === 'GET') return ok(settings.get());
      if (method === 'PUT') {
        const patch = settingsPatch(body);
        if (typeof patch.defaultChromeProfile === 'string' && !manager.chrome.isImported(patch.defaultChromeProfile)) {
          throw new HttpError(400, `Chrome profile "${patch.defaultChromeProfile}" is not imported yet`);
        }
        return ok(settings.update(patch));
      }
    }

    if (head === 'chrome-profiles') {
      if (parts.length === 1 && method === 'GET') return ok(await manager.listChromeProfiles());
      if (parts.length === 3 && id && sub === 'import' && method === 'POST') {
        return ok(await manager.importChromeProfile(id));
      }
      if (parts.length === 2 && id && method === 'DELETE') {
        await manager.removeChromeProfile(id);
        return ok({ ok: true });
      }
    }

    if (head === 'credentials') {
      if (parts.length === 1 && method === 'GET') return ok({ credentials: vault.list() });
      if (parts.length === 1 && method === 'POST') {
        return { status: 201, body: vault.add(requireObject(body) as CredentialInput) };
      }
      if (parts.length === 2 && id && method === 'PUT') {
        return ok(vault.update(id, requireObject(body) as CredentialPatch));
      }
      if (parts.length === 2 && id && method === 'DELETE') {
        vault.remove(id);
        return ok({ ok: true });
      }
    }

    if (head === 'profiles') {
      if (parts.length === 1 && method === 'GET') return ok({ profiles: await profiles.list() });
      if (parts.length === 2 && id && method === 'DELETE') {
        await profiles.remove(id);
        return ok({ ok: true });
      }
    }

    if (head === 'shutdown' && parts.length === 1 && method === 'POST') {
      // Reply first; shut down once the response has been flushed.
      return { status: 200, body: { ok: true }, after: () => void close() };
    }

    throw new HttpError(404, 'Not found');
  };

  const handleHttp = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let reply: Reply;
    try {
      const denied = gate(req);
      if (denied) {
        send(res, denied.status, { ok: false, error: denied.error });
        return;
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const parts = url.pathname.split('/').filter(Boolean).map(safeDecode);
      const body = await readJson(req);
      reply = await route(req.method ?? 'GET', parts, body);
    } catch (err) {
      const status = classify(err);
      if (status === 500) console.error('[samen-daemon]', err);
      if (status === 413) res.setHeader('connection', 'close');
      reply = { status, body: { ok: false, error: errorMessage(err) } };
    }
    send(res, reply.status, reply.body, reply.after);
  };

  // ------------------------------------------------------------------ WebSocket

  const sendText = (ws: WebSocket, text: string) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(text, noop);
  };

  const broadcast = (msg: object) => {
    const text = JSON.stringify(msg);
    for (const ws of clients.keys()) sendText(ws, text);
  };

  const sendError = (ws: WebSocket, error: string) => sendText(ws, JSON.stringify({ type: 'error', error }));

  const dropClient = (ws: WebSocket) => {
    const client = clients.get(ws);
    if (!client) return;
    clients.delete(ws);
    for (const boxId of client.subs) {
      try {
        manager.removeViewer(boxId);
      } catch {
        // box already closed
      }
    }
  };

  const onClientMessage = (ws: WebSocket, raw: Buffer | ArrayBuffer | Buffer[]) => {
    const client = clients.get(ws);
    if (!client) return;
    let msg: any;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      sendError(ws, 'Invalid JSON');
      return;
    }
    const boxId = typeof msg?.boxId === 'string' ? msg.boxId : null;
    if (msg?.type === 'subscribe' && boxId) {
      if (client.subs.has(boxId)) return;
      try {
        manager.addViewer(boxId);
      } catch (err) {
        sendError(ws, errorMessage(err));
        return;
      }
      client.subs.add(boxId);
    } else if (msg?.type === 'unsubscribe' && boxId) {
      if (!client.subs.delete(boxId)) return;
      try {
        manager.removeViewer(boxId);
      } catch {
        // box already closed
      }
    } else {
      sendError(ws, 'Unknown message');
    }
  };

  wss.on('connection', (ws: WebSocket) => {
    clients.set(ws, { subs: new Set() });
    ws.on('message', (raw) => onClientMessage(ws, raw));
    ws.on('close', () => dropClient(ws));
    ws.on('error', () => dropClient(ws));
    sendText(ws, JSON.stringify({ type: 'hello', boxes: manager.list() }));
  });

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const reject = (status: number, text: string) => {
      socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/events') return reject(404, 'Not Found');
    if (!originOk(req.headers.origin) || !hostOk(req.headers.host)) return reject(403, 'Forbidden');
    if (!tokenOk(url.searchParams.get('token'))) return reject(401, 'Unauthorized');
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  };

  // ------------------------------------------------------------------ event fan-out

  // apps:changed comes from the AppStore's 'changed' event (install, update, remove, launch, and cans running apps).
  const broadcastApps = () => broadcast({ type: 'apps:changed', apps: apps.list() });
  const onCreated = (box: unknown) => broadcast({ type: 'box:created', box });
  const onUpdated = (box: unknown) => broadcast({ type: 'box:updated', box });
  const onClosed = (box: { id: string }) => {
    for (const client of clients.values()) client.subs.delete(box.id);
    broadcast({ type: 'box:closed', box });
  };
  const onLog = (log: Record<string, unknown>) => broadcast({ type: 'box:log', ...log });
  const onFrame = ({ boxId, data, ts }: { boxId: string; data: string; ts: number }) => {
    const text = JSON.stringify({ type: 'box:frame', boxId, data, ts });
    for (const [ws, client] of clients) {
      if (!client.subs.has(boxId) || ws.bufferedAmount > MAX_BUFFERED_BYTES) continue;
      sendText(ws, text);
    }
  };
  const onSettings = (s: unknown) => broadcast({ type: 'settings:changed', settings: s });

  const managerListeners: Array<[string, (...args: any[]) => void]> = [
    ['box:created', onCreated],
    ['box:updated', onUpdated],
    ['box:closed', onClosed],
    ['box:log', onLog],
    ['box:frame', onFrame],
  ];

  // ------------------------------------------------------------------ bind

  let server: Server | null = null;
  for (let i = 0; i < PORT_ATTEMPTS; i++) {
    try {
      server = await listenOn(preferred + i, (req, res) => void handleHttp(req, res), onUpgrade);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || i === PORT_ATTEMPTS - 1) throw err;
    }
  }
  if (!server) throw new Error('Could not bind the daemon port');
  const bound = server;
  port = (bound.address() as AddressInfo).port;

  const info: DaemonInfo = {
    port,
    token,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    version: DAEMON_VERSION,
  };
  try {
    writeDaemonInfo(dataDir, info);
  } catch (err) {
    bound.close();
    throw err;
  }

  for (const [name, fn] of managerListeners) manager.on(name, fn);
  settings.on('change', onSettings);
  apps.on('changed', broadcastApps);

  // ------------------------------------------------------------------ shutdown

  let closing: Promise<void> | null = null;

  const closeClients = () =>
    Promise.all(
      [...clients.keys()].map(
        (ws) =>
          new Promise<void>((resolve) => {
            if (ws.readyState === WebSocket.CLOSED) return resolve();
            const timer = setTimeout(() => {
              ws.terminate();
              resolve();
            }, 500);
            ws.once('close', () => {
              clearTimeout(timer);
              resolve();
            });
            ws.close(1001, 'daemon shutting down');
          }),
      ),
    ).then(() => {
      wss.close();
    });

  const doClose = async (): Promise<void> => {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    for (const [name, fn] of managerListeners) manager.off(name, fn);
    settings.off('change', onSettings);
    apps.off('changed', broadcastApps);

    // Stop accepting requests and drop idle keep-alive sockets.
    const stopped = new Promise<void>((resolve) => bound.close(() => resolve()));
    bound.closeAllConnections();

    await closeClients();
    await manager.closeAll();
    removeDaemonInfo(dataDir, process.pid);
    await stopped;
    markClosed();
  };

  const close = (): Promise<void> => {
    if (!closing) closing = doClose();
    return closing;
  };

  const onSignal = () => {
    void close();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  return { port, token, pid: process.pid, dataDir, close, closed };
}
