import { EventEmitter } from 'node:events';
import {
  attachToPage,
  getFirstPageTarget,
  launchChrome,
  type CDPConnection,
  type CDPSession,
  type ChromeProcess,
  type TargetInfo,
} from '@samen/cdp';
import { SNAPSHOT_SCRIPT, SNAPSHOT_STATEMENT } from './snapshot-script.js';
import type { Settings } from './settings.js';
import type { Credential, CredentialVault } from './vault.js';

export type BoxStatus = 'starting' | 'idle' | 'busy' | 'error' | 'closed';

export interface LastAction {
  name: string;
  ms: number;
  at: string;
  ok: boolean;
}

/** Public box shape (what the daemon and the desktop app see). */
export interface BoxInfo {
  id: string;
  name: string;
  profile: string | null;
  persistent: boolean;
  status: BoxStatus;
  url: string;
  title: string;
  createdAt: string;
  lastAction: LastAction | null;
  tabs: number;
}

export interface ActionLog {
  action: string;
  ms: number;
  ok: boolean;
  error?: string;
}

export interface FrameEvent {
  data: string;
  ts: number;
}

export interface BoxCreateOptions {
  id: string;
  name: string;
  profile: string | null;
  userDataDir: string;
  persistent: boolean;
  settings: Settings;
  vault: CredentialVault;
}

export interface NavigateArgs {
  url: string;
  waitUntil?: 'load' | 'domcontentloaded' | 'none';
  timeoutMs?: number;
}

export interface TargetArgs {
  ref?: number | string;
  selector?: string;
}

interface Tab {
  targetId: string;
  session: CDPSession;
  title: string;
  url: string;
  mainFrameId: string | null;
  /** True between frameStartedLoading (main frame) and loadEventFired. */
  loading: boolean;
  loadWaiters: Set<() => void>;
}

interface Waiter {
  promise: Promise<boolean>;
  cancel(): void;
}

interface Mark {
  activity: number;
  tabCount: number;
  tab: Tab | null;
}

interface KeyDef {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
  modifiers: number;
}

/** After an input that may navigate, wait this long for a navigation to start before deciding it did not. */
const NAV_WINDOW_MS = 50;
const LOAD_TIMEOUT_MS = 10_000;
const SNAPSHOT_ACTIONS = new Set(['navigate', 'click', 'type', 'press', 'login']);
const BUTTON_MASK: Record<string, number> = { left: 1, right: 2, middle: 4 };
/** Longest live screencast frames wait for the first still after a screencast start. */
const PRIME_MAX_WAIT_MS = 1500;
/** Exact CSS viewport of every page (the launch window is larger by the scrollbar and chrome). */
const VIEWPORT = { width: 1280, height: 800 } as const;

const NAMED_KEYS: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
};

/** Parse "Enter", "a", "Control+a", "Shift+Tab" ... into a key definition. */
function parseKey(spec: string): KeyDef {
  const parts = spec.split('+');
  const name = parts.pop() ?? '';
  let modifiers = 0;
  for (const m of parts) {
    switch (m.toLowerCase()) {
      case 'alt':
        modifiers |= 1;
        break;
      case 'control':
      case 'ctrl':
        modifiers |= 2;
        break;
      case 'meta':
      case 'cmd':
      case 'command':
        modifiers |= 4;
        break;
      case 'shift':
        modifiers |= 8;
        break;
      default:
        throw new Error(`Unknown modifier "${m}" in key "${spec}"`);
    }
  }
  if (name.length === 1) {
    const ch = name;
    if (ch === ' ') return { key: ' ', code: 'Space', keyCode: 32, text: ' ', modifiers };
    const upper = ch.toUpperCase();
    const code = /[A-Za-z]/.test(ch) ? `Key${upper}` : /[0-9]/.test(ch) ? `Digit${ch}` : '';
    return { key: ch, code, keyCode: upper.charCodeAt(0), text: ch, modifiers };
  }
  const named = NAMED_KEYS[name.toLowerCase()];
  if (!named) throw new Error(`Unsupported key "${spec}"`);
  return { ...named, modifiers };
}

function normalizeUrl(input: string): string {
  const u = input.trim();
  if (!u) throw new Error('Empty URL');
  if (/^(https?|about|data|file|blob|chrome):/i.test(u)) return u;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(u)) return `http://${u}`;
  return `https://${u}`;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function describeTarget(t: number | string): string {
  return typeof t === 'number' || /^\d+$/.test(String(t)) ? `ref ${t}` : `selector "${t}"`;
}

