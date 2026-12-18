// AI Strategy Lab dashboard. One newline-delimited JSON stream (/api/lab/stream) drives every panel.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (v, d = 1) => (v == null || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(d)}%`);
const num = (v, d = 2) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
const sign = (v) => (v > 0 ? 'pos' : v < 0 ? 'neg' : '');
const tShort = (sec) => new Date(sec * 1000).toLocaleString('id-ID', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
const hms = (ms) => new Date(ms).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const ASSET = { XAUUSD: { short: 'XAU', name: 'Emas (XAUUSD)', dec: 2 }, BTCUSDT: { short: 'BTC', name: 'Bitcoin (BTCUSDT)', dec: 2 } };
const REG = { TREND_UP: 'Trend naik', TREND_DOWN: 'Trend turun', RANGE: 'Range', HIGH_VOL: 'Volatil' };
const REG_COLOR = { TREND_UP: 'rgba(34,197,94,.10)', TREND_DOWN: 'rgba(239,68,68,.10)', RANGE: 'rgba(96,165,250,.08)', HIGH_VOL: 'rgba(245,158,11,.14)' };
const VOTE_ICON = { yes: '✓', no: '✗', abstain: '–' };

let token = localStorage.getItem('labToken') || '';
let S = null;                 // server snapshot, patched by stream events
let selStep = null, cardFilter = 'all', btSel = null, decSel = null, decPinned = null, tab = 'lab';
const prices = {};            // asset -> [[t,o,h,l,c]]

// ------------------------------------------------------------------ api + stream
// GitHub Pages build: no server, the whole lab runs in this tab (lib/lab/browser/local.js).
const STATIC = !!document.querySelector('meta[name="lab-static"]');
let localLab = null;
const local = async () => (localLab ||= await import('./lib/lab/browser/local.js'));

async function api(path, body) {
  if (STATIC) return (await local()).request(path, body);
  const res = await fetch(path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Lab-Token': token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { $('tokenGate').classList.remove('hidden'); throw new Error(data.error || 'Token salah'); }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
function showErr(e) { $('err').textContent = e ? (e.message || String(e)) : ''; $('err').classList.toggle('hidden', !e); if (e) setTimeout(() => showErr(null), 9000); }
function toast(msg, kind = '') { const d = document.createElement('div'); d.className = `toast ${kind}`; d.innerHTML = msg; $('toasts').prepend(d); setTimeout(() => d.remove(), 6000); }
const act = (fn) => async (...a) => { try { showErr(null); await fn(...a); } catch (e) { showErr(e); } };

let streamCtl = null, retry = 0;
async function connect() {
  if (STATIC) {
    try { (await local()).subscribe(onEvent); setPill('berjalan di browser', true); } catch (e) { showErr(e); setPill('gagal memuat', false); }
    return;
  }
  streamCtl?.abort();
  const ctl = streamCtl = new AbortController();
  setPill('menghubungkan…', false);
  try {
    const res = await fetch('/api/lab/stream', { headers: token ? { 'X-Lab-Token': token } : {}, signal: ctl.signal });
    if (res.status === 401) { $('tokenGate').classList.remove('hidden'); setPill('butuh token', false); return; }
    if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.error || `HTTP ${res.status}`); }
    $('tokenGate').classList.add('hidden');
    retry = 0;
    setPill('stream live', true);
    const reader = res.body.getReader(), dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let k;
      while ((k = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, k); buf = buf.slice(k + 1); if (line) { try { onEvent(JSON.parse(line)); } catch (e) { console.error(e); } } }
    }
  } catch (e) { if (ctl.signal.aborted) return; showErr(e); }
  setPill('terputus — menyambung ulang…', false);
  setTimeout(connect, Math.min(15000, 1000 * 2 ** retry++));
}
const setPill = (t, on) => { $('streamText').textContent = t; $('streamPill').className = `pill ${on ? 'pill-on' : 'pill-off'}`; };

// ------------------------------------------------------------------ events
const isMine = (mode) => S && ((S.mode === 'demo') === (mode === 'demo'));
function onEvent(e) {
  switch (e.type) {
    case 'snapshot':
      S = e.state;
      initPrices(true);
      renderAll();
      break;
    case 'run':
      if (!S.run || S.run.id !== e.run.id) S.run = { ...e.run, steps: {}, thoughts: [], context: null };
      else Object.assign(S.run, e.run);
      if (e.run.status === 'running') { $('thoughts').innerHTML = ''; }
      if (e.run.status !== 'running') refreshState();
      renderRun(); renderPipeline();
      break;
    case 'step':
      if (!S.run) return;
      S.run.steps[e.step] = { status: e.status, msg: e.msg, data: e.data ?? S.run.steps[e.step]?.data, progress: e.progress };
      renderPipeline();
      if (e.step === 'regime' || e.step === 'sentiment' || e.step === 'technical') renderTiles();
      break;
    case 'thought': if (S.run) { S.run.thoughts.push(e); addThought(e); } break;
    case 'strategies': S.strategies = e.strategies.filter(s => (S.mode === 'demo') === !!s.demo); renderStrategies(); break;
    case 'strategy': { if ((S.mode === 'demo') !== !!e.strategy.demo) return; const i = S.strategies.findIndex(s => s.id === e.strategy.id); if (i >= 0) S.strategies[i] = e.strategy; else S.strategies.push(e.strategy); renderStrategies(); break; }
    case 'deployment': {
      if (!isMine(e.deployment.mode)) return;
      const i = S.deployments.findIndex(d => d.id === e.deployment.id);
      if (i >= 0) S.deployments[i] = e.deployment; else S.deployments.push(e.deployment);
      scheduleLive();
      break;
    }
    case 'decision': if (isMine(e.decision.mode) && /OPEN|CLOSE|BLOCKED|ERROR/.test(e.decision.action)) flashDecision(e.decision); break;
    case 'trade': { const d = S.deployments.find(x => x.id === e.depId); if (d) toast(`${e.trade.pnl >= 0 ? '✅' : '❌'} <b>${ASSET[d.asset].short}</b> ditutup (${e.trade.reason}) ${num(e.trade.pnl)} · ${e.trade.R.toFixed(2)}R`, e.trade.pnl >= 0 ? 'good' : 'bad'); break; }
    case 'tick': {
      if ((e.mode === 'demo') !== (S.mode === 'demo')) return;
      const arr = prices[e.asset] ||= [];
      const b = e.bar, row = [b.time, b.open, b.high, b.low, b.close];
      if (arr.length && arr.at(-1)[0] === b.time) arr[arr.length - 1] = row; else arr.push(row);
      if (arr.length > 400) arr.splice(0, arr.length - 400);
      tickTile(e.asset);
      break;
    }
    case 'audit': S.audit = { ...S.audit, count: (S.audit?.count || 0) + 1 }; if (tab === 'audit') prependAudit(e.entry); break;
    case 'risk': S.risk = e.risk; renderKill(); if (tab === 'risk') renderRisk(); break;
    default: break;
  }
}
async function refreshState() { try { const s = await api('/api/lab/state'); S = s; initPrices(false); renderAll(); } catch (e) { showErr(e); } }
/** Price history for tiles and live charts: the demo simulator's bars, or the last real candles of the run. */
function initPrices(force) {
  for (const a of Object.keys(ASSET)) {
    const src = S.mode === 'demo' ? S.demoPrices?.[a] : S.run?.context?.[a]?.prices?.slice(-240);
    if (src && (force || !prices[a] || prices[a].length < src.length)) prices[a] = src.slice();
    else if (force) prices[a] = [];
  }
}

