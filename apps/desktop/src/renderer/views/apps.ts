import type { App, Box } from '../api';
import { h, icon } from '../dom';

export interface DockHandlers {
  open(app: App): void;
  add(): void;
  icon(app: App): string | null;
  running(app: App): boolean;
  /** Cans the app can be run in from the options menu: open cans, other than ones already in it. */
  cansFor(app: App): Box[];
  /** Runs the app in an open can. */
  openIn(app: App, canId: string): void;
  persist(app: App, next: boolean): void;
  remove(app: App): void;
}

interface Tile {
  root: HTMLElement;
  open: HTMLButtonElement;
  img: HTMLImageElement;
  letter: HTMLElement;
  live: HTMLElement;
  name: HTMLElement;
}

interface OpenMenu {
  id: string;
  el: HTMLElement;
  confirming: boolean;
  persist: boolean;
  /** The "Open in a can" list is expanded. */
  cansOpen: boolean;
  /** Which cans the list was last drawn with, so a repaint only redraws the menu when they change. */
  cansKey: string;
}

// The apps row above the can grid: one quiet tile per installed app, and a last tile to add one.
// Tiles are kept in the DOM and patched in place, so hover and an open menu survive a repaint.
export class AppsDock {
  readonly el: HTMLElement;
  private readonly row: HTMLElement;
  private readonly addTile: HTMLElement;
  private readonly tiles = new Map<string, Tile>();
  private readonly apps = new Map<string, App>();
  private menu: OpenMenu | null = null;

