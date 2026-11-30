import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BoxInfo } from './box.js';
import type { BoxManager } from './manager.js';

/**
 * An installed app: a web page (usually a PWA) that Samen boots in a can with its own profile.
 * Public shape, as sent to the desktop app and the MCP server.
 */
export interface AppInfo {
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
  /** The dedicated can this app was launched into (its own profile), or null. */
  runningCanId: string | null;
  /** Every can running this app: the dedicated can and any can switched into app mode. */
  openCanIds: string[];
}

export interface AppUpdatePatch {
  name?: string;
  persist?: boolean;
}

/** Stored form of an app: AppInfo without the live can ids, plus the icon file extension. */
interface AppRecord extends Omit<AppInfo, 'runningCanId' | 'openCanIds'> {
  iconExt: string | null;
}

/** Display mode an app's cans run in: the manifest display when standalone, fullscreen or minimal-ui, else standalone. */
export function appDisplayMode(display: string): string {
  return ['standalone', 'fullscreen', 'minimal-ui'].includes(display) ? display : 'standalone';
}

const APPS_FILE = 'apps.json';
const APP_ID_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';
const FETCH_TIMEOUT_MS = 10_000;
const MAX_PAGE_BYTES = 5 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_ICON_BYTES = 2 * 1024 * 1024;
/** Icon downloads tried per install before giving up. */
const MAX_ICON_TRIES = 4;
const DISPLAY_MODES = new Set(['fullscreen', 'standalone', 'minimal-ui', 'browser']);
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  ico: 'image/x-icon',
};

const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
};

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, e: string) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : whole;
    }
    return NAMED_ENTITIES[e.toLowerCase()] ?? whole;
  });
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/**
 * Parse an http(s) URL. Without a base, a bare host ("squoosh.app") is taken as https. With a base, the input is
 * resolved against it. Every other scheme is rejected.
 */