// ------------------------------------------------------------------ header / mode / kill
function renderAll() {
  renderHeader(); renderKill(); renderRun(); renderTiles(); renderPipeline(); renderThoughtsAll(); renderStrategies(); renderLive();
  if (tab === 'research') renderResearch(); if (tab === 'risk') renderRisk(); if (tab === 'audit') renderAudit();
}
function renderHeader() {
  document.querySelectorAll('#modes button').forEach(b => b.classList.toggle('on', b.dataset.mode === S.mode));
  const bar = $('modeBar');
  bar.className = `mode-bar ${S.mode}`;
  const keys = S.keys || {};
  const venue = (slot) => keys[slot]?.connected ? `<span class="chip ok">${esc(keys[slot].label)} ✓</span>` : `<span class="chip">${esc(keys[slot]?.label)} — belum</span>`;
  bar.innerHTML = S.mode === 'demo' ? '<b>Mode Demo</b> — pasar sintetis & uang virtual. Strategi teratas tiap aset langsung dijalankan supaya kamu bisa melihat seluruh alur. Tidak ada order ke broker.'
    : S.mode === 'paper' && S.static ? '<b>Mode Paper</b> — candle nyata 1 jam dari Gate.io (emas lewat XAUT/USDT, Bitcoin BTC/USDT), eksekusi simulator di browser ini dengan uang virtual. Strategi harus kamu setujui dulu. Pemantauan hanya berjalan selama tab ini terbuka.'
    : S.mode === 'paper' ? `<b>Mode Paper / Testnet</b> — data pasar nyata. Eksekusi: ${venue('binance_testnet')} ${venue('oanda_practice')} (tanpa kunci = simulator internal dengan harga nyata). Strategi harus kamu setujui dulu.`
      : `<b>Mode LIVE — uang nyata.</b> ${venue('binance_live')} ${venue('oanda_live')} ${S.liveGate?.ok ? '' : `· <span class="neg">${esc(S.liveGate.reasons.join(' · '))}</span>`}`;
}
function renderKill() {
  const k = S.risk?.kill;
  $('killBar').classList.toggle('hidden', !k);
  $('killBtn').classList.toggle('engaged', !!k);
  if (k) $('killText').textContent = `sejak ${hms(k.at)} oleh ${k.by} (${k.reason})`;
}

// ------------------------------------------------------------------ run + tiles
function renderRun() {
  const r = S.run, st = $('runStatus');
  st.className = `run-status ${r?.status || ''}`;
  st.textContent = !r ? 'Belum dijalankan' : r.status === 'running' ? 'Sedang berjalan…' : r.status === 'done' ? 'Selesai' : 'Gagal';
  const lr = S.lastRuns?.[S.mode];
  $('runMeta').textContent = r?.status === 'error' ? r.error : lr ? `${lr.candidates} kandidat · ${lr.recommended} direkomendasikan · ${hms(lr.at)}` : (S.mode === 'demo' ? 'Demo jalan otomatis' : 'Ambil data nyata & jalankan semua agen');
  $('runBtn').disabled = r?.status === 'running';
  $('runBtn').textContent = r?.status === 'running' ? '⏳ Agen bekerja…' : '▶ Jalankan Lab';
}
function tickTile(a) {
  const el = $(`tile-${a}`)?.querySelector('.asset-px'), arr = prices[a];
  if (!el || !arr?.length) return;
  const last = arr.at(-1)[4], prev = arr.at(-2)?.[4] ?? last;
  el.textContent = num(last, ASSET[a].dec);
  el.classList.remove('flash-up', 'flash-down'); void el.offsetWidth;
  el.classList.add(last >= prev ? 'flash-up' : 'flash-down');
  const c = $(`tile-${a}`).querySelector('canvas');
  if (c) sparkline(c, arr.slice(-120).map(x => x[4]), last >= arr[Math.max(0, arr.length - 120)][4] ? '#22c55e' : '#ef4444');
  scheduleLive();
}
function renderTiles() {
  for (const a of Object.keys(ASSET)) {
    const ctx = S.run?.context?.[a], steps = S.run?.steps || {};
    const reg = ctx?.regime || steps.regime?.data?.[a], sen = ctx?.sentiment || steps.sentiment?.data?.[a], tech = ctx?.technical || steps.technical?.data?.[a];
    const arr = prices[a] || [];
    const last = arr.at(-1)?.[4] ?? tech?.price;
    $(`tile-${a}`).innerHTML = `
      <div class="asset-head"><span class="asset-name">${ASSET[a].name}</span><span class="asset-px">${num(last, ASSET[a].dec)}</span></div>
      <canvas height="44"></canvas>
      <div class="chips">${reg ? `<span class="chip ${reg.regime}">🧭 ${esc(reg.label)}</span>` : '<span class="chip">🧭 rezim —</span>'}
        ${tech ? `<span class="chip">RSI ${num(tech.rsi, 0)}</span><span class="chip">ADX ${num(tech.adx, 0)}</span>` : ''}</div>
      <div class="small muted">📰 Sentimen: ${sen ? (sen.available ? `<b>${esc(sen.label)}</b> (${num(sen.score)}) · ${sen.n} headline` : 'tidak tersedia') : '—'}</div>
      <div class="gauge"><i style="left:${sen?.available ? ((sen.score + 1) / 2) * 100 : 50}%"></i></div>`;
    const c = $(`tile-${a}`).querySelector('canvas');
    if (arr.length > 2) sparkline(c, arr.slice(-120).map(x => x[4]), arr.at(-1)[4] >= arr[Math.max(0, arr.length - 120)][4] ? '#22c55e' : '#ef4444');
  }
  renderEquityTile();
}
function renderEquityTile() {
  $('eqMode').textContent = { demo: 'Demo', paper: 'Paper', live: 'LIVE' }[S.mode];
  const deps = S.deployments.filter(d => d.equity?.length);
  const latest = deps.sort((x, y) => (y.equity.at(-1)?.[0] || 0) - (x.equity.at(-1)?.[0] || 0))[0];
  const pnl = S.deployments.reduce((s, d) => s + (d.stats?.pnl || 0), 0);
  const trades = S.deployments.reduce((s, d) => s + (d.stats?.trades || 0), 0);
  $('eqTotal').innerHTML = latest ? `${num(latest.equity.at(-1)[1])} <span class="small ${sign(pnl)}">${pnl >= 0 ? '+' : ''}${num(pnl)}</span>` : '—';
  $('eqMeta').textContent = `${S.deployments.filter(d => d.status === 'running').length} strategi berjalan · ${trades} trade · ${S.deployments.filter(d => d.position).length} posisi terbuka`;
  if (latest) sparkline($('eqSpark'), latest.equity.map(x => x[1]), pnl >= 0 ? '#22c55e' : '#ef4444');
  else clearCanvas($('eqSpark'));
}

