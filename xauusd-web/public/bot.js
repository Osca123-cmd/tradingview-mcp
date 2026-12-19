// Dashboard for the AI trading agents (lib/bot.js). Polls /api/bot/status every 2.5 s.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const n2 = (v) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const money = (v, cur = '') => (v == null ? '—' : `${n2(v)}${cur ? ' ' + cur : ''}`);
const hhmm = (t) => new Date(t).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const when = (t) => new Date(t).toLocaleString('id-ID', { weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

let token = localStorage.getItem('botToken') || '';
let market = localStorage.getItem('botMarket') || 'XAUUSD';
let last = null;
let formDirty = false, globalDirty = false;
let seenSignal = Number(localStorage.getItem('seenSignal') || 0);
let firstLoad = true;
const openRows = new Set();

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Bot-Token': token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { $('tokenGate').classList.remove('hidden'); throw new Error(data.error || 'Token salah'); }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function showErr(e) {
  $('err').textContent = e ? (e.message || String(e)) : '';
  $('err').classList.toggle('hidden', !e);
}

// ---------------------------------------------------------------- browser notifications
function beep() {
  try {
    const ctx = new AudioContext(), o = ctx.createOscillator(), g = ctx.createGain();
    o.frequency.value = 880; g.gain.value = 0.08; o.connect(g); g.connect(ctx.destination);
    o.start(); o.stop(ctx.currentTime + 0.25);
  } catch { /* no audio */ }
}
function notifState() {
  const b = $('notifBtn');
  if (!('Notification' in window)) { b.textContent = '🔕 Browser tidak mendukung notifikasi'; b.disabled = true; return; }
  b.textContent = Notification.permission === 'granted' ? '🔔 Notifikasi aktif' : Notification.permission === 'denied' ? '🔕 Notifikasi diblokir browser' : '🔔 Aktifkan notifikasi browser';
}
$('notifBtn').addEventListener('click', async () => {
  if (!('Notification' in window)) return;
  await Notification.requestPermission();
  notifState();
  if (Notification.permission === 'granted') new Notification('AI Trading Agents', { body: 'Notifikasi sinyal aktif di browser ini.' });
});
function notifyNew(signals) {
  const fresh = signals.filter(x => x.n > seenSignal).sort((a, b) => a.n - b.n);
  if (!fresh.length) return;
  seenSignal = fresh.at(-1).n;
  localStorage.setItem('seenSignal', String(seenSignal));
  if (firstLoad) return; // don't replay old signals when the page opens
  beep();
  if ('Notification' in window && Notification.permission === 'granted') {
    for (const x of fresh.slice(-3)) new Notification(`${x.market ? `[${x.market}] ` : ''}${x.title}`, { body: x.lines.slice(0, 7).join('\n'), tag: `sig-${x.n}` });
  }
}

// ---------------------------------------------------------------- render
function render(s) {
  last = s;
  $('tokenGate').classList.add('hidden');
  const ids = Object.keys(s.markets);
  if (!s.markets[market]) market = ids[0];
  const m = s.markets[market];

  $('tabs').innerHTML = ids.map(id => {
    const x = s.markets[id];
    return `<button class="mtab ${id === market ? 'on' : ''}" data-m="${id}" role="tab"><b>${esc(id)}</b><span class="tab-mode ${x.mode === 'OFF' ? 'off' : x.mode.startsWith('AUTO') ? 'auto' : 'sigm'}">${esc(x.mode)}</span>${x.setup ? '<span class="tab-dot" title="setup aktif"></span>' : ''}</button>`;
  }).join('');
  $('eaPills').innerHTML = ids.map(id => {
    const x = s.markets[id];
    return `<div class="pill ${x.connected ? 'pill-on' : 'pill-off'}"><span class="dot"></span>${esc(id)} ${x.connected ? `EA · ${esc(x.symbol?.name || '')}` : x.lastSync ? `terputus ${hhmm(x.lastSync)}` : 'EA belum ada'}</div>`;
  }).join('');

  const acc = m.account, sym = m.symbol;
  if (acc) {
    const mode = String(acc.trade_mode || '?');
    $('accMode').textContent = mode === 'demo' ? 'DEMO' : mode.toUpperCase();
    $('accMode').className = `acc-mode ${mode === 'demo' ? 'demo' : 'real'}`;
    $('accLine').textContent = `#${acc.login} · ${acc.server || ''} · 1:${acc.leverage || '?'}${acc.hedging === false ? ' · NETTING' : ''}`;
    $('accBal').textContent = `${money(acc.balance)} · ${money(acc.equity)} ${acc.currency || ''}`;
    $('accToday').textContent = `Hari ini (closed): ${money(m.today?.closed_profit)}`;
  } else {
    $('accMode').textContent = '—'; $('accMode').className = 'acc-mode';
    $('accLine').textContent = `EA belum terpasang di chart ${market} — agent jalan dalam mode sinyal saja`;
    $('accBal').textContent = '—'; $('accToday').textContent = '—';
  }
  $('pxLabel').textContent = `${market} ${sym?.bid ? 'broker' : 'feed'}`;
  if (sym?.bid) {
    $('px').textContent = n2(sym.bid);
    $('spread').textContent = `ask ${n2(sym.ask)} · spread ${n2(sym.ask - sym.bid)}`;
  } else {
    $('px').textContent = n2(m.agents.analyst?.price);
    $('spread').textContent = m.agents.analyst ? `${m.agents.analyst.feed}` : '—';
  }

  if (!formDirty) fillSettings(m);
  $('enabled').checked = m.settings.enabled;
  $('autoTrade').checked = m.settings.autoTrade;
  $('enabledText').textContent = m.settings.enabled ? 'ON' : 'OFF';
  $('modeTag').textContent = m.mode;
  $('modeTag').className = `mode-tag ${m.mode === 'OFF' ? 'off' : m.mode.startsWith('AUTO') ? 'auto' : 'sigm'}`;
  $('botStatus').textContent = m.status || '';
  $('setMarket').textContent = `· ${market}`;

  renderAgent1(m);
  renderAgent2(m);
  renderAgent3(m);
  renderAgent4(m, s.global);
  renderLayers(m);
  renderSignals(s.signals);
  renderJournal(s.journal.rows);
  if (!globalDirty) fillGlobal(s.global);

  $('log').innerHTML = s.logs.map(l => `<div class="${l.level}"><time>${hhmm(l.t)}</time>${l.market ? `<b class="lm">${esc(l.market)}</b> ` : ''}${esc(l.msg)}</div>`).join('') || '<span class="muted">Kosong</span>';

  const base = s.local ? `http://127.0.0.1${s.bridgePort && s.bridgePort !== 80 ? ':' + s.bridgePort : ''}` : location.origin;
  $('urlBase').textContent = base;
  $('bridgeUrl').textContent = `${base}/api/bridge/sync`;
  $('token').textContent = s.token || (token ? '(token yang kamu isi)' : '—');
  $('magicShow').textContent = ids.map(id => `${id}: ${s.markets[id].settings.magic}`).join(' · ');
  $('realNote').textContent = m.allowRealEnv ? '' : '— terkunci: server harus dijalankan dengan BOT_ALLOW_REAL=1';

  notifyNew(s.signals);
  firstLoad = false;
}

const COND = { UPTREND: 'up', DOWNTREND: 'down', SIDEWAYS: 'side' };

function renderAgent1(m) {
  const a = m.agents.analyst;
  if (m.agents.analysisError) { $('agent1').innerHTML = `<div class="reason">Analisa gagal: ${esc(m.agents.analysisError)}</div>`; return; }
  if (!a) { $('agent1').innerHTML = `<span class="muted">${m.agents.analyzing ? 'Menganalisa…' : 'Nyalakan agent atau klik ↻.'}</span>`; return; }
  const p = a.plan;
  let h = `<div class="cond ${COND[a.condition] || ''}">${esc(a.condition)}</div>`;
  h += `<div class="small">${esc(a.label)} · ${esc(a.playbook || '')}</div>`;
  h += `<div class="small muted">Trend H4/M30: ${esc(a.trend)} · vol ${esc(a.volatility || '-')} · ${hhmm(a.at)}</div>`;
  h += `<div class="setup-flag ${a.setup === 'VALID' ? 'ok' : ''}">Setup: <b>${esc(a.setup)}</b> — ${esc(a.why)}</div>`;
  if (p) {
    h += `<div class="kv mini-kv"><span class="k">${p.dir.toUpperCase()} zona ${esc(p.zone.tf)}</span><span class="v">${n2(p.zone.low)}–${n2(p.zone.high)}</span><span class="n">grade ${esc(p.grade)}</span>`;
    h += `<span class="k">SL</span><span class="v sl">${n2(p.sl)}</span><span class="n">${esc(p.entryMode === 'confirm' ? 'konfirmasi' : 'limit')}</span></div>`;
  }
  $('agent1').innerHTML = h;
}

function renderAgent2(m) {
  const st = m.setup;
  if (!st) { $('agent2').innerHTML = `<span class="muted">Tidak ada setup aktif.</span>${m.history[0] ? `<div class="small">Terakhir: ${outcomeBadge(m.history[0].outcome)} ${m.history[0].dir.toUpperCase()}</div>` : ''}`; return; }
  const stage = !st.filled ? 0 : 1 + (st.stage || 0);
  const steps = [['Entry', st.entry], ['TP1 → SL+', st.tp1], ['TP2 → SL di TP1', st.tp2], ['TP3 = WIN', st.tp3]];
  let h = `<div class="small"><b class="${st.dir === 'buy' ? 'buy-c' : 'sell-c'}">${st.dir.toUpperCase()}</b> ${esc(st.id)} · ${st.virtual ? 'sinyal (dipantau di feed)' : 'MT5'} · SL awal ${n2(st.sl)}</div>`;
  h += '<ol class="ladder">' + steps.map(([label, px], i) => `<li class="${i < stage ? 'done' : i === stage ? 'now' : ''}"><span>${esc(label)}</span><b class="mono">${n2(px)}</b></li>`).join('') + '</ol>';
  h += `<div class="reason go">${esc(st.stageText)}</div>`;
  $('agent2').innerHTML = h;
}

function renderAgent3(m) {
  const j = m.journal;
  if (!j.total && !j.open) { $('agent3').innerHTML = '<span class="muted">Belum ada catatan untuk market ini.</span>'; return; }
  $('agent3').innerHTML = `<div class="big-stat">${j.winRate == null ? '—' : j.winRate + '%'}<span class="small muted"> win rate</span></div>
    <div class="small">WIN TP3 <b>${j.win}</b> · Profit TP1 <b>${j.tp1Locked}</b> · BE+ <b>${j.bePlus}</b> · LOSS <b>${j.loss}</b></div>
    <div class="small muted">Total ${j.sumR >= 0 ? '+' : ''}${j.sumR}R · P/L ${money(j.pnl)} · batal ${j.cancelled} · jalan ${j.open}</div>`;
}

function renderAgent4(m, g) {
  const n = m.agents.news;
  $('newsRule').textContent = g.news.enabled ? `Stop ${g.news.minutesBefore} menit sebelum s/d ${g.news.minutesAfter} menit sesudah news ${g.news.includeMedium ? 'high + medium' : 'high impact'}` : 'Filter news MATI';
  let h = n.active ? `<div class="news-alert">⛔ ${esc(n.why)}</div>` : `<div class="news-ok">✓ Aman — tidak ada news besar dalam ${g.news.minutesBefore} menit</div>`;
  const up = m.agents.upcoming || [];
  h += up.length ? `<ul class="news-list">${up.slice(0, 5).map(e => `<li><span class="imp ${e.impact === 'High' ? 'hi' : 'md'}">${esc(e.currency)}</span>${esc(e.title)}<time>${when(e.time)}</time></li>`).join('')}</ul>` : '<div class="small muted">Tidak ada news besar tersisa minggu ini.</div>';
  if (g.newsFeed.error) h += `<div class="small warn-t">Kalender: ${esc(g.newsFeed.error)}</div>`;
  $('agent4').innerHTML = h;
}

function renderLayers(m) {
  const rows = [
    ...m.positions.map(p => ({ ...p, live: true })),
    ...m.orders.map(o => ({ ...o, live: false })),
  ].sort((a, b) => (a.layer || 9) - (b.layer || 9));
  $('layers').innerHTML = rows.length ? rows.map(r => `<tr class="${r.live ? '' : 'pending'}">
    <td>L${r.layer ?? '?'}</td><td>${esc(r.type)}</td><td>${n2(r.volume)}</td><td>${n2(r.live ? r.price_open : r.price)}</td>
    <td>${n2(r.sl)}</td><td>${n2(r.tp)}</td><td class="${r.live ? (r.profit >= 0 ? 'pos' : 'neg') : ''}">${r.live ? money(r.profit) : 'pending'}</td></tr>`).join('')
    : '<tr><td colspan="7" class="muted">Belum ada</td></tr>';
  const st = m.setup;
  $('setupInfo').textContent = st && !st.virtual
    ? `Setup ${st.id} ${st.dir.toUpperCase()} · SL ${n2(st.sl)} · TP1 ${n2(st.tp1)} · TP2 ${n2(st.tp2)} · TP3 ${n2(st.tp3)} · risiko maks ${money(st.riskUsd)} USD`
    : (m.otherPositions ? `${m.otherPositions} posisi manual di simbol ini tidak disentuh bot.` : '');
}

function renderSignals(list) {
  $('signals').innerHTML = list.length ? list.slice(0, 15).map(x => `<div class="sig sig-${esc(x.kind)}">
    <div class="sig-head"><b>${x.market ? `[${esc(x.market)}] ` : ''}${esc(x.title)}</b><time>${when(x.t)}</time></div>
    ${x.kind === 'signal' ? `<div class="sig-body">${x.lines.map(esc).join('<br>')}</div>` : `<div class="sig-body">${esc(x.lines[0] || '')}</div>`}
  </div>`).join('') : '<span class="muted">Belum ada sinyal</span>';
}

const OUT_CLASS = { WIN: 'win', TP1_LOCKED: 'win', BE_PLUS: 'be', LOSS: 'loss', CLOSED: 'be' };
const OUT_TEXT = { WIN: 'WIN TP3', TP1_LOCKED: 'Profit TP1', BE_PLUS: 'BE+', LOSS: 'LOSS', MISSED: 'Batal', EXPIRED: 'Kedaluwarsa', CANCELLED: 'Batal', CLOSED: 'Ditutup' };
const outcomeBadge = (o) => (o ? `<span class="out ${OUT_CLASS[o] || 'na'}">${esc(OUT_TEXT[o] || o)}</span>` : '<span class="out run">Berjalan</span>');

function renderJournal(rows) {
  const f = $('jFilter').value;
  const list = rows.filter(r => !f || r.market === f);
  const st = last?.markets && f ? last.markets[f]?.journal : null;
  const all = st || last?.journal?.stats;
  $('jStats').innerHTML = all ? `Win rate <b>${all.winRate == null ? '—' : all.winRate + '%'}</b> · TP3 ${all.tp3Rate == null ? '—' : all.tp3Rate + '%'} · ${all.traded} trade terisi · total <b>${all.sumR >= 0 ? '+' : ''}${all.sumR}R</b> · P/L ${money(all.pnl)} USD` : '';
  $('journal').innerHTML = list.length ? list.map(r => `<tr class="jrow" data-id="${esc(r.id)}">
      <td>${when(r.openedAt)}</td><td>${esc(r.market)}${r.mode === 'signal' ? ' <span class="tiny">sinyal</span>' : ''}</td>
      <td class="${r.dir === 'buy' ? 'buy-c' : 'sell-c'}">${esc(r.dir.toUpperCase())}</td><td>${esc(r.condition || '')}</td>
      <td>${n2(r.entry)}</td><td>${n2(r.sl)}</td><td>${n2(r.tp1)} / ${n2(r.tp2)} / ${n2(r.tp3)}</td>
      <td>${outcomeBadge(r.outcome)}</td><td>${r.r == null ? '—' : (r.r > 0 ? '+' : '') + r.r}</td><td class="${r.pnl > 0 ? 'pos' : r.pnl < 0 ? 'neg' : ''}">${r.pnl == null ? '—' : money(r.pnl)}</td></tr>
    <tr class="jdetail ${openRows.has(r.id) ? '' : 'hidden'}" data-for="${esc(r.id)}"><td colspan="10">
      <div class="jd"><div><div class="label">Alasan setup diambil</div><ul>${(r.reasons || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>
      <div><div class="label">Timeline</div><ul class="tl">${(r.timeline || []).map(e => `<li><time>${when(e.t)}</time>${esc(e.msg)}</li>`).join('')}</ul></div></div>
    </td></tr>`).join('') : '<tr><td colspan="10" class="muted">Belum ada</td></tr>';
}

$('journal').addEventListener('click', (ev) => {
  const tr = ev.target.closest('tr.jrow');
  if (!tr) return;
  const id = tr.dataset.id;
  if (openRows.has(id)) openRows.delete(id); else openRows.add(id);
  document.querySelector(`tr.jdetail[data-for="${CSS.escape(id)}"]`)?.classList.toggle('hidden');
});
$('jFilter').addEventListener('change', () => last && renderJournal(last.journal.rows));

$('csvBtn').addEventListener('click', async () => {
  try {
    const res = await fetch('/api/bot/journal.csv', { headers: token ? { 'X-Bot-Token': token } : {} });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement('a'), { href: url, download: `jurnal-trading-${new Date().toISOString().slice(0, 10)}.csv` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  } catch (e) { showErr(e); }
});

// ---------------------------------------------------------------- settings
function fillSettings(m) {
  const f = $('settings');
  const sel = $('feed');
  if (sel.dataset.m !== m.id) { sel.innerHTML = m.feeds.map(x => `<option>${esc(x)}</option>`).join(''); sel.dataset.m = m.id; }
  for (const [k, v] of Object.entries(m.settings)) {
    const el = f.elements[k];
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!v; else el.value = v;
  }
}
function fillGlobal(g) {
  const f = $('globalForm');
  for (const k of ['minutesBefore', 'minutesAfter']) f.elements[k].value = g.news[k];
  for (const k of ['enabled', 'includeMedium', 'closePositions', 'required']) f.elements[k].checked = !!g.news[k];
  f.elements.timeZone.value = g.timeZone;
  f.elements.tgEnabled.checked = g.telegram.enabled;
  f.elements.tgChat.value = g.telegram.chatId;
  f.elements.tgToken.placeholder = g.telegram.token ? `tersimpan (${g.telegram.token}) — kosong = tidak diubah` : '123456789:AA…';
  $('tgNote').textContent = g.telegram.fromEnv ? 'Telegram diatur dari environment server (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID).'
    : g.telegram.ready ? `Telegram siap${g.telegram.enabled ? ' dan aktif' : ' (centang "Kirim sinyal ke Telegram")'}.` : 'Buat bot di Telegram lewat @BotFather, kirim pesan apa saja ke bot kamu, lalu isi token + chat ID di sini.';
}

async function poll() {
  try { render(await api('/api/bot/status')); showErr(null); } catch (e) { showErr(e); }
}

$('tabs').addEventListener('click', (ev) => {
  const b = ev.target.closest('.mtab');
  if (!b) return;
  market = b.dataset.m;
  localStorage.setItem('botMarket', market);
  formDirty = false;
  if (last) render(last);
});

$('settings').addEventListener('input', () => { formDirty = true; $('saved').textContent = 'belum disimpan'; });
$('settings').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = ev.target, body = { market };
  for (const el of f.elements) {
    if (!el.name) continue;
    body[el.name] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value;
  }
  try {
    const r = await api('/api/bot/settings', body);
    formDirty = false;
    $('saved').textContent = `tersimpan ${hhmm(Date.now())}`;
    render({ ...last, ...r.status, local: last?.local, bridgePort: last?.bridgePort, token: last?.token });
  } catch (e) { showErr(e); }
});

