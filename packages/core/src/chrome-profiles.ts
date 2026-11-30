import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { sanitize } from './profiles.js';

/**
 * Your everyday Chrome profiles, imported as copies. Chrome 136+ refuses remote debugging on its default user-data-dir,
 * so a can never points at the real `User Data` folder. An import is a full user-data-dir under
 * `<dataDir>/chrome/<key>/`: `Local State` (kept so the cookie keys still decrypt) and the chosen profile folder,
 * renamed to `Default`. The real folder is only read.
 */

/** Files a copy cannot take while Chrome runs (exclusive SQLite locks); these are reported as skipped. */
const LOCKED_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const COPY_CONCURRENCY = 24;
const IMPORT_FILE = 'import.json';

/** Top-level names in a profile folder that are never copied (caches, crash data, privacy-sensitive stores). */
const SKIP_TOP_NAMES = new Set([
  'Cache',
  'Code Cache',
  'GPUCache',
  'DawnCache',
  'GrShaderCache',
  'ShaderCache',
  'File System',
  'blob_storage',
  'Crashpad',
  'component_crx_cache',
  'Snapshots',
]);
/**
 * Top-level name prefixes: saved passwords, autofill and payment data, Google's auto-updated caches, and open-tab
 * session restore data (Sessions, Sessions_Encrypted: optional, and Chrome holds them locked).
 */
const SKIP_TOP_PREFIXES = [
  'Login Data',
  'Web Data',
  'Account Web Data',
  'Safe Browsing',
  'optimization_guide',
  'Sessions',
];
/** Nested cache folder that is skipped (the rest of Service Worker is kept). */
const SKIP_NESTED = ['Service Worker/CacheStorage'];
/** Lock markers Chrome recreates; never copied. */
const SKIP_BASENAMES = new Set(['LOCK', 'lockfile']);

export interface ChromeProfileInfo {
  /** Chrome's profile directory name in User Data: 'Default', 'Profile 1', ... */
  dir: string;
  /** Display name from Chrome's Local State. */
  name: string;
  /** Account email from Chrome's Local State, or null when the profile is not signed in. */
  email: string | null;
  imported: boolean;
  importedAt: string | null;
  sizeBytes: number | null;
  /** Files that could not be copied because Chrome held them (e.g. Network/Cookies while Chrome runs). */
  skipped: string[];
  /** True while an open can runs this import. */
  inUse: boolean;
}

export interface ChromeProfileList {
  /** False when no Chrome User Data folder was found on this machine. */
  available: boolean;
  profiles: ChromeProfileInfo[];
}

/** Contents of `import.json` inside an import folder. */
interface ImportRecord {
  dir: string;
  name: string;
  email: string | null;
  importedAt: string;
  sizeBytes: number;
  skipped: string[];
  copyMs: number;
}

export interface ClaimedImport {
  /** Key of the import folder (`sanitize(dir)`). */
  key: string;
  /** The import's user-data-dir. */
  root: string;
  /** True when this claim may run in `root` itself (changes persist into the import). False: use a clone. */
  primary: boolean;
}

/** Chrome's User Data folder for this platform. */
export function chromeUserDataDir(): string {
  if (process.platform === 'win32') {
    return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Google', 'Chrome', 'User Data');
  }
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Google', 'Chrome');
  return join(homedir(), '.config', 'google-chrome');
}

/** True when a path inside a profile folder (forward slashes, relative) must not be copied. */
function skipEntry(rel: string, name: string, isDir: boolean): boolean {
  if (SKIP_BASENAMES.has(name)) return true;
  if (!rel.includes('/')) {
    if (SKIP_TOP_NAMES.has(name)) return true;
    if (SKIP_TOP_PREFIXES.some((p) => name.startsWith(p))) return true;
  }
  if (!isDir && name.endsWith('.log')) return true;
  if (isDir && SKIP_NESTED.includes(rel)) return true;
  return false;
}

interface CopyResult {
  bytes: number;
  skipped: string[];
}

/**
 * Copy a directory tree with bounded parallelism. Entries for which `skip` returns true are left out. Files Chrome
 * holds open (EBUSY, EPERM, EACCES) are not copied and are returned in `skipped`, relative to `src`. Files that
 * vanish during the copy are ignored.
 */