// ------------------------------------------------------------------ pipeline
function renderPipeline() {
  const steps = S.steps || [], run = S.run, agents = Object.fromEntries((S.agents || []).map(a => [a.id, a]));
  const depRunning = S.deployments.some(d => d.status === 'running');
  const anyApproved = S.strategies.some(s => ['approved', 'deployed'].includes(s.status));
  $('pipeline').innerHTML = steps.map(s => {
    let st = run?.steps?.[s.id]?.status || '', msg = run?.steps?.[s.id]?.msg || agents[s.agent]?.role || (s.agent === 'user' ? 'Kamu menyetujui / menolak' : '');
    if (s.id === 'approve' && run?.status === 'done') { st = anyApproved ? 'done' : 'waiting'; msg = anyApproved ? `${S.strategies.filter(x => ['approved', 'deployed'].includes(x.status)).length} strategi disetujui` : 'Menunggu persetujuan kamu'; }
    if (s.id === 'deploy' && run?.status === 'done') { st = S.deployments.length ? 'done' : ''; msg = S.deployments.length ? `${S.deployments.length} penerapan` : 'Belum ada'; }
    if (s.id === 'monitor' && run?.status === 'done') { st = depRunning ? 'progress' : ''; msg = depRunning ? 'Memantau tiap candle baru' : 'Tidak ada yang dipantau'; }
    const prog = run?.steps?.[s.id]?.progress;
    const icon = s.agent === 'user' ? '🧑' : agents[s.agent]?.icon || '•';
    return `<div class="pstep ${st} ${selStep === s.id ? 'sel' : ''}" data-step="${s.id}" title="${esc(agents[s.agent]?.name || 'Kamu')}">
      <div class="pnode">${icon}</div><div class="plabel">${esc(s.label)}</div><div class="pmsg">${esc(msg)}</div>
      ${st === 'progress' && prog != null && prog < 1 ? `<div class="pbar"><i style="width:${Math.round(prog * 100)}%"></i></div>` : ''}</div>`;
  }).join('');
  if (selStep) renderStepDetail();
}
function renderStepDetail() {
  const d = $('stepDetail');
  const step = S.run?.steps?.[selStep];
  const s = (S.steps || []).find(x => x.id === selStep);
  const agent = (S.agents || []).find(a => a.id === s?.agent);
  const thoughts = (S.run?.thoughts || []).filter(t => t.agent === s?.agent).slice(-12);
  d.classList.remove('hidden');
  let body = '';
  const data = step?.data;
  if (selStep === 'ingest' && data) body = kv(Object.entries(data).flatMap(([a, q]) => [[`${ASSET[a].short} candle`, q.bars], [`${ASSET[a].short} rentang`, `${Math.round(q.days)} hari`], [`${ASSET[a].short} candle rusak`, q.bad], [`${ASSET[a].short} celah`, q.gaps]]));
  else if (selStep === 'technical' && data) body = kv(Object.entries(data).flatMap(([a, t]) => [[`${ASSET[a].short} RSI14`, num(t.rsi, 1)], [`${ASSET[a].short} ADX14`, num(t.adx, 1)], [`${ASSET[a].short} ATR14`, num(t.atr)], [`${ASSET[a].short} EMA50/200`, `${num(t.ema50)} / ${num(t.ema200)}`], [`${ASSET[a].short} MACD hist`, num(t.macdHist, 3)], [`${ASSET[a].short} BB persentil`, pct(t.bwRank, 0)]]));
  else if (selStep === 'regime' && data) body = kv(Object.entries(data).flatMap(([a, r]) => [[`${ASSET[a].short} rezim`, r.label], ...Object.entries(r.mix).map(([k, v]) => [`${ASSET[a].short} ${REG[k]}`, pct(v, 0)])]));
  else if (selStep === 'sentiment' && data) body = Object.entries(data).map(([a, s]) => `<div><b>${ASSET[a].short}</b>: ${s.available ? `${esc(s.label)} (${num(s.score)})` : 'tidak tersedia'}<ul class="checks">${(s.items || []).map(it => `<li class="${it.score >= 0 ? 'p' : 'f'}">${esc(it.title)} <small>${esc(it.source || '')} · ${num(it.score)}</small></li>`).join('')}</ul></div>`).join('');
  else if (selStep === 'research' && data) body = kv([['Makalah', data.papers], ['Temuan diekstrak', data.insights]]) + '<p class="small muted">Lihat tab 📚 Peta Riset.</p>';
  else if (step?.msg) body = `<div>${esc(step.msg)}</div>`;
  d.innerHTML = `<div class="card-head"><div><b>${agent?.icon || '🧑'} ${esc(agent?.name || 'Kamu')}</b> <span class="muted small">— ${esc(agent?.role || 'Persetujuan manusia sebelum penerapan')}</span></div><button class="btn-ghost subtle" id="closeStep">tutup</button></div>
    ${body}${thoughts.length ? `<div class="sect" style="margin-top:8px">Catatan agen</div><pre class="mono small">${thoughts.map(t => esc(t.msg)).join('\n')}</pre>` : ''}`;
  $('closeStep').onclick = () => { selStep = null; d.classList.add('hidden'); renderPipeline(); };
}
const kv = (rows) => `<div class="kv">${rows.map(([k, v]) => `<div><span>${esc(k)}</span><b class="mono">${esc(v)}</b></div>`).join('')}</div>`;

// ------------------------------------------------------------------ thoughts
function agentIcon(id) { return (S.agents || []).find(a => a.id === id)?.icon || '•'; }
function addThought(e) {
  const box = $('thoughts');
  const d = document.createElement('div');
  d.innerHTML = `<time>${hms(e.ts)}</time><span class="ag">${agentIcon(e.agent)}</span>${esc(e.msg)}`;
  box.appendChild(d);
  while (box.children.length > 400) box.firstChild.remove();
  if ($('autoscroll').checked) box.scrollTop = box.scrollHeight;
}
function renderThoughtsAll() {
  $('thoughts').innerHTML = '';
  const t = S.run?.thoughts || [];
  if (!t.length) $('thoughts').innerHTML = `<div class="muted">${S.mode === 'demo' ? 'Lab demo akan berjalan otomatis…' : 'Klik ▶ Jalankan Lab untuk memulai.'}</div>`;
  else t.forEach(addThought);
}

// ------------------------------------------------------------------ votes + cards
const sortStrats = (list) => list.slice().sort((a, b) => (a.asset === b.asset ? a.rank - b.rank : a.asset.localeCompare(b.asset)));
function renderStrategies() {
  renderVotes(); renderCards(); renderBtSelect(); renderPipeline();
}
function renderVotes() {
  const voters = (S.agents || []).filter(a => a.weight > 0);
  const list = sortStrats(S.strategies);
  if (!list.length) { $('votes').innerHTML = '<tr><td class="muted">Belum ada finalis.</td></tr>'; return; }
  $('votes').innerHTML = `<thead><tr><th class="l">Strategi</th>${voters.map(a => `<th title="${esc(a.name)}: ${esc(a.role)}">${a.icon}</th>`).join('')}<th class="l">Konsensus</th></tr></thead><tbody>${
    list.map((s, r) => `<tr><td class="l"><b>${ASSET[s.asset].short}</b> #${s.rank} ${esc(s.familyName.split(' (')[0])}</td>${voters.map((a, k) => {
      const v = s.votes[a.id];
      return `<td><span class="vc ${v.vote}" style="animation-delay:${(r * voters.length + k) * 25}ms" title="${esc(a.name)} (${v.vote}, keyakinan ${Math.round(v.conf * 100)}%): ${esc(v.reason)}">${VOTE_ICON[v.vote]}</span></td>`;
    }).join('')}<td class="l"><div class="cons"><div class="bar"><i style="width:${Math.round(s.consensus * 100)}%"></i></div><span class="mono">${Math.round(s.consensus * 100)}%</span>${statusBadge(s)}</div></td></tr>`).join('')}</tbody>`;
}
function statusBadge(s) {
  if (s.status === 'deployed') return '<span class="badge deployed">BERJALAN</span>';
  if (s.status === 'approved') return '<span class="badge approved">DISETUJUI</span>';
  if (s.status === 'rejected') return '<span class="badge rejected">DITOLAK</span>';
  if (s.vetoed) return '<span class="badge veto">VETO RISIKO</span>';
  return s.recommended ? '<span class="badge rec">DIREKOMENDASIKAN</span>' : '<span class="badge norec">TIDAK DIREKOM.</span>';
}
function renderCards() {
  let list = sortStrats(S.strategies);
  if (cardFilter === 'rec') list = list.filter(s => s.recommended);
  else if (cardFilter !== 'all') list = list.filter(s => s.asset === cardFilter);
  if (!list.length) { $('cards').innerHTML = `<div class="empty-note">${S.run?.status === 'running' ? 'Agen sedang membuat & menguji strategi…' : 'Belum ada strategi. Klik ▶ Jalankan Lab.'}</div>`; return; }
  const voters = (S.agents || []).filter(a => a.weight > 0);
  $('cards').innerHTML = list.map(s => {
    const m = s.metrics, br = s.byRegime, ext = m.years < 1;
    const deployed = S.deployments.find(d => d.strategyId === s.id && d.status !== 'stopped');
    const realActions = !s.demo && (s.status === 'approved' || s.status === 'deployed');
    return `<article class="scard ${s.recommended ? 'rec' : ''} ${s.status === 'deployed' ? 'deployed' : ''}">
      <div class="scard-head"><div><div class="scard-title">${esc(s.familyName)}</div><div class="scard-sub">${ASSET[s.asset].name} · H1 · filter rezim: ${esc(s.regimeFilter)} · skor ${s.score}</div></div><div class="rank">#${s.rank}</div></div>
      <div class="chips">${statusBadge(s)}<span class="chip">risiko <b class="risk-${s.riskLevel}">${s.riskLevel}</b></span><span class="chip">ketahanan ${s.robustness}/100</span>${s.demo ? '<span class="chip">data sintetis</span>' : ''}</div>
      <div class="metrics">
        <div class="metric" title="Return tahunan (CAGR) dari backtest${ext ? ' — diekstrapolasi dari < 1 tahun data' : ''}"><span>Est. return/thn${ext ? '*' : ''}</span><b class="${sign(m.cagr)}">${pct(m.cagr, 0)}</b></div>
        <div class="metric" title="Return total selama periode backtest"><span>Return total</span><b class="${sign(m.totalReturn)}">${pct(m.totalReturn)}</b></div>
        <div class="metric"><span>Max drawdown</span><b class="neg">${pct(m.maxDD)}</b></div>
        <div class="metric"><span>Sharpe</span><b class="${sign(m.sharpe)}">${num(m.sharpe)}</b></div>
        <div class="metric"><span>Win rate</span><b>${pct(m.winRate, 0)}</b></div>
        <div class="metric"><span>Profit factor</span><b class="${m.profitFactor >= 1 ? 'pos' : 'neg'}">${num(Math.min(m.profitFactor, 99))}</b></div>
        <div class="metric"><span>Trade</span><b>${m.trades}</b></div>
        <div class="metric" title="Out-of-sample: 30% data terakhir"><span>OOS return</span><b class="${sign(s.oos.totalReturn)}">${pct(s.oos.totalReturn)}</b></div>
      </div>
      <div class="regimes-row">Rezim terbaik ${br.best ? `<span class="chip ${br.best}">${REG[br.best]} ${num(br.stats[br.best].avgR)}R</span>` : '<span class="chip">—</span>'} terburuk ${br.worst ? `<span class="chip ${br.worst}">${REG[br.worst]} ${num(br.stats[br.worst].avgR)}R</span>` : '<span class="chip">—</span>'}</div>
      <canvas class="scurve" data-id="${s.id}" height="60"></canvas>
      <div><div class="sect">Kenapa strategi ini mungkin berhasil</div><ul class="why">${s.explanation.why.map(w => `<li>${esc(w)}</li>`).join('')}</ul></div>
      <div><div class="sect">Risiko & kapan gagal</div><ul class="why risks">${s.explanation.risks.map(w => `<li>${esc(w)}</li>`).join('')}</ul></div>
      <div class="params">${esc(s.paramText)}</div>
      <div class="mini-votes">${voters.map(a => `<span class="vc ${s.votes[a.id].vote}" title="${esc(a.name)}: ${esc(s.votes[a.id].reason)}">${a.icon}</span>`).join('')}<span class="small muted" style="margin-left:6px">${s.yesCount}/${voters.length} setuju · ${Math.round(s.consensus * 100)}%</span></div>
      <div class="actions">
        <button class="btn-ghost" data-act="bt" data-id="${s.id}">🔬 Backtest</button>
        ${s.status === 'proposed' || s.status === 'rejected' ? `<button class="btn-gold" data-act="approve" data-id="${s.id}">✓ Setujui</button>` : ''}
        ${s.status === 'proposed' ? `<button class="btn-ghost" data-act="reject" data-id="${s.id}">✗ Tolak</button>` : ''}
        ${s.demo && s.status === 'approved' ? `<button class="btn-gold" data-act="deploy" data-mode="demo" data-id="${s.id}">▶ Jalankan di Demo</button>` : ''}
        ${realActions && !S.deployments.some(d => d.strategyId === s.id && d.mode === 'paper' && d.status !== 'stopped') ? `<button class="btn-gold" data-act="deploy" data-mode="paper" data-id="${s.id}">▶ Paper / Testnet</button>` : ''}
        ${realActions && !S.static && !S.deployments.some(d => d.strategyId === s.id && d.mode === 'live' && d.status !== 'stopped') ? `<button class="btn-ghost" data-act="deploy" data-mode="live" data-id="${s.id}" ${S.liveGate?.ok ? '' : `title="${esc(S.liveGate?.reasons?.join('; '))}"`}>⚠ Live</button>` : ''}
        ${deployed ? `<button class="btn-ghost" data-act="stop" data-id="${deployed.id}">■ Hentikan</button>` : ''}
      </div>
    </article>`;
  }).join('');
  document.querySelectorAll('.scurve').forEach(c => { const s = S.strategies.find(x => x.id === c.dataset.id); if (s) equityChart(c, s.curve, { mini: true }); });
}

