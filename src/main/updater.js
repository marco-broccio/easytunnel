'use strict';
/*
 * Automatic updates from GitHub Releases (electron-updater).
 *
 *  - Windows (NSIS installer) and Linux (AppImage): download in background,
 *    then "Riavvia e aggiorna".
 *  - macOS and Linux .deb: Apple only allows in-place updates for signed apps
 *    and .deb needs the package manager, so the app just announces the new
 *    version and opens the download page.
 */
const { app, shell } = require('electron');

const REPO = 'marco-broccio/easytunnel';
const RELEASES_URL = `https://github.com/${REPO}/releases/latest`;
const CHECK_EVERY = 6 * 60 * 60 * 1000; // 6h
const FIRST_CHECK_DELAY = 15 * 1000;

let autoUpdater = null;
try {
  ({ autoUpdater } = require('electron-updater'));
} catch (e) {
  console.error('[updater] electron-updater non disponibile:', e.message);
}

function friendlyError(e) {
  const m = String((e && e.message) || e).split('\n')[0];
  if (/No published versions/i.test(m)) return 'nessuna versione ancora pubblicata su GitHub';
  if (/ENOTFOUND|EAI_AGAIN|ENETUNREACH|ECONNREFUSED|ETIMEDOUT|net::ERR_/i.test(m)) return 'GitHub non raggiungibile (sei offline?)';
  if (/\b404\b/.test(m)) return 'pagina dei rilasci non trovata';
  return m;
}

class Updater {
  constructor({ store, send, notify }) {
    this.store = store;
    this.send = send;
    this.notify = notify;
    this.timer = null;
    this.notifiedVersion = null;
    this.state = { state: 'idle', current: app.getVersion(), version: null, percent: 0, error: null, manual: !this.canInstall, lastCheck: null };
  }

  /** Updates work only in packaged builds. */
  get supported() {
    return app.isPackaged && !!autoUpdater;
  }

  /** Whether the update can be installed in place (vs. manual download). */
  get canInstall() {
    if (process.platform === 'darwin') return false;
    if (process.platform === 'linux') return !!process.env.APPIMAGE;
    return true;
  }

  set(patch) {
    this.state = { ...this.state, ...patch };
    this.send('update:state', this.state);
  }

  init() {
    if (!this.supported) {
      this.set({ state: 'unsupported' });
      return;
    }
    autoUpdater.autoDownload = this.canInstall;
    autoUpdater.autoInstallOnAppQuit = this.canInstall;
    autoUpdater.allowPrerelease = false;
    autoUpdater.logger = null;

    autoUpdater.on('checking-for-update', () => this.set({ state: 'checking', error: null }));
    autoUpdater.on('update-not-available', () => this.set({ state: 'none', lastCheck: Date.now() }));
    autoUpdater.on('update-available', (info) => {
      this.set({ state: this.canInstall ? 'downloading' : 'available', version: info.version, percent: 0, lastCheck: Date.now() });
      if (!this.canInstall && this.notifiedVersion !== info.version) {
        this.notifiedVersion = info.version;
        this.notify(`Nuova versione ${info.version} disponibile`, 'Apri EasyTunnel e clicca "Scarica" per aggiornare.');
      }
    });
    autoUpdater.on('download-progress', (p) => this.set({ state: 'downloading', percent: Math.round(p.percent || 0) }));
    autoUpdater.on('update-downloaded', (info) => {
      this.set({ state: 'downloaded', version: info.version, percent: 100 });
      if (this.notifiedVersion !== info.version) {
        this.notifiedVersion = info.version;
        this.notify(`EasyTunnel ${info.version} è pronto`, 'Riavvia l\'app per completare l\'aggiornamento (anche più tardi: verrà installato alla chiusura).');
      }
    });
    autoUpdater.on('error', (e) => this.set({ state: 'error', error: friendlyError(e) }));

    setTimeout(() => this.autoCheck(), FIRST_CHECK_DELAY);
    this.timer = setInterval(() => this.autoCheck(), CHECK_EVERY);
  }

  autoCheck() {
    if (this.store.getSettings().autoUpdate && !['downloading', 'downloaded'].includes(this.state.state)) this.check();
  }

  async check() {
    if (!this.supported) return this.state;
    try {
      await autoUpdater.checkForUpdates();
    } catch (e) {
      this.set({ state: 'error', error: friendlyError(e) });
    }
    return this.state;
  }

  install() {
    if (this.state.state !== 'downloaded') return false;
    setImmediate(() => autoUpdater.quitAndInstall(false, true));
    return true;
  }

  openDownload() {
    return shell.openExternal(RELEASES_URL);
  }
}

module.exports = { Updater, RELEASES_URL };
