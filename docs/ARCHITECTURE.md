# Samen — browser cans for AI agents

> **Naming:** the product calls each isolated browser a **can** (MCP tools `can_create`, `can_list`, `can_close`, argument `can_id`, ids like `c-7k2m`). The code still calls it a **box** (`Box`, `BoxManager`, the `/boxes` routes, `box:*` events); this document describes the code, so it says box.

Agents get isolated, very fast browser "cans", controlled through **our own Chrome DevTools Protocol (CDP) client — NO Playwright, NO Puppeteer, no browser-automation libraries**. Exposed over MCP. A desktop app shows all running boxes live.

## Packages

- `packages/cdp` (`@samen/cdp`) — zero-dependency CDP client + Chrome launcher.
- `packages/core` (`@samen/core`) — settings, credential vault, profiles, BoxManager, Box actions, snapshot engine, screencast, daemon (HTTP + WebSocket API), `ensureDaemon()`.
- `packages/mcp` (`@samen/mcp`) — stdio MCP server (bin `samen-mcp`), thin client of the daemon.
- `apps/desktop` (`@samen/desktop`) — Electron app; a client of the daemon.

**Process model:** one **daemon** process owns all Chrome instances. The MCP server and the desktop app are both clients of it, so the desktop shows boxes created by agents. Whoever starts first launches the daemon via `ensureDaemon()`.

---

## @samen/cdp

### Chrome launcher

`launchChrome({ userDataDir, headless = true, width = 1280, height = 800, extraArgs = [] })` → `{ process, connection, close() }`.

- **Executable lookup order:** env `SAMEN_CHROME_PATH`, Chrome stable (win/mac/linux standard paths), Edge, Chromium.
- **Spawn:** `--remote-debugging-pipe` with stdio `['ignore', 'ignore', 'pipe', 'pipe', 'pipe']`. fd 3 is Chrome's input (we write), fd 4 is Chrome's output (we read).
- **Framing:** messages are JSON terminated by a `\0` byte.
- **Flags:**
  - `--headless=new` (when headless)
  - `--no-first-run`
  - `--no-default-browser-check`
  - `--disable-background-networking`
  - `--disable-sync`
  - `--disable-extensions`
  - `--disable-features=Translate,MediaRouter,OptimizationHints`
  - `--disable-renderer-backgrounding`
  - `--disable-backgrounding-occluded-windows`
  - `--disable-background-timer-throttling`
  - `--mute-audio`
  - `--password-store=basic`
  - `--window-size=W,H`
  - `--user-data-dir=...`
  - `about:blank`

### CDPConnection

- `send(method, params?, sessionId?) → Promise<result>` — id counter, pending map, rejects on CDP error and on close.
- `on(method, handler, sessionId?)` / `off`, `once`.
- `close()`; emits `disconnected`.
- Flattened sessions via `Target.attachToTarget { flatten: true }`.

### CDPSession

Helper bound to a sessionId, with the same send/on API.

---

## @samen/core

### Data directory

Env `SAMEN_HOME`, else:

- Windows: `%APPDATA%\Samen`
- macOS: `~/Library/Application Support/Samen`
- Linux: `~/.config/samen`

### Settings (`settings.json`)

```json
{
  "persistProfiles": false,
  "headless": true,
  "maxBoxes": 12,
  "screencast": { "quality": 55, "maxWidth": 800, "maxHeight": 600, "everyNthFrame": 2 }
}
```

Profile persistence is **opt-in** (default off).

### Credential vault (`credentials.enc`)

- AES-256-GCM. 32-byte random key stored in `vault.key` (created with mode `0o600`).
- Entry shape: `{ id, site, label, username, password, loginUrl?, usernameSelector?, passwordSelector?, submitSelector?, createdAt, updatedAt }`.
- `site` is a hostname like `github.com`; it matches that host and its subdomains (most specific match wins).
- Passwords are **never** returned by any API. List/get return redacted entries: `{ id, site, label, username, loginUrl, hasPassword: true }`.
- Agents can only *use* credentials via the `login` action, which fills them into the page without revealing them.

### Profiles

- When `persistProfiles` is true and a box is created with a `profile` name, its Chrome user-data-dir is `<dataDir>/profiles/<sanitized-name>` and survives restarts.
- Otherwise the box gets a temp dir (`fs.mkdtemp`) that is deleted when the box closes.
- A persistent profile can be used by only one open box at a time (error otherwise).
- Profiles can be listed and deleted.

### Box

