# Samen vs other browser tools: competitors report

Generated 2026-11-30T15:25:24.457Z. Library track: `2026-11-30T15-25-24-286Z.json`, 2 round(s), 20 runs per workload. MCP track: 2 round(s), 20 runs per workload.

**Ratio** = Samen median ÷ best other tool median (for that row). Below 1.00×: Samen is faster and **leads**. Above 1.00×: Samen is slower and is **beaten**. Raw CDP floor is a measured lower bound, shown for context only, and is not counted as a competitor. Latency in ms, medians over successful runs pooled across rounds.

See `evals/COMPETITORS.md` for what each tool is, and which were tested and which were skipped.

## Library track (same Chrome, local fixtures)

### Where Samen is beaten

| Workload | Samen | Best other | Best other tool | Samen ÷ best other |
|---|---:|---:|---|---:|
| Can create with warm pool (2 pre-launched): create to first page loaded | 2529.1 | 480.5 | Playwright | **5.26×** |
| Parallel, Samen with warm pool 4 (the settings maximum; 4 pooled + 1 launched) | 8592.0 | 2748.2 | Playwright | **3.13×** |
| Login flow: login.html to account.html (type, type, click) | 941.4 | 306.2 | Playwright | **3.07×** |
| Cold start: launch to first page loaded | 1291.6 | 480.5 | Playwright | **2.69×** |
| Parallel, Samen with warm pool 2 (default): 5 cans, pool full before the clock | 7291.9 | 2748.2 | Playwright | **2.65×** |
| Parallel: 5 browsers, navigate + snapshot + click (wall time) | 6034.8 | 2748.2 | Playwright | **2.20×** |
| Evaluate 1+1 (round trip) | 4.7 | 4.4 | Puppeteer | **1.07×** |

### Where Samen leads

| Workload | Samen | Best other | Best other tool | Samen ÷ best other |
|---|---:|---:|---|---:|
| Click button inside open shadow DOM | 7.0 | 55.3 | Playwright | 0.13× |
| Click #go on form.html | 7.3 | 56.2 | Playwright | 0.13× |
| Snapshot / ariaSnapshot: long page (~3k DOM nodes) | 47.7 | 212.7 | Playwright | 0.22× |
| Type 40 chars into #email | 6.3 | 23.8 | Playwright | 0.26× |
| Agent task: navigate, snapshot, type 2 fields, click, wait for result, snapshot | 70.4 | 147.5 | Playwright | 0.48× |
| Popup: click target=_blank link, switch tab, read title | 77.6 | 119.0 | Playwright | 0.65× |
| Viewport screenshot, JPEG q70 | 29.9 | 44.0 | Playwright | 0.68× |
| Snapshot / ariaSnapshot: form.html | 5.2 | 5.8 | Puppeteer | 0.90× |
| Navigate to form.html | 20.4 | 21.8 | Puppeteer | 0.94× |
| Wait for dynamic content (SPA renders at 300 ms) | 316.3 | 331.8 | Playwright | 0.95× |

### Full library table

