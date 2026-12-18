/**
 * Strategy families the generation agent draws from. Each one turns closed H1 bars into
 *   entry[i]  = +1 (open long at bar i+1's open), -1 (open short), 0
 *   exitL[i], exitS[i] = 1 when the rule says leave a long / short at bar i+1's open
 * Every strategy also carries ATR stop-loss / take-profit multiples and a regime filter; the backtest and the
 * live runner both use these, so what was tested is exactly what trades.
 */
import { ind } from './ind.js';
import { regimeSeries } from './regime.js';

const R = (lo, hi, int = true) => ({ lo, hi, int });

export const FAMILIES = {
  ema_cross: {
    name: 'EMA Crossover + filter ADX', type: 'trend', research: ['trend', 'momentum'],
    space: { fast: R(8, 30), slow: R(40, 120), adxMin: R(15, 30) },
    regimes: 'trend',
    thesis: 'Mengikuti trend: masuk saat EMA cepat memotong EMA lambat dan ADX menunjukkan arah yang kuat.',
    signals(bars, p) {
      const I = ind(bars), f = I.ema(p.fast), s = I.ema(p.slow), A = I.adx(14).adx;
      return loop(bars.length, (i, o) => {
        if (f[i - 1] == null || s[i - 1] == null) return;
        const up = f[i] > s[i] && f[i - 1] <= s[i - 1], dn = f[i] < s[i] && f[i - 1] >= s[i - 1];
        if (up && A[i] >= p.adxMin) o.entry[i] = 1;
        if (dn && A[i] >= p.adxMin) o.entry[i] = -1;
        if (f[i] < s[i]) o.exitL[i] = 1;
        if (f[i] > s[i]) o.exitS[i] = 1;
      });
    },
  },
  donchian: {
    name: 'Donchian Breakout (gaya Turtle)', type: 'breakout', research: ['trend', 'breakout'],
    space: { n: R(20, 120), exitN: R(10, 60) },
    regimes: 'all',
    thesis: 'Breakout: beli saat harga menembus high N candle, jual saat menembus low N candle; keluar di channel lebih pendek.',
    signals(bars, p) {
      const I = ind(bars), d = I.donchian(p.n), x = I.donchian(Math.min(p.exitN, p.n));
      return loop(bars.length, (i, o) => {
        if (d.hi[i] == null) return;
        const c = bars[i].close;
        if (c > d.hi[i]) o.entry[i] = 1;
        else if (c < d.lo[i]) o.entry[i] = -1;
        if (c < x.lo[i]) o.exitL[i] = 1;
        if (c > x.hi[i]) o.exitS[i] = 1;
      });
    },
  },
  tsmom: {
    name: 'Time-Series Momentum', type: 'trend', research: ['momentum', 'trend', 'crypto'],
    space: { look: R(48, 480), thr: R(0.5, 3, false) },
    regimes: 'all',
    thesis: 'Momentum deret waktu: arah return L jam terakhir (dinormalisasi ATR) cenderung berlanjut.',
    signals(bars, p) {
      const I = ind(bars), at = I.atr(14), c = I.closes;
      return loop(bars.length, (i, o) => {
        if (i < p.look + 1 || at[i] == null) return;
        const m = (c[i] - c[i - p.look]) / (at[i] * Math.sqrt(p.look));
        const mp = (c[i - 1] - c[i - 1 - p.look]) / (at[i - 1] * Math.sqrt(p.look));
        if (m > p.thr / 4 && mp <= p.thr / 4) o.entry[i] = 1;
        if (m < -p.thr / 4 && mp >= -p.thr / 4) o.entry[i] = -1;
        if (m < 0) o.exitL[i] = 1;
        if (m > 0) o.exitS[i] = 1;
      });
    },
  },
  rsi_mr: {
    name: 'RSI Mean Reversion (beli koreksi searah trend)', type: 'meanrev', research: ['reversal', 'meanrev'],
    space: { len: R(2, 14), lo: R(10, 35), hi: R(65, 90), trendLen: R(100, 300) },
    regimes: 'range',
    thesis: 'Reversal jangka pendek: beli saat RSI oversold di atas EMA panjang, jual saat overbought di bawahnya; keluar saat RSI kembali ke 50.',
    signals(bars, p) {
      const I = ind(bars), r = I.rsi(p.len), t = I.ema(p.trendLen), c = I.closes;
      return loop(bars.length, (i, o) => {
        if (r[i] == null || t[i] == null) return;
        if (r[i] < p.lo && c[i] > t[i]) o.entry[i] = 1;
        if (r[i] > p.hi && c[i] < t[i]) o.entry[i] = -1;
        if (r[i] > 50) o.exitL[i] = 1;
        if (r[i] < 50) o.exitS[i] = 1;
      });
    },
  },
  bb_squeeze: {
    name: 'Bollinger Squeeze Breakout', type: 'breakout', research: ['volatility', 'breakout'],
    space: { n: R(14, 40), k: R(1.5, 2.5, false), q: R(0.1, 0.35, false) },
    regimes: 'all',
    thesis: 'Volatilitas berkontraksi lalu berekspansi: setelah bandwidth Bollinger di persentil rendah, ikuti close pertama di luar band.',
    signals(bars, p) {
      const I = ind(bars), b = I.bb(p.n, p.k), rank = I.bwRank(p.n, p.k, 120), c = I.closes;
      return loop(bars.length, (i, o) => {
        if (rank[i - 1] == null || b.up[i] == null) return;
        const squeezed = Math.min(rank[i - 1], rank[i - 2] ?? 1, rank[i - 3] ?? 1) <= p.q;
        if (squeezed && c[i] > b.up[i]) o.entry[i] = 1;
        if (squeezed && c[i] < b.lo[i]) o.entry[i] = -1;
        if (c[i] < b.mid[i]) o.exitL[i] = 1;
        if (c[i] > b.mid[i]) o.exitS[i] = 1;
      });
    },
  },
  macd_trend: {
    name: 'MACD Momentum + EMA200', type: 'trend', research: ['momentum', 'trend'],
    space: { fast: R(8, 16), slow: R(20, 40), sig: R(6, 12), trendLen: R(120, 300) },
    regimes: 'trend',
    thesis: 'Momentum MACD searah trend besar: histogram berbalik positif di atas EMA panjang = long, sebaliknya short.',
    signals(bars, p) {
      const I = ind(bars), m = I.macd(p.fast, Math.max(p.slow, p.fast + 6), p.sig), t = I.ema(p.trendLen), c = I.closes;
      return loop(bars.length, (i, o) => {
        const h = m.hist[i], hp = m.hist[i - 1];
        if (h == null || hp == null || t[i] == null) return;
        if (h > 0 && hp <= 0 && c[i] > t[i]) o.entry[i] = 1;
        if (h < 0 && hp >= 0 && c[i] < t[i]) o.entry[i] = -1;
        if (h < 0) o.exitL[i] = 1;
        if (h > 0) o.exitS[i] = 1;
      });
    },
  },
};

