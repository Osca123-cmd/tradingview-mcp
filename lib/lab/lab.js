/**
 * Strategy Lab runtime: modes, lab runs, approvals, deployments, live monitoring, kill switch, audit, alerts.
 *
 * Modes
 *   demo  — synthetic market, simulated fills, trades start right after the first run (top recommended strategy
 *           per asset is deployed automatically, with fake money only)
 *   paper — real H1 data; orders go to Binance Spot Testnet / OANDA Practice when their keys are connected,
 *           otherwise to an internal simulator on real prices
 *   live  — real money. Needs LAB_ALLOW_LIVE=1 on the server, live keys in the vault, the typed confirmation
 *           "LIVE", an approved strategy built from real data, and the kill switch off
 * Nothing trades in paper or live without a person approving the strategy first.
 */
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ASSETS, ASSET_IDS } from './assets.js';
import { demoMarket, realMarket } from './market.js';
import { demoSentiment, liveSentiment } from './sentiment.js';
import { LIBRARY, buildResearchMap, sanitizePaper } from './research.js';
import { runPipeline, STEPS } from './pipeline.js';
import { AGENTS } from './agents.js';
import { regimeSeries, REGIME_LABEL } from './regime.js';
import { FAMILIES, REGIME_FILTERS, strategySignals } from './strategies.js';
import { ind } from './ind.js';
import { createRiskManager } from './risk.js';
import { createVault, SLOTS } from './vault.js';
import { createAudit } from './audit.js';
import { createTelegram } from './telegram.js';
import { createSimBroker, createBinance, createOanda } from './brokers.js';
import { round } from './util.js';

export const MODES = {
  demo: { label: 'Demo', desc: 'Data sintetis, uang virtual — langsung jalan' },
  paper: { label: 'Paper / Testnet', desc: 'Data nyata, Binance Testnet / OANDA Practice (atau simulator internal)' },
  live: { label: 'Live', desc: 'Uang nyata — butuh LAB_ALLOW_LIVE=1, kunci live, konfirmasi' },
};
const LIVE_WINDOW = 800;     // bars the live runner evaluates (enough warm-up for every family)
const DEMO_HISTORY = 2600;

