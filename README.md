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