// ------------------------------------------------------------------ backtest tab
function renderBtSelect() {
  const list = sortStrats(S.strategies);
  if (!btSel || !list.some(s => s.id === btSel)) btSel = list[0]?.id || null;
  $('btSelect').innerHTML = list.map(s => `<option value="${s.id}" ${s.id === btSel ? 'selected' : ''}>${ASSET[s.asset].short} #${s.rank} ${esc(s.familyName)} (${pct(s.metrics.totalReturn)})</option>`).join('');
  if (tab === 'backtest') renderBacktest();
}
function renderBacktest() {
  const s = S.strategies.find(x => x.id === btSel);
  if (!s) { $('btTitle').textContent = 'Belum ada strategi'; return; }
  $('btTitle').textContent = `${ASSET[s.asset].short} · ${s.familyName}`;
  const ctx = S.run?.context?.[s.asset];
  priceChart($('btPrice'), ctx?.prices || [], { bands: ctx?.regimeBands || [], split: ctx?.split, trades: s.trades, dec: ASSET[s.asset].dec });
  equityChart($('btEquity'), s.curve, { dd: true, split: ctx?.split });
  regimeBars($('btRegime'), s.byRegime.stats);
  const st = [
    ['In-sample Sharpe', num(s.is.sharpe)], ['OOS Sharpe', num(s.oos.sharpe)], ['IS return', pct(s.is.totalReturn)], ['OOS return', pct(s.oos.totalReturn)],
    ['OOS trade', s.oos.trades], ['Rata-rata R', num(s.metrics.avgR)], ['Rata-rata tahan', `${Math.round(s.metrics.avgBars)} jam`], ['Exposure', pct(s.metrics.exposure, 0)],
    ['Jitter ±20% profit', pct(s.jitter.profitable, 0)], ['Jitter Sharpe min', num(s.jitter.sharpeMin)], ['MC DD median', pct(s.mc?.ddMedian)], ['MC DD 95%', pct(s.mc?.dd95)],
    ['MC peluang rugi', pct(s.mc?.pLoss, 0)], ['MC return p5', pct(s.mc?.ret5)], ['Short dilewati', s.skipped?.short ?? 0], ['Diblok batas harian', s.skipped?.dailyLimit ?? 0],
  ];
  $('btStats').innerHTML = st.map(([k, v]) => `<div class="metric"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('') +
    `<div class="metric" style="grid-column:1/-1"><span>Cek risiko</span>${s.riskCheck.checks.map(c => `<span class="chip ${c.pass ? 'ok' : 'bad'}">${c.pass ? '✓' : '✗'} ${esc(c.name)}: ${esc(c.detail)}</span>`).join(' ')}</div>`;
}

// ------------------------------------------------------------------ live tab
let liveQueued = false;
function scheduleLive() { if (liveQueued) return; liveQueued = true; requestAnimationFrame(() => { liveQueued = false; renderLive(); renderEquityTile(); renderPipelineLite(); }); }
function renderPipelineLite() { if (!S.run || S.run.status !== 'running') renderPipeline(); }
function renderLive() {
  const deps = S.deployments.slice().sort((a, b) => b.createdAt - a.createdAt);
  $('liveNote').textContent = deps.length ? `${deps.filter(d => d.status === 'running').length} berjalan` : '';
  if (tab !== 'live') return;
  $('deps').innerHTML = deps.length ? `<thead><tr><th>Strategi</th><th>Mode · broker</th><th>Status</th><th>Posisi</th><th>Entry</th><th>SL / TP</th><th>Trade · win</th><th>P/L</th><th></th></tr></thead><tbody>${deps.map(d => {
    const p = d.position, a = ASSET[d.asset], last = prices[d.asset]?.at(-1)?.[4];
    const upl = p && last ? (last - p.entry) * p.dir * p.qty : null;
    return `<tr><td><b>${a.short}</b> ${esc(d.name)}<div class="small muted">${esc(d.paramText || '')}</div></td><td>${esc(d.mode)} · ${esc(d.broker)}</td>
      <td><span class="chip ${d.status === 'running' ? 'ok' : 'bad'}">${esc(d.status)}</span>${d.note ? `<div class="small muted">${esc(d.note)}</div>` : ''}${d.lastError ? `<div class="small neg">${esc(d.lastError)}</div>` : ''}</td>
      <td class="mono">${p ? `<b class="${p.dir > 0 ? 'pos' : 'neg'}">${p.dir > 0 ? 'LONG' : 'SHORT'}</b> ${p.qty}` : '—'}</td><td class="mono">${p ? num(p.entry, a.dec) : '—'}</td>
      <td class="mono">${p ? `${num(p.sl, a.dec)} / ${num(p.tp, a.dec)}` : '—'}</td><td class="mono">${d.stats.trades} · ${d.stats.trades ? pct(d.stats.wins / d.stats.trades, 0) : '—'}</td>
      <td class="mono"><b class="${sign(d.stats.pnl)}">${num(d.stats.pnl)}</b>${upl != null ? `<div class="small ${sign(upl)}">float ${num(upl)}</div>` : ''}</td>
      <td>${d.status === 'running' ? `<button class="btn-ghost" data-act="stop" data-id="${d.id}">■ Stop</button>` : d.status !== 'stopped' ? `<button class="btn-ghost" data-act="resume" data-id="${d.id}" data-mode="${d.mode}">▶ Lanjut</button>` : ''}</td></tr>`;
  }).join('')}</tbody>` : '<tr><td class="muted">Belum ada strategi yang diterapkan. Setujui strategi di tab 🧪 lalu terapkan.</td></tr>';

  // one price chart + equity per running deployment
  const host = $('liveCharts');
  const want = deps.filter(d => d.status !== 'stopped').slice(0, 4);
  host.innerHTML = want.map(d => `<div class="card"><div class="card-head"><div class="card-title">${ASSET[d.asset].short} · ${esc(d.name)}</div><span class="small muted">${d.position ? `posisi ${d.position.dir > 0 ? 'LONG' : 'SHORT'} · garis: entry (emas), SL (merah), TP (hijau)` : 'flat'}</span></div><canvas data-dep="${d.id}" class="chart lp" height="210"></canvas><canvas data-dep="${d.id}" class="chart le" height="80"></canvas></div>`).join('');
  host.querySelectorAll('canvas.lp').forEach(c => { const d = deps.find(x => x.id === c.dataset.dep); priceChart(c, (prices[d.asset] || []).slice(-160), { trades: d.trades.map(t => ({ d: t.dir, t0: t.t0, t1: t.t1, e: t.entry, x: t.exit, r: t.R })), position: d.position, dec: ASSET[d.asset].dec }); });
  host.querySelectorAll('canvas.le').forEach(c => { const d = deps.find(x => x.id === c.dataset.dep); equityChart(c, d.equity, { mini: true }); });

  // decision explainer
  const opts = deps.filter(d => d.decisions?.length);
  if (!decSel || !opts.some(d => d.id === decSel)) decSel = opts[0]?.id || null;
  $('decSelect').innerHTML = opts.map(d => `<option value="${d.id}" ${d.id === decSel ? 'selected' : ''}>${ASSET[d.asset].short} · ${esc(d.name)} (${d.mode})</option>`).join('');
  const dep = opts.find(d => d.id === decSel);
  if (!dep) { $('decision').innerHTML = 'Belum ada keputusan — terapkan strategi dulu.'; $('decHistory').innerHTML = ''; return; }
  const dec = (decPinned && dep.decisions.find(x => x.id === decPinned)) || dep.decisions.at(-1);
  renderDecision(dec, dep);
  $('decHistory').innerHTML = dep.decisions.slice().reverse().map(x => `<div data-dec="${x.id}"><span class="mono muted">${tShort(x.t)}</span><b class="dec-action ${x.action}" style="font-size:12px">${x.action}</b><span class="mono">${num(x.price, ASSET[dep.asset].dec)}</span><span>${esc(x.summary)}</span></div>`).join('');
}
function renderDecision(dec, dep) {
  if (!dec) return;
  const a = ASSET[dep.asset];
  const chain = [
    ['Sinyal strategi', /OPEN|BLOCKED|ERROR/.test(dec.action) ? (dec.dir > 0 ? 'LONG' : 'SHORT') : dec.action === 'CLOSE' ? 'exit' : dec.action === 'HOLD' ? 'tahan posisi' : 'tidak ada', /OPEN|BLOCKED|CLOSE|ERROR/.test(dec.action) ? true : null],
    ['Filter rezim', dec.factors?.find(f => f.name === 'Rezim pasar')?.detail || '—', !/DIFILTER/.test(dec.factors?.find(f => f.name === 'Rezim pasar')?.detail || '')],
    ['Cek risiko', dec.checks ? (dec.checks.every(c => c.pass) ? 'semua lolos' : `${dec.checks.filter(c => !c.pass).length} gagal`) : '—', dec.checks ? dec.checks.every(c => c.pass) : null],
    ['Eksekusi', /OPEN|CLOSE/.test(dec.action) ? 'order dikirim' : dec.action === 'ERROR' ? 'gagal' : dec.action === 'BLOCKED' ? 'diblokir' : 'tidak ada order', /OPEN|CLOSE/.test(dec.action) ? true : /ERROR|BLOCKED/.test(dec.action) ? false : null],
  ];
  $('decision').innerHTML = `<div>
      <div class="dec-action ${dec.action}">${dec.action.replace('_', ' ')}</div>
      <div class="small muted">${a.short} · candle ${tShort(dec.t)} · harga ${num(dec.price, a.dec)} · ${esc(dep.mode)}</div>
      <p>${esc(dec.summary)}</p>
      <div class="sect">Faktor yang dibaca AI (← bearish · bullish →)</div>
      ${(dec.factors || []).map(f => `<div class="factor"><span>${esc(f.name)}<br><b class="mono">${esc(f.value)}</b></span><div class="fbar"><i class="${f.contrib >= 0 ? 'b' : 's'}" style="width:${Math.abs(f.contrib) * 50}%"></i></div><small>${esc(f.detail || '')}</small></div>`).join('')}
    </div>
    <div>
      <div class="sect">Rantai keputusan</div>
      <ul class="checks">${chain.map(([k, v, ok]) => `<li class="${ok === false ? 'f' : ok ? 'p' : ''}"><b>${esc(k)}</b> <small>${esc(v)}</small></li>`).join('')}</ul>
      ${dec.checks ? `<div class="sect" style="margin-top:10px">Pemeriksaan risiko sebelum order</div><ul class="checks">${dec.checks.map(c => `<li class="${c.pass ? 'p' : 'f'}">${esc(c.name)} <small>${esc(c.detail)}</small></li>`).join('')}</ul>` : '<p class="small muted">Pemeriksaan risiko berjalan saat ada sinyal entry.</p>'}
    </div>`;
}
function flashDecision(dec) {
  const d = S.deployments.find(x => x.id === dec.depId);
  const icon = { OPEN_LONG: '🟢', OPEN_SHORT: '🔴', CLOSE: '🔵', BLOCKED: '⛔', ERROR: '⚠️' }[dec.action] || '•';
  toast(`${icon} <b>${d ? ASSET[d.asset].short : ''} ${dec.action.replace('_', ' ')}</b> — ${esc(dec.summary)}`, dec.action === 'BLOCKED' || dec.action === 'ERROR' ? 'bad' : '');
}

// ------------------------------------------------------------------ research tab
let research = null;
async function renderResearch() {
  try { research = await api('/api/lab/research'); } catch (e) { return showErr(e); }
  const { nodes, edges, papers } = research;
  const cols = { paper: 110, insight: 440, family: 790, control: 790 };
  const groups = { paper: nodes.filter(n => n.kind === 'paper'), insight: nodes.filter(n => n.kind === 'insight'), right: nodes.filter(n => n.kind === 'family' || n.kind === 'control') };
  const pos = {};
  const place = (list, x) => list.forEach((n, i) => { pos[n.id] = { x, y: 30 + (i + 0.5) * (560 / list.length) }; });
  place(groups.paper, cols.paper); place(groups.insight, cols.insight); place(groups.right, cols.family);
  const color = { paper: '#60a5fa', insight: '#e9b949', family: '#22c55e', control: '#a78bfa' };
  const famName = { ema_cross: 'EMA Crossover', donchian: 'Donchian Breakout', tsmom: 'TS Momentum', rsi_mr: 'RSI Mean Reversion', bb_squeeze: 'BB Squeeze', macd_trend: 'MACD Momentum' };
  const label = (n) => (n.kind === 'family' ? famName[n.label] || n.label : n.label);
  const svg = $('rmap');
  svg.innerHTML = edges.map(e => { const a = pos[e.from], b = pos[e.to]; if (!a || !b) return ''; const mx = (a.x + b.x) / 2; return `<path class="edge" data-f="${e.from}" data-t="${e.to}" d="M${a.x},${a.y} C${mx},${a.y} ${mx},${b.y} ${b.x},${b.y}"/>`; }).join('') +
    nodes.map(n => { const p = pos[n.id]; const anchor = n.kind === 'paper' ? 'end' : 'start', dx = n.kind === 'paper' ? -10 : 10; const txt = label(n); return `<g data-id="${n.id}"><circle cx="${p.x}" cy="${p.y}" r="${n.kind === 'insight' ? 7 : 6}" fill="${color[n.kind]}33" stroke="${color[n.kind]}"/><text x="${p.x + dx}" y="${p.y + 3.5}" text-anchor="${anchor}">${esc(txt.length > 40 ? txt.slice(0, 38) + '…' : txt)}</text></g>`; }).join('');
  svg.querySelectorAll('g').forEach(g => {
    g.addEventListener('mouseenter', () => {
      const id = g.dataset.id, n = nodes.find(x => x.id === id);
      svg.querySelectorAll('.edge').forEach(e => e.classList.toggle('hl', e.dataset.f === id || e.dataset.t === id));
      $('rmapInfo').innerHTML = n.kind === 'paper' ? `<b>${esc(n.title)}</b> — ${esc(n.venue)}` : `<b>${esc(label(n))}</b> · ${edges.filter(e => e.from === id || e.to === id).length} koneksi`;
    });
  });
  $('papers').innerHTML = papers.map(p => `<div class="paper"><b>${esc(p.title)}</b><span class="muted">${esc(p.authors)} (${p.year}) · ${esc(p.venue)}${p.user ? ' · ditambahkan kamu' : ''}</span><div class="small" style="margin-top:4px">${esc(p.summary)}</div><div class="ins">${(research.insights || []).filter(i => edges.some(e => e.from === `p:${p.id}` && e.to === `i:${i.id}`)).map(i => `<span class="chip gold">${esc(i.text)}</span>`).join('')}</div></div>`).join('');
}

// ------------------------------------------------------------------ risk + keys tab
function renderRisk() {
  const r = S.risk.settings;
  const f = $('riskForm');
  if (document.activeElement?.form !== f) { f.riskPct.value = (r.riskPct * 100).toFixed(1); f.maxDailyLosses.value = r.maxDailyLosses; }
  $('ruleLosses').textContent = r.maxDailyLosses; $('ruleDayPct').textContent = Math.round(r.riskPct * r.maxDailyLosses * 100);
  const days = S.risk.days || {};
  $('riskDay').innerHTML = ['demo', 'paper', 'live'].map(m => { const d = days[m]; return `<div class="metric"><span>${m} · hari ${esc(d?.key || '—')}</span><b>${d ? `${d.losses} loss · ${d.wins} win` : '—'}</b>${d?.haltedReason ? `<div class="small neg">BERHENTI: ${esc(d.haltedReason)}</div>` : ''}</div>`; }).join('');
  if (S.static) {
    $('keysIntro').classList.add('hidden');
    $('keys').innerHTML = `<div class="small">Versi GitHub Pages berjalan sepenuhnya di browser, jadi <b>tidak menyimpan kunci API</b> dan tidak bisa mengirim order ke broker (kunci di browser mudah bocor, dan tab yang ditutup tidak bisa menjaga posisi nyata).</div>
      <div class="small muted" style="margin-top:8px">Untuk Binance Testnet, OANDA Practice, Live dan peringatan Telegram, jalankan versi server di laptop: <code>node xauusd-web/server.js</code> lalu buka <code>http://127.0.0.1:8790/lab.html</code>.</div>
      <button type="button" class="btn-ghost subtle" id="wipeLocal" style="margin-top:12px">Hapus data lab di browser ini</button>`;
    $('wipeLocal').onclick = act(async () => { if (!(await ask('Hapus data lab', 'Semua strategi, penerapan, dan log audit yang tersimpan di browser ini akan dihapus.', { okText: 'Hapus', danger: true }))) return; (await local()).reset(); location.reload(); });
    return;
  }
  const keys = S.keys || {};
  const fieldLabel = { apiKey: 'API key', apiSecret: 'Secret', token: 'Token API', accountId: 'Account ID (mis. 101-001-1234567-001)', botToken: 'Bot token (dari @BotFather)', chatId: 'Chat ID' };
  $('keys').innerHTML = Object.entries(keys).map(([slot, k]) => `<div class="key ${k.mode === 'live' ? 'live' : ''}">
      <div class="key-head"><b>${esc(k.label)}</b>${k.connected ? `<span class="chip ok">terhubung ${esc(k.hint)}</span>` : '<span class="chip">belum</span>'}</div>
      <form data-slot="${slot}">${k.fields.map(fl => `<input name="${fl}" type="${/secret|token/i.test(fl) ? 'password' : 'text'}" placeholder="${esc(fieldLabel[fl] || fl)}" autocomplete="off">`).join('')}
        <button class="btn-gold">Simpan</button>${k.connected ? `<button type="button" class="btn-ghost" data-key="test" data-slot="${slot}">Tes</button><button type="button" class="btn-ghost subtle" data-key="remove" data-slot="${slot}">Hapus</button>` : ''}</form>
    </div>`).join('') + (S.telegramError ? `<div class="small neg">Telegram: ${esc(S.telegramError)}</div>` : '');
}

// ------------------------------------------------------------------ audit tab
async function renderAudit() {
  try {
    const a = await api('/api/lab/audit?limit=300');
    $('auditVerify').innerHTML = a.verify.ok ? `<span class="chip ok">✓ rantai utuh · ${a.verify.count} entri · head ${esc(a.verify.head)}</span>` : `<span class="chip bad">✗ rantai rusak di entri #${a.verify.at}</span>`;
    $('audit').innerHTML = `<thead><tr><th>#</th><th>Waktu</th><th>Pelaku</th><th>Aksi</th><th>Mode</th><th>Detail</th><th>Hash</th></tr></thead><tbody>${a.entries.map(auditRow).join('')}</tbody>`;
  } catch (e) { showErr(e); }
}
const auditRow = (e, isNew) => `<tr class="${isNew ? 'new' : ''}"><td class="mono">${e.seq}</td><td class="mono">${new Date(e.ts).toLocaleString('id-ID')}</td><td>${esc(e.actor)}</td><td><b>${esc(e.action)}</b></td><td>${esc(e.mode || '')}</td><td class="detail">${esc(JSON.stringify(e.detail))}</td><td class="hash">${esc(e.hash.slice(0, 10))}</td></tr>`;
function prependAudit(e) { const tb = $('audit').querySelector('tbody'); if (tb) tb.insertAdjacentHTML('afterbegin', auditRow(e, true)); }

