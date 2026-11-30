# Samen vs Playwright: evaluation report

Generated 2026-11-30T15:01:44.652Z. 2 round(s), full run counts.

Latency is in milliseconds. Medians and p95 use successful iterations only, pooled across all rounds.

- **Speedup (×)** = Playwright median ÷ Samen median. Above 1 means Samen is faster.
- **Floor** = the same steps as raw CDP on the same Chrome (`Page.navigate` + `Page.loadEventFired`, `Input.dispatchMouseEvent`, `Runtime.evaluate`, `Page.captureScreenshot`, polling for text), with the fewest protocol round trips. It is a measured lower bound for what Chrome and the page cost, not a competitor.
- **Samen ÷ floor** = Samen median ÷ floor median. 1.00× means Samen adds nothing on top of the raw steps. A workload whose floor is close to Playwright cannot reach 5× however fast Samen is.

## Headline

- **Geometric-mean speedup over 14 timed workloads: 1.72×** (each workload counts once; the bonus Samen-only login row is excluded).
- **Geometric-mean speedup where Samen is the cost: 4.68×** over 5 workloads: those with no floor, or whose max possible (Playwright ÷ floor) is at least 5×. Floor-bound rows (max possible below 5×) are left out: Cold start: launch to first page loaded; Navigate to form.html; Type 40 chars into #email; Login flow: login.html to account.html (type, type, click); Wait for dynamic content (SPA renders at 300 ms); Viewport screenshot, JPEG q70; Evaluate 1+1 (round trip); Agent task: navigate, snapshot, type 2 fields, click, wait for result, snapshot; Parallel: 5 browsers, navigate + snapshot + click (wall time).
- **Agent task (navigate, snapshot, type, type, click, wait, snapshot): 2.10×** vs Playwright (max possible 2.20×).

## Latency per workload

| Workload | Samen median | Samen p95 | Playwright median | Playwright p95 | Floor median | Speedup (×) | Max possible (PW ÷ floor) | Samen ÷ floor | Success Samen | Success Playwright |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Navigate to form.html | 20.4 | 24.1 | 22.6 | 25.4 | 20.8 | 1.11× | 1.09× | 0.98× | 100% (40/40) | 100% (40/40) |
| Snapshot / ariaSnapshot: form.html | 5.2 | 6.1 | 28.1 | 30.4 | n/a | 5.40× | n/a | n/a | 100% (40/40) | 100% (40/40) |
| Snapshot / ariaSnapshot: long page (~3k DOM nodes) | 47.7 | 61.1 | 212.7 | 230.7 | n/a | 4.46× | n/a | n/a | 100% (40/40) | 100% (40/40) |
| Click #go on form.html | 7.3 | 8.4 | 56.2 | 60.9 | 6.3 | 7.70× | 8.92× | 1.16× | 100% (40/40) | 100% (40/40) |
| Type 40 chars into #email | 6.3 | 7.9 | 23.8 | 26.6 | 6.0 | 3.78× | 3.97× | 1.05× | 100% (40/40) | 100% (40/40) |
| Login flow: login.html to account.html (type, type, click) | 941.4 | 1171.2 | 306.2 | 607.4 | 951.3 | 0.33× | 0.32× | 0.99× | 100% (20/20) | 100% (20/20) |
| BONUS Samen one-call login (vault credential) | 105.5 | 152.9 | n/a | n/a | n/a | n/a | n/a | n/a | 100% (20/20) | n/a |
| Wait for dynamic content (SPA renders at 300 ms) | 316.3 | 327.4 | 331.8 | 828.7 | 316.1 | 1.05× | 1.05× | 1.00× | 100% (40/40) | 100% (40/40) |
| Click button inside open shadow DOM | 7.0 | 8.2 | 55.3 | 60.8 | n/a | 7.90× | n/a | n/a | 100% (40/40) | 100% (40/40) |
| Viewport screenshot, JPEG q70 | 29.9 | 31.3 | 44.0 | 47.2 | 30.4 | 1.47× | 1.45× | 0.98× | 100% (40/40) | 100% (40/40) |
| Evaluate 1+1 (round trip) | 4.7 | 5.5 | 5.4 | 6.7 | 4.0 | 1.15× | 1.35× | 1.18× | 100% (200/200) | 100% (200/200) |
| Popup: click target=_blank link, switch tab, read title | 77.6 | 102.1 | 119.0 | 126.8 | n/a | 1.53× | n/a | n/a | 100% (20/20) | 100% (20/20) |
| Agent task: navigate, snapshot, type 2 fields, click, wait for result, snapshot | 70.4 | 88.3 | 147.5 | 151.7 | 67.1 | 2.10× | 2.20× | 1.05× | 100% (40/40) | 100% (40/40) |

Samen has no Playwright counterpart for the bonus login row, so it has no speedup. Floors are only measured where a raw CDP equivalent exists. For the agent task, the floor reads the page with `innerText` in place of a snapshot, so Samen ÷ floor there includes the cost of the snapshots.

