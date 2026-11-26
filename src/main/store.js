'use strict';
/*
 * Persistent storage for settings, tunnel definitions and known host keys
 * (config.json) and for credentials (secrets.json).
 *
 * Secrets are encrypted with Electron's safeStorage (Keychain on macOS,
 * DPAPI on Windows, libsecret/kwallet on Linux) and are never sent to the
 * renderer process: the UI only receives flags telling whether a secret exists.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { safeStorage } = require('electron');

const DEFAULT_SETTINGS = {
  launchAtLogin: false,
  startMinimized: true,
  autoConnectOnStartup: true,
  closeToTray: true,
  autoReconnect: true,
  maxReconnectAttempts: 0, // 0 = infinite
  keepaliveInterval: 15, // seconds
  reconnectOnResume: true,
  theme: 'system', // system | dark | light
  autoUpdate: true,
  notifications: {
    enabled: true,
    onConnect: true,
    onDisconnect: true,
    onError: true,
    sound: false,
  },
};

const SECRET_KEYS = ['password', 'passphrase', 'jumpPassword', 'jumpPassphrase'];
const ENVIRONMENTS = ['test', 'prod', 'dev', 'other'];
const AUTH_TYPES = ['password', 'key', 'agent'];
const MAX_FALLBACKS = 5;

function deepMerge(base, patch) {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') {
      out[k] = deepMerge(base[k], v);
    } else if (k in base) {
      out[k] = v;
    }
  }
  return out;
}

function str(v, max = 255) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}
function port(v, def) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : def;
}

/** Normalizes and validates a tunnel definition coming from the UI. Throws on invalid data. */
function sanitizeTunnel(input) {
  const t = {
    id: str(input.id, 64) || crypto.randomUUID(),
    name: str(input.name, 80),
    description: str(input.description, 500),
    environment: ENVIRONMENTS.includes(input.environment) ? input.environment : 'other',
    sshHost: str(input.sshHost),
    sshPort: port(input.sshPort, 22),
    username: str(input.username, 128),
    authType: AUTH_TYPES.includes(input.authType) ? input.authType : 'password',
    keyPath: str(input.keyPath, 1024),
    localBindAddress: str(input.localBindAddress, 64) || '127.0.0.1',
    localPort: port(input.localPort, null),
    remoteHost: str(input.remoteHost),
    remotePort: port(input.remotePort, null),
    // Backup destinations tried in order when the primary one is unreachable (failover).
    fallbacks: (Array.isArray(input.fallbacks) ? input.fallbacks : [])
      .map((f) => ({ host: str(f && f.host), port: port(f && f.port, null) }))
      .filter((f) => f.host || f.port)
      .slice(0, MAX_FALLBACKS),
    autoConnect: !!input.autoConnect,
    jump: {
      enabled: !!(input.jump && input.jump.enabled),
      host: str(input.jump && input.jump.host),
      port: port(input.jump && input.jump.port, 22),
      username: str(input.jump && input.jump.username, 128),
      authType: AUTH_TYPES.includes(input.jump && input.jump.authType) ? input.jump.authType : 'password',
      keyPath: str(input.jump && input.jump.keyPath, 1024),
    },
    createdAt: Number(input.createdAt) || Date.now(),
    updatedAt: Date.now(),
  };
  const errors = [];
  if (!t.name) errors.push('Il nome è obbligatorio');
  if (!t.sshHost) errors.push('Host SSH obbligatorio');
  if (!t.username) errors.push('Utente SSH obbligatorio');
  if (!t.localPort) errors.push('Porta locale non valida (1-65535)');
  if (!t.remoteHost) errors.push('Host di destinazione obbligatorio');
  if (!t.remotePort) errors.push('Porta di destinazione non valida (1-65535)');
  t.fallbacks.forEach((f, i) => {
    if (!f.host || !f.port) errors.push(`Destinazione di riserva ${i + 1}: host e porta (1-65535) obbligatori`);
  });
  if (t.authType === 'key' && !t.keyPath) errors.push('Seleziona il file della chiave privata');
  if (t.jump.enabled) {
    if (!t.jump.host) errors.push('Host del jump server obbligatorio');
    if (!t.jump.username) errors.push('Utente del jump server obbligatorio');
    if (t.jump.authType === 'key' && !t.jump.keyPath) errors.push('Seleziona la chiave privata del jump server');
  }
  if (errors.length) {
    const e = new Error(errors.join('\n'));
    e.validation = errors;
    throw e;
  }
  return t;
}

