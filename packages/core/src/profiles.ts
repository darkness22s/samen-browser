import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface ProfileInfo {
  name: string;
  sizeBytes: number;
  updatedAt: string;
  inUse: boolean;
}

/** Normalize a profile name to `[a-z0-9._-]`, max 64 chars. Throws if nothing usable is left. */
export function sanitize(name: string): string {
  const s = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^\.+/, '')
    .slice(0, 64);
  if (!s) throw new Error(`Invalid profile name: "${name}"`);
  return s;
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) total += await dirSize(p);
    else if (e.isFile()) total += (await stat(p).catch(() => null))?.size ?? 0;
  }
  return total;
}

/** Persistent browser profiles under `<dataDir>/profiles`, plus temp dirs for ephemeral boxes. */
export class ProfileStore {
  readonly dir: string;
  readonly #locks = new Set<string>();

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'profiles');
  }

  profilePath(name: string): string {
    return join(this.dir, sanitize(name));
  }

  async list(): Promise<ProfileInfo[]> {
    let entries;
    try {
      entries = await readdir(this.dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const out: ProfileInfo[] = [];
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const p = join(this.dir, e.name);
      const st = await stat(p);
      out.push({
        name: e.name,
        sizeBytes: await dirSize(p),
        updatedAt: st.mtime.toISOString(),
        inUse: this.#locks.has(e.name),
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Delete a saved profile. Refused while an open box uses it. */
  async remove(name: string): Promise<void> {
    const key = sanitize(name);
    if (this.#locks.has(key)) throw new Error(`Profile "${key}" is in use by an open box`);
    await rm(join(this.dir, key), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  /** Lock a profile for one open box. Throws if another open box holds it. Returns the sanitized name. */
  acquire(name: string): string {
    const key = sanitize(name);
    if (this.#locks.has(key)) throw new Error(`Profile "${key}" is already used by another open box`);
    this.#locks.add(key);
    return key;
  }

  release(name: string): void {
    this.#locks.delete(sanitize(name));
  }

  /** Ensure the profile directory exists and return its path. */
  async ensureDir(name: string): Promise<string> {
    const p = this.profilePath(name);
    await mkdir(p, { recursive: true });
    return p;
  }

  /** Fresh temp directory for an ephemeral box (`samen-box-*` under os.tmpdir()). */
  async tempDir(): Promise<string> {
    return mkdtemp(join(tmpdir(), 'samen-box-'));
  }

  async removeDir(dir: string): Promise<void> {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
