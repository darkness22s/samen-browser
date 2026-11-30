#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { DaemonClient, type ActionResult } from '@samen/core';

// stdout carries the MCP protocol only. Everything else goes to stderr.
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };

// ------------------------------------------------------------------ daemon connection

let client: DaemonClient | null = null;
let connecting: Promise<DaemonClient> | null = null;

async function getClient(): Promise<DaemonClient> {
  if (client) return client;
  connecting ??= DaemonClient.connect()
    .then((c) => {
      client = c;
      return c;
    })
    .finally(() => {
      connecting = null;
    });
  return connecting;
}

const CONNECTION_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET']);

/** True when the failure is the transport to the daemon (daemon gone or restarted), not a daemon-level error. */
function isConnectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException & { cause?: { code?: string } }).cause?.code;
  if (code && CONNECTION_CODES.has(code)) return true;
  if (err instanceof TypeError && /fetch failed/i.test(err.message)) return true;
  return /Could not connect to the daemon|did not become healthy/.test(err.message);
}

/** Run a daemon call. On a connection failure, reconnect (starting the daemon if needed) and retry once. */
async function withDaemon<T>(fn: (c: DaemonClient) => Promise<T>): Promise<T> {
  try {
    return await fn(await getClient());
  } catch (err) {
    if (!isConnectionError(err)) throw err;
    console.error(`samen-mcp: daemon connection lost, reconnecting (${(err as Error).message})`);
    client?.close();
    client = null;
    return fn(await getClient());
  }
}

// ------------------------------------------------------------------ output helpers

function textResult(text: string, isError = false): CallToolResult {
  return isError ? { content: [{ type: 'text', text }], isError: true } : { content: [{ type: 'text', text }] };
}

function errorResult(err: unknown): CallToolResult {
  const msg = err instanceof Error ? err.message : String(err);
  return textResult(`error: ${msg}`, true);
}

/** Wrap a tool body so any thrown error becomes an isError text result instead of a protocol error. */
function tool(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  return fn().catch(errorResult);
}

/**
 * Format a can action result:
 *   ok <action> <ms>ms | error: <message>
 *   <compact JSON of the result, snapshot excluded>
 *   (blank line + raw snapshot, when present)
 */
function formatAction(action: string, r: ActionResult): CallToolResult {
  if (!r.ok) return textResult(`error: ${r.error ?? `${action} failed`}`, true);

  let body: unknown = r.result;
  let snapshot: string | undefined;
  if (body && typeof body === 'object' && !Array.isArray(body) && 'snapshot' in body) {
    const { snapshot: s, ...rest } = body as Record<string, unknown>;
    snapshot = typeof s === 'string' ? s : undefined;
    body = rest;
  }

  // Some actions (login) report failure inside the result instead of failing the call.
  const resultError =
    body && typeof body === 'object' && (body as { ok?: unknown }).ok === false
      ? String((body as { error?: unknown }).error ?? `${action} reported ok:false`)
      : undefined;

  const lines: string[] = [resultError !== undefined ? `error: ${resultError}` : `ok ${action} ${r.ms}ms`];
  const emptyObject = body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 0;
  if (body !== undefined && !emptyObject) lines.push(JSON.stringify(body));
  let out = lines.join('\n');
  if (snapshot !== undefined) out += `\n\n${snapshot}`;
  return textResult(out, resultError !== undefined);
}

/** Run a can action through the daemon and format it. */
function runAction(canId: string, action: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
  return tool(async () => {
    const r = await withDaemon((c) => c.action(canId, action, stripUndefined(args)));
    return formatAction(action, r);
  });
}

function stripUndefined(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
}

function missingTarget(ref: number | undefined, selector: string | undefined): CallToolResult | null {
  if (ref === undefined && selector === undefined) {
    return textResult('error: give either ref (from the latest snapshot) or selector', true);
  }
  return null;
}

// ------------------------------------------------------------------ schemas

const canId = z.string().min(1).describe('Can id from can_create, e.g. "c-7k2m".');
const ref = z
  .number()
  .int()
  .min(1)
  .optional()
  .describe('Element number from the latest snapshot, e.g. 3 for "[3] button ...". Preferred over selector.');
const selector = z.string().optional().describe('CSS selector. Use only when no ref is available.');
const snapshotFlag = (def: boolean) =>
  z.boolean().default(def).describe('Return a fresh snapshot of the page in the same response.');

// ------------------------------------------------------------------ server

const server = new McpServer({ name: 'samen', version: pkg.version });

