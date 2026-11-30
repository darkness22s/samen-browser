import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ScreencastSettings {
  quality: number;
  maxWidth: number;
  maxHeight: number;
  everyNthFrame: number;
}

export interface Settings {
  persistProfiles: boolean;
  headless: boolean;
  maxBoxes: number;
  screencast: ScreencastSettings;
  /**
   * Name of an imported Chrome profile ('Default', 'Profile 1', ...) that new cans start from when they are created
   * without an explicit `profile` or `chromeProfile`. Null: new cans start clean.
   */
  defaultChromeProfile: string | null;
  /**
   * Idle cans kept started in the background, so a plain can (temp profile, no app, no Chrome profile) is created
   * without waiting for Chrome to launch. 0 turns the pool off. See BoxManager.warm.
   */
  warmPool: number;
}

export const DEFAULT_SETTINGS: Settings = {
  persistProfiles: false,
  headless: true,
  maxBoxes: 12,
  defaultChromeProfile: null,
  warmPool: 2,
  // Full viewport size, so the desktop's full-screen view is sharp; frames only flow on repaints.
  screencast: { quality: 60, maxWidth: 1280, maxHeight: 800, everyNthFrame: 2 },
};

export type SettingsPatch = {
  [K in keyof Settings]?: Settings[K] extends object ? Partial<Settings[K]> : Settings[K];
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function deepMerge(base: unknown, patch: unknown): any {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch === undefined ? base : patch;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    out[key] = isPlainObject(value) && isPlainObject(out[key]) ? deepMerge(out[key], value) : value;
  }
  return out;
}

/** Loads and saves `<dataDir>/settings.json`. Emits 'change' with the new settings after each update. */
export class SettingsStore extends EventEmitter {
  readonly path: string;
  #settings: Settings;

  constructor(dataDir: string) {
    super();
    this.path = join(dataDir, 'settings.json');
    this.#settings = structuredClone(DEFAULT_SETTINGS);
    if (existsSync(this.path)) {
      try {
        this.#settings = deepMerge(DEFAULT_SETTINGS, JSON.parse(readFileSync(this.path, 'utf8')));
      } catch {
        // corrupt file: keep defaults; the next update rewrites it
      }
    }
  }

  get(): Settings {
    return structuredClone(this.#settings);
  }

  /** Deep-merge a partial patch, persist atomically, emit 'change', and return the new settings. */
  update(patch: SettingsPatch): Settings {
    const next: Settings = deepMerge(this.#settings, patch);
    this.#settings = next;
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2));
    renameSync(tmp, this.path);
    const snapshot = structuredClone(next);
    this.emit('change', snapshot);
    return snapshot;
  }
}
