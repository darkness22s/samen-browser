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
  - `--disable-extensions` (omitted for Chrome-profile cans, see below)
  - `--disable-features=Translate,MediaRouter,OptimizationHints`
  - `--disable-renderer-backgrounding`
  - `--disable-backgrounding-occluded-windows`
  - `--disable-background-timer-throttling`
  - `--disable-component-extensions-with-background-pages`: built-in component extensions with background pages each got a renderer (~70 MB per can).
  - `--enable-features=CDPScreenshotNewSurface`: `Page.captureScreenshot` about 10 ms cheaper.
  - `--disable-gpu-compositing`: software compositing. With the GPU compositor, `captureScreenshot` on a static page waited ~1 s for a frame.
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
  "screencast": { "quality": 55, "maxWidth": 800, "maxHeight": 600, "everyNthFrame": 2 },
  "defaultChromeProfile": null,
  "warmPool": 2
}
```

`warmPool` (0 to 4, default 2) is the number of idle cans kept started in the background (see **Warm pool**).

`defaultChromeProfile` (null by default) names an imported Chrome profile (`"Default"`, `"Profile 1"`, ...). Cans created without `profile` or `chromeProfile` then start from it. An explicit `profile` or `chromeProfile` wins, and app cans are not affected. The daemon refuses a name that is not imported yet, and removing that import resets it to null.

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
- An app launch (see Apps below) uses the persistent profile `app-<id>` whenever the app has `persist` on, even if `persistProfiles` is off. The profile is still refused while another can uses it.
- A persistent profile can be used by only one open box at a time (error otherwise).
- Profiles can be listed and deleted.

### Your Chrome profile (`packages/core/src/chrome-profiles.ts`)

- `ChromeProfiles` (owned by `BoxManager` as `chrome`) reads `User Data\Local State` (`profile.info_cache`) for names and accounts. Only Local State and the profile folder are read. The user-data-dir itself is never used or written.
- **Import** (`importProfile(dir)`) copies the profile folder into `<dataDir>/chrome/<sanitized dir>/Default/`, and writes a copy of `Local State` at the root (so the cookie keys still decrypt with the same chrome.exe). `Local State` keeps only the chosen profile in `info_cache`. `import.json` holds the record (name, email, `importedAt`, `sizeBytes`, `skipped`, `copyMs`). A copy runs with 24 parallel file copies, about 1 to 3 s for ~80 MB. Robocopy `/MT` was measured at about 1.0 to 1.3 s for the same filtered tree; the Node copier is kept for portability.
- **Filter.** Skipped: `Login Data*`, `Web Data*`, `Account Web Data*` (passwords, autofill, cards); `Cache`, `Code Cache`, `GPUCache`, `DawnCache`, `GrShaderCache`, `ShaderCache`, `File System`, `blob_storage`, `Crashpad`, `Snapshots`, `component_crx_cache`, `Safe Browsing*`, `optimization_guide*`; `Service Worker/CacheStorage`; `Sessions*`; `*.log`; `LOCK`, `lockfile`. Kept: Preferences, Secure Preferences, `Network/Cookies` (+ journal), Local/Session Storage, IndexedDB, Extensions and their settings and state, Bookmarks, History, Favicons, Service Worker (minus CacheStorage).
- **Locked files.** Files Chrome holds open (EBUSY, EPERM, EACCES) are left out and listed in `skipped` (Chrome holds `Network/Cookies` exclusively while it runs). Missing files are ignored. Other errors fail the import.
- **Refresh** writes the new copy to a sibling temp folder and swaps it in with two renames. Refusing while a can uses the import: `claim()` returns `primary: false` when the import is in use.
- **Launch** (`BoxManager.create({chromeProfile})`): the first claim runs in the import itself (`persistent: true`, changes stay in the import). Further concurrent claims get a clone: a copy of the import without `Network/Cookies*`, `Temp` folders and singleton files, plus the primary can's cookies set over CDP (`Storage.getCookies` from the primary, `Storage.setCookies` into the clone before its first page). Cookies stay in memory and are never logged. Clone temp dirs are deleted on close, like other temp profiles.
- The launcher keeps extensions enabled for these cans (`launchChrome({extensions: true})` omits `--disable-extensions`); everything else (headless, hidden) is unchanged. Under `--headless=new` the profile's service workers load (checked with 8 extension workers in the import).
- `BoxInfo.chromeProfile` is the directory name of the import, or null.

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
  tabs,
  appId: string | null   // installed app this can runs, or null
  chromeProfile: string | null   // imported Chrome profile (directory name) this can started from, or null
}
```

