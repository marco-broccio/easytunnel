'use strict';
const {
  app, BrowserWindow, ipcMain, Notification, dialog, shell, powerMonitor, nativeTheme, clipboard, Menu,
} = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Store, sanitizeTunnel } = require('./store');
const { TunnelManager } = require('./tunnelManager');
const { TrayController } = require('./tray');
const autostart = require('./autostart');
const { Updater } = require('./updater');

const APP_ID = 'com.easytunnel.app';
const ASSETS = path.join(__dirname, '..', '..', 'assets');
const DEV = process.argv.includes('--dev');

let win = null;
let store = null;
let manager = null;
let tray = null;
let updater = null;
let quitting = false;
let hiddenHintShown = false;

if (process.platform === 'win32') app.setAppUserModelId(APP_ID);
// Optional custom data folder (portable setups, testing).
if (process.env.EASYTUNNEL_DATA_DIR) app.setPath('userData', path.resolve(process.env.EASYTUNNEL_DATA_DIR));

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.whenReady().then(bootstrap);
}

// ---------------------------------------------------------------- window
function createWindow(show) {
  win = new BrowserWindow({
    width: 1200,
    height: 780,
    minWidth: 940,
    minHeight: 620,
    show: false,
    title: `EasyTunnel v${app.getVersion()}`,
    icon: path.join(ASSETS, 'icon.png'),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0a0f1c' : '#f5f7fb',
    autoHideMenuBar: true,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  if (process.platform !== 'darwin') win.removeMenu();
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.once('ready-to-show', () => {
    if (show) win.show();
    if (DEV) win.webContents.openDevTools({ mode: 'detach' });
  });
  win.on('close', (e) => {
    if (quitting) return;
    if (store.getSettings().closeToTray && tray && tray.available) {
      e.preventDefault();
      win.hide();
      if (process.platform === 'darwin' && app.dock) app.dock.hide();
      if (!hiddenHintShown) {
        hiddenHintShown = true;
        notify('EasyTunnel è ancora attivo', 'I tunnel restano aperti in background. Usa l\'icona nella barra di sistema per gestirli.', true);
      }
    }
  });
  win.on('closed', () => { win = null; });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

function showWindow() {
  if (process.platform === 'darwin' && app.dock) app.dock.show();
  if (!win || win.isDestroyed()) {
    createWindow(true);
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function notify(title, body, force = false, kind = 'info') {
  const s = store.getSettings();
  send('toast', { title: title.replace(/^[^\p{L}\p{N}]+/u, ''), body, kind });
  if (!force && !s.notifications.enabled) return;
  // When the window is in front the in-app toast is enough.
  if (!force && win && !win.isDestroyed() && win.isVisible() && win.isFocused()) return;
  if (!Notification.isSupported()) return;
  const n = new Notification({
    title,
    body,
    icon: path.join(ASSETS, 'icon.png'),
    silent: !s.notifications.sound,
  });
  n.on('click', () => showWindow());
  n.show();
}

function quit() {
  quitting = true;
  app.quit();
}

// ---------------------------------------------------------------- status → notifications
function onStatus({ id, status, prev, error }) {
  send('tunnel:state', manager.snapshot(id));
  if (tray) tray.refresh();
  if (quitting) return;
  const cfg = store.getTunnel(id);
  if (!cfg) return;
  const n = store.getSettings().notifications;
  const route = `localhost:${cfg.localPort} → ${cfg.remoteHost}:${cfg.remotePort}`;

  if (status === 'connected' && prev !== 'connected') {
    if (n.enabled && n.onConnect) notify(prev === 'reconnecting' ? `✅ ${cfg.name} ripristinato` : `✅ ${cfg.name} connesso`, route, false, 'success');
    else send('toast', { title: `${cfg.name} connesso`, body: route, kind: 'success' });
  } else if (status === 'reconnecting' && prev === 'connected') {
    if (n.enabled && n.onDisconnect) notify(`⚠️ ${cfg.name}: connessione persa`, `${error || ''}\nRiconnessione automatica in corso…`, false, 'warn');
    else send('toast', { title: `${cfg.name}: connessione persa`, body: 'Riconnessione in corso…', kind: 'warn' });
  } else if (status === 'error' && prev !== 'error') {
    if (n.enabled && n.onError) notify(`❌ ${cfg.name}: errore`, error || 'Errore sconosciuto', false, 'error');
    else send('toast', { title: `${cfg.name}: errore`, body: error || '', kind: 'error' });
  } else if (status === 'disconnected' && prev === 'connected') {
    if (n.enabled && n.onDisconnect) notify(`${cfg.name} disconnesso`, route, false, 'info');
    else send('toast', { title: `${cfg.name} disconnesso`, body: route, kind: 'info' });
  }
}

// ---------------------------------------------------------------- IPC
function publicTunnels() {
  return store.listPublic();
}

function mergeSecretsForTest(id, provided = {}) {
  const stored = id ? store.getSecrets(id) : {};
  const out = { ...stored };
  for (const [k, v] of Object.entries(provided || {})) if (typeof v === 'string' && v.length) out[k] = v;
  return out;
}

function registerIpc() {
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    encryption: store.encryptionStatus(),
    dataDir: store.dir,
    launchAtLogin: autostart.isLaunchAtLogin(),
    trayAvailable: !!(tray && tray.available),
  }));

  ipcMain.handle('tunnels:list', () => ({ tunnels: publicTunnels(), states: manager.snapshots() }));

  ipcMain.handle('tunnels:save', (_e, { config, secrets }) => {
    const isNew = !config.id || !store.getTunnel(config.id);
    const saved = store.upsertTunnel(config);
    store.setSecrets(saved.id, secrets || {});
    if (!isNew) manager.configChanged(saved.id);
    if (tray) tray.refresh();
    return { ...saved, secrets: store.secretFlags(saved.id) };
  });

  ipcMain.handle('tunnels:duplicate', (_e, id) => {
    const src = store.getTunnel(id);
    if (!src) throw new Error('Tunnel non trovato');
    const used = new Set(store.listTunnels().map((t) => t.localPort));
    let p = src.localPort + 1;
    while (used.has(p) && p < 65535) p++;
    const copy = store.upsertTunnel({ ...src, id: crypto.randomUUID(), name: `${src.name} (copia)`, localPort: p, autoConnect: false, createdAt: Date.now() });
    store.secrets[copy.id] = { ...(store.secrets[src.id] || {}) };
    store.saveSecrets();
    if (tray) tray.refresh();
    return copy;
  });

  ipcMain.handle('tunnels:delete', (_e, id) => {
    manager.remove(id);
    store.deleteTunnel(id);
    if (tray) tray.refresh();
    return true;
  });

  ipcMain.handle('tunnels:reorder', (_e, ids) => { store.reorder(ids); if (tray) tray.refresh(); return true; });
  ipcMain.handle('tunnels:connect', (_e, id) => { manager.connect(id); return manager.snapshot(id); });
  ipcMain.handle('tunnels:disconnect', (_e, id) => { manager.disconnect(id); return manager.snapshot(id); });
  ipcMain.handle('tunnels:connectAll', () => { manager.connectAll(); return true; });
  ipcMain.handle('tunnels:disconnectAll', () => { manager.disconnectAll(); return true; });
  ipcMain.handle('tunnels:states', () => manager.snapshots());
  ipcMain.handle('tunnels:logs', (_e, id) => manager.logs(id));
  ipcMain.handle('tunnels:clearLogs', (_e, id) => { manager.clearLogs(id); return true; });

  ipcMain.handle('tunnels:test', async (_e, { config, secrets }) => {
    let cfg;
    try {
      cfg = sanitizeTunnel(config);
    } catch (e) {
      return { ok: false, logs: [{ ts: Date.now(), level: 'error', msg: e.message }] };
    }
    return manager.test(cfg, mergeSecretsForTest(config.id, secrets));
  });

  ipcMain.handle('settings:get', () => store.getSettings());
  ipcMain.handle('settings:set', (_e, patch) => {
    const before = store.getSettings().launchAtLogin;
    const s = store.updateSettings(patch || {});
    if (patch && 'launchAtLogin' in patch && patch.launchAtLogin !== before) {
      try {
        autostart.setLaunchAtLogin(s.launchAtLogin);
      } catch (e) {
        store.updateSettings({ launchAtLogin: before });
        throw new Error(`Impossibile configurare l'avvio automatico: ${e.message}`);
      }
    }
    if (patch && 'theme' in patch) nativeTheme.themeSource = s.theme;
    return store.getSettings();
  });

  ipcMain.handle('knownHosts:list', () => store.listKnownHosts());
  ipcMain.handle('knownHosts:forget', (_e, key) => { store.forgetKnownHost(key); return store.listKnownHosts(); });

  ipcMain.handle('dialog:pickKey', async () => {
    const home = app.getPath('home');
    const sshDir = path.join(home, '.ssh');
    const r = await dialog.showOpenDialog(win, {
      title: 'Seleziona la chiave privata SSH',
      defaultPath: fs.existsSync(sshDir) ? sshDir : home,
      properties: ['openFile', 'showHiddenFiles'],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const p = r.filePaths[0];
    return p.startsWith(home + path.sep) ? `~${p.slice(home.length)}` : p;
  });

  ipcMain.handle('config:export', async () => {
    const r = await dialog.showSaveDialog(win, {
      title: 'Esporta tunnel',
      defaultPath: path.join(app.getPath('documents'), 'easytunnel-tunnels.json'),
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (r.canceled || !r.filePath) return null;
    const tunnels = store.listTunnels().map(({ createdAt, updatedAt, ...t }) => t);
    fs.writeFileSync(r.filePath, JSON.stringify({ app: 'EasyTunnel', format: 1, exportedAt: new Date().toISOString(), tunnels }, null, 2));
    return { path: r.filePath, count: tunnels.length };
  });

  ipcMain.handle('config:import', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Importa tunnel',
      filters: [{ name: 'JSON', extensions: ['json'] }],
      properties: ['openFile'],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const data = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8'));
    const list = Array.isArray(data) ? data : data.tunnels;
    if (!Array.isArray(list)) throw new Error('File non valido: nessun tunnel trovato');
    let imported = 0;
    const errors = [];
    for (const t of list) {
      try {
        store.upsertTunnel({ ...t, id: crypto.randomUUID(), autoConnect: false });
        imported++;
      } catch (e) {
        errors.push(`${t.name || 'senza nome'}: ${e.message.split('\n')[0]}`);
      }
    }
    if (tray) tray.refresh();
    return { imported, errors };
  });

  ipcMain.handle('update:status', () => updater.state);
  ipcMain.handle('update:check', () => updater.check());
  ipcMain.handle('update:install', () => updater.install());
  ipcMain.handle('update:download', () => updater.openDownload());

  ipcMain.handle('clipboard:write', (_e, text) => { clipboard.writeText(String(text)); return true; });
  ipcMain.handle('shell:openData', () => shell.openPath(store.dir));
}

// ---------------------------------------------------------------- bootstrap
function bootstrap() {
  store = new Store(app.getPath('userData'));
  manager = new TunnelManager(store);
  manager.on('status', onStatus);
  manager.on('log', (p) => send('tunnel:log', p));
  manager.on('failover', ({ id, index }) => {
    send('tunnel:state', manager.snapshot(id));
    const cfg = store.getTunnel(id);
    if (!cfg || quitting) return;
    const d = index === 0 ? { host: cfg.remoteHost, port: cfg.remotePort } : cfg.fallbacks[index - 1];
    if (!d) return;
    const n = store.getSettings().notifications;
    const title = `⚠️ ${cfg.name}: failover`;
    const body = index === 0 ? `Tornato alla destinazione principale ${d.host}:${d.port}` : `Destinazione principale non raggiungibile, ora uso ${d.host}:${d.port}`;
    if (n.enabled && n.onError) notify(title, body, false, 'warn');
    else send('toast', { title: `${cfg.name}: failover`, body, kind: 'warn' });
  });

  const settings = store.getSettings();
  nativeTheme.themeSource = settings.theme || 'system';

  // Keep the OS login item in sync with the stored preference.
  try {
    if (autostart.isLaunchAtLogin() !== settings.launchAtLogin) autostart.setLaunchAtLogin(settings.launchAtLogin);
  } catch (e) {
    console.error('[autostart]', e.message);
  }

  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' },
    ]));
  }

  updater = new Updater({ store, send, notify: (title, body) => notify(title, body, false, 'info') });
  registerIpc();

  tray = new TrayController({
    assetsDir: ASSETS,
    manager,
    store,
    showWindow,
    openSettings: () => { showWindow(); send('navigate', 'settings'); },
    quit,
  });
  tray.init();

  const startHidden = autostart.launchedAtLogin() && settings.startMinimized && tray.available;
  createWindow(!startHidden);
  if (startHidden && process.platform === 'darwin' && app.dock) app.dock.hide();

  if (settings.autoConnectOnStartup) manager.autoConnect();
  updater.init();

  powerMonitor.on('resume', () => {
    if (store.getSettings().reconnectOnResume) setTimeout(() => manager.restartWanted(), 3000);
  });

  app.on('activate', () => showWindow());
}

app.on('window-all-closed', () => {
  if (!tray || !tray.available || !store.getSettings().closeToTray) quit();
});

app.on('before-quit', () => {
  quitting = true;
  if (manager) manager.disconnectAll();
  if (tray) tray.destroy();
});
