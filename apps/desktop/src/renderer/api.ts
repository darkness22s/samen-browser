import { createMockApi } from './mock';
import type { ActionLogEntry, ActionResult, App, Box, ChromeProfile, ChromeProfileList, CredentialInput, CredentialRedacted, DaemonInfo, McpConfig, ProfileInfo, SamenApi, SamenEvent, Settings } from './shared';

export * from './shared';

declare global {
  interface Window {
    samen?: SamenApi;
    __samenDebug?: {
      open(view: 'settings' | 'settings-bottom' | 'focus' | 'hover' | 'empty' | 'install' | 'appmenu'): void;
      hover(index: number | null): void;
    };
  }
}

/** Real bridge when preload exposed it; the in-memory mock only with ?mock=1. */
export function resolveApi(): { api: SamenApi; mock: boolean } {
  const forceMock = new URLSearchParams(location.search).get('mock') === '1';
  if (forceMock) return { api: createMockApi(), mock: true };
  if (window.samen) return { api: window.samen, mock: false };
  // Opened in a plain browser over http (design checks, previews): show the demo data.
  if (location.protocol === 'http:' || location.protocol === 'https:') return { api: createMockApi(), mock: true };
  return { api: unavailableApi(), mock: false };
}

/** Used when the preload bridge is missing: every call fails with one clear message. */
function unavailableApi(): SamenApi {
  const fail = (): Promise<never> => Promise.reject(new Error('The Samen bridge is not available in this window.'));
  const api: SamenApi = {
    listBoxes: fail as () => Promise<Box[]>,
    createBox: fail as (o: { name?: string; profile?: string; chromeProfile?: string }) => Promise<Box>,
    closeBox: fail as (id: string) => Promise<void>,
    action: fail as (id: string, action: string, args?: Record<string, unknown>) => Promise<ActionResult>,
    input: () => {},
    listApps: fail as () => Promise<App[]>,
    installApp: fail as (url: string) => Promise<App>,
    updateApp: fail as (id: string, p: { name?: string; persist?: boolean }) => Promise<App>,
    removeApp: fail as (id: string) => Promise<void>,
    launchApp: fail as (id: string) => Promise<Box>,
    openAppInCan: fail as (canId: string, appId: string) => Promise<Box>,
    exitAppMode: fail as (canId: string) => Promise<Box>,
    getAppIcon: fail as (id: string) => Promise<string | null>,
    getSettings: fail as () => Promise<Settings>,
    updateSettings: fail as (p: Partial<Settings>) => Promise<Settings>,
    listCredentials: fail as () => Promise<CredentialRedacted[]>,
    addCredential: fail as (c: CredentialInput) => Promise<CredentialRedacted>,
    updateCredential: fail as (id: string, c: Partial<CredentialInput>) => Promise<CredentialRedacted>,
    deleteCredential: fail as (id: string) => Promise<void>,
    listProfiles: fail as () => Promise<ProfileInfo[]>,
    deleteProfile: fail as (name: string) => Promise<void>,
    listChromeProfiles: fail as () => Promise<ChromeProfileList>,
    importChromeProfile: fail as (dir: string) => Promise<ChromeProfile>,
    removeChromeProfile: fail as (dir: string) => Promise<void>,
    subscribeFrames: () => {},
    unsubscribeFrames: () => {},
    onEvent: (_cb: (e: SamenEvent) => void) => () => {},
    getMcpConfig: fail as () => Promise<McpConfig>,
    daemonInfo: (() => Promise.resolve({ connected: false } as DaemonInfo)) as () => Promise<DaemonInfo>,
    getLogs: fail as (id: string) => Promise<ActionLogEntry[]>,
    setTitleBarTheme: () => {},
  };
  return api;
}

// ---- frames -----------------------------------------------------------------
// Each live <img> registers for its box. A box's screencast is subscribed while
// at least one owner (a visible grid card, or the focus view) retains it.

const targets = new Map<string, Set<HTMLImageElement>>();
const owners = new Map<string, Set<string>>();
// Latest frame per box. The daemon sends a still only when a box's first viewer subscribes and
// otherwise only when the page repaints, so a view opened later would stay blank on a static page.
const lastFrame = new Map<string, string>();
let frameApi: SamenApi | null = null;

export function bindFrameApi(api: SamenApi): void {
  frameApi = api;
}

export function attachFrameTarget(boxId: string, img: HTMLImageElement): () => void {
  let set = targets.get(boxId);
  if (!set) {
    set = new Set();
    targets.set(boxId, set);
  }
  set.add(img);
  const last = lastFrame.get(boxId);
  if (last) img.src = `data:image/jpeg;base64,${last}`;
  return () => {
    const s = targets.get(boxId);
    if (!s) return;
    s.delete(img);
    if (s.size === 0) targets.delete(boxId);
  };
}

export function deliverFrame(boxId: string, data: string): void {
  lastFrame.set(boxId, data);
  const set = targets.get(boxId);
  if (!set) return;
  for (const img of set) img.src = `data:image/jpeg;base64,${data}`;
}

/** Drop the cached frame of a closed box. */
export function forgetFrame(boxId: string): void {
  lastFrame.delete(boxId);
}

export function retainFrames(boxId: string, owner: string): () => void {
  let set = owners.get(boxId);
  const first = !set || set.size === 0;
  if (!set) {
    set = new Set();
    owners.set(boxId, set);
  }
  set.add(owner);
  if (first) frameApi?.subscribeFrames(boxId);
  return () => {
    const s = owners.get(boxId);
    if (!s || !s.has(owner)) return;
    s.delete(owner);
    if (s.size === 0) {
      owners.delete(boxId);
      frameApi?.unsubscribeFrames(boxId);
    }
  };
}