| Workload | Samen | Playwright | Puppeteer | Raw CDP floor (context) | Samen success | Samen ÷ best other |
|---|---:|---:|---:|---:|---:|---:|
| Cold start: launch to first page loaded | 1291.6 | 480.5 | 1311.8 | 1593.9 | 20/20 | 2.69× |
| Can create with warm pool (2 pre-launched): create to first page loaded | 2529.1 | 480.5 | n/a | 1593.9 | 20/20 | 5.26× |
| Navigate to form.html | 20.4 | 22.6 | 21.8 | 20.8 | 40/40 | 0.94× |
| Snapshot / ariaSnapshot: form.html | 5.2 | 28.1 | 5.8 | n/a | 40/40 | 0.90× |
| Snapshot / ariaSnapshot: long page (~3k DOM nodes) | 47.7 | 212.7 | 317.4 | n/a | 40/40 | 0.22× |
| Click #go on form.html | 7.3 | 56.2 | 61.0 | 6.3 | 40/40 | 0.13× |
| Type 40 chars into #email | 6.3 | 23.8 | 94.0 | 6.0 | 40/40 | 0.26× |
| Login flow: login.html to account.html (type, type, click) | 941.4 | 306.2 | 1144.4 | 951.3 | 20/20 | 3.07× |
| Wait for dynamic content (SPA renders at 300 ms) | 316.3 | 331.8 | 332.1 | 316.1 | 40/40 | 0.95× |
| Click button inside open shadow DOM | 7.0 | 55.3 | n/a | n/a | 40/40 | 0.13× |
| Viewport screenshot, JPEG q70 | 29.9 | 44.0 | 45.8 | 30.4 | 40/40 | 0.68× |
| Evaluate 1+1 (round trip) | 4.7 | 5.4 | 4.4 | 4.0 | 200/200 | 1.07× |
| Popup: click target=_blank link, switch tab, read title | 77.6 | 119.0 | 119.6 | n/a | 20/20 | 0.65× |
| Agent task: navigate, snapshot, type 2 fields, click, wait for result, snapshot | 70.4 | 147.5 | 250.4 | 67.1 | 40/40 | 0.48× |
| Parallel: 5 browsers, navigate + snapshot + click (wall time) | 6034.8 | 2748.2 | 6376.2 | 5883.4 | 6/6 | 2.20× |
| Parallel, Samen with warm pool 2 (default): 5 cans, pool full before the clock | 7291.9 | 2748.2 | n/a | 5883.4 | 6/6 | 2.65× |
| Parallel, Samen with warm pool 4 (the settings maximum; 4 pooled + 1 launched) | 8592.0 | 2748.2 | n/a | 5883.4 | 6/6 | 3.13× |

## MCP track (what an agent experiences: task time)

### Where Samen is beaten

| Workload | Samen | Best other | Best other tool | Samen ÷ best other |
|---|---:|---:|---|---:|
| screenshot | 39.5 | 24.1 | @playwright/mcp | **1.63×** |

### Where Samen leads

| Workload | Samen | Best other | Best other tool | Samen ÷ best other |
|---|---:|---:|---|---:|
| type | 4.9 | 24.1 | agent-browser (MCP mode) | 0.20× |
| click | 5.5 | 24.1 | agent-browser (MCP mode) | 0.23× |
| snapshot-long | 31.8 | 112.5 | @playwright/mcp | 0.28× |
| login-flow | 78.5 | 232.1 | agent-browser (MCP mode) | 0.34× |
| navigate | 22.6 | 43.3 | agent-browser (CLI) | 0.52× |
| snapshot | 2.8 | 4.3 | chrome-devtools-mcp | 0.64× |

### Startup and per-task detail

