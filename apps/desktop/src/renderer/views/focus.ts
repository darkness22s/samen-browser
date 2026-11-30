import { type Box, type InputArgs, attachFrameTarget, retainFrames } from '../api';
import { h, icon, clock } from '../dom';
import { PageControl } from './control';

export interface LogEntry {
  boxId: string;
  action: string;
  ms: number;
  ok: boolean;
  error?: string;
  at: number;
}

export interface FocusHandlers {
  back(): void;
  close(id: string): void;
  /** Sends one input to the can shown here. Fire-and-forget. */
  input(boxId: string, args: InputArgs): void;
  /** Data URL of an installed app's icon, or null. */
  appIcon(appId: string): string | null;
  /** Display name of an imported Chrome profile by its directory name, or null while unknown. */
  chromeName(dir: string): string | null;
  /** Returns the can from app mode to normal browsing. */
  exitAppMode(id: string): void;
}

const LOG_LIMIT = 200;
const IDLE_MS = 1500;

/** Identity of one action entry; used to drop duplicates between history and live events. */
const logKey = (e: LogEntry): string => `${e.at}|${e.action}|${e.ms}|${e.ok}|${e.error ?? ''}`;

// Full-screen view of one box. The page fills the window; a floating toolbar shows on mouse
// movement and fades after a short idle. The action log sits behind a toolbar toggle.
// The page itself is live: pointer and keyboard input go to it (see PageControl).
export class FocusView {
  readonly el: HTMLElement;
  private boxId: string | null = null;
  private readonly img: HTMLImageElement;
  private readonly frame: HTMLElement;
  private readonly appImg: HTMLImageElement;
  private readonly url: HTMLElement;
  private readonly exitBtn: HTMLButtonElement;
  private readonly name: HTMLElement;
  private readonly chromeTag: HTMLElement;
  private readonly status: HTMLElement;
  private readonly logBtn: HTMLButtonElement;
  private readonly logPanel: HTMLElement;
  private readonly logList: HTMLOListElement;
  private readonly logEmpty: HTMLElement;
  private readonly control: PageControl;
  private logs: LogEntry[] = [];
  private detachFrame: (() => void) | null = null;
  private release: (() => void) | null = null;
  private idleTimer: number | undefined;

  constructor(private readonly handlers: FocusHandlers) {
    this.img = h('img', { alt: '', draggable: 'false' });
    this.img.addEventListener('load', () => this.img.classList.add('is-live'));
    this.frame = h('div', { class: 'stage-frame' }, this.img);
    const stage = h('div', { class: 'stage' }, this.frame);
    this.control = new PageControl(stage, this.frame, this.img, args => {
      if (this.boxId) this.handlers.input(this.boxId, args);
    });

    this.appImg = h('img', { class: 'focus-app', alt: '', draggable: 'false', hidden: true });
    this.url = h('span', { class: 'focus-url' });
    this.exitBtn = h('button', {
      type: 'button',
      class: 'btn btn--secondary',
      title: 'Back to normal browsing in this can',
      hidden: true,
      onclick: () => {
        if (this.boxId) this.handlers.exitAppMode(this.boxId);
      },
    }, 'Exit app');
    this.name = h('span', { class: 'focus-name' });
    this.chromeTag = h('span', { class: 'focus-chrome', hidden: true });
    this.status = h('span', { class: 'focus-status', 'data-status': 'idle' },
      h('span', { class: 'dot', 'aria-hidden': 'true' }),
      this.appImg,
      this.name,
      this.chromeTag,
    );

    this.logBtn = h('button', {
      type: 'button',
      class: 'icon-btn',
      'aria-label': 'Show action log',
      title: 'Action log',
      'aria-pressed': 'false',
      onclick: () => this.toggleLog(),
    }, icon('list'));

    const bar = h('div', { class: 'focus-bar' },
      h('button', {
        type: 'button',
        class: 'icon-btn',
        'aria-label': 'Back to all cans',
        title: 'Back (Esc)',
        onclick: () => this.handlers.back(),
      }, icon('back')),
      this.status,
      this.url,
      this.exitBtn,
      this.logBtn,
      h('button', {
        type: 'button',
        class: 'icon-btn',
        'aria-label': 'Close can',
        title: 'Close can',
        onclick: () => {
          if (this.boxId) this.handlers.close(this.boxId);
        },
      }, icon('close')),
    );

    this.logList = h('ol', { class: 'log-list', 'aria-live': 'polite' });
    this.logEmpty = h('p', { class: 'log-empty' }, 'No actions yet.');
    this.logPanel = h('aside', { class: 'focus-log', 'aria-label': 'Action log', hidden: true },
      h('h3', { class: 'log-title' }, 'Actions'),
      this.logList,
      this.logEmpty,
    );

    this.el = h('section', { class: 'focus', hidden: true },
      stage,
      h('div', { class: 'focus-drag', 'aria-hidden': 'true' }), // window drag strip; the bar above stays clickable
      bar,
      this.logPanel,
    );
    this.el.addEventListener('pointermove', () => this.wake());
    this.el.addEventListener('pointerdown', () => this.wake());
  }