/** Parameters every strategy shares. */
export const COMMON_SPACE = { slAtr: R(1, 3, false), tpAtr: R(1.5, 5, false), maxHold: R(24, 240) };
export const REGIME_FILTERS = {
  all: null,
  trend: new Set(['TREND_UP', 'TREND_DOWN']),
  range: new Set(['RANGE']),
  calm: new Set(['TREND_UP', 'TREND_DOWN', 'RANGE']),
};

function loop(n, fn) {
  const o = { entry: new Int8Array(n), exitL: new Uint8Array(n), exitS: new Uint8Array(n) };
  for (let i = 1; i < n; i++) fn(i, o);
  return o;
}

/** Entry/exit arrays for a strategy spec, with its regime filter applied to entries. */
export function strategySignals(bars, spec, regimes = regimeSeries(bars)) {
  const fam = FAMILIES[spec.family];
  if (!fam) throw new Error(`Strategi ${spec.family} tidak dikenal`);
  const sig = fam.signals(bars, spec.params);
  const allow = REGIME_FILTERS[spec.regimeFilter || 'all'];
  if (allow) for (let i = 0; i < sig.entry.length; i++) if (sig.entry[i] && !allow.has(regimes[i])) sig.entry[i] = 0;
  return sig;
}

/** Clamp a parameter set into its family's space (used for user edits and jitter). */
export function sanitizeParams(family, params) {
  const space = { ...FAMILIES[family].space, ...COMMON_SPACE };
  const out = {};
  for (const [k, r] of Object.entries(space)) {
    let v = Number(params?.[k]);
    if (!Number.isFinite(v)) v = (r.lo + r.hi) / 2;
    v = Math.min(r.hi, Math.max(r.lo, v));
    out[k] = r.int ? Math.round(v) : Math.round(v * 100) / 100;
  }
  if (family === 'ema_cross' && out.slow <= out.fast + 5) out.slow = Math.min(space.slow.hi, out.fast + 20);
  return out;
}

export function sampleParams(family, rand) {
  const space = { ...FAMILIES[family].space, ...COMMON_SPACE };
  const p = {};
  for (const [k, r] of Object.entries(space)) p[k] = r.lo + (r.hi - r.lo) * rand();
  if (p.tpAtr < p.slAtr * 1.2) p.tpAtr = p.slAtr * (1.2 + rand());
  return sanitizeParams(family, p);
}

export function describeParams(spec) {
  const p = spec.params;
  const f = {
    ema_cross: `EMA ${p.fast}/${p.slow}, ADX ≥ ${p.adxMin}`,
    donchian: `channel ${p.n} bar, keluar ${p.exitN} bar`,
    tsmom: `lookback ${p.look} jam, ambang ${p.thr}`,
    rsi_mr: `RSI(${p.len}) < ${p.lo} / > ${p.hi}, EMA${p.trendLen}`,
    bb_squeeze: `BB(${p.n}, ${p.k}), squeeze ≤ persentil ${Math.round(p.q * 100)}`,
    macd_trend: `MACD ${p.fast}/${p.slow}/${p.sig}, EMA${p.trendLen}`,
  }[spec.family];
  return `${f} · SL ${p.slAtr}×ATR · TP ${p.tpAtr}×ATR · maks ${p.maxHold} jam`;
}
