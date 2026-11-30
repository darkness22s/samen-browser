// In-memory stand-in for window.samen. Used when the preload exposes nothing
// (phase 1: no daemon yet) or when the page is opened with ?mock=1. Boxes run
// on a timer, log their actions and draw synthetic pages as screencast frames.
// Nothing here touches a real site, a real credential or the disk.

import type {
  ActionResult,
  App,
  AppPatch,
  Box,
  BoxStatus,
  ChromeProfile,
  CredentialInput,
  CredentialRedacted,
  DaemonInfo,
  InputArgs,
  LastAction,
  McpConfig,
  ProfileInfo,
  SamenApi,
  SamenEvent,
  Settings,
} from './api';

type Scene = 'article' | 'table' | 'form';

interface Page {
  url: string;
  title: string;
}

interface MockBox {
  id: string;
  name: string;
  profile: string | null;
  persistent: boolean;
  status: BoxStatus;
  url: string;
  title: string;
  createdAt: number;
  lastAction: LastAction | null;
  tabs: number;
  pages: Page[];
  pageIdx: number;
  scene: Scene;
  frameTimer: number | null;
  appId: string | null;
  chromeProfile: string | null;
}

interface StoredCredential extends CredentialRedacted {
  password: string;
}

const SEEDS: Array<{
  name: string;
  profile: string | null;
  persistent: boolean;
  status: BoxStatus;
  scene: Scene;
  ageMin: number;
  pages: Page[];
  last?: { name: string; ms: number; ok: boolean; agoSec: number };
  /** Name of the mock app this can runs, if any. */
  app?: string;
}> = [
  {
    name: 'github-login',
    profile: 'github',
    persistent: true,
    status: 'idle',
    scene: 'form',
    ageMin: 42,
    pages: [
      { url: 'https://github.localhost/login', title: 'Sign in' },
      { url: 'https://github.localhost/dashboard', title: 'Dashboard' },
      { url: 'https://github.localhost/settings/tokens', title: 'Personal access tokens' },
    ],
    last: { name: 'login', ms: 1840, ok: true, agoSec: 70 },
    app: 'Inbox',
  },
  {
    name: 'pricing-scrape',
    profile: null,
    persistent: false,
    status: 'busy',
    scene: 'table',
    ageMin: 19,
    pages: [
      { url: 'https://shop.localhost/pricing', title: 'Pricing' },
      { url: 'https://shop.localhost/plans/team', title: 'Team plan' },
    ],
    last: { name: 'snapshot', ms: 96, ok: true, agoSec: 4 },
  },
  {
    name: 'docs-search',
    profile: null,
    persistent: false,
    status: 'idle',
    scene: 'article',
    ageMin: 11,
    pages: [
      { url: 'https://docs.localhost/guide/install', title: 'Install guide' },
      { url: 'https://docs.localhost/api/search', title: 'Search API' },
    ],
    last: { name: 'type', ms: 212, ok: true, agoSec: 25 },
    app: 'Ledger',
  },
  {
    name: 'checkout-test',
    profile: 'acme-staging',
    persistent: true,
    status: 'error',
    scene: 'form',
    ageMin: 7,
    pages: [
      { url: 'https://store.localhost/cart', title: 'Cart (2 items)' },
      { url: 'https://store.localhost/checkout', title: 'Checkout' },
      { url: 'https://store.localhost/order/confirm', title: 'Order placed' },
    ],
    last: { name: 'click', ms: 5012, ok: false, agoSec: 12 },
  },
  {
    name: 'news-monitor',
    profile: null,
    persistent: false,
    status: 'idle',
    scene: 'article',
    ageMin: 3,
    pages: [
      { url: 'https://news.localhost/latest', title: 'Latest headlines' },
      { url: 'https://news.localhost/world/article-1842', title: 'Markets open higher' },
    ],
    last: { name: 'wait_for', ms: 640, ok: true, agoSec: 40 },
  },
];

