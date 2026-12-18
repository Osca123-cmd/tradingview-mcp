/**
 * Bar-by-bar backtester + robustness tests.
 *
 * Rules (identical to the live runner):
 *   - signals are read on a closed bar, orders fill at the NEXT bar's open (no look-ahead)
 *   - size = equity × risk% ÷ stop distance (ATR × slAtr), capped by the asset's max leverage
 *   - stop-loss / take-profit checked inside each bar; if both are touched in one bar the stop wins (conservative)
 *   - a gap through the stop fills at the open, not at the stop
 *   - costs: spread, slippage and exchange fee on both sides
 *   - after N losing trades in one UTC day no new trade opens until the next day (daily loss limit)
 */
import { ind } from './ind.js';
import { regimeSeries, REGIMES } from './regime.js';
import { strategySignals, sanitizeParams } from './strategies.js';
import { mean, std, quantile, floorStep, dayKey, rng } from './util.js';

export const DEFAULT_RISK = { riskPct: 0.02, maxDailyLosses: 6 };

export function backtest(bars, spec, asset, opts = {}) {
  const { from = 0, to = bars.length, startEquity = asset.startEquity, riskPct = DEFAULT_RISK.riskPct,
    maxDailyLosses = DEFAULT_RISK.maxDailyLosses } = opts;
  const regimes = opts.regimes || regimeSeries(bars);
  const sig = opts.sig || strategySignals(bars, spec, regimes);
  const at = ind(bars).atr(14);
  const p = spec.params;
  const half = asset.spread / 2;

  let equity = startEquity, pos = null, haltedDay = null;
  const lossesByDay = {};
  const trades = [], skipped = { size: 0, dailyLimit: 0, short: 0 };
  const curve = [];
  let peak = startEquity, maxDD = 0;

  const close = (i, px, reason) => {
    const fill = pos.dir > 0 ? px - half - px * asset.slippagePct : px + half + px * asset.slippagePct;
    const gross = (fill - pos.entry) * pos.dir * pos.qty;
    const fee = fill * pos.qty * asset.feePct;
    const pnl = gross - fee - pos.fee;
    equity += gross - fee; // entry fee was already paid at entry
    const day = dayKey(bars[i].time * 1000);
    if (pnl < 0) {
      lossesByDay[day] = (lossesByDay[day] || 0) + 1;
      if (lossesByDay[day] >= maxDailyLosses) haltedDay = day;
    }
    trades.push({
      dir: pos.dir, i0: pos.i0, i1: i, t0: bars[pos.i0].time, t1: bars[i].time, entry: pos.entry, exit: fill,
      sl: pos.sl, tp: pos.tp, qty: pos.qty, pnl, R: pnl / pos.risk, reason, regime: pos.regime, bars: i - pos.i0,
    });
    pos = null;
  };

  const start = Math.max(1, from);
  for (let i = start; i < to; i++) {
    const b = bars[i];
    // 1) orders decided on bar i-1's close fill at bar i's open
    if (pos && ((pos.dir > 0 && sig.exitL[i - 1]) || (pos.dir < 0 && sig.exitS[i - 1]))) close(i, b.open, 'EXIT');
    const e = sig.entry[i - 1];
    if (!pos && e && at[i - 1] && i < to - 1) {
      const day = dayKey(b.time * 1000);
      if (e < 0 && !asset.allowShort) skipped.short++;
      else if (haltedDay === day) skipped.dailyLimit++;
      else {
        const slDist = at[i - 1] * p.slAtr, tpDist = at[i - 1] * p.tpAtr;
        const entry = e > 0 ? b.open + half + b.open * asset.slippagePct : b.open - half - b.open * asset.slippagePct;
        const riskAmt = equity * riskPct;
        let qty = riskAmt / (slDist + half * 2 + entry * (asset.feePct * 2 + asset.slippagePct));
        qty = Math.min(qty, (equity * asset.maxLeverage) / entry);
        qty = floorStep(qty, asset.qtyStep);
        if (qty < asset.minQty || equity <= 0) skipped.size++;
        else {
          const fee = entry * qty * asset.feePct;
          equity -= fee;
          pos = {
            dir: e, i0: i, entry, qty, fee, risk: qty * slDist + fee * 2 || riskAmt,
            sl: entry - e * slDist, tp: entry + e * tpDist, regime: regimes[i - 1],
          };
        }
      }
    }
    // 2) stop-loss / take-profit inside the bar (stop first when both are touched)
    if (pos) {
      const hitSL = pos.dir > 0 ? b.low <= pos.sl : b.high >= pos.sl;
      const hitTP = pos.dir > 0 ? b.high >= pos.tp : b.low <= pos.tp;
      if (hitSL) close(i, pos.dir > 0 ? Math.min(b.open, pos.sl) : Math.max(b.open, pos.sl), 'SL');
      else if (hitTP) close(i, pos.dir > 0 ? Math.max(b.open, pos.tp) : Math.min(b.open, pos.tp), 'TP');
      else if (i - pos.i0 >= p.maxHold) close(i, b.close, 'TIME');
    }
    // 3) mark to market
    const mtm = pos ? equity + (b.close - pos.entry) * pos.dir * pos.qty : equity;
    peak = Math.max(peak, mtm);
    maxDD = Math.max(maxDD, peak ? (peak - mtm) / peak : 0);
    curve.push({ t: b.time, eq: mtm });
  }
  if (pos) close(to - 1, bars[to - 1].close, 'END');
  if (curve.length) curve[curve.length - 1].eq = equity;

  return { trades, curve, skipped, metrics: metrics(trades, curve, startEquity, maxDD, asset), byRegime: byRegime(trades) };
}

