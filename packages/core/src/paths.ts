import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Samen data directory: env SAMEN_HOME, else the per-platform application data location. Created if missing. */
export function getDataDir(): string {
  const fromEnv = process.env.SAMEN_HOME;
  let dir: string;
  if (fromEnv && fromEnv.trim()) {
    dir = fromEnv;
  } else if (process.platform === 'win32') {
    dir = join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'Samen');
  } else if (process.platform === 'darwin') {
    dir = join(homedir(), 'Library', 'Application Support', 'Samen');
  } else {
    dir = join(homedir(), '.config', 'samen');
  }
  mkdirSync(dir, { recursive: true });
  return dir;
}
