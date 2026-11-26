'use strict';
const { app, Tray, Menu, nativeImage } = require('electron');
const path = require('path');

const STATUS_LABEL = {
  connected: 'Connesso',
  connecting: 'Connessione…',
  reconnecting: 'Riconnessione…',
  error: 'Errore',
  disconnected: 'Disconnesso',
};

class TrayController {
  constructor({ assetsDir, manager, store, showWindow, openSettings, quit }) {
    this.assetsDir = assetsDir;
    this.manager = manager;
    this.store = store;
    this.showWindow = showWindow;
    this.openSettings = openSettings;
    this.quit = quit;
    this.tray = null;
    this.timer = null;
    this.images = {};
  }

  _img(name) {
    if (!this.images[name]) {
      const img = nativeImage.createFromPath(path.join(this.assetsDir, `tray-${name}.png`));
      const size = process.platform === 'darwin' ? 18 : process.platform === 'win32' ? 16 : 22;
      this.images[name] = img.resize({ width: size, height: size, quality: 'best' });
    }
    return this.images[name];
  }

  init() {
    try {
      this.tray = new Tray(this._img('idle'));
    } catch (e) {
      console.error('[tray] non disponibile:', e.message);
      return false;
    }
    this.tray.setToolTip('EasyTunnel');
    if (process.platform !== 'darwin') this.tray.on('click', () => this.showWindow());
    this.refresh(true);
    return true;
  }

  get available() {
    return !!this.tray;
  }

  refresh(now = false) {
    if (!this.tray) return;
    clearTimeout(this.timer);
    if (now) return this._render();
    this.timer = setTimeout(() => this._render(), 120);
  }

  _render() {
    if (!this.tray || this.tray.isDestroyed()) return;
    const c = this.manager.counts();
    const state = c.error ? 'error' : c.pending ? 'warn' : c.connected ? 'active' : 'idle';
    this.tray.setImage(this._img(state));
    this.tray.setToolTip(`EasyTunnel v${app.getVersion()} — ${c.connected}/${c.total} tunnel attivi`);

    const tunnelItems = this.store.listTunnels().map((cfg) => {
      const snap = this.manager.snapshot(cfg.id);
      const active = snap.wanted || snap.status === 'connected';
      return {
        label: `${cfg.name}  ·  :${cfg.localPort}  —  ${STATUS_LABEL[snap.status] || snap.status}`,
        type: 'checkbox',
        checked: active,
        click: () => this.manager.toggle(cfg.id),
      };
    });

    const menu = Menu.buildFromTemplate([
      { label: `EasyTunnel v${app.getVersion()} — ${c.connected}/${c.total} attivi`, enabled: false },
      { type: 'separator' },
      ...(tunnelItems.length ? tunnelItems : [{ label: 'Nessun tunnel configurato', enabled: false }]),
      { type: 'separator' },
      { label: 'Connetti tutti', enabled: c.total > 0, click: () => this.manager.connectAll() },
      { label: 'Disconnetti tutti', enabled: c.connected + c.pending > 0, click: () => this.manager.disconnectAll() },
      { type: 'separator' },
      { label: 'Apri EasyTunnel', click: () => this.showWindow() },
      { label: 'Impostazioni…', click: () => this.openSettings() },
      { type: 'separator' },
      { label: 'Esci', click: () => this.quit() },
    ]);
    this.tray.setContextMenu(menu);
  }

  destroy() {
    clearTimeout(this.timer);
    if (this.tray && !this.tray.isDestroyed()) this.tray.destroy();
    this.tray = null;
  }
}

module.exports = { TrayController };
