/* global document, window, localStorage, requestAnimationFrame, LightweightCharts, TradingView */
/* XAUUSD Analyzer — front end */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (v, d = 2) => (v == null || !Number.isFinite(+v) ? '—' : (+v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
const TZ = -new Date().getTimezoneOffset() * 60; // show chart times in local time

const store = {
  get(k, d) { try { const v = localStorage.getItem('xau.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('xau.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

const state = { data: null, tf: 'm30', dir: null, desktop: null, autoTimer: null, liveLoaded: false };

/* ---------------- boot ---------------- */
// static mode = served without our Node server (GitHub Pages): analysis runs in the browser
let staticMod = null;

async function boot() {
  let syms;
  try {
    const r = await fetch('/api/symbols');
    if (!r.ok || !(r.headers.get('content-type') || '').includes('json')) throw new Error('no api');
    syms = await r.json();
  } catch {
    state.static = true;
    staticMod = await import('./static.js');
    syms = staticMod.SYMBOLS;
    $('brandSub').textContent = 'SMC · Supply/Demand · FVG · Liquidity — candle Gate.io XAUT, disinkronkan ke harga broker TradingView';
  }
  const sel = $('symbol');
  sel.innerHTML = syms.map(s => `<option value="${esc(s.id)}">${esc(s.id)} · ${esc(s.name)}</option>`).join('');
  sel.value = store.get('symbol', syms[0].id);
  if (!sel.value) sel.value = syms[0].id;
  sel.addEventListener('change', () => { store.set('symbol', sel.value); state.liveLoaded = false; if (state.data) runAnalysis(); });

  $('balance').value = store.get('balance', 14);
  $('riskPct').value = store.get('riskPct', 5);
  for (const id of ['balance', 'riskPct']) $(id).addEventListener('input', () => { store.set(id, +$(id).value); renderCalc(); });

  $('analyze').addEventListener('click', runAnalysis);
  $('mtSync').addEventListener('click', syncToMT);
  $('mtReset').addEventListener('click', resetMT);
  $('mtPrice').addEventListener('keydown', (e) => { if (e.key === 'Enter') syncToMT(); });
  $('auto').checked = store.get('auto', false);
  $('auto').addEventListener('change', () => { store.set('auto', $('auto').checked); setupAuto(); });
  setupAuto();

  document.querySelectorAll('#chartTabs button').forEach(b => b.addEventListener('click', () => switchTf(b.dataset.tf)));
  document.querySelectorAll('#planTabs button').forEach(b => b.addEventListener('click', () => { state.dir = b.dataset.dir; renderPlan(); renderChart(); }));
  $('drawBtn').addEventListener('click', drawOnDesktop);
  $('clearBtn').addEventListener('click', clearDesktop);

  pollDesktop();
  state.deskTimer = setInterval(pollDesktop, 15000);
}

function setupAuto() {
  clearInterval(state.autoTimer);
  if ($('auto').checked) state.autoTimer = setInterval(() => { if (state.data) runAnalysis(); }, 5 * 60 * 1000);
}

async function pollDesktop() {
  try {
    const st = state.static ? { connected: false, online: true } : await fetch('/api/desktop/status').then(r => r.json());
    state.desktop = st;
    if (st.online) {
      // hosted copy: no TradingView Desktop here, hide its controls and stop polling
      $('desktop').classList.add('hidden');
      document.querySelector('.desk-actions')?.classList.add('hidden');
      $('deskMsg').textContent = state.static
        ? 'Versi GitHub Pages — candle XAUT disinkronkan ke harga broker. Fitur gambar ke TradingView Desktop tersedia saat web dijalankan di laptop.'
        : 'Versi online — fitur gambar ke TradingView Desktop tersedia saat web dijalankan di laptop.';
      clearInterval(state.deskTimer);
      return;
    }
    const pill = $('desktop');
    pill.className = 'pill ' + (st.connected ? 'pill-on' : 'pill-off');
    $('desktopText').textContent = st.connected ? `Desktop: ${st.symbol} · ${st.resolution}` : 'Desktop: tidak terhubung';
    pill.title = st.connected ? 'TradingView Desktop terhubung lewat CDP (port 9222)' : (st.reason || '');
    // follow the broker feed of the desktop chart if it is an XAUUSD symbol we don't list yet
    if (st.connected && /XAU|GOLD/i.test(st.symbol || '')) {
      const sel = $('symbol');
      const sym = String(st.symbol).toUpperCase();
      if (/^[A-Z0-9_]+:[A-Z0-9_.!]+$/.test(sym)) {
        if (![...sel.options].some(o => o.value === sym)) {
          sel.insertAdjacentHTML('afterbegin', `<option value="${esc(sym)}">${esc(sym)} · chart Desktop</option>`);
        }
        // before the first analysis, follow the desktop chart so prices and drawings line up
        if (!state.data && !state.followedDesktop) { sel.value = sym; state.followedDesktop = true; }
      }
    }
    $('drawBtn').disabled = !st.connected || !state.data;
  } catch { /* server restarting */ }
}

/* ---------------- MetaTrader sync ---------------- */
const offsetOf = (sym) => Number(store.get('offset.' + sym, 0)) || 0;

async function syncToMT() {
  const mt = Number($('mtPrice').value);
  if (!state.data) { $('syncInfo').textContent = 'Klik Analisa Market dulu, lalu masukkan harga MetaTrader.'; return; }
  if (!Number.isFinite(mt) || mt <= 0) { $('syncInfo').textContent = 'Masukkan harga XAUUSD yang tampil di MetaTrader kamu sekarang.'; return; }
  const feedPrice = state.data.price - (state.data.offset || 0); // feed price before any MT correction
  const off = Math.round((mt - feedPrice) * 100) / 100;
  if (Math.abs(off) > 50) { $('syncInfo').textContent = `Selisih ${fmt(off)} terlalu besar — cek lagi harga MT-nya (XAUUSD, bukan pair lain).`; return; }
  store.set('offset.' + state.data.symbol, off);
  $('mtPrice').value = '';
  await runAnalysis();
}

async function resetMT() {
  if (!state.data) return;
  store.set('offset.' + state.data.symbol, 0);
  await runAnalysis();
}

function renderSyncInfo() {
  const d = state.data;
  const parts = [];
  if (d.sync) parts.push(`XAUT→${esc(d.symbol.split(':')[0])} <b>${d.sync.shift >= 0 ? '+' : ''}${fmt(d.sync.shift)}</b>`);
  if (d.offset) parts.push(`koreksi MT <b>${d.offset >= 0 ? '+' : ''}${fmt(d.offset)}</b> (semua level ikut digeser)`);
  else parts.push('harga = feed broker; ketik harga MT lalu Sinkron kalau beda');
  $('syncInfo').innerHTML = parts.join(' · ');
}

/* ---------------- analysis ---------------- */
async function runAnalysis() {
  const btn = $('analyze');
  btn.disabled = true;
  btn.querySelector('span').textContent = 'MENGANALISA…';
  $('error').classList.add('hidden');
  if (!state.data) { $('empty').classList.add('hidden'); $('loading').classList.remove('hidden'); }
  try {
    const symbol = $('symbol').value;
    let data;
    if (state.static) {
      data = await staticMod.analyzeNow(symbol, offsetOf(symbol));
    } else {
      const res = await fetch('/api/analyze?symbol=' + encodeURIComponent(symbol) + '&offset=' + offsetOf(symbol));
      data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Gagal analisa');
    }
    state.data = data;
    if (!state.dir || !data.plans[state.dir]) state.dir = data.plans.primary;
    render();
  } catch (e) {
    $('error').textContent = 'Analisa gagal: ' + e.message;
    $('error').classList.remove('hidden');
    if (!state.data) $('empty').classList.remove('hidden');
  } finally {
    $('loading').classList.add('hidden');
    btn.disabled = false;
    btn.querySelector('span').textContent = 'ANALISA MARKET';
    $('drawBtn').disabled = !state.desktop?.connected || !state.data;
  }
}

function render() {
  $('result').classList.remove('hidden');
  renderHero();
  renderSyncInfo();
  renderPlaybook();
  renderPlan();
  renderNarrative();
  renderMtf();
  renderLevels();
  renderChart();
  const d = state.data;
  $('source').textContent = `Sumber: ${d.source.feed}; rating: ${d.source.ratings}. Proses ${d.tookMs} ms.`;
}

function trendClass(t) { return /^NAIK|UPTREND|BREAKOUT NAIK/.test(t) ? 'up' : /^TURUN|DOWNTREND|BREAKOUT TURUN/.test(t) ? 'down' : /CHOPPY/.test(t) ? 'chop' : 'side'; }

const REGIME_NAMES = { TREND_STRONG: 'Trend kuat', TREND: 'Trend biasa', RANGE: 'Range jelas', BREAKOUT: 'Breakout', CHOP: 'Choppy' };
const btCache = {};

function renderPlaybook() {
  const g = state.data.regime;
  $('pbName').textContent = g.playbook.name;
  $('pbSum').textContent = g.playbook.summary;
  $('pbWhy').textContent = 'Alasan: ' + g.why.join(' · ') + ` · TP1 minimal 1:${g.playbook.tp1Min} untuk setup searah`;
  const p = state.data.plans[state.data.plans.primary];
  $('pbManage').innerHTML = (p?.manage || []).map(m => `<li>${esc(m)}</li>`).join('');
  loadBacktest();
}

async function loadBacktest() {
  const sym = state.data.symbol;
  const el = $('pbBt');
  try {
    if (!btCache[sym]) {
      el.textContent = 'Menghitung backtest di data TradingView (±10 detik)…';
      btCache[sym] = state.static
        ? staticMod.backtest(sym)
        : fetch('/api/backtest?symbol=' + encodeURIComponent(sym)).then(async r => { const j = await r.json(); if (!r.ok) throw new Error(j.error); return j; });
    }
    const bt = await btCache[sym];
    if (state.data?.symbol !== sym) return;
    const cur = state.data.regime.type;
    const fr = (s) => !s || !s.n ? '<span class="muted">0 trade</span>'
      : `<span class="mono">${s.n} trade · win ${Math.round(s.win * 100)}% · <b class="${s.avg >= 0 ? 'pos' : 'neg'}">${s.avg >= 0 ? '+' : ''}${s.avg.toFixed(2)}R</b>/trade</span>`;
    const rows = Object.keys(REGIME_NAMES).map(k => {
      const r = bt.byRegime[k];
      const text = k === 'CHOP' ? '<span class="mono muted">tidak trade (stand aside)</span>' : fr(r.adaptive);
      return `<div class="bt-row ${k === cur ? 'cur' : ''}"><span>${REGIME_NAMES[k]}</span>${text}</div>`;
    }).join('');
    const c = bt.byRegime[cur];
    let note = '';
    if (cur === 'CHOP') note = 'Di kondisi choppy semua cara entry rugi di backtest — makanya analyzer menyarankan tunggu.';
    else if (c?.in?.n && c?.out?.n) {
      const both = c.in.avg > 0 && c.out.avg > 0;
      note = `${REGIME_NAMES[cur]}: in-sample ${c.in.avg >= 0 ? '+' : ''}${c.in.avg.toFixed(2)}R, out-of-sample ${c.out.avg >= 0 ? '+' : ''}${c.out.avg.toFixed(2)}R per trade — ${both ? 'konsisten positif.' : 'edge belum konsisten, pakai lot kecil.'}`;
    } else note = `${REGIME_NAMES[cur]}: sampel backtest terlalu sedikit — anggap edge belum terbukti, lot kecil.`;
    el.innerHTML = `${rows}<div class="bt-row"><span><b>Semua</b></span>${fr(bt.all)}</div>
      <div class="bt-note ${c?.adaptive?.avg > 0 ? '' : 'muted'}">${esc(note)}</div>
      <div class="bt-note muted">Periode ${Math.round((bt.to - bt.from) / (30 * 86400))} bulan: ${new Date(bt.from * 1000).toLocaleDateString('id-ID')} – ${new Date(bt.to * 1000).toLocaleDateString('id-ID')}, data ${esc(bt.symbol)}, simulasi M30 + spread 0.3. Hasil masa lalu bukan jaminan.</div>`;
  } catch (e) {
    delete btCache[sym];
    el.textContent = 'Backtest gagal: ' + e.message;
  }
}

function renderHero() {
  const d = state.data;
  $('symLabel').textContent = d.symbol + (d.source.description ? ' · ' + d.source.description : '');
  $('price').textContent = fmt(d.price);
  $('updated').textContent = 'Update ' + new Date(d.generatedAt).toLocaleTimeString('id-ID') + ' · candle terakhir ' + new Date(d.lastBarTime * 1000).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
  const tEl = $('trend');
  tEl.textContent = d.regime.label;
  tEl.className = 'trend ' + trendClass(d.regime.label);
  const sc = (t) => `${t.score > 0 ? '+' : ''}${t.score}`;
  $('trendSub').textContent = `Skor struktur H4 ${sc(d.timeframes.h4)} (×2) + M30 ${sc(d.timeframes.m30)} · ADX H4 ${fmt(d.regime.adx, 1)} · volatilitas ${d.regime.volatility.toLowerCase()} · D1 ${d.timeframes.d1.verdict}`;
  const pct = Math.max(0, Math.min(100, d.dealing.pct));
  $('pdMark').style.left = pct + '%';
  $('pdLow').textContent = fmt(d.dealing.low);
  $('pdHigh').textContent = fmt(d.dealing.high);
  $('pdZone').textContent = `${d.dealing.zone} ${pct}%`;

  const names = { '5': 'M5', '30': 'M30', '240': 'H4', '1D': 'D1' };
  $('ratings').innerHTML = !d.ratings ? '<div class="muted small">Rating TradingView tidak tersedia</div>' : Object.keys(names).map(k => {
    const r = d.ratings[k] || {};
    const v = r.all ?? 0;
    const cls = v > 0.1 ? 'buy-c' : v < -0.1 ? 'sell-c' : 'neu-c';
    const left = v >= 0 ? 50 : 50 + v * 50, width = Math.abs(v) * 50;
    const col = v > 0.1 ? 'var(--green)' : v < -0.1 ? 'var(--red)' : 'var(--muted)';
    return `<div class="rating"><div class="tf">TV ${names[k]}</div><div class="val ${cls}">${esc(r.label || '—')}</div>
      <div class="meter"><i style="left:${left}%;width:${width}%;background:${col}"></i></div></div>`;
  }).join('');
}

function renderPlan() {
  const d = state.data;
  document.querySelectorAll('#planTabs button').forEach(b => {
    b.classList.toggle('active', b.dataset.dir === state.dir);
    b.classList.toggle('primary', b.dataset.dir === d.plans.primary);
    b.disabled = !d.plans[b.dataset.dir];
  });
  const p = d.plans[state.dir];
  const gb = $('gradeBadge');
  if (!p) { $('plan').innerHTML = '<p class="muted">Tidak ada zona valid untuk arah ini.</p>'; gb.textContent = '—'; gb.className = 'grade'; renderCalc(); return; }
  gb.textContent = `Grade ${p.grade} · ${p.score}/8`;
  gb.className = 'grade grade-' + p.grade;
  const isBuy = p.dir === 'buy';
  const tags = (d.plans.primary === p.dir ? '<span class="tag tag-main">RENCANA UTAMA</span>' : '') + (p.role === 'counter' ? '<span class="tag tag-ct">COUNTER-TREND</span>' : '') + (!p.viable ? '<span class="tag tag-ct">JANGAN ENTRY</span>' : '');
  const entryMode = p.entryMode === 'confirm'
    ? `<div class="entry-mode">Entry konfirmasi: tunggu harga sweep batas range lalu candle M5/M30 close kembali ke dalam, entry di close itu. SL di luar wick sweep. Level entry di bawah hanya acuan.</div>`
    : '';
  const tpRows = p.tps.map(t => `<span class="k">${esc(t.label)}</span><span class="n">${esc(t.reason)}</span>
      <span class="v ${t.kind === 'extended' ? 'ext' : 'tp'}">${fmt(t.price)} <small class="muted">1:${t.rr}</small></span>`).join('');
  $('plan').innerHTML = `
    <div style="margin-bottom:8px">${tags}</div>
    <div class="status ${p.status}">${esc(p.statusText)}</div>
    ${entryMode}
    <div class="zone-box ${isBuy ? 'demand' : 'supply'}">
      <div><b>${isBuy ? 'Demand' : 'Supply'} ${esc(p.zone.tf)}</b> <span class="zr">${fmt(p.zone.low)} – ${fmt(p.zone.high)}</span> <span class="muted small">(${fmt(p.zone.width)} poin)</span></div>
      <div class="zc">${esc(p.zone.cause)} · disentuh ${p.zone.touches}x${p.zone.conf.length ? ' · ' + esc(p.zone.conf.join(' · ')) : ''}</div>
      ${p.backup ? `<div class="zc">Backup: ${esc(p.backup.tf)} ${fmt(p.backup.low)} – ${fmt(p.backup.high)} (${esc(p.backup.cause)})</div>` : ''}
    </div>
    <div class="kv">
      <span class="k">Entry (limit)</span><span class="n">${p.zone.width > 8 ? 'dalam zona' : ''}</span><span class="v entry">${fmt(p.entry)}</span>
      <span class="k">Stop loss</span><span class="n">buffer ${fmt(p.buffer)}${p.narrow ? ' · zona sempit' : ''}</span><span class="v sl">${fmt(p.sl)}</span>
      <span class="k">Risk</span><span class="n"></span><span class="v">${fmt(p.risk)} poin</span>
      <div class="sep"></div>
      ${tpRows}
    </div>
    ${p.scaleIn ? `<div class="small muted" style="margin-bottom:4px">Scale-in (total risk tetap sama):</div><div class="scale">${p.scaleIn.map(s => `<span>${s.pct}% @ ${fmt(s.price)}</span>`).join('')}</div>` : ''}
    ${p.warnings.length ? `<ul class="warn">${p.warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
    ${p.manage?.length ? `<div class="small muted" style="margin-bottom:4px">Kelola posisi:</div><ul class="manage">${p.manage.map(m => `<li>${esc(m)}</li>`).join('')}</ul>` : ''}
    <ul class="check">${p.checklist.map(c => `<li class="${c.ok ? 'ok' : ''}">${esc(c.text)}</li>`).join('')}</ul>`;
  renderCalc();
}

function renderCalc() {
  const d = state.data;
  const p = d?.plans?.[state.dir];
  const out = $('calcOut');
  if (!p) { out.innerHTML = ''; return; }
  const bal = Math.max(0, +$('balance').value || 0);
  const pct = Math.max(0, +$('riskPct').value || 0);
  const riskUsd = (bal * pct) / 100;
  const perLot = p.risk * 100; // XAUUSD: 1 lot = 100 oz → $100 per $1 move
  const raw = riskUsd / perLot;
  const lot = Math.floor(raw * 100 + 1e-9) / 100;
  const minRisk = p.risk * 1; // 0.01 lot = $1 per $1 move
  const tp1 = p.tps.find(t => t.label === 'TP1') || p.tps[0];
  if (lot < 0.01) {
    out.innerHTML = `Risk ${pct}% = <b>$${fmt(riskUsd)}</b>, tapi lot minimum 0.01 dengan SL ${fmt(p.risk)} poin = <b>$${fmt(minRisk)}</b>
      (<span class="bad">${fmt((minRisk / Math.max(bal, 1e-9)) * 100, 1)}% modal</span>). <span class="bad">Modal terlalu kecil untuk SL ini — tunggu zona lebih sempit / entry M5 lebih presisi, atau skip.</span>`;
  } else {
    const real = lot * perLot;
    const prof = tp1 ? lot * Math.abs(tp1.price - p.entry) * 100 : 0;
    out.innerHTML = `Lot <b>${lot.toFixed(2)}</b> · risk <b>$${fmt(real)}</b> (${fmt((real / bal) * 100, 1)}%) · profit di TP1 ≈ <b>$${fmt(prof)}</b>`;
  }
}

function renderNarrative() {
  $('narrative').innerHTML = state.data.narrative.map(l => `<li>${esc(l)}</li>`).join('');
}

function renderMtf() {
  const d = state.data;
  const names = { d1: '1D', h4: '240', m30: '30', m5: '5' };
  const rows = ['d1', 'h4', 'm30', 'm5'].map(k => {
    const t = d.timeframes[k];
    const r = d.ratings?.[names[k]];
    const ev = t.lastEvent ? `<span class="${t.lastEvent.dir === 'bull' ? 'buy-c' : 'sell-c'}">${t.lastEvent.type} ${t.lastEvent.dir === 'bull' ? '↑' : '↓'}</span> <span class="muted">${fmt(t.lastEvent.level)}</span>` : '—';
    const emaAlign = t.ema50 && t.ema200 ? (t.ema50 > t.ema200 ? '<span class="buy-c">50 &gt; 200</span>' : '<span class="sell-c">50 &lt; 200</span>') : '—';
    return `<tr><td><b>${t.tf}</b></td><td class="${trendClass(t.verdict) === 'up' ? 'buy-c' : trendClass(t.verdict) === 'down' ? 'sell-c' : 'neu-c'}"><b>${t.verdict}</b> <span class="muted">${t.score > 0 ? '+' : ''}${t.score}</span></td>
      <td>${ev}</td><td class="num">${fmt(t.rsi, 1)}</td><td class="num">${fmt(t.adx, 1)}</td><td>${emaAlign}</td><td class="num">${fmt(t.atr)}</td>
      <td class="${r?.all > 0.1 ? 'buy-c' : r?.all < -0.1 ? 'sell-c' : 'neu-c'}">${esc(r?.label || '—')}</td></tr>`;
  }).join('');
  $('mtf').innerHTML = `<thead><tr><th>TF</th><th>Trend</th><th>Struktur</th><th>RSI</th><th>ADX</th><th>EMA</th><th>ATR</th><th>TV</th></tr></thead><tbody>${rows}</tbody>`;
}

function renderLevels() {
  const d = state.data;
  const lv = [...d.levels].sort((a, b) => b.price - a.price);
  let html = '';
  let placed = false;
  for (const l of lv) {
    if (!placed && l.price < d.price) { html += `<div class="lv now"><span>Harga sekarang</span><span class="p">${fmt(d.price)}</span></div>`; placed = true; }
    html += `<div class="lv ${l.price > d.price ? 'above' : 'below'}"><span>${esc(l.name)}</span><span class="p">${fmt(l.price)}</span></div>`;
  }
  if (!placed) html += `<div class="lv now"><span>Harga sekarang</span><span class="p">${fmt(d.price)}</span></div>`;
  if (d.sweeps.length) {
    html += '<div class="lv-h">Liquidity sweep</div>' + d.sweeps.map(s => `<div class="lv"><span>${esc(s.name)} ${s.dir === 'bull' ? '→ bullish' : '→ bearish'}</span><span class="p">${fmt(s.price)}</span></div>`).join('');
  }
  $('levels').innerHTML = html;
}

/* ---------------- chart ---------------- */
let chart, candles, priceLines = [];

function ensureChart() {
  if (chart) return;
  const el = $('chart');
  chart = LightweightCharts.createChart(el, {
    autoSize: true,
    layout: { background: { color: '#11151b' }, textColor: '#8b95a4', fontFamily: 'JetBrains Mono, monospace', fontSize: 11 },
    grid: { vertLines: { color: 'rgba(34,42,53,.5)' }, horzLines: { color: 'rgba(34,42,53,.5)' } },
    rightPriceScale: { borderColor: '#222a35' },
    timeScale: { borderColor: '#222a35', timeVisible: true, secondsVisible: false, rightOffset: 12 },
    crosshair: { mode: 0 },
  });
  candles = chart.addCandlestickSeries({
    upColor: '#22c55e', downColor: '#ef4444', borderUpColor: '#22c55e', borderDownColor: '#ef4444', wickUpColor: '#22c55e', wickDownColor: '#ef4444',
    priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
  });
  requestAnimationFrame(drawOverlayLoop);
}

function switchTf(tf) {
  state.tf = tf;
  document.querySelectorAll('#chartTabs button').forEach(b => b.classList.toggle('active', b.dataset.tf === tf));
  const live = tf === 'live';
  $('tvlive').classList.toggle('hidden', !live);
  $('chart').classList.toggle('hidden', live);
  $('overlay').classList.toggle('hidden', live);
  if (live) loadLive(); else renderChart();
}

function loadLive() {
  if (state.liveLoaded) return;
  state.liveLoaded = true;
  // the widget shows the broker feed the analysis is synced to
  const sym = $('symbol').value;
  $('tvlive').innerHTML = '';
  const make = () => new TradingView.widget({
    container_id: 'tvlive', autosize: true, symbol: sym, interval: '30', timezone: 'Asia/Jakarta', theme: 'dark', style: '1',
    locale: 'id', hide_side_toolbar: false, allow_symbol_change: true, withdateranges: true,
  });
  if (window.TradingView) return make();
  const s = document.createElement('script');
  s.src = 'https://s3.tradingview.com/tv.js';
  s.onload = make;
  s.onerror = () => { $('tvlive').innerHTML = '<p class="muted" style="padding:20px">Widget TradingView gagal dimuat (cek koneksi internet).</p>'; };
  document.head.appendChild(s);
}

function renderChart() {
  if (!state.data || state.tf === 'live') return;
  ensureChart();
  const d = state.data;
  const bars = d.chart.bars[state.tf] || [];
  candles.setData(bars.map(b => ({ time: b.time + TZ, open: b.open, high: b.high, low: b.low, close: b.close })));

  const ov = d.chart.overlays[state.tf];
  const t0 = bars[0]?.time ?? 0;
  const markers = ov.events.filter(e => e.time >= t0).map(e => ({
    time: e.time + TZ, position: e.dir === 'bull' ? 'belowBar' : 'aboveBar', color: e.dir === 'bull' ? '#22c55e' : '#ef4444',
    shape: e.dir === 'bull' ? 'arrowUp' : 'arrowDown', text: e.type,
  })).sort((a, b) => a.time - b.time);
  candles.setMarkers(markers);

  for (const pl of priceLines) candles.removePriceLine(pl);
  priceLines = [];
  const p = d.plans[state.dir];
  const line = (price, color, title, style = 0, width = 1) => priceLines.push(candles.createPriceLine({ price, color, lineWidth: width, lineStyle: style, axisLabelVisible: true, title }));
  if (p) {
    line(p.entry, '#60a5fa', 'Entry', 0, 2);
    line(p.sl, '#ef4444', 'SL', 2);
    for (const t of p.tps) line(t.price, t.kind === 'extended' ? '#94a3b8' : '#22c55e', t.label.split(' ')[0], t.kind === 'extended' ? 2 : 0);
  }
  for (const l of d.levels.filter(l => /PDH|PDL/.test(l.name))) line(l.price, 'rgba(148,163,184,.6)', l.name, 1);
  if (['RANGE', 'CHOP', 'BREAKOUT'].includes(d.regime.type)) {
    line(d.regime.range.high, 'rgba(233,185,73,.8)', 'Range H', 2);
    line(d.regime.range.low, 'rgba(233,185,73,.8)', 'Range L', 2);
    if (d.regime.type === 'RANGE') line(d.regime.range.mid, 'rgba(233,185,73,.45)', 'EQ', 1);
  }

  // frame the recent action
  const n = bars.length;
  if (n) chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, n - (state.tf === 'h4' ? 120 : 160)), to: n + 10 });
}

function drawOverlayLoop() {
  try { drawOverlay(); } catch { /* chart not ready */ }
  requestAnimationFrame(drawOverlayLoop);
}

function drawOverlay() {
  const cv = $('overlay');
  if (!state.data || state.tf === 'live' || !chart) return;
  const w = cv.clientWidth, h = cv.clientHeight, dpr = window.devicePixelRatio || 1;
  if (cv.width !== w * dpr || cv.height !== h * dpr) { cv.width = w * dpr; cv.height = h * dpr; }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const ts = chart.timeScale();
  const plotW = w - (chart.priceScale('right').width() || 60);
  const d = state.data;
  const ov = d.chart.overlays[state.tf];
  const x0 = (t) => { const x = ts.timeToCoordinate(t + TZ); return x == null ? 0 : x; };
  const y = (p) => candles.priceToCoordinate(p);
  const box = (t, top, bot, fill, stroke, label) => {
    const xa = Math.max(0, x0(t)), ya = y(top), yb = y(bot);
    if (ya == null || yb == null || xa > plotW) return;
    ctx.fillStyle = fill;
    ctx.fillRect(xa, ya, plotW - xa, yb - ya);
    if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = 1; ctx.strokeRect(xa + .5, ya + .5, plotW - xa - 1, yb - ya); }
    if (label) { ctx.fillStyle = stroke || '#ccc'; ctx.font = '10px JetBrains Mono, monospace'; ctx.fillText(label, xa + 4, ya + 11); }
  };
  const near = (lo, hi) => Math.min(Math.abs(lo - d.price), Math.abs(hi - d.price)) < d.timeframes.h4.atr * 2.5;
  for (const g of ov.fvgs) if (near(g.bottom, g.top)) box(g.time, g.top, g.bottom, 'rgba(245,158,11,.10)', null, null);
  for (const z of ov.zones.filter(z => near(z.low, z.high)).slice(-8)) {
    const dem = z.dir === 'demand';
    box(z.time, z.high, z.low, dem ? 'rgba(34,197,94,.10)' : 'rgba(239,68,68,.10)', dem ? 'rgba(34,197,94,.35)' : 'rgba(239,68,68,.35)', `${dem ? 'D' : 'S'} ${z.tf}${z.touches ? ' ×' + z.touches : ''}`);
  }
  // plan zones (from H4/M30) always shown, highlighted
  for (const k of ['buy', 'sell']) {
    const p = d.plans[k];
    if (!p) continue;
    const sel = k === state.dir;
    const dem = k === 'buy';
    box(p.zone.time, p.zone.high, p.zone.low, dem ? `rgba(34,197,94,${sel ? .22 : .12})` : `rgba(239,68,68,${sel ? .22 : .12})`, dem ? '#22c55e' : '#ef4444', `${dem ? 'DEMAND' : 'SUPPLY'} ${p.zone.tf} ${sel ? '◆ plan' : ''}`);
    if (p.backup && sel) box(p.backup.time, p.backup.high, p.backup.low, dem ? 'rgba(34,197,94,.07)' : 'rgba(239,68,68,.07)', dem ? 'rgba(34,197,94,.5)' : 'rgba(239,68,68,.5)', `backup ${p.backup.tf}`);
  }
}

/* ---------------- desktop ---------------- */
async function postJson(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || 'gagal');
  return j;
}

async function drawOnDesktop() {
  const msg = $('deskMsg');
  msg.textContent = 'Menggambar di TradingView Desktop…';
  $('drawBtn').disabled = true;
  try {
    const r = await postJson('/api/desktop/draw', { symbol: state.data.symbol, which: 'both' });
    let text = `✓ ${r.drawn} objek digambar di chart ${r.symbol}: ${r.names.join(', ')}.`;
    if (r.limitHit) text += ` Batas gambar TradingView tercapai — dilewati: ${r.skipped.join(', ')}. Hapus gambar lain di chart (atau upgrade paket) untuk peta lengkap.`;
    else if (r.skipped.length) text += ` Gagal: ${r.skipped.join(', ')}${r.lastError ? ' (' + r.lastError + ')' : ''}.`;
    msg.textContent = text;
    pollDesktop();
  } catch (e) { msg.textContent = 'Gagal: ' + e.message; }
  finally { $('drawBtn').disabled = !state.desktop?.connected; }
}

async function clearDesktop() {
  const msg = $('deskMsg');
  try { const r = await postJson('/api/desktop/clear'); msg.textContent = `Dihapus ${r.removed} objek buatan analyzer (gambar kamu sendiri tidak disentuh).`; }
  catch (e) { msg.textContent = 'Gagal: ' + e.message; }
}

boot();