// Installed apps the demo starts with. Icons are generated below, so the demo needs no image files.
const APP_SEEDS: Array<{ name: string; startUrl: string; bg: string; mark: string; persist: boolean; ageDays: number }> = [
  { name: 'Inbox', startUrl: 'https://inbox.localhost/', bg: '#2b5a4b', mark: 'I', persist: true, ageDays: 40 },
  { name: 'Ledger', startUrl: 'https://ledger.localhost/', bg: '#3b4660', mark: 'L', persist: false, ageDays: 21 },
  { name: 'Pipeline', startUrl: 'https://pipeline.localhost/', bg: '#5c4a36', mark: 'P', persist: false, ageDays: 9 },
  { name: 'Status', startUrl: 'https://status.localhost/', bg: '#44464a', mark: 'S', persist: false, ageDays: 2 },
];

/** A square icon with a letter mark, as a PNG data URL. Stands in for real app icons. */
function makeIcon(bg: string, mark: string): string {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const g = c.getContext('2d');
  if (!g) return '';
  g.fillStyle = bg;
  roundRect(g, 0, 0, 128, 128, 28);
  g.fill();
  g.fillStyle = 'rgba(255,255,255,0.94)';
  g.font = '600 66px sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(mark, 64, 70);
  return c.toDataURL('image/png');
}

function hostLabel(url: string): string {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '').split('.')[0] ?? 'App';
    return host.charAt(0).toUpperCase() + host.slice(1);
  } catch {
    return 'App';
  }
}

const ACTION_WEIGHTS: Array<[string, number]> = [
  ['navigate', 30],
  ['snapshot', 16],
  ['click', 16],
  ['type', 10],
  ['scroll', 10],
  ['wait_for', 10],
  ['screenshot', 8],
];

function toRedacted(rec: StoredCredential): CredentialRedacted {
  const { password: _password, ...rest } = rec;
  return rest;
}

const rand = (n: number) => Math.floor(Math.random() * n);
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const newId = (prefix: string) => `${prefix}${Math.random().toString(36).slice(2, 8)}`;

function pickWeighted(): string {
  const total = ACTION_WEIGHTS.reduce((s, [, w]) => s + w, 0);
  let r = Math.random() * total;
  for (const [name, w] of ACTION_WEIGHTS) {
    r -= w;
    if (r < 0) return name;
  }
  return 'snapshot';
}

// ---- synthetic page drawing ------------------------------------------------

const FRAME_W = 640;
const FRAME_H = 400;

