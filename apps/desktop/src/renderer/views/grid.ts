import { type Box, attachFrameTarget, retainFrames } from '../api';
import { h, hostOf, icon } from '../dom';

export interface GridHandlers {
  open(id: string): void;
  close(id: string): void;
  create(): void;
  /** Data URL of an installed app's icon, or null while it loads (or the can is a plain can). */
  appIcon(appId: string): string | null;
}

interface Card {
  root: HTMLElement;
  open: HTMLButtonElement;
  img: HTMLImageElement;
  dot: HTMLElement;
  index: HTMLElement;
  appImg: HTMLImageElement;
  name: HTMLElement;
  host: HTMLElement;
  detachFrame: () => void;
  release: (() => void) | null;
}

const BLANK = 'about:blank';

const STATUS_LABEL: Record<string, string> = {
  starting: 'Starting',
  idle: 'Idle',
  busy: 'Working',
  error: 'Error',
  closed: 'Closed',
};

const ARROW = '<svg class="m-arrow" viewBox="0 0 12 12" aria-hidden="true"><path class="m-arrow__stem" d="M1 6h8"/><path class="m-arrow__head" d="M4.5 2.5 8 6l-3.5 3.5"/></svg>';

// Renders the box grid: a centered, three-per-row field of live thumbnails with one slim footer each.
// Cards are kept in the DOM and patched in place, so a thumbnail never flashes when a frame arrives.
export class GridView {
  readonly el: HTMLElement;
  private readonly grid: HTMLElement;
  private readonly empty: HTMLElement;
  private readonly emptyTitle: HTMLElement;
  private readonly emptySub: HTMLElement;
  private readonly emptyBtn: HTMLButtonElement;
  private readonly cards = new Map<string, Card>();
  private readonly cardIds = new WeakMap<Element, string>();
  private readonly io: IntersectionObserver;
  private forced: number | null = null;
  private offline = false;

  constructor(private readonly handlers: GridHandlers, top: HTMLElement | null = null) {
    this.grid = h('div', { class: 'grid' });
    this.emptyTitle = h('h2', { class: 'empty-title' }, 'No cans running');
    this.emptySub = h('p', { class: 'empty-sub' });
    this.setEmptySub(false);
    const openBtn = h('button', { type: 'button', class: 'btn btn--primary', onclick: () => this.handlers.create() },
      h('span', null, 'Open a can'));
    openBtn.insertAdjacentHTML('beforeend', ARROW);
    this.emptyBtn = openBtn;
    // Six ghost frames where boxes will stand, under the words.
    const ghost = h('div', { class: 'ghost', 'aria-hidden': 'true' }, ...Array.from({ length: 6 }, () => h('span')));
    this.empty = h('div', { class: 'grid-empty', hidden: true },
      ghost,
      h('div', { class: 'empty-copy' }, this.emptyTitle, this.emptySub, openBtn),
    );
    this.el = h('div', { class: 'grid-view' }, top, this.grid, this.empty);

    // Subscribe to frames only for cards that are on screen.
    this.io = new IntersectionObserver(entries => {
      for (const en of entries) {
        const id = this.cardIds.get(en.target);
        const card = id ? this.cards.get(id) : undefined;
        if (!id || !card) continue;
        if (en.isIntersecting && !card.release) {
          card.release = retainFrames(id, `grid:${id}`);
        } else if (!en.isIntersecting && card.release) {
          card.release();
          card.release = null;
        }
      }
    }, { rootMargin: '80px' });
  }

  /** Empty-state copy: offline when the daemon is not reachable. */
  setOffline(offline: boolean): void {
    if (this.offline === offline) return;
    this.offline = offline;
    this.emptyTitle.textContent = offline ? 'The daemon is not running' : 'No cans running';
    this.setEmptySub(offline);
    this.emptyBtn.hidden = offline;
  }

  private setEmptySub(offline: boolean): void {
    if (offline) {
      this.emptySub.replaceChildren('Samen reconnects on its own once the daemon is back.');
      return;
    }
    this.emptySub.replaceChildren('Agents open cans over MCP. You can open one here too.');
  }

