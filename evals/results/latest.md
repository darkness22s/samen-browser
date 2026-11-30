# Samen vs Playwright: evaluation report

Generated 2026-11-30T07:13:13.755Z. 3 round(s), full run counts.

Latency is in milliseconds. Medians and p95 use successful iterations only, pooled across all rounds.

- **Speedup (×)** = Playwright median ÷ Samen median. Above 1 means Samen is faster.
- **Floor** = the same steps as raw CDP on the same Chrome (`Page.navigate` + `Page.loadEventFired`, `Input.dispatchMouseEvent`, `Runtime.evaluate`, `Page.captureScreenshot`, polling for text), with the fewest protocol round trips. It is a measured lower bound for what Chrome and the page cost, not a competitor.
- **Samen ÷ floor** = Samen median ÷ floor median. 1.00× means Samen adds nothing on top of the raw steps. A workload whose floor is close to Playwright cannot reach 5× however fast Samen is.

## Headline

- **Geometric-mean speedup over 14 timed workloads: 2.69×** (each workload counts once; the bonus Samen-only login row is excluded).
- **Geometric-mean speedup where Samen is the cost: 6.21×** over 6 workloads: those with no floor, or whose max possible (Playwright ÷ floor) is at least 5×. Floor-bound rows (max possible below 5×) are left out: Cold start: launch to first page loaded; Navigate to form.html; Type 40 chars into #email; Wait for dynamic content (SPA renders at 300 ms); Viewport screenshot, JPEG q70; Evaluate 1+1 (round trip); Agent task: navigate, snapshot, type 2 fields, click, wait for result, snapshot; Parallel: 5 browsers, navigate + snapshot + click (wall time).
- **Agent task (navigate, snapshot, type, type, click, wait, snapshot): 1.91×** vs Playwright (max possible 1.85×).

## Latency per workload

| Workload | Samen median | Samen p95 | Playwright median | Playwright p95 | Floor median | Speedup (×) | Max possible (PW ÷ floor) | Samen ÷ floor | Success Samen | Success Playwright |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Navigate to form.html | 28.7 | 39.0 | 30.7 | 161.4 | 29.5 | 1.07× | 1.04× | 0.97× | 100% (60/60) | 100% (60/60) |
| Snapshot / ariaSnapshot: form.html | 6.5 | 10.9 | 40.0 | 60.5 | n/a | 6.15× | n/a | n/a | 100% (60/60) | 100% (60/60) |
| Snapshot / ariaSnapshot: long page (~3k DOM nodes) | 69.2 | 103.7 | 369.3 | 531.6 | n/a | 5.34× | n/a | n/a | 100% (60/60) | 100% (60/60) |
| Click #go on form.html | 9.5 | 14.3 | 63.4 | 122.8 | 9.6 | 6.67× | 6.60× | 0.99× | 100% (60/60) | 100% (60/60) |
| Type 40 chars into #email | 9.5 | 12.6 | 41.5 | 145.8 | 9.9 | 4.37× | 4.19× | 0.96× | 100% (60/60) | 100% (60/60) |
| Login flow: login.html to account.html (type, type, click) | 162.1 | 238.8 | 791.0 | 888.8 | 144.0 | 4.88× | 5.49× | 1.13× | 100% (30/30) | 100% (30/30) |
| BONUS Samen one-call login (vault credential) | 92.0 | 139.1 | n/a | n/a | n/a | n/a | n/a | n/a | 100% (30/30) | n/a |
| Wait for dynamic content (SPA renders at 300 ms) | 325.6 | 336.0 | 358.8 | 387.1 | 327.8 | 1.10× | 1.09× | 0.99× | 100% (60/60) | 100% (60/60) |
| Click button inside open shadow DOM | 10.4 | 14.9 | 65.4 | 95.0 | n/a | 6.29× | n/a | n/a | 100% (60/60) | 100% (60/60) |
| Viewport screenshot, JPEG q70 | 36.5 | 47.9 | 51.3 | 88.5 | 27.9 | 1.41× | 1.84× | 1.31× | 100% (60/60) | 100% (60/60) |
| Evaluate 1+1 (round trip) | 6.7 | 10.3 | 6.6 | 12.0 | 5.8 | 0.99× | 1.14× | 1.16× | 100% (300/300) | 100% (300/300) |
| Popup: click target=_blank link, switch tab, read title | 104.3 | 133.3 | 889.6 | 1743.0 | n/a | 8.53× | n/a | n/a | 100% (30/30) | 100% (30/30) |
| Agent task: navigate, snapshot, type 2 fields, click, wait for result, snapshot | 136.0 | 320.3 | 259.3 | 713.0 | 139.9 | 1.91× | 1.85× | 0.97× | 100% (60/60) | 100% (60/60) |