```
{
  id: "b-" + 4 random base36 chars,
  name,
  profile: string | null,
  persistent: boolean,
  status: 'starting' | 'idle' | 'busy' | 'error' | 'closed',
  url,
  title,
  createdAt,
  lastAction: { name, ms, at, ok } | null,
  tabs
}
```

### BoxManager

- Methods: `create({ name?, profile? })`, `list()`, `get(id)`, `close(id)`, `closeAll()`, `action(id, name, args)`.
- Enforces `maxBoxes`.
- Extends `EventEmitter`. Events:
  - `box:created`
  - `box:updated`
  - `box:closed`
  - `box:frame` — `{ boxId, data (base64 jpeg), ts }`
  - `box:log` — `{ boxId, action, ms, ok, error? }`

### Box actions

Every action is timed and logged; status is `busy` during it.

| Action | Arguments | Behaviour |
|---|---|---|
| `navigate` | `{ url, waitUntil: 'load' \| 'domcontentloaded' \| 'none' = 'load', timeoutMs = 15000 }` | Navigate and wait per `waitUntil`. |
| `snapshot` | `{ maxChars = 12000 }` | Returns compact text (see below). |
| `click` | `{ ref?, selector?, button = 'left', clickCount = 1 }` | scrollIntoView, compute center, real `Input.dispatchMouseEvent` (mouseMoved, mousePressed, mouseReleased); fall back to `element.click()` if the point is covered or off-screen. |
| `type` | `{ ref?, selector?, text, clear = true, submit = false }` | Focus, clear, `Input.insertText`, optional Enter. |
| `press` | `{ key }` | `Input.dispatchKeyEvent` for Enter, Tab, Escape, Backspace, Delete, ArrowUp/Down/Left/Right, PageUp, PageDown, Home, End, Space and single characters. |
| `scroll` | `{ direction: 'up' \| 'down' \| 'left' \| 'right' = 'down', amount = 600, ref? }` | `Input.dispatchMouseEvent` mouseWheel. |
| `select` | `{ ref?, selector?, value }` | Set `<select>` value by value or label; dispatch input/change. |
| `hover` | `{ ref?, selector? }` | Hover element. |
| `evaluate` | `{ expression }` | `returnByValue` result (JSON). |
| `screenshot` | `{ quality = 70, fullPage = false }` | Base64 jpeg. |
| `back`, `forward`, `reload` | — | History navigation. |
| `wait_for` | `{ text?, selector?, timeoutMs = 10000 }` | Wait for text or selector. |
| `tabs_list` | — | List tabs. |
| `tab_switch` | `{ index }` | Switch active tab. |
| `login` | `{ credentialId? }` | See below. |

**Tabs:** new pages (popups, `target=_blank`) are auto-attached and become the active tab.

**Snapshot.** One `Runtime.evaluate` round-trip of an injected function that walks the DOM (including open shadow roots and same-origin iframes), keeps visible elements only, assigns `data-samen-ref="N"` to interactive elements, and returns lines like:

```
Page: <title> — <url>
[1] link "Docs" -> /docs
[2] textbox "Email" value=""
[3] button "Sign in"
[4] checkbox "Remember me" checked
[5] combobox "Country" value="NL"
# Heading text
Plain visible text (trimmed, collapsed)
```

- Accessible names come from, in order: `aria-label`, `aria-labelledby`, `<label for>` / wrapping label, `placeholder`, `alt`, `title`, then `innerText` (≤ 80 chars).
- Output is truncated to `maxChars` with a marker.

**Login.** `login { credentialId? }`:

- Picks the credential for the current host (or the given id).
- Navigates to `loginUrl` if set and we are not on that host.
- Fills username and password. Explicit selectors if stored; otherwise heuristics: `input[type=password]`, and the nearest preceding visible email/text/tel input or `autocomplete=username`.
- Submits via `submitSelector`, else the form's submit button, else Enter.
- Handles two-step logins: if no password field is visible, fill username, submit, wait up to 8 s for a password field, fill, submit.
- Returns `{ ok, site, username, steps: [...], url }`. **Never the password.**

**Snapshot-in-response:** navigate, click, type, press and login accept `snapshot: true` to return a fresh snapshot in the same response (saves an agent round trip).

### Speed rules

- Pipe transport (no WebSocket, no port discovery).
- No fixed sleeps; wait on CDP events with timeouts.
- The snapshot script is installed once per document via `Page.addScriptToEvaluateOnNewDocument` and also lazily injected.
- Enable only needed CDP domains (Page, Runtime; Network only if needed).
- JPEG for images.

### Screencast

