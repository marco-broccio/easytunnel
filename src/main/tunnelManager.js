'use strict';
/*
 * SSH local port forwarding engine built on ssh2 (pure JS: no dependency on
 * the system `ssh` binary, so it behaves the same on macOS, Linux and Windows).
 *
 *   localhost:<localPort>  ──►  SSH server (optionally via jump host)  ──►  remoteHost:remotePort
 *
 * Each Tunnel owns one SSH connection and one local TCP listener. It reconnects
 * with exponential backoff, verifies host keys (trust on first use) and keeps
 * traffic statistics.
 */
const { Client } = require('ssh2');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const MAX_LOGS = 300;

function expandHome(p) {
  if (!p) return p;
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(1));
  return p;
}

function defaultAgent() {
  if (process.platform === 'win32') return '\\\\.\\pipe\\openssh-ssh-agent';
  return process.env.SSH_AUTH_SOCK || null;
}

function fingerprint(key) {
  return 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
}

/** Turns low-level errors into readable (Italian) messages. */
function humanize(err, ctx = {}) {
  if (!err) return 'Errore sconosciuto';
  const m = String(err.message || err);
  if (err.hostKeyMismatch) return m;
  switch (err.code) {
    case 'ECONNREFUSED': return `Connessione rifiutata da ${err.address || ctx.host || 'host'}:${err.port || ctx.port || ''}`;
    case 'ENOTFOUND':
    case 'EAI_AGAIN': return `Host non trovato: ${err.hostname || ctx.host || ''}`;
    case 'ETIMEDOUT': return 'Timeout di connessione';
    case 'EHOSTUNREACH':
    case 'ENETUNREACH': return 'Rete o host non raggiungibile (VPN attiva?)';
    case 'ECONNRESET': return 'Connessione interrotta dal server';
    case 'EADDRINUSE': return `Porta locale ${ctx.localPort || ''} già in uso da un altro processo`;
    case 'EACCES': return `Permesso negato sulla porta locale ${ctx.localPort || ''} (le porte < 1024 richiedono privilegi)`;
    case 'EADDRNOTAVAIL': return `Indirizzo locale ${ctx.bind || ''} non disponibile`;
    case 'ENOENT': return `File non trovato: ${err.path || ''}`;
    default: break;
  }
  if (/All configured authentication methods failed/i.test(m)) return 'Autenticazione fallita: verifica utente, password o chiave';
  if (/Timed out while waiting for handshake/i.test(m)) return 'Timeout durante l\'handshake SSH';
  if (/Cannot parse privateKey|Unsupported key format/i.test(m)) return 'Chiave privata non valida o formato non supportato';
  if (/Encrypted private OpenSSH key detected, but no passphrase|bad passphrase|Bad passphrase/i.test(m)) return 'Passphrase della chiave mancante o errata';
  if (/Channel open failure/i.test(m) && !/prohibited/i.test(m)) return `Il server SSH non riesce a connettersi a ${ctx.remote || 'la destinazione'} (porta chiusa o host irraggiungibile)`;
  if (/Connection refused/i.test(m)) return `Destinazione rifiutata: il server SSH non riesce a raggiungere ${ctx.remote || 'la destinazione'}`;
  if (/administratively prohibited/i.test(m)) return 'Port forwarding non consentito dal server SSH (AllowTcpForwarding)';
  return m;
}

function buildConnConfig(auth, secrets) {
  const cfg = {
    host: auth.host,
    port: auth.port || 22,
    username: auth.username,
    readyTimeout: 20000,
  };
  switch (auth.authType) {
    case 'key': {
      const p = expandHome(auth.keyPath);
      cfg.privateKey = fs.readFileSync(p);
      if (secrets.passphrase) cfg.passphrase = secrets.passphrase;
      break;
    }
    case 'agent': {
      const agent = defaultAgent();
      if (!agent) throw new Error('SSH agent non disponibile (variabile SSH_AUTH_SOCK non impostata)');
      cfg.agent = agent;
      break;
    }
    default:
      cfg.password = secrets.password || '';
      cfg.tryKeyboard = true;
  }
  return cfg;
}