### BoxManager

- Methods: `create({ name?, profile? })`, `list()`, `get(id)`, `close(id)`, `closeAll()`, `action(id, name, args)`, `warm()`, `poolSize()`.
- Enforces `maxBoxes`.

### Warm pool

- `BoxManager.warm()` (the daemon calls it at startup) keeps `settings.warmPool` cans launched in the background: hidden (headless), `about:blank`, a temp profile of their own. Each pooled can is a `Box` made by `Box.prewarm`, with no identity yet.
- `create()` takes one for a **plain** can: no `profile`, no `chromeProfile` (explicit or the default), no app, not dedicated. `Box.adopt(id, name)` gives it its identity; the can then behaves exactly like a created one. The pool refills in the background once no create is in flight (`#creating` counts them), so five parallel creates do not start five refills on top of their own launches; a refill then takes about 2 s to become ready. The pool size setting is capped at 4, so a pool of 5 is not possible.
- A change of `warmPool` or `headless` refills or drains the pool. `closeAll()` closes pooled cans and their temp dirs. `processIds()` includes them.
- Cost: about 370 MB of working set per pooled can on the reference machine (measured: two idle pooled cans, 737 MB). `warmPool: 1` halves that. Tried on this machine (idle, 2 runs each): `--renderer-process-limit=1` 333 MB, no spare renderer 338 MB, `--disable-gpu` 352 MB, both together 339-359 MB, against 365-367 MB with the current flags. None was adopted: the saving is under 10%.
- Measured (evals, cold start): launch to first loaded page about 500 ms without the pool. About 60 ms for a can taken from the pool (navigate, title check included).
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
| `type` | `{ ref?, selector?, text, clear = true, submit = false }` | Focus (and select, when clearing), then `Input.insertText`, optional Enter. The focus step checks that the field took focus; a missing or unfocusable field throws and nothing is typed. |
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
| `input` | `{ kind: 'mouse' \| 'key' \| 'text', ... }` | Direct pointer, key or text input for a person using the can (see below). |

**Direct input (`input`).** Forwards one event to the active tab and maps straight to `Input.dispatchMouseEvent`, `Input.dispatchKeyEvent` or `Input.insertText`. Coordinates are CSS pixels in the 1280×800 viewport.

- `{ kind: 'mouse', type: 'mouseMoved' \| 'mousePressed' \| 'mouseReleased' \| 'mouseWheel', x, y, button?, clickCount?, deltaX?, deltaY?, modifiers? }`
- `{ kind: 'key', type: 'keyDown' \| 'keyUp' \| 'rawKeyDown' \| 'char', key, code, windowsVirtualKeyCode?, text?, modifiers? }`
- `{ kind: 'text', text }`

It is the fast path. It does not set `busy`, write a `box:log` entry, change `lastAction`, take a snapshot or wait for navigation. Events go through one queue in order, and unsent mouse moves are merged into the newest one. Errors come back as `{ ok: false, error }`.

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
- Speed (in-page engine, `snapshot-script.ts`): interactive elements are recognised with tag and role maps (the same answer as the former `matches()` selector, without a selector match per element); attribute reads that are null skip the whitespace regex; `checkVisibility()` for the box test (it stays for every element: it is what hides the content of a closed `<details>`); ref attributes are written after the walk (a write between layout reads forced a layout per element); labels are found with one `label[for]` map per snapshot instead of `element.labels` (which scans every label of the document on each read, ~30 ms on a 3k-node page); links use the anchor's own `origin`/`pathname`, not a `new URL` per link. A 3k-node page takes ~25 ms when the document is already warm, and ~40 ms for the first snapshot in a new document (the engine is compiled again per document).

