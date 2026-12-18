/**
 * Market-regime detection agent: labels every H1 bar with one regime, from closed data only.
 *   HIGH_VOL   — ATR(14) more than 1.6× its 200-bar median (shock / news regime)
 *   TREND_UP   — ADX ≥ 22, efficiency ≥ 0.25, EMA50 rising
 *   TREND_DOWN — same, EMA50 falling
 *   RANGE      — everything else (low directional efficiency)
 * The thresholds follow the analyzer's lib/regime.js, adapted to one timeframe.
 */
import { ind } from './ind.js';
import { quantile } from './util.js';

export const REGIMES = ['TREND_UP', 'TREND_DOWN', 'RANGE', 'HIGH_VOL'];
export const REGIME_LABEL = { TREND_UP: 'Trend naik', TREND_DOWN: 'Trend turun', RANGE: 'Sideways / range', HIGH_VOL: 'Volatil tinggi' };

export function regimeSeries(bars) {
  const I = ind(bars);
  const A = I.adx(14).adx, er = I.er(20), e50 = I.ema(50), at = I.atr(14);
  const out = new Array(bars.length).fill(null);
  const win = [];
  for (let i = 0; i < bars.length; i++) {
    if (at[i] != null) { win.push(at[i]); if (win.length > 200) win.shift(); }
    if (A[i] == null || er[i] == null || e50[i] == null || i < 60) continue;
    const med = quantile(win, 0.5);
    const volRatio = med ? at[i] / med : 1;
    const slope = e50[i - 10] != null ? (e50[i] - e50[i - 10]) / at[i] : 0;
    if (volRatio > 1.6) out[i] = 'HIGH_VOL';
    else if (A[i] >= 22 && er[i] >= 0.25 && Math.abs(slope) > 0.3) out[i] = slope > 0 ? 'TREND_UP' : 'TREND_DOWN';
    else out[i] = 'RANGE';
  }
  return out;
}

/** The current regime with the evidence behind it, and the mix over the last 500 bars. */
export function currentRegime(bars) {
  const series = regimeSeries(bars);
  const I = ind(bars);
  const i = bars.length - 1;
  const at = I.atr(14), e50 = I.ema(50);
  const win = at.slice(-200).filter(v => v != null);
  const med = quantile(win, 0.5);
  const slope = e50[i - 10] != null ? (e50[i] - e50[i - 10]) / at[i] : 0;
  const mix = Object.fromEntries(REGIMES.map(r => [r, 0]));
  const recent = series.slice(-500).filter(Boolean);
  for (const r of recent) mix[r]++;
  for (const r of REGIMES) mix[r] = recent.length ? mix[r] / recent.length : 0;
  // persistence: how many bars the current label has held
  let held = 0;
  for (let j = i; j >= 0 && series[j] === series[i]; j--) held++;
  return {
    regime: series[i], label: REGIME_LABEL[series[i]] || '—', held,
    evidence: { adx: I.adx(14).adx[i], er: I.er(20)[i], volRatio: med ? at[i] / med : 1, emaSlopeAtr: slope },
    mix, series,
  };
}