## Puppeteer (library track)

Puppeteer uses `page.accessibility.snapshot()` for snapshots and `locator.fill()` for typing. Ratio = Samen median ÷ Puppeteer median (below 1 means Samen is faster).

| Workload | Samen median | Puppeteer median | Puppeteer p95 | Success Puppeteer | Samen ÷ Puppeteer |
|---|---:|---:|---:|---:|---:|
| Cold start: launch to first page loaded | 1291.6 | 1311.8 | 1905.8 | 100% (20/20) | 0.98× |
| Navigate to form.html | 20.4 | 21.8 | 25.8 | 100% (40/40) | 0.94× |
| Snapshot / ariaSnapshot: form.html | 5.2 | 5.8 | 6.8 | 100% (40/40) | 0.90× |
| Snapshot / ariaSnapshot: long page (~3k DOM nodes) | 47.7 | 317.4 | 342.8 | 100% (40/40) | 0.15× |
| Click #go on form.html | 7.3 | 61.0 | 63.2 | 100% (40/40) | 0.12× |
| Type 40 chars into #email | 6.3 | 94.0 | 107.0 | 100% (40/40) | 0.07× |
| Login flow: login.html to account.html (type, type, click) | 941.4 | 1144.4 | 1264.2 | 100% (20/20) | 0.82× |
| Wait for dynamic content (SPA renders at 300 ms) | 316.3 | 332.1 | 332.9 | 100% (40/40) | 0.95× |
| Click button inside open shadow DOM | 7.0 | n/a | n/a | 0% (0/40) | n/a |
| Viewport screenshot, JPEG q70 | 29.9 | 45.8 | 47.2 | 100% (40/40) | 0.65× |
| Evaluate 1+1 (round trip) | 4.7 | 4.4 | 5.5 | 100% (200/200) | 1.07× |
| Popup: click target=_blank link, switch tab, read title | 77.6 | 119.6 | 142.3 | 100% (20/20) | 0.65× |
| Agent task: navigate, snapshot, type 2 fields, click, wait for result, snapshot | 70.4 | 250.4 | 269.7 | 100% (40/40) | 0.28× |
| Parallel: 5 browsers, navigate + snapshot + click (wall time) | 6034.8 | 6376.2 | 6886.9 | 100% (6/6) | 0.95× |

## Startup and parallel use

| Workload | Samen median | Samen p95 | Playwright median | Playwright p95 | Floor median | Speedup (×) | Samen ÷ floor | Success Samen | Success Playwright | Peak RSS Samen | Peak RSS Playwright |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Cold start: launch to first page loaded | 1291.6 | 1466.8 | 480.5 | 934.6 | 1593.9 | 0.37× | 0.81× | 100% | 100% | n/a | n/a |
| Can create with warm pool (2 pre-launched): create to first page loaded | 2529.1 | 3546.2 | 480.5 | 934.6 | 1593.9 | 0.19× | 1.59× | 100% | 100% | n/a | n/a |
| Parallel: 5 browsers, navigate + snapshot + click (wall time) | 6034.8 | 6924.9 | 2748.2 | 3877.9 | 5883.4 | 0.46× | 1.03× | 100% | 100% | 1867 MB | 1923 MB |
| Parallel, Samen with warm pool 2 (default): 5 cans, pool full before the clock | 7291.9 | 7946.1 | 2748.2 | 3877.9 | 5883.4 | 0.38× | 1.24× | 100% | 100% | 1956 MB | n/a |
| Parallel, Samen with warm pool 4 (the settings maximum; 4 pooled + 1 launched) | 8592.0 | 10353.8 | 2748.2 | 3877.9 | 5883.4 | 0.32× | 1.46× | 100% | 100% | 1968 MB | n/a |

Parallel = five browsers launched at once, each doing navigate, snapshot and click. Peak RSS is the largest sum of working sets of the Chrome process trees that the run started, sampled about every 0.4 s and once at the end.

## Page understanding: output size

Tokens are approximated as characters / 4. The two formats are not identical (see caveats).

| Page | Samen chars | Samen ~tokens | Samen median ms | Playwright chars | Playwright ~tokens | Playwright median ms | DOM nodes |
|---|---:|---:|---:|---:|---:|---:|---:|
| form.html | 271 | 68 | 5.2 | 362 | 91 | 28.1 | n/a |
| long.html (~3k DOM nodes) | 65848 | 16462 | 47.7 | 84909 | 21227 | 212.7 | 3407 |

## Real web track (network-dependent, reported separately)

Each site: navigate (load) then full snapshot. These depend on network and remote servers, so they are not comparable to the local numbers above.