function parseHttpUrl(input: string, base?: string): URL {
  const raw = input.trim();
  if (!raw) throw new Error('Invalid URL: empty');
  let u: URL;
  try {
    if (base !== undefined) u = new URL(raw, base);
    else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) u = new URL(raw);
    else if (/^(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(raw)) u = new URL(`http://${raw}`);
    else u = new URL(`https://${raw}`);
  } catch {
    throw new Error(`Invalid URL: ${input}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`Only http and https URLs can be installed (got ${u.protocol})`);
  }
  return u;
}

/** GET a URL with a desktop user agent, following redirects, with a timeout and a size cap. */
async function download(
  url: string,
  maxBytes: number,
  accept: string,
): Promise<{ finalUrl: string; contentType: string; body: Buffer }> {
  const res = await fetch(url, {
    redirect: 'follow',
    headers: { 'user-agent': USER_AGENT, accept, 'accept-language': 'en-US,en;q=0.9' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`${url} is larger than ${maxBytes} bytes`);
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length > maxBytes) throw new Error(`${url} is larger than ${maxBytes} bytes`);
  return { finalUrl: res.url || url, contentType: res.headers.get('content-type') ?? '', body };
}

function parseAttrs(tag: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  const body = tag.replace(/^<\s*[a-zA-Z0-9]+/, '').replace(/\/?>\s*$/, '');
  const re = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    const key = m[1].toLowerCase();
    if (out[key] === undefined) out[key] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return out;
}

interface PageLink {
  href: string;
  rel: string[];
  sizes: string;
  type: string;
}

interface PageHead {
  base: URL;
  title: string | null;
  themeColor: string | null;
  manifestHref: string | null;
  links: PageLink[];
}

/** Pull the bits we need out of the page's <head>: base, title, theme color, manifest link and icon links. */
function parsePageHead(html: string, pageUrl: URL): PageHead {
  const baseTag = /<base\b[^>]*>/i.exec(html);
  let base = pageUrl;
  if (baseTag) {
    const href = parseAttrs(baseTag[0]).href;
    if (href) {
      try {
        base = new URL(href, pageUrl);
      } catch {
        base = pageUrl;
      }
    }
  }
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  const title = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() || null : null;

  let themeColor: string | null = null;
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const a = parseAttrs(tag);
    if (a.name?.toLowerCase() === 'theme-color' && a.content?.trim()) {
      themeColor = a.content.trim();
      break;
    }
  }

  let manifestHref: string | null = null;
  const links: PageLink[] = [];
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    const a = parseAttrs(tag);
    const rel = (a.rel ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!a.href) continue;
    if (rel.includes('manifest') && manifestHref === null) {
      manifestHref = a.href;
    } else if (rel.includes('icon') || rel.includes('apple-touch-icon') || rel.includes('apple-touch-icon-precomposed')) {
      links.push({ href: a.href, rel, sizes: a.sizes ?? '', type: a.type ?? '' });
    }
  }
  return { base, title, themeColor, manifestHref, links };
}

/** Image format from a MIME type or a file extension. Undefined when unknown. */
function formatOf(type: string, src: string): string | undefined {
  const t = type.toLowerCase();
  if (t) {
    if (!t.startsWith('image/')) return undefined;
    return EXT_BY_MIME[t] ?? (t.includes('png') ? 'png' : t.includes('webp') ? 'webp' : t.includes('svg') ? 'svg' : undefined);
  }
  const m = /\.(png|webp|svg|jpe?g|gif|ico)(?:$|[?#])/i.exec(src);
  if (!m) return undefined;
  const ext = m[1].toLowerCase();
  return ext === 'jpeg' ? 'jpg' : ext;
}

/** Largest dimension listed in a sizes attribute ("192x192 512x512"); "any" (vector) counts as 512. */
function sizeOf(sizes: string): number {
  let best = 0;
  for (const token of sizes.toLowerCase().split(/\s+/)) {
    if (token === 'any') best = Math.max(best, 512);
    const m = /^(\d+)x(\d+)$/.exec(token);
    if (m) best = Math.max(best, Number(m[1]), Number(m[2]));
  }
  return best;
}

interface IconCandidate {
  url: string;
  score: number;
}

/**
 * Order icon candidates, best first. Score: source (manifest, then page links, then /favicon.ico), then purpose
 * (any or unset beats maskable-only), then size (the closest to 192 px at or above it, else the largest below),
 * then format (PNG, WebP, SVG first).
 */
function rankIcons(candidates: Array<{ url: string; source: number; purpose: string; sizes: string; type: string }>): IconCandidate[] {
  const scored: IconCandidate[] = [];
  for (const c of candidates) {
    if (c.type && !c.type.toLowerCase().startsWith('image/')) continue;
    const format = formatOf(c.type, c.url);
    const size = sizeOf(c.sizes);
    const purposeTokens = c.purpose ? c.purpose.toLowerCase().split(/\s+/) : ['any'];
    const purposeRank = purposeTokens.includes('any') ? 0 : 1;
    const sizeScore = size === 0 ? 9000 : size >= 192 ? Math.min(size - 192, 8000) : 8500 + (192 - size);
    const formatRank = format === 'png' || format === 'webp' || format === 'svg' ? 0 : format === 'ico' ? 2 : format ? 1 : 3;
    scored.push({ url: c.url, score: c.source * 1_000_000 + purposeRank * 100_000 + sizeScore * 10 + formatRank });
  }
  return scored.sort((a, b) => a.score - b.score);
}

/** Icon bytes, MIME type and file extension, or throws if the response is not a usable image. */
async function fetchIcon(url: string): Promise<{ mime: string; ext: string; body: Buffer }> {
  const got = await download(url, MAX_ICON_BYTES, 'image/png,image/webp,image/svg+xml,image/*;q=0.8,*/*;q=0.5');
  if (got.body.length === 0) throw new Error('empty icon');
  const type = got.contentType.split(';')[0].trim().toLowerCase();
  if (type.startsWith('image/')) {
    const ext = EXT_BY_MIME[type];
    if (!ext) throw new Error(`unsupported icon type ${type}`);
    return { mime: MIME_BY_EXT[ext], ext, body: got.body };
  }
  if (type === '' || type === 'application/octet-stream') {
    const m = /\.(png|webp|svg|jpe?g|gif|ico)(?:$|[?#])/i.exec(got.finalUrl);
    if (!m) throw new Error('icon has no image type');
    const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
    return { mime: MIME_BY_EXT[ext], ext, body: got.body };
  }
  throw new Error(`icon is not an image (${type})`);
}

function parseManifest(text: string): Record<string, unknown> {
  const v: unknown = JSON.parse(text.replace(/^﻿/, ''));
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('manifest is not a JSON object');
  return v as Record<string, unknown>;
}

function newAppId(taken: Set<string>): string {
  for (;;) {
    const bytes = randomBytes(4);
    let s = 'a-';
    for (const b of bytes) s += APP_ID_ALPHABET[b % 36];
    if (!taken.has(s)) return s;
  }
}

/**
 * Installed apps. Persists `<dataDir>/apps.json` and icons at `<dataDir>/apps/<id>/icon.<ext>`. Launching an app
 * creates a can through the BoxManager. Emits 'changed' after any install, update, remove or launch.
 */
export class AppStore extends EventEmitter {
  readonly #dataDir: string;
  readonly #manager: BoxManager;
  readonly #file: string;
  #apps: AppRecord[] = [];
  readonly #launching = new Map<string, Promise<BoxInfo>>();
  #lastRunningKey = '';

  constructor(dataDir: string, manager: BoxManager) {
    super();
    this.#dataDir = dataDir;
    this.#manager = manager;
    this.#file = join(dataDir, APPS_FILE);
    this.#load();
  }

  /** All apps, oldest first, with the ids of the cans running each one. */
  list(): AppInfo[] {
    return this.#apps.map((rec) => this.#info(rec));
  }

  get(id: string): AppInfo {
    return this.#info(this.#require(id));
  }

  /**
   * Install an app from a page URL. Reads the page's manifest when it has one; otherwise the page title and
   * icon links are used. Installing a start URL that is already installed returns the existing app.
   */
  async install(input: string): Promise<AppInfo> {
    const pageUrl = parseHttpUrl(input);
    pageUrl.hash = '';
    const known = this.#apps.find((a) => a.startUrl === pageUrl.href);
    if (known) return this.#info(known);

    const page = await download(pageUrl.href, MAX_PAGE_BYTES, 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5');
    const finalPage = parseHttpUrl(page.finalUrl);
    const head = parsePageHead(page.body.toString('utf8'), finalPage);

    let manifest: Record<string, unknown> | null = null;
    let manifestUrl: URL = head.base;
    if (head.manifestHref) {
      try {
        const got = await download(
          new URL(head.manifestHref, head.base).href,
          MAX_MANIFEST_BYTES,
          'application/manifest+json,application/json;q=0.9,*/*;q=0.5',
        );
        manifest = parseManifest(got.body.toString('utf8'));
        manifestUrl = parseHttpUrl(got.finalUrl);
      } catch {
        // Unreadable manifest: install the page itself, as for a site without one.
        manifest = null;
      }
    }

    const startUrl = manifest && str(manifest.start_url)
      ? parseHttpUrl(String(manifest.start_url), manifestUrl.href).href
      : finalPage.href;
    const scope = manifest && str(manifest.scope)
      ? parseHttpUrl(String(manifest.scope), manifestUrl.href).href
      : new URL('.', startUrl).href;

    const again = this.#apps.find((a) => a.startUrl === startUrl);
    if (again) return this.#info(again);

    const name = (
      (manifest && (str(manifest.name) ?? str(manifest.short_name))) ||
      head.title ||
      finalPage.hostname
    ).slice(0, 80);
    const shortName = ((manifest && str(manifest.short_name)) || name).slice(0, 40);
    const display = manifest && str(manifest.display) && DISPLAY_MODES.has(str(manifest.display) as string)
      ? (str(manifest.display) as string)
      : 'browser';
    const themeColor = manifest ? str(manifest.theme_color) : head.themeColor;
    const backgroundColor = manifest ? str(manifest.background_color) : null;

    const candidates: Array<{ url: string; source: number; purpose: string; sizes: string; type: string }> = [];
    if (manifest && Array.isArray(manifest.icons)) {
      for (const icon of manifest.icons as unknown[]) {
        if (!icon || typeof icon !== 'object') continue;
        const i = icon as Record<string, unknown>;
        const src = str(i.src);
        if (!src) continue;
        let url: string;
        try {
          url = new URL(src, manifestUrl.href).href;
        } catch {
          continue;
        }
        candidates.push({
          url,
          source: 0,
          purpose: str(i.purpose) ?? '',
          sizes: str(i.sizes) ?? '',
          type: str(i.type) ?? '',
        });
      }
    }
    for (const link of head.links) {
      const url = new URL(link.href, head.base).href;
      candidates.push({ url, source: 1, purpose: '', sizes: link.sizes, type: link.type });
    }
    candidates.push({ url: new URL('/favicon.ico', finalPage.origin).href, source: 2, purpose: '', sizes: '', type: '' });

    let icon: { mime: string; ext: string; body: Buffer } | null = null;
    for (const c of rankIcons(candidates).slice(0, MAX_ICON_TRIES)) {
      try {
        icon = await fetchIcon(c.url);
        break;
      } catch {
        // try the next candidate
      }
    }

    const id = newAppId(new Set(this.#apps.map((a) => a.id)));
    if (icon) {
      const dir = join(this.#dataDir, 'apps', id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `icon.${icon.ext}`), icon.body);
    }
    const rec: AppRecord = {
      id,
      name,
      shortName,
      startUrl,
      scope,
      themeColor,
      backgroundColor,
      display,
      hasIcon: icon !== null,
      persist: true,
      addedAt: new Date().toISOString(),
      lastLaunchedAt: null,
      iconExt: icon?.ext ?? null,
    };
    this.#apps.push(rec);
    this.#save();
    this.emit('changed');
    return this.#info(rec);
  }

  update(id: string, patch: AppUpdatePatch): AppInfo {
    const rec = this.#require(id);
    if (patch.name !== undefined) {
      if (typeof patch.name !== 'string' || !patch.name.trim()) throw new Error('Invalid name: must be a non-empty string');
      rec.name = patch.name.trim().slice(0, 80);
    }
    if (patch.persist !== undefined) {
      if (typeof patch.persist !== 'boolean') throw new Error('Invalid persist: must be a boolean');
      rec.persist = patch.persist;
    }
    this.#save();
    this.emit('changed');
    return this.#info(rec);
  }

  /**
   * Remove an app. Closes its dedicated can and returns every other can running it to normal browsing. Then deletes
   * its saved profile (only if it exists and no open can uses it), then its icon.
   */
  async remove(id: string): Promise<void> {
    const rec = this.#require(id);
    const { dedicated, open } = this.#manager.canIdsForApp(id);
    for (const canId of open) {
      if (canId === dedicated) await this.#manager.close(canId, 'app removed').catch(() => {});
      else await this.#manager.closeApp(canId).catch(() => {});
    }
    const profile = `app-${id}`;
    const saved = await this.#manager.profiles.list();
    if (saved.some((p) => p.name === profile && !p.inUse)) await this.#manager.profiles.remove(profile);
    rmSync(join(this.#dataDir, 'apps', rec.id), { recursive: true, force: true });
    this.#apps = this.#apps.filter((a) => a.id !== id);
    this.#save();
    this.emit('changed');
  }

  /**
   * Open the app in a new can, or return the can that already runs it. The can uses the app's own profile
   * (`app-<id>`) when `persist` is on, even if persistProfiles is off; otherwise a temp profile.
   */
  launch(id: string): Promise<BoxInfo> {
    const rec = this.#require(id);
    const dedicated = this.#manager.canIdsForApp(id).dedicated;
    if (dedicated) return Promise.resolve(this.#manager.get(dedicated));
    const pending = this.#launching.get(id);
    if (pending) return pending;
    const p = this.#launchNow(rec).finally(() => this.#launching.delete(id));
    this.#launching.set(id, p);
    return p;
  }

  /** Icon bytes as base64 with MIME type, or null when the app has no icon. Throws for an unknown app. */
  icon(id: string): { mime: string; data: string } | null {
    const rec = this.#require(id);
    if (!rec.hasIcon || !rec.iconExt) return null;
    try {
      const data = readFileSync(join(this.#dataDir, 'apps', rec.id, `icon.${rec.iconExt}`));
      return { mime: MIME_BY_EXT[rec.iconExt] ?? 'application/octet-stream', data: data.toString('base64') };
    } catch {
      return null;
    }
  }

  async #launchNow(rec: AppRecord): Promise<BoxInfo> {
    const info = await this.#manager.create({
      name: rec.name,
      appId: rec.id,
      profile: rec.persist ? `app-${rec.id}` : undefined,
      forcePersist: rec.persist,
      // An installed app runs in its own display mode, so pages match (display-mode: standalone) and skip "Install".
      displayMode: appDisplayMode(rec.display),
      dedicated: true,
    });
    const nav = await this.#manager.action(info.id, 'navigate', { url: rec.startUrl, waitUntil: 'load' });
    if (!nav.ok) {
      await this.#manager.close(info.id, 'app launch failed').catch(() => {});
      throw new Error(`Could not open ${rec.startUrl}: ${nav.error}`);
    }
    rec.lastLaunchedAt = new Date().toISOString();
    this.#save();
    this.emit('changed');
    return this.#manager.get(info.id);
  }

  /**
   * Emit 'changed' when the cans running apps change (a can opened or closed, or switched into or out of app mode).
   * The BoxManager calls this on every can event; it emits only when the running set differs from the last one.
   */
  syncRunning(): void {
    const key = this.#apps
      .map((a) => {
        const c = this.#manager.canIdsForApp(a.id);
        return `${a.id}:${c.dedicated ?? ''}:${c.open.join('+')}`;
      })
      .join('|');
    if (key === this.#lastRunningKey) return;
    this.#lastRunningKey = key;
    this.emit('changed');
  }

  #info(rec: AppRecord): AppInfo {
    const canIds = this.#manager.canIdsForApp(rec.id);
    return {
      id: rec.id,
      name: rec.name,
      shortName: rec.shortName,
      startUrl: rec.startUrl,
      scope: rec.scope,
      themeColor: rec.themeColor,
      backgroundColor: rec.backgroundColor,
      display: rec.display,
      hasIcon: rec.hasIcon,
      persist: rec.persist,
      addedAt: rec.addedAt,
      lastLaunchedAt: rec.lastLaunchedAt,
      runningCanId: canIds.dedicated,
      openCanIds: canIds.open,
    };
  }

  #require(id: string): AppRecord {
    const rec = this.#apps.find((a) => a.id === id);
    if (!rec) throw new Error(`No app ${id}`);
    return rec;
  }

  #load(): void {
    let raw: string;
    try {
      raw = readFileSync(this.#file, 'utf8');
    } catch {
      return;
    }
    try {
      const data = JSON.parse(raw) as { apps?: unknown };
      const list = Array.isArray(data.apps) ? data.apps : [];
      this.#apps = list.filter(
        (a): a is AppRecord =>
          !!a && typeof a === 'object' && typeof (a as AppRecord).id === 'string' && typeof (a as AppRecord).startUrl === 'string',
      );
    } catch {
      // Keep the unreadable file for inspection instead of overwriting it on the next save.
      renameSync(this.#file, `${this.#file}.corrupt-${Date.now()}`);
      this.#apps = [];
    }
  }

  #save(): void {
    mkdirSync(this.#dataDir, { recursive: true });
    const tmp = `${this.#file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, apps: this.#apps }, null, 2));
    renameSync(tmp, this.#file);
  }
}
