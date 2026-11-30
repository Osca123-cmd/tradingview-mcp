/**
 * Walk-forward backtest of the analyzer's primary plan, split by market regime.
 *
 * Every 2 hours of history the engine is re-run on closed candles only (no look-ahead).
 * If its primary plan is grade A/B, viable and near price, the order is simulated on M30 bars
 * (M30 stands in for M5, so entries are coarser than live):
 *   - limit entries (trend / breakout): order lives 12h; cancelled if TP1 trades first or never filled
 *   - confirm entries (range): wait for the zone touch + an M30 rejection close, enter on that close
 *   - same-bar SL + TP counts as a loss (conservative)
 *   - 50% closed at TP1 then SL to break-even, rest at the last target or after 2 days
 *   - spread cost 0.3 points per trade
 * A "fixed 1:1.5, no management" variant runs on the same entries as a baseline.
 * Zones are evaluated independently (each traded at most once) so results don't hinge on trade sequencing.
 */
import { fetchCandles } from './tvfeed.js';
import { analyze } from './engine.js';

const SPREAD = 0.3;
const STEP = 4;            // M30 bars between re-analyses (2h)
const ORDER_TTL = 24;      // M30 bars an order stays alive (12h)
const MAX_HOLD = 96;       // M30 bars before a trade is closed at market (2 days)
export const GROUPS = ['TREND_STRONG', 'TREND', 'RANGE', 'BREAKOUT', 'CHOP'];

function upTo(bars, tfSec, now, keep) {
  // binary search last bar closed by `now`
  let lo = 0, hi = bars.length - 1, ans = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (bars[mid].time + tfSec <= now) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  return ans < 0 ? [] : bars.slice(Math.max(0, ans - keep + 1), ans + 1);
}

function stats(list, key = 'R') {
  const n = list.length;
  if (!n) return { n: 0 };
  const sum = list.reduce((a, t) => a + t[key], 0);
  const wins = list.filter(t => t[key] > 0);
  const gw = wins.reduce((a, t) => a + t[key], 0);
  const gl = -list.filter(t => t[key] <= 0).reduce((a, t) => a + t[key], 0);
  let peak = 0, eq = 0, dd = 0;
  for (const t of list) { eq += t[key]; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); }
  return { n, win: wins.length / n, avg: sum / n, total: sum, pf: gl ? gw / gl : Infinity, maxDD: dd };
}


/**
 * @param {string} SYMBOL
 * @param {{cfg?:object, mode?:'auto'|'limit'|'confirm', fetcher?:Function}} opts
 *   fetcher: candle source with tvfeed.fetchCandles' signature (the static site passes Gate.io)
 */