server.registerTool(
  'can_create',
  {
    description:
      'Open a new isolated browser can and return its info (including id). Use the id as can_id in all other tools. ' +
      '`profile` reuses saved cookies and logins only if the user enabled profile saving in Samen settings. ' +
      '`chrome_profile` starts the can from the user\'s imported Chrome profile (logged-in sessions, extensions).',
    inputSchema: {
      name: z.string().optional().describe('Human-readable name for the can.'),
      profile: z.string().optional().describe('Saved profile name to reuse (needs profile saving enabled).'),
      chrome_profile: z
        .string()
        .optional()
        .describe(
          "Start from the user's imported Chrome profile (logged-in sessions, extensions); see chrome_profiles_list. " +
            'Default: the profile set as the default for new cans in Samen settings, if any.',
        ),
    },
  },
  ({ name, profile, chrome_profile }) =>
    tool(async () => {
      const info = await withDaemon((c) =>
        c.createBox(stripUndefined({ name, profile, chromeProfile: chrome_profile }) as {
          name?: string;
          profile?: string;
          chromeProfile?: string;
        }),
      );
      return textResult(JSON.stringify(info));
    }),
);

server.registerTool(
  'can_list',
  { description: 'List all open cans with their id, name, status, url and title.', inputSchema: {} },
  () =>
    tool(async () => {
      const cans = await withDaemon((c) => c.listBoxes());
      return textResult(JSON.stringify(cans));
    }),
);

server.registerTool(
  'can_close',
  {
    description: 'Close a can and delete its temporary browser data. The can id stops working afterwards.',
    inputSchema: { can_id: canId },
  },
  ({ can_id }) =>
    tool(async () => {
      await withDaemon((c) => c.closeBox(can_id));
      return textResult(`closed ${can_id}`);
    }),
);

server.registerTool(
  'navigate',
  {
    description:
      'Load a URL in the can. Returns a snapshot of the new page by default, so you can act on refs directly.',
    inputSchema: {
      can_id: canId,
      url: z.string().min(1).describe('Absolute URL, e.g. "https://example.com/login".'),
      wait_until: z
        .enum(['load', 'domcontentloaded', 'none'])
        .optional()
        .describe('When to consider navigation done. Default "load".'),
      snapshot: snapshotFlag(true),
    },
  },
  ({ can_id, url, wait_until, snapshot }) =>
    runAction(can_id, 'navigate', { url, waitUntil: wait_until, snapshot }),
);

