'use strict';
/*
 * "Launch at login" for all platforms.
 *  - macOS / Windows: Electron login items API.
 *  - Linux: XDG autostart .desktop file in ~/.config/autostart.
 */
const { app } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HIDDEN_FLAG = '--hidden';

function linuxDesktopFile() {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'autostart', 'easytunnel.desktop');
}

function execCommand() {
  const q = (s) => `"${String(s).replace(/(["\\$`])/g, '\\$1')}"`;
  if (process.env.APPIMAGE) return `${q(process.env.APPIMAGE)} ${HIDDEN_FLAG}`;
  if (!app.isPackaged) return `${q(process.execPath)} ${q(app.getAppPath())} ${HIDDEN_FLAG}`;
  return `${q(process.execPath)} ${HIDDEN_FLAG}`;
}

function setLaunchAtLogin(enabled) {
  if (process.platform === 'linux') {
    const file = linuxDesktopFile();
    if (enabled) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, [
        '[Desktop Entry]',
        'Type=Application',
        'Name=EasyTunnel',
        'Comment=Gestione tunnel SSH',
        `Exec=${execCommand()}`,
        'Terminal=false',
        'X-GNOME-Autostart-enabled=true',
        'X-GNOME-Autostart-Delay=5',
        '',
      ].join('\n'));
    } else {
      try { fs.unlinkSync(file); } catch { /* not present */ }
    }
    return;
  }
  const opts = { openAtLogin: !!enabled, openAsHidden: true, args: [HIDDEN_FLAG] };
  if (!app.isPackaged) {
    opts.path = process.execPath;
    opts.args = [app.getAppPath(), HIDDEN_FLAG];
  }
  app.setLoginItemSettings(opts);
}

function isLaunchAtLogin() {
  if (process.platform === 'linux') return fs.existsSync(linuxDesktopFile());
  const opts = app.isPackaged ? {} : { path: process.execPath, args: [app.getAppPath(), HIDDEN_FLAG] };
  return !!app.getLoginItemSettings(opts).openAtLogin;
}

/** True when the OS started us at login (so the window should stay in the tray). */
function launchedAtLogin() {
  if (process.argv.includes(HIDDEN_FLAG)) return true;
  if (process.platform === 'darwin') {
    try { return !!app.getLoginItemSettings().wasOpenedAtLogin; } catch { return false; }
  }
  return false;
}

module.exports = { setLaunchAtLogin, isLaunchAtLogin, launchedAtLogin };