// ------------------------------------------------------------------ canvas charts
function setup(c) {
  const dpr = window.devicePixelRatio || 1, w = c.clientWidth || c.parentElement.clientWidth, h = Number(c.getAttribute('height'));
  c.style.height = `${h}px`;
  if (c.width !== Math.round(w * dpr)) c.width = Math.round(w * dpr);
  c.height = Math.round(h * dpr);
  const g = c.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
  return { g, w, h };
}
function clearCanvas(c) { setup(c); }
function sparkline(c, vals, color) {
  const { g, w, h } = setup(c);
  if (vals.length < 2) return;
  const lo = Math.min(...vals), hi = Math.max(...vals), sx = w / (vals.length - 1), sy = (v) => h - 3 - ((v - lo) / (hi - lo || 1)) * (h - 6);
  const grad = g.createLinearGradient(0, 0, 0, h); grad.addColorStop(0, color + '55'); grad.addColorStop(1, color + '00');
  g.beginPath(); vals.forEach((v, i) => (i ? g.lineTo(i * sx, sy(v)) : g.moveTo(0, sy(v)))); g.strokeStyle = color; g.lineWidth = 1.6; g.stroke();
  g.lineTo(w, h); g.lineTo(0, h); g.closePath(); g.fillStyle = grad; g.fill();
}
function priceChart(c, rows, { bands = [], split, trades = [], position, dec = 2 } = {}) {
  const { g, w, h } = setup(c);
  if (rows.length < 2) { g.fillStyle = '#5b6573'; g.font = '12px Space Grotesk'; g.fillText('Data harga belum ada', 12, 20); return; }
  const pad = { l: 8, r: 64, t: 10, b: 20 }, t0 = rows[0][0], t1 = rows.at(-1)[0];
  let lo = Math.min(...rows.map(r => r[3])), hi = Math.max(...rows.map(r => r[2]));
  if (position) { lo = Math.min(lo, position.sl, position.tp); hi = Math.max(hi, position.sl, position.tp); }
  const X = (t) => pad.l + ((t - t0) / (t1 - t0 || 1)) * (w - pad.l - pad.r), Y = (v) => pad.t + (1 - (v - lo) / (hi - lo || 1)) * (h - pad.t - pad.b);
  for (const [r, a, b] of bands) { if (b < t0 || a > t1) continue; g.fillStyle = REG_COLOR[r]; g.fillRect(X(Math.max(a, t0)), pad.t, Math.max(1, X(Math.min(b, t1)) - X(Math.max(a, t0))), h - pad.t - pad.b); }
  g.strokeStyle = '#1c232d'; g.lineWidth = 1; g.fillStyle = '#6b7685'; g.font = '10px JetBrains Mono';
  for (let k = 0; k <= 4; k++) { const v = lo + (hi - lo) * k / 4, y = Y(v); g.beginPath(); g.moveTo(pad.l, y); g.lineTo(w - pad.r, y); g.stroke(); g.fillText(num(v, dec), w - pad.r + 4, y + 3); }
  const bw = Math.max(1, (w - pad.l - pad.r) / rows.length * 0.7);
  if (rows.length <= 220) {
    for (const r of rows) { const x = X(r[0]), up = r[4] >= r[1]; g.strokeStyle = g.fillStyle = up ? '#22c55e' : '#ef4444'; g.beginPath(); g.moveTo(x, Y(r[2])); g.lineTo(x, Y(r[3])); g.stroke(); g.fillRect(x - bw / 2, Y(Math.max(r[1], r[4])), bw, Math.max(1, Math.abs(Y(r[1]) - Y(r[4])))); }
  } else { g.beginPath(); rows.forEach((r, i) => (i ? g.lineTo(X(r[0]), Y(r[4])) : g.moveTo(X(r[0]), Y(r[4])))); g.strokeStyle = '#cbd5e1'; g.lineWidth = 1.2; g.stroke(); }
  if (split && split > t0 && split < t1) { g.setLineDash([4, 4]); g.strokeStyle = '#e9b949'; g.beginPath(); g.moveTo(X(split), pad.t); g.lineTo(X(split), h - pad.b); g.stroke(); g.setLineDash([]); g.fillStyle = '#e9b949'; g.font = '10px Space Grotesk'; g.fillText('in-sample ┊ out-of-sample', Math.min(X(split) - 60, w - pad.r - 130), pad.t + 10); }
  for (const t of trades) {
    if (t.t0 < t0 || t.t0 > t1) continue;
    const x0 = X(t.t0), x1 = X(Math.min(t.t1, t1)), win = t.r > 0;
    g.strokeStyle = win ? 'rgba(34,197,94,.7)' : 'rgba(239,68,68,.7)'; g.lineWidth = 1; g.beginPath(); g.moveTo(x0, Y(t.e)); g.lineTo(x1, Y(t.x)); g.stroke();
    g.fillStyle = t.d > 0 ? '#22c55e' : '#ef4444'; g.beginPath();
    if (t.d > 0) { g.moveTo(x0, Y(t.e) + 3); g.lineTo(x0 - 4, Y(t.e) + 10); g.lineTo(x0 + 4, Y(t.e) + 10); } else { g.moveTo(x0, Y(t.e) - 3); g.lineTo(x0 - 4, Y(t.e) - 10); g.lineTo(x0 + 4, Y(t.e) - 10); }
    g.fill();
  }
  if (position) {
    const line = (v, col, lbl) => { g.strokeStyle = col; g.setLineDash([5, 3]); g.beginPath(); g.moveTo(pad.l, Y(v)); g.lineTo(w - pad.r, Y(v)); g.stroke(); g.setLineDash([]); g.fillStyle = col; g.fillRect(w - pad.r, Y(v) - 7, pad.r, 14); g.fillStyle = '#0b0d10'; g.font = '600 10px JetBrains Mono'; g.fillText(`${lbl} ${num(v, dec)}`, w - pad.r + 2, Y(v) + 3); };
    line(position.tp, '#22c55e', 'TP'); line(position.sl, '#ef4444', 'SL'); line(position.entry, '#e9b949', 'IN');
  }
  const last = rows.at(-1)[4]; g.fillStyle = '#e7e9ec'; g.fillRect(w - pad.r, Y(last) - 7, pad.r, 14); g.fillStyle = '#0b0d10'; g.font = '600 10px JetBrains Mono'; g.fillText(num(last, dec), w - pad.r + 3, Y(last) + 3);
  g.fillStyle = '#6b7685'; g.font = '10px JetBrains Mono'; g.fillText(tShort(t0), pad.l, h - 5); const te = tShort(t1); g.fillText(te, w - pad.r - g.measureText(te).width, h - 5);
}
function equityChart(c, curve, { dd = false, mini = false, split } = {}) {
  const { g, w, h } = setup(c);
  if (!curve || curve.length < 2) { g.fillStyle = '#5b6573'; g.font = '11px Space Grotesk'; g.fillText('Belum ada kurva ekuitas', 8, 16); return; }
  const vals = curve.map(x => x[1]), t0 = curve[0][0], t1 = curve.at(-1)[0];
  const pad = mini ? { l: 2, r: 2, t: 4, b: 4 } : { l: 8, r: 64, t: 10, b: 18 };
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const X = (t) => pad.l + ((t - t0) / (t1 - t0 || 1)) * (w - pad.l - pad.r), Y = (v) => pad.t + (1 - (v - lo) / (hi - lo || 1)) * (h - pad.t - pad.b) * (dd ? 0.72 : 1);
  const start = vals[0], up = vals.at(-1) >= start, col = up ? '#22c55e' : '#ef4444';
  if (!mini) { g.fillStyle = '#6b7685'; g.font = '10px JetBrains Mono'; [lo, hi].forEach(v => g.fillText(num(v, 0), w - pad.r + 4, Y(v) + 3)); }
  g.strokeStyle = '#2b3442'; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(pad.l, Y(start)); g.lineTo(w - pad.r, Y(start)); g.stroke(); g.setLineDash([]);
  const grad = g.createLinearGradient(0, 0, 0, h); grad.addColorStop(0, col + '44'); grad.addColorStop(1, col + '00');
  g.beginPath(); curve.forEach(([t, v], i) => (i ? g.lineTo(X(t), Y(v)) : g.moveTo(X(t), Y(v)))); g.strokeStyle = col; g.lineWidth = 1.6; g.stroke();
  g.lineTo(X(t1), Y(lo)); g.lineTo(X(t0), Y(lo)); g.closePath(); g.fillStyle = grad; g.fill();
  if (dd) { // underwater curve at the bottom
    let peak = -Infinity; const base = h - pad.b, depth = (h - pad.t - pad.b) * 0.25;
    const dds = curve.map(([t, v]) => { peak = Math.max(peak, v); return [t, (peak - v) / peak]; });
    const maxDD = Math.max(...dds.map(x => x[1])) || 1;
    g.beginPath(); g.moveTo(X(t0), base - depth); dds.forEach(([t, d]) => g.lineTo(X(t), base - depth + (d / maxDD) * depth)); g.lineTo(X(t1), base - depth); g.closePath(); g.fillStyle = 'rgba(239,68,68,.3)'; g.fill();
    g.fillStyle = '#fca5a5'; g.font = '10px JetBrains Mono'; g.fillText(`drawdown (maks ${pct(maxDD)})`, pad.l + 4, base - 3);
  }
  if (split && split > t0 && split < t1) { g.setLineDash([4, 4]); g.strokeStyle = '#e9b949'; g.beginPath(); g.moveTo(X(split), pad.t); g.lineTo(X(split), h - pad.b); g.stroke(); g.setLineDash([]); }
}
function regimeBars(c, stats) {
  const { g, w, h } = setup(c);
  const keys = Object.keys(REG), vals = keys.map(k => stats[k]?.avgR || 0), m = Math.max(0.2, ...vals.map(Math.abs));
  const mid = h / 2, bw = (w - 40) / keys.length;
  g.strokeStyle = '#2b3442'; g.beginPath(); g.moveTo(20, mid); g.lineTo(w - 20, mid); g.stroke();
  keys.forEach((k, i) => {
    const v = vals[i], x = 20 + i * bw + bw * 0.2, bh = (Math.abs(v) / m) * (h / 2 - 28);
    g.fillStyle = v >= 0 ? '#22c55e' : '#ef4444'; g.fillRect(x, v >= 0 ? mid - bh : mid, bw * 0.6, bh);
    g.fillStyle = '#cbd5e1'; g.font = '11px Space Grotesk'; g.textAlign = 'center';
    g.fillText(REG[k], x + bw * 0.3, h - 6); g.font = '600 11px JetBrains Mono'; g.fillText(`${v >= 0 ? '+' : ''}${v.toFixed(2)}R · ${stats[k]?.n || 0}`, x + bw * 0.3, v >= 0 ? mid - bh - 5 : mid + bh + 13);
    g.textAlign = 'start';
  });
}

