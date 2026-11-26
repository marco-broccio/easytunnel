'use strict';
(() => {
  const api = window.api;
  const icon = window.icon;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const ENV = { test: 'Test', prod: 'Produzione', dev: 'Sviluppo', other: 'Altro' };
  const STATUS = { connected: 'Connesso', connecting: 'Connessione…', reconnecting: 'Riconnessione…', error: 'Errore', disconnected: 'Disconnesso' };
  const PRESETS = [
    ['Oracle', 1521], ['PostgreSQL', 5432], ['MySQL / MariaDB', 3306], ['SQL Server', 1433],
    ['MongoDB', 27017], ['Redis', 6379], ['HTTP', 80], ['HTTPS', 443],
  ];
  const SERVICE = { 1521: 'Oracle DB', 5432: 'PostgreSQL', 3306: 'MySQL / MariaDB', 1433: 'SQL Server', 27017: 'MongoDB', 6379: 'Redis', 80: 'HTTP', 443: 'HTTPS', 8080: 'HTTP', 22: 'SSH', 389: 'LDAP', 636: 'LDAPS', 9200: 'Elasticsearch', 5672: 'RabbitMQ', 11211: 'Memcached' };

  const state = {
    tunnels: [],
    states: new Map(),
    settings: null,
    info: null,
    view: 'tunnels',
    env: 'all',
    q: '',
    activity: [],
    drawer: null, // { type: 'edit' | 'logs', id }
    update: null,
  };

  // ------------------------------------------------------------ utils
  const fmtBytes = (n = 0) => {
    if (n < 1024) return `${n} B`;
    const u = ['KB', 'MB', 'GB', 'TB'];
    let i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
    return `${n.toFixed(n < 10 ? 1 : 0)} ${u[i]}`;
  };
  const fmtDur = (ms) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    if (h) return `${h}h ${String(m).padStart(2, '0')}m`;
    if (m) return `${m}m ${String(sec).padStart(2, '0')}s`;
    return `${sec}s`;
  };
  const fmtTime = (ts) => new Date(ts).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const bindLabel = (t) => (t.localBindAddress === '127.0.0.1' || !t.localBindAddress ? 'localhost' : t.localBindAddress);
  const snap = (id) => state.states.get(id) || { id, status: 'disconnected', stats: { bytesIn: 0, bytesOut: 0, active: 0, total: 0 } };
  const tunnelById = (id) => state.tunnels.find((t) => t.id === id);

  function sshCommand(t) {
    const parts = ['ssh', '-N'];
    const bind = t.localBindAddress && t.localBindAddress !== '127.0.0.1' ? `${t.localBindAddress}:` : '';
    parts.push('-L', `${bind}${t.localPort}:${t.remoteHost}:${t.remotePort}`);
    if (t.jump && t.jump.enabled) parts.push('-J', `${t.jump.username}@${t.jump.host}:${t.jump.port}`);
    if (t.authType === 'key' && t.keyPath) parts.push('-i', JSON.stringify(t.keyPath));
    if (t.sshPort !== 22) parts.push('-p', String(t.sshPort));
    parts.push(`${t.username}@${t.sshHost}`);
    return parts.join(' ');
  }

  /** Primary + backup destinations, in failover order. */
  const destsOf = (t) => [{ host: t.remoteHost, port: t.remotePort }, ...(t.fallbacks || [])];

  /**
   * Parses an Oracle connect descriptor (tnsnames / PHP oci_connect string) or plain
   * "host:port" lines. Returns { addresses: [{host, port}], serviceName }.
   */
  function parseTns(text) {
    const addresses = [];
    const chunks = text.split(/\(\s*ADDRESS\s*=/i);
    if (chunks.length > 1) {
      for (const c of chunks.slice(1)) {
        const h = /HOST\s*=\s*([^)\s]+)/i.exec(c);
        const p = /PORT\s*=\s*(\d+)/i.exec(c);
        if (h) addresses.push({ host: h[1], port: p ? Number(p[1]) : 1521 });
      }
    } else {
      for (const line of text.split(/[\n,;]+/)) {
        const m = /^\s*([a-z0-9.-]+):(\d{1,5})\s*$/i.exec(line);
        if (m) addresses.push({ host: m[1], port: Number(m[2]) });
      }
    }
    const sn = /SERVICE_NAME\s*=\s*([^)\s]+)/i.exec(text) || /\bSID\s*=\s*([^)\s]+)/i.exec(text);
    const seen = new Set();
    return {
      addresses: addresses.filter((a) => a.port >= 1 && a.port <= 65535 && !seen.has(`${a.host}:${a.port}`) && seen.add(`${a.host}:${a.port}`)),
      serviceName: sn ? sn[1] : '',
    };
  }

  function localDescriptor(d, serviceName) {
    const host = d.localBindAddress && d.localBindAddress !== '0.0.0.0' ? d.localBindAddress : '127.0.0.1';
    return `(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=${host})(PORT=${d.localPort}))(CONNECT_DATA=(SERVER=DEDICATED)(SERVICE_NAME=${serviceName})))`;
  }

  // ------------------------------------------------------------ toasts / modal / menu
  const TOAST_ICON = { success: 'check', warn: 'alert', error: 'alert', info: 'info' };
  function toast(title, body = '', kind = 'info', ms = 4500) {
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.innerHTML = `<div class="t-ico">${icon(TOAST_ICON[kind] || 'info')}</div><div><b>${esc(title)}</b>${body ? `<span>${esc(body)}</span>` : ''}</div>`;
    $('#toasts').appendChild(el);
    const close = () => { el.classList.add('out'); setTimeout(() => el.remove(), 200); };
    el.addEventListener('click', close);
    setTimeout(close, ms);
    const all = $$('.toast');
    if (all.length > 4) all[0].remove();
  }

  function confirmDialog({ title, text, ok = 'Conferma', danger = false }) {
    return new Promise((resolve) => {
      const wrap = $('#modal');
      wrap.innerHTML = `<div class="modal" role="dialog" aria-modal="true">
        <h2>${esc(title)}</h2><p>${esc(text)}</p>
        <div class="btns"><button class="btn btn-ghost" data-r="0">Annulla</button>
        <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-r="1">${esc(ok)}</button></div></div>`;
      wrap.hidden = false;
      const done = (v) => { wrap.hidden = true; wrap.innerHTML = ''; document.removeEventListener('keydown', onKey, true); resolve(v); };
      const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(false); } if (e.key === 'Enter') { e.stopPropagation(); done(true); } };
      document.addEventListener('keydown', onKey, true);
      wrap.onclick = (e) => {
        const b = e.target.closest('[data-r]');
        if (b) done(b.dataset.r === '1');
        else if (e.target === wrap) done(false);
      };
      $('[data-r="1"]', wrap).focus();
    });
  }

  function textDialog({ title, text, placeholder = '', ok = 'Applica' }) {
    return new Promise((resolve) => {
      const wrap = $('#modal');
      wrap.innerHTML = `<div class="modal modal-wide" role="dialog" aria-modal="true">
        <h2>${esc(title)}</h2><p>${text}</p>
        <textarea class="textarea mono" spellcheck="false" placeholder="${esc(placeholder)}"></textarea>
        <div class="btns"><button class="btn btn-ghost" data-r="0">Annulla</button>
        <button class="btn btn-primary" data-r="1">${esc(ok)}</button></div></div>`;
      wrap.hidden = false;
      const ta = $('textarea', wrap);
      const done = (v) => { wrap.hidden = true; wrap.innerHTML = ''; document.removeEventListener('keydown', onKey, true); resolve(v); };
      const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(null); } };
      document.addEventListener('keydown', onKey, true);
      wrap.onclick = (e) => {
        const b = e.target.closest('[data-r]');
        if (b) done(b.dataset.r === '1' ? ta.value : null);
      };
      ta.focus();
    });
  }

  let openMenuEl = null;
  function closeMenu() { if (openMenuEl) { openMenuEl.remove(); openMenuEl = null; } }
  function showMenu(anchor, items) {
    closeMenu();
    const m = document.createElement('div');
    m.className = 'menu';
    m.innerHTML = items.map((it, i) => (it === '-' ? '<hr/>' : `<button data-i="${i}" class="${it.danger ? 'danger' : ''}">${icon(it.icon)}${esc(it.label)}</button>`)).join('');
    document.body.appendChild(m);
    const r = anchor.getBoundingClientRect();
    const mw = m.offsetWidth, mh = m.offsetHeight;
    let left = r.right - mw, top = r.bottom + 6;
    if (top + mh > window.innerHeight - 8) top = r.top - mh - 6;
    m.style.left = `${Math.max(8, left)}px`;
    m.style.top = `${Math.max(8, top)}px`;
    m.addEventListener('click', (e) => {
      const b = e.target.closest('[data-i]');
      if (!b) return;
      closeMenu();
      items[Number(b.dataset.i)].run();
    });
    openMenuEl = m;
  }

  // ------------------------------------------------------------ theme
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  function applyTheme() {
    document.documentElement.dataset.theme = mq.matches ? 'dark' : 'light';
  }
  mq.addEventListener('change', applyTheme);

  // ------------------------------------------------------------ data
  async function reload() {
    const { tunnels, states } = await api.listTunnels();
    state.tunnels = tunnels;
    state.states = new Map(states.map((s) => [s.id, s]));
    renderAll();
  }

  function pushActivity(id, entry, silent = false) {
    const t = tunnelById(id);
    state.activity.push({ ...entry, id, name: t ? t.name : '—' });
    if (state.activity.length > 600) state.activity.splice(0, state.activity.length - 600);
    if (silent) return;
    if (state.view === 'activity') renderActivity();
    else if (entry.level === 'error') $('#activityDot').hidden = false;
  }

  // ------------------------------------------------------------ rendering
  function renderAll() {
    renderSummary();
    renderGrid();
    if (state.view === 'activity') renderActivity();
  }

  function counts() {
    let connected = 0, pending = 0, error = 0, traffic = 0;
    for (const t of state.tunnels) {
      const s = snap(t.id);
      if (s.status === 'connected') connected++;
      else if (s.status === 'connecting' || s.status === 'reconnecting') pending++;
      else if (s.status === 'error') error++;
      traffic += (s.stats.bytesIn || 0) + (s.stats.bytesOut || 0);
    }
    return { total: state.tunnels.length, connected, pending, error, traffic };
  }

  function renderSummary() {
    const c = counts();
    $('#navCount').textContent = c.total;
    $('#statConnected').textContent = c.connected;
    $('#statPending').textContent = c.pending;
    $('#statError').textContent = c.error;
    $('#statTraffic').textContent = fmtBytes(c.traffic);
    $('#summaryNum').textContent = c.connected;
    $('#summaryRing').style.setProperty('--p', c.total ? Math.round((c.connected / c.total) * 100) : 0);
    $('#summaryTitle').textContent = c.connected
      ? `${c.connected} ${c.connected === 1 ? 'tunnel attivo' : 'tunnel attivi'}`
      : 'Nessun tunnel attivo';
    const sub = [];
    sub.push(`${c.total} configurati`);
    if (c.pending) sub.push(`${c.pending} in connessione`);
    if (c.error) sub.push(`${c.error} in errore`);
    $('#summarySub').textContent = sub.join(' · ');
  }

  function statusText(s) {
    if (s.status === 'reconnecting' && s.nextRetryAt) {
      const secs = Math.max(0, Math.ceil((s.nextRetryAt - Date.now()) / 1000));
      return `Riprovo tra ${secs}s`;
    }
    return STATUS[s.status] || s.status;
  }

  function metricsHtml(s) {
    const st = s.stats || {};
    if (s.status === 'connected') {
      return `<span title="Tempo di connessione">${icon('activity')}<b>${fmtDur(Date.now() - s.connectedAt)}</b></span>
        <span title="Connessioni attive / totali">${icon('laptop')}<b>${st.active}</b>/${st.total}</span>
        <span title="Traffico ricevuto / inviato">↓<b>${fmtBytes(st.bytesIn)}</b> ↑<b>${fmtBytes(st.bytesOut)}</b></span>`;
    }
    if (st.total) return `<span title="Statistiche della sessione">${st.total} conn. · ↓${fmtBytes(st.bytesIn)} ↑${fmtBytes(st.bytesOut)}</span>`;
    return '<span>Non attivo</span>';
  }

  function errorHtml(s) {
    if (s.status === 'error' && s.error) {
      return `<div class="tcard-error">${icon('alert')}<div>${esc(s.error)}</div></div>`;
    }
    if (s.status === 'reconnecting' && s.error) {
      return `<div class="tcard-error warn">${icon('refresh')}<div>${esc(s.error)}</div></div>`;
    }
    return '';
  }

  function cardHtml(t) {
    const s = snap(t.id);
    const active = s.wanted || s.status === 'connected';
    return `<article class="tcard ${s.status}" data-id="${esc(t.id)}">
      <div class="tcard-head">
        <div class="tcard-title">
          <div class="tcard-tags">
            <span class="badge badge-env-${t.environment}">${ENV[t.environment] || 'Altro'}</span>
            ${t.jump && t.jump.enabled ? `<span class="badge" title="Jump host: ${esc(t.jump.username)}@${esc(t.jump.host)}:${t.jump.port}">${icon('hop')}via ${esc(t.jump.host)}</span>` : ''}
            ${t.autoConnect ? `<span class="badge" title="Connessione automatica all'avvio">${icon('zap')}Auto</span>` : ''}
          </div>
          <div class="tcard-name" title="${esc(t.name)}">${esc(t.name)}</div>
          ${t.description ? `<div class="tcard-desc" title="${esc(t.description)}">${esc(t.description)}</div>` : ''}
        </div>
        <span class="pill"><span class="pulse"></span><span data-f="status">${statusText(s)}</span></span>
      </div>
      <div class="route">
        <div class="node local" title="Indirizzo da usare nel tuo client">
          <div class="node-ico">${icon('laptop')}</div>
          <div class="node-label">${esc(bindLabel(t))}:${t.localPort}</div>
          <div class="node-sub">Il tuo PC</div>
        </div>
        <div class="link"></div>
        <div class="node" title="${esc(t.username)}@${esc(t.sshHost)}:${t.sshPort}">
          <div class="node-ico">${icon('server')}</div>
          <div class="node-label">${esc(t.sshHost)}</div>
          <div class="node-sub">${esc(t.username)} · SSH :${t.sshPort}</div>
        </div>
        <div class="link"></div>
        ${targetNodeHtml(t, s)}
      </div>
      ${errorHtml(s)}
      <div class="tcard-foot">
        <div class="metrics" data-f="metrics">${metricsHtml(s)}</div>
        <div class="actions">
          <button class="icon-btn" data-action="copy" title="Copia indirizzo locale">${icon('copy')}</button>
          <button class="icon-btn" data-action="logs" title="Log del tunnel">${icon('logs')}</button>
          <button class="icon-btn" data-action="menu" title="Altre azioni">${icon('more')}</button>
          <button class="toggle-btn ${active ? 'stop' : ''}" data-action="toggle">${active ? `${icon('stop')}Ferma` : `${icon('play')}Connetti`}</button>
        </div>
      </div>
    </article>`;
  }

  function targetNodeHtml(t, s) {
    const dests = destsOf(t);
    const idx = s.status === 'connected' && s.activeDest < dests.length ? s.activeDest || 0 : 0;
    const d = dests[idx];
    const title = dests.map((x, i) => `${i === 0 ? 'Principale' : `Riserva ${i}`}: ${x.host}:${x.port}${i === idx ? '  ← in uso' : ''}`).join('\n');
    let sub = esc(SERVICE[d.port] || 'Servizio remoto');
    if (dests.length > 1) {
      sub = idx > 0
        ? `<span class="failover-on">${icon('refresh')}riserva ${idx}/${dests.length - 1} in uso</span>`
        : `${sub} · <span class="failover">+${dests.length - 1} riserv${dests.length > 2 ? 'e' : 'a'}</span>`;
    }
    return `<div class="node target" title="${esc(title)}">
          <div class="node-ico">${icon('database')}${dests.length > 1 ? `<span class="node-count">${dests.length}</span>` : ''}</div>
          <div class="node-label">${esc(d.host)}:${d.port}</div>
          <div class="node-sub">${sub}</div>
        </div>`;
  }

  const EMPTY_ART = `<svg class="empty-art" viewBox="0 0 120 80" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
    <rect x="4" y="22" width="26" height="18" rx="3"/><path d="M2 46h30"/>
    <path d="M36 32h12" stroke-dasharray="3 4"/><path d="M50 60V36a10 10 0 0 1 20 0v24" /><path d="M44 60h32"/>
    <path d="M74 32h12" stroke-dasharray="3 4"/><ellipse cx="103" cy="22" rx="13" ry="5"/><path d="M90 22v24c0 3 6 5 13 5s13-2 13-5V22"/></svg>`;

  function renderGrid() {
    const grid = $('#grid');
    if (!state.tunnels.length) {
      grid.innerHTML = `<div class="empty">${EMPTY_ART}
        <h2>Nessun tunnel configurato</h2>
        <p>Crea il tuo primo tunnel SSH per raggiungere, dalla tua macchina, un DB o un servizio accessibile solo dal server di Test o Produzione.</p>
        <button class="btn btn-primary" data-action="new-tunnel">${icon('plus')}Crea il primo tunnel</button></div>`;
      return;
    }
    const q = state.q.trim().toLowerCase();
    const list = state.tunnels.filter((t) => {
      if (state.env !== 'all' && t.environment !== state.env) return false;
      if (!q) return true;
      return [t.name, t.description, t.sshHost, t.remoteHost, t.username, String(t.localPort), String(t.remotePort), t.jump && t.jump.host, ...(t.fallbacks || []).map((f) => `${f.host}:${f.port}`)]
        .some((v) => v && String(v).toLowerCase().includes(q));
    });
    if (!list.length) {
      grid.innerHTML = '<div class="empty"><h2>Nessun risultato</h2><p>Nessun tunnel corrisponde ai filtri selezionati.</p></div>';
      return;
    }
    grid.innerHTML = list.map(cardHtml).join('');
  }

  function tick() {
    if (document.hidden) return;
    api.states().then((states) => {
      for (const s of states) state.states.set(s.id, s);
      $$('#grid .tcard').forEach((card) => {
        const s = snap(card.dataset.id);
        const m = $('[data-f="metrics"]', card);
        if (m) m.innerHTML = metricsHtml(s);
        const st = $('[data-f="status"]', card);
        if (st) st.textContent = statusText(s);
      });
      renderSummary();
      if (state.drawer && state.drawer.type === 'logs') {
        const st = $('#drawer [data-f="status"]');
        if (st) st.textContent = statusText(snap(state.drawer.id));
      }
    });
  }

  // ------------------------------------------------------------ updates
  function updateStatusText(u) {
    if (!u) return '';
    switch (u.state) {
      case 'unsupported': return 'Disponibile solo nella versione installata (non in sviluppo).';
      case 'checking': return 'Controllo in corso…';
      case 'none': return `Hai l'ultima versione (v${u.current}).`;
      case 'available': return `Nuova versione v${u.version} disponibile.`;
      case 'downloading': return `Download di v${u.version}: ${u.percent}%`;
      case 'downloaded': return u.error ? u.error : `v${u.version} scaricata: riavvia per installarla.`;
      case 'error': return `Controllo non riuscito: ${u.error}`;
      default: return `Versione installata: v${u.current}.`;
    }
  }

  function renderUpdate() {
    const u = state.update;
    const el = $('#updateBanner');
    if (u && ['available', 'downloading', 'downloaded'].includes(u.state)) {
      el.hidden = false;
      if (u.state === 'downloading') {
        el.innerHTML = `<b>${icon('download')}Aggiornamento v${esc(u.version)}</b>
          <div class="progress"><i style="width:${u.percent}%"></i></div><small>Download in corso… ${u.percent}%</small>`;
      } else if (u.state === 'downloaded') {
        el.innerHTML = `<b>${icon('rocket')}v${esc(u.version)} pronta</b><small>I tunnel attivi verranno chiusi e riaperti.${u.needsAuth ? ' Verrà chiesta la password del computer.' : ''}</small>
          <button class="btn btn-primary btn-sm" data-action="update-install">${icon('refresh')}Riavvia e aggiorna</button>`;
      } else {
        el.innerHTML = `<b>${icon('rocket')}Nuova versione v${esc(u.version)}</b><small>Scarica il nuovo installer e sostituisci l'app.</small>
          <button class="btn btn-primary btn-sm" data-action="update-download">${icon('download')}Scarica</button>`;
      }
    } else {
      el.hidden = true;
    }
    const st = $('#updateStatus');
    if (st) st.textContent = updateStatusText(u);
    const ib = $('#settingsInstall');
    if (ib) ib.hidden = !(u && u.state === 'downloaded');
  }

  // ------------------------------------------------------------ views
  function setView(view) {
    state.view = view;
    $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
    $$('.view').forEach((v) => { v.hidden = v.id !== `view-${view}`; });
    if (view === 'activity') { $('#activityDot').hidden = true; renderActivity(); }
    if (view === 'settings') renderSettings();
    $('.main').scrollTop = 0;
  }

  function logLineHtml(e, withName) {
    return `<div class="log-line ${e.level}"><span class="t">${fmtTime(e.ts)}</span><span class="lv"></span>
      <span class="m">${withName ? `<span class="who">${esc(e.name)}</span>` : ''}${esc(e.msg)}</span></div>`;
  }

  function renderActivity() {
    const el = $('#activityLog');
    if (!state.activity.length) {
      el.innerHTML = '<div class="log-empty">Nessuna attività registrata in questa sessione.</div>';
      return;
    }
    el.innerHTML = state.activity.slice().reverse().map((e) => logLineHtml(e, true)).join('');
  }

  // ------------------------------------------------------------ drawer
  function openDrawer(html, ctx) {
    closeMenu();
    state.drawer = ctx;
    const d = $('#drawer');
    d.innerHTML = html;
    $('#scrim').hidden = false;
    d.setAttribute('aria-hidden', 'false');
    requestAnimationFrame(() => d.classList.add('open'));
  }
  function closeDrawer() {
    const d = $('#drawer');
    d.classList.remove('open');
    d.setAttribute('aria-hidden', 'true');
    $('#scrim').hidden = true;
    state.drawer = null;
    editor = null;
  }

  // ---------- logs drawer
  async function openLogs(id) {
    const t = tunnelById(id);
    if (!t) return;
    const s = snap(id);
    openDrawer(`
      <div class="drawer-head">
        <div style="flex:1;min-width:0">
          <h2>${esc(t.name)}</h2>
          <div class="muted mono" style="font-size:12px">${esc(sshCommand(t))}</div>
        </div>
        <span class="pill st-${s.status}"><span class="pulse"></span><span data-f="status">${statusText(s)}</span></span>
        <button class="icon-btn" data-action="close-drawer" title="Chiudi">${icon('x')}</button>
      </div>
      <div class="drawer-body"><div class="log" id="drawerLog"></div></div>
      <div class="drawer-foot">
        <button class="btn btn-ghost btn-sm" data-action="logs-copy">${icon('copy')}Copia log</button>
        <button class="btn btn-ghost btn-sm" data-action="logs-clear">${icon('trash')}Svuota</button>
        <span class="spacer"></span>
        <button class="btn btn-sm" data-action="logs-edit">${icon('edit')}Modifica tunnel</button>
      </div>`, { type: 'logs', id });
    const logs = await api.logs(id);
    renderDrawerLogs(logs);
  }
  function renderDrawerLogs(logs) {
    const el = $('#drawerLog');
    if (!el) return;
    el.innerHTML = logs.length
      ? logs.slice().reverse().map((e) => logLineHtml(e, false)).join('')
      : '<div class="log-empty">Nessun evento. Connetti il tunnel per vedere i log.</div>';
  }

  // ---------- editor drawer
  let editor = null; // { draft, secrets, flags, isNew, test }

  function blankTunnel() {
    const used = new Set(state.tunnels.map((t) => t.localPort));
    let p = 15210;
    while (used.has(p)) p++;
    return {
      id: '', name: '', description: '', environment: 'test',
      sshHost: '', sshPort: 22, username: '', authType: 'key', keyPath: '~/.ssh/id_ed25519',
      localBindAddress: '127.0.0.1', localPort: p, remoteHost: '', remotePort: 1521, fallbacks: [],
      autoConnect: false,
      jump: { enabled: false, host: '', port: 22, username: '', authType: 'key', keyPath: '~/.ssh/id_ed25519' },
    };
  }

  function openEditor(id) {
    const t = id ? tunnelById(id) : null;
    const draft = t ? JSON.parse(JSON.stringify(t)) : blankTunnel();
    if (!Array.isArray(draft.fallbacks)) draft.fallbacks = [];
    const flags = (t && t.secrets) || {};
    delete draft.secrets;
    editor = { draft, secrets: {}, flags, isNew: !t, test: null, serviceName: '' };
    openDrawer('<div id="editorRoot" style="display:contents"></div>', { type: 'edit', id: id || null });
    renderEditor();
    setTimeout(() => { const f = $('#drawer [data-k="name"]'); if (f && !t) f.focus(); }, 300);
  }

  function getPath(obj, p) { return p.split('.').reduce((o, k) => (o ? o[k] : undefined), obj); }
  function setPath(obj, p, v) {
    const ks = p.split('.');
    const last = ks.pop();
    const tgt = ks.reduce((o, k) => (o[k] = o[k] || {}), obj);
    tgt[last] = v;
  }

  function seg(key, options) {
    const cur = getPath(editor.draft, key);
    return `<div class="seg">${options.map(([v, label, ic]) =>
      `<button type="button" data-seg="${key}" data-v="${v}" class="${cur === v ? 'active' : ''}">${ic ? icon(ic) : ''}${esc(label)}</button>`).join('')}</div>`;
  }
  function input(key, { label, placeholder = '', type = 'text', hint = '', cls = '' } = {}) {
    const v = getPath(editor.draft, key);
    return `<label class="field ${cls}"><span>${label}</span>
      <input data-k="${key}" type="${type}" value="${esc(v ?? '')}" placeholder="${esc(placeholder)}" spellcheck="false" autocomplete="off" ${type === 'number' ? 'min="1" max="65535"' : ''}/>
      ${hint ? `<small>${hint}</small>` : ''}</label>`;
  }
  function secretInput(key, label) {
    const has = editor.flags[key];
    return `<label class="field"><span>${label}</span>
      <input data-secret="${key}" type="password" value="${esc(editor.secrets[key] || '')}"
        placeholder="${has ? '•••••••• salvata — lascia vuoto per mantenerla' : ''}" autocomplete="new-password"/>
      </label>`;
  }
  function keyInput(key) {
    return `<label class="field"><span>Chiave privata</span>
      <div class="input-group"><input data-k="${key}" type="text" value="${esc(getPath(editor.draft, key) || '')}" placeholder="~/.ssh/id_ed25519" spellcheck="false"/>
      <button type="button" class="btn btn-ghost" data-action="pick-key" data-for="${key}">${icon('folder')}Sfoglia</button></div></label>`;
  }

  function authFields(prefix) {
    const p = prefix ? `${prefix}.` : '';
    const type = getPath(editor.draft, `${p}authType`);
    const pw = prefix ? 'jumpPassword' : 'password';
    const pp = prefix ? 'jumpPassphrase' : 'passphrase';
    if (type === 'password') return `<div class="row">${secretInput(pw, 'Password')}</div>`;
    if (type === 'key') return `<div class="row">${keyInput(`${p}keyPath`)}</div><div class="row">${secretInput(pp, 'Passphrase della chiave (se presente)')}</div>`;
    return `<div class="row"><small class="muted" style="font-size:12.5px">Verrà usato l'SSH agent del sistema ${state.info.platform === 'win32' ? '(OpenSSH Agent di Windows)' : '(SSH_AUTH_SOCK)'}.</small></div>`;
  }

  function previewHtml() {
    const d = editor.draft;
    return `${icon('laptop')}<span>${esc(bindLabel(d))}:${esc(d.localPort || '?')}</span><span class="arrow">→</span>
      ${d.jump.enabled ? `<span>${esc(d.jump.host || 'jump')}</span><span class="arrow">→</span>` : ''}
      <span>${esc(d.username || 'utente')}@${esc(d.sshHost || 'server-ssh')}</span><span class="arrow">→</span>
      ${icon('database')}<span>${esc(d.remoteHost || 'destinazione')}:${esc(d.remotePort || '?')}</span>
      ${d.fallbacks.length ? `<span class="arrow">(+${d.fallbacks.length} di riserva)</span>` : ''}`;
  }

  function testHtml() {
    const t = editor.test;
    if (!t) return '';
    if (t.running) return `<div class="test-result run"><div class="test-result-head">${icon('refresh')}Test in corso…</div></div>`;
    return `<div class="test-result ${t.ok ? 'ok' : 'ko'}">
      <div class="test-result-head">${icon(t.ok ? 'check' : 'alert')}${t.ok ? `Connessione riuscita (${t.ms} ms)` : 'Test fallito'}</div>
      <div class="log">${t.logs.map((e) => logLineHtml(e, false)).join('')}</div></div>`;
  }

  function renderEditor() {
    const d = editor.draft;
    const body = $('#drawer .drawer-body');
    const scroll = body ? body.scrollTop : 0;
    $('#drawer').innerHTML = `
      <div class="drawer-head">
        <h2>${editor.isNew ? 'Nuovo tunnel' : 'Modifica tunnel'}</h2>
        <button class="icon-btn" data-action="close-drawer" title="Chiudi">${icon('x')}</button>
      </div>
      <div class="drawer-body">
        <div class="preview" id="preview">${previewHtml()}</div>

        <div class="fsection">
          <div class="fsection-title">${icon('info')}Generale</div>
          <div class="row">${input('name', { label: 'Nome', placeholder: 'es. Oracle Test — Anagrafe' })}</div>
          <div class="row"><div class="field"><span>Ambiente</span>
            ${seg('environment', [['test', 'Test'], ['prod', 'Produzione'], ['dev', 'Sviluppo'], ['other', 'Altro']])}</div></div>
          <div class="row">${input('description', { label: 'Descrizione (opzionale)', placeholder: 'Note per te o per il team' })}</div>
        </div>

        <div class="fsection">
          <div class="fsection-title">${icon('server')}Server SSH (Test / Prod)</div>
          <div class="row c31">${input('sshHost', { label: 'Host', placeholder: 'test-server.example.it' })}${input('sshPort', { label: 'Porta', type: 'number' })}</div>
          <div class="row">${input('username', { label: 'Utente', placeholder: 'utente dedicato' })}</div>
          <div class="row"><div class="field"><span>Autenticazione</span>
            ${seg('authType', [['key', 'Chiave SSH', 'key'], ['password', 'Password', 'lock'], ['agent', 'SSH Agent', 'shield']])}</div></div>
          ${authFields('')}
        </div>

        <div class="fsection">
          <div class="fsection-title">${icon('hop')}Jump host / Bastion</div>
          <div class="switch-row" style="padding-top:0">
            <div class="txt"><b>Passa attraverso un jump host</b><small>Per server SSH raggiungibili solo tramite un bastion (equivalente a ssh -J).</small></div>
            <label class="switch"><input type="checkbox" data-k="jump.enabled" ${d.jump.enabled ? 'checked' : ''}/><i></i></label>
          </div>
          ${d.jump.enabled ? `<div class="sub-panel">
            <div class="row c31">${input('jump.host', { label: 'Host', placeholder: 'bastion.example.it' })}${input('jump.port', { label: 'Porta', type: 'number' })}</div>
            <div class="row">${input('jump.username', { label: 'Utente' })}</div>
            <div class="row"><div class="field"><span>Autenticazione</span>
              ${seg('jump.authType', [['key', 'Chiave SSH', 'key'], ['password', 'Password', 'lock'], ['agent', 'SSH Agent', 'shield']])}</div></div>
            ${authFields('jump')}
          </div>` : ''}
        </div>

        <div class="fsection">
          <div class="fsection-title">${icon('database')}Destinazione (raggiungibile dal server)</div>
          <div class="presets">${PRESETS.map(([n, p]) => `<button type="button" class="preset" data-preset="${p}">${esc(n)} · ${p}</button>`).join('')}</div>
          <div class="row ${d.fallbacks.length ? 'c31x' : 'c31'}">${input('remoteHost', { label: d.fallbacks.length ? 'Host principale' : 'Host', placeholder: 'db-oracle.interno', hint: 'Come lo vede il server SSH (es. localhost o IP interno)' })}${input('remotePort', { label: 'Porta', type: 'number' })}${d.fallbacks.length ? '<span></span>' : ''}</div>
          ${d.fallbacks.map((f, i) => `<div class="row c31x">
            ${input(`fallbacks.${i}.host`, { label: `Riserva ${i + 1}`, placeholder: 'host di riserva' })}
            ${input(`fallbacks.${i}.port`, { label: 'Porta', type: 'number' })}
            <button type="button" class="icon-btn fb-del" data-action="fb-remove" data-i="${i}" title="Rimuovi">${icon('trash')}</button>
          </div>`).join('')}
          ${d.fallbacks.length ? '<p class="hint">Failover: se la destinazione in uso non risponde entro 4 secondi passa alla successiva e continua a usarla (anche dopo una riconnessione); ogni 5 minuti ricontrolla la principale e ci torna appena risponde. Il tuo client usa sempre lo stesso indirizzo locale.</p>' : ''}
          <div class="btn-row" style="padding:2px 0 0">
            <button type="button" class="btn btn-ghost btn-sm" data-action="fb-add" ${d.fallbacks.length >= 5 ? 'disabled' : ''}>${icon('plus')}Aggiungi destinazione di riserva</button>
            <button type="button" class="btn btn-ghost btn-sm" data-action="paste-tns">${icon('database')}Incolla stringa Oracle (TNS)</button>
          </div>
          ${editor.serviceName ? `<div class="tns-box">
            <div><b>Stringa di connessione per la tua app in locale</b><small>Usa questa al posto dell'elenco ADDRESS originale: il failover lo gestisce EasyTunnel.</small></div>
            <code class="mono" id="tnsLocal">${esc(localDescriptor(d, editor.serviceName))}</code>
            <button type="button" class="btn btn-sm" data-action="copy-tns">${icon('copy')}Copia</button>
          </div>` : ''}
        </div>

        <div class="fsection">
          <div class="fsection-title">${icon('laptop')}Sulla tua macchina</div>
          <div class="row c3">
            <label class="field"><span>Indirizzo di ascolto</span>
              <select data-k="localBindAddress">
                <option value="127.0.0.1" ${d.localBindAddress === '127.0.0.1' ? 'selected' : ''}>127.0.0.1 — solo questo PC (consigliato)</option>
                <option value="0.0.0.0" ${d.localBindAddress === '0.0.0.0' ? 'selected' : ''}>0.0.0.0 — tutta la rete locale</option>
              </select></label>
            ${input('localPort', { label: 'Porta locale', type: 'number' })}
          </div>
          <div class="switch-row">
            <div class="txt"><b>Connetti automaticamente</b><small>Apre questo tunnel all'avvio di EasyTunnel.</small></div>
            <label class="switch"><input type="checkbox" data-k="autoConnect" ${d.autoConnect ? 'checked' : ''}/><i></i></label>
          </div>
        </div>

        <div id="testBox">${testHtml()}</div>
      </div>
      <div class="drawer-foot">
        <button class="btn btn-ghost" data-action="test-tunnel">${icon('zap')}Testa connessione</button>
        <span class="spacer"></span>
        <button class="btn btn-ghost" data-action="save-tunnel">Salva</button>
        <button class="btn btn-primary" data-action="save-connect">${icon('play')}Salva e connetti</button>
      </div>`;
    const nb = $('#drawer .drawer-body');
    if (nb) nb.scrollTop = scroll;
  }

  function validateDraft() {
    const d = editor.draft;
    const req = ['name', 'sshHost', 'username', 'remoteHost', 'localPort', 'remotePort'];
    d.fallbacks.forEach((_, i) => req.push(`fallbacks.${i}.host`, `fallbacks.${i}.port`));
    if (d.authType === 'key') req.push('keyPath');
    if (d.jump.enabled) req.push('jump.host', 'jump.username');
    if (d.jump.enabled && d.jump.authType === 'key') req.push('jump.keyPath');
    let firstBad = null;
    for (const k of req) {
      const v = getPath(d, k);
      const bad = v === '' || v === null || v === undefined || (typeof v === 'number' && (v < 1 || v > 65535 || Number.isNaN(v)));
      const el = $(`#drawer [data-k="${k}"]`);
      if (el) el.classList.toggle('invalid', bad);
      if (bad && !firstBad) firstBad = el;
    }
    if (firstBad) { firstBad.focus(); return false; }
    return true;
  }

  async function saveEditor(connect) {
    if (!validateDraft()) { toast('Completa i campi obbligatori', '', 'warn'); return; }
    try {
      const saved = await api.saveTunnel(editor.draft, editor.secrets);
      closeDrawer();
      await reload();
      toast('Tunnel salvato', saved.name, 'success', 2500);
      if (connect) await api.connect(saved.id);
    } catch (e) {
      toast('Impossibile salvare', cleanErr(e), 'error', 7000);
    }
  }

  async function runTest() {
    if (!validateDraft()) { toast('Completa i campi obbligatori', '', 'warn'); return; }
    editor.test = { running: true };
    $('#testBox').innerHTML = testHtml();
    $('#testBox').scrollIntoView({ behavior: 'smooth', block: 'end' });
    const btn = $('[data-action="test-tunnel"]');
    btn.disabled = true;
    try {
      const res = await api.testTunnel(editor.draft, editor.secrets);
      if (!editor) return;
      editor.test = res;
    } catch (e) {
      if (!editor) return;
      editor.test = { ok: false, logs: [{ ts: Date.now(), level: 'error', msg: cleanErr(e) }] };
    }
    $('#testBox').innerHTML = testHtml();
    $('#testBox').scrollIntoView({ behavior: 'smooth', block: 'end' });
    btn.disabled = false;
  }

  const cleanErr = (e) => String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

  // ------------------------------------------------------------ settings view
  function sw(key, title, desc, disabled = false) {
    const v = getPath(state.settings, key);
    return `<div class="switch-row"><div class="txt"><b>${title}</b>${desc ? `<small>${desc}</small>` : ''}</div>
      <label class="switch"><input type="checkbox" data-setting="${key}" ${v ? 'checked' : ''} ${disabled ? 'disabled' : ''}/><i></i></label></div>`;
  }

  async function renderSettings() {
    const s = state.settings;
    const info = state.info;
    const hosts = await api.knownHosts();
    const enc = info.encryption;
    const notifOff = !s.notifications.enabled;
    $('#settings').innerHTML = `
      <div class="card scard">
        <div class="scard-head"><div class="scard-ico">${icon('rocket')}</div><h2>Avvio</h2></div>
        ${sw('launchAtLogin', 'Avvia all\'accesso', 'Apre EasyTunnel automaticamente quando accedi al computer.')}
        ${sw('startMinimized', 'Avvia ridotto nella barra di sistema', 'Quando parte all\'accesso, resta nascosto nella tray senza aprire la finestra.', !s.launchAtLogin)}
        ${sw('autoConnectOnStartup', 'Apri i tunnel automatici all\'avvio', 'Connette tutti i tunnel contrassegnati come "Auto".')}
      </div>

      <div class="card scard">
        <div class="scard-head"><div class="scard-ico blue">${icon('refresh')}</div><h2>Connessione</h2></div>
        ${sw('autoReconnect', 'Riconnessione automatica', 'Se la connessione cade, riprova con attese crescenti (1s → 30s).')}
        ${sw('reconnectOnResume', 'Riconnetti al risveglio', 'Ristabilisce i tunnel attivi dopo sospensione o cambio di rete.')}
        <div class="switch-row"><div class="txt"><b>Tentativi massimi</b><small>0 = riprova all'infinito</small></div>
          <input class="input num" type="number" min="0" max="1000" data-setting-num="maxReconnectAttempts" value="${s.maxReconnectAttempts}" ${!s.autoReconnect ? 'disabled' : ''}/></div>
        <div class="switch-row"><div class="txt"><b>Keepalive (secondi)</b><small>Intervallo dei pacchetti keepalive SSH per rilevare connessioni cadute.</small></div>
          <input class="input num" type="number" min="5" max="300" data-setting-num="keepaliveInterval" value="${s.keepaliveInterval}"/></div>
      </div>

      <div class="card scard">
        <div class="scard-head"><div class="scard-ico amber">${icon('bell')}</div><h2>Notifiche</h2></div>
        ${sw('notifications.enabled', 'Notifiche di sistema', 'Mostra una notifica quando cambia lo stato dei tunnel.')}
        ${sw('notifications.onConnect', 'Tunnel connesso', '', notifOff)}
        ${sw('notifications.onDisconnect', 'Tunnel disconnesso o connessione persa', '', notifOff)}
        ${sw('notifications.onError', 'Errori', '', notifOff)}
        ${sw('notifications.sound', 'Suono', '', notifOff)}
        <div class="btn-row"><button class="btn btn-ghost btn-sm" data-action="test-notification">${icon('bell')}Invia notifica di prova</button></div>
      </div>

      <div class="card scard">
        <div class="scard-head"><div class="scard-ico violet">${icon('palette')}</div><h2>Finestra e aspetto</h2></div>
        ${sw('closeToTray', 'Chiudendo la finestra resta attivo', info.trayAvailable ? 'I tunnel restano aperti; EasyTunnel continua nella barra di sistema.' : 'Barra di sistema non disponibile su questo desktop.', !info.trayAvailable)}
        <div class="switch-row"><div class="txt"><b>Tema</b></div>
          <div class="seg">${[['system', 'Sistema'], ['dark', 'Scuro'], ['light', 'Chiaro']].map(([v, l]) =>
            `<button data-theme-v="${v}" class="${s.theme === v ? 'active' : ''}">${l}</button>`).join('')}</div></div>
      </div>

      <div class="card scard">
        <div class="scard-head"><div class="scard-ico rose">${icon('shield')}</div><h2>Sicurezza</h2></div>
        ${enc.weak
          ? `<div class="note warn">${icon('alert')}<div>Cifratura del sistema non disponibile${enc.backend ? ` (backend: ${esc(enc.backend)})` : ''}: password e passphrase sono salvate solo offuscate. Su Linux installa/abilita un portachiavi (GNOME Keyring o KWallet), oppure preferisci chiavi SSH con agent.</div></div>`
          : `<div class="note">${icon('lock')}<div>Password e passphrase sono cifrate con il portachiavi del sistema operativo e non sono mai incluse nelle esportazioni.</div></div>`}
        <div class="txt"><b>Host conosciuti</b><br/><small class="muted" style="font-size:12.5px">Impronte delle chiavi host verificate al primo collegamento. Un cambio inatteso blocca la connessione.</small></div>
        <div class="kh-list">${hosts.length ? hosts.map((h) => `<div class="kh">${icon('server')}<div style="flex:1;min-width:0"><div class="mono">${esc(h.host)}</div><div class="mono fp">${esc(h.fingerprint)}</div></div>
            <button class="icon-btn" title="Dimentica" data-action="forget-host" data-host="${esc(h.host)}">${icon('trash')}</button></div>`).join('')
          : '<small class="muted">Nessun host registrato.</small>'}</div>
      </div>

      <div class="card scard">
        <div class="scard-head"><div class="scard-ico">${icon('download')}</div><h2>Aggiornamenti</h2></div>
        ${sw('autoUpdate', 'Controlla automaticamente', 'All\'avvio e ogni 6 ore cerca una nuova versione su GitHub.')}
        <p class="muted" style="font-size:12.5px" id="updateStatus">${esc(updateStatusText(state.update))}</p>
        <div class="btn-row">
          <button class="btn btn-ghost btn-sm" data-action="update-check" ${state.update && state.update.state === 'unsupported' ? 'disabled' : ''}>${icon('refresh')}Controlla ora</button>
          <button class="btn btn-primary btn-sm" id="settingsInstall" data-action="update-install" ${state.update && state.update.state === 'downloaded' ? '' : 'hidden'}>${icon('rocket')}Riavvia e aggiorna</button>
          <button class="btn btn-ghost btn-sm" data-action="update-download">${icon('download')}Pagina download</button>
        </div>
      </div>

      <div class="card scard">
        <div class="scard-head"><div class="scard-ico blue">${icon('folder')}</div><h2>Dati</h2></div>
        <p class="muted" style="font-size:12.5px">Esporta le definizioni dei tunnel per condividerle col team (senza credenziali) o importale su un altro computer.</p>
        <div class="btn-row">
          <button class="btn btn-ghost btn-sm" data-action="export">${icon('download')}Esporta</button>
          <button class="btn btn-ghost btn-sm" data-action="import">${icon('upload')}Importa</button>
          <button class="btn btn-ghost btn-sm" data-action="open-data">${icon('folder')}Apri cartella dati</button>
        </div>
        <p class="muted" style="font-size:12px;padding-bottom:12px">EasyTunnel v${esc(info.version)} · ${esc(info.platform)}</p>
      </div>`;
  }

  async function updateSetting(patch) {
    try {
      state.settings = await api.setSettings(patch);
      if (state.view === 'settings') renderSettings();
    } catch (e) {
      toast('Impostazione non salvata', cleanErr(e), 'error');
      state.settings = await api.getSettings();
      renderSettings();
    }
  }
  function patchFor(key, value) {
    const ks = key.split('.');
    const patch = {};
    let o = patch;
    ks.forEach((k, i) => { if (i === ks.length - 1) o[k] = value; else o = o[k] = {}; });
    return patch;
  }

  // ------------------------------------------------------------ actions
  async function toggleTunnel(id) {
    const s = snap(id);
    if (s.wanted || s.status === 'connected') await api.disconnect(id);
    else await api.connect(id);
  }

  async function deleteTunnel(id) {
    const t = tunnelById(id);
    if (!t) return;
    const ok = await confirmDialog({ title: `Eliminare "${t.name}"?`, text: 'Il tunnel verrà chiuso e la configurazione, incluse le credenziali salvate, sarà rimossa.', ok: 'Elimina', danger: true });
    if (!ok) return;
    await api.deleteTunnel(id);
    await reload();
    toast('Tunnel eliminato', t.name, 'info', 2500);
  }

  function cardMenu(anchor, id) {
    const t = tunnelById(id);
    showMenu(anchor, [
      { icon: 'edit', label: 'Modifica', run: () => openEditor(id) },
      { icon: 'copy', label: 'Duplica', run: async () => { await api.duplicateTunnel(id); await reload(); toast('Tunnel duplicato', '', 'success', 2000); } },
      { icon: 'zap', label: 'Copia comando ssh equivalente', run: async () => { await api.copy(sshCommand(t)); toast('Comando copiato', sshCommand(t), 'success', 3500); } },
      '-',
      { icon: 'trash', label: 'Elimina', danger: true, run: () => deleteTunnel(id) },
    ]);
  }

  document.addEventListener('click', async (e) => {
    if (openMenuEl && !e.target.closest('.menu') && !e.target.closest('[data-action="menu"]')) closeMenu();

    const nav = e.target.closest('.nav-item');
    if (nav) return setView(nav.dataset.view);

    const chip = e.target.closest('#envFilter .chip');
    if (chip) {
      state.env = chip.dataset.env;
      $$('#envFilter .chip').forEach((c) => c.classList.toggle('active', c === chip));
      return renderGrid();
    }

    // editor segmented controls & presets
    const segBtn = e.target.closest('[data-seg]');
    if (segBtn && editor) {
      setPath(editor.draft, segBtn.dataset.seg, segBtn.dataset.v);
      return renderEditor();
    }
    const preset = e.target.closest('[data-preset]');
    if (preset && editor) {
      editor.draft.remotePort = Number(preset.dataset.preset);
      const el = $('#drawer [data-k="remotePort"]');
      if (el) el.value = editor.draft.remotePort;
      $('#preview').innerHTML = previewHtml();
      return;
    }
    const themeBtn = e.target.closest('[data-theme-v]');
    if (themeBtn) return updateSetting({ theme: themeBtn.dataset.themeV });

    if (e.target.id === 'scrim') return closeDrawer();

    const a = e.target.closest('[data-action]');
    if (!a) return;
    const card = a.closest('.tcard[data-id]');
    const id = card ? card.dataset.id : null;

    switch (a.dataset.action) {
      case 'new-tunnel': return openEditor(null);
      case 'toggle': return toggleTunnel(id);
      case 'copy': {
        const t = tunnelById(id);
        const addr = `${t.localBindAddress === '0.0.0.0' ? '127.0.0.1' : t.localBindAddress}:${t.localPort}`;
        await api.copy(addr);
        return toast('Indirizzo copiato', `${addr} → usalo nel tuo client al posto di ${t.remoteHost}:${t.remotePort}`, 'success', 3500);
      }
      case 'logs': return openLogs(id);
      case 'menu': return openMenuEl ? closeMenu() : cardMenu(a, id);
      case 'connect-all': return api.connectAll();
      case 'disconnect-all': return api.disconnectAll();
      case 'close-drawer': return closeDrawer();
      case 'pick-key': {
        const p = await api.pickKey();
        if (p && editor) {
          setPath(editor.draft, a.dataset.for, p);
          const el = $(`#drawer [data-k="${a.dataset.for}"]`);
          if (el) { el.value = p; el.classList.remove('invalid'); }
        }
        return;
      }
      case 'fb-add':
        editor.draft.fallbacks.push({ host: '', port: editor.draft.remotePort || '' });
        renderEditor();
        setTimeout(() => { const f = $(`#drawer [data-k="fallbacks.${editor.draft.fallbacks.length - 1}.host"]`); if (f) f.focus(); }, 0);
        return;
      case 'fb-remove':
        editor.draft.fallbacks.splice(Number(a.dataset.i), 1);
        return renderEditor();
      case 'paste-tns': {
        const txt = await textDialog({
          title: 'Incolla la stringa di connessione Oracle',
          text: 'Incolla il descrittore TNS (anche dalla configurazione PHP) oppure un elenco <span class="mono">host:porta</span>, uno per riga. Il primo indirizzo diventa la destinazione principale, gli altri quelle di riserva.',
          placeholder: '(DESCRIPTION=(ADDRESS_LIST=(FAILOVER=ON)\n  (ADDRESS=(PROTOCOL=TCP)(HOST=db1.example.it)(PORT=1521))\n  (ADDRESS=(PROTOCOL=TCP)(HOST=db2.example.it)(PORT=1521)))\n  (CONNECT_DATA=(SERVICE_NAME=servizio)))',
        });
        if (!txt || !editor) return;
        const r = parseTns(txt);
        if (!r.addresses.length) return toast('Nessun indirizzo trovato', 'Controlla che il testo contenga voci (HOST=…)(PORT=…) o righe host:porta.', 'warn', 6000);
        const [first, ...rest] = r.addresses;
        editor.draft.remoteHost = first.host;
        editor.draft.remotePort = first.port;
        editor.draft.fallbacks = rest.slice(0, 5);
        editor.serviceName = r.serviceName;
        renderEditor();
        $('#drawer [data-k="remoteHost"]').scrollIntoView({ behavior: 'smooth', block: 'center' });
        return toast(`${r.addresses.length} destinazion${r.addresses.length > 1 ? 'i' : 'e'} importat${r.addresses.length > 1 ? 'e' : 'a'}`,
          r.addresses.length > 6 ? 'Sono state mantenute le prime 6.' : r.serviceName ? `Service name: ${r.serviceName}` : '', 'success', 4000);
      }
      case 'copy-tns':
        await api.copy(localDescriptor(editor.draft, editor.serviceName));
        return toast('Stringa copiata', 'Incollala nella configurazione del DB della tua app in locale.', 'success', 3000);
      case 'test-tunnel': return runTest();
      case 'save-tunnel': return saveEditor(false);
      case 'save-connect': return saveEditor(true);
      case 'logs-clear':
        await api.clearLogs(state.drawer.id);
        return renderDrawerLogs([]);
      case 'logs-copy': {
        const logs = await api.logs(state.drawer.id);
        await api.copy(logs.map((l) => `${new Date(l.ts).toISOString()} [${l.level}] ${l.msg}`).join('\n'));
        return toast('Log copiati negli appunti', '', 'success', 2000);
      }
      case 'logs-edit': return openEditor(state.drawer.id);
      case 'clear-activity':
        state.activity = [];
        return renderActivity();
      case 'forget-host': {
        const ok = await confirmDialog({ title: 'Dimenticare questo host?', text: `La prossima connessione a ${a.dataset.host} registrerà di nuovo la sua chiave. Fallo solo se sai che la chiave del server è cambiata legittimamente.`, ok: 'Dimentica', danger: true });
        if (ok) { await api.forgetHost(a.dataset.host); renderSettings(); }
        return;
      }
      case 'test-notification':
        new Notification('EasyTunnel', { body: 'Le notifiche funzionano correttamente ✅' });
        return;
      case 'export':
        try {
          const r = await api.exportConfig();
          if (r) toast('Esportazione completata', `${r.count} tunnel → ${r.path}`, 'success');
        } catch (err) { toast('Esportazione fallita', cleanErr(err), 'error'); }
        return;
      case 'import':
        try {
          const r = await api.importConfig();
          if (!r) return;
          await reload();
          toast(`${r.imported} tunnel importati`, r.errors.length ? `Scartati:\n${r.errors.join('\n')}` : 'Reinserisci le credenziali dove necessario.', r.errors.length ? 'warn' : 'success', 7000);
        } catch (err) { toast('Importazione fallita', cleanErr(err), 'error'); }
        return;
      case 'open-data': return api.openDataDir();
      case 'update-check':
        state.update = { ...(state.update || {}), state: 'checking' };
        renderUpdate();
        state.update = await api.checkUpdates();
        return renderUpdate();
      case 'update-install': {
        const ok = await confirmDialog({ title: 'Riavviare per aggiornare?', text: 'EasyTunnel si chiuderà (i tunnel attivi verranno interrotti), installerà la nuova versione e si riaprirà.' + (state.update && state.update.needsAuth ? ' Il sistema ti chiederà la password del computer per installare il pacchetto.' : ''), ok: 'Riavvia e aggiorna' });
        if (ok) await api.installUpdate();
        return;
      }
      case 'update-download': return api.downloadUpdate();
      default:
    }
  });

  // editor inputs
  document.addEventListener('input', (e) => {
    const el = e.target;
    if (el.id === 'search') { state.q = el.value; return renderGrid(); }
    if (!editor) return;
    if (el.dataset.k) {
      if (el.type === 'checkbox') return;
      let v = el.value;
      if (el.type === 'number') v = el.value === '' ? '' : Number(el.value);
      setPath(editor.draft, el.dataset.k, v);
      el.classList.remove('invalid');
      const pv = $('#preview');
      if (pv) pv.innerHTML = previewHtml();
      const tl = $('#tnsLocal');
      if (tl) tl.textContent = localDescriptor(editor.draft, editor.serviceName);
    } else if (el.dataset.secret) {
      editor.secrets[el.dataset.secret] = el.value;
    }
  });

  document.addEventListener('change', (e) => {
    const el = e.target;
    if (editor && el.dataset.k && (el.type === 'checkbox' || el.tagName === 'SELECT')) {
      setPath(editor.draft, el.dataset.k, el.type === 'checkbox' ? el.checked : el.value);
      if (el.dataset.k === 'jump.enabled') renderEditor();
      else { const pv = $('#preview'); if (pv) pv.innerHTML = previewHtml(); }
      return;
    }
    if (el.dataset.setting) return updateSetting(patchFor(el.dataset.setting, el.checked));
    if (el.dataset.settingNum) {
      const n = Math.max(Number(el.min) || 0, Math.min(Number(el.max) || 1e6, Math.round(Number(el.value) || 0)));
      return updateSetting({ [el.dataset.settingNum]: n });
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (openMenuEl) return closeMenu();
      if (state.drawer) return closeDrawer();
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n' && !state.drawer) {
      e.preventDefault();
      setView('tunnels');
      openEditor(null);
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && state.view === 'tunnels' && !state.drawer) {
      e.preventDefault();
      $('#search').focus();
    }
  });

  window.addEventListener('resize', closeMenu);
  $('.main').addEventListener('scroll', closeMenu);

  // ------------------------------------------------------------ bootstrap
  async function init() {
    window.hydrateIcons();
    [state.info, state.settings] = await Promise.all([api.info(), api.getSettings()]);
    if (state.info.platform === 'darwin') document.body.classList.add('mac');
    $('#appVersion').textContent = `v${state.info.version}`;
    document.title = `EasyTunnel v${state.info.version}`;
    applyTheme();
    await reload();

    // Restore session activity (e.g. when the window is re-created from the tray).
    const all = await Promise.all(state.tunnels.map(async (t) => (await api.logs(t.id)).map((l) => ({ ...l, id: t.id }))));
    all.flat().sort((a, b) => a.ts - b.ts).forEach((l) => pushActivity(l.id, l, true));

    api.on('tunnel:state', (s) => {
      state.states.set(s.id, s);
      renderSummary();
      renderGrid();
      if (state.drawer && state.drawer.type === 'logs' && state.drawer.id === s.id) {
        const pill = $('#drawer .pill');
        if (pill) pill.className = `pill st-${s.status}`;
      }
    });
    api.on('tunnel:log', ({ id, entry }) => {
      pushActivity(id, entry);
      if (state.drawer && state.drawer.type === 'logs' && state.drawer.id === id) {
        const el = $('#drawerLog');
        if (el) {
          const empty = $('.log-empty', el);
          if (empty) empty.remove();
          el.insertAdjacentHTML('afterbegin', logLineHtml(entry, false));
        }
      }
    });
    api.on('toast', (t) => { if (document.hasFocus()) toast(t.title, t.body, t.kind); });
    api.on('navigate', (v) => setView(v));
    api.on('update:state', (u) => { state.update = u; renderUpdate(); });
    state.update = await api.updateStatus();
    renderUpdate();

    setInterval(tick, 1000);
  }

  init().catch((e) => {
    console.error(e);
    toast('Errore di inizializzazione', cleanErr(e), 'error', 10000);
  });
})();