function connectClient(connCfg, opts) {
  return new Promise((resolve, reject) => {
    const c = new Client();
    let settled = false;
    let verifyError = null;
    const done = (err) => {
      if (settled) return;
      settled = true;
      if (err) {
        c.end();
        reject(verifyError || err);
      } else resolve(c);
    };
    c.on('ready', () => done(null));
    c.on('error', (err) => done(err));
    c.on('close', () => done(new Error('Connessione chiusa durante l\'handshake')));
    if (connCfg.tryKeyboard) {
      c.on('keyboard-interactive', (_n, _i, _l, prompts, finish) => finish(prompts.map(() => connCfg.password || '')));
    }
    c.connect({
      ...connCfg,
      sock: opts.sock,
      keepaliveInterval: Math.max(5, opts.keepalive || 15) * 1000,
      keepaliveCountMax: 3,
      hostVerifier: (key) => {
        const res = opts.verifyHost(connCfg.host, connCfg.port, fingerprint(key), opts.log);
        if (res !== true) {
          verifyError = new Error(res);
          verifyError.hostKeyMismatch = true;
          return false;
        }
        return true;
      },
    });
  });
}

/** Primary destination followed by the backup ones, in failover order. */
function destinations(t) {
  return [{ host: t.remoteHost, port: t.remotePort }, ...(t.fallbacks || [])].filter((d) => d.host && d.port);
}

const FORWARD_TIMEOUT = 10000;
// With backup destinations, don't wait the full timeout on a destination that
// is not answering: clients (e.g. Oracle with a 10s connect timeout) would give
// up before the failover happens. The last remaining candidate still gets the full timeout.
const FAILOVER_TIMEOUT = 4000;
// While a backup is in use, check the primary in background this often.
const PRIMARY_RETRY_MS = 5 * 60 * 1000;

/** Opens a direct-tcpip channel from the SSH server to host:port, with a timeout. */
function forwardOut(client, srcIP, srcPort, host, port, timeout = FORWARD_TIMEOUT) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      done = true;
      reject(new Error(`timeout dopo ${Math.round(timeout / 1000)}s`));
    }, timeout);
    try {
      client.forwardOut(srcIP, srcPort, host, port, (err, stream) => {
        if (done) { if (stream) stream.close(); return; }
        done = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(stream);
      });
    } catch (e) {
      clearTimeout(timer);
      reject(e);
    }
  });
}

/** Opens the SSH session (through the jump host when configured). */
async function openSession(t, secrets, h) {
  let jump = null;
  let sock;
  if (t.jump && t.jump.enabled) {
    const jcfg = buildConnConfig(
      { host: t.jump.host, port: t.jump.port, username: t.jump.username, authType: t.jump.authType, keyPath: t.jump.keyPath },
      { password: secrets.jumpPassword, passphrase: secrets.jumpPassphrase }
    );
    h.log('info', `Connessione al jump host ${t.jump.username}@${t.jump.host}:${t.jump.port}…`);
    try {
      jump = await connectClient(jcfg, h);
    } catch (e) {
      throw Object.assign(new Error(`Jump host: ${humanize(e, { host: t.jump.host, port: t.jump.port })}`), { hostKeyMismatch: e.hostKeyMismatch });
    }
    h.log('info', 'Jump host connesso');
    try {
      sock = await new Promise((res, rej) =>
        jump.forwardOut('127.0.0.1', 0, t.sshHost, t.sshPort, (e, s) => (e ? rej(e) : res(s)))
      );
    } catch (e) {
      jump.end();
      throw new Error(`Il jump host non raggiunge ${t.sshHost}:${t.sshPort} (${e.message})`);
    }
  }
  try {
    const cfg = buildConnConfig(
      { host: t.sshHost, port: t.sshPort, username: t.username, authType: t.authType, keyPath: t.keyPath },
      secrets
    );
    const client = await connectClient(cfg, { ...h, sock });
    return { client, jump };
  } catch (e) {
    if (jump) jump.end();
    throw e;
  }
}

