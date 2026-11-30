# MCP track: what an agent experiences

Generated 2026-11-30T12:40:58.700Z. 2 round(s), 10 runs per workload (one untimed warm-up each), 10 fresh-server startups per round. Latency is milliseconds: median and p95 over successful runs pooled across rounds. Tokens are approximate (characters / 4) for text results. Screenshot images are not text: their size is shown as base64 characters and is not a token count.

## Startup: spawn to first page ready

| Tool | Median ms | p95 ms | Success | Calls to first page | First result ~tokens |
|---|---:|---:|---:|---:|---:|
| Samen (MCP) | 2883.5 | 4197.4 | 100% (20/20) | 2 | 93 |

## Workload: navigate

| Tool | Task median ms | Task p95 ms | Success | Calls | Tokens in results (~) | Per-call median ms (op: ms / tokens) |
|---|---:|---:|---:|---:|---:|---|
| Samen (MCP) | 59.6 | 87.1 | 100% | 1 | 93 | navigate: 59.6 / 93 |

## Workload: snapshot

| Tool | Task median ms | Task p95 ms | Success | Calls | Tokens in results (~) | Per-call median ms (op: ms / tokens) |
|---|---:|---:|---:|---:|---:|---|
| Samen (MCP) | 8.3 | 18.5 | 100% | 1 | 68 | snapshot: 8.3 / 68 |

## Workload: snapshot-long

| Tool | Task median ms | Task p95 ms | Success | Calls | Tokens in results (~) | Per-call median ms (op: ms / tokens) |
|---|---:|---:|---:|---:|---:|---|
| Samen (MCP) | 77.4 | 99.6 | 100% | 1 | 3008 | snapshot: 77.4 / 3008 |

## Workload: click

| Tool | Task median ms | Task p95 ms | Success | Calls | Tokens in results (~) | Per-call median ms (op: ms / tokens) |
|---|---:|---:|---:|---:|---:|---|
| Samen (MCP) | 13.1 | 19.5 | 100% | 1 | 82 | click: 13.1 / 82 |

## Workload: type

| Tool | Task median ms | Task p95 ms | Success | Calls | Tokens in results (~) | Per-call median ms (op: ms / tokens) |
|---|---:|---:|---:|---:|---:|---|
| Samen (MCP) | 13.8 | 19.0 | 100% | 1 | 89 | type: 13.8 / 89 |

## Workload: screenshot

| Tool | Task median ms | Task p95 ms | Success | Calls | Tokens in results (~) | Per-call median ms (op: ms / tokens) |
|---|---:|---:|---:|---:|---:|---|
| Samen (MCP) | 43.0 | 60.9 | 100% | 1 | 5 | screenshot: 43.0 / 5 |

## Workload: login-flow

| Tool | Task median ms | Task p95 ms | Success | Calls | Tokens in results (~) | Per-call median ms (op: ms / tokens) |
|---|---:|---:|---:|---:|---:|---|
| Samen (MCP) | 191.1 | 376.3 | 100% | 7 | 274 | navigate: 58.3 / 62; snapshot: 6.7 / 37; type-email: 12.8 / 54; type-password: 14.2 / 55; click-submit: 85.2 / 30; wait-welcome: 7.9 / 19; snapshot-after: 7.1 / 17 |

## Skipped

- none (every tool and workload ran in full)

## Method and caveats

- Each tool runs as its own stdio MCP server through the official `@modelcontextprotocol/sdk` client. Samen runs `packages/mcp/dist/index.js` with a temp `SAMEN_HOME` and a random `SAMEN_PORT`; its daemon is per-server.
- agent-browser has no MCP mode: each call is one CLI process (native binary from its npm platform package) with `AGENT_BROWSER_SESSION` set. Its wall time includes process start on every call, which is what a shell-based agent pays.
- Refs are read from the latest snapshot, as an agent does. Each tool uses its own default arguments: Samen `navigate` returns a snapshot by default, so its navigate results are larger; Playwright MCP writes its snapshot to a file and returns a short summary, but the `browser_snapshot` call returns the YAML inline.
- `type` is `fill`-style for every tool (clear and set). Checks (title, value, text, URL) run after each timed call through each tool's own evaluate call, and are not timed or counted.
- Startup includes the MCP handshake and the first page load. Browser launch happens inside the first call for Playwright MCP and chrome-devtools-mcp.
- Screenshots: each tool uses its default format and quality where the flag exists; agent-browser saves a file, so its text output is small but the agent must open the file to see it.
