import { execFile, spawn, type ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { CDPConnection } from './connection.js';
import { findChrome } from './find-chrome.js';

export interface LaunchChromeOptions {
  userDataDir: string;
  headless?: boolean;
  width?: number;
  height?: number;
  extraArgs?: string[];
  executablePath?: string;
  /** Keep Chrome extensions enabled (a can that starts from a real profile). Default false: --disable-extensions. */
  extensions?: boolean;
  /**
   * Whether Chrome opens its own first window with about:blank. Default true. false adds --no-startup-window: no
   * first tab is built, so the caller creates its own page target (what Playwright does). Headless cans use false.
   */
  startupWindow?: boolean;
}

export interface ChromeProcess {
  process: ChildProcess;
  connection: CDPConnection;
  pid: number;
  close(): Promise<void>;
  /** Tail (last ~4 KB) of Chrome's stderr, for diagnostics after a crash or exit. */
  stderrText(): string;
}

const STDERR_TAIL_BYTES = 4096;
const READY_TIMEOUT_MS = 15_000;
const BROWSER_CLOSE_TIMEOUT_MS = 1_500;
const GRACEFUL_EXIT_MS = 1_500;
const KILL_WAIT_MS = 2_000;

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** Resolves true if `exited` settles within `ms`, false otherwise. */
function exitsWithin(exited: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  return Promise.race([exited.then(() => true), timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** Extra Chrome flags from SAMEN_CHROME_ARGS (whitespace-separated). A development/benchmark knob, not a user setting. */
function envChromeArgs(): string[] {
  return (process.env.SAMEN_CHROME_ARGS ?? '').split(/\s+/).filter((a) => a !== '');
}

/**
 * Launch Chrome with `--remote-debugging-pipe` and resolve once it answers Browser.getVersion.
 * Rejects with the tail of Chrome's stderr if it exits before becoming ready.
 */
export async function launchChrome(opts: LaunchChromeOptions): Promise<ChromeProcess> {
  const {
    userDataDir,
    headless = true,
    width = 1280,
    height = 800,
    extraArgs = [],
    executablePath,
    extensions = false,
    startupWindow = true,
  } = opts;

  const exe = executablePath ?? findChrome();
  const args = [
    '--remote-debugging-pipe',
    `--user-data-dir=${userDataDir}`,
    `--window-size=${width},${height}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    // Background services that Chrome starts at launch and Samen never uses (the same set Playwright and Puppeteer
    // turn off). Each one costs startup work or a renderer, and none of them is visible to a page.
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-breakpad',
    '--disable-domain-reliability',
    '--disable-client-side-phishing-detection',
    '--disable-search-engine-choice-screen',
    '--metrics-recording-only',
    '--no-service-autorun',
    '--disable-hang-monitor',
    '--disable-prompt-on-repost',
    '--disable-ipc-flooding-protection',
    '--disable-sync',
    ...(extensions ? [] : ['--disable-extensions']),
    '--disable-features=Translate,MediaRouter,OptimizationHints',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-background-timer-throttling',
    // Built-in component extensions with background pages each get their own renderer (~70 MB per can, 3 extra
    // renderers measured). Samen never uses them. User-installed extensions (Chrome-profile cans) are not affected.
    '--disable-component-extensions-with-background-pages',
    // Page.captureScreenshot uses the new surface path: ~10 ms less per capture, measured right after load.
    '--enable-features=CDPScreenshotNewSurface',
    // Software compositing. With the GPU compositor, Page.captureScreenshot (fromSurface:true) on a page
    // that is not animating waits ~1 s for a frame that never comes; software compositing answers in ~30-60 ms.
    '--disable-gpu-compositing',
    '--mute-audio',
    '--password-store=basic',
    ...(headless ? ['--headless=new'] : []),
    // No first window: Chrome does not build a first tab (and its renderer) that Samen would only leave unused.
    ...(startupWindow ? [] : ['--no-startup-window']),
    ...extraArgs,
    // Development/benchmark knob, not a user setting: SAMEN_CHROME_ARGS adds flags for experiments (e.g. --no-sandbox).
    ...envChromeArgs(),
    ...(startupWindow ? ['about:blank'] : []),
  ];

  const child = spawn(exe, args, {
    stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stderrTail: Buffer = Buffer.alloc(0);
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = Buffer.concat([stderrTail, chunk]);
    if (stderrTail.length > STDERR_TAIL_BYTES) {
      stderrTail = stderrTail.subarray(stderrTail.length - STDERR_TAIL_BYTES);
    }
  });
  const stderrText = (): string => stderrTail.toString('utf8').trim() || '(no stderr output)';

  let hasExited = false;
  let exitDescription = '';
  let spawnError: Error | undefined;
  const exited = new Promise<void>((resolve) => {
    child.once('exit', (code, signal) => {
      hasExited = true;
      exitDescription = `code ${code}, signal ${signal}`;
      resolve();
    });
    child.once('error', (err) => {
      spawnError = err;
      // An 'error' without a pid means the process never started, so no 'exit' will follow.
      if (child.pid === undefined) {
        hasExited = true;
        resolve();
      }
    });
  });

  const connection = new CDPConnection(child.stdio[3] as Writable, child.stdio[4] as Readable);

  const terminate = async (graceful: boolean): Promise<void> => {
    if (hasExited) return;
    if (graceful) {
      try {
        await withTimeout(connection.send('Browser.close'), BROWSER_CLOSE_TIMEOUT_MS, 'Browser.close timed out');
      } catch {
        // fall through to kill
      }
      if (await exitsWithin(exited, GRACEFUL_EXIT_MS)) return;
    }
    if (!hasExited) child.kill();
    if (await exitsWithin(exited, KILL_WAIT_MS)) return;
    if (!hasExited && process.platform === 'win32' && child.pid !== undefined) {
      await new Promise<void>((resolve) => {
        execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => resolve());
      });
    } else if (!hasExited) {
      child.kill('SIGKILL');
    }
    await exited;
  };

  try {
    await Promise.race([
      withTimeout(
        connection.send('Browser.getVersion'),
        READY_TIMEOUT_MS,
        `Chrome did not answer Browser.getVersion within ${READY_TIMEOUT_MS} ms`,
      ),
      exited.then(() => {
        throw new Error(
          spawnError
            ? `Failed to start Chrome at ${exe}: ${spawnError.message}`
            : `Chrome exited before becoming ready (${exitDescription}). stderr tail:\n${stderrText()}`,
        );
      }),
    ]);
  } catch (err) {
    connection.close();
    await terminate(false);
    throw err;
  }

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      await terminate(true);
      connection.close();
    })();
    return closing;
  };

  return {
    process: child,
    connection,
    pid: child.pid as number,
    close,
    stderrText,
  };
}
