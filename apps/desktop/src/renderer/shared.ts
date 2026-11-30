// Renderer <-> main contract (window.samen). Types only: erased at build time.

export type BoxStatus = 'starting' | 'idle' | 'busy' | 'error' | 'closed';

export interface LastAction {
  name: string;
  ms: number;
  at: number;
  ok: boolean;
}

export interface Box {
  id: string;
  name: string;
  profile: string | null;
  persistent: boolean;
  status: BoxStatus;
  url: string;
  title: string;
  createdAt: number;
  lastAction: LastAction | null;
  tabs?: number;
  /** The installed app this can runs, or null for a plain can. */
  appId: string | null;
  /** The imported Chrome profile (its directory name, e.g. 'Default') this can started from, or null. */
  chromeProfile?: string | null;
}

/** One of the user's Chrome profiles and whether Samen holds a copy of it. Never includes cookies or other data. */
export interface ChromeProfile {
  /** Chrome's directory name for the profile: 'Default', 'Profile 1', ... */
  dir: string;
  name: string;
  email: string | null;
  imported: boolean;
  importedAt: number | null;
  sizeBytes: number | null;
  /** Files Chrome held open, so they were not copied (e.g. 'Network/Cookies' while Chrome runs). */
  skipped: string[];
  /** True while an open can runs this copy. */
  inUse: boolean;
}

export interface ChromeProfileList {
  /** False when no Chrome profile folder was found on this machine. */
  available: boolean;
  profiles: ChromeProfile[];
}

/** An installed web app (a site opened as its own app, with its own icon and optional kept data). */
export interface App {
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
  addedAt: number;
  lastLaunchedAt: number | null;
  /** The app's own can (launched with its own profile), if any. */
  runningCanId: string | null;
  /** Every can running this app: its own can and any can switched into it. */
  openCanIds: string[];
}

/** Input sent to a can's page. Coordinates are CSS px in the can's 1280x800 viewport. */
export interface MouseInput {
  kind: 'mouse';
  type: 'mouseMoved' | 'mousePressed' | 'mouseReleased' | 'mouseWheel';
  x: number;
  y: number;
  button?: 'left' | 'right' | 'middle' | 'none';
  clickCount?: number;
  deltaX?: number;
  deltaY?: number;
  /** CDP bitmask: Alt=1, Ctrl=2, Meta=4, Shift=8. */
  modifiers?: number;
}

export interface KeyInput {
  kind: 'key';
  type: 'keyDown' | 'keyUp' | 'rawKeyDown' | 'char';
  key: string;
  code: string;
  windowsVirtualKeyCode?: number;
  text?: string;
  modifiers?: number;
}

export interface TextInput {
  kind: 'text';
  text: string;
}

export type InputArgs = MouseInput | KeyInput | TextInput;

export interface AppPatch {
  name?: string;
  persist?: boolean;
}

export interface CredentialRedacted {
  id: string;
  site: string;
  label: string;
  username: string;
  loginUrl?: string;
  hasPassword: boolean;
}

export interface CredentialInput {
  site: string;
  label: string;
  username: string;
  password?: string;
  loginUrl?: string;
  usernameSelector?: string;
  passwordSelector?: string;
  submitSelector?: string;
}

export interface Settings {
  persistProfiles: boolean;
  headless: boolean;
  maxBoxes: number;
  screencast: { quality: number; maxWidth: number; maxHeight: number; everyNthFrame: number };
  /** Imported Chrome profile that new cans start from, or null for a clean profile. */
  defaultChromeProfile?: string | null;
}

export interface ProfileInfo {
  name: string;
  sizeBytes: number;
  updatedAt: number;
  inUse: boolean;
}

export interface ActionResult {
  ok: boolean;
  result?: unknown;
  error?: string;
  ms?: number;
}

export interface McpConfig {
  command: string;
  args: string[];
}

export interface DaemonInfo {
  connected: boolean;
  port?: number;
}

export type SamenEvent =
  | { type: 'box:created'; box: Box }
  | { type: 'box:updated'; box: Box }
  | { type: 'box:closed'; boxId: string }
  | { type: 'box:log'; boxId: string; action: string; ms: number; ok: boolean; error?: string; at: number }
  | { type: 'box:frame'; boxId: string; data: string; ts: number }
  | { type: 'apps:changed'; apps: App[] }
  | { type: 'daemon:status'; connected: boolean; port?: number };

/** One finished action in a box's history (oldest first in lists). */
export interface ActionLogEntry {
  boxId: string;
  action: string;
  ms: number;
  ok: boolean;
  error?: string;
  at: number;
}

export interface SamenApi {
  listBoxes(): Promise<Box[]>;
  createBox(o: { name?: string; profile?: string; chromeProfile?: string }): Promise<Box>;
  closeBox(id: string): Promise<void>;
  action(id: string, action: string, args?: Record<string, unknown>): Promise<ActionResult>;
  /** Sends one input to a can's page. Fire-and-forget: nothing is awaited, so it never waits on the daemon. */
  input(boxId: string, args: InputArgs): void;
  listApps(): Promise<App[]>;
  installApp(url: string): Promise<App>;
  updateApp(id: string, p: AppPatch): Promise<App>;
  removeApp(id: string): Promise<void>;
  /** Opens the app: returns its running can, or starts a new one. */
  launchApp(id: string): Promise<Box>;
  /** Runs an installed app in an open can (the can keeps its own profile). Returns the can. */
  openAppInCan(canId: string, appId: string): Promise<Box>;
  /** Returns a can from app mode to normal browsing. Returns the can. */
  exitAppMode(canId: string): Promise<Box>;
  /** A data: URL for the app icon, or null when the app has none. */
  getAppIcon(id: string): Promise<string | null>;
  getSettings(): Promise<Settings>;
  updateSettings(p: Partial<Settings>): Promise<Settings>;
  listCredentials(): Promise<CredentialRedacted[]>;
  addCredential(c: CredentialInput): Promise<CredentialRedacted>;
  updateCredential(id: string, c: Partial<CredentialInput>): Promise<CredentialRedacted>;
  deleteCredential(id: string): Promise<void>;
  listProfiles(): Promise<ProfileInfo[]>;
  deleteProfile(name: string): Promise<void>;
  /** Your Chrome profiles and which ones Samen holds a copy of. */
  listChromeProfiles(): Promise<ChromeProfileList>;
  /** Copies a Chrome profile in, or refreshes the copy. Resolves with the updated entry. */
  importChromeProfile(dir: string): Promise<ChromeProfile>;
  /** Removes the copy. Refused while an open can uses it. */
  removeChromeProfile(dir: string): Promise<void>;
  subscribeFrames(boxId: string): void;
  unsubscribeFrames(boxId: string): void;
  onEvent(cb: (e: SamenEvent) => void): () => void;
  getMcpConfig(): Promise<McpConfig>;
  daemonInfo(): Promise<DaemonInfo>;
  /** Action history of a box (at most 200 entries, oldest first). */
  getLogs(id: string): Promise<ActionLogEntry[]>;
  /** Colours the native window controls (Windows/Linux) to match the page theme. No-op elsewhere. */
  setTitleBarTheme(theme: 'dark' | 'light'): void;
}
