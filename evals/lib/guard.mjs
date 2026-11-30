// Memory guard and process hygiene for the competitor runs. Only processes that appeared after a baseline and match
// the harness (headless Chrome, or a listener on a port the harness chose) are ever stopped. The user's Chrome
// (not headless), the Samen daemon on 47821, and Samen windows are never matched.
import { execFile } from 'node:child_process';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ps(script) {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 60000 },
      (err, out) => resolve(err ? '' : String(out).trim()),
    );
  });
}

/** Free physical memory in GB. */
export async function freeGB() {
  const out = await ps('(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory');
  return Number(out) / 1024 / 1024;
}

/** Wait until free RAM is at least minGB, up to maxWaitMs. Returns true when there is enough memory. */
export async function waitForMemory(minGB = 3, maxWaitMs = 60000) {
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    const f = await freeGB();
    if (f >= minGB) return true;
    if (Date.now() > deadline) return false;
    await sleep(3000);
  }
}

/** chrome.exe PIDs that are headless (the harness always launches headless) with their command lines. */
export async function headlessChromePids() {
  const out = await ps(
    `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -match '--headless' } | ForEach-Object { "$($_.ProcessId)" }`,
  );
  return new Set(out.split(/\s+/).filter(Boolean).map(Number));
}

/** PIDs listening on a TCP port (empty if none). */
export async function listenerPids(port) {
  const out = await ps(
    `Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { "$($_.OwningProcess)" }`,
  );
  return out.split(/\s+/).filter(Boolean).map(Number);
}

/** Stop the given PIDs (tree). Callers pass only PIDs they started or matched by the rules above. */
export async function stopPids(pids) {
  for (const pid of pids) {
    await ps(`taskkill /PID ${Number(pid)} /T /F 2>$null | Out-Null; "ok"`);
  }
}

/**
 * After a tool is closed: stop the headless Chrome processes that appeared during its run (not in the baseline), stop
 * the listeners on the ports the tool used, then wait until none of the new headless Chrome processes remain.
 */
export async function cleanupAfter({ baseline, ports = [] }) {
  const killed = { chrome: 0, listeners: 0 };
  for (const p of ports) {
    const pids = await listenerPids(p);
    if (pids.length) {
      await stopPids(pids);
      killed.listeners += pids.length;
    }
  }
  const deadline = Date.now() + 20000;
  for (;;) {
    const now = await headlessChromePids();
    const fresh = [...now].filter((pid) => !baseline.has(pid));
    if (!fresh.length) break;
    if (Date.now() > deadline) {
      await stopPids(fresh);
      killed.chrome += fresh.length;
      break;
    }
    await sleep(500);
  }
  return killed;
}

export async function headlessBaseline() {
  return headlessChromePids();
}