| Site | Samen median | Samen success | Playwright median | Playwright success |
|---|---:|---:|---:|---:|
| https://example.com/ | 24.6 | 100% (10/10) | 47.7 | 100% (10/10) |
| https://sparky.llc/ | 119.2 | 100% (10/10) | 151.3 | 100% (10/10) |

## Failures and errors

| Workload | System | Count | Error |
|---|---|---:|---|
| Click button inside open shadow DOM | Puppeteer | 40 | Timed out after waiting 30000ms |

## Method

- Machine: AMD EPYC 7763 64-Core Processor (4 logical cores), 16 GB RAM, win32 10.0.26100, x64. Node v22.23.5.
- Browser: the same Chrome binary for all three rows, Google Chrome 158.0.8127.89, at `C:\Program Files\Google\Chrome\Application\chrome.exe`. Headless, viewport 1280×800, fresh temp profile per browser.
- Samen: Samen (packages/core, in-process BoxManager), git 2babfa0. No daemon, no MCP, no IPC: the timings are the library's action cost. `SAMEN_HOME` is a fresh temp dir. The daemon on port 47821 and the user's Samen data are never touched.
- Playwright: playwright-core 1.65.1, `chromium.launch({ executablePath })`. Browsers are not downloaded.
- Puppeteer: puppeteer-core 25.19.0, `puppeteer.launch({ executablePath, headless: true })`, fresh temp profile per browser.
- Raw CDP floor: `launchChrome` from `packages/cdp` and direct protocol calls, one connection per browser. Same steps and assertions as the other rows, without any library above CDP.
- Local fixtures: a Node `http` server on 127.0.0.1 with an ephemeral port, in the same process as the harness, serving `evals/fixtures` and `test/fixtures`. All systems see identical responses.
- Runs per workload: at --runs 20 (default 20): cold start 10, navigate 20, snapshot 20 (form and long), click 20, type 20, form flow 10, agent task 20, SPA 20, shadow 20, screenshot 20, evaluate 100, popup 10, parallel 3 x 5 browsers (Samen pool 2 and pool 4 rows too), bonus login 10, web 5 per site; the counts scale by runs/20. Each persistent workload uses one browser per round, with one untimed warm-up iteration. Fresh-per-iteration workloads start a new browser for each iteration (launch is untimed, except in cold start). Systems alternate order between rounds.
- Each iteration: untimed setup, a timed action, then an untimed assertion. An iteration fails if the action throws, times out (30000 ms), or the assertion fails. Failed iterations are kept in the raw JSON but excluded from latency statistics.
- Median and p95 are pooled across rounds. p95 is nearest-rank. Geometric mean = exp(mean(ln(speedup))) over the workloads that have both Samen and Playwright medians.

## Caveats

- Playwright auto-waits (actionability checks, visibility, stable boxes) on every action. Some of its extra time is the price of those checks, and in some cases it buys reliability on pages that move.
- Samen settles an input with one barrier round trip. Navigations started by a link, a form (click or Enter) or a label are waited for with one macrotask turn and a short quiet window. A timer that starts a navigation after a click on a plain button (no link, form or label around it) is not waited for. Use `wait_for` or the next action for that case.
- A mouse move onto a new element costs about one frame in Chrome (about 16 ms here). Samen sends that move without waiting for its answer, then presses and releases. Playwright waits for the move.
- The first evaluate right after a navigation costs about 8 ms in raw CDP on the same page, because Chrome is still finishing post-load work. Both systems pay it, and the floor row includes it.
- `type` is not the same operation on both sides. Samen uses `Input.insertText` after clearing, and the Playwright row uses `locator.fill()`, which is the closest equivalent. Neither sends per-key events.
- Snapshot formats differ. Samen emits `[N] role "name"` lines with stable refs. Playwright emits `ariaSnapshot` YAML. Character counts are comparable as a cost proxy, not as equal information. Samen's default `maxChars` is 12000 and was raised to 1,000,000 here so the long page is not truncated.
- The first snapshot in a new document is slower than later ones (about 75 ms against 25 ms on the long page). Each harness iteration navigates first, so the timed snapshot is a first snapshot. The per-document engine cannot keep JIT-compiled code across documents.
- Samen timings exclude the MCP stdio hop and daemon IPC an agent would pay. Those would add cost to Samen in real agent use. This harness measures the library path only.
- Popup and shadow DOM use the same CSS selectors for both systems. The Samen popup step (`clickPopup` in `drivers.mjs`) polls `tabs_list` for the new tab and then the readyState of the new tab, each every 10 ms, so the popup row carries up to two poll intervals on top of the work. Playwright waits on the `page` event and the load state instead.
- Parallel RSS is sampled with PowerShell CIM queries, which themselves use CPU, and the sampling interval is coarse. Treat peak RSS as an estimate.
- Machine noise: this is one workstation, with Defender and other background software running. Single-digit millisecond differences are not meaningful.
- Results are for this machine, this Chrome build, and the current code in `packages/core/dist`. They are not a general claim about either tool.
