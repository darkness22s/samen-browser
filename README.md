<img src="apps/desktop/build/icon.svg" alt="Samen logo" width="72" height="72">

# Samen: browser cans for AI agents

![Samen grid view with live can thumbnails](docs/screenshot.png)

Samen gives AI agents isolated, very fast browser "cans". Each can is a real Chrome instance controlled through Samen's own Chrome DevTools Protocol client, exposed to agents over MCP. A desktop app shows every running can live, so you can watch what an agent is doing, take over a can, or read its action log. Credentials live in an encrypted vault that agents can use but never read.

## Why it is fast

- **Raw CDP over `--remote-debugging-pipe`.** Chrome is driven over a pipe on its stdio, with no WebSocket, no port discovery, and no Playwright or Puppeteer layer in between.
- **Single-round-trip snapshots.** A page snapshot is one `Runtime.evaluate` of an injected engine that walks the DOM, including open shadow roots and same-origin iframes, and returns compact text with stable `[N]` refs.
- **No fixed sleeps.** Actions wait on CDP events (load, navigation start) with timeouts.

Measured on Windows 11 with headless Chrome (numbers from the project's own benchmark):

| Operation | Time |
|---|---|
| Chrome launch | ~0.48 s |
| Can create (launch + attach) | ~0.45 s |
| Navigate (local fixture) | 31–113 ms |
| Snapshot | 2–12 ms |
| Click | ~70 ms |
| Evaluate | ~1 ms |
| CDP round-trip | ~1.5 ms |

## Architecture

```
  AI agent (Claude Code, ...)            Desktop app (Electron)
          │ stdio MCP                           ▲  IPC  │ WebSocket /events
          ▼                                     │       │ (frames, events)
  ┌──────────────┐   HTTP + WS (127.0.0.1,      │       │
  │ samen-mcp    │   bearer token)              │       │
  │ (packages/mcp)├──────────────┐              │       │
  └──────────────┘               ▼              │       │
                        ┌────────────────────────┴───────▼──┐
                        │ Samen daemon (packages/core)      │
                        │ BoxManager · actions · vault ·    │
                        │ profiles · settings · screencast  │
                        └───┬──────────────┬────────────────┘
                            │ pipe (CDP)   │ pipe (CDP)
                            ▼              ▼
                       Chrome can     Chrome can   ...
```

Packages:

- `packages/cdp` (`@samen/cdp`): zero-dependency CDP client and Chrome launcher.
- `packages/core` (`@samen/core`): cans (the `Box` class in code), actions, vault, profiles, screencast, daemon, `ensureDaemon()`, `DaemonClient`.
- `packages/mcp` (`@samen/mcp`): stdio MCP server, a thin client of the daemon.
- `apps/desktop` (`@samen/desktop`): Electron UI, a client of the daemon.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for details.

## Quick start

Requires Node 20 or later and a Chrome, Edge or Chromium install (or set `SAMEN_CHROME_PATH`).

```sh
npm install
npm run build
npm run desktop                       # opens the desktop app; starts the daemon if needed
claude mcp add samen -- node <path>/packages/mcp/dist/index.js
```

Replace `<path>` with the absolute path to this repository. The MCP server starts the daemon on its first tool call if it is not already running.

## Tools

The MCP server exposes can lifecycle, navigation, snapshots, clicks, typing, key presses, scrolling, screenshots, evaluation, tabs and credential login. The full list, arguments and result format are in [docs/MCP.md](docs/MCP.md).

## Credentials

- Stored in `credentials.enc`, encrypted with AES-256-GCM, in the data directory.
- The 32-byte key is in `vault.key`, created with owner-only permissions.
- Agents can only call `login` with a stored credential. Passwords are never returned by any API, log, or error.
- **Caveat:** the key file sits next to the vault. Anyone who can read your user account's data directory can decrypt the vault. Samen protects against agents and other programs' output, not against someone with access to your account.

## Browser profiles

Off by default. Turn on "Save browser profiles" in settings (or `persistProfiles`) to keep cookies and logins between sessions. A saved profile is per name and can be used by one open can at a time. Without it, every can uses a temporary profile that is deleted when the can closes.

## Your Chrome profile

A can can start from your everyday Chrome profile instead of a clean one. It keeps your logins, cookies, extensions and settings, and it still runs headless, with no window in the taskbar.

- **Import.** In Settings, Profiles, Your Chrome, click **Import** next to a profile. Samen copies the profile into `<data directory>/chrome/<profile>/` and reads only the Chrome folder. Your Chrome profile is never changed, and Chrome is never pointed at its own folder (Chrome 136+ refuses remote debugging there).
- **What is copied.** Preferences, cookies, local and session storage, IndexedDB, extensions and their data, bookmarks, history and favicons. **Not** copied: saved passwords, autofill and payment data, caches, crash data and open-tab sessions. Chrome's cookie file is locked while Chrome runs, so those logins are skipped. Settings then says so: close Chrome, then **Refresh**.
- **Using it.** Agents pass `chrome_profile` to `can_create` (see `chrome_profiles_list`). The first can for an import runs in the import, so its changes stay there. More cans at the same time get a clone of the import, with the first can's cookies copied over. Extensions load in these cans.
- **Default for new cans.** Settings, Profiles, Your Chrome, **New cans start from** picks **Clean profile** or one of your imported profiles. Cans opened without a profile (from the desktop or by an agent without `profile` or `chrome_profile`) then start from it. An explicit profile always wins. App cans keep their own profile.
- **Refresh and remove.** **Refresh** replaces the copy with a new one. **Remove** deletes it (cans that are open keep theirs). Both are refused while a can uses the copy.

Import is a copy, so changes Chrome makes after the import do not appear in cans until you refresh.

## Apps (PWAs)

An app is a web page you install by URL, usually a Progressive Web App. Samen reads the page's manifest for the name, start URL, scope, colors and the best icon. A page without a manifest installs too, using its title and icon link (or `/favicon.ico`). Launching an app opens its start URL in a new can.

- Install, list, rename, launch and remove apps from the desktop app or with the `app_*` MCP tools.
- Installing the same start URL twice returns the existing app.
- Each app has its own profile, `app-<id>`, and keeps its logins and service worker between launches when **Keep login** is on (the default). This applies even when "Save browser profiles" is off, because installing an app is your explicit opt-in for that app. Turn Keep login off for a temporary profile.
- Launching an app that is already running returns its can instead of opening a second one.
- Removing an app closes its can and deletes its saved profile. Icons and metadata live in `apps.json` and `apps/<id>/` in the data directory.
- Only http and https URLs are accepted. Installing reads the page, its manifest and one icon, each with a 10 s timeout.

**Run an app in an existing can.** Any can can run an installed app as an installed app: standalone display and no install prompt, on its own profile. In the desktop app, the app's options menu (⋯) has **Open in a can** with the open cans. Agents use `app_open` with a `can_id` and either an `app_id` or a web app `url` (installed first if needed). Undo it with **Exit app** in the can's toolbar, or `app_close`. The can and its tabs stay open. App mode ends only when you exit it or close the can. Leaving the app's scope does not end it.

## Data directory

| Platform | Location |
|---|---|
| Windows | `%APPDATA%\Samen` |
| macOS | `~/Library/Application Support/Samen` |
| Linux | `~/.config/samen` |

## Environment variables

| Variable | Purpose |
|---|---|
| `SAMEN_HOME` | Overrides the data directory. Use a temporary directory for tests. |
| `SAMEN_PORT` | Preferred daemon port (default 47821; the next 20 ports are tried if busy). |
| `SAMEN_CHROME_PATH` | Chrome executable to use instead of the auto-detected one. |

## Security

- The daemon listens on `127.0.0.1` only.
- Every HTTP and WebSocket request needs a bearer token (32 random bytes, stored in `daemon.json` with owner-only permissions). The desktop renderer never sees it.
- Requests with a foreign `Origin` or a `Host` other than `127.0.0.1` or `localhost` are rejected.
- Cans are isolated Chrome processes with temporary profiles unless you opt in to saved profiles.

## Development and testing

```sh
npm run build        # all workspaces, in dependency order: cdp, core, mcp, desktop
npm test             # node --test test/
```

Tests use a temporary `SAMEN_HOME`, a random `SAMEN_PORT`, and local fixture pages served from `127.0.0.1`. They never touch real sites or real credentials. The desktop screenshots in `docs/` are produced by capture mode (`SAMEN_CAPTURE`, `SAMEN_CAPTURE_VIEW`).

## License

MIT. See [LICENSE](LICENSE).