function drawFrame(ctx: CanvasRenderingContext2D, b: MockBox, t: number): void {
  const page = b.pages[b.pageIdx];
  ctx.fillStyle = '#e6e6e1';
  ctx.fillRect(0, 0, FRAME_W, 30);
  ctx.fillStyle = '#ffffff';
  roundRect(ctx, 10, 6, FRAME_W - 20, 18, 9);
  ctx.fill();
  ctx.fillStyle = '#6d726d';
  ctx.font = '11px sans-serif';
  ctx.fillText(page.url, 22, 19);

  ctx.fillStyle = b.scene === 'form' ? '#f1f2ef' : '#ffffff';
  ctx.fillRect(0, 30, FRAME_W, FRAME_H - 30);

  const accent = '#2b5a4b';
  const bar = '#d9dbd6';
  const scroll = (t / 45) % 180;

  if (b.scene === 'article') {
    ctx.fillStyle = '#1d2321';
    ctx.fillRect(40, 62 - scroll * 0.3, 360, 14);
    for (let i = 0; i < 22; i++) {
      const y = 100 + i * 20 - scroll;
      if (y < 40 || y > FRAME_H - 10) continue;
      ctx.fillStyle = bar;
      ctx.fillRect(40, y, 400 - ((i * 37) % 120), 7);
    }
  } else if (b.scene === 'table') {
    ctx.fillStyle = '#e9ebe7';
    ctx.fillRect(30, 50, FRAME_W - 60, 26);
    for (let i = 0; i < 14; i++) {
      const y = 86 + i * 24 - (scroll % 24);
      if (y < 40 || y > FRAME_H - 10) continue;
      ctx.fillStyle = bar;
      ctx.fillRect(40, y + 8, 180, 7);
      ctx.fillRect(260, y + 8, 80, 7);
      ctx.fillStyle = accent;
      ctx.fillRect(400, y + 6, 60, 10);
      ctx.fillStyle = '#4a504b';
      ctx.font = '11px monospace';
      ctx.fillText(`$${(19 + i * 7.5).toFixed(2)}`, 500, y + 15);
    }
  } else {
    ctx.fillStyle = '#ffffff';
    roundRect(ctx, 200, 80, 240, 250, 10);
    ctx.fill();
    for (let i = 0; i < 3; i++) {
      ctx.fillStyle = '#f3f4f2';
      roundRect(ctx, 226, 120 + i * 58, 188, 36, 6);
      ctx.fill();
      ctx.strokeStyle = '#c9cdc7';
      ctx.stroke();
    }
    ctx.fillStyle = accent;
    roundRect(ctx, 226, 300, 188, 36, 6);
    ctx.fill();
  }

  // The agent's cursor drifts over the page.
  const cx = FRAME_W / 2 + 150 * Math.cos(t / 1100);
  const cy = FRAME_H / 2 + 60 * Math.sin(t / 730);
  ctx.fillStyle = '#111';
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(cx, cy + 16);
  ctx.lineTo(cx + 4, cy + 12);
  ctx.lineTo(cx + 8, cy + 19);
  ctx.lineTo(cx + 10, cy + 18);
  ctx.lineTo(cx + 6, cy + 11);
  ctx.lineTo(cx + 11, cy + 11);
  ctx.closePath();
  ctx.fill();

  const label = b.lastAction ? b.lastAction.name : 'idle';
  ctx.font = '11px sans-serif';
  const w = ctx.measureText(label).width + 16;
  ctx.fillStyle = 'rgba(20,24,22,0.86)';
  roundRect(ctx, 12, FRAME_H - 30, w, 20, 10);
  ctx.fill();
  ctx.fillStyle = '#e3e2da';
  ctx.fillText(label, 20, FRAME_H - 16);
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// ---- the mock ---------------------------------------------------------------

export function createMockApi(): SamenApi {
  const listeners = new Set<(e: SamenEvent) => void>();
  const recentLogs: SamenEvent[] = [];
  const boxes = new Map<string, MockBox>();
  const canvas = document.createElement('canvas');
  canvas.width = FRAME_W;
  canvas.height = FRAME_H;
  const ctx = canvas.getContext('2d');

  let settings: Settings = {
    persistProfiles: false,
    headless: true,
    maxBoxes: 12,
    screencast: { quality: 55, maxWidth: 800, maxHeight: 600, everyNthFrame: 2 },
    defaultChromeProfile: null,
  };

  // Demo Chrome profiles for design checks only: placeholder names and addresses, no real data.
  const chromeProfiles: ChromeProfile[] = [
    { dir: 'Default', name: 'Personal', email: 'you@example.com', imported: true, importedAt: Date.now() - 42 * 60_000, sizeBytes: 83 * 1048576, skipped: ['Network/Cookies'], inUse: false },
    { dir: 'Profile 1', name: 'Work', email: 'work@example.com', imported: false, importedAt: null, sizeBytes: null, skipped: [], inUse: false },
  ];

  const credentials: StoredCredential[] = [
    { id: 'cr_gh1', site: 'github.localhost', label: 'Work account', username: 'dev-team', loginUrl: 'https://github.localhost/login', hasPassword: true, password: 'mock-only' },
    { id: 'cr_gh2', site: 'github.localhost', label: 'Bot account', username: 'samen-bot', hasPassword: true, password: 'mock-only' },
    { id: 'cr_st1', site: 'store.localhost', label: 'Staging shop', username: 'qa@acme.localhost', loginUrl: 'https://store.localhost/login', hasPassword: true, password: 'mock-only' },
  ];

  const apps = new Map<string, App>();
  const appIcons = new Map<string, string>();
  for (const seed of APP_SEEDS) {
    const id = newId('app_');
    apps.set(id, {
      id,
      name: seed.name,
      shortName: seed.name,
      startUrl: seed.startUrl,
      scope: new URL(seed.startUrl).origin + '/',
      themeColor: null,
      backgroundColor: seed.bg,
      display: 'standalone',
      hasIcon: true,
      persist: seed.persist,
      addedAt: Date.now() - seed.ageDays * 86_400e3,
      lastLaunchedAt: null,
      runningCanId: null,
      openCanIds: [],
    });
    appIcons.set(id, makeIcon(seed.bg, seed.mark));
  }
  const appList = (): App[] => [...apps.values()].sort((a, b) => a.addedAt - b.addedAt).map(a => ({ ...a }));
  // Same rule as the daemon: every can whose appId is the app is one of its open cans.
  const emitApps = () => {
    for (const a of apps.values()) {
      a.openCanIds = [...boxes.values()].filter(b => b.appId === a.id && b.status !== 'closed').map(b => b.id);
    }
    emit({ type: 'apps:changed', apps: appList() });
  };
  const appNamed = (name: string) => [...apps.values()].find(a => a.name === name);

  const profileStore: Array<{ name: string; sizeBytes: number; updatedAt: number }> = [
    { name: 'github', sizeBytes: 4_410_000, updatedAt: Date.now() - 3 * 3600e3 },
    { name: 'acme-staging', sizeBytes: 18_900_000, updatedAt: Date.now() - 26 * 60e3 },
  ];

  const pub = (b: MockBox): Box => ({
    id: b.id,
    name: b.name,
    profile: b.profile,
    persistent: b.persistent,
    status: b.status,
    url: b.url,
    title: b.title,
    createdAt: b.createdAt,
    lastAction: b.lastAction ? { ...b.lastAction } : null,
    tabs: b.tabs,
    appId: b.appId,
    chromeProfile: b.chromeProfile,
  });

  const emit =(e: SamenEvent) => {
    if (e.type === 'box:log') {
      recentLogs.push(e);
      if (recentLogs.length > 300) recentLogs.shift();
    }
    for (const l of listeners) l(e);
  };
  // A box that has been closed must not be re-announced by a late action.
  const emitBox = (type: 'box:created' | 'box:updated', b: MockBox) => {
    if (boxes.has(b.id)) emit({ type, box: pub(b) });
  };

  const setPage = (b: MockBox, idx: number) => {
    b.pageIdx = idx % b.pages.length;
    const p = b.pages[b.pageIdx];
    b.url = p.url;
    b.title = p.title;
  };

  function startFrames(b: MockBox) {
    if (b.frameTimer !== null) return;
    b.frameTimer = window.setInterval(() => {
      if (!ctx) return;
      drawFrame(ctx, b, Date.now());
      const data = canvas.toDataURL('image/jpeg', 0.6).split(',')[1] ?? '';
      emit({ type: 'box:frame', boxId: b.id, data, ts: Date.now() });
    }, 700);
  }

  function stopFrames(b: MockBox) {
    if (b.frameTimer !== null) window.clearInterval(b.frameTimer);
    b.frameTimer = null;
  }

  async function run(b: MockBox, name: string, args: Record<string, unknown> = {}): Promise<ActionResult> {
    b.status = 'busy';
    emitBox('box:updated', b);
    const ms = 220 + rand(900);
    await sleep(ms);
    if (boxes.get(b.id) !== b) return { ok: false, error: 'Can closed during action' };

    let ok = true;
    let error: string | undefined;
    let result: unknown;

    if (name === 'click' && Math.random() < 0.3) {
      ok = false;
      error = 'Element not found: button "Pay now"';
    } else if (name === 'navigate') {
      if (typeof args.url === 'string' && args.url) {
        b.url = args.url;
        try {
          b.title = new URL(args.url).host;
        } catch {
          b.title = args.url;
        }
      } else {
        setPage(b, b.pageIdx + 1);
      }
      result = { url: b.url };
    } else if (name === 'reload' || name === 'back' || name === 'forward') {
      result = { url: b.url };
    } else if (name === 'snapshot') {
      result = { lines: 42 };
    } else if (name === 'type') {
      result = { typed: typeof args.text === 'string' ? args.text.length : 0 };
    }

    if (ok) {
      b.status = 'idle';
    } else {
      b.status = 'error';
      window.setTimeout(() => {
        if (b.status === 'error') {
          b.status = 'idle';
          if (boxes.has(b.id)) emitBox('box:updated', b);
        }
      }, 3000);
    }
    const at = Date.now();
    b.lastAction = { name, ms, at, ok };
    emitBox('box:updated', b);
    emit({ type: 'box:log', boxId: b.id, action: name, ms, ok, error, at });
    return ok ? { ok: true, result, ms } : { ok: false, error, ms };
  }

  // Background activity: a random idle box does something every 0.9 to 1.9 s.
  function scheduleDriver() {
    window.setTimeout(() => {
      const idle = [...boxes.values()].filter(b => b.status === 'idle');
      if (idle.length > 0) {
        const b = idle[rand(idle.length)];
        void run(b, pickWeighted(), { text: 'pricing' });
      }
      scheduleDriver();
    }, 900 + rand(1000));
  }

  function seed() {
    const now = Date.now();
    for (const s of SEEDS) {
      const b: MockBox = {
        id: newId('b-'),
        name: s.name,
        profile: s.profile,
        persistent: s.persistent,
        status: 'idle',
        url: '',
        title: '',
        createdAt: now - s.ageMin * 60e3,
        lastAction: null,
        tabs: s.pages.length > 1 ? 2 : 1,
        pages: s.pages,
        pageIdx: 0,
        scene: s.scene,
        frameTimer: null,
        appId: null,
        chromeProfile: null,
      };
      setPage(b, 0);
      boxes.set(b.id, b);
      if (s.last) {
        b.lastAction = { name: s.last.name, ms: s.last.ms, ok: s.last.ok, at: now - s.last.agoSec * 1000 };
      }
      if (s.app) {
        const app = appNamed(s.app);
        if (app) {
          b.appId = app.id;
          app.runningCanId = b.id;
          app.lastLaunchedAt = now - s.ageMin * 60e3;
        }
      }
    }
    // Seed a little log history so the focus view is not empty on first open.
    for (const b of boxes.values()) {
      b.status = SEEDS.find(s => s.name === b.name)!.status;
      const history: Array<[string, number, boolean, string?]> = [
        ["navigate", 612, true],
        ["wait_for", 1380, true],
        ["snapshot", 88, true],
        ["type", 190, true],
        ["click", 260, true],
      ];
      if (b.name === "checkout-test") history.push(["click", 5012, false, "Element not found: button \"Pay now\""]);
      history.forEach(([action, ms, ok, error], i) => {
        const at = now - (history.length - i) * 17_000;
        recentLogs.push({ type: "box:log", boxId: b.id, action, ms, ok, error, at });
      });
    }
    scheduleDriver();
  }

  seed();

  const api: SamenApi = {
    async listBoxes() {
      return [...boxes.values()].map(pub);
    },

    async createBox(o) {
      const open = [...boxes.values()].filter(b => b.status !== 'closed').length;
      if (open >= settings.maxBoxes) {
        throw new Error(`Can limit reached (${settings.maxBoxes}). Raise it in Settings.`);
      }
      const id = newId('b-');
      const persistent = !!o.profile && settings.persistProfiles;
      // Mirrors the daemon: a can with no explicit profile starts from the default Chrome profile, if one is set.
      const chromeProfile = o.chromeProfile ?? (!o.profile ? settings.defaultChromeProfile ?? null : null);
      const b: MockBox = {
        id,
        name: o.name?.trim() || `can-${id.slice(2, 6)}`,
        profile: o.profile ?? null,
        chromeProfile,
        persistent,
        status: 'starting',
        url: 'about:blank',
        title: '',
        createdAt: Date.now(),
        lastAction: null,
        tabs: 1,
        pages: [{ url: 'about:blank', title: '' }],
        pageIdx: 0,
        scene: 'article',
        frameTimer: null,
        appId: null,
      };
      boxes.set(id, b);
      emitBox('box:created', b);
      window.setTimeout(() => {
        if (b.status === 'starting') {
          b.status = 'idle';
          if (boxes.has(id)) emitBox('box:updated', b);
        }
      }, 900);
      return pub(b);
    },

    async closeBox(id) {
      const b = boxes.get(id);
      if (!b) return;
      stopFrames(b);
      b.status = 'closed';
      boxes.delete(id);
      emit({ type: 'box:closed', boxId: id });
      const running = [...apps.values()].find(a => a.runningCanId === id);
      if (running) running.runningCanId = null;
      if (running || b.appId) emitApps();
    },

    input(boxId: string, args: InputArgs) {
      const b = boxes.get(boxId);
      if (!b) return;
      // The demo page does not react to a person. Presses and typing still show in the action log.
      let action: string | null = null;
      if (args.kind === 'mouse' && args.type === 'mousePressed' && args.button === 'left') action = 'click';
      if (args.kind === 'key' && args.type === 'char') action = 'type';
      if (args.kind === 'text') action = 'type';
      if (!action) return;
      const at = Date.now();
      emit({ type: 'box:log', boxId, action, ms: 0, ok: true, at });
    },

    async listApps() {
      return appList();
    },

    async installApp(url: string) {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new Error('Enter a full address starting with https://.');
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('Use a website address starting with https://.');
      await sleep(1100);
      if (parsed.hostname.includes('offline')) throw new Error(`${parsed.host} did not answer. Check the address and try again.`);
      if ([...apps.values()].some(a => a.startUrl === parsed.href || a.scope === parsed.origin + '/')) {
        throw new Error('This app is already installed.');
      }
      const id = newId('app_');
      const name = hostLabel(parsed.href);
      const bg = ['#3b4660', '#5c4a36', '#2b5a4b', '#44464a'][rand(4)] ?? '#44464a';
      const app: App = {
        id,
        name,
        shortName: name,
        startUrl: parsed.href,
        scope: parsed.origin + '/',
        themeColor: null,
        backgroundColor: bg,
        display: 'standalone',
        hasIcon: true,
        persist: false,
        addedAt: Date.now(),
        lastLaunchedAt: null,
        runningCanId: null,
        openCanIds: [],
      };
      apps.set(id, app);
      appIcons.set(id, makeIcon(bg, name.charAt(0)));
      emitApps();
      return { ...app };
    },

    async updateApp(id: string, p: AppPatch) {
      const app = apps.get(id);
      if (!app) throw new Error('No such app.');
      if (p.name !== undefined) {
        const name = p.name.trim();
        if (!name) throw new Error('Enter a name.');
        app.name = name;
        app.shortName = name;
      }
      if (p.persist !== undefined) app.persist = p.persist;
      emitApps();
      return { ...app };
    },

    async removeApp(id: string) {
      if (!apps.delete(id)) throw new Error('No such app.');
      appIcons.delete(id);
      emitApps();
    },

    async launchApp(id: string) {
      const app = apps.get(id);
      if (!app) throw new Error('No such app.');
      const running = app.runningCanId ? boxes.get(app.runningCanId) : undefined;
      if (running) return pub(running);
      const cans = [...boxes.values()].filter(b => b.status !== 'closed').length;
      if (cans >= settings.maxBoxes) throw new Error(`Can limit reached (${settings.maxBoxes}). Raise it in Settings.`);
      const canId = newId('b-');
      const b: MockBox = {
        id: canId,
        name: app.shortName,
        profile: app.persist ? app.name.toLowerCase() : null,
        persistent: app.persist && settings.persistProfiles,
        status: 'starting',
        url: app.startUrl,
        title: app.name,
        createdAt: Date.now(),
        lastAction: null,
        tabs: 1,
        pages: [{ url: app.startUrl, title: app.name }],
        pageIdx: 0,
        scene: 'article',
        frameTimer: null,
        appId: id,
        chromeProfile: null,
      };
      boxes.set(canId, b);
      app.runningCanId = canId;
      app.lastLaunchedAt = Date.now();
      emitBox('box:created', b);
      emitApps();
      window.setTimeout(() => {
        if (b.status === 'starting') {
          b.status = 'idle';
          if (boxes.has(canId)) emitBox('box:updated', b);
        }
      }, 900);
      return pub(b);
    },

    async openAppInCan(canId: string, appId: string) {
      const b = boxes.get(canId);
      if (!b) throw new Error('No such can.');
      const app = apps.get(appId);
      if (!app) throw new Error('No such app.');
      if (b.appId === appId) return pub(b);
      if ([...apps.values()].some(a => a.runningCanId === canId)) throw new Error('That can belongs to an app. Use another can.');
      b.appId = appId;
      b.pages = [{ url: app.startUrl, title: app.name }];
      setPage(b, 0);
      emitBox('box:updated', b);
      emitApps();
      return pub(b);
    },

    async exitAppMode(canId: string) {
      const b = boxes.get(canId);
      if (!b) throw new Error('No such can.');
      if ([...apps.values()].some(a => a.runningCanId === canId)) throw new Error('That can belongs to an app. Close the can instead.');
      b.appId = null;
      emitBox('box:updated', b);
      emitApps();
      return pub(b);
    },

    async getAppIcon(id: string) {
      return appIcons.get(id) ?? null;
    },

    async action(id, action, args) {
      const b = boxes.get(id);
      if (!b) return { ok: false, error: `No can with id ${id}` };
      return run(b, action, args ?? {});
    },

    async getSettings() {
      return structuredClone(settings);
    },

    async updateSettings(p) {
      settings = { ...settings, ...p, screencast: { ...settings.screencast, ...(p.screencast ?? {}) } };
      return structuredClone(settings);
    },

    async listCredentials() {
      return credentials.map(toRedacted);
    },

    async addCredential(c: CredentialInput) {
      const rec: StoredCredential = {
        id: newId('cr_'),
        site: c.site,
        label: c.label,
        username: c.username,
        loginUrl: c.loginUrl || undefined,
        hasPassword: !!c.password,
        password: c.password ?? '',
      };
      credentials.push(rec);
      return toRedacted(rec);
    },

    async updateCredential(id, c) {
      const rec = credentials.find(x => x.id === id);
      if (!rec) throw new Error('No such credential');
      if (c.site !== undefined) rec.site = c.site;
      if (c.label !== undefined) rec.label = c.label;
      if (c.username !== undefined) rec.username = c.username;
      if (c.loginUrl !== undefined) rec.loginUrl = c.loginUrl || undefined;
      if (c.password) {
        rec.password = c.password;
        rec.hasPassword = true;
      }
      return toRedacted(rec);
    },

    async deleteCredential(id) {
      const i = credentials.findIndex(x => x.id === id);
      if (i >= 0) credentials.splice(i, 1);
    },

    async listChromeProfiles() {
      const inUse = (dir: string) => [...boxes.values()].some(b => b.status !== 'closed' && b.chromeProfile === dir);
      return {
        available: true,
        profiles: chromeProfiles.map(p => ({ ...p, skipped: [...p.skipped], inUse: inUse(p.dir) })),
      };
    },

    async importChromeProfile(dir): Promise<ChromeProfile> {
      const p = chromeProfiles.find(x => x.dir === dir);
      if (!p) throw new Error(`No Chrome profile "${dir}"`);
      // Imports take a few seconds in the real app; the demo waits so the loading state shows.
      await new Promise(r => window.setTimeout(r, 1400));
      p.imported = true;
      p.importedAt = Date.now();
      p.sizeBytes = 83 * 1048576;
      return { ...p, skipped: [...p.skipped] };
    },

    async removeChromeProfile(dir) {
      if ([...boxes.values()].some(b => b.status !== 'closed' && b.chromeProfile === dir)) {
        throw new Error(`Chrome profile "${dir}" is in use by an open can; close the can first`);
      }
      const p = chromeProfiles.find(x => x.dir === dir);
      if (!p) return;
      Object.assign(p, { imported: false, importedAt: null, sizeBytes: null, skipped: [] });
      if (settings.defaultChromeProfile === dir) settings.defaultChromeProfile = null;
    },

    async listProfiles(): Promise<ProfileInfo[]> {
      return profileStore.map(p => ({
        ...p,
        inUse: [...boxes.values()].some(b => b.persistent && b.profile === p.name),
      }));
    },

    async deleteProfile(name) {
      if ([...boxes.values()].some(b => b.persistent && b.profile === name)) {
        throw new Error('This profile is in use by an open can.');
      }
      const i = profileStore.findIndex(p => p.name === name);
      if (i >= 0) profileStore.splice(i, 1);
    },

    subscribeFrames(boxId) {
      const b = boxes.get(boxId);
      if (b) startFrames(b);
    },

    unsubscribeFrames(boxId) {
      const b = boxes.get(boxId);
      if (b) stopFrames(b);
    },

    onEvent(cb) {
      listeners.add(cb);
      // Replay recent log events so a freshly opened focus view has history.
      window.setTimeout(() => {
        if (!listeners.has(cb)) return;
        for (const e of recentLogs) cb(e);
      }, 0);
      return () => {
        listeners.delete(cb);
      };
    },

    async getMcpConfig(): Promise<McpConfig> {
      return { command: 'node', args: ['<path-to-samen>/packages/mcp/dist/index.js'] };
    },

    async daemonInfo(): Promise<DaemonInfo> {
      return { connected: false };
    },

    setTitleBarTheme() {
      /* no native window controls in the mock */
    },

    async getLogs(id: string) {
      return recentLogs
        .filter((e): e is Extract<SamenEvent, { type: 'box:log' }> => e.type === 'box:log' && e.boxId === id)
        .map(({ boxId, action, ms, ok, error, at }) => ({ boxId, action, ms, ok, error, at }));
    },
  };

  return api;
}