// ------------------------------------------------------------------ dialogs + actions
function ask(title, body, { input = null, okText = 'Lanjut', danger = false } = {}) {
  return new Promise((resolve) => {
    const dlg = $('confirmDlg');
    $('dlgTitle').textContent = title; $('dlgBody').innerHTML = body;
    const inp = $('dlgInput'); inp.classList.toggle('hidden', !input); inp.value = ''; inp.placeholder = input || '';
    $('dlgOk').textContent = okText; $('dlgOk').className = danger ? 'kill' : 'btn-gold';
    dlg.onclose = () => resolve(dlg.returnValue === 'ok' ? (input ? inp.value.trim() : true) : null);
    dlg.showModal();
    if (input) inp.focus();
  });
}
const doDeploy = act(async (id, mode) => {
  let confirm = '';
  if (mode === 'live') {
    if (S.static) throw new Error('Live tidak tersedia di versi GitHub Pages — uang nyata hanya lewat server di laptop (node xauusd-web/server.js)');
    if (!S.liveGate?.ok) throw new Error(`Live terkunci: ${S.liveGate.reasons.join('; ')}`);
    confirm = await ask('Eksekusi UANG NYATA', 'Strategi ini akan mengirim order sungguhan ke broker/bursa dengan risiko 2% per trade. Ketik <b>LIVE</b> untuk melanjutkan.', { input: 'LIVE', okText: 'Jalankan LIVE', danger: true });
    if (confirm == null) return;
  }
  await api('/api/lab/deploy', { id, mode, confirm });
  toast(`🚀 Strategi diterapkan ke <b>${mode}</b>`, 'good');
  if (mode !== S.mode) toast(`Pindah ke mode ${mode} untuk melihat penerapannya`);
});
document.addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-act]');
  if (b) {
    const id = b.dataset.id;
    if (b.dataset.act === 'approve') act(async () => { await api('/api/lab/approve', { id }); toast('✓ Strategi disetujui', 'good'); })();
    if (b.dataset.act === 'reject') act(() => api('/api/lab/reject', { id }))();
    if (b.dataset.act === 'deploy') doDeploy(id, b.dataset.mode);
    if (b.dataset.act === 'stop') act(async () => { if (await ask('Hentikan strategi?', 'Posisi terbuka strategi ini akan ditutup.', { okText: 'Hentikan' })) await api('/api/lab/stop', { id }); })();
    if (b.dataset.act === 'resume') act(async () => { let confirm = ''; if (b.dataset.mode === 'live') { confirm = await ask('Lanjutkan LIVE', 'Ketik <b>LIVE</b> untuk melanjutkan eksekusi uang nyata.', { input: 'LIVE', danger: true }); if (confirm == null) return; } await api('/api/lab/resume', { id, confirm }); })();
    if (b.dataset.act === 'bt') { btSel = id; switchTab('backtest'); }
  }
  const step = ev.target.closest('.pstep');
  if (step) { selStep = selStep === step.dataset.step ? null : step.dataset.step; if (!selStep) $('stepDetail').classList.add('hidden'); renderPipeline(); }
  const dh = ev.target.closest('[data-dec]');
  if (dh) { decPinned = dh.dataset.dec; renderLive(); }
  const kb = ev.target.closest('[data-key]');
  if (kb) act(async () => {
    const slot = kb.dataset.slot;
    if (kb.dataset.key === 'remove') { const r = await api('/api/lab/keys/remove', { slot }); S.keys = r.keys; renderRisk(); renderHeader(); }
    else { const r = await api('/api/lab/keys/test', { slot }); toast(r.ok ? `✓ ${S.keys[slot].label} OK${r.equity != null ? ` · ekuitas ${num(r.equity)} ${r.currency}` : ''}` : `✗ ${S.keys[slot].label}: ${esc(r.error)}`, r.ok ? 'good' : 'bad'); }
  })();
});
document.addEventListener('submit', (ev) => {
  const f = ev.target;
  if (f.closest('.key')) {
    ev.preventDefault();
    act(async () => { const values = Object.fromEntries(new FormData(f)); const r = await api('/api/lab/keys', { slot: f.dataset.slot, values }); S.keys = r.keys; renderRisk(); renderHeader(); toast('🔐 Kunci disimpan terenkripsi', 'good'); })();
  }
});
function switchTab(t) {
  tab = t;
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
  document.querySelectorAll('section.tab').forEach(s => s.classList.toggle('hidden', s.dataset.tab !== t));
  if (t === 'backtest') renderBacktest(); if (t === 'live') renderLive(); if (t === 'research') renderResearch(); if (t === 'risk') renderRisk(); if (t === 'audit') renderAudit();
  if (t === 'lab') renderCards();
}