  show(box: Box): void {
    this.hide();
    this.boxId = box.id;
    this.logs = [];
    this.detachFrame = attachFrameTarget(box.id, this.img);
    this.release = retainFrames(box.id, `focus:${box.id}`);
    this.logPanel.hidden = true;
    this.logBtn.setAttribute('aria-pressed', 'false');
    this.renderLog();
    this.paint(box);
    this.el.hidden = false;
    this.wake();
  }

  update(box: Box): void {
    if (box.id !== this.boxId) return;
    this.paint(box);
  }

  appendLog(entry: LogEntry): void {
    if (entry.boxId !== this.boxId) return;
    this.merge([entry]);
  }

  /** Merge the daemon's history for the open box with live entries already received, without duplicates. */
  loadHistory(boxId: string, history: LogEntry[]): void {
    if (boxId !== this.boxId) return;
    this.merge(history);
  }

  hide(): void {
    window.clearTimeout(this.idleTimer);
    this.el.classList.remove('is-ui');
    this.control.reset();
    this.release?.();
    this.release = null;
    this.detachFrame?.();
    this.detachFrame = null;
    this.img.removeAttribute('src');
    this.img.classList.remove('is-live');
    this.boxId = null;
    this.el.hidden = true;
  }

  private wake(): void {
    this.el.classList.add('is-ui');
    window.clearTimeout(this.idleTimer);
    this.idleTimer = window.setTimeout(() => {
      if (this.logPanel.hidden) this.el.classList.remove('is-ui');
    }, IDLE_MS);
  }

  private toggleLog(): void {
    const open = this.logPanel.hidden;
    this.logPanel.hidden = !open;
    this.logBtn.setAttribute('aria-pressed', String(open));
    this.wake();
  }

  private merge(incoming: LogEntry[]): void {
    const seen = new Set(this.logs.map(logKey));
    const fresh = incoming.filter(e => !seen.has(logKey(e)));
    if (fresh.length === 0) return;
    this.logs = [...this.logs, ...fresh].sort((a, b) => a.at - b.at).slice(-LOG_LIMIT);
    this.renderLog();
  }

  private paint(b: Box): void {
    const label = b.name || b.title || 'Untitled can';
    this.status.dataset.status = b.status;
    this.name.textContent = label;
    this.name.title = label;
    this.url.textContent = b.url === 'about:blank' ? '' : b.url;
    this.url.title = b.url;
    this.exitBtn.hidden = !b.appId;
    // A can started from an imported Chrome profile says so, in muted text after its name.
    const chromeName = b.chromeProfile ? this.handlers.chromeName(b.chromeProfile) ?? b.chromeProfile : null;
    this.chromeTag.hidden = !chromeName;
    this.chromeTag.textContent = chromeName ? `Chrome · ${chromeName}` : '';
    const appIcon = b.appId ? this.handlers.appIcon(b.appId) : null;
    this.appImg.hidden = appIcon === null;
    if (appIcon) {
      if (this.appImg.getAttribute('src') !== appIcon) this.appImg.setAttribute('src', appIcon);
    } else {
      this.appImg.removeAttribute('src');
    }
  }

  private renderLog(): void {
    const rows = this.logs
      .slice()
      .reverse()
      .map(e => h('li', { class: 'entry', 'data-ok': String(e.ok) },
        h('span', { class: 'entry-line' },
          h('span', { class: 'entry-action' }, e.action),
          h('span', { class: 'entry-meta' }, `${e.ms} ms`),
          h('time', { class: 'entry-meta', dateTime: new Date(e.at).toISOString() }, clock(e.at)),
        ),
        e.error ? h('span', { class: 'entry-error' }, e.error) : null,
      ));
    this.logList.replaceChildren(...rows);
    this.logEmpty.hidden = this.logs.length > 0;
  }
}
