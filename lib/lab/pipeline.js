/**
 * One lab run: ingest → research → indicators → sentiment → regime → generate → backtest/robustness →
 * risk check → agent vote → ranking. Every step streams events ({type:'step'|'thought'}) so the dashboard can
 * draw the pipeline as it runs. Approval and deployment happen afterwards, by a person (lab.js).
 */
import { ASSETS } from './assets.js';
import { qualityReport } from './market.js';
import { buildResearchMap } from './research.js';
import { currentRegime, regimeSeries, REGIME_LABEL } from './regime.js';
import { FAMILIES, REGIME_FILTERS, sampleParams, strategySignals, describeParams } from './strategies.js';
import { backtest, monteCarlo, jitterTest, splitIndex, robustnessScore, thinCurve } from './backtest.js';
import { strategyRiskCheck } from './risk.js';
import { castVotes, compositeScore, explain, VOTERS } from './agents.js';
import { ind } from './ind.js';
import { rng, shortId, round } from './util.js';

export const STEPS = [
  { id: 'ingest', agent: 'market', label: 'Penyerapan data' },
  { id: 'research', agent: 'research', label: 'Ekstraksi riset' },
  { id: 'technical', agent: 'technical', label: 'Indikator teknis' },
  { id: 'sentiment', agent: 'sentiment', label: 'Sentimen' },
  { id: 'regime', agent: 'regime', label: 'Deteksi rezim' },
  { id: 'generate', agent: 'generator', label: 'Pembuatan strategi' },
  { id: 'backtest', agent: 'backtest', label: 'Backtest & ketahanan' },
  { id: 'risk', agent: 'risk', label: 'Pemeriksaan risiko' },
  { id: 'vote', agent: 'ranking', label: 'Voting agen' },
  { id: 'approve', agent: 'user', label: 'Persetujuan kamu' },
  { id: 'deploy', agent: 'execution', label: 'Penerapan' },
  { id: 'monitor', agent: 'execution', label: 'Pemantauan langsung' },
];

const SPLIT = 0.7, FINALISTS = 5;
// yield to the event loop between heavy steps (setImmediate in Node, a 0 ms timer in the browser)
const tick = typeof setImmediate === 'function' ? () => new Promise(r => setImmediate(r)) : () => new Promise(r => setTimeout(r, 0));
const pct = (v) => `${(v * 100).toFixed(1)}%`;

function technicalSnapshot(bars) {
  const I = ind(bars), i = bars.length - 1;
  const m = I.macd();
  return {
    price: bars[i].close, rsi: I.rsi(14)[i], adx: I.adx(14).adx[i], pdi: I.adx(14).pdi[i], mdi: I.adx(14).mdi[i],
    atr: I.atr(14)[i], ema50: I.ema(50)[i], ema200: I.ema(200)[i], macdHist: m.hist[i], bwRank: I.bwRank(20, 2, 120)[i],
  };
}

function thinPrices(bars, max = 700) {
  const step = Math.max(1, Math.ceil(bars.length / max));
  const out = [];
  for (let i = 0; i < bars.length; i += step) {
    const seg = bars.slice(i, i + step);
    out.push([seg[0].time, round(seg[0].open), round(Math.max(...seg.map(b => b.high))), round(Math.min(...seg.map(b => b.low))), round(seg.at(-1).close)]);
  }
  return out;
}

/**
 * @param {object} o
 * @param {Record<string, {bars:object[], source:string}>} o.data  per asset
 * @param {Record<string, object>} o.sentiment  per asset (from sentiment.js)
 * @param {object[]} o.papers
 * @param {(ev:object)=>void} o.emit
 */