$('tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) switchTab(b.dataset.tab); });
$('cardFilter').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; cardFilter = b.dataset.f; document.querySelectorAll('#cardFilter button').forEach(x => x.classList.toggle('on', x === b)); renderCards(); });
$('btSelect').onchange = (e) => { btSel = e.target.value; renderBacktest(); };
$('decSelect').onchange = (e) => { decSel = e.target.value; decPinned = null; renderLive(); };
$('runBtn').onclick = act(async () => { await api('/api/lab/run', {}); });
$('killBtn').onclick = act(async () => {
  if (S.risk?.kill) return toast('Kill switch sudah aktif');
  const ok = await ask('Aktifkan KILL SWITCH?', 'Semua posisi di semua mode ditutup sekarang dan semua order baru diblokir sampai kamu me-reset-nya.', { okText: 'AKTIFKAN', danger: true });
  if (ok) { await api('/api/lab/kill', { reason: 'tombol pemutus di dashboard' }); toast('🛑 Kill switch aktif', 'bad'); refreshState(); }
});
$('killReset').onclick = act(async () => { await api('/api/lab/kill/reset', {}); toast('Kill switch di-reset — lanjutkan strategi secara manual di tab Live', 'good'); refreshState(); });
$('modes').addEventListener('click', act(async (e) => {
  const b = e.target.closest('button'); if (!b || b.dataset.mode === S.mode) return;
  let confirm = '';
  if (b.dataset.mode === 'live') {
    if (S.static) throw new Error('Live tidak tersedia di versi GitHub Pages — uang nyata hanya lewat server di laptop (node xauusd-web/server.js)');
    if (!S.liveGate?.ok) throw new Error(`Live terkunci: ${S.liveGate.reasons.join('; ')}`);
    confirm = await ask('Masuk mode LIVE', 'Mode ini memakai uang nyata. Ketik <b>LIVE</b>.', { input: 'LIVE', danger: true, okText: 'Masuk LIVE' });
    if (confirm == null) return;
  }
  S = await api('/api/lab/mode', { mode: b.dataset.mode, confirm });
  initPrices(true);
  renderAll();
  if (S.mode !== 'demo' && !S.run) toast('Klik ▶ Jalankan Lab untuk menguji strategi di data nyata');
}));
$('riskForm').addEventListener('submit', act(async (e) => {
  e.preventDefault();
  const f = e.target;
  const r = await api('/api/lab/risk', { riskPct: Number(f.riskPct.value) / 100, maxDailyLosses: Number(f.maxDailyLosses.value) });
  S.risk = r; renderRisk(); toast('Kontrol risiko disimpan', 'good');
}));
$('paperForm').addEventListener('submit', act(async (e) => {
  e.preventDefault();
  const body = Object.fromEntries(new FormData(e.target));
  await api('/api/lab/papers', body); e.target.reset(); toast('📚 Makalah ditambahkan — jalankan lab lagi untuk memakai temuannya', 'good'); renderResearch();
}));
$('tokenForm').addEventListener('submit', (e) => { e.preventDefault(); token = $('tokenInput').value.trim(); localStorage.setItem('labToken', token); connect(); });
window.addEventListener('resize', () => { if (!S) return; renderTiles(); if (tab === 'backtest') renderBacktest(); if (tab === 'live') renderLive(); if (tab === 'lab') renderCards(); });

connect();