  constructor(private readonly handlers: DockHandlers) {
    this.addTile = h('div', { class: 'app app--add' },
      h('button', {
        type: 'button',
        class: 'app-open',
        title: 'Add an app',
        'aria-label': 'Add an app',
        onclick: () => this.handlers.add(),
      },
        h('span', { class: 'app-icon', 'aria-hidden': 'true' }, icon('plus')),
        h('span', { class: 'app-name' }, 'Add an app'),
      ),
    );
    this.row = h('div', { class: 'dock-row' }, this.addTile);
    this.el = h('section', { class: 'dock', 'aria-label': 'Apps' }, this.row);

    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && this.menu) this.closeMenu();
    });
    // A press anywhere outside the open tile closes its menu.
    document.addEventListener('pointerdown', e => {
      if (!this.menu) return;
      if (e.target instanceof Node && this.menu.el.parentElement?.contains(e.target)) return;
      this.closeMenu();
    });
  }

  update(apps: App[]): void {
    const ids = new Set(apps.map(a => a.id));
    for (const id of [...this.tiles.keys()]) {
      if (!ids.has(id)) this.removeTile(id);
    }
    for (const app of apps) {
      let tile = this.tiles.get(app.id);
      if (!tile) {
        tile = this.makeTile(app.id);
        this.tiles.set(app.id, tile);
      }
      this.paint(tile, app);
    }
    // Keep DOM order equal to install order, with the add tile last.
    let cursor: Element | null = this.row.firstElementChild;
    for (const app of apps) {
      const root = this.tiles.get(app.id)!.root;
      if (cursor === root) cursor = root.nextElementSibling;
      else this.row.insertBefore(root, cursor);
    }
    if (cursor !== this.addTile) this.row.insertBefore(this.addTile, cursor);
    this.refreshMenuCans();
  }

  /** Opens an app's options menu (used by the capture mode in the debug hook). */
  openMenu(id: string): void {
    if (this.menu?.id !== id) this.toggleMenu(id);
  }

  /** Redraws an open menu when the cans it offers have changed. */
  private refreshMenuCans(): void {
    const menu = this.menu;
    if (!menu || menu.confirming) return;
    const app = this.apps.get(menu.id);
    if (app && this.cansKey(app) !== menu.cansKey) this.renderMenu(app);
  }

  private cansKey(app: App): string {
    return this.handlers.cansFor(app).map(c => `${c.id}:${c.name}`).join('|');
  }

  private makeTile(id: string): Tile {
    const img = h('img', { alt: '', draggable: 'false' });
    const letter = h('span', { class: 'app-letter', 'aria-hidden': 'true' });
    const live = h('span', { class: 'app-live', 'aria-hidden': 'true' });
    const name = h('span', { class: 'app-name' });
    const open = h('button', {
      type: 'button',
      class: 'app-open',
      onclick: () => {
        const app = this.apps.get(id);
        if (app) this.handlers.open(app);
      },
    },
      h('span', { class: 'app-icon' }, img, letter, live),
      name,
    );
    const more = h('button', {
      type: 'button',
      class: 'app-more',
      title: 'App options',
      'aria-haspopup': 'menu',
      onclick: (e: Event) => {
        e.stopPropagation();
        this.toggleMenu(id);
      },
    }, icon('more'));
    const root = h('div', { class: 'app', 'data-app-id': id }, open, more);
    root.addEventListener('contextmenu', e => {
      e.preventDefault();
      this.toggleMenu(id);
    });
    return { root, open, img, letter, live, name };
  }

  private paint(tile: Tile, app: App): void {
    this.apps.set(app.id, app);
    const label = app.shortName || app.name;
    const running = this.handlers.running(app);
    tile.name.textContent = label;
    tile.open.setAttribute('aria-label', running ? `Open ${app.name}, running` : `Open ${app.name}`);
    tile.open.title = running ? `${app.name} (running)` : app.name;
    tile.letter.textContent = label.charAt(0).toUpperCase();
    const src = this.handlers.icon(app);
    if (src) {
      if (tile.img.getAttribute('src') !== src) tile.img.setAttribute('src', src);
      tile.img.hidden = false;
      tile.letter.hidden = true;
    } else {
      tile.img.removeAttribute('src');
      tile.img.hidden = true;
      tile.letter.hidden = false;
    }
    tile.live.hidden = !running;
    if (this.menu?.id === app.id && !this.menu.confirming && this.menu.persist !== app.persist) {
      this.renderMenu(app);
    }
  }

  private removeTile(id: string): void {
    if (this.menu?.id === id) this.closeMenu();
    this.tiles.get(id)?.root.remove();
    this.tiles.delete(id);
    this.apps.delete(id);
  }

  // ---- options menu ----------------------------------------------------------

  private toggleMenu(id: string): void {
    if (this.menu?.id === id) {
      this.closeMenu();
      return;
    }
    this.closeMenu();
    const tile = this.tiles.get(id);
    const app = this.apps.get(id);
    if (!tile || !app) return;
    const el = h('div', { class: 'app-menu', role: 'menu' });
    tile.root.append(el);
    this.menu = { id, el, confirming: false, persist: app.persist, cansOpen: true, cansKey: '' };
    el.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        this.closeMenu();
      }
    });
    this.renderMenu(app);
  }

  private closeMenu(): void {
    if (!this.menu) return;
    this.menu.el.remove();
    this.menu = null;
  }

  private renderMenu(app: App): void {
    const menu = this.menu;
    if (!menu) return;
    menu.persist = app.persist;
    if (menu.confirming) {
      menu.el.replaceChildren(
        h('p', { class: 'confirm-text' }, `Remove ${app.name} from Samen? You can install it again later.`),
        h('div', { class: 'row-actions' },
          h('button', {
            type: 'button',
            class: 'btn btn--secondary',
            onclick: () => {
              menu.confirming = false;
              this.renderMenu(app);
            },
          }, 'Cancel'),
          h('button', {
            type: 'button',
            class: 'btn btn--secondary btn--danger',
            onclick: () => {
              this.closeMenu();
              this.handlers.remove(app);
            },
          }, icon('trash'), 'Remove'),
        ),
      );
      return;
    }
    const cans = this.handlers.cansFor(app);
    menu.cansKey = this.cansKey(app);
    const canItems = cans.map(can => h('button', {
      type: 'button',
      role: 'menuitem',
      class: 'menu-item',
      onclick: () => {
        this.closeMenu();
        this.handlers.openIn(app, can.id);
      },
    }, h('span', null, can.name || can.id)));
    menu.el.replaceChildren(
      h('button', {
        type: 'button',
        role: 'menuitem',
        class: 'menu-item',
        'aria-expanded': String(menu.cansOpen),
        onclick: () => {
          menu.cansOpen = !menu.cansOpen;
          this.renderMenu(app);
        },
      }, h('span', null, 'Open in a can'), h('span', { class: 'menu-state' }, String(cans.length))),
      ...(menu.cansOpen
        ? cans.length > 0
          ? canItems
          : [h('p', { class: 'confirm-text' }, 'No cans are open.')]
        : []),
      h('button', {
        type: 'button',
        role: 'menuitem',
        class: 'menu-item',
        onclick: () => {
          this.handlers.persist(app, !app.persist);
        },
      }, h('span', null, 'Keep data'), h('span', { class: 'menu-state' }, app.persist ? 'on' : 'off')),
      h('button', {
        type: 'button',
        role: 'menuitem',
        class: 'menu-item menu-item--danger',
        onclick: () => {
          menu.confirming = true;
          this.renderMenu(app);
        },
      }, h('span', null, 'Remove app')),
    );
  }
}