- Per box: `Page.startScreencast({ format: 'jpeg', quality, maxWidth, maxHeight, everyNthFrame })`, started **only while at least one viewer is subscribed**.
- Every frame is acked with `Page.screencastFrameAck`.
- A JPEG still of the viewport (`Page.captureScreenshot`, `fromSurface: true`) is captured on subscribe, after each load and after each action, at most every 150 ms. Live frames are dropped until the first still arrives, because the first screencast frame of a static page can be black. `fromSurface: false` returns black on static pages, so it is not used.
- Emitted as `box:frame`.

---

## Daemon (in @samen/core)

- `startDaemon({ port? })`. Bin `samen-daemon` (`dist/daemon-cli.js`).
- Listens on `127.0.0.1`. Port from env `SAMEN_PORT`, else 47821; if busy, try the next ports.
- Writes `<dataDir>/daemon.json` as `{ port, token, pid }`, where token = 32 random bytes, hex-encoded.
- Every request needs `Authorization: Bearer <token>`.

### HTTP routes (JSON)

| Method | Route | Notes |
|---|---|---|
| GET | `/health` | |
| GET | `/boxes` | |
| POST | `/boxes` | Body `{name?, profile?}` |
| DELETE | `/boxes/:id` | |
| GET | `/boxes/:id/logs` | Last 200 actions of a box, oldest first: `{ logs: [{ boxId, action, ms, ok, error?, at }] }`. |
| POST | `/boxes/:id/action` | Body `{action, args}`. Returns `{ ok, result, ms }` or `{ ok:false, error }`. |
| GET | `/settings` | |
| PUT | `/settings` | Partial merge. |
| GET | `/credentials` | Redacted. |
| POST | `/credentials` | |
| PUT | `/credentials/:id` | Password optional; omitted keeps the old one. |
| DELETE | `/credentials/:id` | |
| GET | `/profiles` | |
| DELETE | `/profiles/:name` | |

### WebSocket

- Path `/events?token=...`, package `ws`.
- Pushes `{type: 'box:created' | 'box:updated' | 'box:closed' | 'box:log', ...}`.
- Client may send `{type:'subscribe', boxId}` / `{type:'unsubscribe', boxId}`; subscribed clients receive `{type:'box:frame', boxId, data, ts}`.

### ensureDaemon() and DaemonClient

- `ensureDaemon()` reads `daemon.json` and checks `/health`. If not alive, spawns `node <core>/dist/daemon-cli.js` detached (`windowsHide`) and polls until healthy (≤ 8 s). Returns `{ port, token, baseUrl }`.
- `DaemonClient` class wraps all routes and events.

### Shutdown

On SIGINT / SIGTERM: close all boxes, delete temp profiles, remove `daemon.json`.

---

## @samen/mcp

- stdio MCP server using `@modelcontextprotocol/sdk`. Bin `samen-mcp`.
- On start, calls `ensureDaemon()`.
- Tools: `box_create`, `box_list`, `box_close`, `navigate`, `snapshot`, `click`, `type`, `press`, `scroll`, `select_option`, `hover`, `screenshot` (image content), `evaluate`, `back`, `forward`, `reload`, `wait_for`, `tabs_list`, `tab_switch`, `login`, `credentials_list` (redacted).
- Every box action takes `box_id`.
- Tool descriptions are short and precise.

---

## @samen/desktop

- Electron. Main process calls `ensureDaemon()`, keeps one WebSocket to the daemon, and proxies over IPC. **The renderer never sees the token.**
- Preload exposes `window.samen`.
- Renderer: vanilla TypeScript + CSS, bundled by esbuild (main/preload → CJS, renderer → IIFE).

### Layout (from the user's sketch)

- One large rounded panel.
- Gear icon, top-left, opens Settings.
- A grid of box cards: 3 columns, 2+ rows, responsive.
  - Each card: live screencast thumbnail, box name, status dot, title/URL, last action + ms, close button.
  - Clicking a card opens a focus view with a large live view and the action log.

### Settings

- **Credentials:** per site; add / edit / delete. Password is write-only.
- **Profiles:** opt-in "Save browser profiles" toggle, default off. List and delete saved profiles.
- **General:** headless toggle, max boxes, MCP config snippet with a copy button.

The UI must follow the project's taste skill in `.claude/skills/`.

---

## Tests

- `test/*.test.mjs`, using `node:test`.
- Local fixture pages in `test/fixtures`, served from `127.0.0.1`.
- Temp `SAMEN_HOME`.
- Never real sites or real credentials.
