import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { getDataDir } from './paths.js';
import { SettingsStore } from './settings.js';
import { ProfileStore, sanitize } from './profiles.js';
import { CredentialVault } from './vault.js';
import { Box, type BoxInfo, type SeedCookie } from './box.js';
import { appendDaemonLog } from './daemon-log.js';
import { AppStore, appDisplayMode, type AppInfo } from './apps.js';
import { ChromeProfiles, type ChromeProfileList, type ChromeProfileInfo } from './chrome-profiles.js';

export interface BoxManagerOptions {
  dataDir?: string;
  settings?: SettingsStore;
  vault?: CredentialVault;
  profiles?: ProfileStore;
}

export interface CreateBoxOptions {
  name?: string;
  profile?: string;
  /**
   * Start from an imported Chrome profile ('Default', 'Profile 1', ...): the first can for it runs in the import,
   * further ones in a clone. Logins, extensions and settings come with it. Cannot be combined with `profile`.
   * Without `profile` or `chromeProfile`, settings.defaultChromeProfile applies (not to app cans).
   */
  chromeProfile?: string;
  /** Set when the can is launched from an installed app. */
  appId?: string;
  /**
   * Set for an app's dedicated can (AppStore.launch): it has the app's own profile and is the can `runningCanId`
   * reports. Cans switched into an app with openApp() are not dedicated.
   */
  dedicated?: boolean;
  /**
   * Use the named profile as persistent even when settings.persistProfiles is off. Only app launches with
   * "keep login" set pass this: installing the app is the explicit opt-in for its profile.
   */
  forcePersist?: boolean;
  /** display-mode for an app can (see BoxCreateOptions.displayMode). */
  displayMode?: string;
}

export type ActionResult =
  | { ok: true; result: unknown; ms: number }
  | { ok: false; error: string; ms: number };

/** A pre-launched can waiting in the warm pool (see BoxManager.warm). */
interface PooledCan {
  box: Box;
  dir: string;
  headless: boolean;
  onClosed: () => void;
}

interface Entry {
  box: Box;
  tempDir: string | null;
  lockName: string | null;
  /** Chrome import this can holds (see ChromeProfiles.claim), or null. */
  chromeKey: string | null;
  chromePrimary: boolean;
  logs: BoxLogEntry[];
  dedicated: boolean;
}

/** What to run in a can: an installed app by id, or a web app URL (installed first if needed). Give exactly one. */
export interface OpenAppTarget {
  appId?: string;
  url?: string;
}

/** Cans running one app: its dedicated can (or null) and every can in app mode for it. */
export interface AppCans {
  dedicated: string | null;
  open: string[];
}

/** One finished action, as emitted on box:log and kept in the per-box history. */
export interface BoxLogEntry {
  boxId: string;
  action: string;
  ms: number;
  ok: boolean;
  error?: string;
  at: string;
}

/** Newest entries kept per box. */
export const LOG_HISTORY_LIMIT = 200;

const ID_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';

/**
 * Owns all open boxes and the installed apps (`apps`). Emits: box:created, box:updated, box:closed (BoxInfo),
 * box:frame ({ boxId, data, ts }), box:log ({ boxId, action, ms, ok, error?, at }).
 */
export class BoxManager extends EventEmitter {
  readonly dataDir: string;
  readonly settings: SettingsStore;
  readonly vault: CredentialVault;
  readonly profiles: ProfileStore;
  /** Imported Chrome profiles (`<dataDir>/chrome/<dir>`). */
  readonly chrome: ChromeProfiles;
  /** Installed apps. Its 'changed' event fires whenever the cans running apps change. */
  readonly apps: AppStore;
  readonly #boxes = new Map<string, Entry>();
  readonly #closing = new Map<string, Promise<void>>();
  /** Per Chrome import in use: the can that runs in the import itself (resolves to null if it failed to start). */
  readonly #primaries = new Map<string, Promise<Box | null>>();

  /** Idle pre-launched cans (see warm()). Each has its own temp dir, removed when the can closes. */
  readonly #pool: PooledCan[] = [];
  /** Pool launches in flight. */
  #poolFilling = 0;
  /** create() calls in flight. The pool refills only when this is 0 (see #refillPool). */
  #creating = 0;
  /** The headless setting the pool was launched with. A change drains the pool. */
  #poolHeadless: boolean | null = null;
  #shuttingDown = false;
  /** warm() was called: the pool follows settings from then on. */
  #warmed = false;