**Login.** `login { credentialId? }`:

- Picks the credential for the current host (or the given id).
- Navigates to `loginUrl` if set and we are not on that host.
- Fills username and password. Explicit selectors if stored; otherwise heuristics: `input[type=password]`, and the nearest preceding visible email/text/tel input or `autocomplete=username`.
- Submits via `submitSelector`, else the form's submit button, else Enter.
- Handles two-step logins: if no password field is visible, fill username, submit, wait up to 8 s for a password field, fill, submit.
- Returns `{ ok, site, username, steps: [...], url }`. **Never the password.**

**Snapshot-in-response:** navigate, click, type, press and login accept `snapshot: true` to return a fresh snapshot in the same response (saves an agent round trip).

### Input settle (after click, type with submit, press Enter, login)

After an input, Samen waits for what the input started, and nothing more:

- **Barrier.** One `Runtime.evaluate` on the same session. Chrome answers an input only after handling it, and reports a navigation a handler requests (`Page.frameRequestedNavigation`, `Page.navigatedWithinDocument`, target creation) before that answer, so the barrier is enough for handlers that navigate synchronously.
- **Navigation-prone inputs** (a click on an `a[href]`, a form, or a label; an Enter press) use a barrier that waits one macrotask turn (`setTimeout(0)`), plus a 10 ms quiet window that ends at the first navigation event. That catches a navigation a handler starts from a timer.
- **Other clicks** (plain buttons, divs) use a plain barrier and no timer. A page timer that starts a navigation after such a click is not waited for. Use `wait_for` for that case.
- If a load already started since the input (counted as tab loads), the settle waits for that load (10 s cap). If the input only requested a navigation so far, it waits up to 50 ms for the load to start.
- **Navigation wait after an input.** The extra 50 ms window for a navigation to start applies only when the page requested one on the active tab (`Page.frameRequestedNavigation`). A popup or other tab activity does not start it (it cost ~50 ms on every popup click).
- **Mouse click.** `Input.dispatchMouseEvent mouseMoved` is sent without waiting for its answer. Moving onto a new element costs about one frame (~16 ms), and the press behind it does not need that answer; commands on one pipe are handled in order. Measured: click on a button 3 ms (was 16 ms).

### Speed rules

- Pipe transport (no WebSocket, no port discovery).
- A headless can navigates in a tab it created itself (`Target.createTarget` before the can is returned). Chrome's own first tab is still finishing startup when it is handed over, and the first navigation in it took 65 ms against 31 ms in a new tab (measured). That first tab stays open and unattached: closing it right after the new tab was made made clicks hang in five-can parallel runs. Headed cans keep the first tab (no extra window tab).
- No fixed sleeps; wait on CDP events with timeouts.
- The snapshot script is installed in every document via `Page.addScriptToEvaluateOnNewDocument`. Calls send a short expression (`window.__samen.method(...)`); the full script source is sent only when the engine is missing, once, and the call is retried. Sending the source on every call cost a ~25 KB parse per action.
- `type` focuses and then inserts in two commands, not pipelined: `Input.insertText` is an input event, and Chrome can handle it before a `Runtime.evaluate` queued just before it (pipelining lost text in measurement, 18 of 20 inserts).
- `evaluate` probes once per document whether the page uses `scroll-behavior: smooth` on `html`/`body`. The probe is a separate `Runtime.evaluate` sent ahead of the expression on the same ordered session (no extra round trip, its answer arrives first), and it reads inline styles and same-origin stylesheet rules only: `getComputedStyle` forced a style recalculation on a fresh document (about 1.5 ms on the first evaluate after a navigation). Cross-origin stylesheets cannot be read, so for those the probe falls back to `getComputedStyle`. Only smooth pages get the instant-scroll style around the expression; other pages get the expression alone (measured ~0.3 ms above the floor). A page that sets smooth scrolling from script after the probe, or from a cross-origin stylesheet that is only read after it, is not covered.
- Enable only needed CDP domains (Page, Runtime; Network only if needed).
- JPEG for images.
- Floors: `navigate`, `screenshot` and `evaluate` right after a load are bounded by Chrome (see the eval report); Samen adds about 1 ms on top of them.

