# Agent browser tools: survey and what was tested

This file says what each tool is, whether it runs locally or in the cloud, and whether the harness tested it and why or why not. Results live in `results/competitors.md`. Latency and token numbers are measured on the CI runner (see the workflow); nothing here is a benchmark result.

Sources are linked inline. Claims marked *(from knowledge)* were not checked against a source in this pass.

## Tested

### Library track (one Chrome binary, same fixtures, same checks)

| Tool | What it is | Where it runs | Tested | Notes |
|---|---|---|---|---|
| Samen | This repo: per-can Chrome, raw CDP client in `packages/cdp` and `packages/core` | local | yes, in-process `BoxManager`, plus MCP server | The subject of the comparison |
| Playwright (`playwright-core` 1.65.1) | Microsoft browser automation library | local | yes | Baseline in the original harness |
| Puppeteer (`puppeteer-core` 25.19.0) | Google browser automation library on CDP | local | yes | Added in this pass. Snapshot is `page.accessibility.snapshot()`, type is `locator.fill()` |
| Raw CDP floor | Direct protocol calls on the same Chrome | local | yes, as a floor | Not a competitor. It bounds how fast any library can be |

### MCP track (what an agent sees: server start to result)

| Tool | What it is | Where it runs | Tested | Notes |
|---|---|---|---|---|
| Samen MCP (`packages/mcp`) | Samen's MCP server over the daemon | local | yes | Warm pool 0 |
| `@playwright/mcp` 0.0.86 | Playwright's MCP server, accessibility-tree based | local | yes | Snapshot is returned inline or saved to a file, depending on the tool |
| `chrome-devtools-mcp` 1.14.0 | Google's MCP server for Chrome DevTools, aimed at debugging and performance | local | yes | `--isolated`, `--headless`; usage statistics off with `CI=1` |
| agent-browser 0.45.0, CLI | Vercel Labs browser CLI for agents; one command per process, a background daemon per session | local | yes | Each call is a separate process, so wall time includes process start. This is what a shell-based agent pays |
| agent-browser 0.45.0, `mcp` mode | The same binary started as an MCP server over stdio (`agent-browser mcp`) | local | yes, first run in CI | Tool names from the docs: `agent_browser_open`, `_snapshot`, `_click`, `_fill`, `_screenshot`, `_eval`, `_close`. Two details are unverified until the CI run: the `--executable-path` flag position and the `eval` argument name |

Sources:
- agent-browser docs, commands and MCP server section: https://agent-browser.dev/commands
- agent-browser npm package README (local copy, 0.45.0): `evals/node_modules/agent-browser/README.md`
- Comparison of agent-browser and chrome-devtools-mcp: https://alexandrubagu.github.io/blog/chrome-devtools-mcp-vs-agent-browser.html
- Comparison write-up on the tools' different jobs (driving vs debugging): https://stevekinney.com/writing/driving-vs-debugging-the-browser
- Playwright CLI vs MCP write-up: https://betterstack.com/community/guides/ai/playwright-cli-vs-mcp-browser/
- Browser tool comparison including token overhead (figures from third-party benchmarks, not checked here): https://apidog.com/blog/opencode-browse-vs-playwright-mcp-vs-chrome-devtools-mcp-which-browser-mcp-should-you-use
- Overview of Playwright and Puppeteer for agents: https://dev.to/stevengonsalvez/browser-tools-for-ai-agents-part-1-playwright-puppeteer-and-why-your-agent-picked-playwright-k71

Those comparison posts are opinion and vendor-adjacent. Their token-overhead figures are not reproduced here; the MCP track measures tokens directly.

## Skipped

| Tool | What it is | Where it runs | Why it was skipped |
|---|---|---|---|
| Browser Use (open source, and its cloud service) | Python agent library and hosted browser | local library, cloud service | Python stack, and its natural mode is an LLM loop. It does not fit the same-fixture, same-steps comparison without an LLM in the timing path |
| Stagehand (Browserbase) | TypeScript library, AI-driven actions on Playwright | local library, cloud browsers | Its actions call an LLM, so timings would measure the model. Its non-AI API is Playwright underneath, already covered |
| Browserbase, Browserless, Steel and similar hosted browsers | Cloud browser services | cloud | Need accounts and API keys, and run on remote machines, so they cannot share the same Chrome. Excluded to keep the comparison local and reproducible without secrets |
| Selenium and WebDriver BiDi clients | Older W3C automation stacks | local | Not an agent-facing tool, and not the category the user asked about. Left out to keep the run size reasonable *(from knowledge)* |
| Claude in Chrome | Browser extension acting in the user's real Chrome | the user's browser | Not a standalone tool that can be pointed at a fixture on a CI runner. It also uses the user's signed-in profile, so it cannot be measured on the same footing |
| Any cloud LLM-driven "computer use" product | Screen-driven agents | cloud | Measures the model's speed, not the browser layer |

Tools not named above were not surveyed in this pass. Add them here with the reason before adding them to a run.

## Caveats

- Local runs use one Chrome binary. Results are for that binary on the CI runner, not for each tool's default install.
- Samen's MCP row runs with the warm pool off. The library track measures the pool separately.
- The agent-browser MCP row's unverified details are listed above. If the CI run shows errors for that row, the report says so. It does not drop the row.