export function createLab({
  dir, env = process.env, now = () => Date.now(), fetchFn = fetch, marketFn = realMarket, sentimentFn = liveSentiment,
  demoTickMs = 1500, realTickMs = 20000, log: print = console.log, autoDemo = true,
}) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'state.json');
  let saved = {};
  try { saved = JSON.parse(readFileSync(file, 'utf8')); } catch { /* first run */ }

  const subs = new Set();
  const emit = (ev) => {
    const e = { ts: now(), ...ev };
    if (st.run && (e.type === 'step' || e.type === 'thought')) recordRun(e);
    for (const fn of subs) { try { fn(e); } catch { /* a dead stream */ } }
  };

  const vault = createVault({ dir, env });
  const audit = createAudit({ dir, now, onEntry: (e) => emit({ type: 'audit', entry: e }) });
  const telegram = createTelegram({ getCreds: () => vault.get('telegram'), fetchFn, onError: (m) => { st.telegramError = m; } });
  const risk = createRiskManager(saved.risk, now);

  const st = {
    mode: saved.mode === 'live' ? 'paper' : (saved.mode || 'demo'), // never boot straight into live
    strategies: saved.strategies || [],
    deployments: (saved.deployments || []).map(d => ({ ...d, status: d.mode === 'live' && d.status === 'running' ? 'paused' : d.status, note: d.mode === 'live' && d.status === 'running' ? 'Dijeda setelah server restart — lanjutkan manual' : d.note })),
    papers: saved.papers || [],
    run: null, lastRuns: saved.lastRuns || {},
    telegramError: null,
  };
  const rt = { demo: null, real: {}, brokers: {}, sentiment: {}, timers: [], busy: new Set(), lastErr: {} };

  const persist = (() => {
    let t = null;
    return () => {
      if (t) return;
      t = setTimeout(() => {
        t = null;
        const out = {
          mode: st.mode, papers: st.papers, risk: risk.snapshot(), lastRuns: st.lastRuns,
          strategies: st.strategies.filter(s => !s.demo).slice(-40),
          deployments: st.deployments.filter(d => d.mode !== 'demo').map(d => ({ ...d, decisions: d.decisions.slice(-20), equity: d.equity.slice(-500), trades: d.trades.slice(-200) })),
        };
        const tmp = file + '.tmp';
        writeFileSync(tmp, JSON.stringify(out));
        renameSync(tmp, file);
      }, 300);
      t.unref?.();
    };
  })();

  const alert = (text) => telegram.alert(`[Strategy Lab ${MODES[st.mode].label}] ${text}`);
  const pctS = (v) => `${(v * 100).toFixed(1)}%`;

  // ------------------------------------------------------------------ run bookkeeping (for page reloads)
  function recordRun(e) {
    if (e.type === 'step') st.run.steps[e.step] = { status: e.status, msg: e.msg, data: e.data ?? st.run.steps[e.step]?.data, progress: e.progress, ts: e.ts };
    else { st.run.thoughts.push(e); if (st.run.thoughts.length > 400) st.run.thoughts.shift(); }
  }

  // ------------------------------------------------------------------ market access
  function demoData() {
    if (!rt.demo) {
      rt.demo = {};
      for (const a of ASSET_IDS) rt.demo[a] = { ...demoMarket(a, DEMO_HISTORY, 7), source: 'Simulator pasar sintetis (Demo)' };
    }
    return rt.demo;
  }
  async function realData(asset, { force = false } = {}) {
    const hit = rt.real[asset];
    if (hit && !force && now() - hit.at < 55e3) return hit;
    const r = await marketFn(asset, 3000);
    rt.real[asset] = { ...r, at: now() };
    return rt.real[asset];
  }
  const demoPrice = (asset) => { const b = demoData()[asset].bars.at(-1); return { bid: b.close, ask: b.close, mid: b.close }; };
  const realPrice = async (asset) => { const r = await realData(asset); const px = (r.last || r.bars.at(-1)).close; return { bid: px, ask: px, mid: px }; };

  // ------------------------------------------------------------------ live gate + brokers
  const venueSlot = (asset, mode) => (ASSETS[asset].broker === 'binance' ? (mode === 'live' ? 'binance_live' : 'binance_testnet') : (mode === 'live' ? 'oanda_live' : 'oanda_practice'));
  function liveGate(asset = null) {
    const reasons = [];
    if (env.LAB_ALLOW_LIVE !== '1') reasons.push('Server belum mengizinkan live: set environment LAB_ALLOW_LIVE=1');
    const assets = asset ? [asset] : ASSET_IDS;
    if (!assets.some(a => vault.has(venueSlot(a, 'live')))) reasons.push(`Kunci API live belum terhubung (${assets.map(a => SLOTS[venueSlot(a, 'live')].label).join(' / ')})`);
    if (risk.kill) reasons.push('Kill switch aktif');
    return { ok: !reasons.length, reasons };
  }
  function brokerFor(mode, asset) {
    const key = `${mode}:${asset}`;
    if (rt.brokers[key]) return rt.brokers[key];
    let b;
    if (mode === 'demo') b = rt.brokers['demo:sim'] ||= createSimBroker({ name: 'demo', startEquity: 10000, priceFn: async (a) => demoPrice(a) });
    else {
      const creds = vault.get(venueSlot(asset, mode));
      if (creds) b = ASSETS[asset].broker === 'binance' ? createBinance({ mode, creds, fetchFn, now }) : createOanda({ mode, creds, fetchFn });
      else if (mode === 'paper') b = rt.brokers['paper:sim'] ||= Object.assign(createSimBroker({ name: 'paper-sim', startEquity: 10000, priceFn: realPrice }), { label: 'Simulator internal (harga nyata)' });
      else throw new Error(`Kunci ${SLOTS[venueSlot(asset, mode)].label} belum terhubung`);
    }
    rt.brokers[key] = b;
    return b;
  }

  // ------------------------------------------------------------------ lab runs
  async function runLab({ assets = ASSET_IDS } = {}) {
    if (st.run?.status === 'running') throw new Error('Lab sedang berjalan');
    const mode = st.mode, demo = mode === 'demo';
    st.run = { id: randomBytes(4).toString('hex'), mode, status: 'running', startedAt: now(), steps: {}, thoughts: [], context: null, researchMap: null };
    emit({ type: 'run', run: { id: st.run.id, mode, status: 'running', startedAt: st.run.startedAt } });
    audit.log('user', 'lab.run', { runId: st.run.id, assets }, mode);
    const run = st.run;
    (async () => {
      try {
        const data = {}, sentiment = {};
        if (demo) {
          const d = demoData();
          for (const a of assets) { data[a] = d[a]; sentiment[a] = demoSentiment(a, now()); }
        } else {
          emit({ type: 'step', step: 'ingest', agent: 'market', status: 'start', msg: 'Mengambil candle nyata' });
          await Promise.all(assets.map(async (a) => {
            try { data[a] = await realData(a, { force: true }); } catch (e) { emit({ type: 'thought', agent: 'market', msg: `${ASSETS[a].short}: ${e.message} — aset dilewati.` }); }
            try { sentiment[a] = await sentimentFn(a, { fetchFn, now: now() }); } catch (e) { sentiment[a] = { available: false, score: 0, n: 0, label: 'Netral', items: [], errors: [e.message] }; }
            rt.sentiment[a] = sentiment[a];
          }));
          if (!Object.keys(data).length) throw new Error('Tidak ada data pasar yang bisa diambil');
        }
        const res = await runPipeline({ data, sentiment, papers: allPapers(), emit, demo, riskPct: risk.settings.riskPct, maxDailyLosses: risk.settings.maxDailyLosses });
        run.context = res.context; run.researchMap = res.researchMap; run.status = 'done'; run.finishedAt = now();
        // keep approved / deployed strategies, replace the rest of the same kind
        st.strategies = st.strategies.filter(s => s.demo !== demo || ['approved', 'deployed'].includes(s.status)).concat(res.strategies.map(s => ({ ...s, runId: run.id })));
        st.lastRuns[mode] = { id: run.id, at: run.finishedAt, candidates: res.candidates, recommended: res.strategies.filter(s => s.recommended).length };
        audit.log('system', 'lab.done', { runId: run.id, candidates: res.candidates, finalists: res.strategies.length, recommended: res.strategies.filter(s => s.recommended).map(s => `${s.asset}:${s.familyName}`) }, mode);
        emit({ type: 'strategies', strategies: st.strategies });
        emit({ type: 'run', run: runSummary() });
        if (demo && autoDemo) autoDeployDemo();
        persist();
      } catch (e) {
        run.status = 'error'; run.error = e.message;
        emit({ type: 'step', step: 'ingest', agent: 'market', status: 'error', msg: e.message });
        emit({ type: 'run', run: runSummary() });
        audit.log('system', 'lab.error', { runId: run.id, error: e.message }, mode);
      }
    })();
    return runSummary();
  }
  const runSummary = () => st.run && { id: st.run.id, mode: st.run.mode, status: st.run.status, startedAt: st.run.startedAt, finishedAt: st.run.finishedAt, error: st.run.error };

  function autoDeployDemo() {
    for (const a of ASSET_IDS) {
      if (st.deployments.some(d => d.mode === 'demo' && d.asset === a && d.status === 'running')) continue;
      const best = st.strategies.filter(s => s.demo && s.asset === a && s.recommended && s.status === 'proposed').sort((x, y) => y.score - x.score)[0];
      if (!best) { emit({ type: 'thought', agent: 'execution', msg: `${ASSETS[a].short}: tidak ada strategi yang direkomendasikan — demo tidak menerapkan apa pun untuk aset ini.` }); continue; }
      approve(best.id, 'system', 'Auto-demo: strategi teratas langsung diuji dengan uang virtual');
      deploy(best.id, 'demo', { actor: 'system' });
    }
  }

  // ------------------------------------------------------------------ approval + deployment
  const findStrategy = (id) => { const s = st.strategies.find(x => x.id === id); if (!s) throw new Error('Strategi tidak ditemukan'); return s; };
  function approve(id, actor = 'user', note = '') {
    const s = findStrategy(id);
    if (s.status === 'deployed') return s;
    s.status = 'approved'; s.approvedAt = now(); s.approvedBy = actor;
    audit.log(actor, 'strategy.approve', { id, asset: s.asset, family: s.familyName, params: s.paramText, consensus: round(s.consensus, 2), recommended: s.recommended, note }, s.demo ? 'demo' : st.mode);
    emit({ type: 'strategy', strategy: s });
    persist();
    return s;
  }
  function reject(id, actor = 'user') {
    const s = findStrategy(id);
    if (s.status === 'deployed') throw new Error('Hentikan penerapannya dulu');
    s.status = 'rejected';
    audit.log(actor, 'strategy.reject', { id, asset: s.asset, family: s.familyName }, st.mode);
    emit({ type: 'strategy', strategy: s });
    persist();
    return s;
  }

  function deploy(id, mode, { confirm = '', actor = 'user' } = {}) {
    const s = findStrategy(id);
    if (!MODES[mode]) throw new Error('Mode tidak valid');
    if (s.status !== 'approved' && s.status !== 'deployed') throw new Error('Setujui strategi ini dulu sebelum diterapkan');
    if (s.demo && mode !== 'demo') throw new Error('Strategi ini dibuat dari data DEMO (sintetis). Jalankan lab di mode Paper/Live agar strategi diuji di data nyata.');
    if (!s.demo && mode === 'demo') throw new Error('Mode Demo memakai strategi dari run Demo');
    if (mode === 'live') {
      const g = liveGate(s.asset);
      if (!g.ok) throw new Error(`Live terkunci: ${g.reasons.join('; ')}`);
      if (confirm !== 'LIVE') throw new Error('Ketik LIVE untuk konfirmasi eksekusi uang nyata');
    }
    if (risk.kill) throw new Error('Kill switch aktif — reset dulu');
    if (st.deployments.some(d => d.strategyId === id && d.mode === mode && ['running', 'paused', 'halted'].includes(d.status))) throw new Error('Strategi ini sudah diterapkan di mode tersebut');
    const broker = brokerFor(mode, s.asset);
    const dep = {
      id: randomBytes(4).toString('hex'), strategyId: id, asset: s.asset, mode, status: 'running', broker: broker.label, brokerKind: broker.kind,
      spec: { family: s.family, params: s.params, regimeFilter: s.regimeFilter }, name: s.familyName, createdAt: now(), createdBy: actor,
      position: null, trades: [], equity: [], decisions: [], lastBarTime: null, stats: { trades: 0, wins: 0, pnl: 0 }, lastError: null,
    };
    st.deployments.push(dep);
    s.status = 'deployed';
    audit.log(actor, 'deploy.start', { depId: dep.id, strategyId: id, asset: s.asset, family: s.familyName, broker: dep.broker, params: s.paramText, riskPct: risk.settings.riskPct }, mode);
    alert(`🚀 Strategi diterapkan: ${s.familyName} ${ASSETS[s.asset].short} via ${dep.broker} (risiko ${pctS(risk.settings.riskPct)}/trade)`);
    emit({ type: 'deployment', deployment: depView(dep) });
    emit({ type: 'strategy', strategy: s });
    ensureLoops();
    persist();
    return dep;
  }

  async function stopDeployment(depId, actor = 'user', reason = 'dihentikan manual') {
    const dep = st.deployments.find(d => d.id === depId);
    if (!dep) throw new Error('Penerapan tidak ditemukan');
    if (dep.position) await closePosition(dep, 'STOP', reason);
    dep.status = 'stopped'; dep.note = reason;
    const s = st.strategies.find(x => x.id === dep.strategyId);
    if (s && s.status === 'deployed') s.status = 'approved';
    audit.log(actor, 'deploy.stop', { depId, reason }, dep.mode);
    alert(`⏹ ${dep.name} ${ASSETS[dep.asset].short} dihentikan (${reason})`);
    emit({ type: 'deployment', deployment: depView(dep) });
    if (s) emit({ type: 'strategy', strategy: s });
    persist();
    return dep;
  }
  function resumeDeployment(depId, actor = 'user', confirm = '') {
    const dep = st.deployments.find(d => d.id === depId);
    if (!dep) throw new Error('Penerapan tidak ditemukan');
    if (risk.kill) throw new Error('Kill switch aktif — reset dulu');
    if (dep.mode === 'live') { const g = liveGate(dep.asset); if (!g.ok) throw new Error(`Live terkunci: ${g.reasons.join('; ')}`); if (confirm !== 'LIVE') throw new Error('Ketik LIVE untuk melanjutkan eksekusi uang nyata'); }
    dep.status = 'running'; dep.note = null;
    audit.log(actor, 'deploy.resume', { depId }, dep.mode);
    emit({ type: 'deployment', deployment: depView(dep) });
    ensureLoops();
    persist();
    return dep;
  }

  // ------------------------------------------------------------------ kill switch
  async function engageKill(actor = 'user', reason = 'manual') {
    const k = risk.engageKill(actor, reason);
    audit.log(actor, 'kill.engage', { reason }, st.mode);
    alert(`🛑 KILL SWITCH aktif (${reason}). Semua posisi ditutup, tidak ada order baru.`);
    const results = [];
    for (const dep of st.deployments.filter(d => ['running', 'paused'].includes(d.status))) {
      try { if (dep.position) await closePosition(dep, 'KILL', 'kill switch'); results.push({ id: dep.id, ok: true }); } catch (e) { results.push({ id: dep.id, ok: false, error: e.message }); dep.lastError = e.message; }
      dep.status = 'halted'; dep.note = 'Kill switch';
      emit({ type: 'deployment', deployment: depView(dep) });
    }
    emit({ type: 'risk', risk: risk.snapshot() });
    persist();
    return { kill: k, results };
  }
  function resetKill(actor = 'user') {
    const k = risk.resetKill();
    audit.log(actor, 'kill.reset', { wasSince: k?.at || null }, st.mode);
    alert('✅ Kill switch di-reset. Penerapan tetap berhenti sampai dilanjutkan manual.');
    emit({ type: 'risk', risk: risk.snapshot() });
    persist();
    return risk.snapshot();
  }

  // ------------------------------------------------------------------ live evaluation
  function factorsFor(spec, bars, i, regimes, sentiment) {
    const I = ind(bars), p = spec.params, c = bars[i].close, out = [];
    const f = (name, value, contrib, detail) => out.push({ name, value, contrib: Math.max(-1, Math.min(1, contrib)), detail });
    switch (spec.family) {
      case 'ema_cross': { const a = I.ema(p.fast)[i], b = I.ema(p.slow)[i], A = I.adx(14).adx[i]; f(`EMA${p.fast} vs EMA${p.slow}`, `${a.toFixed(2)} / ${b.toFixed(2)}`, (a - b) / (I.atr(14)[i] * 2), a > b ? 'EMA cepat di atas' : 'EMA cepat di bawah'); f('ADX', A.toFixed(1), A >= p.adxMin ? 0.5 : -0.5, `syarat ≥ ${p.adxMin}`); break; }
      case 'donchian': { const d = I.donchian(p.n); const pos = (c - d.lo[i]) / (d.hi[i] - d.lo[i]); f(`Channel ${p.n} bar`, `${d.lo[i].toFixed(2)} – ${d.hi[i].toFixed(2)}`, pos * 2 - 1, `harga di ${Math.round(pos * 100)}% channel`); break; }
      case 'tsmom': { const at = I.atr(14)[i], m = (c - bars[i - p.look].close) / (at * Math.sqrt(p.look)); f(`Momentum ${p.look} jam`, m.toFixed(2), m / Math.max(0.5, p.thr / 2), `ambang ±${(p.thr / 4).toFixed(2)}`); break; }
      case 'rsi_mr': { const r = I.rsi(p.len)[i], t = I.ema(p.trendLen)[i]; f(`RSI(${p.len})`, r.toFixed(1), r < p.lo ? 0.8 : r > p.hi ? -0.8 : (50 - r) / 50, `beli < ${p.lo}, jual > ${p.hi}`); f(`EMA${p.trendLen}`, t.toFixed(2), c > t ? 0.4 : -0.4, c > t ? 'harga di atas (izin long)' : 'harga di bawah (izin short)'); break; }
      case 'bb_squeeze': { const b = I.bb(p.n, p.k), r = I.bwRank(p.n, p.k, 120)[i]; f('Bandwidth BB', `persentil ${Math.round((r ?? 0) * 100)}`, r <= p.q ? 0.3 : -0.3, `squeeze ≤ ${Math.round(p.q * 100)}`); f('Posisi vs band', c > b.up[i] ? 'di atas band' : c < b.lo[i] ? 'di bawah band' : 'di dalam band', c > b.up[i] ? 0.8 : c < b.lo[i] ? -0.8 : (c - b.mid[i]) / (b.up[i] - b.mid[i]) / 2, `mid ${b.mid[i].toFixed(2)}`); break; }
      case 'macd_trend': { const m = I.macd(p.fast, Math.max(p.slow, p.fast + 6), p.sig).hist[i], t = I.ema(p.trendLen)[i]; f('MACD histogram', m.toFixed(3), m / (I.atr(14)[i] * 0.3), m > 0 ? 'positif' : 'negatif'); f(`EMA${p.trendLen}`, t.toFixed(2), c > t ? 0.4 : -0.4, c > t ? 'di atas' : 'di bawah'); break; }
      default: break;
    }
    const reg = regimes[i], allow = REGIME_FILTERS[spec.regimeFilter];
    f('Rezim pasar', REGIME_LABEL[reg] || '—', reg === 'TREND_UP' ? 0.3 : reg === 'TREND_DOWN' ? -0.3 : 0, allow && !allow.has(reg) ? 'DIFILTER: strategi tidak entry di rezim ini' : 'diizinkan filter rezim');
    if (sentiment?.available) f('Sentimen berita', `${sentiment.label} (${sentiment.score.toFixed(2)})`, sentiment.score, `${sentiment.n} headline`);
    else f('Sentimen berita', 'tidak tersedia', 0, 'agen abstain');
    f('ATR(14)', I.atr(14)[i].toFixed(2), 0, `SL ${spec.params.slAtr}× · TP ${spec.params.tpAtr}×`);
    return out;
  }

  const clockOf = (dep, bar) => (dep.mode === 'demo' ? bar.time * 1000 : now()); // demo days follow the simulated clock
  const openRiskPct = (mode, exceptId) => st.deployments.filter(d => d.mode === mode && d.position && d.id !== exceptId).length * risk.settings.riskPct;

  function pushDecision(dep, d) {
    const dec = { id: randomBytes(3).toString('hex'), depId: dep.id, asset: dep.asset, mode: dep.mode, at: now(), ...d };
    dep.decisions.push(dec);
    if (dep.decisions.length > 40) dep.decisions.shift();
    emit({ type: 'decision', decision: dec });
    return dec;
  }

  async function onClosedBar(dep, bars) {
    if (dep.status !== 'running') return;
    const win = bars.length > LIVE_WINDOW ? bars.slice(-LIVE_WINDOW) : bars;
    const i = win.length - 1, bar = win[i];
    if (dep.lastBarTime && bar.time <= dep.lastBarTime) return;
    dep.lastBarTime = bar.time;
    const broker = brokerFor(dep.mode, dep.asset);
    // 1) stop / target on this bar for the position opened earlier
    if (dep.position) {
      const hit = await broker.check(dep.asset, dep.position, dep.mode === 'demo' ? bar : null);
      if (hit) finishTrade(dep, hit, bar.time);
    }
    const regimes = regimeSeries(win);
    const sig = strategySignals(win, dep.spec, regimes);
    const sentiment = dep.mode === 'demo' ? demoSentiment(dep.asset, now()) : rt.sentiment[dep.asset];
    const factors = factorsFor(dep.spec, win, i, regimes, sentiment);
    const p = dep.spec.params, a = ASSETS[dep.asset];
    // 2) exit rule / max hold
    if (dep.position) {
      const held = Math.round((bar.time - dep.position.t0) / 3600);
      const exit = dep.position.dir > 0 ? sig.exitL[i] : sig.exitS[i];
      if (exit || held >= p.maxHold) {
        await closePosition(dep, exit ? 'EXIT' : 'TIME', exit ? 'aturan exit strategi' : `maks ${p.maxHold} jam`, bar);
        pushDecision(dep, { t: bar.time, action: 'CLOSE', price: bar.close, factors, summary: exit ? 'Aturan exit strategi terpenuhi → tutup posisi' : `Posisi sudah ${held} jam (maks ${p.maxHold}) → tutup` });
      } else {
        pushDecision(dep, { t: bar.time, action: 'HOLD', price: bar.close, factors, summary: `Tahan ${dep.position.dir > 0 ? 'long' : 'short'} — SL ${dep.position.sl.toFixed(a.priceDecimals)}, TP ${dep.position.tp.toFixed(a.priceDecimals)}` });
      }
    }
    // 3) entry
    if (!dep.position) {
      const dir = sig.entry[i];
      if (dir < 0 && !a.allowShort) {
        pushDecision(dep, { t: bar.time, action: 'WAIT', price: bar.close, factors, summary: `Sinyal SHORT diabaikan — ${a.venue} spot hanya long` });
      } else if (!dir) {
        const raw = FAMILIES[dep.spec.family].signals(win, p).entry[i];
        pushDecision(dep, { t: bar.time, action: 'WAIT', price: bar.close, factors, summary: raw ? `Sinyal ${raw > 0 ? 'long' : 'short'} ada, tapi rezim ${REGIME_LABEL[regimes[i]]} difilter strategi` : 'Belum ada sinyal entry' });
      } else {
        const at = ind(win).atr(14)[i];
        const px = dep.mode === 'demo' ? bar.close : (await broker.price(dep.asset)).mid;
        const sl = px - dir * at * p.slAtr, tp = px + dir * at * p.tpAtr;
        const acct = await broker.account();
        const chk = risk.preTrade({ equity: acct.equity, entry: px, sl, tp, dir, asset: a, openRiskPct: openRiskPct(dep.mode, dep.id), hasPosition: false, liveAllowed: dep.mode !== 'live' || liveGate(dep.asset).ok, mode: dep.mode, at: clockOf(dep, bar) });
        const sentBlock = sentiment?.available && sentiment.score * dir < -0.5;
        chk.checks.push({ name: 'Gate sentimen', pass: !sentBlock, detail: sentBlock ? `sentimen ${sentiment.label} berlawanan kuat dengan arah ${dir > 0 ? 'long' : 'short'}` : 'tidak berlawanan kuat' });
        if (!chk.ok || sentBlock) {
          pushDecision(dep, { t: bar.time, action: 'BLOCKED', dir, price: px, factors, checks: chk.checks, summary: `Sinyal ${dir > 0 ? 'LONG' : 'SHORT'} diblokir: ${chk.checks.filter(c => !c.pass).map(c => c.name).join(', ')}` });
          audit.log('risk', 'order.blocked', { depId: dep.id, dir, reasons: chk.checks.filter(c => !c.pass).map(c => `${c.name}: ${c.detail}`) }, dep.mode);
        } else {
          try {
            const o = await broker.open({ asset: dep.asset, dir, qty: chk.qty, sl, tp, clientId: `${dep.id}${Date.now().toString(36)}`, price: dep.mode === 'demo' ? px : undefined });
            dep.position = { id: o.id, dir, qty: o.qty, entry: o.entry, sl: o.sl, tp: o.tp, t0: bar.time, openedAt: now(), risk: chk.riskAmount, regime: regimes[i] };
            pushDecision(dep, { t: bar.time, action: dir > 0 ? 'OPEN_LONG' : 'OPEN_SHORT', dir, price: o.entry, factors, checks: chk.checks, summary: `${dir > 0 ? 'BUY' : 'SELL'} ${o.qty} @ ${o.entry.toFixed(a.priceDecimals)} · SL ${sl.toFixed(a.priceDecimals)} · TP ${tp.toFixed(a.priceDecimals)} · risiko ${pctS(risk.settings.riskPct)} (${chk.riskAmount.toFixed(2)})` });
            audit.log('execution', 'order.open', { depId: dep.id, asset: dep.asset, dir, qty: o.qty, entry: round(o.entry, 4), sl: round(sl, 4), tp: round(tp, 4), broker: dep.broker, brokerId: o.id }, dep.mode);
            alert(`${dir > 0 ? '🟢 BUY' : '🔴 SELL'} ${a.short} ${o.qty} @ ${o.entry.toFixed(a.priceDecimals)} | SL ${sl.toFixed(a.priceDecimals)} TP ${tp.toFixed(a.priceDecimals)} | ${dep.name}`);
          } catch (e) {
            dep.lastError = e.message;
            pushDecision(dep, { t: bar.time, action: 'ERROR', dir, price: px, factors, checks: chk.checks, summary: `Order gagal: ${e.message}` });
            audit.log('execution', 'order.error', { depId: dep.id, error: e.message }, dep.mode);
            alert(`⚠️ Order ${a.short} gagal: ${e.message}`);
          }
        }
      }
    }
    // 4) equity point
    try {
      const acct = await broker.account();
      dep.equity.push([bar.time, round(acct.equity, 2)]);
      if (dep.equity.length > 1500) dep.equity.shift();
    } catch { /* broker unreachable: keep the old curve */ }
    emit({ type: 'deployment', deployment: depView(dep) });
  }

  function finishTrade(dep, hit, t1) {
    const pos = dep.position;
    const tr = { dir: pos.dir, t0: pos.t0, t1, entry: pos.entry, exit: hit.exit, qty: pos.qty, pnl: hit.pnl, R: pos.risk ? hit.pnl / pos.risk : 0, reason: hit.reason, regime: pos.regime };
    dep.trades.push(tr);
    if (dep.trades.length > 500) dep.trades.shift();
    dep.stats.trades++; if (hit.pnl > 0) dep.stats.wins++; dep.stats.pnl += hit.pnl;
    dep.position = null;
    const a = ASSETS[dep.asset];
    audit.log('execution', 'order.close', { depId: dep.id, asset: dep.asset, reason: hit.reason, exit: round(hit.exit, 4), pnl: round(hit.pnl, 2), R: round(tr.R, 2) }, dep.mode);
    alert(`${hit.pnl >= 0 ? '✅' : '❌'} ${a.short} ditutup (${hit.reason}) @ ${hit.exit.toFixed(a.priceDecimals)} | P/L ${hit.pnl.toFixed(2)} (${tr.R.toFixed(2)}R)`);
    emit({ type: 'trade', depId: dep.id, trade: tr });
    // daily loss limit (the simulators share one account per mode; real brokers report their own equity)
    const eqAfter = (dep.equity.at(-1)?.[1] ?? 10000) + hit.pnl;
    const halt = risk.onClosed(hit.pnl, eqAfter, { mode: dep.mode, at: dep.mode === 'demo' ? t1 * 1000 : now() });
    if (halt) {
      audit.log('risk', 'daily.halt', { reason: halt, day: risk.snapshot().days[dep.mode] }, dep.mode);
      alert(`⛔ Batas rugi harian tercapai (${halt}). Tidak ada entry baru sampai besok (UTC).`);
      emit({ type: 'risk', risk: risk.snapshot() });
    }
    persist();
  }

  async function closePosition(dep, reason, why, bar = null) {
    if (!dep.position) return null;
    const broker = brokerFor(dep.mode, dep.asset);
    const res = await broker.close(dep.asset, dep.position, dep.mode === 'demo' ? (bar?.close ?? demoPrice(dep.asset).mid) : undefined);
    finishTrade(dep, { ...res, reason }, bar?.time ?? Math.floor(now() / 1000));
    audit.log('execution', 'position.close', { depId: dep.id, why }, dep.mode);
    return res;
  }

  // ------------------------------------------------------------------ loops
  async function demoTick() {
    const d = demoData();
    for (const a of ASSET_IDS) {
      const bar = d[a].sim.next();
      d[a].bars = d[a].bars.length >= 3000 ? [...d[a].bars.slice(-2999), bar] : [...d[a].bars, bar];
      emit({ type: 'tick', mode: 'demo', asset: a, bar });
    }
    for (const dep of st.deployments.filter(x => x.mode === 'demo' && x.status === 'running')) {
      try { await onClosedBar(dep, d[dep.asset].bars); } catch (e) { dep.lastError = e.message; }
    }
  }
  async function realTick() {
    const deps = st.deployments.filter(x => x.mode !== 'demo' && x.status === 'running');
    const assets = [...new Set(deps.map(d => d.asset))];
    for (const a of assets) {
      if (rt.busy.has(a)) continue;
      rt.busy.add(a);
      try {
        const r = await realData(a);
        if (!rt.sentiment[a] || now() - (rt.sentiment[a].at || 0) > 30 * 60e3) {
          rt.sentiment[a] = { ...(await sentimentFn(a, { fetchFn, now: now() }).catch(() => ({ available: false, score: 0, n: 0, label: 'Netral' }))), at: now() };
        }
        emit({ type: 'tick', mode: 'real', asset: a, bar: r.last || r.bars.at(-1) });
        for (const dep of deps.filter(d => d.asset === a)) {
          try {
            // stop / target hit between bars (broker-side for real adapters, simulated on the last price otherwise)
            if (dep.position) { const hit = await brokerFor(dep.mode, a).check(a, dep.position, null); if (hit) { finishTrade(dep, hit, Math.floor(now() / 1000)); emit({ type: 'deployment', deployment: depView(dep) }); } }
            await onClosedBar(dep, r.bars);
            dep.lastError = null;
          } catch (e) {
            dep.lastError = e.message;
            if (rt.lastErr[dep.id] !== e.message) { rt.lastErr[dep.id] = e.message; audit.log('execution', 'broker.error', { depId: dep.id, error: e.message }, dep.mode); alert(`⚠️ ${dep.name} ${ASSETS[a].short}: ${e.message}`); }
            emit({ type: 'deployment', deployment: depView(dep) });
          }
        }
      } catch (e) {
        if (rt.lastErr[a] !== e.message) { rt.lastErr[a] = e.message; emit({ type: 'thought', agent: 'execution', msg: `${ASSETS[a].short}: data pasar gagal diambil (${e.message})` }); }
      } finally { rt.busy.delete(a); }
    }
  }
  function ensureLoops() {
    if (!rt.demoTimer && demoTickMs) { rt.demoTimer = setInterval(() => { if (st.deployments.some(d => d.mode === 'demo' && d.status === 'running') || subs.size) demoTick().catch(() => {}); }, demoTickMs); rt.demoTimer.unref?.(); }
    if (!rt.realTimer && realTickMs) { rt.realTimer = setInterval(() => realTick().catch(() => {}), realTickMs); rt.realTimer.unref?.(); }
  }
  if (st.deployments.some(d => d.status === 'running')) ensureLoops();

  // ------------------------------------------------------------------ views
  function depView(d) {
    const s = st.strategies.find(x => x.id === d.strategyId);
    return {
      id: d.id, strategyId: d.strategyId, asset: d.asset, mode: d.mode, status: d.status, note: d.note, broker: d.broker, name: d.name,
      createdAt: d.createdAt, position: d.position, stats: d.stats, lastError: d.lastError, trades: d.trades.slice(-40), equity: d.equity.slice(-400),
      decisions: d.decisions.slice(-15), paramText: s?.paramText, lastBarTime: d.lastBarTime,
    };
  }
  const allPapers = () => [...LIBRARY, ...st.papers];

  function snapshot() {
    return {
      mode: st.mode, modes: MODES, liveGate: liveGate(), allowLive: env.LAB_ALLOW_LIVE === '1',
      agents: AGENTS, steps: STEPS,
      run: st.run ? { ...runSummary(), steps: st.run.steps, thoughts: st.run.thoughts.slice(-250), context: st.run.context } : null,
      lastRuns: st.lastRuns,
      strategies: st.strategies.filter(s => (st.mode === 'demo') === !!s.demo),
      deployments: st.deployments.filter(d => (st.mode === 'demo') === (d.mode === 'demo')).map(depView),
      risk: risk.snapshot(), keys: vault.status(), telegramError: st.telegramError,
      audit: audit.verify(), demoPrices: rt.demo ? Object.fromEntries(ASSET_IDS.map(a => [a, rt.demo[a].bars.slice(-240).map(b => [b.time, b.open, b.high, b.low, b.close])])) : null,
    };
  }

  return {
    subscribe(fn) { subs.add(fn); ensureLoops(); if (st.mode === 'demo' && !st.run && !st.strategies.some(s => s.demo) && autoDemo) runLab().catch(() => {}); return () => subs.delete(fn); },
    snapshot, runLab, approve, reject, deploy, stopDeployment, resumeDeployment, engageKill, resetKill, liveGate,
    setMode(mode, { confirm = '', actor = 'user' } = {}) {
      if (!MODES[mode]) throw new Error('Mode tidak valid');
      if (mode === 'live') { const g = liveGate(); if (!g.ok) throw new Error(`Live terkunci: ${g.reasons.join('; ')}`); if (confirm !== 'LIVE') throw new Error('Ketik LIVE untuk masuk mode uang nyata'); }
      const from = st.mode;
      st.mode = mode;
      if (st.run && st.run.mode !== mode && st.run.status !== 'running') st.run = null;
      audit.log(actor, 'mode.switch', { from, to: mode }, mode);
      persist();
      return snapshot();
    },
    setKeys(slot, values, actor = 'user') { vault.set(slot, values); for (const k of Object.keys(rt.brokers)) if (!k.endsWith(':sim')) delete rt.brokers[k]; audit.log(actor, 'keys.connect', { slot, label: SLOTS[slot].label }, st.mode); return vault.status(); },
    removeKeys(slot, actor = 'user') {
      if (st.deployments.some(d => d.status === 'running' && venueSlot(d.asset, d.mode) === slot)) throw new Error('Hentikan penerapan yang memakai kunci ini dulu');
      vault.remove(slot); for (const k of Object.keys(rt.brokers)) if (!k.endsWith(':sim')) delete rt.brokers[k];
      audit.log(actor, 'keys.remove', { slot }, st.mode); return vault.status();
    },
    async testKeys(slot) {
      if (slot === 'telegram') { const r = await telegram.test(); audit.log('user', 'telegram.test', { ok: r.ok, error: r.error }, st.mode); return r; }
      const creds = vault.get(slot);
      if (!creds) throw new Error('Kunci belum diisi');
      const mode = SLOTS[slot].mode, b = slot.startsWith('binance') ? createBinance({ mode, creds, fetchFn, now }) : createOanda({ mode, creds, fetchFn });
      try { await b.ping(); const acc = await b.account(); audit.log('user', 'keys.test', { slot, ok: true }, st.mode); return { ok: true, equity: round(acc.equity, 2), currency: acc.currency }; } catch (e) { audit.log('user', 'keys.test', { slot, ok: false, error: e.message }, st.mode); return { ok: false, error: e.message }; }
    },
    setRisk(s, actor = 'user') { const before = risk.settings; const after = risk.update(s); audit.log(actor, 'risk.update', { before, after }, st.mode); emit({ type: 'risk', risk: risk.snapshot() }); persist(); return risk.snapshot(); },
    addPaper(p, actor = 'user') { const paper = sanitizePaper(p); st.papers.push(paper); audit.log(actor, 'research.add', { id: paper.id, title: paper.title }, st.mode); persist(); return researchMap(); },
    research: () => researchMap(),
    audit: (q) => ({ entries: audit.list(q), verify: audit.verify() }),
    stop() { clearInterval(rt.demoTimer); clearInterval(rt.realTimer); rt.demoTimer = rt.realTimer = null; },
    _rt: rt, _st: st, _demoTick: demoTick, _realTick: realTick,
  };
  function researchMap() { return { ...buildResearchMap(allPapers()), papers: allPapers() }; }
}
