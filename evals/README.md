# Samen vs Playwright: evaluation harness

A repeatable head-to-head of Samen and Playwright doing the same browser work on the same Chrome binary. It measures speed and reliability for each workload and writes a report.

## Run it

From the repository root:

```sh
npm install --prefix evals     # once: installs playwright-core into evals/
npm run evals                  # 3 rounds, full run counts
node evals/run.mjs --rounds 1  # one round, for a quicker look
CHROME_PATH=/path/to/chrome.exe node evals/run.mjs --round 2 --runs 20   # one round only (CI does this)
node evals/mcp-track.mjs --rounds 3 --runs 20                              # MCP track (Samen MCP, Playwright MCP, chrome-devtools-mcp, agent-browser)
node evals/merge-results.mjs evals/results/ci && node evals/build-competitors.mjs   # merge rounds, write results/competitors.md

## CI (the supported way to get numbers)

Benchmarks run in GitHub Actions (`.github/workflows/evals.yml`) on `windows-latest`, not on a developer machine. Run them with **Actions, evals, Run workflow**, or let a push that touches `packages/**` or `evals/**` run a 2-round pass. Each round runs in its own job, library and MCP tracks in parallel, and a final job merges them into `results/latest.md`, `results/competitors-mcp.json` and `results/competitors.md`. Raw data is in the run's artifacts.

`CHROME_PATH` must point to a Chrome binary. CI finds Chrome on the runner and falls back to `browser-actions/setup-chrome`. `--runs N` scales every per-workload count by N/20.

`COMPETITORS.md` lists the tools, what each is, and which were tested and why others were skipped.
```

Options:

| Flag | Effect |
|---|---|
| `--rounds N` | Repeat the whole suite N times (default 3). Results are pooled. |
| `--quick` | Cut run counts to about 3 (cold start and parallel: 2 and 1). For checking the harness only, not for numbers. |
| `--only a,b` | Run only the listed workload ids, for example `--only click,type`. Web track is skipped. |
| `--no-web` | Skip the real-web track (example.com and sparky.llc). |

Requirements: Windows with Chrome at `C:\Program Files\Google\Chrome\Application\chrome.exe`, and Node 20 or later (tested with Node 26). Playwright browsers are not downloaded. Both systems launch the Chrome above, headless, at 1280×800.

## Outputs

- `evals/results/<timestamp>.json`: meta (machine, versions, git hash), a summary, and every raw iteration record.
- `evals/results/latest.md`: the readable report, with headline latency table, startup and parallel results, snapshot size comparison, real-web track, errors, method and caveats.

## What is compared

Both systems run the same steps and assertions. Timing covers only the action. Setup and assertion run untimed.

Local fixtures (served from `evals/fixtures` and `test/fixtures`): cold start, navigate, snapshot (form and a ~3k-node long page), click, type 40 characters, login flow, SPA wait, shadow DOM click, screenshot, evaluate, popup tab, and five parallel browsers.

Samen-only bonus: one-call `login` with a vault credential.

Real-web track (network-dependent, reported separately): navigate plus full snapshot on `https://example.com/` and `https://sparky.llc/`.

## How it is built

- `run.mjs` sets `SAMEN_HOME` to a fresh temp directory and `SAMEN_CHROME_PATH` before it imports `packages/core/dist/index.js`. The daemon on port 47821 is never contacted, and the user's Samen data is not read or written.
- `lib/drivers.mjs`: the Samen adapter (one in-process `BoxManager` per session) and the Playwright adapter (`chromium.launch` with `executablePath`). Both expose the same session methods.
- `lib/workloads.mjs`: workload definitions and the runner. It warms up once, runs each iteration as setup (untimed), act (timed) and check (untimed), and enforces a 30 s timeout per step.
- `lib/rss.mjs`: working-set sampling for the parallel workload. It counts only Chrome trees the harness started: by PID for Samen, and by a unique argv marker for Playwright.
- `lib/report.mjs`: builds the JSON summary and the Markdown report.
- `lib/fixture-server.mjs`: a Node HTTP server on 127.0.0.1 with an ephemeral port.

## Cleanup

At the end, the harness kills only Chrome trees it started that are still alive (`taskkill /T /F` by PID). It never touches the user's Chrome or the Samen daemon. The count is reported as "Leftover Chrome trees killed".

## Caveats

See the Caveats section in `results/latest.md`. The main points: Playwright auto-waits, the snapshot formats differ, `type` maps to `insertText` for Samen and `fill()` for Playwright, and Samen timings exclude the MCP and daemon hops that an agent pays in real use.