server.registerTool(
  'snapshot',
  {
    description:
      'Get the page as text. Interactive elements are listed as "[N] role \\"name\\" ..." where N is a ref you can pass ' +
      'to click, type, select_option, hover and scroll. Refs are valid until the page changes; take a new snapshot after navigation or DOM changes. ' +
      'Returns plain text only.',
    inputSchema: {
      can_id: canId,
      max_chars: z.number().int().min(100).optional().describe('Truncate output to this many characters. Default 12000.'),
    },
  },
  async ({ can_id, max_chars }) => {
    try {
      const r = await withDaemon((c) =>
        c.action(can_id, 'snapshot', stripUndefined({ maxChars: max_chars })),
      );
      if (!r.ok) return textResult(`error: ${r.error ?? 'snapshot failed'}`, true);
      return textResult(String(r.result ?? ''));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  'click',
  {
    description: 'Click an element by ref (preferred) or selector. Use refs from the latest snapshot.',
    inputSchema: { can_id: canId, ref, selector, snapshot: snapshotFlag(true) },
  },
  ({ can_id, ref: r, selector: s, snapshot }) => {
    const missing = missingTarget(r, s);
    if (missing) return Promise.resolve(missing);
    return runAction(can_id, 'click', { ref: r, selector: s, snapshot });
  },
);

server.registerTool(
  'type',
  {
    description:
      'Type text into an input by ref (preferred) or selector. Clears the field first unless clear is false. ' +
      'Set submit to press Enter afterwards.',
    inputSchema: {
      can_id: canId,
      ref,
      selector,
      text: z.string().describe('Text to type.'),
      clear: z.boolean().default(true).describe('Clear the field before typing. Default true.'),
      submit: z.boolean().default(false).describe('Press Enter after typing. Default false.'),
      snapshot: snapshotFlag(true),
    },
  },
  ({ can_id, ref: r, selector: s, text, clear, submit, snapshot }) => {
    const missing = missingTarget(r, s);
    if (missing) return Promise.resolve(missing);
    return runAction(can_id, 'type', { ref: r, selector: s, text, clear, submit, snapshot });
  },
);

server.registerTool(
  'press',
  {
    description:
      'Press a key on the focused element. Keys: Enter, Tab, Escape, Backspace, Delete, ArrowUp/Down/Left/Right, ' +
      'PageUp, PageDown, Home, End, Space, or a single character.',
    inputSchema: {
      can_id: canId,
      key: z.string().min(1).describe('Key name, e.g. "Enter" or "Tab".'),
      snapshot: snapshotFlag(false),
    },
  },
  ({ can_id, key, snapshot }) => runAction(can_id, 'press', { key, snapshot }),
);

server.registerTool(
  'scroll',
  {
    description: 'Scroll the page, or the element given by ref, in a direction. Default is down by 600px.',
    inputSchema: {
      can_id: canId,
      direction: z.enum(['up', 'down', 'left', 'right']).optional().describe('Default "down".'),
      amount: z.number().int().min(1).optional().describe('Pixels to scroll. Default 600.'),
      ref,
    },
  },
  ({ can_id, direction, amount, ref: r }) => runAction(can_id, 'scroll', { direction, amount, ref: r }),
);

server.registerTool(
  'select_option',
  {
    description: 'Choose an option in a <select> dropdown by its value or visible label.',
    inputSchema: {
      can_id: canId,
      ref,
      selector,
      value: z.string().min(1).describe('Option value or visible label.'),
    },
  },
  ({ can_id, ref: r, selector: s, value }) => {
    const missing = missingTarget(r, s);
    if (missing) return Promise.resolve(missing);
    return runAction(can_id, 'select', { ref: r, selector: s, value });
  },
);

server.registerTool(
  'hover',
  {
    description: 'Move the mouse over an element by ref or selector, to reveal menus or tooltips.',
    inputSchema: { can_id: canId, ref, selector },
  },
  ({ can_id, ref: r, selector: s }) => {
    const missing = missingTarget(r, s);
    if (missing) return Promise.resolve(missing);
    return runAction(can_id, 'hover', { ref: r, selector: s });
  },
);

server.registerTool(
  'screenshot',
  {
    description: 'Take a JPEG screenshot of the visible viewport (or the full page). Returned as an image.',
    inputSchema: {
      can_id: canId,
      full_page: z.boolean().default(false).describe('Capture the whole scrollable page. Default false.'),
      quality: z.number().int().min(1).max(100).optional().describe('JPEG quality 1-100. Default 70.'),
    },
  },
  ({ can_id, full_page, quality }) =>
    tool(async () => {
      const r = await withDaemon((c) =>
        c.action(can_id, 'screenshot', stripUndefined({ fullPage: full_page, quality })),
      );
      if (!r.ok) return textResult(`error: ${r.error ?? 'screenshot failed'}`, true);
      const shot = r.result as { data: string; mime?: string };
      return {
        content: [
          { type: 'text', text: `ok screenshot ${r.ms}ms` },
          { type: 'image', data: shot.data, mimeType: 'image/jpeg' },
        ],
      };
    }),
);

server.registerTool(
  'evaluate',
  {
    description:
      'Run a JavaScript expression in the page and return its JSON-serializable value. Use for reading page state, not for clicking.',
    inputSchema: {
      can_id: canId,
      expression: z.string().min(1).describe('JavaScript expression, e.g. "document.title".'),
    },
  },
  ({ can_id, expression }) => runAction(can_id, 'evaluate', { expression }),
);

server.registerTool(
  'back',
  { description: 'Go back in the can history.', inputSchema: { can_id: canId } },
  ({ can_id }) => runAction(can_id, 'back'),
);

server.registerTool(
  'forward',
  { description: 'Go forward in the can history.', inputSchema: { can_id: canId } },
  ({ can_id }) => runAction(can_id, 'forward'),
);

server.registerTool(
  'reload',
  { description: 'Reload the current page.', inputSchema: { can_id: canId } },
  ({ can_id }) => runAction(can_id, 'reload'),
);

server.registerTool(
  'wait_for',
  {
    description: 'Wait until text or a CSS selector appears on the page. Fails after timeout_ms.',
    inputSchema: {
      can_id: canId,
      text: z.string().optional().describe('Visible text to wait for.'),
      selector: z.string().optional().describe('CSS selector to wait for.'),
      timeout_ms: z.number().int().min(1).optional().describe('Timeout in ms. Default 10000.'),
    },
  },
  ({ can_id, text, selector: s, timeout_ms }) => {
    if (text === undefined && s === undefined) {
      return Promise.resolve(textResult('error: give either text or selector', true));
    }
    return runAction(can_id, 'wait_for', { text, selector: s, timeoutMs: timeout_ms });
  },
);

server.registerTool(
  'tabs_list',
  { description: 'List the tabs open in the can, with the active one marked.', inputSchema: { can_id: canId } },
  ({ can_id }) => runAction(can_id, 'tabs_list'),
);

server.registerTool(
  'tab_switch',
  {
    description: 'Make the tab at index (from tabs_list) the active tab. New popups become active automatically.',
    inputSchema: {
      can_id: canId,
      index: z.number().int().min(0).describe('Tab index from tabs_list.'),
    },
  },
  ({ can_id, index }) => runAction(can_id, 'tab_switch', { index }),
);

server.registerTool(
  'login',
  {
    description:
      'Sign in on the current site using a credential the user stored in Samen. Fills and submits the form. ' +
      'You never see the password. Pick credential_id from credentials_list if the site has more than one.',
    inputSchema: {
      can_id: canId,
      credential_id: z.string().optional().describe('Credential id from credentials_list. Default: the one matching the current site.'),
      snapshot: snapshotFlag(true),
    },
  },
  ({ can_id, credential_id, snapshot }) =>
    runAction(can_id, 'login', { credentialId: credential_id, snapshot }),
);

server.registerTool(
  'credentials_list',
  {
    description:
      'List the credentials the user stored in Samen: id, site, label, username. Passwords are never shown.',
    inputSchema: {},
  },
  () =>
    tool(async () => {
      const creds = await withDaemon((c) => c.listCredentials());
      return textResult(JSON.stringify(creds));
    }),
);

server.registerTool(
  'chrome_profiles_list',
  {
    description:
      "List the user's Chrome profiles and which are imported into Samen. An imported profile can be given to " +
      "can_create as chrome_profile. Shows names and import state only, never cookies or other secrets.",
    inputSchema: {},
  },
  () =>
    tool(async () => {
      const { available, profiles } = await withDaemon((c) => c.listChromeProfiles());
      const out = {
        chromeInstalled: available,
        profiles: profiles.map((p) => ({
          chrome_profile: p.dir,
          name: p.name,
          imported: p.imported,
          importedAt: p.importedAt,
          inUse: p.inUse,
          skipped: p.skipped,
        })),
      };
      return textResult(JSON.stringify(out));
    }),
);

// ------------------------------------------------------------------ apps

const appId = z.string().min(1).describe('App id from app_list or app_install, e.g. "a-3f9q".');

server.registerTool(
  'app_list',
  {
    description:
      'List installed apps (PWAs) with id, name, startUrl, runningCanId (its dedicated can from app_launch, or null), ' +
      'and openCanIds (every can running it, including cans from app_open).',
    inputSchema: {},
  },
  () =>
    tool(async () => {
      const apps = await withDaemon((c) => c.listApps());
      return textResult(JSON.stringify(apps));
    }),
);

server.registerTool(
  'app_install',
  {
    description:
      'Install a web app from its page URL. Reads the PWA manifest when there is one, otherwise uses the page title and icon. ' +
      'Installing the same start URL again returns the existing app.',
    inputSchema: { url: z.string().min(1).describe('Page URL of the app, e.g. "https://squoosh.app".') },
  },
  ({ url }) =>
    tool(async () => {
      const app = await withDaemon((c) => c.installApp(url));
      return textResult(JSON.stringify(app));
    }),
);

server.registerTool(
  'app_launch',
  {
    description:
      'Open an installed app in a new can and return the can info. Use its id as can_id. ' +
      'If the app is already running, returns its existing can.',
    inputSchema: { app_id: appId },
  },
  ({ app_id }) =>
    tool(async () => {
      const info = await withDaemon((c) => c.launchApp(app_id));
      return textResult(JSON.stringify(info));
    }),
);

server.registerTool(
  'app_open',
  {
    description:
      'Run an installed app (or any web app URL, installed on the fly) inside an existing can, as an installed app: ' +
      'standalone display, no install prompt. Use app_launch instead for a fresh can with the app\'s own saved data. ' +
      'Returns the can info. Use app_close to return the can to normal browsing.',
    inputSchema: {
      can_id: canId,
      app_id: appId.optional().describe('Installed app id. Give app_id or url, not both.'),
      url: z
        .string()
        .min(1)
        .optional()
        .describe('Web app page URL, e.g. "https://squoosh.app". Installed first if no installed app has it.'),
    },
  },
  ({ can_id, app_id, url }) =>
    tool(async () => {
      const info = await withDaemon((c) => c.openApp(can_id, { appId: app_id, url }));
      return textResult(JSON.stringify(info));
    }),
);

server.registerTool(
  'app_close',
  {
    description: 'Return a can from app mode to normal browsing (undoes app_open). The can and its tabs stay open.',
    inputSchema: { can_id: canId },
  },
  ({ can_id }) =>
    tool(async () => {
      const info = await withDaemon((c) => c.closeApp(can_id));
      return textResult(JSON.stringify(info));
    }),
);

server.registerTool(
  'app_remove',
  {
    description:
      'Uninstall an app. Closes its running can and deletes its saved profile (login state) if it has one.',
    inputSchema: { app_id: appId },
  },
  ({ app_id }) =>
    tool(async () => {
      await withDaemon((c) => c.removeApp(app_id));
      return textResult(`removed ${app_id}`);
    }),
);

// ------------------------------------------------------------------ start

const transport = new StdioServerTransport();
await server.connect(transport);