  constructor(opts: BoxManagerOptions = {}) {
    super();
    this.dataDir = opts.dataDir ?? getDataDir();
    this.settings = opts.settings ?? new SettingsStore(this.dataDir);
    this.vault = opts.vault ?? new CredentialVault(this.dataDir);
    this.profiles = opts.profiles ?? new ProfileStore(this.dataDir);
    this.chrome = new ChromeProfiles(this.dataDir);
    this.apps = new AppStore(this.dataDir, this);
    // A change of settings.warmPool or settings.headless refills (or drains) the pool.
    this.settings.on('change', () => this.#refillPool());
  }

  /**
   * Keep settings.warmPool idle cans started in the background: hidden, about:blank, temp profile. create() takes
   * one for a plain can, so it returns without waiting for Chrome to launch, and the pool refills. Costs about one
   * Chrome's memory per pooled can. Call once at startup (the daemon does).
   */
  warm(): void {
    this.#shuttingDown = false;
    this.#warmed = true;
    this.#refillPool();
  }

  /** Pre-launched cans ready to be taken right now. */
  poolSize(): number {
    return this.#pool.length;
  }

  #refillPool(): void {
    if (this.#shuttingDown || !this.#warmed || this.#creating > 0) return;
    const s = this.settings.get();
    const want = Math.max(0, Math.min(4, s.warmPool));
    if (this.#poolHeadless !== null && this.#poolHeadless !== s.headless) {
      for (const e of this.#pool.splice(0)) void this.#retirePooled(e);
    }
    this.#poolHeadless = s.headless;
    while (this.#pool.length > want) {
      const e = this.#pool.pop();
      if (e) void this.#retirePooled(e);
    }
    while (this.#pool.length + this.#poolFilling < want) {
      this.#poolFilling += 1;
      void this.#launchPooled(s.headless).finally(() => {
        this.#poolFilling -= 1;
      });
    }
  }

