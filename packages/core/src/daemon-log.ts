import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** daemon.log is trimmed to its last half once it grows past this size. */
export const DAEMON_LOG_MAX_BYTES = 1024 * 1024;

export function daemonLogPath(dataDir: string): string {
  return join(dataDir, 'daemon.log');
}

/**
 * Append one timestamped line to <dataDir>/daemon.log. Newlines inside `line` are flattened so each entry
 * stays on one line. Never throws: logging must not break a box or a request.
 */
export function appendDaemonLog(dataDir: string, line: string): void {
  try {
    mkdirSync(dataDir, { recursive: true });
    const file = daemonLogPath(dataDir);
    const text = `${new Date().toISOString()} ${line.replace(/[\r\n]+/g, ' | ')}\n`;
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      // no log yet
    }
    if (size > DAEMON_LOG_MAX_BYTES) {
      const buf = readFileSync(file);
      let keep = buf.subarray(buf.length - Math.floor(buf.length / 2));
      // start on a whole line
      const nl = keep.indexOf(0x0a);
      if (nl >= 0) keep = keep.subarray(nl + 1);
      writeFileSync(file, keep);
    }
    appendFileSync(file, text);
  } catch {
    // best effort
  }
}
