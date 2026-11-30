# Samen MCP server

`samen-mcp` (`packages/mcp`, `@samen/mcp`) is a stdio [Model Context Protocol](https://modelcontextprotocol.io) server. It is a thin client of the Samen daemon: on the first tool call it connects to the daemon, starting it if needed, and it reconnects if the daemon restarts. It never writes anything to stdout except protocol messages.

Build first:

```sh
npm install
npm run build -w @samen/mcp
```

## Register with Claude Code

```sh
claude mcp add samen -- node C:\Users\ANS\Downloads\Samen\packages\mcp\dist\index.js
```

Use the absolute path to `packages/mcp/dist/index.js` on your machine.

## Register with Claude Desktop or another MCP client

Add this to the client's `mcpServers` config (for Claude Desktop: `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "samen": {
      "command": "node",
      "args": ["C:\Users\ANS\Downloads\Samen\packages\mcp\dist\index.js"]
    }
  }
}
```

On macOS or Linux, use a path such as `/home/you/Samen/packages/mcp/dist/index.js`.

## Tools

Every can action takes `can_id` (returned by `can_create`). Arguments marked optional may be omitted. Where a tool takes `ref` or `selector`, prefer `ref` (the `[N]` number from the latest snapshot).

Action results are text: the first line is `ok <action> <ms>ms` or `error: <message>`, then compact JSON of the result, then the page snapshot when one is returned. Failed actions set `isError`.

| Tool | Arguments | Notes |
|---|---|---|
| `can_create` | `name?`, `profile?`, `chrome_profile?` | Opens an isolated can. `profile` reuses saved state only if profile saving is enabled in Samen settings. `chrome_profile` starts the can from the user's imported Chrome profile (logged-in sessions, extensions); see `chrome_profiles_list`. Without either, the default for new cans applies (Settings, Your Chrome). Returns can info JSON, with `chromeProfile` set for such cans. |
| `can_list` | none | Lists open cans. |
| `can_close` | `can_id` | Closes a can. |
| `navigate` | `can_id`, `url`, `wait_until?` (`load`, `domcontentloaded`, `none`), `snapshot?` (default true) | Loads a URL. |
| `snapshot` | `can_id`, `max_chars?` | Returns the page as text. Interactive elements appear as `[N] role "name" ...`. Plain text only. |
| `click` | `can_id`, `ref?`, `selector?`, `snapshot?` (default true) | Clicks an element. |
| `type` | `can_id`, `text`, `ref?`, `selector?`, `clear?` (default true), `submit?` (default false), `snapshot?` (default true) | Types into an input. |
| `press` | `can_id`, `key`, `snapshot?` (default false) | Presses a key, e.g. `Enter`, `Tab`, `Escape`, `ArrowDown`. |
| `scroll` | `can_id`, `direction?` (`up`, `down`, `left`, `right`), `amount?` (px), `ref?` | Scrolls the page or an element. |
| `select_option` | `can_id`, `value`, `ref?`, `selector?` | Chooses a `<select>` option by value or label. |
| `hover` | `can_id`, `ref?`, `selector?` | Hovers an element. |
| `screenshot` | `can_id`, `full_page?` (default false), `quality?` (1-100) | Returns a JPEG as image content. |
| `evaluate` | `can_id`, `expression` | Runs JavaScript and returns the JSON value. |
| `back` | `can_id` | History back. |
| `forward` | `can_id` | History forward. |
| `reload` | `can_id` | Reloads the page. |
| `wait_for` | `can_id`, `text?`, `selector?`, `timeout_ms?` (default 10000) | Waits for text or a selector. |
| `tabs_list` | `can_id` | Lists tabs. |
| `tab_switch` | `can_id`, `index` | Activates a tab. |
| `login` | `can_id`, `credential_id?`, `snapshot?` (default true) | Signs in with a credential stored in Samen for the current site. The password is never returned. |
| `credentials_list` | none | Lists stored credentials (id, site, label, username). Passwords are never returned. |
| `chrome_profiles_list` | none | Lists the user's Chrome profiles: `chrome_profile` (the value for `can_create`), `name`, `imported`, `importedAt`, `inUse` and `skipped` (files Chrome held open, e.g. cookies while Chrome runs). Shows no emails, cookies or other profile data. |

### Apps (PWAs)

Installed web apps. Launching one opens a can with the app's own profile. Use the returned can `id` with the can tools above.

| Tool | Arguments | Notes |
|---|---|---|
| `app_list` | none | Lists installed apps with `id`, `name`, `startUrl`, `runningCanId` (the app's own can, null when not running), and `openCanIds` (every can running it). |
| `app_install` | `url` | Installs a web app from its page URL. Returns the app. A start URL that is already installed returns the existing app. |
| `app_launch` | `app_id` | Opens the app in a new can with the app's own saved data and returns can info. If the app is already running, returns its existing can. |
| `app_open` | `can_id`, `app_id?` or `url?` | Runs an installed app (or a web app `url`, installed first if needed) inside an existing can, as an installed app: standalone display, no install prompt. The can keeps its own profile. Returns can info. Use `app_launch` for a fresh can with the app's data. |
| `app_close` | `can_id` | Returns the can from app mode to normal browsing (undoes `app_open`). The can stays open. Returns can info. |
| `app_remove` | `app_id` | Closes the app's own can, returns other cans running it to normal browsing, deletes its saved profile, and uninstalls it. |
