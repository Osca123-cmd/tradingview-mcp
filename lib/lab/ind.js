/**
 * Indicator set the lab's agents share. One pass per bar series, cached per series so 50+ candidates
 * re-use the same arrays. Re-exports the analyzer's EMA / RSI / ATR / MACD / ADX.
 */
import { ema, rsi, atr, macd, adx } from '../indicators.js';
export { ema, rsi, atr, macd, adx };

export function sma(values, n) {
  const out = new Array(values.length).fill(null);
  let s = 0;
  for (let i = 0; i < values.length; i++) {
    s += values[i];
    if (i >= n) s -= values[i - n];
    if (i >= n - 1) out[i] = s / n;
  }
  return out;
}

export function bollinger(values, n = 20, k = 2) {
  const mid = sma(values, n);
  const up = new Array(values.length).fill(null), lo = up.slice(), bw = up.slice();
  for (let i = n - 1; i < values.length; i++) {
    let v = 0;
    for (let j = i - n + 1; j <= i; j++) v += (values[j] - mid[i]) ** 2;
    const sd = Math.sqrt(v / n);
    up[i] = mid[i] + k * sd; lo[i] = mid[i] - k * sd; bw[i] = mid[i] ? (up[i] - lo[i]) / mid[i] : null;
  }
  return { mid, up, lo, bw };
}

/** Highest high / lowest low of the n bars BEFORE i (so a close above it is a breakout). */
export function donchian(bars, n) {
  const hi = new Array(bars.length).fill(null), lo = hi.slice();
  for (let i = n; i < bars.length; i++) {
    let h = -Infinity, l = Infinity;
    for (let j = i - n; j < i; j++) { if (bars[j].high > h) h = bars[j].high; if (bars[j].low < l) l = bars[j].low; }
    hi[i] = h; lo[i] = l;
  }
  return { hi, lo };
}

/** Kaufman efficiency ratio per bar. */
export function efficiency(closes, n = 20) {
  const out = new Array(closes.length).fill(null);
  for (let i = n; i < closes.length; i++) {
    let path = 0;
    for (let j = i - n + 1; j <= i; j++) path += Math.abs(closes[j] - closes[j - 1]);
    out[i] = path ? Math.abs(closes[i] - closes[i - n]) / path : 0;
  }
  return out;
}

/** Rolling percentile rank of x[i] among the previous n values (0..1). */
export function pctRank(values, n) {
  const out = new Array(values.length).fill(null);
  for (let i = n; i < values.length; i++) {
    if (values[i] == null) continue;
    let below = 0, cnt = 0;
    for (let j = i - n; j < i; j++) if (values[j] != null) { cnt++; if (values[j] < values[i]) below++; }
    out[i] = cnt ? below / cnt : null;
  }
  return out;
}

const cache = new WeakMap();
/** Memoised indicator getter for one bar array: ind(bars).ema(50), ind(bars).rsi(14) … */
export function ind(bars) {
  let c = cache.get(bars);
  if (!c) { c = new Map(); cache.set(bars, c); }
  const closes = c.get('closes') || (c.set('closes', bars.map(b => b.close)), c.get('closes'));
  const memo = (key, fn) => { if (!c.has(key)) c.set(key, fn()); return c.get(key); };
  return {
    closes,
    ema: (n) => memo(`ema${n}`, () => ema(closes, n)),
    sma: (n) => memo(`sma${n}`, () => sma(closes, n)),
    rsi: (n) => memo(`rsi${n}`, () => rsi(closes, n)),
    atr: (n = 14) => memo(`atr${n}`, () => atr(bars, n)),
    adx: (n = 14) => memo(`adx${n}`, () => adx(bars, n)),
    macd: (f = 12, s = 26, g = 9) => memo(`macd${f}.${s}.${g}`, () => macd(closes, f, s, g)),
    bb: (n = 20, k = 2) => memo(`bb${n}.${k}`, () => bollinger(closes, n, k)),
    donchian: (n) => memo(`dc${n}`, () => donchian(bars, n)),
    er: (n = 20) => memo(`er${n}`, () => efficiency(closes, n)),
    bwRank: (n = 20, k = 2, look = 120) => memo(`bwr${n}.${k}.${look}`, () => pctRank(bollinger(closes, n, k).bw, look)),
  };
}