export async function runPipeline({ data, sentiment, papers, emit, demo = false, seed = Date.now() % 100000, riskPct = 0.02, maxDailyLosses = 6 }) {
  const rand = rng(seed);
  const step = (id, status, msg, extra = {}) => emit({ type: 'step', step: id, agent: STEPS.find(s => s.id === id).agent, status, msg, ...extra });
  const think = (agent, msg) => emit({ type: 'thought', agent, msg });
  const assets = Object.keys(data);
  const ctx = {};

  // 1) ingest
  step('ingest', 'start', 'Menyerap candle H1');
  for (const a of assets) {
    const q = qualityReport(data[a].bars);
    ctx[a] = { asset: ASSETS[a], quality: q, source: data[a].source, demo };
    think('market', `${ASSETS[a].short}: ${q.bars} candle H1 dari ${data[a].source}, ${Math.round(q.days)} hari, ${q.bad} candle rusak, ${q.gaps} celah (akhir pekan).`);
    await tick();
  }
  step('ingest', 'done', `${assets.length} aset siap`, { data: Object.fromEntries(assets.map(a => [a, ctx[a].quality])) });

  // 2) research
  step('research', 'start', `Membaca ${papers.length} makalah`);
  for (const a of assets) {
    const map = buildResearchMap(papers, a);
    ctx[a].support = map.support; ctx[a].papers = papers;
    if (a === assets[0]) ctx.map = map;
    const top = Object.entries(map.support).filter(([f]) => !f.startsWith('*')).sort((x, y) => y[1] - x[1]).slice(0, 3);
    think('research', `${ASSETS[a].short}: prior terkuat ${top.map(([f, s]) => `${FAMILIES[f].name} (${s.toFixed(1)})`).join(', ')}.`);
  }
  for (const ins of ctx.map.insights) { think('research', `Temuan: ${ins.text}`); await tick(); }
  step('research', 'done', `${ctx.map.insights.length} temuan diekstrak`, { data: { papers: papers.length, insights: ctx.map.insights.length } });

  // 3) technical indicators
  step('technical', 'start', 'Menghitung RSI, ADX, ATR, EMA, MACD, Bollinger');
  for (const a of assets) {
    const t = technicalSnapshot(data[a].bars);
    ctx[a].technical = t;
    think('technical', `${ASSETS[a].short} ${t.price.toFixed(2)}: RSI ${t.rsi?.toFixed(1)}, ADX ${t.adx?.toFixed(1)} (+DI ${t.pdi?.toFixed(1)} / −DI ${t.mdi?.toFixed(1)}), ATR ${t.atr?.toFixed(2)}, harga ${t.price > t.ema200 ? 'di atas' : 'di bawah'} EMA200, MACD hist ${t.macdHist > 0 ? 'positif' : 'negatif'}.`);
    await tick();
  }
  step('technical', 'done', 'Snapshot indikator siap', { data: Object.fromEntries(assets.map(a => [a, ctx[a].technical])) });

  // 4) sentiment
  step('sentiment', 'start', 'Menilai headline berita');
  for (const a of assets) {
    const s = sentiment[a] || { available: false, score: 0, n: 0, label: 'Netral', items: [] };
    ctx[a].sentiment = s;
    think('sentiment', s.available ? `${ASSETS[a].short}: ${s.label} (${s.score.toFixed(2)}) dari ${s.n} headline — ${(s.sources || []).join(', ')}` : `${ASSETS[a].short}: sumber berita tidak tersedia (${(s.errors || []).join('; ') || 'offline'}) — agen sentimen abstain.`);
    for (const it of (s.items || []).slice(0, 3)) think('sentiment', `  ${it.score > 0 ? '▲' : it.score < 0 ? '▼' : '•'} ${it.title}`);
    await tick();
  }
  step('sentiment', 'done', 'Skor sentimen siap', { data: Object.fromEntries(assets.map(a => [a, { score: ctx[a].sentiment.score, label: ctx[a].sentiment.label, n: ctx[a].sentiment.n, available: ctx[a].sentiment.available, items: (ctx[a].sentiment.items || []).slice(0, 8) }])) });

  // 5) regime
  step('regime', 'start', 'Mendeteksi rezim tiap candle');
  for (const a of assets) {
    const r = currentRegime(data[a].bars);
    ctx[a].regime = r; ctx[a].regimes = regimeSeries(data[a].bars);
    think('regime', `${ASSETS[a].short}: rezim sekarang ${r.label} (bertahan ${r.held} jam) — ADX ${r.evidence.adx?.toFixed(1)}, efisiensi ${(r.evidence.er * 100).toFixed(0)}%, volatilitas ${r.evidence.volRatio.toFixed(2)}× normal. Campuran 500 jam: ${Object.entries(r.mix).map(([k, v]) => `${REGIME_LABEL[k]} ${Math.round(v * 100)}%`).join(', ')}.`);
    await tick();
  }
  step('regime', 'done', assets.map(a => `${ASSETS[a].short}: ${ctx[a].regime.label}`).join(' · '), { data: Object.fromEntries(assets.map(a => [a, { regime: ctx[a].regime.regime, label: ctx[a].regime.label, mix: ctx[a].regime.mix, evidence: ctx[a].regime.evidence }])) });

  // 6) generate
  step('generate', 'start', 'Membuat kandidat strategi');
  const candidates = [];
  for (const a of assets) {
    for (const [fid, fam] of Object.entries(FAMILIES)) {
      const sup = ctx[a].support[fid] || 0;
      const n = Math.max(2, Math.min(5, Math.round(1 + sup / 2)));   // research prior → more trials for supported ideas
      for (let k = 0; k < n; k++) {
        const regimeFilter = k % 2 === 0 ? fam.regimes : (fam.regimes === 'all' ? 'calm' : 'all');
        candidates.push({ id: shortId(rand), asset: a, family: fid, params: sampleParams(fid, rand), regimeFilter });
      }
    }
    think('generator', `${ASSETS[a].short}: ${candidates.filter(c => c.asset === a).length} kandidat dari ${Object.keys(FAMILIES).length} keluarga (jumlah percobaan per keluarga mengikuti skor riset).`);
  }
  step('generate', 'done', `${candidates.length} kandidat`, { data: { count: candidates.length } });

  // 7) backtest + robustness
  step('backtest', 'start', `Backtest in-sample ${Math.round(SPLIT * 100)}% data`);
  const finalists = [];
  for (const a of assets) {
    const bars = data[a].bars, asset = ASSETS[a], regimes = ctx[a].regimes, split = splitIndex(bars, SPLIT);
    const opts = { regimes, riskPct, maxDailyLosses };
    const list = candidates.filter(c => c.asset === a);
    let k = 0;
    for (const c of list) {
      c.sig = strategySignals(bars, c, regimes);
      c.is = backtest(bars, c, asset, { ...opts, sig: c.sig, to: split }).metrics;
      if (++k % 4 === 0) {
        step('backtest', 'progress', `${asset.short}: ${k}/${list.length} kandidat`, { progress: k / list.length });
        await tick();
      }
    }
    const ranked = list.filter(c => c.is.trades >= 10).sort((x, y) => y.is.sharpe - x.is.sharpe);
    think('backtest', `${asset.short}: ${ranked.length}/${list.length} kandidat punya ≥ 10 trade in-sample. Terbaik IS: Sharpe ${ranked[0]?.is.sharpe.toFixed(2) ?? '—'}. Ambil ${FINALISTS} teratas untuk uji ketahanan.`);
    // diversity: at most 2 finalists per family, so the vote compares different ideas
    const perFam = {}, picked = [];
    for (const c of ranked) { if ((perFam[c.family] || 0) < 2 && picked.length < FINALISTS) { picked.push(c); perFam[c.family] = (perFam[c.family] || 0) + 1; } }
    for (const c of picked) {
      const full = backtest(bars, c, asset, { ...opts, sig: c.sig });
      c.oos = backtest(bars, c, asset, { ...opts, sig: c.sig, from: split }).metrics;
      c.metrics = full.metrics; c.byRegime = full.byRegime;
      c.trades = full.trades; c.curve = thinCurve(full.curve); c.skipped = full.skipped;
      c.mc = monteCarlo(full.trades, riskPct);
      c.jitter = jitterTest(bars, c, asset, { ...opts, n: 8 });
      c.robustness = robustnessScore({ is: c.is, oos: c.oos, jitter: c.jitter, mc: c.mc });
      const avgMove = full.trades.length ? full.trades.reduce((s, t) => s + Math.abs(t.exit - t.entry), 0) / full.trades.length : 1;
      c.costShare = (asset.spread + (full.trades[0]?.entry ?? 0) * (asset.feePct * 2 + asset.slippagePct * 2)) / (avgMove || 1);
      think('backtest', `${asset.short} ${FAMILIES[c.family].name}: IS Sharpe ${c.is.sharpe.toFixed(2)} → OOS ${c.oos.sharpe.toFixed(2)} (${pct(c.oos.totalReturn)}), jitter ${Math.round(c.jitter.profitable * 100)}% profit, MC DD95 ${c.mc ? pct(c.mc.dd95) : '—'} → ketahanan ${c.robustness}/100.`);
      finalists.push(c);
      step('backtest', 'progress', `${asset.short}: uji ketahanan ${FAMILIES[c.family].name}`, { progress: 1 });
      await tick();
    }
  }
  step('backtest', 'done', `${finalists.length} finalis diuji (OOS, ${8} jitter, ${400} Monte Carlo)`);

  // 8) risk check
  step('risk', 'start', 'Memeriksa drawdown, sampel, OOS');
  for (const c of finalists) {
    c.riskCheck = strategyRiskCheck(c);
    think('risk', `${ASSETS[c.asset].short} ${FAMILIES[c.family].name}: ${c.riskCheck.pass ? 'LOLOS' : `GAGAL ${c.riskCheck.failed} cek`} — risiko ${c.riskCheck.level}, max DD ${pct(c.metrics.maxDD)}.`);
  }
  step('risk', 'done', `${finalists.filter(c => c.riskCheck.pass).length}/${finalists.length} lolos cek risiko`);

  // 9) vote + rank
  step('vote', 'start', `${VOTERS.length} agen memberi suara`);
  const strategies = [];
  for (const a of assets) {
    const fs = finalists.filter(c => c.asset === a);
    const vctx = { ...ctx[a], candidates: candidates.filter(c => c.asset === a).length, splitFrac: SPLIT };
    for (const c of fs) c.score = compositeScore(c, vctx);
    fs.sort((x, y) => y.score - x.score).forEach((c, i) => { c.rank = i + 1; });
    for (const c of fs) {
      Object.assign(c, castVotes(c, vctx));
      c.explanation = explain(c, vctx);
      think('ranking', `${ASSETS[a].short} #${c.rank} ${FAMILIES[c.family].name}: skor ${c.score}, konsensus ${Math.round(c.consensus * 100)}% (${c.yesCount}/${VOTERS.length} setuju)${c.vetoed ? ', DIVETO agen risiko' : ''} → ${c.recommended ? 'DIREKOMENDASIKAN' : 'tidak direkomendasikan'}.`);
      emit({ type: 'votes', strategyId: c.id, votes: c.votes, consensus: c.consensus });
      strategies.push(publicStrategy(c, demo));
      await tick();
    }
  }
  step('vote', 'done', `${strategies.filter(s => s.recommended).length} strategi direkomendasikan`);
  step('approve', 'waiting', 'Menunggu persetujuan kamu');

  const context = Object.fromEntries(assets.map(a => [a, {
    quality: ctx[a].quality, source: ctx[a].source, technical: ctx[a].technical,
    regime: { regime: ctx[a].regime.regime, label: ctx[a].regime.label, mix: ctx[a].regime.mix, evidence: ctx[a].regime.evidence, held: ctx[a].regime.held },
    sentiment: { score: ctx[a].sentiment.score, label: ctx[a].sentiment.label, n: ctx[a].sentiment.n, available: ctx[a].sentiment.available, items: (ctx[a].sentiment.items || []).slice(0, 10), sources: ctx[a].sentiment.sources },
    prices: thinPrices(data[a].bars), regimeBands: regimeBands(data[a].bars, ctx[a].regimes), split: data[a].bars[splitIndex(data[a].bars, SPLIT)].time,
  }]));
  return { strategies, context, researchMap: ctx.map, candidates: candidates.length };
}