export async function runBacktest(SYMBOL, { cfg: CFG = {}, mode: MODE = 'auto', fetcher = fetchCandles } = {}) {
  const feed = await fetcher(SYMBOL, [
    { key: 'd1', tf: '1D', count: 800 },
    { key: 'h4', tf: '240', count: 4000 },
    { key: 'm30', tf: '30', count: 5000 },
  ], { timeoutMs: 60000 });
  const { d1, h4, m30 } = feed.series;
  if (!m30?.length || m30.length < 800 || !h4?.length) throw new Error('Data historis TradingView tidak cukup untuk backtest');

  function simulate(plan, i, mode) {
    const isBuy = plan.dir === 'buy';
    const s = isBuy ? 1 : -1;
    const p = { ...plan, tps: plan.tps.map(t => ({ ...t })) };
    const tp1 = p.tps.find(t => t.label === 'TP1');
    // "missed" only makes sense when TP1 lies beyond the current price (price ran to target without us);
    // when TP1 sits between price and the zone, price has to pass it on the way down to the zone anyway
    const canMiss = (tp1.price - m30[i].close) * s > 0;
    // wait for the fill
    let fill = -1;
    if (mode === 'confirm') {
      // price must reach the zone, then an M30 candle must reject it (close back out in our direction)
      let touched = -1, extreme = null;
      for (let j = i + 1; j < Math.min(m30.length - 1, i + 1 + ORDER_TTL); j++) {
        const b = m30[j], prev = m30[j - 1];
        if (canMiss && touched < 0 && (isBuy ? b.high >= tp1.price : b.low <= tp1.price)) return { outcome: 'missed', end: j };
        if (isBuy ? b.low <= p.zone.high : b.high >= p.zone.low) { if (touched < 0) touched = j; }
        if (touched < 0) continue;
        extreme = extreme == null ? (isBuy ? b.low : b.high) : (isBuy ? Math.min(extreme, b.low) : Math.max(extreme, b.high));
        if (isBuy ? b.close < p.sl : b.close > p.sl) return { outcome: 'invalid', end: j };
        const body = Math.abs(b.close - b.open), range = b.high - b.low || 1e-9;
        const reject = isBuy
          ? b.close > b.open && (b.close > prev.high || (Math.min(b.open, b.close) - b.low) / range > 0.5) && body / range > 0.3
          : b.close < b.open && (b.close < prev.low || (b.high - Math.max(b.open, b.close)) / range > 0.5) && body / range > 0.3;
        if (reject) {
          p.entry = b.close;
          p.sl = isBuy ? Math.min(p.sl, extreme - p.buffer) : Math.max(p.sl, extreme + p.buffer);
          const risk2 = Math.abs(p.entry - p.sl);
          for (const t of p.tps) t.rr = ((t.price - p.entry) * s) / risk2;
          if (tp1.rr < 1.2) return { outcome: 'skip-rr', end: j };
          fill = j + 1; // in at this close, managed from the next bar
          break;
        }
      }
      if (fill < 0) return { outcome: 'unfilled', end: Math.min(m30.length - 1, i + ORDER_TTL) };
    } else {
      for (let j = i + 1; j < Math.min(m30.length, i + 1 + ORDER_TTL); j++) {
        const b = m30[j];
        const touched = isBuy ? b.low <= p.entry : b.high >= p.entry;
        const ranAway = canMiss && (isBuy ? b.high >= tp1.price : b.low <= tp1.price);
        if (touched) { fill = j; break; }
        if (ranAway) return { outcome: 'missed', end: j };
      }
      if (fill < 0) return { outcome: 'unfilled', end: Math.min(m30.length - 1, i + ORDER_TTL) };
    }
    const risk = Math.abs(p.entry - p.sl);
    const finalTp = [...p.tps].reverse().find(t => t.kind === 'extended') || tp1;
    const cost = SPREAD / risk;
  
    const rr = (price) => ((price - p.entry) * s) / risk;
    const hitSL = (b, sl) => (isBuy ? b.low <= sl : b.high >= sl);
    const hitTP = (b, tp) => (isBuy ? b.high >= tp : b.low <= tp);
  
    // adaptive plan: 50% at TP1, SL→BE, rest at final target
    let R = 0, half = false, sl = p.sl, end = fill, outcome = 'timeout';
    // baseline: all-out at 1.5R or SL
    let base = null;
    const baseTp = p.entry + s * 1.5 * risk;
    for (let j = fill; j < Math.min(m30.length, fill + MAX_HOLD); j++) {
      const b = m30[j];
      if (base == null) {
        if (hitSL(b, p.sl)) base = -1; else if ((mode === 'confirm' || j > fill) && hitTP(b, baseTp)) base = 1.5;
      }
      end = j;
      if (!half) {
        if (hitSL(b, sl)) { R = -1; outcome = 'loss'; break; }
        if ((mode === 'confirm' || j > fill) && hitTP(b, tp1.price)) {
          half = true; R += 0.5 * tp1.rr; sl = p.entry;
          if (finalTp === tp1) { R += 0.5 * tp1.rr; outcome = 'tp1'; break; }
          if (hitTP(b, finalTp.price)) { R += 0.5 * finalTp.rr; outcome = 'tp2'; break; }
          continue;
        }
      } else {
        if (hitSL(b, sl)) { outcome = 'tp1+be'; break; }
        if (hitTP(b, finalTp.price)) { R += 0.5 * finalTp.rr; outcome = 'tp2'; break; }
      }
    }
    if (outcome === 'timeout') R += (half ? 0.5 : 1) * rr(m30[end].close);
    if (base == null) base = rr(m30[end].close);
    return { outcome, end, R: R - cost, baseR: base - cost, filled: true, tp1hit: half || outcome === 'tp1', risk };
  }
  
  
  const trades = [];
  const skipped = {};
  const zoneState = new Map();
  const regimeTime = {};
  const t0 = Date.now();
  let i = 400;
  while (i < m30.length - 2) {
    const now = m30[i].time + 1800;
    const series = { d1: upTo(d1, 86400, now, 150), h4: upTo(h4, 14400, now, 400), m30: m30.slice(Math.max(0, i - 399), i + 1) };
    if (series.h4.length < 250) { i += STEP; continue; }
    let a;
    try { a = analyze(series, null, SYMBOL, { now, lite: true, cfg: CFG }); } catch { i += STEP; continue; }
    regimeTime[a.regime.type] = (regimeTime[a.regime.type] || 0) + 1;
    const p = a.plans[a.plans.primary];
    const ok = p && p.viable && p.grade !== 'C' && p.status !== 'warning' && p.status !== 'skip'
      && (p.zone.dist ?? 0) <= a.atrH4 * 1.5 && p.tps.some(t => t.label === 'TP1');
    if (!ok) { i += STEP; continue; }
    // each zone is judged on its own (no "one position at a time" path dependency):
    // skip a zone while its order/trade is live, and trade a zone only once (fresh-zone rule)
    const key = `${p.dir}:${Math.round(p.zone.low)}:${Math.round(p.zone.high)}`;
    if (zoneState.get(key) === 'done' || (zoneState.get(key) ?? -1) > i) { i += STEP; continue; }
    const mode = MODE === 'auto' ? (p.entryMode || 'limit') : MODE;
    const r = simulate(p, i, mode);
    skipped[r.outcome] = (skipped[r.outcome] || 0) + 1;
    zoneState.set(key, r.filled ? 'done' : r.end);
    if (r.filled) trades.push({ time: now, regime: a.regime.type, dir: p.dir, role: p.role, grade: p.grade, mode, ...r });
    i += STEP;
  }
  trades.sort((x, y) => x.time - y.time);
  
    const groups = GROUPS;
  const report = { symbol: SYMBOL, from: m30[400].time, to: m30.at(-1).time, ms: Date.now() - t0, regimeTime, all: stats(trades), base: stats(trades, 'baseR'), byRegime: {} };
  for (const g of groups) report.byRegime[g] = { adaptive: stats(trades.filter(t => t.regime === g)), baseline: stats(trades.filter(t => t.regime === g), 'baseR') };
  const cut = m30[400 + Math.floor((m30.length - 400) * 0.6)].time;
  report.split = { cut, inSample: stats(trades.filter(t => t.time < cut)), outSample: stats(trades.filter(t => t.time >= cut)) };
  for (const g of groups) { report.byRegime[g].in = stats(trades.filter(t => t.regime === g && t.time < cut)); report.byRegime[g].out = stats(trades.filter(t => t.regime === g && t.time >= cut)); }
  report.byGrade = { A: stats(trades.filter(t => t.grade === 'A')), B: stats(trades.filter(t => t.grade === 'B')) };
  report.outcomes = trades.reduce((m, t) => { m[t.outcome] = (m[t.outcome] || 0) + 1; return m; }, {});
  
    report.mode = MODE;
  report.cfg = CFG;
  report.bars = { d1: d1.length, h4: h4.length, m30: m30.length };
  report.signals = skipped;
  return report;
}