function exceptionMessage(details: any): string {
  const desc: string | undefined = details?.exception?.description ?? details?.exception?.value;
  const text: string = details?.text ?? 'Evaluation failed';
  return String(desc ?? text).split('\n')[0];
}

/** Resolves true on the next `method` event of the session, false after timeoutMs (or on cancel). */
function waitSession(session: CDPSession, method: string, timeoutMs: number): Waiter {
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveFn: (v: boolean) => void = () => {};
  const promise = new Promise<boolean>((r) => {
    resolveFn = r;
  });
  const finish = (v: boolean): void => {
    if (done) return;
    done = true;
    if (timer !== undefined) clearTimeout(timer);
    session.off(method, onEvent);
    resolveFn(v);
  };
  const onEvent = (): void => finish(true);
  session.on(method, onEvent);
  timer = setTimeout(() => finish(false), timeoutMs);
  return { promise, cancel: () => finish(false) };
}

/**
 * One boxed Chrome instance with one or more tabs. All control goes through @samen/cdp.
 * Events: 'updated' (BoxInfo), 'log' (ActionLog), 'frame' (FrameEvent), 'closed' (BoxInfo).
 */
export class Box extends EventEmitter {
  readonly id: string;
  readonly name: string;
  readonly profile: string | null;
  readonly persistent: boolean;
  readonly createdAt: string;

  #status: BoxStatus = 'starting';
  #lastAction: LastAction | null = null;
  #chrome: ChromeProcess | null = null;
  #conn: CDPConnection | null = null;
  #tabs: Tab[] = [];
  #active: Tab | null = null;
  /** target ids we know about (attached, attaching, or destroyed) so discovery never attaches twice */
  readonly #known = new Set<string>();
  readonly #attaching = new Set<Promise<void>>();
  #activity = 0;
  readonly #activityListeners = new Set<() => void>();
  #viewers = 0;
  #scTab: Tab | null = null;
  /** True once the current screencast start has produced a still; live frames are dropped until then. */
  #scPrimed = false;
  #stillBusy = false;
  #primeTimer: ReturnType<typeof setTimeout> | null = null;
  #closed = false;
  readonly #settings: Settings;
  readonly #vault: CredentialVault;
  readonly #userDataDir: string;

  private constructor(opts: BoxCreateOptions) {
    super();
    this.id = opts.id;
    this.name = opts.name;
    this.profile = opts.profile;
    this.persistent = opts.persistent;
    this.createdAt = new Date().toISOString();
    this.#settings = opts.settings;
    this.#vault = opts.vault;
    this.#userDataDir = opts.userDataDir;
  }

  /** Launch Chrome, attach to the first page, install the in-page engine, and start tab discovery. */
  static async create(opts: BoxCreateOptions): Promise<Box> {
    const box = new Box(opts);
    await box.#start();
    return box;
  }

  get status(): BoxStatus {
    return this.#status;
  }

  get pid(): number | null {
    return this.#chrome?.pid ?? null;
  }

  info(): BoxInfo {
    const t = this.#active;
    return {
      id: this.id,
      name: this.name,
      profile: this.profile,
      persistent: this.persistent,
      status: this.#status,
      url: t?.url ?? '',
      title: t?.title ?? '',
      createdAt: this.createdAt,
      lastAction: this.#lastAction,
      tabs: this.#tabs.length,
    };
  }

  // ---------------------------------------------------------------- lifecycle