/** Contiguous regime segments for shading the backtest chart. */
function regimeBands(bars, regimes) {
  const out = [];
  let cur = null;
  for (let i = 0; i < bars.length; i++) {
    if (!regimes[i]) continue;
    if (!cur || cur.r !== regimes[i]) { cur = { r: regimes[i], t0: bars[i].time, t1: bars[i].time }; out.push(cur); }
    else cur.t1 = bars[i].time;
  }
  return out.filter(b => b.t1 - b.t0 >= 6 * 3600).map(b => [b.r, b.t0, b.t1]);
}

/** The strategy as stored and sent to the page (no signal arrays). */
export function publicStrategy(c, demo) {
  const asset = ASSETS[c.asset];
  return {
    id: c.id, asset: c.asset, family: c.family, familyName: FAMILIES[c.family].name, type: FAMILIES[c.family].type,
    params: c.params, regimeFilter: c.regimeFilter, paramText: describeParams(c), demo,
    metrics: c.metrics, is: c.is, oos: c.oos, mc: c.mc, jitter: { n: c.jitter.n, profitable: c.jitter.profitable, sharpeMedian: c.jitter.sharpeMedian, sharpeMin: c.jitter.sharpeMin },
    robustness: c.robustness, riskCheck: c.riskCheck, riskLevel: c.riskCheck.level,
    byRegime: c.byRegime, curve: c.curve, skipped: c.skipped,
    trades: c.trades.slice(-150).map(t => ({ d: t.dir, t0: t.t0, t1: t.t1, e: round(t.entry, asset.priceDecimals), x: round(t.exit, asset.priceDecimals), r: round(t.R, 2), why: t.reason })),
    votes: c.votes, consensus: c.consensus, yesCount: c.yesCount, vetoed: c.vetoed, recommended: c.recommended,
    score: c.score, rank: c.rank, explanation: c.explanation, regimeFilterAllows: REGIME_FILTERS[c.regimeFilter] ? [...REGIME_FILTERS[c.regimeFilter]] : 'all',
    status: 'proposed', createdAt: Date.now(),
  };
}
