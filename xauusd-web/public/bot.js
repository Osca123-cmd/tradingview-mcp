// Dashboard for the auto-trading bot (lib/bot.js). Polls /api/bot/status every 2 s.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const n2 = (v) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toFixed(2));
const money = (v, cur = '') => (v == null ? '—' : `${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${cur ? ' ' + cur : ''}`);
const hhmm = (t) => new Date(t).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

let token = localStorage.getItem('botToken') || '';
let last = null;
let formDirty = false;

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

function render(s) {
  last = s;
  $('tokenGate').classList.add('hidden');
  const acc = s.account, sym = s.symbol;

  $('eaPill').className = `pill ${s.connected ? 'pill-on' : 'pill-off'}`;
  $('eaText').textContent = s.connected ? `EA terhubung · ${sym?.name || ''}` : (s.lastSync ? `EA terputus (${hhmm(s.lastSync)})` : 'EA belum terhubung');

  if (acc) {
    const mode = String(acc.trade_mode || '?');
    $('accMode').textContent = mode === 'demo' ? 'DEMO' : mode.toUpperCase();
    $('accMode').className = `acc-mode ${mode === 'demo' ? 'demo' : 'real'}`;
    $('accLine').textContent = `#${acc.login} · ${acc.server || ''} · 1:${acc.leverage || '?'}${acc.hedging === false ? ' · NETTING' : ''}`;
    $('accBal').textContent = `${money(acc.balance)} · ${money(acc.equity)} ${acc.currency || ''}`;
    $('accToday').textContent = `Hari ini (closed): ${money(s.today?.closed_profit)}`;
  }
  if (sym?.bid) {
    $('px').textContent = n2(sym.bid);
    $('spread').textContent = `ask ${n2(sym.ask)} · spread ${n2(sym.ask - sym.bid)}`;
  }

  if (!formDirty) fillSettings(s.settings, s);
  $('enabled').checked = s.settings.enabled;
  $('enabledText').textContent = s.settings.enabled ? 'ON' : 'OFF';
  $('botStatus').textContent = s.status || '';

  renderAi(s);
  renderLayers(s);

  $('log').innerHTML = s.logs.map(l => `<div class="${l.level}"><time>${hhmm(l.t)}</time>${esc(l.msg)}</div>`).join('') || '<span class="muted">Kosong</span>';
  $('history').innerHTML = s.history.length ? s.history.map(h => `<div class="hist-row"><span>${new Date(h.at).toLocaleString('id-ID', { dateStyle: 'short', timeStyle: 'short' })} · <b class="${h.dir === 'buy' ? 'buy-c' : 'sell-c'}">${h.dir.toUpperCase()}</b> ${esc(h.zone?.tf)} ${n2(h.zone?.low)}–${n2(h.zone?.high)} · grade ${esc(h.grade)}</span><span>${!h.filled ? 'tidak terisi' : h.tp1Hit ? 'TP1 ✓' : 'kena SL / ditutup'}</span></div>`).join('') : 'Belum ada';

  // EA setup panel
  const base = s.local ? `http://127.0.0.1${s.bridgePort && s.bridgePort !== 80 ? ':' + s.bridgePort : ''}` : location.origin;
  $('urlBase').textContent = base;
  $('bridgeUrl').textContent = `${base}/api/bridge/sync`;
  $('token').textContent = s.token || (token ? '(token yang kamu isi)' : '—');
  $('magicShow').textContent = s.settings.magic;
  $('realNote').textContent = s.allowRealEnv ? '' : '— terkunci: server harus dijalankan dengan BOT_ALLOW_REAL=1';
}

