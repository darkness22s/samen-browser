import { type Box, type BoxStatus, type McpConfig, attachFrameTarget, retainFrames } from '../api';
import { h, icon, hostOf, mcpBlock } from '../dom';

export interface GridHandlers {
  open(id: string): void;
  close(id: string): void;
  create(): void;
}

const STATUS_LABEL: Record<BoxStatus, string> = {
  starting: 'Starting',
  idle: 'Idle',
  busy: 'Busy',
  error: 'Error',
  closed: 'Closed',
};

interface Card {
  root: HTMLElement;
  dot: HTMLElement;
  img: HTMLImageElement;
  name: HTMLButtonElement;
  statusLabel: HTMLElement;
  title: HTMLElement;
  host: HTMLElement;
  action: HTMLElement;
  ms: HTMLElement;
  res: HTMLElement;
  detachFrame: () => void;
  release: (() => void) | null;
}

// Renders the box grid. Cards are kept in the DOM and patched in place, so a
// thumbnail never flashes or re-lays out when a frame or an event arrives.
export class GridView {
  readonly el: HTMLElement;
  private readonly grid: HTMLElement;
  private readonly empty: HTMLElement;
  private readonly newSlot: HTMLButtonElement;
  private readonly cards = new Map<string, Card>();
  private readonly cardIds = new WeakMap<Element, string>();
  private readonly io: IntersectionObserver;

  constructor(private readonly handlers: GridHandlers, mcp: McpConfig) {
    this.newSlot = h('button', { type: 'button', class: 'card card--new', onclick: () => this.handlers.create() },
      h('span', { class: 'new-plus' }, icon('plus')),
      h('span', { class: 'new-title' }, 'New box'),
      h('span', { class: 'new-sub' }, 'Open an empty browser box'),
    );

    this.grid = h('div', { class: 'grid' }, this.newSlot);

    this.empty = h('section', { class: 'empty', hidden: true },
      h('h2', { class: 'empty-title' }, 'Agents create boxes over MCP'),
      h('p', { class: 'empty-lead' },
        'A box is an isolated browser an agent drives. Add Samen to your MCP client, then ask the agent to open a page.'),
      mcpBlock(mcp),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'btn btn--secondary', onclick: () => this.handlers.create() },
          icon('plus'), 'New box'),
      ),
    );

    this.el = h('div', { class: 'grid-view' }, this.grid, this.empty);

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
    for (const b of boxes) {
      const root = this.cards.get(b.id)!.root;
      if (cursor === root) {
        cursor = root.nextElementSibling;
      } else {
        this.grid.insertBefore(root, cursor ?? this.newSlot);
      }
    }

    const none = boxes.length === 0;
    this.grid.hidden = none;
    this.empty.hidden = !none;
  }

  private makeCard(id: string): Card {
    const img = h('img', { alt: '', draggable: 'false' });
    img.addEventListener('load', () => img.classList.add('is-live'));

    const name = h('button', { type: 'button', class: 'card-open', onclick: () => this.handlers.open(id) });
    const statusLabel = h('span', { class: 'card-status' });
    const closeBtn = h('button', {
      type: 'button',
      class: 'icon-btn card-close',
      'aria-label': 'Close box',
      onclick: (e: Event) => {
        e.stopPropagation();
        this.handlers.close(id);
      },
    }, icon('close'));
    const title = h('p', { class: 'card-title' });
    const host = h('p', { class: 'card-host mono' });
    const action = h('span', { class: 'mono card-action' });
    const ms = h('span', { class: 'mono card-ms' });
    const res = h('span', { class: 'card-res' });

    const dot = h('span', { class: 'dot', 'aria-hidden': 'true' });
    const root = h('article', { class: 'card', 'data-status': 'idle' },
      h('div', { class: 'thumb' },
        img,
        h('span', { class: 'thumb-empty' }, 'No frame yet'),
      ),
      h('div', { class: 'card-body' },
        h('div', { class: 'card-head' },
          dot,
          name,
          statusLabel,
          closeBtn,
        ),
        title,
        host,
        h('div', { class: 'card-foot' }, action, ms, res),
      ),
    );

    return {
      root,
      dot,
      img,
      name,
      statusLabel,
      title,
      host,
      action,
      ms,
      res,
      detachFrame: attachFrameTarget(id, img),
      release: null,
    };
  }

  private paint(card: Card, b: Box): void {
    card.root.dataset.status = b.status;
    card.dot.dataset.status = b.status;
    card.name.textContent = b.name;
    card.statusLabel.textContent = STATUS_LABEL[b.status];
    card.title.textContent = b.status === 'starting' ? 'Opening browser' : b.title || 'Untitled page';
    card.host.textContent = hostOf(b.url);
    if (b.lastAction) {
      card.action.textContent = b.lastAction.name;
      card.ms.textContent = `${b.lastAction.ms} ms`;
      card.res.textContent = b.lastAction.ok ? 'ok' : 'failed';
      card.res.dataset.ok = String(b.lastAction.ok);
    } else {
      card.action.textContent = 'No actions yet';
      card.ms.textContent = '';
      card.res.textContent = '';
      delete card.res.dataset.ok;
    }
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
