'use strict';
/*
 * Automatic updates from GitHub Releases (electron-updater).
 *
 *  - Windows (NSIS installer), Linux AppImage and .deb: download in background,
 *    then "Riavvia e aggiorna". The .deb is installed with dpkg through pkexec,
 *    so the system asks for the user's password (only on explicit click, never
 *    on quit).
 *  - macOS: Squirrel.Mac only accepts updates whose code signature matches the
 *    running app, which ad-hoc signing cannot guarantee, so the app just
 *    announces the new version and opens the download page.
 */
const fs = require('fs');
const path = require('path');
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
    this.state = { state: 'idle', current: app.getVersion(), version: null, percent: 0, error: null, manual: !this.canInstall, needsAuth: this.isDeb, lastCheck: null };
  }

  /** Installed from the .deb package (electron-builder writes resources/package-type). */
  get isDeb() {
    if (process.platform !== 'linux' || process.env.APPIMAGE) return false;
    try { return fs.readFileSync(path.join(process.resourcesPath, 'package-type'), 'utf8').trim() === 'deb'; } catch { return false; }
  }

  /** Updates work only in packaged builds. */
  get supported() {
    return app.isPackaged && !!autoUpdater;
  }

  /** Whether the update can be installed in place (vs. manual download). */
  get canInstall() {
    if (process.platform === 'darwin') return false;
    if (process.platform === 'linux') return !!process.env.APPIMAGE || this.isDeb;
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
    // a .deb install needs the password prompt: only when the user clicks
    autoUpdater.autoInstallOnAppQuit = this.canInstall && !this.isDeb;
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
        this.notify(`EasyTunnel ${info.version} è pronto`, this.isDeb
          ? 'Apri EasyTunnel e clicca "Riavvia e aggiorna" (verrà chiesta la password del computer).'
          : 'Riavvia l\'app per completare l\'aggiornamento (anche più tardi: verrà installato alla chiusura).');
      }
    });
    autoUpdater.on('error', (e) => {
      // e.g. password prompt cancelled during a .deb install: keep the update ready to retry
      if (this.state.state === 'downloaded') return this.set({ error: `Installazione non riuscita: ${friendlyError(e)}` });
      this.set({ state: 'error', error: friendlyError(e) });
    });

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