/** Human-readable report (Indonesian) for the CLI. */
export function formatReport(report) {
  const groups = GROUPS;
  const { regimeTime } = report;
  const cut = report.split.cut;
  const lines = [];
  const log = (...a) => lines.push(a.join(' '));
  log(`[mode ${report.mode}] ${report.symbol}: D1 ${report.bars.d1}, H4 ${report.bars.h4}, M30 ${report.bars.m30} bar — ${new Date(report.from * 1000).toISOString().slice(0, 10)} s/d ${new Date(report.to * 1000).toISOString().slice(0, 10)}`);
  const f = (s) => s.n ? `${String(s.n).padStart(3)} trade | win ${(s.win * 100).toFixed(0).padStart(3)}% | avg ${s.avg >= 0 ? '+' : ''}${s.avg.toFixed(2)}R | total ${s.total >= 0 ? '+' : ''}${s.total.toFixed(1)}R | PF ${Number.isFinite(s.pf) ? s.pf.toFixed(2) : '∞'} | maxDD ${s.maxDD.toFixed(1)}R` : '  0 trade';
  const totalSteps = Object.values(regimeTime).reduce((a, b) => a + b, 0);
  log(`Waktu di tiap kondisi: ${groups.map(g => `${g} ${(((regimeTime[g] || 0) / totalSteps) * 100).toFixed(0)}%`).join(', ')}`);
  log(`\nSEMUA     adaptive: ${f(report.all)}`);
  log(`          baseline: ${f(report.base)}   (TP tetap 1:1.5, tanpa manajemen)`);
  for (const g of groups) {
    log(`${g.padEnd(13)} adaptive: ${f(report.byRegime[g].adaptive)}`);
    log(`${''.padEnd(13)} baseline: ${f(report.byRegime[g].baseline)}`);
  }
  log(`\nIn-sample  (s/d ${new Date(cut * 1000).toISOString().slice(0, 10)}): ${f(report.split.inSample)}`);
  log(`Out-sample (setelahnya):      ${f(report.split.outSample)}`);
  for (const g of groups) {
    log(`  ${g.padEnd(13)} in:  ${f(report.byRegime[g].in)}`);
    log(`  ${''.padEnd(13)} out: ${f(report.byRegime[g].out)}`);
  }
  log(`Grade A: ${f(report.byGrade.A)}\nGrade B: ${f(report.byGrade.B)}`);
  log('Semua sinyal:', JSON.stringify(report.signals));
  log('Hasil:', JSON.stringify(report.outcomes), `| ${report.ms} ms`);
  return lines.join('\n');
}
