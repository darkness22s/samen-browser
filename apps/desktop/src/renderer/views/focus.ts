import { type ActionResult, type Box, type BoxStatus, attachFrameTarget, retainFrames } from '../api';
import { h, icon, ago, clock, hostOf } from '../dom';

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
  act(id: string, action: string, args?: Record<string, unknown>): Promise<ActionResult>;
}

const STATUS_LABEL: Record<BoxStatus, string> = {
  starting: 'Starting',
  idle: 'Idle',
  busy: 'Busy',
  error: 'Error',
  closed: 'Closed',
};

const LOG_LIMIT = 200;

/** Identity of one action entry; used to drop duplicates between history and live events. */
const logKey = (e: LogEntry): string => `${e.at}|${e.action}|${e.ms}|${e.ok}|${e.error ?? ''}`;

// Large live view of one box, its facts, and its action log.
export class FocusView {
  readonly el: HTMLElement;
  private boxId: string | null = null;
  private readonly img: HTMLImageElement;
  private readonly name: HTMLElement;
  private readonly statusText: HTMLElement;
  private readonly dot: HTMLElement;
  private readonly urlInput: HTMLInputElement;
  private readonly urlError: HTMLElement;
  private readonly navBtn: HTMLButtonElement;
  private readonly host: HTMLElement;
  private readonly fact: Record<'title' | 'url' | 'profile' | 'tabs' | 'created' | 'last', HTMLElement>;
  private readonly logList: HTMLOListElement;
  private readonly logCount: HTMLElement;
  private logs: LogEntry[] = [];
  private detachFrame: (() => void) | null = null;
  private release: (() => void) | null = null;

  constructor(private readonly handlers: FocusHandlers) {
    this.img = h('img', { alt: '' });
    this.img.addEventListener('load', () => this.img.classList.add('is-live'));

    this.name = h('h2', { class: 'focus-name' });
    this.statusText = h('span', { class: 'focus-status' });
    this.dot = h('span', { class: 'dot', 'aria-hidden': 'true' });
    this.host = h('p', { class: 'focus-host mono' });

    this.urlInput = h('input', {
      type: 'text',
      class: 'url-input mono',
      'aria-label': 'Navigate to URL',
      placeholder: 'https://',
      spellcheck: 'false',
      autocomplete: 'off',
    });
    this.urlError = h('p', { class: 'field-error', role: 'alert' });
    this.navBtn = h('button', { type: 'submit', class: 'btn btn--secondary' }, 'Go');

    const urlForm = h('form', { class: 'url-form', onsubmit: (e: Event) => this.navigate(e) },
      this.urlInput,
      this.navBtn,
      this.urlError,
    );

    this.fact = {
      title: h('dd', null),
      url: h('dd', { class: 'mono' }),
      profile: h('dd', null),
      tabs: h('dd', null),
      created: h('dd', null),
      last: h('dd', { class: 'mono' }),
    };

    this.logList = h('ol', { class: 'log-list', 'aria-live': 'polite' });
    this.logCount = h('span', { class: 'mono log-count' });

    const bar = h('div', { class: 'focus-bar' },
      h('button', { type: 'button', class: 'btn btn--secondary', onclick: () => this.handlers.back() },
        icon('back'), 'All boxes'),
      h('button', {
        type: 'button',
        class: 'icon-btn',
        'aria-label': 'Back in page history',
        title: 'Back in page history',
        onclick: () => this.act('back'),
      }, icon('back')),
      h('button', {
        type: 'button',
        class: 'icon-btn',
        'aria-label': 'Reload page',
        title: 'Reload page',
        onclick: () => this.act('reload'),
      }, icon('reload')),
      urlForm,
      h('button', {
        type: 'button',
        class: 'btn btn--secondary btn--danger',
        onclick: () => {
          if (this.boxId) this.handlers.close(this.boxId);
        },
      }, icon('close'), 'Close box'),
    );

    const live = h('div', { class: 'live' }, this.img);

    const facts = h('dl', { class: 'facts' },
      this.pair('Title', this.fact.title),
      this.pair('Address', this.fact.url),
      this.pair('Profile', this.fact.profile),
      this.pair('Tabs', this.fact.tabs),
      this.pair('Created', this.fact.created),
      this.pair('Last action', this.fact.last),
    );

    const main = h('div', { class: 'focus-main' },
      h('div', { class: 'focus-head' },
        h('div', { class: 'focus-title' }, this.name,
          h('span', { class: 'focus-state' }, this.dot, this.statusText)),
        this.host,
      ),
      live,
      facts,
    );

    const log = h('aside', { class: 'log', 'aria-label': 'Action log' },
      h('div', { class: 'log-head' },
        h('h3', { class: 'log-title' }, 'Action log'),
        this.logCount,
      ),
      this.logList,
      h('p', { class: 'log-empty' }, 'No actions yet. Actions from the agent appear here as they run.'),
    );

    this.el = h('section', { class: 'focus', hidden: true }, bar, h('div', { class: 'focus-body' }, main, log));
  }