export function metrics(trades, curve, startEquity, maxDD, asset) {
  const end = curve.length ? curve.at(-1).eq : startEquity;
  const rets = [];
  for (let i = 1; i < curve.length; i++) rets.push(curve[i].eq / curve[i - 1].eq - 1);
  const sd = std(rets);
  const years = curve.length / asset.annualBars;
  const wins = trades.filter(t => t.pnl > 0);
  const gw = wins.reduce((s, t) => s + t.pnl, 0);
  const gl = -trades.filter(t => t.pnl <= 0).reduce((s, t) => s + t.pnl, 0);
  const totalReturn = end / startEquity - 1;
  return {
    trades: trades.length,
    totalReturn,
    cagr: years > 0.05 && end > 0 ? (end / startEquity) ** (1 / years) - 1 : totalReturn,
    maxDD,
    sharpe: sd ? (mean(rets) / sd) * Math.sqrt(asset.annualBars) : 0,
    winRate: trades.length ? wins.length / trades.length : 0,
    profitFactor: gl ? gw / gl : (gw ? 99 : 0),
    avgR: trades.length ? mean(trades.map(t => t.R)) : 0,
    avgBars: trades.length ? mean(trades.map(t => t.bars)) : 0,
    exposure: curve.length ? trades.reduce((s, t) => s + t.bars, 0) / curve.length : 0,
    years, endEquity: end,
  };
}

export function byRegime(trades) {
  const out = {};
  for (const r of REGIMES) {
    const ts = trades.filter(t => t.regime === r);
    out[r] = { n: ts.length, winRate: ts.length ? ts.filter(t => t.pnl > 0).length / ts.length : 0, avgR: ts.length ? mean(ts.map(t => t.R)) : 0, pnl: ts.reduce((s, t) => s + t.pnl, 0) };
  }
  const ranked = REGIMES.filter(r => out[r].n >= 3).sort((a, b) => out[b].avgR - out[a].avgR);
  return { stats: out, best: ranked[0] || null, worst: ranked.length > 1 ? ranked.at(-1) : null };
}

/** Monte Carlo: resample the trade R-multiples (with replacement) to see the drawdowns the same edge could produce. */
export function monteCarlo(trades, riskPct, runs = 400, seed = 11) {
  if (trades.length < 5) return null;
  const rand = rng(seed), Rs = trades.map(t => t.R), dds = [], finals = [];
  for (let k = 0; k < runs; k++) {
    let eq = 1, peak = 1, dd = 0;
    for (let j = 0; j < Rs.length; j++) {
      eq *= Math.max(0, 1 + Rs[Math.floor(rand() * Rs.length)] * riskPct);
      peak = Math.max(peak, eq); dd = Math.max(dd, (peak - eq) / peak);
    }
    dds.push(dd); finals.push(eq - 1);
  }
  return {
    runs, ddMedian: quantile(dds, 0.5), dd95: quantile(dds, 0.95), ret5: quantile(finals, 0.05), ret50: quantile(finals, 0.5),
    pLoss: finals.filter(f => f < 0).length / runs, pRuin: dds.filter(d => d > 0.3).length / runs,
  };
}

/** Parameter neighbourhood: does the edge survive ±20% changes, or is it one lucky setting? */
export function jitterTest(bars, spec, asset, { n = 8, seed = 5, regimes, ...opts } = {}) {
  const rand = rng(seed), runs = [];
  for (let k = 0; k < n; k++) {
    const params = {};
    for (const [key, v] of Object.entries(spec.params)) params[key] = v * (0.8 + rand() * 0.4);
    const s2 = { ...spec, params: sanitizeParams(spec.family, params) };
    const m = backtest(bars, s2, asset, { ...opts, regimes }).metrics;
    runs.push({ sharpe: m.sharpe, ret: m.totalReturn, pf: m.profitFactor });
  }
  return { n, profitable: runs.filter(r => r.ret > 0).length / n, sharpeMedian: quantile(runs.map(r => r.sharpe), 0.5), sharpeMin: Math.min(...runs.map(r => r.sharpe)), runs };
}

/** In-sample / out-of-sample split (walk-forward): the generator only ever looked at the first part. */
export function splitIndex(bars, frac = 0.7) { return Math.floor(bars.length * frac); }

/** Robustness score 0..100 from OOS, neighbourhood and Monte Carlo evidence. */
export function robustnessScore({ is, oos, jitter, mc }) {
  let s = 0;
  if (oos.trades >= 8) s += 10;
  if (oos.totalReturn > 0) s += 20;
  if (oos.sharpe > 0.5) s += 10;
  if (is.sharpe > 0 && oos.sharpe > is.sharpe * 0.5) s += 15; // OOS keeps at least half the IS Sharpe
  s += Math.round(25 * (jitter?.profitable ?? 0));
  if (mc) { if (mc.dd95 < 0.25) s += 10; if (mc.pLoss < 0.3) s += 10; }
  return Math.min(100, s);
}

/** Downsample an equity curve for the browser. */
export function thinCurve(curve, max = 360) {
  if (curve.length <= max) return curve.map(c => [c.t, Math.round(c.eq * 100) / 100]);
  const step = curve.length / max, out = [];
  for (let k = 0; k < max; k++) { const c = curve[Math.floor(k * step)]; out.push([c.t, Math.round(c.eq * 100) / 100]); }
  const l = curve.at(-1); out.push([l.t, Math.round(l.eq * 100) / 100]);
  return out;
}