### Screencast

- Per box: `Page.startScreencast({ format: 'jpeg', quality, maxWidth, maxHeight, everyNthFrame })`, started **only while at least one viewer is subscribed**.
- Every frame is acked with `Page.screencastFrameAck`.
- A JPEG still of the viewport (`Page.captureScreenshot`, `fromSurface: true`) is captured on subscribe, after each load and after each action, at most every 150 ms. Live frames are dropped until the first still arrives, because the first screencast frame of a static page can be black. `fromSurface: false` returns black on static pages, so it is not used.
- Emitted as `box:frame`.

---

## Apps (PWAs)

An installed app is a web page, usually a PWA, that Samen boots in a can (`packages/core/src/apps.ts`, `AppStore`).

- **Install:** the page is fetched with Node `fetch` (redirects followed, 10 s timeout, desktop user agent). Its `<link rel="manifest">` is parsed (BOM tolerated). `start_url` and `scope` are resolved against the manifest URL. Defaults are the page URL and its directory. Name is `name`, then `short_name`, then the page `<title>`, then the host. The icon is ranked: manifest icons first (purpose `any` or unset, then size closest to ≥192 px, PNG/WebP/SVG first), then page icon links, then `/favicon.ico`. Up to four candidates are tried, each at most 2 MB. A page with no manifest installs too.
- **Storage:** `<dataDir>/apps.json` (`{ version, apps }`) and icons at `<dataDir>/apps/<id>/icon.<ext>`. Stored by the daemon only.
- **Launch:** a can with `appId` set, navigated to `startUrl` (`load`). Profile `app-<id>` (persistent) when `persist` is on, regardless of `persistProfiles`; otherwise a temp profile. Every tab of an app can gets `Emulation.setEmulatedMedia` `display-mode` (the manifest display when standalone, fullscreen or minimal-ui, else standalone) and a script that stops `beforeinstallprompt`, so pages behave as installed. Service workers are not disabled. `lastLaunchedAt` is recorded. `runningCanId` is derived from the open cans, so it clears when the can closes. Concurrent launches of one app share one can.
- **App mode in an existing can:** `BoxManager.openApp(canId, {appId?, url?})` (`url` installs first through `AppStore.install` when no installed app has that start URL). The can keeps its own profile. `Box.enterApp` sets the can's `appId` and applies the same display-mode emulation and install-prompt script to every current tab (`Page.addScriptToEvaluateOnNewDocument` identifiers are kept per tab, and the script is also run on the current document). The active tab then navigates to `startUrl`. A can already in app mode for another app switches. A dedicated app can (`AppStore.launch`) refuses the switch. `BoxManager.closeApp(canId)` (`Box.leaveApp`) removes the scripts with `Page.removeScriptToEvaluateOnNewDocument`, resets emulated media, restores `matchMedia` on each open page, and sets `appId` to null. Leaving the app's scope does not end app mode; only `closeApp` or closing the can does. A dedicated can is told apart from app-mode cans by the `dedicated` flag in the manager, not by `appId` alone.
- **Running cans:** `AppInfo.runningCanId` is the dedicated can. `AppInfo.openCanIds` lists every can with that `appId`. `BoxManager.canIdsForApp(appId)` derives both. `box:created`, `box:updated` (including `appId` changes) and `box:closed` call `AppStore.syncRunning()`, which emits `changed` only when the running set differs.
- **Events:** `AppStore` emits `changed`, which the daemon broadcasts as `apps:changed`. `AppStore` is `BoxManager.apps`.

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
| POST | `/boxes` | Body `{name?, profile?, chromeProfile?}`. `profile` and `chromeProfile` cannot be combined (400). |
| DELETE | `/boxes/:id` | |
| POST | `/boxes/:id/app` | Body `{appId?, url?}` (exactly one). Runs an installed app in this can (see Apps). Returns `BoxInfo`. 400 for a bad target, 404 for an unknown can or app, 409 for a dedicated app can. |
| DELETE | `/boxes/:id/app` | Returns the can from app mode to normal browsing. Returns `BoxInfo`. 409 for a dedicated app can. |
| GET | `/boxes/:id/logs` | Last 200 actions of a box, oldest first: `{ logs: [{ boxId, action, ms, ok, error?, at }] }`. |
| GET | `/apps` | `{ apps: AppInfo[] }` |
| POST | `/apps` | Body `{url}`. Installs an app, or returns the existing one for the same start URL. Returns `AppInfo`. 400 for a bad URL, 502 if the page, manifest or fetch fails. |
| PUT | `/apps/:id` | Body `{name?, persist?}`. Returns `AppInfo`. |
| DELETE | `/apps/:id` | Closes the app's running can, deletes its profile if it is saved and not in use, deletes the app. |
| POST | `/apps/:id/launch` | Returns can info (`BoxInfo`). Returns the running can if there is one. |
| GET | `/apps/:id/icon` | `{ mime, data }` (data is base64), or 404 when the app has no icon. |
| POST | `/boxes/:id/action` | Body `{action, args}`. Returns `{ ok, result, ms }` or `{ ok:false, error }`. |
| GET | `/settings` | |
| PUT | `/settings` | Partial merge. |
| GET | `/credentials` | Redacted. |
| POST | `/credentials` | |
| PUT | `/credentials/:id` | Password optional; omitted keeps the old one. |
| DELETE | `/credentials/:id` | |
| GET | `/profiles` | |
| DELETE | `/profiles/:name` | |
| GET | `/chrome-profiles` | `{ available, profiles: ChromeProfileInfo[] }`: `dir`, `name`, `email`, `imported`, `importedAt`, `sizeBytes`, `skipped`, `inUse`. |
| POST | `/chrome-profiles/:dir/import` | Imports or refreshes a Chrome profile. Returns its entry. 404 if Chrome has no such profile, 409 while a can uses it. |
| DELETE | `/chrome-profiles/:dir` | Removes the import. 409 while a can uses it. |

