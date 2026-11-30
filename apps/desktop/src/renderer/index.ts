import { type App, type Box, type DaemonInfo, type McpConfig, bindFrameApi, deliverFrame, forgetFrame, resolveApi } from './api';
import { AppsDock } from './views/apps';
import { GridView } from './views/grid';
import { FocusView, type LogEntry } from './views/focus';
import { InstallSheet } from './views/install';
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
  let appList: App[] = [];
  // Icons are fetched once per app and kept as data URLs. A missing icon shows the app's letter.
  const appIcons = new Map<string, string>();
  const iconsLoading = new Set<string>();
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

  /** Icon of an installed app, fetched on first use. Null until it arrives (then the view repaints). */
  function appIcon(appId: string): string | null {
    const hit = appIcons.get(appId);
    if (hit) return hit;
    const app = appList.find(a => a.id === appId);
    if (app?.hasIcon && !iconsLoading.has(appId)) {
      iconsLoading.add(appId);
      api.getAppIcon(appId)
        .then(url => {
          if (url) appIcons.set(appId, url);
        })
        .catch(() => {
          /* the letter stays */
        })
        .finally(() => {
          iconsLoading.delete(appId);
          schedule();
        });
    }
    return null;
  }

  /** Names of the imported Chrome profiles by directory, for the focus toolbar label. */
  const chromeNames = new Map<string, string>();
  function chromeName(dir: string): string | null {
    return chromeNames.get(dir) ?? null;
  }
  async function loadChromeNames(): Promise<void> {
    try {
      const list = await api.listChromeProfiles();
      chromeNames.clear();
      for (const p of list.profiles) chromeNames.set(p.dir, p.name);
    } catch {
      /* the toolbar shows the directory name */
    }
    schedule();
  }

  function setApps(list: App[]): void {
    appList = [...list].sort((a, b) => a.addedAt - b.addedAt);
    for (const id of [...appIcons.keys()]) {
      if (!appList.some(a => a.id === id)) appIcons.delete(id);
    }
  }

  function paint(): void {
    grid.setOffline(!(daemon.connected || mock));
    const n = boxes.size;
    const busy = [...boxes.values()].filter(b => b.status === 'busy').length;
    countEl.hidden = n === 0;
    newBtn.hidden = n === 0; // the empty state carries its own button: one per screen
    countEl.replaceChildren(h('b', null, String(n)), n === 1 ? ' can' : ' cans', busy ? ` · ${busy} working` : '');
    dock.update(appList);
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
      notify(err instanceof Error ? err.message : 'Could not open a can.');
    }
  }

  async function closeBox(id: string): Promise<void> {
    try {
      await api.closeBox(id);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not close the can.');
    }
  }

  /** Opens an app full screen: its running can if there is one, otherwise a new can for it. */
  async function openApp(app: App): Promise<void> {
    const running = app.runningCanId ? boxes.get(app.runningCanId) : undefined;
    if (running) {
      openBox(running.id);
      return;
    }
    try {
      const b = await api.launchApp(app.id);
      boxes.set(b.id, b);
      openBox(b.id);
    } catch (err) {
      notify(err instanceof Error ? err.message : `Could not open ${app.name}.`);
    }
  }

  /** Runs an installed app in an open can, then shows that can full screen. */
  async function openAppIn(app: App, canId: string): Promise<void> {
    try {
      const b = await api.openAppInCan(canId, app.id);
      boxes.set(b.id, b);
      openBox(b.id);
    } catch (err) {
      notify(err instanceof Error ? err.message : `Could not open ${app.name} in that can.`);
    }
  }

  /** Returns a can from app mode to normal browsing. */
  async function exitAppMode(canId: string): Promise<void> {
    try {
      const b = await api.exitAppMode(canId);
      boxes.set(b.id, b);
      schedule();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not exit the app.');
    }
  }

  const dock = new AppsDock({
    open: app => void openApp(app),
    add: () => install.show(),
    icon: app => appIcon(app.id),
    running: app => !!app.runningCanId && boxes.has(app.runningCanId),
    // Open cans that are not already this app and not a dedicated app can (those keep their own app's profile).
    cansFor: app => [...boxes.values()]
      .filter(b => b.appId !== app.id && !appList.some(a => a.runningCanId === b.id))
      .sort((a, b) => a.createdAt - b.createdAt),
    openIn: (app, canId) => void openAppIn(app, canId),
    persist: (app, next) => {
      api.updateApp(app.id, { persist: next })
        .then(updated => {
          setApps([...appList.filter(a => a.id !== updated.id), updated]);
          schedule();
        })
        .catch(err => notify(err instanceof Error ? err.message : 'Could not change the app.'));
    },
    remove: app => {
      api.removeApp(app.id)
        .then(() => {
          setApps(appList.filter(a => a.id !== app.id));
          schedule();
        })
        .catch(err => notify(err instanceof Error ? err.message : `Could not remove ${app.name}.`));
    },
  });

  const grid = new GridView({
    open: openBox,
    close: id => void closeBox(id),
    create: () => void createBox(),
    appIcon,
  }, dock.el);

  const focus = new FocusView({
    back: showGrid,
    close: id => void closeBox(id),
    input: (boxId, args) => api.input(boxId, args),
    appIcon,
    chromeName,
    exitAppMode: id => void exitAppMode(id),
  });

  viewRoot.append(grid.el, focus.el);

  const install = new InstallSheet(api, app => {
    setApps([...appList.filter(a => a.id !== app.id), app]);
    schedule();
  });
  install.mount(sheetRoot);

  const settings = new SettingsSheet(api, mcp, () => daemon, () => void loadChromeNames());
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
      case 'apps:changed':
        setApps(e.apps);
        break;
      case 'daemon:status':
        daemon = { connected: e.connected, port: e.port };
        break;
    }
    schedule();
  });

  try {
    for (const b of await api.listBoxes()) boxes.set(b.id, b);
  } catch (err) {
    if (!mock && daemon.connected) notify(err instanceof Error ? err.message : 'Could not load cans.');
  }
  void loadChromeNames();
  try {
    setApps(await api.listApps());
  } catch {
    /* no apps until the daemon answers; the row still offers Add an app */
  }
  try {
    daemon = await api.daemonInfo();
  } catch {
    /* stays offline */
  }
  schedule();

  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (install.isOpen) {
      install.hide();
      return;
    }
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
      if (view === 'install') {
        install.show();
        return;
      }
      if (view === 'appmenu') {
        if (route !== null) showGrid();
        const first = appList[0];
        if (first) dock.openMenu(first.id);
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
