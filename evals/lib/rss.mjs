// Working-set (RSS) sampling for Chrome process trees on Windows, via PowerShell CIM queries.
import { execFile } from 'node:child_process';

const PS =
  'Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'" | Select-Object ProcessId,ParentProcessId,WorkingSetSize,CommandLine | ConvertTo-Json -Compress';

/** All chrome.exe processes on the machine: [{pid, ppid, ws, cmd}]. Empty on failure. */
export function chromeTable() {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', PS],
      { windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 20000 },
      (err, stdout) => {
        if (err || !stdout || !stdout.trim()) return resolve([]);
        let rows;
        try {
          rows = JSON.parse(stdout);
        } catch {
          return resolve([]);
        }
        if (!Array.isArray(rows)) rows = [rows];
        resolve(
          rows.map((r) => ({
            pid: r.ProcessId,
            ppid: r.ParentProcessId,
            ws: r.WorkingSetSize ?? 0,
            cmd: r.CommandLine ?? '',
          })),
        );
      },
    );
  });
}

/** Sum of working sets over the given root pids and all their descendants in the table. */
export function treeWorkingSet(rootPids, table) {
  const byPid = new Map(table.map((r) => [r.pid, r]));
  const children = new Map();
  for (const r of table) {
    if (!children.has(r.ppid)) children.set(r.ppid, []);
    children.get(r.ppid).push(r.pid);
  }
  const seen = new Set();
  const stack = [...rootPids];
  let bytes = 0;
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid) || !byPid.has(pid)) continue;
    seen.add(pid);
    bytes += byPid.get(pid).ws;
    for (const c of children.get(pid) ?? []) stack.push(c);
  }
  return { bytes, processes: seen.size };
}