### WebSocket

- Path `/events?token=...`, package `ws`.
- Pushes `{type: 'box:created' | 'box:updated' | 'box:closed' | 'box:log', ...}`.
- Pushes `{type: 'apps:changed', apps: AppInfo[]}` after any app install, update, remove or launch, and when a can running an app opens, closes, or enters or leaves app mode.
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
- Tools: `can_create`, `can_list`, `can_close`, `navigate`, `snapshot`, `click`, `type`, `press`, `scroll`, `select_option`, `hover`, `screenshot` (image content), `evaluate`, `back`, `forward`, `reload`, `wait_for`, `tabs_list`, `tab_switch`, `login`, `credentials_list` (redacted), `chrome_profiles_list` (no secrets), `app_list`, `app_install`, `app_launch`, `app_open`, `app_close`, `app_remove`.
- Every can action takes `can_id`.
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
- **Your Chrome:** one row per Chrome profile (name, email, imported time and size, skipped-files note). Import, Refresh and Remove, with a loading state while copying. "New cans start from" picks Clean profile or an imported profile (`defaultChromeProfile`). The full-screen toolbar shows "Chrome · name" for a can started from one.
- **General:** headless toggle, max boxes, MCP config snippet with a copy button.

The UI must follow the project's taste skill in `.claude/skills/`.

---

## Tests

- `test/*.test.mjs`, using `node:test`.
- Local fixture pages in `test/fixtures`, served from `127.0.0.1`.
- Temp `SAMEN_HOME`.
- Never real sites or real credentials.
