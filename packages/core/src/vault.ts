import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ALGO = 'aes-256-gcm';
const IV_LEN = 12;
const TAG_LEN = 16;

export interface Credential {
  id: string;
  site: string;
  label: string;
  username: string;
  password: string;
  loginUrl: string | null;
  usernameSelector: string | null;
  passwordSelector: string | null;
  submitSelector: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Shape returned by every public vault API. Never contains the password. */
export interface Redacted {
  id: string;
  site: string;
  label: string;
  username: string;
  loginUrl: string | null;
  hasPassword: boolean;
}

export interface CredentialInput {
  site: string;
  username: string;
  password: string;
  label?: string;
  loginUrl?: string | null;
  usernameSelector?: string | null;
  passwordSelector?: string | null;
  submitSelector?: string | null;
}

export type CredentialPatch = Partial<CredentialInput>;

/** Normalize a site or host: lowercase, no scheme, userinfo, path, port, trailing dot or leading `www.`. */
export function normalizeSite(input: string): string {
  let s = input.trim().toLowerCase();
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  s = s.replace(/[/?#].*$/, '');
  s = s.replace(/^.*@/, '');
  s = s.replace(/:\d+$/, '');
  s = s.replace(/\.$/, '');
  s = s.replace(/^www\./, '');
  if (!s || /\s/.test(s)) throw new Error(`Invalid site: "${input}"`);
  return s;
}

function redact(e: Credential): Redacted {
  return {
    id: e.id,
    site: e.site,
    label: e.label,
    username: e.username,
    loginUrl: e.loginUrl,
    hasPassword: e.password.length > 0,
  };
}

/**
 * AES-256-GCM encrypted credential store. File `credentials.enc` = iv(12) | tag(16) | ciphertext of the
 * JSON array. Key: 32 random bytes in `vault.key` (mode 0o600), created on first use.
 */
export class CredentialVault {
  readonly #keyPath: string;
  readonly #filePath: string;
  #key: Buffer | null = null;
  #entries: Credential[] | null = null;

  constructor(dataDir: string) {
    this.#keyPath = join(dataDir, 'vault.key');
    this.#filePath = join(dataDir, 'credentials.enc');
  }

  list(): Redacted[] {
    return this.#load().map(redact);
  }

  get(id: string): Redacted {
    return redact(this.#find(id));
  }

  add(input: CredentialInput): Redacted {
    if (!input.password) throw new Error('A password is required');
    if (!input.username) throw new Error('A username is required');
    const now = new Date().toISOString();
    const site = normalizeSite(input.site);
    const entry: Credential = {
      id: `cred_${randomBytes(6).toString('hex')}`,
      site,
      label: input.label?.trim() || site,
      username: input.username,
      password: input.password,
      loginUrl: input.loginUrl || null,
      usernameSelector: input.usernameSelector || null,
      passwordSelector: input.passwordSelector || null,
      submitSelector: input.submitSelector || null,
      createdAt: now,
      updatedAt: now,
    };
    const entries = [...this.#load(), entry];
    this.#save(entries);
    return redact(entry);
  }

  /** Patch an entry. An omitted or empty password keeps the existing one. */
  update(id: string, patch: CredentialPatch): Redacted {
    const entries = [...this.#load()];
    const idx = entries.findIndex((e) => e.id === id);
    if (idx < 0) throw new Error(`No credential with id ${id}`);
    const old = entries[idx];
    const next: Credential = {
      ...old,
      site: patch.site !== undefined ? normalizeSite(patch.site) : old.site,
      label: patch.label !== undefined ? patch.label.trim() || old.site : old.label,
      username: patch.username ? patch.username : old.username,
      password: patch.password ? patch.password : old.password,
      loginUrl: patch.loginUrl !== undefined ? patch.loginUrl || null : old.loginUrl,
      usernameSelector: patch.usernameSelector !== undefined ? patch.usernameSelector || null : old.usernameSelector,
      passwordSelector: patch.passwordSelector !== undefined ? patch.passwordSelector || null : old.passwordSelector,
      submitSelector: patch.submitSelector !== undefined ? patch.submitSelector || null : old.submitSelector,
      updatedAt: new Date().toISOString(),
    };
    entries[idx] = next;
    this.#save(entries);
    return redact(next);
  }

  remove(id: string): void {
    const entries = this.#load();
    const next = entries.filter((e) => e.id !== id);
    if (next.length === entries.length) throw new Error(`No credential with id ${id}`);
    this.#save(next);
  }

  /** Internal: most specific credential whose site equals the host or is a parent domain of it. */
  matchForHost(host: string): Credential | null {
    const h = normalizeSite(host);
    let best: Credential | null = null;
    for (const e of this.#load()) {
      if ((h === e.site || h.endsWith('.' + e.site)) && (!best || e.site.length > best.site.length)) best = e;
    }
    return best ? { ...best } : null;
  }

  /** Internal: full credential including the password. Never expose through a public API. */
  getSecret(id: string): Credential {
    return { ...this.#find(id) };
  }

  #find(id: string): Credential {
    const e = this.#load().find((c) => c.id === id);
    if (!e) throw new Error(`No credential with id ${id}`);
    return e;
  }

  #getKey(): Buffer {
    if (this.#key) return this.#key;
    if (!existsSync(this.#keyPath)) {
      writeFileSync(this.#keyPath, randomBytes(32), { mode: 0o600 });
      try {
        chmodSync(this.#keyPath, 0o600);
      } catch {
        // best effort where POSIX modes do not apply
      }
    }
    const key = readFileSync(this.#keyPath);
    if (key.length !== 32) throw new Error('vault.key is corrupt (expected 32 bytes)');
    this.#key = key;
    return key;
  }

  #load(): Credential[] {
    if (this.#entries) return this.#entries;
    if (!existsSync(this.#filePath)) {
      this.#entries = [];
      return this.#entries;
    }
    const buf = readFileSync(this.#filePath);
    if (buf.length < IV_LEN + TAG_LEN) throw new Error('credentials.enc is corrupt');
    const decipher = createDecipheriv(ALGO, this.#getKey(), buf.subarray(0, IV_LEN));
    decipher.setAuthTag(buf.subarray(IV_LEN, IV_LEN + TAG_LEN));
    const plain = Buffer.concat([decipher.update(buf.subarray(IV_LEN + TAG_LEN)), decipher.final()]);
    this.#entries = JSON.parse(plain.toString('utf8')) as Credential[];
    return this.#entries;
  }

  #save(entries: Credential[]): void {
    const iv = randomBytes(IV_LEN);
    const cipher = createCipheriv(ALGO, this.#getKey(), iv);
    const ct = Buffer.concat([cipher.update(JSON.stringify(entries), 'utf8'), cipher.final()]);
    const tmp = `${this.#filePath}.tmp`;
    writeFileSync(tmp, Buffer.concat([iv, cipher.getAuthTag(), ct]));
    renameSync(tmp, this.#filePath);
    this.#entries = entries;
  }
}