| Row | Tool | Median ms | Successful runs | Calls | Tokens in results (~) |
|---|---|---:|---:|---:|---:|
| Startup: spawn to first page | Samen (MCP) | 1795.4 | 20/20 | - | - |
| Startup: spawn to first page | @playwright/mcp | 831.5 | 20/20 | - | - |
| Startup: spawn to first page | chrome-devtools-mcp | 1916.6 | 20/20 | - | - |
| Startup: spawn to first page | agent-browser (CLI) | 1900.0 | 20/20 | - | - |
| Startup: spawn to first page | agent-browser (MCP mode) | 1931.3 | 20/20 | - | - |
| navigate | Samen (MCP) | 22.6 | 40/40 | 1 | 93 |
| navigate | @playwright/mcp | 47.0 | 40/40 | 1 | 61 |
| navigate | chrome-devtools-mcp | 128.4 | 40/40 | 1 | 36 |
| navigate | agent-browser (CLI) | 43.3 | 40/40 | 1 | 13 |
| navigate | agent-browser (MCP mode) | 44.8 | 40/40 | 1 | 3 |
| snapshot | Samen (MCP) | 2.8 | 40/40 | 1 | 68 |
| snapshot | @playwright/mcp | 6.3 | 40/40 | 1 | 192 |
| snapshot | chrome-devtools-mcp | 4.3 | 40/40 | 1 | 166 |
| snapshot | agent-browser (CLI) | 26.1 | 40/40 | 1 | 136 |
| snapshot | agent-browser (MCP mode) | 24.4 | 40/40 | 1 | 95 |
| snapshot-long | Samen (MCP) | 31.8 | 40/40 | 1 | 3008 |
| snapshot-long | @playwright/mcp | 112.5 | 40/40 | 1 | 44196 |
| snapshot-long | chrome-devtools-mcp | 239.8 | 40/40 | 1 | 29857 |
| snapshot-long | agent-browser (CLI) | 222.3 | 40/40 | 1 | 32945 |
| snapshot-long | agent-browser (MCP mode) | n/a | 0/40 | - | - |
| click | Samen (MCP) | 5.5 | 40/40 | 1 | 82 |
| click | @playwright/mcp | n/a | 0/40 | - | - |
| click | chrome-devtools-mcp | 259.0 | 40/40 | 1 | 9 |
| click | agent-browser (CLI) | 28.6 | 40/40 | 1 | 2 |
| click | agent-browser (MCP mode) | 24.1 | 40/40 | 1 | 110 |
| type | Samen (MCP) | 4.9 | 40/40 | 1 | 89 |
| type | @playwright/mcp | n/a | 0/40 | - | - |
| type | chrome-devtools-mcp | 283.1 | 40/40 | 1 | 9 |
| type | agent-browser (CLI) | 27.2 | 40/40 | 1 | 2 |
| type | agent-browser (MCP mode) | 24.1 | 40/40 | 1 | 110 |
| screenshot | Samen (MCP) | 39.5 | 40/40 | 1 | 5 |
| screenshot | @playwright/mcp | 24.1 | 40/40 | 1 | 87 |
| screenshot | chrome-devtools-mcp | 27.5 | 40/40 | 1 | 12 |
| screenshot | agent-browser (CLI) | 55.0 | 40/40 | 1 | 23 |
| screenshot | agent-browser (MCP mode) | 45.3 | 40/40 | 1 | 20 |
| login-flow | Samen (MCP) | 78.5 | 40/40 | 7 | 274 |
| login-flow | @playwright/mcp | n/a | 0/40 | - | - |
| login-flow | chrome-devtools-mcp | 827.0 | 40/40 | 7 | 237 |
| login-flow | agent-browser (CLI) | 234.7 | 40/40 | 7 | 91 |
| login-flow | agent-browser (MCP mode) | 232.1 | 40/40 | 7 | 378 |

MCP-track startup (spawn to first page, median ms): Samen 1795.4 vs best other @playwright/mcp 831.5.

## Tools

| Tool | Track | Ran in CI | Notes |
|---|---|---|---|
| Samen (in-process BoxManager) | Library | yes | `packages/core/dist`, no daemon or MCP hop |
| Samen (MCP server) | MCP | yes | `packages/mcp/dist/index.js`, temp SAMEN_HOME, warm pool 0 |
| Playwright (playwright-core 1.65.1) | Library | yes | `chromium.launch({ executablePath })` |
| Puppeteer (puppeteer-core 25.19.0) | Library | yes | `puppeteer.launch({ executablePath, headless: true })` |
| Raw CDP floor | Library (context) | yes | direct protocol calls, not a competitor |
| @playwright/mcp 0.0.86 | MCP | yes | `--headless --isolated --executable-path` |
| chrome-devtools-mcp 1.14.0 | MCP | yes | `--headless --isolated --executablePath` |
| agent-browser 0.45.0 (CLI) | MCP | yes | one CLI process per call |
| agent-browser 0.45.0 (`mcp` mode) | MCP | yes | tool names from its docs; eval argument and flag placement unverified until CI |

Method notes: one Chrome binary (`CHROME_PATH`), headless, 1280x800, fresh profile per browser. Samen MCP runs warm pool 0. Tools run one at a time. Results describe this CI runner, not a general claim about any tool.
