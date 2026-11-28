import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { getDataDir } from './paths.js';
import { SettingsStore } from './settings.js';
import { ProfileStore, sanitize } from './profiles.js';
import { CredentialVault } from './vault.js';
import { Box, type BoxInfo } from './box.js';
import { appendDaemonLog } from './daemon-log.js';

export interface BoxManagerOptions {
  dataDir?: string;
  settings?: SettingsStore;
  vault?: CredentialVault;
  profiles?: ProfileStore;
}

export interface CreateBoxOptions {
  name?: string;
  profile?: string;
}

export type ActionResult =
  | { ok: true; result: unknown; ms: number }
  | { ok: false; error: string; ms: number };

interface Entry {
  box: Box;
  tempDir: string | null;
  lockName: string | null;
  logs: BoxLogEntry[];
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
 * Owns all open boxes. Emits: box:created, box:updated, box:closed (BoxInfo), box:frame
 * ({ boxId, data, ts }), box:log ({ boxId, action, ms, ok, error?, at }).
 */
export class BoxManager extends EventEmitter {
  readonly dataDir: string;
  readonly settings: SettingsStore;
  readonly vault: CredentialVault;
  readonly profiles: ProfileStore;
  readonly #boxes = new Map<string, Entry>();
  readonly #closing = new Map<string, Promise<void>>();

  constructor(opts: BoxManagerOptions = {}) {
    super();
    this.dataDir = opts.dataDir ?? getDataDir();
    this.settings = opts.settings ?? new SettingsStore(this.dataDir);
    this.vault = opts.vault ?? new CredentialVault(this.dataDir);
    this.profiles = opts.profiles ?? new ProfileStore(this.dataDir);
  }

  /**
   * Create and launch a box. A profile is persistent only when settings.persistProfiles is true and a
   * profile name is given; otherwise the box uses a temp dir that is deleted on close.
   */
  async create(opts: CreateBoxOptions = {}): Promise<BoxInfo> {
    const settings = this.settings.get();
    if (this.#boxes.size >= settings.maxBoxes) {
      throw new Error(`Box limit reached (maxBoxes = ${settings.maxBoxes})`);
    }
    const id = this.#newId();
    const profile = opts.profile?.trim() ? sanitize(opts.profile) : null;
    const name = opts.name?.trim() || id;

    let userDataDir: string;
    let persistent = false;
    let lockName: string | null = null;
    let tempDir: string | null = null;
    if (profile && settings.persistProfiles) {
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
      box = await Box.create({
        id,
        name,
        profile,
        userDataDir,
        persistent,
        settings,
        vault: this.vault,
      });
    } catch (err) {
      if (lockName) this.profiles.release(lockName);
      if (tempDir) await this.profiles.removeDir(tempDir).catch(() => {});
      throw err;
    }

    const entry: Entry = { box, tempDir, lockName, logs: [] };
    this.#boxes.set(id, entry);
    box.on('updated', (info: BoxInfo) => this.emit('box:updated', info));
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
    this.emit('box:created', info);
    return info;
  }

  list(): BoxInfo[] {
    return [...this.#boxes.values()].map((e) => e.box.info());
  }

  get(id: string): BoxInfo {
    const e = this.#boxes.get(id);
    if (!e) throw new Error(`No box ${id}`);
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
    if (!e) throw new Error(`No box ${id}`);
    await e.box.close(reason);
    await this.#cleanup(id);
  }

  async closeAll(reason = 'daemon shutdown'): Promise<void> {
    await Promise.all([...this.#boxes.keys()].map((id) => this.close(id, reason).catch(() => {})));
  }

  /** Run a named box action. Never throws: failures come back as { ok: false, error }. */
  async action(id: string, name: string, args: Record<string, any> = {}): Promise<ActionResult> {
    const e = this.#boxes.get(id);
    const t0 = performance.now();
    if (!e) return { ok: false, error: `No box ${id}`, ms: 0 };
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

  addViewer(id: string): void {
    this.#require(id).addViewer();
  }

  removeViewer(id: string): void {
    this.#require(id).removeViewer();
  }

  /** Chrome process ids of open boxes (for diagnostics and tests). */
  processIds(): number[] {
    return [...this.#boxes.values()].map((e) => e.box.pid).filter((p): p is number => p !== null);
  }

  #require(id: string): Box {
    const e = this.#boxes.get(id);
    if (!e) throw new Error(`No box ${id}`);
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
    const reason = closed?.reason ?? 'closed (reason not recorded)';
    const p = (async () => {
      if (e.lockName) this.profiles.release(e.lockName);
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
      let s = 'b-';
      for (const b of bytes) s += ID_ALPHABET[b % 36];
      if (!this.#boxes.has(s)) return s;
    }
  }
}
