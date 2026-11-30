import { app, BrowserWindow, Menu, ipcMain, nativeTheme } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type * as Core from '@samen/core';
import type { App, Box, ChromeProfile, ChromeProfileList, CredentialInput, CredentialRedacted, InputArgs, AppPatch, ProfileInfo, SamenEvent, Settings } from './renderer/shared';

// Capture mode for review: SAMEN_CAPTURE=<file.png> writes a screenshot after the page
// has loaded and quits. SAMEN_CAPTURE_VIEW=settings|settings-bottom|focus|hover|empty|install opens a view first.
const captureFile = process.env.SAMEN_CAPTURE;
const captureView = process.env.SAMEN_CAPTURE_VIEW;
const captureTheme = process.env.SAMEN_CAPTURE_THEME;
const captureDelay = Number(process.env.SAMEN_CAPTURE_DELAY ?? 1500);
// SAMEN_MOCK=1 renders the in-memory demo data instead of the daemon (no daemon is touched).
const mockMode = process.env.SAMEN_MOCK === '1';
if (captureTheme === 'dark' || captureTheme === 'light') nativeTheme.themeSource = captureTheme;

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const RECONNECT_MS = 4000;

// ---- daemon ------------------------------------------------------------------

type Client = Core.DaemonClient;
let core: typeof Core | null = null;
let client: Client | null = null;
let connecting: Promise<Client> | null = null;
let status: { connected: boolean; port?: number } = { connected: false };
const frameSubs = new Set<string>();
let win: BrowserWindow | null = null;

/**
 * The apps part of the engine contract. @samen/core is the owner of these types; until it exports them
 * the desktop declares the shape it relies on here, so the cast at the call site is the only assumption.
 */
interface CoreAppInfo {
  id: string;
  name: string;
  shortName: string;
  startUrl: string;
  scope: string;
  themeColor: string | null;
  backgroundColor: string | null;
  display: string;
  hasIcon: boolean;
  persist: boolean;
  addedAt: string;
  lastLaunchedAt: string | null;
  runningCanId: string | null;
  openCanIds: string[];
}

interface AppsClient {
  listApps(): Promise<CoreAppInfo[]>;
  installApp(url: string): Promise<CoreAppInfo>;
  updateApp(id: string, patch: AppPatch): Promise<CoreAppInfo>;
  removeApp(id: string): Promise<void>;
  launchApp(id: string): Promise<Core.BoxInfo>;
  getAppIcon(id: string): Promise<{ mime: string; data: string } | null>;
}

async function appsClient(): Promise<AppsClient & Client> {
  return (await daemon()) as unknown as AppsClient & Client;
}

function sendToRenderer(e: SamenEvent): void {
  if (win && !win.isDestroyed()) win.webContents.send('samen:event', e);
}

function setStatus(connected: boolean, port?: number): void {
  status = { connected, port };
  sendToRenderer({ type: 'daemon:status', connected, port });
}

const iso = (s: string): number => Date.parse(s);

function toBox(b: Core.BoxInfo): Box {
  return {
    id: b.id,
    name: b.name,
    profile: b.profile,
    persistent: b.persistent,
    status: b.status,
    url: b.url,
    title: b.title,
    createdAt: iso(b.createdAt),
    lastAction: b.lastAction ? { name: b.lastAction.name, ms: b.lastAction.ms, ok: b.lastAction.ok, at: iso(b.lastAction.at) } : null,
    tabs: b.tabs,
    appId: (b as unknown as { appId?: string | null }).appId ?? null,
    chromeProfile: b.chromeProfile,
  };
}

function toApp(a: CoreAppInfo): App {
  return {
    id: a.id,
    name: a.name,
    shortName: a.shortName,
    startUrl: a.startUrl,
    scope: a.scope,
    themeColor: a.themeColor,
    backgroundColor: a.backgroundColor,
    display: a.display,
    hasIcon: a.hasIcon,
    persist: a.persist,
    addedAt: iso(a.addedAt),
    lastLaunchedAt: a.lastLaunchedAt ? iso(a.lastLaunchedAt) : null,
    runningCanId: a.runningCanId,
    openCanIds: a.openCanIds,
  };
}

function toCredential(c: Core.Redacted): CredentialRedacted {
  return {
    id: c.id,
    site: c.site,
    label: c.label,
    username: c.username,
    loginUrl: c.loginUrl ?? undefined,
    hasPassword: c.hasPassword,
  };
}

function toProfile(p: Core.ProfileInfo): ProfileInfo {
  return { name: p.name, sizeBytes: p.sizeBytes, updatedAt: iso(p.updatedAt), inUse: p.inUse };
}

function toChromeProfile(p: Core.ChromeProfileInfo): ChromeProfile {
  return {
    dir: p.dir,
    name: p.name,
    email: p.email,
    imported: p.imported,
    importedAt: p.importedAt ? iso(p.importedAt) : null,
    sizeBytes: p.sizeBytes,
    skipped: p.skipped,
    inUse: p.inUse,
  };
}