  update(boxes: Box[]): void {
    const ids = new Set(boxes.map(b => b.id));
    for (const id of [...this.cards.keys()]) if (!ids.has(id)) this.removeCard(id);

    for (const b of boxes) {
      let card = this.cards.get(b.id);
      if (!card) {
        card = this.makeCard(b.id);
        this.cards.set(b.id, card);
        this.cardIds.set(card.root, b.id);
        this.io.observe(card.root);
      }
      this.paint(card, b);
    }

    // Keep DOM order equal to box order without touching nodes that are in place.
    let cursor: Element | null = this.grid.firstElementChild;
    boxes.forEach((b, i) => {
      const idx = this.cards.get(b.id)!.root.querySelector('.card-index');
      if (idx) idx.textContent = String(i + 1).padStart(2, '0');
    });
    for (const b of boxes) {
      const root = this.cards.get(b.id)!.root;
      if (cursor === root) {
        cursor = root.nextElementSibling;
      } else {
        this.grid.insertBefore(root, cursor);
      }
    }

    this.grid.hidden = boxes.length === 0;
    this.empty.hidden = boxes.length !== 0;
    this.applyForced();
  }

  /** Debug/capture only: pin the hover look on one card (index), or clear it (null). */
  forceHover(index: number | null): void {
    this.forced = index;
    this.applyForced();
  }

  private applyForced(): void {
    [...this.grid.children].forEach((el, i) => el.classList.toggle('is-hover', i === this.forced));
  }

  private makeCard(id: string): Card {
    const img = h('img', { alt: '', draggable: 'false' });
    const root = h('div', { class: 'card', 'data-status': 'idle' });
    img.addEventListener('load', () => {
      img.classList.add('is-live');
      root.classList.add('has-frame');
    });

    const open = h('button', {
      type: 'button',
      class: 'card-open',
      onclick: () => this.handlers.open(id),
    }, img);

    const close = h('button', {
      type: 'button',
      class: 'card-close',
      'aria-label': 'Close can',
      title: 'Close can',
      onclick: (e: Event) => {
        e.stopPropagation();
        this.handlers.close(id);
      },
    }, icon('close'));

    const dot = h('span', { class: 'dot', 'aria-hidden': 'true' });
    const index = h('span', { class: 'card-index', 'aria-hidden': 'true' });
    // A can that runs an installed app shows the app's icon where the position number would be.
    const appImg = h('img', { class: 'card-app', alt: '', draggable: 'false', hidden: true });
    const name = h('span', { class: 'card-name' });
    const host = h('span', { class: 'card-host' });
    const foot = h('div', { class: 'card-foot' }, dot, index, appImg, name, host);

    // Delete closes the focused card; Enter opens it through the button's own click.
    root.addEventListener('keydown', e => {
      if (e.key === 'Delete') {
        e.preventDefault();
        this.handlers.close(id);
      }
    });

    root.append(open, close, foot);
    return { root, open, img, dot, index, appImg, name, host, detachFrame: attachFrameTarget(id, img), release: null };
  }

  private paint(card: Card, b: Box): void {
    const blank = !b.url || b.url === BLANK;
    const label = b.name || b.title || 'Untitled can';
    card.root.dataset.status = b.status;
    card.root.classList.toggle('is-blank', blank);
    card.open.setAttribute('aria-label', `Open ${label}`);
    card.dot.title = STATUS_LABEL[b.status] ?? b.status;
    card.name.textContent = label;
    card.name.title = label;
    card.host.textContent = blank ? 'new tab' : hostOf(b.url);
    card.host.title = blank ? '' : b.url;
    const appIcon = b.appId ? this.handlers.appIcon(b.appId) : null;
    card.index.hidden = appIcon !== null;
    card.appImg.hidden = appIcon === null;
    if (appIcon && card.appImg.getAttribute('src') !== appIcon) card.appImg.setAttribute('src', appIcon);
    if (!appIcon) card.appImg.removeAttribute('src');
  }

  private removeCard(id: string): void {
    const card = this.cards.get(id);
    if (!card) return;
    card.release?.();
    card.detachFrame();
    this.io.unobserve(card.root);
    card.root.remove();
    this.cards.delete(id);
  }
}