class Tunnel extends EventEmitter {
  constructor(manager, id) {
    super();
    this.m = manager;
    this.id = id;
    this.status = 'disconnected';
    this.error = null;
    this.wanted = false;
    this.attempt = 0;
    this.gen = 0;
    this.client = null;
    this.jump = null;
    this.server = null;
    this.sockets = new Set();
    this.connectedAt = null;
    this.nextRetryAt = null;
    this.retryTimer = null;
    this.activeDest = 0;
    this.primaryTimer = null;
    this.stats = { bytesIn: 0, bytesOut: 0, active: 0, total: 0 };
    this.logs = [];
  }

  get config() {
    return this.m.getConfig(this.id);
  }

  log(level, msg) {
    const entry = { ts: Date.now(), level, msg };
    this.logs.push(entry);
    if (this.logs.length > MAX_LOGS) this.logs.splice(0, this.logs.length - MAX_LOGS);
    this.emit('log', entry);
  }

  snapshot() {
    return {
      id: this.id,
      status: this.status,
      error: this.error,
      wanted: this.wanted,
      connectedAt: this.connectedAt,
      nextRetryAt: this.nextRetryAt,
      attempt: this.attempt,
      activeDest: this.activeDest,
      stats: { ...this.stats },
    };
  }

  setStatus(status, error = null) {
    const prev = this.status;
    this.status = status;
    this.error = error;
    if (prev !== status || error) this.emit('status', status, prev, error);
  }

  start() {
    if (this.wanted && ['connecting', 'connected', 'reconnecting'].includes(this.status)) return;
    this.wanted = true;
    this.attempt = 0;
    this._connect();
  }

  stop() {
    const wasActive = this.status !== 'disconnected';
    this.wanted = false;
    this._clearRetry();
    this._teardown();
    this.attempt = 0;
    if (wasActive) {
      this.log('info', 'Tunnel chiuso');
      this.setStatus('disconnected');
    }
  }

  /** Forces a fresh connection (e.g. after config change or system resume). */
  restart() {
    if (!this.wanted) return;
    this._clearRetry();
    this._teardown();
    this.attempt = 0;
    this._connect();
  }

  _clearRetry() {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.nextRetryAt = null;
  }

  async _connect() {
    const gen = ++this.gen;
    const cfg = this.config;
    if (!cfg) return;
    const settings = this.m.settings();
    this.setStatus(this.attempt > 0 ? 'reconnecting' : 'connecting', this.attempt > 0 ? this.error : null);
    this.log('info', `Connessione a ${cfg.username}@${cfg.sshHost}:${cfg.sshPort}${this.attempt ? ` (tentativo ${this.attempt + 1})` : ''}…`);

    let session;
    try {
      session = await openSession(cfg, this.m.secretsFor(this.id), {
        verifyHost: this.m.verifyHost,
        keepalive: settings.keepaliveInterval,
        log: (l, m) => this.log(l, m),
      });
    } catch (e) {
      if (gen !== this.gen) return;
      // Errors that retrying cannot fix: wrong credentials, bad key, host key mismatch.
      const fatal = !!e.hostKeyMismatch ||
        /authentication methods failed|Cannot parse privateKey|Unsupported key format|passphrase|SSH agent non disponibile/i.test(e.message || '') ||
        (e.code === 'ENOENT' && !!e.path);
      return this._fail(e, cfg, fatal);
    }
    if (gen !== this.gen || !this.wanted) {
      session.client.end();
      if (session.jump) session.jump.end();
      return;
    }
    this.client = session.client;
    this.jump = session.jump;
    this.log('info', 'Autenticazione SSH riuscita');

    const onDrop = (err) => {
      if (gen !== this.gen) return;
      this._fail(err || new Error('Connessione SSH chiusa dal server'), cfg);
    };
    this.client.on('error', onDrop);
    this.client.on('close', () => onDrop());
    if (this.jump) {
      this.jump.on('error', onDrop);
      this.jump.on('close', () => onDrop(new Error('Connessione al jump host chiusa')));
    }

    try {
      await this._listen(cfg, gen);
    } catch (e) {
      if (gen !== this.gen) return;
      // A busy/forbidden local port will not fix itself: don't retry.
      return this._fail(e, cfg, ['EADDRINUSE', 'EACCES', 'EADDRNOTAVAIL'].includes(e.code));
    }
    if (gen !== this.gen) return;
    this.attempt = 0;
    this.connectedAt = Date.now();
    // activeDest is kept across reconnections: a backup that worked keeps being
    // used until the background check finds the primary reachable again.
    const dests = destinations(cfg);
    if (this.activeDest >= dests.length) this.activeDest = 0;
    const d = dests[this.activeDest] || { host: cfg.remoteHost, port: cfg.remotePort };
    this.log('success', `Tunnel attivo: ${cfg.localBindAddress}:${cfg.localPort} → ${d.host}:${d.port}${this.activeDest ? ` (riserva ${this.activeDest})` : ''}`);
    this.setStatus('connected');
    this._schedulePrimaryCheck(cfg, gen);
  }