/** Daemon event -> renderer event. Frames are forwarded only for boxes the renderer subscribed. */
function forwardEvent(msg: any): void {
  switch (msg.type) {
    case 'box:created':
      sendToRenderer({ type: 'box:created', box: toBox(msg.box) });
      break;
    case 'box:updated':
      sendToRenderer({ type: 'box:updated', box: toBox(msg.box) });
      break;
    case 'box:closed':
      frameSubs.delete(msg.box.id);
      sendToRenderer({ type: 'box:closed', boxId: msg.box.id });
      break;
    case 'box:log':
      sendToRenderer({ type: 'box:log', boxId: msg.boxId, action: msg.action, ms: msg.ms, ok: msg.ok, error: msg.error, at: iso(msg.at) });
      break;
    case 'box:frame':
      if (frameSubs.has(msg.boxId)) sendToRenderer({ type: 'box:frame', boxId: msg.boxId, data: msg.data, ts: msg.ts });
      break;
    case 'apps:changed':
      sendToRenderer({ type: 'apps:changed', apps: (msg.apps as CoreAppInfo[]).map(toApp) });
      break;
    default:
      // hello, settings:changed and server errors are not part of the renderer contract.
      break;
  }
}

async function attach(): Promise<Client> {
  core ??= await import('@samen/core');
  const c = await core.DaemonClient.connect();
  const port = Number(new URL(c.baseUrl).port) || undefined;
  c.on('event', forwardEvent);
  c.on('connection', ({ connected }: { connected: boolean }) => {
    if (connected) setStatus(true, port);
    else setStatus(false);
  });
  await c.connectEvents();
  client = c;
  setStatus(true, port);
  return c;
}

/** The live client, connecting first if the daemon is not reachable yet. Shares one attempt. */
function daemon(): Promise<Client> {
  if (client) return Promise.resolve(client);
  connecting ??= attach().finally(() => {
    connecting = null;
  });
  return connecting;
}

function startDaemonWatch(): void {
  void daemon().catch(() => setStatus(false));
  setInterval(() => {
    if (!client && !connecting) void daemon().catch(() => setStatus(false));
  }, RECONNECT_MS);
}

// ---- IPC ---------------------------------------------------------------------

type Handler = (...args: any[]) => Promise<unknown>;

const handlers: Record<string, Handler> = {
  listBoxes: async () => (await daemon()).listBoxes().then(bs => bs.map(toBox)),
  createBox: async (o: { name?: string; profile?: string; chromeProfile?: string }) => toBox(await (await daemon()).createBox(o)),
  closeBox: async (id: string) => (await daemon()).closeBox(id),
  action: async (id: string, action: string, args?: Record<string, unknown>) => (await daemon()).action(id, action, args ?? {}),
  listApps: async () => (await appsClient()).listApps().then(as => as.map(toApp)),
  installApp: async (url: string) => toApp(await (await appsClient()).installApp(url)),
  updateApp: async (id: string, p: AppPatch) => toApp(await (await appsClient()).updateApp(id, p)),
  removeApp: async (id: string) => (await appsClient()).removeApp(id),
  launchApp: async (id: string) => toBox(await (await appsClient()).launchApp(id)),
  openAppInCan: async (canId: string, appId: string) => toBox(await (await daemon()).openApp(canId, { appId })),
  exitAppMode: async (canId: string) => toBox(await (await daemon()).closeApp(canId)),
  getAppIcon: async (id: string) => {
    const icon = await (await appsClient()).getAppIcon(id);
    return icon ? `data:${icon.mime};base64,${icon.data}` : null;
  },
  getSettings: async () => (await daemon()).getSettings(),
  updateSettings: async (p: Partial<Settings>) => (await daemon()).updateSettings(p as Core.SettingsPatch),
  listCredentials: async () => (await (await daemon()).listCredentials()).map(toCredential),
  addCredential: async (c: CredentialInput) => toCredential(await (await daemon()).addCredential(c as Core.CredentialInput)),
  updateCredential: async (id: string, c: Partial<CredentialInput>) =>
    toCredential(await (await daemon()).updateCredential(id, c as Core.CredentialPatch)),
  deleteCredential: async (id: string) => (await daemon()).deleteCredential(id),
  listProfiles: async () => (await (await daemon()).listProfiles()).map(toProfile),
  deleteProfile: async (name: string) => (await daemon()).deleteProfile(name),
  listChromeProfiles: async (): Promise<ChromeProfileList> => {
    const l = await (await daemon()).listChromeProfiles();
    return { available: l.available, profiles: l.profiles.map(toChromeProfile) };
  },
  importChromeProfile: async (dir: string) => toChromeProfile(await (await daemon()).importChromeProfile(dir)),
  removeChromeProfile: async (dir: string) => (await daemon()).removeChromeProfile(dir),
  daemonInfo: async () => ({ connected: status.connected, port: status.port }),
  getLogs: async (id: string) =>
    (await (await daemon()).getLogs(id)).map(l => ({ boxId: l.boxId, action: l.action, ms: l.ms, ok: l.ok, error: l.error, at: iso(l.at) })),
  getMcpConfig: async () => ({
    command: 'node',
    args: [path.resolve(__dirname, '..', '..', '..', 'packages', 'mcp', 'dist', 'index.js')],
  }),
};

