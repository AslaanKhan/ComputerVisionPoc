// The app's windows. The first is the main one: closing it closes the app. The others (a camera or a
// view in its own window, or a second full window) are for more screens, and come back at the next start.
import { DEFAULT_SIZE, cleanPlaces, pagePath } from './window-places.js';

const SAVE_AFTER_MS = 500;
/** What the pages may ask the system for; anything else is refused. */
const PERMISSIONS = new Set(['window-management', 'fullscreen', 'notifications', 'media', 'clipboard-sanitized-write', 'speaker-selection']);
const ZOOM_STEP = 0.5;

/** The other keys people know from a browser (Ctrl+R is in the menu): F5, Ctrl+F5, Ctrl+Shift+R. */
export const isRefreshKey = ({ type, key, control, shift, alt, meta }) => type === 'keyDown' && !alt && !meta
  && (key === 'F5' || (control && shift && String(key).toLowerCase() === 'r'));

/**
 * @param {{ electron: { BrowserWindow: any, Menu: any, screen: any, shell: any }, session: any, origin: string,
 *   memory: { get: Function, set: Function }, icon?: string,
 *   help?: { label: string, accelerator?: string, click: () => void }[] }} deps  help: the entries of the Help menu
 */
export function createWindows({ electron, session, origin, memory, icon, help = [] }) {
  const { BrowserWindow, Menu, screen, shell } = electron;
  const open = new Map(); // BrowserWindow -> { main }
  let closing = false;
  let saving = null;

  const isOurs = (url) => { try { return new URL(url).origin === origin; } catch { return false; } };
  const openOutside = (url) => { if (/^https:\/\//i.test(url)) shell.openExternal(url); };
  const webPreferences = { session, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false, backgroundThrottling: false };
  const looks = { backgroundColor: '#16130f', autoHideMenuBar: true, icon };

  session.setPermissionRequestHandler((contents, permission, answer) => answer(PERMISSIONS.has(permission) && isOurs(contents?.getURL() ?? '')));
  session.setPermissionCheckHandler((contents, permission, from) => PERMISSIONS.has(permission) && isOurs(from));

  function save() {
    clearTimeout(saving);
    if (closing) return;
    memory.set('windows', [...open].filter(([win]) => !win.isDestroyed()).map(([win, { main }]) => ({
      path: pagePath(win.webContents.getURL(), origin) || '/', main,
      bounds: win.getNormalBounds(), isMaximized: win.isMaximized(), isFullScreen: win.isFullScreen(),
    })));
  }
  const saveSoon = () => { clearTimeout(saving); saving = setTimeout(save, SAVE_AFTER_MS); };

  function editMenu(win, params) {
    const items = [
      params.isEditable ? { role: 'cut', enabled: params.editFlags.canCut } : null,
      params.isEditable || params.selectionText ? { role: 'copy', enabled: params.editFlags.canCopy } : null,
      params.isEditable ? { role: 'paste', enabled: params.editFlags.canPaste } : null,
    ].filter(Boolean);
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
  }

  /** Every window, also the ones a page opens, gets the same rules. */
  function adopt(win, main) {
    open.set(win, { main });
    const { webContents } = win;
    webContents.setWindowOpenHandler(({ url }) => {
      if (isOurs(url) && pagePath(url, origin)) return { action: 'allow', overrideBrowserWindowOptions: { ...looks, webPreferences } };
      openOutside(url);
      return { action: 'deny' };
    });
    webContents.on('did-create-window', (child) => adopt(child, false));
    webContents.on('will-navigate', (event) => { if (!isOurs(event.url)) { event.preventDefault(); openOutside(event.url); } });
    webContents.on('context-menu', (_event, params) => editMenu(win, params));
    webContents.on('before-input-event', (event, input) => { if (isRefreshKey(input)) { event.preventDefault(); webContents.reloadIgnoringCache(); } });
    webContents.on('will-attach-webview', (event) => event.preventDefault());
    // A page that crashed comes back by itself: a wall of cameras has nobody sitting at it.
    webContents.on('render-process-gone', (_event, { reason }) => { if (reason !== 'clean-exit' && !win.isDestroyed()) setTimeout(() => { if (!win.isDestroyed()) win.reload(); }, 1000); });
    ['did-navigate', 'did-navigate-in-page'].forEach((name) => webContents.on(name, saveSoon));
    ['move', 'resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen'].forEach((name) => win.on(name, saveSoon));
    win.on('close', () => {
      if (!open.get(win)?.main || closing) return;
      save();
      closing = true;
      [...open.keys()].filter((w) => w !== win && !w.isDestroyed()).forEach((w) => w.close());
    });
    win.on('closed', () => {
      const wasMain = open.get(win)?.main;
      open.delete(win);
      if (closing) return;
      if (!wasMain) { saveSoon(); return; }
      // Gone without a "close" (it crashed): the app still ends with it, keeping what was last saved.
      closing = true;
      [...open.keys()].forEach((w) => w.close());
    });
  }

  function show({ path = '/', main = false, bounds = null, isMaximized = false, isFullScreen = false } = {}) {
    const win = new BrowserWindow({ ...looks, ...(bounds ?? DEFAULT_SIZE), minWidth: main ? 480 : 240, minHeight: main ? 400 : 160, show: false, title: 'NVR Viewer', webPreferences });
    adopt(win, main);
    win.once('ready-to-show', () => {
      if (isMaximized) win.maximize();
      win.show();
      if (isFullScreen) win.setFullScreen(true);
    });
    win.loadURL(origin + path);
    return win;
  }

  const focused = () => BrowserWindow.getFocusedWindow();
  const zoom = (step) => { const c = focused()?.webContents; if (c) c.setZoomLevel(step === 0 ? 0 : c.getZoomLevel() + step); };
  /** The page and its files anew: nothing remembered from before is used. */
  const refresh = () => focused()?.webContents.reloadIgnoringCache();
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: '&File', submenu: [{ label: 'New window', accelerator: 'Ctrl+Shift+N', click: () => show() }, { type: 'separator' }, { role: 'close' }] },
    { label: '&Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    {
      label: '&View',
      submenu: [
        { label: 'Refresh', accelerator: 'Ctrl+R', click: refresh }, { role: 'togglefullscreen' }, { type: 'separator' },
        { label: 'Larger', accelerator: 'Ctrl+=', click: () => zoom(ZOOM_STEP) }, { label: 'Smaller', accelerator: 'Ctrl+-', click: () => zoom(-ZOOM_STEP) },
        { label: 'Normal size', accelerator: 'Ctrl+0', click: () => zoom(0) },
      ],
    },
    ...(help.length ? [{ label: '&Help', submenu: help }] : []),
  ]));

  return Object.freeze({
    /** Opens the windows of last time. */
    restore() {
      const screens = screen.getAllDisplays().map((d) => d.workArea);
      cleanPlaces(memory.get('windows'), screens, origin).forEach(show);
    },
    show,
    /** Brings the main window forward (the app was started again while open). */
    focus() {
      const win = [...open].find(([, { main }]) => main)?.[0];
      if (!win) return;
      if (win.isMinimized()) win.restore();
      win.focus();
    },
    /** Notes the places a last time, before the app closes. */
    keep() { if (!closing) { save(); closing = true; } },
  });
}