$('globalForm').addEventListener('input', () => { globalDirty = true; $('gSaved').textContent = 'belum disimpan'; });
$('globalForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = ev.target.elements;
  const body = {
    news: { minutesBefore: Number(f.minutesBefore.value), minutesAfter: Number(f.minutesAfter.value), enabled: f.enabled.checked, includeMedium: f.includeMedium.checked, closePositions: f.closePositions.checked, required: f.required.checked },
    telegram: { enabled: f.tgEnabled.checked, chatId: f.tgChat.value.trim(), ...(f.tgToken.value.trim() ? { token: f.tgToken.value.trim() } : {}) },
    timeZone: f.timeZone.value.trim(),
  };
  try {
    await api('/api/bot/settings', body);
    globalDirty = false;
    f.tgToken.value = '';
    $('gSaved').textContent = `tersimpan ${hhmm(Date.now())}`;
    poll();
  } catch (e) { showErr(e); }
});
$('tgTest').addEventListener('click', async () => {
  $('gSaved').textContent = 'mengirim…';
  try { await api('/api/bot/telegram-test', {}); $('gSaved').textContent = '✓ pesan tes terkirim — cek Telegram'; } catch (e) { $('gSaved').textContent = ''; showErr(e); }
});

$('enabled').addEventListener('change', async (ev) => {
  const on = ev.target.checked;
  const acc = last?.markets?.[market]?.account;
  if (on && acc && acc.trade_mode !== 'demo' && !confirm('Akun ini BUKAN demo. Bot hanya akan buka posisi kalau kunci demo dibuka di server dan EA. Lanjut nyalakan?')) { ev.target.checked = false; return; }
  try { await api('/api/bot/settings', { market, enabled: on }); poll(); } catch (e) { showErr(e); ev.target.checked = !on; }
});
$('autoTrade').addEventListener('change', async (ev) => {
  try { await api('/api/bot/settings', { market, autoTrade: ev.target.checked }); poll(); } catch (e) { showErr(e); }
});

$('killBtn').addEventListener('click', async () => {
  if (!confirm(`Tutup SEMUA posisi bot ${market} dan batalkan semua pending order bot sekarang? Agent ${market} juga dimatikan.`)) return;
  try { await api('/api/bot/close-all', { market }); poll(); } catch (e) { showErr(e); }
});

$('refreshBtn').addEventListener('click', async (ev) => {
  ev.target.disabled = true;
  try { await api('/api/bot/analyze', { market }); await poll(); } catch (e) { showErr(e); }
  ev.target.disabled = false;
});

document.querySelectorAll('.copy').forEach(b => b.addEventListener('click', () => {
  navigator.clipboard?.writeText($(b.dataset.copy).textContent);
  b.textContent = 'tersalin'; setTimeout(() => { b.textContent = 'salin'; }, 1200);
}));

$('tokenForm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  token = $('tokenInput').value.trim();
  localStorage.setItem('botToken', token);
  poll();
});

$('jFilter').innerHTML += ['XAUUSD', 'BTCUSD'].map(x => `<option>${x}</option>`).join('');
notifState();
poll();
setInterval(poll, 2500);