  async #launchPooled(headless: boolean): Promise<void> {
    const dir = await this.profiles.tempDir();
    let box: Box;
    try {
      box = await Box.prewarm({
        id: 'warm',
        name: 'warm',
        profile: null,
        userDataDir: dir,
        persistent: false,
        settings: this.settings.get(),
        vault: this.vault,
      });
    } catch {
      await this.profiles.removeDir(dir).catch(() => {});
      return;
    }
    const entry: PooledCan = { box, dir, headless, onClosed: () => {} };
    entry.onClosed = () => {
      const i = this.#pool.indexOf(entry);
      if (i >= 0) this.#pool.splice(i, 1);
      void this.profiles.removeDir(dir).catch(() => {});
    };
    box.on('closed', entry.onClosed);
    if (this.#shuttingDown || headless !== this.#poolHeadless || this.#pool.length >= this.settings.get().warmPool) {
      await this.#retirePooled(entry);
      return;
    }
    this.#pool.push(entry);
  }

  async #retirePooled(e: PooledCan): Promise<void> {
    e.box.off('closed', e.onClosed);
    await e.box.close('warm pool drained').catch(() => {});
    await this.profiles.removeDir(e.dir).catch(() => {});
  }

  /** Your Chrome profiles and whether each is imported. Never returns cookies or other profile contents. */
  listChromeProfiles(): Promise<ChromeProfileList> {
    return this.chrome.list();
  }

  /** Copy a Chrome profile in (or refresh its copy). Refused while an open can uses it. */
  importChromeProfile(dir: string): Promise<ChromeProfileInfo> {
    return this.chrome.importProfile(dir);
  }

  /** Delete an import. If it was the default for new cans, the default goes back to a clean profile. */
  async removeChromeProfile(dir: string): Promise<void> {
    await this.chrome.remove(dir);
    const def = this.settings.get().defaultChromeProfile;
    if (def && sanitize(def) === sanitize(dir)) this.settings.update({ defaultChromeProfile: null });
  }

  /**
   * Create and launch a box. A profile is persistent only when settings.persistProfiles is true and a
   * profile name is given; otherwise the box uses a temp dir that is deleted on close.
   */
  async create(opts: CreateBoxOptions = {}): Promise<BoxInfo> {
    this.#creating += 1;
    try {
      return await this.#createBox(opts);
    } finally {
      this.#creating -= 1;
      // The pool refills after the creates in flight, not during them: a refill launched alongside five cans
      // competes with their launches for CPU and pipes. A create that takes a pooled can still returns at once.
      if (this.#creating === 0) this.#refillPool();
    }
  }

  async #createBox(opts: CreateBoxOptions): Promise<BoxInfo> {
    const settings = this.settings.get();
    if (this.#boxes.size >= settings.maxBoxes) {
      throw new Error(`Can limit reached (max cans = ${settings.maxBoxes})`);
    }
    const id = this.#newId();
    const profile = opts.profile?.trim() ? sanitize(opts.profile) : null;
    const name = opts.name?.trim() || id;
    const explicitChrome = opts.chromeProfile?.trim() || null;
    if (profile && explicitChrome) throw new Error('Give a profile or a chromeProfile, not both');
    // The default Chrome profile applies only to plain cans: an explicit profile wins, and app cans keep their own.
    const chromeProfile =
      explicitChrome ?? (!profile && !opts.appId && !opts.dedicated ? settings.defaultChromeProfile : null) ?? null;

    let userDataDir: string;
    let persistent = false;
    let lockName: string | null = null;
    let tempDir: string | null = null;
    let chromeKey: string | null = null;
    let chromePrimary = false;
    let seedCookies: SeedCookie[] | null = null;
    let resolvePrimary: (box: Box | null) => void = () => {};
    // A plain can (temp profile, no app, no Chrome profile, no profile name) takes a pre-launched one when there is one.
    const pooled = !profile && !chromeProfile && !opts.appId && !opts.dedicated ? (this.#pool.shift() ?? null) : null;
    if (pooled) {
      pooled.box.off('closed', pooled.onClosed);
      tempDir = pooled.dir;
      userDataDir = pooled.dir;
    } else if (chromeProfile) {
      // Throws when the profile was never imported. The first can for an import runs in it; others get a clone.
      const claim = this.chrome.claim(chromeProfile);
      chromeKey = claim.key;
      chromePrimary = claim.primary;
      try {
        if (claim.primary) {
          userDataDir = claim.root;
          persistent = true;
          // Clones started meanwhile wait for this can to exist, to copy its cookies.
          this.#primaries.set(claim.key, new Promise<Box | null>((resolve) => (resolvePrimary = resolve)));
        } else {
          tempDir = await this.profiles.tempDir();
          await this.chrome.cloneInto(claim.root, tempDir);
          seedCookies = await this.#cookiesOfPrimary(claim.key);
          userDataDir = tempDir;
        }
      } catch (err) {
        this.chrome.release(claim.key, claim.primary);
        if (tempDir) await this.profiles.removeDir(tempDir).catch(() => {});
        throw err;
      }
    } else if (profile && (settings.persistProfiles || opts.forcePersist)) {
      lockName = this.profiles.acquire(profile);
      try {
        userDataDir = await this.profiles.ensureDir(profile);
      } catch (err) {
        this.profiles.release(profile);
        throw err;
      }
      persistent = true;
    } else {
      tempDir = await this.profiles.tempDir();
      userDataDir = tempDir;
    }

    let box: Box;
    try {
      if (pooled) {
        box = pooled.box;
        box.adopt(id, name);
      } else {
        box = await Box.create({
          id,
          name,
          profile,
          userDataDir,
          persistent,
          settings,
          vault: this.vault,
          appId: opts.appId ?? null,
          displayMode: opts.displayMode ?? null,
          chromeProfile,
          seedCookies,
        });
      }
    } catch (err) {
      if (lockName) this.profiles.release(lockName);
      if (chromeKey) this.chrome.release(chromeKey, chromePrimary);
      if (chromeKey && chromePrimary) {
        this.#primaries.delete(chromeKey);
        resolvePrimary(null);
      }
      if (tempDir) await this.profiles.removeDir(tempDir).catch(() => {});
      throw err;
    }

    const entry: Entry = {
      box,
      tempDir,
      lockName,
      chromeKey,
      chromePrimary,
      logs: [],
      dedicated: opts.dedicated === true,
    };
    resolvePrimary(chromePrimary ? box : null);
    this.#boxes.set(id, entry);
    box.on('updated', (info: BoxInfo) => {
      this.emit('box:updated', info);
      this.apps.syncRunning();
    });
    box.on('log', (log: { action: string; ms: number; ok: boolean; error?: string }) => {
      const entryLog: BoxLogEntry = { boxId: id, ...log, at: new Date().toISOString() };
      entry.logs.push(entryLog);
      if (entry.logs.length > LOG_HISTORY_LIMIT) entry.logs.splice(0, entry.logs.length - LOG_HISTORY_LIMIT);
      this.emit('box:log', entryLog);
    });
    box.on('frame', (f: { data: string; ts: number }) => this.emit('box:frame', { boxId: id, data: f.data, ts: f.ts }));
    box.on('diag', (message: string) => appendDaemonLog(this.dataDir, `box=${id} ${message}`));
    box.on('closed', (info: BoxInfo & { reason: string; detail?: string }) => {
      void this.#cleanup(id, info);
    });

    const info = box.info();
    this.apps.syncRunning();
    this.emit('box:created', info);
    return info;
  }

  list(): BoxInfo[] {
    return [...this.#boxes.values()].map((e) => e.box.info());
  }

  /**
   * Cookies of the can running an import in place, for a clone of it. Empty when that can is not up (the clone then
   * starts without logins, and the reason goes to daemon.log).
   */
  async #cookiesOfPrimary(key: string): Promise<SeedCookie[]> {
    const primary = await (this.#primaries.get(key) ?? Promise.resolve(null));
    if (!primary) return [];
    try {
      return await primary.exportCookies();
    } catch (err) {
      appendDaemonLog(this.dataDir, `chrome import ${key}: could not copy cookies to a clone: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }

  /** The cans running an app: its dedicated can, and every can currently in app mode for it. */
  canIdsForApp(appId: string): AppCans {
    let dedicated: string | null = null;
    const open: string[] = [];
    for (const e of this.#boxes.values()) {
      if (e.box.appId !== appId) continue;
      open.push(e.box.id);
      if (e.dedicated) dedicated = e.box.id;
    }
    return { dedicated, open };
  }

  /**
   * Run an installed app in an existing can, as an installed app: standalone display and no install prompt in every
   * tab, and the active tab navigated to the app's start URL. The can keeps its own profile. `url` installs the app
   * first when no installed app has that start URL. A can that is already in app mode for another app switches to
   * this one. A dedicated app can (AppStore.launch) cannot be switched.
   */
  async openApp(canId: string, target: OpenAppTarget): Promise<BoxInfo> {
    const e = this.#boxes.get(canId);
    if (!e) throw new Error(`No can ${canId}`);
    if (!!target.appId === !!target.url) throw new Error('Invalid target: give an appId or a url, not both or neither');
    const app: AppInfo = target.appId ? this.apps.get(target.appId) : await this.apps.install(target.url as string);
    if (e.dedicated) {
      if (e.box.appId === app.id) return e.box.info();
      throw new Error(`Can ${canId} is the dedicated can of an app; use another can for ${app.name}`);
    }
    const wasInApp = e.box.appId === app.id;
    if (!wasInApp) await e.box.enterApp(app.id, appDisplayMode(app.display));
    const nav = await this.action(canId, 'navigate', { url: app.startUrl, waitUntil: 'load' });
    if (!nav.ok) {
      if (!wasInApp) await e.box.leaveApp().catch(() => {});
      throw new Error(`Could not open ${app.startUrl}: ${nav.error}`);
    }
    return e.box.info();
  }

  /** Return a can from app mode to normal browsing. A dedicated app can is refused (close it instead). */
  async closeApp(canId: string): Promise<BoxInfo> {
    const e = this.#boxes.get(canId);
    if (!e) throw new Error(`No can ${canId}`);
    if (e.dedicated) throw new Error(`Can ${canId} is the dedicated can of an app; close the can instead`);
    await e.box.leaveApp();
    return e.box.info();
  }

  get(id: string): BoxInfo {
    const e = this.#boxes.get(id);
    if (!e) throw new Error(`No can ${id}`);
    return e.box.info();
  }

  /** Action history of a box, oldest first (at most LOG_HISTORY_LIMIT entries). */
  logs(id: string): BoxLogEntry[] {
    const e = this.#boxes.get(id);
    if (!e) throw new Error();
    return [...e.logs];
  }

  /**
   * Close one box, release its profile lock, and delete its temp dir. `reason` is recorded in box:closed and
   * in daemon.log.
   */
  async close(id: string, reason = 'closed by client'): Promise<void> {
    const e = this.#boxes.get(id);
    if (!e) throw new Error(`No can ${id}`);
    await e.box.close(reason);
    await this.#cleanup(id);
  }

  async closeAll(reason = 'daemon shutdown'): Promise<void> {
    this.#shuttingDown = true;
    const pooled = this.#pool.splice(0);
    await Promise.all([
      ...[...this.#boxes.keys()].map((id) => this.close(id, reason).catch(() => {})),
      ...pooled.map((e) => this.#retirePooled(e)),
    ]);
  }

  /** Run a named box action. Never throws: failures come back as { ok: false, error }. */
  async action(id: string, name: string, args: Record<string, any> = {}): Promise<ActionResult> {
    const e = this.#boxes.get(id);
    const t0 = performance.now();
    if (!e) return { ok: false, error: `No can ${id}`, ms: 0 };
    try {
      const result = await e.box.run(name, args);
      return { ok: true, result, ms: Math.round((performance.now() - t0) * 10) / 10 };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        ms: Math.round((performance.now() - t0) * 10) / 10,
      };
    }
  }

  /** Targets Chrome reports for a can (type and url). Diagnostics only. */
  targets(id: string): Promise<Array<{ type: string; url: string }>> {
    return this.#require(id).targets();
  }

  addViewer(id: string): void {
    this.#require(id).addViewer();
  }

  removeViewer(id: string): void {
    this.#require(id).removeViewer();
  }

  /** Chrome process ids of open boxes (for diagnostics and tests). */
  processIds(): number[] {
    const pids = [...this.#boxes.values()].map((e) => e.box.pid);
    for (const e of this.#pool) pids.push(e.box.pid);
    return pids.filter((p): p is number => p !== null);
  }

  #require(id: string): Box {
    const e = this.#boxes.get(id);
    if (!e) throw new Error(`No can ${id}`);
    return e.box;
  }

  /**
   * Idempotent teardown of a box entry: forget it, release its lock, delete its temp dir, emit box:closed with
   * the close reason, and append one line to daemon.log. `closed` is the Box's own 'closed' payload, if any.
   */
  #cleanup(id: string, closed?: BoxInfo & { reason: string; detail?: string }): Promise<void> {
    const pending = this.#closing.get(id);
    if (pending) return pending;
    const e = this.#boxes.get(id);
    if (!e) return Promise.resolve();
    this.#boxes.delete(id);
    this.apps.syncRunning();
    const reason = closed?.reason ?? 'closed (reason not recorded)';
    const p = (async () => {
      if (e.lockName) this.profiles.release(e.lockName);
      if (e.chromeKey) this.chrome.release(e.chromeKey, e.chromePrimary);
      if (e.chromeKey && e.chromePrimary) this.#primaries.delete(e.chromeKey);
      if (e.tempDir) await this.profiles.removeDir(e.tempDir).catch(() => {});
      const detail = closed?.detail ? ` ${closed.detail}` : '';
      appendDaemonLog(this.dataDir, `box=${id} name=${e.box.name} closed reason="${reason}"${detail}`);
      this.emit('box:closed', { ...e.box.info(), reason });
      this.#closing.delete(id);
    })();
    this.#closing.set(id, p);
    return p;
  }

  #newId(): string {
    for (;;) {
      const bytes = randomBytes(4);
      let s = 'c-';
      for (const b of bytes) s += ID_ALPHABET[b % 36];
      if (!this.#boxes.has(s)) return s;
    }
  }
}