async function copyTree(
  src: string,
  dst: string,
  skip: (rel: string, name: string, isDir: boolean) => boolean,
): Promise<CopyResult> {
  const files: string[] = [];
  const skipped: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(rel ? join(src, rel) : src, { withFileTypes: true });
    } catch (err) {
      // A folder Chrome holds open is skipped as a whole, and one it deleted meanwhile is ignored. The root must read.
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (!rel) throw err;
      if (code === 'ENOENT') return;
      if (!LOCKED_CODES.has(code)) throw err;
      skipped.push(rel);
      return;
    }
    await mkdir(rel ? join(dst, rel) : dst, { recursive: true });
    await Promise.all(
      entries.map(async (e) => {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (skip(r, e.name, e.isDirectory())) return;
        if (e.isDirectory()) await walk(r);
        else if (e.isFile()) files.push(r);
      }),
    );
  };
  await walk('');

  let bytes = 0;
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < files.length) {
      const r = files[next++];
      try {
        const from = join(src, r);
        const size = (await stat(from)).size;
        await copyFile(from, join(dst, r));
        bytes += size;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? '';
        if (LOCKED_CODES.has(code)) skipped.push(r);
        else if (code !== 'ENOENT') throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: COPY_CONCURRENCY }, worker));
  return { bytes, skipped: skipped.sort() };
}

/**
 * Copy rules for a clone of an import. Lock markers, Chrome's singleton files and the transient Temp folders are left
 * out. The cookie database is left out too: a clone is only made while the import's own can holds it locked, so the
 * clone gets the cookies over CDP instead (see BoxManager.create).
 */
export function cloneSkip(rel: string, name: string, isDir: boolean): boolean {
  if (SKIP_BASENAMES.has(name) || name.startsWith('Singleton')) return true;
  if (isDir && name === 'Temp') return true;
  if (rel === 'Default/Network' && name.startsWith('Cookies')) return true;
  return false;
}

/** Keys currently in use and the imports' folder. One instance is owned by the BoxManager. */
export class ChromeProfiles {
  /** `<dataDir>/chrome`. */
  readonly dir: string;
  readonly userDataRoot: string;
  readonly #inUse = new Set<string>();
  readonly #busy = new Set<string>();

  constructor(dataDir: string, userDataRoot: string = chromeUserDataDir()) {
    this.dir = join(dataDir, 'chrome');
    this.userDataRoot = userDataRoot;
  }

  /** Root folder of the import for a Chrome profile directory name. */
  rootFor(dir: string): string {
    return join(this.dir, sanitize(dir));
  }

