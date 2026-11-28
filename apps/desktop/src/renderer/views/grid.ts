import { type Box, attachFrameTarget, retainFrames } from '../api';
import { h, icon } from '../dom';

export interface GridHandlers {
  open(id: string): void;
  close(id: string): void;
}

interface Card {
  root: HTMLElement;
  open: HTMLButtonElement;
  img: HTMLImageElement;
  detachFrame: () => void;
  release: (() => void) | null;
}

// Renders the box grid: one live thumbnail per box and nothing else.
// Cards are kept in the DOM and patched in place, so a thumbnail never flashes when a frame arrives.
export class GridView {
  readonly el: HTMLElement;
  private readonly grid: HTMLElement;
  private readonly empty: HTMLElement;
  private readonly cards = new Map<string, Card>();
  private readonly cardIds = new WeakMap<Element, string>();
  private readonly io: IntersectionObserver;
  private forced: number | null = null;

  constructor(private readonly handlers: GridHandlers) {
    this.grid = h('div', { class: 'grid' });
    this.empty = h('p', { class: 'grid-empty', hidden: true }, 'No boxes running');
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

  setEmpty(text: string): void {
    this.empty.textContent = text;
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
      'aria-label': 'Close box',
      title: 'Close box',
      onclick: (e: Event) => {
        e.stopPropagation();
        this.handlers.close(id);
      },
    }, icon('close'));

    // Delete closes the focused card; Enter opens it through the button's own click.
    root.addEventListener('keydown', e => {
      if (e.key === 'Delete') {
        e.preventDefault();
        this.handlers.close(id);
      }
    });

    root.append(open, close);
    return { root, open, img, detachFrame: attachFrameTarget(id, img), release: null };
  }

  private paint(card: Card, b: Box): void {
    card.root.dataset.status = b.status;
    card.open.setAttribute('aria-label', `Open ${b.name}`);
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
