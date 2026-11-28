import { accessSync, constants, existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';

const LINUX_NAMES = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'];

function isFile(p: string): boolean {
  return existsSync(p);
}

function findOnPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return undefined;
}

/**
 * Locate a Chrome-family executable. Order: SAMEN_CHROME_PATH, then Chrome, Edge, Chromium
 * at the standard install locations for the current platform (Linux: names on PATH).
 */
export function findChrome(): string {
  const tried: string[] = [];

  const envPath = process.env.SAMEN_CHROME_PATH;
  if (envPath) {
    if (isFile(envPath)) return envPath;
    tried.push(`SAMEN_CHROME_PATH=${envPath} (not found)`);
  }

  if (process.platform === 'win32') {
    const roots = [
      process.env.PROGRAMFILES ?? 'C:\\Program Files',
      process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)',
      process.env.LOCALAPPDATA ?? '',
    ].filter((r) => r.length > 0);
    const candidates = [
      ...roots.map((r) => join(r, 'Google', 'Chrome', 'Application', 'chrome.exe')),
      ...roots.map((r) => join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe')),
      ...roots.map((r) => join(r, 'Chromium', 'Application', 'chrome.exe')),
    ];
    for (const c of candidates) {
      if (isFile(c)) return c;
      tried.push(c);
    }
  } else if (process.platform === 'darwin') {
    const candidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
    for (const c of candidates) {
      if (isFile(c)) return c;
      tried.push(c);
    }
  } else {
    for (const name of LINUX_NAMES) {
      const found = findOnPath(name);
      if (found) return found;
      tried.push(`${name} (not on PATH)`);
    }
  }

  throw new Error(
    [
      'Could not find a Chrome, Edge or Chromium executable. Tried:',
      ...tried.map((t) => `  - ${t}`),
      'Install Chrome or set SAMEN_CHROME_PATH to the browser executable.',
    ].join('\n'),
  );
}