  /** Chrome's profiles (from Local State) merged with imports whose Chrome profile is gone. */
  async list(): Promise<ChromeProfileList> {
    const local = await this.#readLocalState();
    const available = local !== null;
    const infoCache: Record<string, any> = local?.profile?.info_cache ?? {};
    const imports = await this.#imports();
    const byKey = new Map<string, ChromeProfileInfo>();

    for (const [dir, entry] of Object.entries(infoCache)) {
      const key = sanitize(dir);
      byKey.set(key, this.#describe(dir, nameOf(entry, dir), emailOf(entry), key, imports.get(key) ?? null));
    }
    // Imports whose Chrome profile has since been removed still show, so they can be refreshed or removed.
    for (const [key, rec] of imports) {
      if (!byKey.has(key)) byKey.set(key, this.#describe(rec.dir, rec.name, rec.email, key, rec));
    }
    const profiles = [...byKey.values()].sort((a, b) => a.dir.localeCompare(b.dir));
    return { available, profiles };
  }

  /**
   * Copy a Chrome profile into `<dataDir>/chrome/<key>/`, replacing an earlier import in one swap. Refused while an
   * open can uses the import. Returns the new entry.
   */
  async importProfile(dir: string): Promise<ChromeProfileInfo> {
    const key = sanitize(dir);
    if (this.#inUse.has(key)) throw new Error(`Chrome profile "${dir}" is in use by an open can; close the can first`);
    if (this.#busy.has(key)) throw new Error(`Chrome profile "${dir}" is already being imported`);
    const local = await this.#readLocalState();
    if (!local) throw new Error('Chrome is not installed here: no User Data folder found');
    const entry = local.profile?.info_cache?.[dir];
    const src = join(this.userDataRoot, dir);
    if (!entry || !existsSync(src)) throw new Error(`No Chrome profile "${dir}"`);

    this.#busy.add(key);
    const started = performance.now();
    const root = this.rootFor(dir);
    const token = `${process.pid}-${Date.now().toString(36)}`;
    const tmp = `${root}.tmp-${token}`;
    const old = `${root}.old-${token}`;
    try {
      await mkdir(this.dir, { recursive: true });
      await rm(tmp, { recursive: true, force: true });
      // Chrome opens the profile named "Default" in its own root, so the copy is renamed to that.
      const copied = await copyTree(src, join(tmp, 'Default'), skipEntry);

      // Local State keeps the cookie encryption keys. Only the profile list is trimmed to the one copied profile.
      const state = structuredClone(local);
      state.profile = { ...state.profile, last_used: 'Default', profiles_order: ['Default'], info_cache: { Default: entry } };
      if (Array.isArray(state.profile.last_active_profiles)) state.profile.last_active_profiles = ['Default'];
      await writeFile(join(tmp, 'Local State'), JSON.stringify(state));

      const record: ImportRecord = {
        dir,
        name: nameOf(entry, dir),
        email: emailOf(entry),
        importedAt: new Date().toISOString(),
        sizeBytes: copied.bytes,
        skipped: copied.skipped,
        copyMs: Math.round(performance.now() - started),
      };
      await writeFile(join(tmp, IMPORT_FILE), JSON.stringify(record, null, 2));

      if (existsSync(root)) await rename(root, old);
      await rename(tmp, root);
      void rm(old, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
      return this.#describe(dir, record.name, record.email, key, record);
    } catch (err) {
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
      throw err;
    } finally {
      this.#busy.delete(key);
    }
  }

  /** Delete an import. Refused while an open can uses it. */
  async remove(dir: string): Promise<void> {
    const key = sanitize(dir);
    if (this.#inUse.has(key)) throw new Error(`Chrome profile "${dir}" is in use by an open can; close the can first`);
    if (this.#busy.has(key)) throw new Error(`Chrome profile "${dir}" is being imported`);
    await rm(this.rootFor(dir), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  /**
   * Claim an import for a can. The first claim gets the import itself (`primary`); further claims while it is in use
   * get `primary: false` and the caller clones it. Throws when the profile was never imported.
   */
  claim(dir: string): ClaimedImport {
    const key = sanitize(dir);
    const root = this.rootFor(dir);
    if (!existsSync(join(root, IMPORT_FILE))) {
      throw new Error(`Chrome profile "${dir}" is not imported yet; import it in Settings or with chrome_profiles_list`);
    }
    const primary = !this.#inUse.has(key);
    if (primary) this.#inUse.add(key);
    return { key, root, primary };
  }

  release(key: string, primary: boolean): void {
    if (primary) this.#inUse.delete(key);
  }

  /** Copy an import into a fresh folder for a parallel can (see cloneSkip). */
  async cloneInto(root: string, dst: string): Promise<void> {
    await copyTree(root, dst, cloneSkip);
  }

  /** Whether an import exists for this Chrome profile directory. */
  isImported(dir: string): boolean {
    return existsSync(join(this.rootFor(dir), IMPORT_FILE));
  }

  #describe(
    dir: string,
    name: string,
    email: string | null,
    key: string,
    rec: ImportRecord | null,
  ): ChromeProfileInfo {
    return {
      dir,
      name,
      email,
      imported: rec !== null,
      importedAt: rec?.importedAt ?? null,
      sizeBytes: rec?.sizeBytes ?? null,
      skipped: rec?.skipped ?? [],
      inUse: this.#inUse.has(key),
    };
  }

  async #readLocalState(): Promise<any | null> {
    try {
      return JSON.parse(await readFile(join(this.userDataRoot, 'Local State'), 'utf8'));
    } catch {
      return null;
    }
  }

  /** Imports on disk, keyed by folder name. */
  async #imports(): Promise<Map<string, ImportRecord>> {
    const out = new Map<string, ImportRecord>();
    let entries;
    try {
      entries = await readdir(this.dir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      try {
        out.set(e.name, JSON.parse(await readFile(join(this.dir, e.name, IMPORT_FILE), 'utf8')) as ImportRecord);
      } catch {
        // not an import folder
      }
    }
    return out;
  }
}

function nameOf(entry: any, dir: string): string {
  const n = typeof entry?.name === 'string' ? entry.name.trim() : '';
  return n || dir;
}

function emailOf(entry: any): string | null {
  for (const v of [entry?.user_name, entry?.gaia_name]) {
    if (typeof v === 'string' && v.includes('@')) return v;
  }
  return null;
}