class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'config.json');
    this.secretsFile = path.join(dir, 'secrets.json');
    fs.mkdirSync(dir, { recursive: true });
    this.data = { version: 1, settings: { ...DEFAULT_SETTINGS }, tunnels: [], knownHosts: {} };
    this.secrets = {};
    this._load();
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data.settings = deepMerge(DEFAULT_SETTINGS, raw.settings);
      this.data.tunnels = Array.isArray(raw.tunnels) ? raw.tunnels : [];
      this.data.knownHosts = raw.knownHosts && typeof raw.knownHosts === 'object' ? raw.knownHosts : {};
    } catch (e) {
      if (e.code !== 'ENOENT') console.error('[store] config non leggibile, uso i default:', e.message);
    }
    try {
      this.secrets = JSON.parse(fs.readFileSync(this.secretsFile, 'utf8')) || {};
    } catch (e) {
      if (e.code !== 'ENOENT') console.error('[store] secrets non leggibili:', e.message);
    }
  }

  _write(file, obj, mode) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode });
    fs.renameSync(tmp, file);
  }
  save() {
    this._write(this.file, this.data, 0o644);
  }
  saveSecrets() {
    this._write(this.secretsFile, this.secrets, 0o600);
  }

  // ---------- encryption ----------
  encryptionStatus() {
    const available = safeStorage.isEncryptionAvailable();
    let backend = null;
    if (process.platform === 'linux' && typeof safeStorage.getSelectedStorageBackend === 'function') {
      try { backend = safeStorage.getSelectedStorageBackend(); } catch { /* ignore */ }
    }
    const weak = !available || backend === 'basic_text';
    return { available, backend, weak };
  }
  _enc(value) {
    if (safeStorage.isEncryptionAvailable()) return 'enc:' + safeStorage.encryptString(value).toString('base64');
    return 'b64:' + Buffer.from(value, 'utf8').toString('base64');
  }
  _dec(value) {
    if (typeof value !== 'string') return undefined;
    try {
      if (value.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(value.slice(4), 'base64'));
      if (value.startsWith('b64:')) return Buffer.from(value.slice(4), 'base64').toString('utf8');
    } catch (e) {
      console.error('[store] impossibile decifrare un segreto:', e.message);
    }
    return undefined;
  }

  // ---------- settings ----------
  getSettings() {
    return this.data.settings;
  }
  updateSettings(patch) {
    this.data.settings = deepMerge(this.data.settings, patch);
    this.save();
    return this.data.settings;
  }

  // ---------- tunnels ----------
  listTunnels() {
    return this.data.tunnels;
  }
  getTunnel(id) {
    return this.data.tunnels.find((t) => t.id === id) || null;
  }
  /** Returns tunnels enriched with flags about stored secrets (never the secrets themselves). */
  listPublic() {
    return this.data.tunnels.map((t) => ({ ...t, secrets: this.secretFlags(t.id) }));
  }
  upsertTunnel(input) {
    const t = sanitizeTunnel(input);
    const clash = this.data.tunnels.find(
      (o) => o.id !== t.id && o.localPort === t.localPort &&
        (o.localBindAddress === t.localBindAddress || o.localBindAddress === '0.0.0.0' || t.localBindAddress === '0.0.0.0')
    );
    if (clash) throw new Error(`La porta locale ${t.localPort} è già usata dal tunnel "${clash.name}"`);
    const idx = this.data.tunnels.findIndex((o) => o.id === t.id);
    if (idx >= 0) {
      t.createdAt = this.data.tunnels[idx].createdAt || t.createdAt;
      this.data.tunnels[idx] = t;
    } else {
      this.data.tunnels.push(t);
    }
    this.save();
    return t;
  }
  deleteTunnel(id) {
    this.data.tunnels = this.data.tunnels.filter((t) => t.id !== id);
    delete this.secrets[id];
    this.save();
    this.saveSecrets();
  }
  reorder(ids) {
    const map = new Map(this.data.tunnels.map((t) => [t.id, t]));
    const ordered = ids.map((id) => map.get(id)).filter(Boolean);
    for (const t of this.data.tunnels) if (!ids.includes(t.id)) ordered.push(t);
    this.data.tunnels = ordered;
    this.save();
  }

  // ---------- secrets ----------
  getSecrets(id) {
    const s = this.secrets[id] || {};
    const out = {};
    for (const k of SECRET_KEYS) {
      const v = this._dec(s[k]);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  secretFlags(id) {
    const s = this.secrets[id] || {};
    return Object.fromEntries(SECRET_KEYS.map((k) => [k, !!s[k]]));
  }
  /**
   * patch semantics per key: non-empty string = set, null = remove, absent/empty = keep.
   */
  setSecrets(id, patch) {
    if (!patch) return;
    const cur = { ...(this.secrets[id] || {}) };
    for (const k of SECRET_KEYS) {
      if (!(k in patch)) continue;
      if (patch[k] === null) delete cur[k];
      else if (typeof patch[k] === 'string' && patch[k].length) cur[k] = this._enc(patch[k]);
    }
    this.secrets[id] = cur;
    this.saveSecrets();
  }

  // ---------- known hosts (TOFU) ----------
  getKnownHost(key) {
    return this.data.knownHosts[key] || null;
  }
  setKnownHost(key, fingerprint) {
    this.data.knownHosts[key] = { fingerprint, addedAt: Date.now() };
    this.save();
  }
  listKnownHosts() {
    return Object.entries(this.data.knownHosts).map(([host, v]) => ({ host, ...v }));
  }
  forgetKnownHost(key) {
    delete this.data.knownHosts[key];
    this.save();
  }
}

module.exports = { Store, sanitizeTunnel, DEFAULT_SETTINGS, SECRET_KEYS };
