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
  createBox(o: { name?: string; profile?: string }): Promise<Box>;
  closeBox(id: string): Promise<void>;
  action(id: string, action: string, args?: Record<string, unknown>): Promise<ActionResult>;
  getSettings(): Promise<Settings>;
  updateSettings(p: Partial<Settings>): Promise<Settings>;
  listCredentials(): Promise<CredentialRedacted[]>;
  addCredential(c: CredentialInput): Promise<CredentialRedacted>;
  updateCredential(id: string, c: Partial<CredentialInput>): Promise<CredentialRedacted>;
  deleteCredential(id: string): Promise<void>;
  listProfiles(): Promise<ProfileInfo[]>;
  deleteProfile(name: string): Promise<void>;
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