  async #start(): Promise<void> {
    const chrome = await launchChrome({
      userDataDir: this.#userDataDir,
      headless: this.#settings.headless,
      width: VIEWPORT.width,
      height: VIEWPORT.height,
    });
    this.#chrome = chrome;
    const conn = chrome.connection;
    this.#conn = conn;
    try {
      const first = await getFirstPageTarget(conn);
      this.#known.add(first.targetId);
      const tab = await this.#attachTab(first, false);
      this.#tabs.push(tab);
      this.#active = tab;
      conn.on('Target.targetCreated', (p: any) => this.#onTargetCreated(p.targetInfo as TargetInfo));
      conn.on('Target.targetDestroyed', (p: any) => this.#onTargetDestroyed(p.targetId as string));
      conn.on('Target.targetInfoChanged', (p: any) => this.#onTargetInfo(p.targetInfo as TargetInfo));
      conn.on('disconnected', () => this.#onChromeGone());
      await conn.send('Target.setDiscoverTargets', { discover: true });
      this.#status = 'idle';
      this.emit('updated', this.info());
    } catch (err) {
      await chrome.close().catch(() => {});
      throw err;
    }
  }

  /** Chrome went away without close() being called (crash or user quit). */
  #onChromeGone(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#viewers = 0;
    this.#status = 'closed';
    this.#scTab = null;
    this.emit('closed', this.info());
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#viewers = 0;
    this.#stopScreencast();
    this.#status = 'closed';
    try {
      await this.#chrome?.close();
    } finally {
      this.emit('closed', this.info());
    }
  }

  // ---------------------------------------------------------------- tabs

  async #attachTab(ti: TargetInfo, opened: boolean): Promise<Tab> {
    const conn = this.#conn as CDPConnection;
    const session = await attachToPage(conn, ti.targetId);
    const tab: Tab = {
      targetId: ti.targetId,
      session,
      title: ti.title,
      url: ti.url,
      mainFrameId: null,
      loading: false,
      loadWaiters: new Set(),
    };
    session.on('Page.frameStartedLoading', (p: any) => {
      if (p.frameId === tab.mainFrameId) {
        tab.loading = true;
        this.#bump();
      }
    });
    session.on('Page.frameRequestedNavigation', (p: any) => {
      if (p.frameId === tab.mainFrameId) this.#bump();
    });
    session.on('Page.frameNavigated', (p: any) => {
      const f = p.frame;
      if (f.parentId) return;
      tab.mainFrameId ??= f.id;
      tab.url = f.url;
      this.#emitUpdated();
    });
    session.on('Page.loadEventFired', () => {
      tab.loading = false;
      const waiters = [...tab.loadWaiters];
      tab.loadWaiters.clear();
      for (const w of waiters) w();
      this.#resumeScreencast(tab);
    });
    session.on('Page.javascriptDialogOpening', () => {
      session.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    });
    session.on('Page.screencastFrame', (p: any) => this.#onScreencastFrame(tab, p));

    const [, , , , tree, state] = await Promise.all([
      session.send('Page.enable'),
      session.send('Runtime.enable'),
      session.send('Page.setLifecycleEventsEnabled', { enabled: true }),
      session.send('Page.addScriptToEvaluateOnNewDocument', { source: SNAPSHOT_STATEMENT }),
      session.send('Page.getFrameTree'),
      session.send('Runtime.evaluate', {
        expression: '({ rs: document.readyState, href: location.href, title: document.title })',
        returnByValue: true,
      }),
      // Exact 1280x800 CSS viewport at scale 1, so screenshots and stills are not sized by the window chrome.
      session.send('Emulation.setDeviceMetricsOverride', { ...VIEWPORT, deviceScaleFactor: 1, mobile: false }),
    ]);
    tab.mainFrameId = (tree as any).frameTree.frame.id;
    const st = (state as any).result.value;
    tab.url = st.href;
    tab.title = st.title;
    // A popup that has not committed its URL yet still reads about:blank; treat it as loading.
    tab.loading = !(st.rs === 'complete' && (st.href !== 'about:blank' || !opened));
    return tab;
  }

  #onTargetCreated(ti: TargetInfo): void {
    if (this.#closed || ti.type !== 'page' || this.#known.has(ti.targetId)) return;
    this.#known.add(ti.targetId);
    this.#bump();
    const p: Promise<void> = this.#attachTab(ti, !!ti.openerId)
      .then((tab) => {
        if (this.#closed || !this.#known.has(ti.targetId)) {
          // closed or destroyed while attaching
          tab.session.send('Page.stopScreencast').catch(() => {});
          return;
        }
        this.#tabs.push(tab);
        this.#setActive(tab);
      })
      .catch(() => {
        this.#known.delete(ti.targetId);
      })
      .finally(() => {
        this.#attaching.delete(p);
      });
    this.#attaching.add(p);
  }

  #onTargetDestroyed(targetId: string): void {
    this.#known.delete(targetId);
    const idx = this.#tabs.findIndex((t) => t.targetId === targetId);
    if (idx < 0) return;
    const [tab] = this.#tabs.splice(idx, 1);
    if (this.#scTab === tab) this.#scTab = null;
    if (this.#active === tab) {
      this.#active = this.#tabs[Math.max(0, idx - 1)] ?? null;
      if (this.#active && this.#viewers > 0) this.#startScreencast();
    }
    this.#emitUpdated();
  }

  #onTargetInfo(ti: TargetInfo): void {
    const tab = this.#tabs.find((t) => t.targetId === ti.targetId);
    if (!tab || (tab.title === ti.title && tab.url === ti.url)) return;
    tab.title = ti.title;
    tab.url = ti.url;
    this.#emitUpdated();
  }

  #setActive(tab: Tab): void {
    if (this.#active === tab) return;
    this.#active = tab;
    if (this.#viewers > 0) {
      this.#stopScreencast();
      this.#startScreencast();
    }
    this.#emitUpdated();
  }

  #requireTab(): Tab {
    if (!this.#active) throw new Error('No open tab');
    return this.#active;
  }

  // ---------------------------------------------------------------- activity and settling

  #bump(): void {
    this.#activity += 1;
    for (const l of [...this.#activityListeners]) l();
  }

  #waitActivity(seen: number, ms: number): Promise<void> {
    if (this.#activity !== seen) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.#activityListeners.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.#activityListeners.add(done);
    });
  }

  #waitLoad(tab: Tab, ms: number): Promise<void> {
    if (!tab.loading) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        tab.loadWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      tab.loadWaiters.add(done);
    });
  }

  #mark(): Mark {
    return { activity: this.#activity, tabCount: this.#tabs.length, tab: this.#active };
  }

  /**
   * After an input: if a navigation or a new tab started (within NAV_WINDOW_MS or already), wait for the
   * relevant loads. Non-fatal: returns after LOAD_TIMEOUT_MS at most.
   */
  async #settle(mark: Mark): Promise<void> {
    await this.#waitActivity(mark.activity, NAV_WINDOW_MS);
    if (this.#activity === mark.activity) return;
    if (this.#attaching.size > 0) await Promise.all([...this.#attaching]);
    const tabs = new Set<Tab>();
    if (mark.tab) tabs.add(mark.tab);
    for (const t of this.#tabs.slice(mark.tabCount)) tabs.add(t);
    await Promise.all([...tabs].map((t) => this.#waitLoad(t, LOAD_TIMEOUT_MS)));
  }

  // ---------------------------------------------------------------- screencast

  addViewer(): void {
    this.#viewers += 1;
    if (this.#viewers === 1) this.#startScreencast();
  }

  removeViewer(): void {
    if (this.#viewers === 0) return;
    this.#viewers -= 1;
    if (this.#viewers === 0) this.#stopScreencast();
  }

  /**
   * Chrome refuses Page.startScreencast ("Not attached to an active page") while a document is still
   * being set up, so a failed start is retried on the next load of the active tab.
   */
  #resumeScreencast(tab: Tab): void {
    if (this.#viewers === 0 || this.#active !== tab) return;
    if (!this.#scTab) this.#startScreencast();
    else if (this.#scTab === tab) this.#requestStill(tab);
  }

  /**
   * Chrome emits screencast frames only when something repaints, so a static page would show no thumbnail,
   * and the first frame after a start is often black. Stills fix both: one scaled JPEG of the viewport is
   * captured on start and after each load. Fire-and-forget: never awaited, at most one in flight per box.
   */
  #requestStill(tab: Tab): void {
    if (this.#viewers === 0 || this.#scTab !== tab || this.#closed) return;
    if (this.#stillBusy) return;
    void this.#captureStill(tab);
  }

  async #captureStill(tab: Tab): Promise<void> {
    this.#stillBusy = true;
    try {
      const m: any = await tab.session.send('Page.getLayoutMetrics');
      const vp = m.cssVisualViewport ?? m.layoutViewport;
      const s = this.#settings.screencast;
      const scale = Math.min(1, s.maxWidth / vp.clientWidth, s.maxHeight / vp.clientHeight);
      // fromSurface must be true: fromSurface:false returns an all-black frame on static pages.
      const r: any = await tab.session.send('Page.captureScreenshot', {
        format: 'jpeg',
        fromSurface: true,
        quality: s.quality,
        clip: { x: vp.pageX ?? 0, y: vp.pageY ?? 0, width: vp.clientWidth, height: vp.clientHeight, scale },
      });
      if (this.#viewers > 0 && this.#scTab === tab) {
        this.#scPrimed = true;
        if (this.#active === tab) this.emit('frame', { data: r.data as string, ts: Date.now() } satisfies FrameEvent);
      }
    } catch {
      // page is navigating or gone; let live frames through and the next load retries
      if (this.#scTab === tab) this.#scPrimed = true;
    } finally {
      this.#stillBusy = false;
    }
  }

  #startScreencast(attempt = 0): void {
    const tab = this.#active;
    if (!tab || this.#scTab || this.#closed) return;
    this.#scTab = tab;
    this.#scPrimed = false;
    // Live frames wait for the first still, but never longer than PRIME_MAX_WAIT_MS.
    if (this.#primeTimer) clearTimeout(this.#primeTimer);
    this.#primeTimer = setTimeout(() => {
      this.#primeTimer = null;
      if (this.#scTab === tab) this.#scPrimed = true;
    }, PRIME_MAX_WAIT_MS);
    this.#primeTimer.unref?.();
    const s = this.#settings.screencast;
    tab.session
      .send('Page.startScreencast', {
        format: 'jpeg',
        quality: s.quality,
        maxWidth: s.maxWidth,
        maxHeight: s.maxHeight,
        everyNthFrame: s.everyNthFrame,
      })
      .then(() => this.#requestStill(tab))
      .catch(() => {
        if (this.#scTab !== tab) return;
        this.#scTab = null;
        // Bounded timer retry for a page that is already loaded; load events cover the rest.
        if (attempt < 10 && this.#viewers > 0) {
          setTimeout(() => {
            if (this.#viewers > 0 && this.#active === tab && !this.#scTab) this.#startScreencast(attempt + 1);
          }, 100).unref();
        }
      });
  }

  #stopScreencast(): void {
    if (this.#primeTimer) {
      clearTimeout(this.#primeTimer);
      this.#primeTimer = null;
    }
    this.#scPrimed = false;
    const tab = this.#scTab;
    if (!tab) return;
    this.#scTab = null;
    tab.session.send('Page.stopScreencast').catch(() => {});
  }

  #onScreencastFrame(tab: Tab, p: any): void {
    tab.session.send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {});
    if (this.#viewers > 0 && this.#scTab === tab && this.#scPrimed) {
      this.emit('frame', { data: p.data as string, ts: Date.now() } satisfies FrameEvent);
    }
  }

  // ---------------------------------------------------------------- in-page calls

  /**
   * Call a method on the in-page engine. Non-secret calls use one Runtime.evaluate. Calls with secrets
   * pass the arguments as CDP argument values (never spliced into source) and never throw them back.
   */
  async #js(method: string, args: unknown[] = [], secret = false): Promise<any> {
    const session = this.#requireTab().session;
    let r: any;
    if (!secret) {
      const argSrc = args.map((x) => (x === undefined ? 'undefined' : JSON.stringify(x))).join(', ');
      r = await session.send('Runtime.evaluate', {
        expression: `(window.__samen||(${SNAPSHOT_SCRIPT})).${method}(${argSrc})`,
        returnByValue: true,
        awaitPromise: true,
      });
    } else {
      const w: any = await session.send('Runtime.evaluate', { expression: 'window' });
      r = await session.send('Runtime.callFunctionOn', {
        objectId: w.result.objectId,
        functionDeclaration: `function (m, a) { const S = window.__samen || (${SNAPSHOT_SCRIPT}); return S[m].apply(S, a); }`,
        arguments: [{ value: method }, { value: args }],
        returnByValue: true,
        awaitPromise: true,
      });
    }
    if (r.exceptionDetails) throw new Error(exceptionMessage(r.exceptionDetails));
    return r.result?.value;
  }

  #target(a: TargetArgs): number | string {
    if (a.ref !== undefined && a.ref !== null && a.ref !== '') return a.ref;
    if (a.selector) return a.selector;
    throw new Error('Provide "ref" or "selector"');
  }

  async #sendKey(session: CDPSession, def: KeyDef): Promise<void> {
    const base = {
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
      modifiers: def.modifiers,
    };
    await Promise.all([
      session.send('Input.dispatchKeyEvent', {
        ...base,
        type: def.text !== undefined ? 'keyDown' : 'rawKeyDown',
        text: def.text,
        unmodifiedText: def.text,
      }),
      session.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' }),
    ]);
  }

  // ---------------------------------------------------------------- actions

  /** Dispatch by action name, time it, log it, and append a snapshot when args.snapshot === true. */
  async run(name: string, args: Record<string, any> = {}): Promise<any> {
    if (this.#closed) throw new Error('Box is closed');
    const a = args ?? {};
    this.#setStatus('busy');
    const t0 = performance.now();
    let ok = false;
    let errMsg: string | undefined;
    try {
      let result = await this.#dispatch(name, a);
      if (a.snapshot === true && SNAPSHOT_ACTIONS.has(name)) {
        const text = await this.snapshot({});
        result = { ...result, snapshot: text };
      }
      ok = true;
      return result;
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      const ms = Math.round((performance.now() - t0) * 10) / 10;
      this.#lastAction = { name, ms, at: new Date().toISOString(), ok };
      if (!this.#closed) this.#setStatus(ok ? 'idle' : 'error');
      const log: ActionLog = errMsg === undefined ? { action: name, ms, ok } : { action: name, ms, ok, error: errMsg };
      this.emit('log', log);
      this.#emitUpdated();
    }
  }

  async #dispatch(name: string, a: any): Promise<any> {
    switch (name) {
      case 'navigate':
        return this.navigate(a);
      case 'snapshot':
        return this.snapshot(a);
      case 'click':
        return this.click(a);
      case 'type':
        return this.type(a);
      case 'press':
        return this.press(a);
      case 'scroll':
        return this.scroll(a);
      case 'select':
        return this.select(a);
      case 'hover':
        return this.hover(a);
      case 'evaluate':
        return this.evaluate(a);
      case 'screenshot':
        return this.screenshot(a);
      case 'back':
        return this.back();
      case 'forward':
        return this.forward();
      case 'reload':
        return this.reload();
      case 'wait_for':
        return this.waitFor(a);
      case 'tabs_list':
        return this.tabsList();
      case 'tab_switch':
        return this.tabSwitch(a);
      case 'login':
        return this.login(a);
      default:
        throw new Error(`Unknown action "${name}"`);
    }
  }

  #setStatus(s: BoxStatus): void {
    this.#status = s;
    this.#emitUpdated();
  }

  #emitUpdated(): void {
    if (!this.#closed) this.emit('updated', this.info());
  }

  async navigate(a: NavigateArgs): Promise<{ url: string; title: string; timedOut?: boolean }> {
    const url = normalizeUrl(a.url);
    const waitUntil = a.waitUntil ?? 'load';
    const timeoutMs = a.timeoutMs ?? 15_000;
    const tab = this.#requireTab();
    const event = waitUntil === 'domcontentloaded' ? 'Page.domContentEventFired' : 'Page.loadEventFired';
    const waiter = waitUntil === 'none' ? null : waitSession(tab.session, event, timeoutMs);
    let res: any;
    try {
      res = await tab.session.send('Page.navigate', { url });
    } catch (err) {
      waiter?.cancel();
      throw err;
    }
    if (res.errorText) {
      waiter?.cancel();
      throw new Error(`Navigation to ${url} failed: ${res.errorText}`);
    }
    // No loaderId means a same-document (fragment or history) navigation: no load event will come.
    if (!waiter || !res.loaderId) {
      waiter?.cancel();
      return { url: tab.url || url, title: tab.title };
    }
    const ok = await waiter.promise;
    if (!ok) return { url: tab.url, title: tab.title, timedOut: true };
    return { url: tab.url, title: tab.title };
  }

  async snapshot(a: { maxChars?: number } = {}): Promise<string> {
    return this.#js('snapshot', [a.maxChars ?? 12_000]);
  }

  async click(a: TargetArgs & { button?: 'left' | 'right' | 'middle'; clickCount?: number }): Promise<{ clicked: true; method: 'mouse' | 'js' }> {
    const target = this.#target(a);
    const button = a.button ?? 'left';
    const clickCount = a.clickCount ?? 1;
    const p = await this.#js('point', [target]);
    if (!p) throw new Error(`No element matches ${describeTarget(target)}`);
    const tab = this.#requireTab();
    const mark = this.#mark();
    if (button === 'left' && (p.covered || p.offscreen)) {
      const ok = await this.#js('jsClick', [target]);
      if (!ok) throw new Error(`No element matches ${describeTarget(target)}`);
      await this.#settle(mark);
      return { clicked: true, method: 'js' };
    }
    const s = tab.session;
    const mask = BUTTON_MASK[button] ?? 1;
    await Promise.all([
      s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y }),
      s.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: p.x,
        y: p.y,
        button,
        buttons: mask,
        clickCount,
      }),
      s.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: p.x,
        y: p.y,
        button,
        buttons: 0,
        clickCount,
      }),
    ]);
    await this.#settle(mark);
    return { clicked: true, method: 'mouse' };
  }

  async type(a: TargetArgs & { text: string; clear?: boolean; submit?: boolean }): Promise<{ typed: number; submitted: boolean }> {
    const target = this.#target(a);
    const clear = a.clear ?? true;
    const text = a.text ?? '';
    const ok = await this.#js('prepareInput', [target, clear]);
    if (!ok) throw new Error(`No element matches ${describeTarget(target)}`);
    if (text) {
      await this.#requireTab().session.send('Input.insertText', { text });
    } else if (clear) {
      await this.#js('fill', [target, '']);
    }
    if (a.submit) {
      const mark = this.#mark();
      await this.#sendKey(this.#requireTab().session, parseKey('Enter'));
      await this.#settle(mark);
    }
    return { typed: text.length, submitted: !!a.submit };
  }

  async press(a: { key: string }): Promise<{ key: string }> {
    const def = parseKey(a.key);
    const session = this.#requireTab().session;
    const mark = this.#mark();
    await this.#sendKey(session, def);
    if (def.key === 'Enter') await this.#settle(mark);
    return { key: a.key };
  }

  async scroll(a: TargetArgs & { direction?: 'up' | 'down' | 'left' | 'right'; amount?: number }): Promise<{ scrolled: true }> {
    const dir = a.direction ?? 'down';
    const amount = a.amount ?? 600;
    let x: number;
    let y: number;
    if (a.ref !== undefined || a.selector) {
      const p = await this.#js('point', [this.#target(a)]);
      if (!p) throw new Error(`No element matches ${describeTarget(this.#target(a))}`);
      ({ x, y } = p);
    } else {
      ({ x, y } = await this.#js('viewport'));
    }
    const deltaX = dir === 'left' ? -amount : dir === 'right' ? amount : 0;
    const deltaY = dir === 'up' ? -amount : dir === 'down' ? amount : 0;
    await this.#requireTab().session.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX, deltaY });
    return { scrolled: true };
  }

  async select(a: TargetArgs & { value: string }): Promise<{ value: string; text: string }> {
    const target = this.#target(a);
    return this.#js('selectOption', [target, String(a.value)]);
  }

  async hover(a: TargetArgs): Promise<{ hovered: true }> {
    const target = this.#target(a);
    const p = await this.#js('point', [target]);
    if (!p) throw new Error(`No element matches ${describeTarget(target)}`);
    await this.#requireTab().session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
    return { hovered: true };
  }

  async evaluate(a: { expression: string }): Promise<unknown> {
    const r: any = await this.#requireTab().session.send('Runtime.evaluate', {
      expression: a.expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });
    if (r.exceptionDetails) throw new Error(exceptionMessage(r.exceptionDetails));
    return r.result?.value ?? null;
  }

  async screenshot(a: { quality?: number; fullPage?: boolean } = {}): Promise<{ data: string; mime: 'image/jpeg' }> {
    const session = this.#requireTab().session;
    const fullPage = !!a.fullPage;
    let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
    if (fullPage) {
      const m: any = await session.send('Page.getLayoutMetrics');
      const cs = m.cssContentSize ?? m.contentSize;
      clip = { x: 0, y: 0, width: Math.ceil(cs.width), height: Math.ceil(cs.height), scale: 1 };
    }
    const r: any = await session.send('Page.captureScreenshot', {
      format: 'jpeg',
      quality: a.quality ?? 70,
      // fromSurface:false is ~200 ms but returns all black on static pages; keep it true.
      fromSurface: true,
      captureBeyondViewport: fullPage,
      ...(clip ? { clip } : {}),
    });
    return { data: r.data as string, mime: 'image/jpeg' };
  }

  async #history(delta: number): Promise<{ url: string; title: string }> {
    const tab = this.#requireTab();
    const h: any = await tab.session.send('Page.getNavigationHistory');
    const entry = h.entries[h.currentIndex + delta];
    if (!entry) throw new Error(delta < 0 ? 'No previous page in history' : 'No next page in history');
    const mark = this.#mark();
    await tab.session.send('Page.navigateToHistoryEntry', { entryId: entry.id });
    await this.#settle(mark);
    return { url: tab.url, title: tab.title };
  }

  back(): Promise<{ url: string; title: string }> {
    return this.#history(-1);
  }

  forward(): Promise<{ url: string; title: string }> {
    return this.#history(1);
  }

  async reload(): Promise<{ url: string; title: string }> {
    const tab = this.#requireTab();
    const mark = this.#mark();
    await tab.session.send('Page.reload');
    await this.#settle(mark);
    return { url: tab.url, title: tab.title };
  }

  async waitFor(a: { text?: string; selector?: string; timeoutMs?: number }): Promise<{ found: true; url: string }> {
    if (!a.text && !a.selector) throw new Error('wait_for needs "text" or "selector"');
    const timeoutMs = a.timeoutMs ?? 10_000;
    const ok = await this.#js('waitFor', [a.text ?? null, a.selector ?? null, timeoutMs]);
    if (!ok) {
      const what = a.text ? `text "${a.text}"` : `selector "${a.selector}"`;
      throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`);
    }
    return { found: true, url: this.#requireTab().url };
  }

  async tabsList(): Promise<Array<{ index: number; targetId: string; title: string; url: string; active: boolean }>> {
    const conn = this.#conn as CDPConnection;
    const { targetInfos } = await conn.send<{ targetInfos: TargetInfo[] }>('Target.getTargets');
    return this.#tabs.map((t, index) => {
      const ti = targetInfos.find((x) => x.targetId === t.targetId);
      if (ti) {
        t.title = ti.title;
        t.url = ti.url;
      }
      return { index, targetId: t.targetId, title: t.title, url: t.url, active: t === this.#active };
    });
  }

  async tabSwitch(a: { index: number }): Promise<{ index: number; title: string; url: string }> {
    const tab = this.#tabs[a.index];
    if (!tab) throw new Error(`No tab at index ${a.index}`);
    this.#setActive(tab);
    await tab.session.send('Page.bringToFront').catch(() => {});
    return { index: a.index, title: tab.title, url: tab.url };
  }

  /**
   * Fill and submit a saved credential. The password is passed only as a CDP argument value and is never
   * part of any return value, log, error or event.
   */
  async login(a: { credentialId?: string } = {}): Promise<{ ok: boolean; site: string; username: string; steps: string[]; url: string }> {
    let cred: Credential | null;
    if (a.credentialId) {
      cred = this.#vault.getSecret(a.credentialId);
    } else {
      const host = hostOf(this.#requireTab().url);
      cred = host ? this.#vault.matchForHost(host) : null;
      if (!cred) throw new Error(`No saved credential for ${host || 'this page'}`);
    }
    const steps: string[] = [];
    if (cred.loginUrl) {
      const loginUrl = normalizeUrl(cred.loginUrl);
      if (hostOf(loginUrl) !== hostOf(this.#requireTab().url)) {
        await this.navigate({ url: loginUrl, waitUntil: 'load' });
        steps.push('navigate');
      }
    }

    let passRef: number | null = await this.#js('findField', ['password', cred.passwordSelector, null]);
    if (passRef === null) {
      // Two-step login: username first, then the password field appears.
      const userRef: number | null = await this.#js('findField', ['username', cred.usernameSelector, null]);
      if (userRef === null) throw new Error('Found neither a password field nor a username field');
      await this.#js('fill', [userRef, cred.username]);
      steps.push('fill:username');
      steps.push(`submit:${await this.#submit(userRef, cred.submitSelector)}`);
      steps.push('next');
      const appeared = await this.#js('waitFor', [null, cred.passwordSelector ?? 'input[type=password]', 8_000]);
      if (!appeared) throw new Error('No password field appeared after the username step');
      passRef = await this.#js('findField', ['password', cred.passwordSelector, null]);
      if (passRef === null) throw new Error('Password field not found after the username step');
    } else {
      const userRef: number | null = await this.#js('findField', ['username', cred.usernameSelector, passRef]);
      if (userRef !== null) {
        await this.#js('fill', [userRef, cred.username]);
        steps.push('fill:username');
      }
    }

    await this.#js('fill', [passRef, cred.password], true);
    steps.push('fill:password');
    steps.push(`submit:${await this.#submit(passRef, cred.submitSelector)}`);

    const stillThere = await this.#js('hasVisible', ['input[type=password]']);
    return {
      ok: !stillThere,
      site: cred.site,
      username: cred.username,
      steps,
      url: this.#requireTab().url,
    };
  }

  async #submit(fieldRef: number, selector: string | null): Promise<'button' | 'enter'> {
    const btn: number | null = await this.#js('findSubmit', [selector, fieldRef]);
    if (btn !== null) {
      await this.click({ ref: btn });
      return 'button';
    }
    await this.#js('prepareInput', [fieldRef, false]);
    await this.press({ key: 'Enter' });
    return 'enter';
  }
}
