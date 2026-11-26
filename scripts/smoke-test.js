#!/usr/bin/env node
/*
 * End-to-end test of the tunnel engine without Electron:
 *   - starts a local SSH server (ssh2 Server, password auth, direct-tcpip allowed)
 *   - starts a fake "database" (TCP echo server)
 *   - opens a tunnel with TunnelManager and sends data through it
 *   - checks reconnection after the SSH server drops, and host key pinning
 *   node scripts/smoke-test.js
 */
'use strict';
const path = require('path');
const net = require('net');
const Module = require('module');

// tunnelManager does not use Electron, but guard against accidental imports.
const origLoad = Module._load;
Module._load = function (req, ...a) {
  if (req === 'electron') throw new Error('electron must not be required by tunnelManager');
  return origLoad.call(this, req, ...a);
};

const { Server, utils } = require('ssh2');
const { TunnelManager } = require(path.join(__dirname, '..', 'src', 'main', 'tunnelManager.js'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (c, m) => { if (!c) { console.error('✗', m); process.exit(1); } console.log('✓', m); };

function genHostKey() {
  return utils.generateKeyPairSync('ed25519').private;
}
let hostKey = genHostKey();

function startSsh(port, key) {
  const conns = new Set();
  const srv = new Server({ hostKeys: [key] }, (client) => {
    conns.add(client);
    client.on('close', () => conns.delete(client));
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === 'dev' && ctx.password === 's3cret') return ctx.accept();
      ctx.reject(['password']);
    });
    client.on('ready', () => {
      client.on('tcpip', (accept, reject, info) => {
        if (info.destIP === 'blackhole.test') return; // never answers (like a filtered host)
        const sock = net.connect(info.destPort, info.destIP, () => {
          const ch = accept();
          sock.pipe(ch).pipe(sock);
        });
        sock.on('error', () => reject());
      });
    });
  });
  return new Promise((res) => srv.listen(port, '127.0.0.1', () => res({ srv, conns })));
}