// Native window-controls colours per page theme. Must match the --bg / --muted tokens in styles.css.
const OVERLAY_HEIGHT = 48;
const OVERLAY_COLORS = {
  dark: { color: '#060607', symbolColor: '#9c9ea3' },
  light: { color: '#eff0f1', symbolColor: '#5b5c5e' },
} as const;

function registerIpc(): void {
  ipcMain.on('samen:setTitleBarTheme', (_e, theme: unknown) => {
    if (process.platform === 'darwin' || !win || win.isDestroyed()) return;
    if (theme !== 'dark' && theme !== 'light') return;
    win.setTitleBarOverlay({ ...OVERLAY_COLORS[theme], height: OVERLAY_HEIGHT });
  });
  for (const [name, fn] of Object.entries(handlers)) {
    ipcMain.handle(`samen:${name}`, async (_e, ...args: unknown[]) => {
      try {
        return { ok: true, value: await fn(...args) };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    });
  }
  // Input is fire-and-forget: the page never waits for the daemon to take a mouse move or a keystroke.
  ipcMain.on('samen:input', (_e, boxId: unknown, args: unknown) => {
    if (typeof boxId !== 'string' || !args || typeof args !== 'object') return;
    void daemon().then(c => c.action(boxId, 'input', args as Record<string, unknown>)).catch(() => {});
  });
  ipcMain.on('samen:subscribeFrames', (_e, boxId: string) => {
    frameSubs.add(boxId);
    void daemon().then(c => c.subscribe(boxId)).catch(() => {});
  });
  ipcMain.on('samen:unsubscribeFrames', (_e, boxId: string) => {
    frameSubs.delete(boxId);
    void daemon().then(c => c.unsubscribe(boxId)).catch(() => {});
  });
}

// ---- window ------------------------------------------------------------------

function createWindow(): void {
  const [w, h] = (process.env.SAMEN_CAPTURE_SIZE ?? '1360x880').split('x').map(Number);
  win = new BrowserWindow({
    width: w,
    height: h,
    minWidth: 760,
    minHeight: 560,
    title: 'Samen',
    icon: path.join(__dirname, '..', 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    // Dark base whatever the OS says; the renderer's Theme setting decides the page colours.
    backgroundColor: '#060607',
    // No system title bar: the app header is the top of the window. Windows keeps its native
    // min/max/close buttons as an overlay; macOS keeps its traffic lights inset into the header.
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset' as const }
      : { titleBarStyle: 'hidden' as const, titleBarOverlay: { ...OVERLAY_COLORS.dark, height: OVERLAY_HEIGHT } }),
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });

  // The renderer is a single local page: no navigation, no popups, no permissions.
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.session.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  win.webContents.on('console-message', ({ level, message, lineNumber, sourceId }) => {
    if (captureFile && level !== 'info' && level !== 'debug') console.log(`[renderer ${level}] ${message} (${sourceId}:${lineNumber})`);
  });
  win.on('closed', () => {
    win = null;
  });

  win.once('ready-to-show', () => win?.show());
  void win.loadFile(path.join(__dirname, 'renderer', 'index.html'), mockMode ? { query: { mock: '1' } } : undefined);

  if (captureFile) {
    const target = win;
    target.webContents.once('did-finish-load', () => {
      void (async () => {
        try {
          await sleep(captureDelay);
          if (captureView) {
            await target.webContents.executeJavaScript(
              `window.__samenDebug && window.__samenDebug.open(${JSON.stringify(captureView)})`,
            );
            await sleep(900);
          }
          const image = await target.webContents.capturePage();
          fs.mkdirSync(path.dirname(captureFile), { recursive: true });
          fs.writeFileSync(captureFile, image.toPNG());
          console.log(`captured ${captureFile}`);
          app.exit(0);
        } catch (err) {
          console.error('capture failed', err);
          app.exit(1);
        }
      })();
    });
  }
}

if (captureFile) app.disableHardwareAcceleration();
Menu.setApplicationMenu(null);

app.whenReady().then(() => {
  registerIpc();
  createWindow();
  // The mock renders without a daemon: connecting here would start one.
  if (!mockMode) startDaemonWatch();
}).catch(err => {
  console.error(err);
  app.exit(1);
});

// Closing the window quits the app but leaves the daemon running: agents may still be using it.
app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => {
  client?.close();
});
