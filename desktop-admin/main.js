const electron = require('electron');
const path = require('path');
const fs = require('fs');

const DEFAULT_ADMIN_URL = 'https://realplay-5cui.onrender.com/admin/';
const ADMIN_URL = String(process.env.ADMIN_URL || DEFAULT_ADMIN_URL).trim();
const ALLOWED_ORIGIN = new URL(ADMIN_URL).origin;

const app = electron.app;
const BrowserWindow = electron.BrowserWindow;
const Menu = electron.Menu;
const shell = electron.shell;
const session = electron.session;
const isRelease = app ? !!app.isPackaged : false;

let mainWindow = null;
let retryTimer = null;
let retryAttempt = 0;

function statePath() { return path.join(app.getPath('userData'), 'window-state.json'); }
function loadWindowState() {
  try { const s = JSON.parse(fs.readFileSync(statePath(), 'utf8')); if (s && Number.isFinite(s.width) && Number.isFinite(s.height)) return s; } catch (_) {}
  return { width: 1360, height: 860 };
}
function saveWindowState() {
  if (!mainWindow) return;
  try { const b = mainWindow.getBounds(); fs.writeFileSync(statePath(), JSON.stringify({ width: b.width, height: b.height, x: b.x, y: b.y })); } catch (_) {}
}

function isAllowedUrl(url) {
  try {
    const u = new URL(url);
    return u.origin === ALLOWED_ORIGIN && u.pathname.startsWith('/admin');
  } catch (_) { return false; }
}

function openExternalIfHttp(url) {
  try { const u = new URL(url); if (u.protocol === 'http:' || u.protocol === 'https:') shell.openExternal(url); } catch (_) {}
}

function showError(reason, code) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const q = { reason: reason || 'Cannot open the admin panel.', code: code ? String(code) : '', url: ADMIN_URL };
  mainWindow.loadFile(path.join(__dirname, 'offline.html'), { query: q }).catch(() => {});
  scheduleRetry();
}

function scheduleRetry() {
  if (retryTimer) clearTimeout(retryTimer);
  const delay = Math.min(60000, 5000 + retryAttempt * 5000);
  retryAttempt += 1;
  retryTimer = setTimeout(() => { retryTimer = null; loadAdmin(); }, delay);
}

function loadAdmin() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const ua = mainWindow.webContents.getUserAgent() + ' RealPlayDesktop/1.0';
  mainWindow.loadURL(ADMIN_URL, { userAgent: ua }).catch((err) => {
    showError(err && err.message ? err.message : 'Cannot reach the server.', '');
  });
}

function createWindow() {
  const state = loadWindowState();
  const opts = {
    width: state.width || 1360,
    height: state.height || 860,
    minWidth: 1024,
    minHeight: 700,
    title: 'REAL PLAY Admin',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !isRelease,
      spellcheck: false,
    },
  };
  if (Number.isFinite(state.x) && Number.isFinite(state.y)) { opts.x = state.x; opts.y = state.y; }
  mainWindow = new BrowserWindow(opts);

  if (isRelease) {
    mainWindow.webContents.on('before-input-event', (event, input) => {
      const key = String(input.key || '').toUpperCase();
      if (key === 'F12' || ((input.control || input.meta) && input.shift && key === 'I')) event.preventDefault();
    });
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedUrl(url)) return { action: 'allow' };
    openExternalIfHttp(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (isAllowedUrl(url) || String(url).startsWith('file://')) return;
    event.preventDefault();
    openExternalIfHttp(url);
  });

  mainWindow.webContents.on('did-fail-load', (_e, code, desc, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    if (String(validatedURL || '').startsWith('file://')) return;
    showError(`Cannot open the admin panel (${desc || code}).`, code);
  });

  // Detect HTTP 4xx/5xx on main-frame navigations (Electron loads 404 pages "successfully").
  mainWindow.webContents.on('did-navigate', (_e, url, httpResponseCode) => {
    if (String(url || '').startsWith('file://')) return;
    if (httpResponseCode >= 400) {
      showError(`Cannot open the admin panel (HTTP ${httpResponseCode}).`, httpResponseCode);
    }
  });

  mainWindow.webContents.on('did-finish-load', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const url = mainWindow.webContents.getURL() || '';
    if (url.startsWith(ALLOWED_ORIGIN)) retryAttempt = 0;
  });

  mainWindow.on('close', saveWindowState);
  mainWindow.on('closed', () => { mainWindow = null; });
  loadAdmin();
}

function buildMenu() {
  const template = [
    { label: 'REAL PLAY', submenu: [
      { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => { if (mainWindow) { retryAttempt = 0; loadAdmin(); } } },
      { type: 'separator' },
      { role: 'quit', label: 'Quit' },
    ]},
    { label: 'View', submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function start() {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) { app.quit(); return; }
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  app.whenReady().then(() => {
    if (isRelease) session.defaultSession.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
    buildMenu();
    createWindow();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}

module.exports = { ADMIN_URL, DEFAULT_ADMIN_URL, ALLOWED_ORIGIN, isAllowedUrl, start };

if (app && typeof app.whenReady === 'function' && require.main === module) start();