async function main() {
  // fake DB: echo with prefix
  const db = net.createServer((s) => s.on('data', (d) => s.write(`DB:${d}`)));
  await new Promise((r) => db.listen(0, '127.0.0.1', r));
  const dbPort = db.address().port;

  const sshPort = 20000 + Math.floor(Math.random() * 20000);
  let ssh = await startSsh(sshPort, hostKey);

  const settings = { autoReconnect: true, maxReconnectAttempts: 0, keepaliveInterval: 5 };
  const known = {};
  const tunnelCfg = {
    id: 't1', name: 'Test', sshHost: '127.0.0.1', sshPort, username: 'dev', authType: 'password',
    localBindAddress: '127.0.0.1', localPort: 40000 + Math.floor(Math.random() * 10000),
    remoteHost: '127.0.0.1', remotePort: dbPort, jump: { enabled: false },
  };
  let secrets = { password: 's3cret' };
  const store = {
    getTunnel: (id) => (id === 't1' ? tunnelCfg : null),
    listTunnels: () => [tunnelCfg],
    getSecrets: () => secrets,
    getSettings: () => settings,
    getKnownHost: (k) => known[k] || null,
    setKnownHost: (k, fp) => { known[k] = { fingerprint: fp }; },
  };
  const m = new TunnelManager(store);
  const statuses = [];
  m.on('status', (e) => statuses.push(e.status));
  m.on('log', ({ entry }) => console.log(`   [${entry.level}] ${entry.msg}`));

  // 1. test()
  const t = await m.test(tunnelCfg, secrets);
  assert(t.ok, 'test(): autenticazione + destinazione raggiungibile');

  // 2. wrong password
  const bad = await m.test(tunnelCfg, { password: 'nope' });
  assert(!bad.ok && /Autenticazione fallita/.test(bad.logs.at(-1).msg), 'test(): password errata riconosciuta');

  // 3. open tunnel and send data
  m.connect('t1');
  for (let i = 0; i < 50 && m.snapshot('t1').status !== 'connected'; i++) await sleep(100);
  assert(m.snapshot('t1').status === 'connected', 'tunnel connesso');

  const roundtrip = () => new Promise((res, rej) => {
    const c = net.connect(tunnelCfg.localPort, '127.0.0.1', () => c.write('ping'));
    c.on('data', (d) => { res(String(d)); c.end(); });
    c.on('error', rej);
    setTimeout(() => rej(new Error('timeout')), 3000);
  });
  assert((await roundtrip()) === 'DB:ping', 'dati attraversano il tunnel (ping → DB:ping)');
  await sleep(100);
  const st = m.snapshot('t1').stats;
  assert(st.total === 1 && st.bytesIn > 0 && st.bytesOut > 0, `statistiche aggiornate (${JSON.stringify(st)})`);

  // 4. server drop → auto reconnect
  for (const c of ssh.conns) c.end();
  ssh.srv.close();
  await sleep(300);
  assert(m.snapshot('t1').status === 'reconnecting', 'caduta rilevata → riconnessione');
  ssh = await startSsh(sshPort, hostKey);
  for (let i = 0; i < 80 && m.snapshot('t1').status !== 'connected'; i++) await sleep(100);
  assert(m.snapshot('t1').status === 'connected', 'riconnesso automaticamente');
  assert((await roundtrip()) === 'DB:ping', 'tunnel di nuovo funzionante');

  // 5. port already in use is fatal (no retry loop)
  const cfg2 = { ...tunnelCfg, id: 't2' };
  store.getTunnel = (id) => (id === 't1' ? tunnelCfg : id === 't2' ? cfg2 : null);
  m.connect('t2');
  for (let i = 0; i < 50 && !['error', 'connected'].includes(m.snapshot('t2').status); i++) await sleep(100);
  assert(m.snapshot('t2').status === 'error' && /già in uso/.test(m.snapshot('t2').error), 'porta occupata → errore senza retry');

  // 6. disconnect
  m.disconnect('t1');
  assert(m.snapshot('t1').status === 'disconnected', 'disconnessione manuale');
  await sleep(100);
  const refused = await new Promise((res) => {
    const c = net.connect(tunnelCfg.localPort, '127.0.0.1');
    c.on('error', () => res(true));
    c.on('connect', () => { c.end(); res(false); });
  });
  assert(refused, 'porta locale chiusa dopo la disconnessione');

  // 7. failover: primary destination down, backup is the DB
  const dead = net.createServer();
  await new Promise((r) => dead.listen(0, '127.0.0.1', r));
  const deadPort = dead.address().port;
  await new Promise((r) => dead.close(r));
  const cfg3 = {
    ...tunnelCfg, id: 't3', localPort: tunnelCfg.localPort + 1,
    remotePort: deadPort, fallbacks: [{ host: '127.0.0.1', port: deadPort }, { host: '127.0.0.1', port: dbPort }],
  };
  store.getTunnel = (id) => ({ t1: tunnelCfg, t2: cfg2, t3: cfg3 }[id] || null);
  const ft = await m.test(cfg3, secrets);
  assert(ft.ok && ft.logs.some((l) => /Riserva 2 .* raggiungibile$/.test(l.msg)), 'test(): riporta lo stato di ogni destinazione');
  m.connect('t3');
  for (let i = 0; i < 50 && m.snapshot('t3').status !== 'connected'; i++) await sleep(100);
  const rt3 = await new Promise((res, rej) => {
    const c = net.connect(cfg3.localPort, '127.0.0.1', () => c.write('ping'));
    c.on('data', (d) => { res(String(d)); c.end(); });
    c.on('error', rej);
    setTimeout(() => rej(new Error('timeout')), 5000);
  });
  assert(rt3 === 'DB:ping' && m.snapshot('t3').activeDest === 2, 'failover: principale e riserva 1 giù → usa la riserva 2');
  m.disconnect('t3');

  // 8. primary silently unreachable: failover must happen well before a 10s client timeout,
  //    the backup must stay in use after a reconnect, and the primary is re-checked in background
  const cfg4 = {
    ...tunnelCfg, id: 't4', localPort: tunnelCfg.localPort + 2,
    remoteHost: 'blackhole.test', remotePort: 1, fallbacks: [{ host: '127.0.0.1', port: dbPort }],
  };
  store.getTunnel = (id) => ({ t1: tunnelCfg, t2: cfg2, t3: cfg3, t4: cfg4 }[id] || null);
  m.connect('t4');
  for (let i = 0; i < 50 && m.snapshot('t4').status !== 'connected'; i++) await sleep(100);
  const rt = (port, ms) => new Promise((res, rej) => {
    const started = Date.now();
    const c = net.connect(port, '127.0.0.1', () => c.write('ping'));
    c.on('data', (d) => { res({ data: String(d), ms: Date.now() - started }); c.end(); });
    c.on('error', rej);
    setTimeout(() => rej(new Error('timeout')), ms);
  });
  const first = await rt(cfg4.localPort, 9000);
  assert(first.data === 'DB:ping' && first.ms < 6000, `primaria muta → riserva in ${first.ms} ms (< 6s)`);
  m.get('t4').restart();
  for (let i = 0; i < 50 && m.snapshot('t4').status !== 'connected'; i++) await sleep(100);
  const second = await rt(cfg4.localPort, 3000);
  assert(second.data === 'DB:ping' && second.ms < 1000 && m.snapshot('t4').activeDest === 1, `dopo la riconnessione usa subito la riserva (${second.ms} ms)`);
  m.primaryRetryMs = 300;
  m.get('t4')._schedulePrimaryCheck(cfg4, m.get('t4').gen);
  cfg4.remoteHost = '127.0.0.1'; cfg4.remotePort = dbPort; // primary comes back
  for (let i = 0; i < 30 && m.snapshot('t4').activeDest !== 0; i++) await sleep(100);
  assert(m.snapshot('t4').activeDest === 0, 'primaria tornata raggiungibile → ripristinata in background');
  m.disconnect('t4');

  // 9. host key changed → blocked
  for (const c of ssh.conns) c.end();
  ssh.srv.close();
  hostKey = genHostKey();
  ssh = await startSsh(sshPort, hostKey);
  const mitm = await m.test(tunnelCfg, secrets);
  assert(!mitm.ok && /chiave host .* è cambiata/.test(mitm.logs.at(-1).msg), 'chiave host cambiata → connessione bloccata');

  m.disconnectAll();
  ssh.srv.close();
  db.close();
  console.log('\nTutti i test superati. Sequenza stati:', statuses.join(' → '));
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
