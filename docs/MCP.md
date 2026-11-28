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

Every box action takes `box_id` (returned by `box_create`). Arguments marked optional may be omitted. Where a tool takes `ref` or `selector`, prefer `ref` (the `[N]` number from the latest snapshot).

Action results are text: the first line is `ok <action> <ms>ms` or `error: <message>`, then compact JSON of the result, then the page snapshot when one is returned. Failed actions set `isError`.

| Tool | Arguments | Notes |
|---|---|---|
| `box_create` | `name?`, `profile?` | Opens an isolated box. `profile` reuses saved state only if profile saving is enabled in Samen settings. Returns box info JSON. |
| `box_list` | none | Lists open boxes. |
| `box_close` | `box_id` | Closes a box. |
| `navigate` | `box_id`, `url`, `wait_until?` (`load`, `domcontentloaded`, `none`), `snapshot?` (default true) | Loads a URL. |
| `snapshot` | `box_id`, `max_chars?` | Returns the page as text. Interactive elements appear as `[N] role "name" ...`. Plain text only. |
| `click` | `box_id`, `ref?`, `selector?`, `snapshot?` (default true) | Clicks an element. |
| `type` | `box_id`, `text`, `ref?`, `selector?`, `clear?` (default true), `submit?` (default false), `snapshot?` (default true) | Types into an input. |
| `press` | `box_id`, `key`, `snapshot?` (default false) | Presses a key, e.g. `Enter`, `Tab`, `Escape`, `ArrowDown`. |
| `scroll` | `box_id`, `direction?` (`up`, `down`, `left`, `right`), `amount?` (px), `ref?` | Scrolls the page or an element. |
| `select_option` | `box_id`, `value`, `ref?`, `selector?` | Chooses a `<select>` option by value or label. |
| `hover` | `box_id`, `ref?`, `selector?` | Hovers an element. |
| `screenshot` | `box_id`, `full_page?` (default false), `quality?` (1-100) | Returns a JPEG as image content. |
| `evaluate` | `box_id`, `expression` | Runs JavaScript and returns the JSON value. |
| `back` | `box_id` | History back. |
| `forward` | `box_id` | History forward. |
| `reload` | `box_id` | Reloads the page. |
| `wait_for` | `box_id`, `text?`, `selector?`, `timeout_ms?` (default 10000) | Waits for text or a selector. |
| `tabs_list` | `box_id` | Lists tabs. |
| `tab_switch` | `box_id`, `index` | Activates a tab. |
| `login` | `box_id`, `credential_id?`, `snapshot?` (default true) | Signs in with a credential stored in Samen for the current site. The password is never returned. |
| `credentials_list` | none | Lists stored credentials (id, site, label, username). Passwords are never returned. |