  _listen(cfg, gen) {
    return new Promise((resolve, reject) => {
      const server = net.createServer((sock) => this._handleSocket(sock, cfg, gen));
      server.once('error', reject);
      server.listen(cfg.localPort, cfg.localBindAddress || '127.0.0.1', () => {
        server.removeListener('error', reject);
        server.on('error', (e) => this.log('error', `Listener locale: ${e.message}`));
        resolve();
      });
      this.server = server;
    });
  }

  _handleSocket(sock, cfg, gen) {
    if (gen !== this.gen || !this.client) return sock.destroy();
    sock.pause();
    sock.setNoDelay(true);
    this.sockets.add(sock);
    this.stats.active++;
    this.stats.total++;
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      this.sockets.delete(sock);
      if (gen === this.gen) this.stats.active = Math.max(0, this.stats.active - 1);
    };
    sock.on('close', cleanup);
    sock.on('error', () => sock.destroy());

    this._openDestination(cfg, gen, sock.remoteAddress || '127.0.0.1', sock.remotePort || 0, () => closed)
      .then((stream) => {
        if (!stream) return sock.destroy();
        if (closed || gen !== this.gen) {
          stream.close();
          return sock.destroy();
        }
        stream.on('data', (d) => { this.stats.bytesIn += d.length; });
        sock.on('data', (d) => { this.stats.bytesOut += d.length; });
        stream.on('close', () => sock.destroy());
        stream.on('error', () => sock.destroy());
        sock.on('close', () => stream.close());
        sock.pipe(stream).pipe(sock);
      });
  }

  /**
   * Failover: tries the destination that worked last, then the others in
   * configured order. Resolves with the channel, or null if none is reachable.
   */
  async _openDestination(cfg, gen, srcIP, srcPort, isClosed) {
    const dests = destinations(cfg);
    const start = this.activeDest < dests.length ? this.activeDest : 0;
    const order = [start, ...dests.map((_, i) => i).filter((i) => i !== start)];
    for (const [n, i] of order.entries()) {
      if (gen !== this.gen || !this.client || isClosed()) return null;
      const d = dests[i];
      const isLast = n === order.length - 1;
      try {
        const stream = await forwardOut(this.client, srcIP, srcPort, d.host, d.port, isLast ? FORWARD_TIMEOUT : FAILOVER_TIMEOUT);
        if (i !== this.activeDest) {
          const prev = dests[this.activeDest];
          this.activeDest = i;
          if (prev) this.log('warn', `Failover: ${prev.host}:${prev.port} non raggiungibile, uso ${d.host}:${d.port}`);
          this.emit('failover', i);
          this._schedulePrimaryCheck(cfg, gen);
        }
        return stream;
      } catch (err) {
        if (gen !== this.gen) return null;
        this.log('error', humanize(err, { remote: `${d.host}:${d.port}` }));
      }
    }
    if (dests.length > 1) this.log('error', 'Nessuna destinazione raggiungibile');
    return null;
  }

  /** While a backup is in use, periodically probe the primary and switch back when it answers. */
  _schedulePrimaryCheck(cfg, gen) {
    clearTimeout(this.primaryTimer);
    this.primaryTimer = null;
    if (this.activeDest === 0 || gen !== this.gen) return;
    this.primaryTimer = setTimeout(async () => {
      this.primaryTimer = null;
      if (gen !== this.gen || !this.client || this.activeDest === 0) return;
      const p = destinations(cfg)[0];
      try {
        const stream = await forwardOut(this.client, '127.0.0.1', 0, p.host, p.port, FAILOVER_TIMEOUT);
        stream.close();
        if (gen !== this.gen) return;
        this.activeDest = 0;
        this.log('success', `Destinazione principale ${p.host}:${p.port} di nuovo raggiungibile: torno a usarla`);
        this.emit('failover', 0);
      } catch {
        if (gen === this.gen) this._schedulePrimaryCheck(cfg, gen);
      }
    }, this.m.primaryRetryMs || PRIMARY_RETRY_MS);
  }

  _teardown() {
    this.gen++;
    clearTimeout(this.primaryTimer);
    this.primaryTimer = null;
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    this.stats.active = 0;
    if (this.server) {
      try { this.server.close(); } catch { /* ignore */ }
      this.server = null;
    }
    if (this.client) {
      try { this.client.end(); } catch { /* ignore */ }
      this.client = null;
    }
    if (this.jump) {
      try { this.jump.end(); } catch { /* ignore */ }
      this.jump = null;
    }
    this.connectedAt = null;
  }

  _fail(err, cfg, fatal = false) {
    const msg = humanize(err, {
      host: cfg.sshHost, port: cfg.sshPort, localPort: cfg.localPort,
      bind: cfg.localBindAddress, remote: `${cfg.remoteHost}:${cfg.remotePort}`,
    });
    this.log('error', msg);
    this._teardown();
    const s = this.m.settings();
    const canRetry = this.wanted && !fatal && s.autoReconnect &&
      (!s.maxReconnectAttempts || this.attempt < s.maxReconnectAttempts);
    if (canRetry) {
      const delay = Math.min(30000, 1000 * 2 ** Math.min(this.attempt, 5));
      this.attempt++;
      this.nextRetryAt = Date.now() + delay;
      this.log('warn', `Nuovo tentativo tra ${Math.round(delay / 1000)}s`);
      this.setStatus('reconnecting', msg);
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.nextRetryAt = null;
        if (this.wanted) this._connect();
      }, delay);
    } else {
      this.wanted = false;
      this.attempt = 0;
      this.setStatus('error', msg);
    }
  }
}

