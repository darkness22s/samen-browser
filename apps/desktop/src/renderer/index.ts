import { type Box, type DaemonInfo, type McpConfig, bindFrameApi, deliverFrame, forgetFrame, resolveApi } from './api';
import { GridView } from './views/grid';
import { FocusView, type LogEntry } from './views/focus';
import { SettingsSheet } from './views/settings';
import { applyTheme } from './theme';
import { h } from './dom';

applyTheme();


const byId = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing #${id}`);
  return el as T;
};

async function boot(): Promise<void> {
  const { api, mock } = resolveApi();
  bindFrameApi(api);

  const boxes = new Map<string, Box>();
  let route: string | null = null; // null: grid; otherwise the focused box id
  let daemon: DaemonInfo = { connected: false };
  let mcp: McpConfig = { command: 'node', args: [] };
  try {
    mcp = await api.getMcpConfig();
  } catch {
    /* keep the placeholder */
  }

  const noticeEl = byId('notice');
  const countEl = byId('count');
  const newBtn = byId<HTMLButtonElement>('btn-new');
  const viewRoot = byId('view');
  const sheetRoot = byId('sheet-root');

  let noticeTimer: number | undefined;
  const notify = (msg: string) => {
    noticeEl.textContent = msg;
    noticeEl.hidden = false;
    window.clearTimeout(noticeTimer);
    noticeTimer = window.setTimeout(() => (noticeEl.hidden = true), 5000);
  };

  let painting = false;
  const schedule = () => {
    if (painting) return;
    painting = true;
    requestAnimationFrame(() => {
      painting = false;
      paint();
    });
  };

  function paint(): void {
    grid.setOffline(!(daemon.connected || mock));
    const n = boxes.size;
    const busy = [...boxes.values()].filter(b => b.status === 'busy').length;
    countEl.hidden = n === 0;
    newBtn.hidden = n === 0; // the empty state carries its own button: one per screen
    countEl.replaceChildren(h('b', null, String(n)), n === 1 ? ' box' : ' boxes', busy ? ` · ${busy} working` : '');
    if (route !== null) {
      const b = boxes.get(route);
      if (!b) {
        showGrid();
        return;
      }
      focus.update(b);
    } else {
      grid.update([...boxes.values()].sort((a, b) => a.createdAt - b.createdAt));
    }
  }

  function openBox(id: string): void {
    const b = boxes.get(id);
    if (!b) return;
    route = id;
    grid.el.hidden = true;
    document.body.classList.add('is-focus');
    focus.show(b);
    schedule();
    // The daemon keeps the last 200 actions per box; live events that arrive meanwhile are merged in.
    api.getLogs(id)
      .then(history => { if (route === id) focus.loadHistory(id, history); })
      .catch(() => { /* history is best effort; live entries still show */ });
  }

  function showGrid(): void {
    route = null;
    focus.hide();
    document.body.classList.remove('is-focus');
    grid.el.hidden = false;
    schedule();
  }

  async function createBox(): Promise<void> {
    try {
      const b = await api.createBox({});
      boxes.set(b.id, b);
      schedule();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not create a box.');
    }
  }

  async function closeBox(id: string): Promise<void> {
    try {
      await api.closeBox(id);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not close the box.');
    }
  }

  const grid = new GridView({
    open: openBox,
    close: id => void closeBox(id),
    create: () => void createBox(),
  });

  const focus = new FocusView({
    back: showGrid,
    close: id => void closeBox(id),
  });

  viewRoot.append(grid.el, focus.el);

  const settings = new SettingsSheet(api, mcp, () => daemon, () => schedule());
  settings.mount(sheetRoot);

  byId('btn-settings').addEventListener('click', () => void settings.show());
  byId('btn-new').addEventListener('click', () => void createBox());

  // Events first, so nothing is missed between the list call and the first event.
  api.onEvent(e => {
    switch (e.type) {
      case 'box:created':
      case 'box:updated':
        boxes.set(e.box.id, e.box);
        break;
      case 'box:closed':
        boxes.delete(e.boxId);
        forgetFrame(e.boxId);
        if (route === e.boxId) showGrid();
        break;
      case 'box:log': {
        const entry: LogEntry = { boxId: e.boxId, action: e.action, ms: e.ms, ok: e.ok, error: e.error, at: e.at };
        if (route === e.boxId) focus.appendLog(entry);
        return; // log lines do not change the grid
      }
      case 'box:frame':
        deliverFrame(e.boxId, e.data);
        return; // frames never repaint the chrome
      case 'daemon:status':
        daemon = { connected: e.connected, port: e.port };
        break;
    }
    schedule();
  });

  try {
    for (const b of await api.listBoxes()) boxes.set(b.id, b);
  } catch (err) {
    if (!mock && daemon.connected) notify(err instanceof Error ? err.message : 'Could not load boxes.');
  }
  try {
    daemon = await api.daemonInfo();
  } catch {
    /* stays offline */
  }
  schedule();

  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (settings.isOpen) {
      settings.hide();
      return;
    }
    const t = e.target;
    if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) {
      t.blur();
      return;
    }
    if (route !== null) showGrid();
  });

  // Debug hook for the capture mode in main.ts.
  window.__samenDebug = {
    open(view) {
      if (view === 'empty') {
        for (const id of [...boxes.keys()]) void api.closeBox(id);
        return;
      }
      if (view === 'settings' || view === 'settings-bottom') {
        void settings.show().then(() => {
          if (view === 'settings-bottom') byId<HTMLElement>('sheet-root').querySelector('.sheet-body')?.scrollTo(0, 99999);
        });
        return;
      }
      if (view === 'hover') {
        window.__samenDebug?.hover(0);
        return;
      }
      const list = [...boxes.values()].sort((a, b) => a.createdAt - b.createdAt);
      const target = list.find(b => b.status === 'busy') ?? list[0];
      if (target) openBox(target.id);
    },
    hover(index) {
      if (route !== null) showGrid();
      grid.forceHover(index);
    },
  };
}

void boot();