  get currentId(): string | null {
    return this.boxId;
  }

  show(box: Box): void {
    this.hide();
    this.boxId = box.id;
    this.logs = [];
    this.detachFrame = attachFrameTarget(box.id, this.img);
    this.release = retainFrames(box.id, `focus:${box.id}`);
    this.renderLog();
    this.paint(box);
    this.el.hidden = false;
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

  private merge(incoming: LogEntry[]): void {
    const seen = new Set(this.logs.map(logKey));
    const fresh = incoming.filter(e => !seen.has(logKey(e)));
    if (fresh.length === 0) return;
    this.logs = [...this.logs, ...fresh].sort((a, b) => a.at - b.at).slice(-LOG_LIMIT);
    this.renderLog();
  }

  hide(): void {
    this.release?.();
    this.release = null;
    this.detachFrame?.();
    this.detachFrame = null;
    this.img.removeAttribute('src');
    this.img.classList.remove('is-live');
    this.boxId = null;
    this.el.hidden = true;
  }

  private act(action: string): void {
    if (this.boxId) void this.handlers.act(this.boxId, action);
  }

  private async navigate(e: Event): Promise<void> {
    e.preventDefault();
    if (!this.boxId) return;
    const raw = this.urlInput.value.trim();
    this.urlError.textContent = '';
    if (!raw) return;
    const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
    try {
      new URL(url);
    } catch {
      this.urlError.textContent = 'Enter a valid address, such as docs.example/start.';
      return;
    }
    this.navBtn.disabled = true;
    const res = await this.handlers.act(this.boxId, 'navigate', { url });
    this.navBtn.disabled = false;
    if (!res.ok) this.urlError.textContent = res.error ?? 'Navigation failed.';
  }

  private pair(label: string, dd: HTMLElement): HTMLElement {
    return h('div', { class: 'fact' }, h('dt', null, label), dd);
  }

  private paint(b: Box): void {
    this.name.textContent = b.name;
    this.statusText.textContent = STATUS_LABEL[b.status];
    this.dot.dataset.status = b.status;
    this.host.textContent = hostOf(b.url);
    if (document.activeElement !== this.urlInput) this.urlInput.value = b.url === 'about:blank' ? '' : b.url;
    this.fact.title.textContent = b.title || 'Untitled page';
    this.fact.url.textContent = b.url;
    this.fact.profile.textContent = b.profile
      ? b.persistent ? `${b.profile} (saved between sessions)` : `${b.profile} (not saved)`
      : 'Temporary';
    this.fact.tabs.textContent = String(b.tabs ?? 1);
    this.fact.created.textContent = ago(b.createdAt);
    this.fact.last.textContent = b.lastAction
      ? `${b.lastAction.name} · ${b.lastAction.ms} ms · ${b.lastAction.ok ? 'ok' : 'failed'}`
      : 'None yet';
  }

  private renderLog(): void {
    const rows = this.logs
      .slice()
      .reverse()
      .map(e => h('li', { class: 'entry', 'data-ok': String(e.ok) },
        h('time', { class: 'mono entry-time', dateTime: new Date(e.at).toISOString() }, clock(e.at)),
        h('span', { class: 'mono entry-action' }, e.action),
        h('span', { class: 'entry-result' },
          h('span', { class: 'mono entry-ms' }, `${e.ms} ms`),
          h('span', { class: 'entry-ok' }, e.ok ? 'ok' : 'failed'),
        ),
        e.error ? h('p', { class: 'entry-error' }, e.error) : null,
      ));
    this.logList.replaceChildren(...rows);
    this.logCount.textContent = this.logs.length ? String(this.logs.length) : '';
    const empty = this.el.querySelector<HTMLElement>('.log-empty');
    if (empty) empty.hidden = this.logs.length > 0;
  }
}