class TunnelManager extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.tunnels = new Map();
    this.verifyHost = this.verifyHost.bind(this);
  }

  getConfig(id) { return this.store.getTunnel(id); }
  secretsFor(id) { return this.store.getSecrets(id); }
  settings() { return this.store.getSettings(); }

  /** Trust-on-first-use host key verification. Returns true or an error message. */
  verifyHost(host, port, fp, log) {
    const key = `${host}:${port}`;
    const known = this.store.getKnownHost(key);
    if (!known) {
      this.store.setKnownHost(key, fp);
      if (log) log('info', `Nuova chiave host registrata per ${key}: ${fp}`);
      return true;
    }
    if (known.fingerprint === fp) return true;
    return `ATTENZIONE: la chiave host di ${key} è cambiata (atteso ${known.fingerprint}, ricevuto ${fp}). ` +
      'Possibile attacco man-in-the-middle. Se il cambio è legittimo, rimuovi la chiave in Impostazioni → Host conosciuti.';
  }

  get(id) {
    let t = this.tunnels.get(id);
    if (!t) {
      t = new Tunnel(this, id);
      t.on('status', (status, prev, error) => this.emit('status', { id, status, prev, error }));
      t.on('log', (entry) => this.emit('log', { id, entry }));
      t.on('failover', (index) => this.emit('failover', { id, index }));
      this.tunnels.set(id, t);
    }
    return t;
  }

  snapshot(id) { return this.get(id).snapshot(); }
  snapshots() { return this.store.listTunnels().map((c) => this.snapshot(c.id)); }
  logs(id) { return this.get(id).logs; }
  clearLogs(id) { this.get(id).logs = []; }

  connect(id) { if (this.getConfig(id)) this.get(id).start(); }
  disconnect(id) { if (this.tunnels.has(id)) this.get(id).stop(); }
  toggle(id) {
    const t = this.get(id);
    if (t.wanted || t.status === 'connected') this.disconnect(id);
    else this.connect(id);
  }
  connectAll() { for (const c of this.store.listTunnels()) this.connect(c.id); }
  disconnectAll() { for (const id of this.tunnels.keys()) this.disconnect(id); }
  autoConnect() {
    for (const c of this.store.listTunnels()) if (c.autoConnect) this.connect(c.id);
  }
  restartWanted() {
    for (const t of this.tunnels.values()) if (t.wanted) t.restart();
  }
  /** Called after a tunnel config was edited: reconnect it with the new values if active. */
  configChanged(id) {
    const t = this.tunnels.get(id);
    if (t) t.activeDest = 0; // destinations may have changed
    if (t && t.wanted) {
      t.log('info', 'Configurazione aggiornata: riconnessione…');
      t.restart();
    }
  }
  remove(id) {
    const t = this.tunnels.get(id);
    if (t) {
      t.stop();
      t.removeAllListeners();
      this.tunnels.delete(id);
    }
  }
  counts() {
    const all = this.store.listTunnels();
    let connected = 0, pending = 0, error = 0;
    for (const c of all) {
      const s = this.tunnels.get(c.id)?.status;
      if (s === 'connected') connected++;
      else if (s === 'connecting' || s === 'reconnecting') pending++;
      else if (s === 'error') error++;
    }
    return { total: all.length, connected, pending, error };
  }

  /** One-shot connectivity test: SSH auth + reachability of the destination. */
  async test(cfg, secrets) {
    const logs = [];
    const log = (level, msg) => logs.push({ ts: Date.now(), level, msg });
    let session;
    const started = Date.now();
    try {
      log('info', `Connessione a ${cfg.username}@${cfg.sshHost}:${cfg.sshPort}…`);
      session = await openSession(cfg, secrets, { verifyHost: this.verifyHost, keepalive: 10, log });
      log('success', 'Autenticazione SSH riuscita');
      const dests = destinations(cfg);
      const results = await Promise.all(dests.map(async (d, i) => {
        try {
          const stream = await forwardOut(session.client, '127.0.0.1', 0, d.host, d.port);
          stream.close();
          return { d, i, ok: true };
        } catch (e) {
          return { d, i, ok: false, err: e };
        }
      }));
      for (const r of results) {
        const label = dests.length > 1 ? (r.i === 0 ? 'Principale' : `Riserva ${r.i}`) + ' ' : 'Destinazione ';
        if (r.ok) log('success', `${label}${r.d.host}:${r.d.port} raggiungibile`);
        else log(r.i === 0 || dests.length === 1 ? 'error' : 'warn', `${label}${r.d.host}:${r.d.port} non raggiungibile (${r.err.message})`);
      }
      const okCount = results.filter((r) => r.ok).length;
      if (!okCount) throw new Error('Il server SSH non raggiunge nessuna destinazione');
      if (okCount < dests.length) log('warn', `${okCount}/${dests.length} destinazioni raggiungibili: il failover funzionerà solo su quelle attive`);
      return { ok: true, ms: Date.now() - started, logs };
    } catch (e) {
      log('error', humanize(e, { host: cfg.sshHost, port: cfg.sshPort }));
      return { ok: false, ms: Date.now() - started, logs };
    } finally {
      if (session) {
        session.client.end();
        if (session.jump) session.jump.end();
      }
    }
  }
}

module.exports = { TunnelManager, humanize, fingerprint, destinations };