function renderAi(s) {
  const a = s.analysis;
  if (s.analysisError) { $('ai').innerHTML = `<div class="reason">Analisa gagal: ${esc(s.analysisError)}</div>`; return; }
  if (!a) { $('ai').innerHTML = `<span class="muted">${s.analyzing ? 'Menganalisa…' : 'Belum ada analisa — nyalakan bot atau klik Analisa ulang.'}</span>`; return; }
  const p = a.plan;
  const go = /Setup .* dikirim|Mengelola/.test(s.status);
  let h = `<div class="small muted">${esc(a.feed)} · geser ${a.offset >= 0 ? '+' : ''}${n2(a.offset)} ke harga broker · ${hhmm(a.at)}</div>`;
  h += `<div class="kv"><span class="k">Kondisi</span><span class="v">${esc(a.regime?.label)}</span><span class="n">${esc(a.regime?.playbook)}</span>`;
  h += `<span class="k">Trend</span><span class="v">${esc(a.trend)}</span><span class="n">vol ${esc(a.regime?.volatility)}</span></div>`;
  if (p) {
    h += `<div class="plan-head ${p.dir}">${p.dir.toUpperCase()} · grade ${esc(p.grade)} (${p.score}/8) · ${p.entryMode === 'confirm' ? 'tunggu konfirmasi' : 'limit'}</div>`;
    h += `<div class="kv"><span class="k">Zona ${esc(p.zone.tf)}</span><span class="v">${n2(p.zone.low)} – ${n2(p.zone.high)}</span><span class="n">${n2(p.zone.dist)} poin</span>`;
    h += `<span class="k">SL</span><span class="v sl">${n2(p.sl)}</span><span class="n"></span>`;
    for (const t of p.tps) h += `<span class="k">${esc(t.label)}</span><span class="v ${t.kind === 'extended' ? 'ext' : 'tp'}">${n2(t.price)}</span><span class="n">1:${esc(t.rr)}</span>`;
    h += '</div>';
  }
  h += `<div class="reason ${go ? 'go' : ''}">${esc(s.status)}</div>`;
  if (p?.warnings?.length) h += `<ul class="manage">${p.warnings.slice(0, 4).map(w => `<li>${esc(w)}</li>`).join('')}</ul>`;
  $('ai').innerHTML = h;
}

function renderLayers(s) {
  const rows = [
    ...s.positions.map(p => ({ ...p, live: true })),
    ...s.orders.map(o => ({ ...o, live: false })),
  ].sort((a, b) => (a.layer || 9) - (b.layer || 9));
  $('layers').innerHTML = rows.length ? rows.map(r => `<tr class="${r.live ? '' : 'pending'}">
    <td>L${r.layer ?? '?'}</td><td>${esc(r.type)}</td><td>${n2(r.volume)}</td><td>${n2(r.live ? r.price_open : r.price)}</td>
    <td>${n2(r.sl)}</td><td>${n2(r.tp)}</td><td class="${r.live ? (r.profit >= 0 ? 'pos' : 'neg') : ''}">${r.live ? money(r.profit) : 'pending'}</td></tr>`).join('')
    : '<tr><td colspan="7" class="muted">Belum ada</td></tr>';
  const st = s.setup;
  $('setupInfo').textContent = st
    ? `Setup ${st.id} ${st.dir.toUpperCase()} · SL ${n2(st.sl)} · TP1 ${n2(st.tp1)} · TP2 ${n2(st.finalTp)} · risiko maks ${money(st.riskUsd)} USD${st.tp1Hit ? ' · TP1 tercapai, sisa di break-even' : ''}`
    : (s.otherPositions ? `${s.otherPositions} posisi manual di simbol ini tidak disentuh bot.` : '');
}

function fillSettings(st) {
  const f = $('settings');
  for (const [k, v] of Object.entries(st)) {
    const el = f.elements[k];
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!v; else el.value = v;
  }
}

async function loadFeeds() {
  const list = await fetch('/api/symbols').then(r => r.json()).catch(() => []);
  $('feed').innerHTML = list.map(x => `<option value="${esc(x.id)}">${esc(x.name)} (${esc(x.id)})</option>`).join('');
}

async function poll() {
  try { render(await api('/api/bot/status')); showErr(null); } catch (e) { showErr(e); }
}

$('settings').addEventListener('input', () => { formDirty = true; $('saved').textContent = 'belum disimpan'; });
$('settings').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = ev.target, body = {};
  for (const el of f.elements) {
    if (!el.name || el.name === 'enabled') continue;
    body[el.name] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value;
  }
  try {
    const r = await api('/api/bot/settings', body);
    formDirty = false;
    fillSettings(r.settings);
    $('saved').textContent = `tersimpan ${hhmm(Date.now())}`;
    poll();
  } catch (e) { showErr(e); }
});

$('enabled').addEventListener('change', async (ev) => {
  const on = ev.target.checked;
  if (on && last?.account && last.account.trade_mode !== 'demo' && !confirm('Akun ini BUKAN demo. Bot hanya akan buka posisi kalau kunci demo dibuka di server dan EA. Lanjut nyalakan?')) { ev.target.checked = false; return; }
  try { await api('/api/bot/settings', { enabled: on }); poll(); } catch (e) { showErr(e); ev.target.checked = !on; }
});

$('killBtn').addEventListener('click', async () => {
  if (!confirm('Tutup SEMUA posisi bot dan batalkan semua pending order bot sekarang? Bot juga dimatikan.')) return;
  try { await api('/api/bot/close-all', {}); poll(); } catch (e) { showErr(e); }
});

$('refreshBtn').addEventListener('click', async (ev) => {
  ev.target.disabled = true;
  try { await api('/api/bot/analyze', {}); await poll(); } catch (e) { showErr(e); }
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

await loadFeeds();
poll();
setInterval(poll, 2000);