Samen has no Playwright counterpart for the bonus login row, so it has no speedup. Floors are only measured where a raw CDP equivalent exists. For the agent task, the floor reads the page with `innerText` in place of a snapshot, so Samen ÷ floor there includes the cost of the snapshots.

## Startup and parallel use

| Workload | Samen median | Samen p95 | Playwright median | Playwright p95 | Floor median | Speedup (×) | Samen ÷ floor | Success Samen | Success Playwright | Peak RSS Samen | Peak RSS Playwright |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Cold start: launch to first page loaded | 734.4 | 1062.5 | 758.8 | 1309.2 | 759.3 | 1.03× | 0.97× | 100% | 100% | n/a | n/a |
| Can create with warm pool (2 pre-launched): create to first page loaded | 79.2 | 108.3 | 758.8 | 1309.2 | 759.3 | 9.58× | 0.10× | 100% | 100% | n/a | n/a |
| Parallel: 5 browsers, navigate + snapshot + click (wall time) | 2311.8 | 4029.4 | 2891.3 | 4092.2 | 2089.0 | 1.25× | 1.11× | 100% | 100% | 3120 MB | 2148 MB |
| Parallel, Samen with warm pool 2 (default): 5 cans, pool full before the clock | 1383.1 | 1594.1 | 2891.3 | 4092.2 | 2089.0 | 2.09× | 0.66× | 100% | 100% | 2368 MB | n/a |
| Parallel, Samen with warm pool 4 (the settings maximum; 4 pooled + 1 launched) | 1035.3 | 1157.7 | 2891.3 | 4092.2 | 2089.0 | 2.79× | 0.50× | 100% | 100% | 3317 MB | n/a |

Parallel = five browsers launched at once, each doing navigate, snapshot and click. Peak RSS is the largest sum of working sets of the Chrome process trees that the run started, sampled about every 0.4 s and once at the end.

## Page understanding: output size

Tokens are approximated as characters / 4. The two formats are not identical (see caveats).

| Page | Samen chars | Samen ~tokens | Samen median ms | Playwright chars | Playwright ~tokens | Playwright median ms | DOM nodes |
|---|---:|---:|---:|---:|---:|---:|---:|
| form.html | 271 | 68 | 6.5 | 362 | 91 | 40.0 | n/a |
| long.html (~3k DOM nodes) | 65848 | 16462 | 69.2 | 84909 | 21227 | 369.3 | 3407 |

## Real web track (network-dependent, reported separately)

Each site: navigate (load) then full snapshot. These depend on network and remote servers, so they are not comparable to the local numbers above.

| Site | Samen median | Samen success | Playwright median | Playwright success |
|---|---:|---:|---:|---:|
| https://example.com/ | 40.9 | 100% (15/15) | 84.5 | 100% (15/15) |
| https://sparky.llc/ | 148.5 | 100% (15/15) | 250.7 | 100% (15/15) |

## Failures and errors

No failed iterations.

## Method

- Machine: AMD Ryzen 7 5700U with Radeon Graphics (16 logical cores), 15 GB RAM, win32 10.0.26200, x64. Node v26.13.1.
- Browser: the same Chrome binary for all three rows, Google Chrome 158.0.8127.89, at `C:\Program Files\Google\Chrome\Application\chrome.exe`. Headless, viewport 1280×800, fresh temp profile per browser.
- Samen: Samen (packages/core, in-process BoxManager), git 1ac03e1. No daemon, no MCP, no IPC: the timings are the library's action cost. `SAMEN_HOME` is a fresh temp dir. The daemon on port 47821 and the user's Samen data are never touched.
- Playwright: playwright-core 1.65.1, `chromium.launch({ executablePath })`. Browsers are not downloaded.
- Raw CDP floor: `launchChrome` from `packages/cdp` and direct protocol calls, one connection per browser. Same steps and assertions as the other rows, without any library above CDP.
- Local fixtures: a Node `http` server on 127.0.0.1 with an ephemeral port, in the same process as the harness, serving `evals/fixtures` and `test/fixtures`. All systems see identical responses.
- Runs per workload: cold start 10, navigate 20, snapshot 20 (form and long), click 20, type 20, form flow 10, agent task 20, SPA 20, shadow 20, screenshot 20, evaluate 100, popup 10, parallel 3 x 5 browsers (Samen pool 2 and pool 4 rows too), bonus login 10, web 5 per site. Each persistent workload uses one browser per round, with one untimed warm-up iteration. Fresh-per-iteration workloads start a new browser for each iteration (launch is untimed, except in cold start). Systems alternate order between rounds.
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
