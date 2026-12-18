/**
 * Market data ingest.
 *   Demo:  a seeded regime-switching simulator (trend up / trend down / range / volatile) so the whole lab runs
 *          offline and instantly. Clearly labelled synthetic — never used for paper or live decisions.
 *   Paper / Live: H1 candles from the TradingView chart feed (OANDA:XAUUSD, BINANCE:BTCUSDT), with Binance's
 *          public klines as the BTC fallback.
 */
import { fetchCandles, closedOnly } from '../tvfeed.js';
import { ASSETS, TIMEFRAME } from './assets.js';
import { rng, gauss } from './util.js';

const REGIMES = [
  { key: 'up', drift: +0.11, volMul: 0.9, stay: 0.992 },   // drift in units of the asset's hourly volatility
  { key: 'down', drift: -0.11, volMul: 1.0, stay: 0.99 },
  { key: 'range', drift: 0, volMul: 0.7, stay: 0.99, revert: 0.06 },
  { key: 'volatile', drift: 0, volMul: 2.1, stay: 0.95 },
];

/** A continuing synthetic H1 price process. `next()` returns one closed bar. */
export function createSimulator(assetId, { seed = 7, startTime = Date.UTC(2026, 0, 5) } = {}) {
  const a = ASSETS[assetId];
  const rand = rng(seed + (assetId === 'BTCUSDT' ? 1000 : 0));
  let price = a.demoStart, t = startTime / 1000, reg = 2, anchor = price;
  const step = () => {
    const r = REGIMES[reg];
    if (rand() > r.stay) { reg = Math.floor(rand() * REGIMES.length); anchor = price; }
    const vol = a.demoVol * r.volMul;
    // intrabar path of 4 sub-steps gives realistic highs / lows
    const open = price;
    let hi = open, lo = open, p = open;
    for (let k = 0; k < 4; k++) {
      // fat tails: an occasional 3x shock
      const shock = rand() < 0.01 ? 3 : 1;
      let ret = (r.drift * a.demoVol) / 4 + (vol / 2) * shock * gauss(rand);
      if (r.revert) ret += (r.revert / 4) * Math.log(anchor / p);
      p *= Math.exp(ret);
      hi = Math.max(hi, p); lo = Math.min(lo, p);
    }
    price = p;
    t += TIMEFRAME.seconds;
    const vol0 = assetId === 'BTCUSDT' ? 400 : 9000;
    return {
      time: t, open: +open.toFixed(2), high: +hi.toFixed(2), low: +lo.toFixed(2), close: +p.toFixed(2),
      volume: Math.round(vol0 * (0.6 + rand() * 0.8) * r.volMul), _sim: r.key,
    };
  };
  return { next: step, get price() { return price; } };
}

/** History + a live continuation for Demo mode. */
export function demoMarket(assetId, bars = 2600, seed = 7) {
  const sim = createSimulator(assetId, { seed });
  const hist = Array.from({ length: bars }, () => sim.next());
  return { bars: hist, sim };
}

async function binanceKlines(limit, fetchFn = fetch) {
  const url = `https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1h&limit=${Math.min(1000, limit)}`;
  const res = await fetchFn(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Binance klines HTTP ${res.status}`);
  const rows = await res.json();
  return rows.map(k => ({ time: k[0] / 1000, open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] }));
}

/**
 * Real H1 candles (closed bars only).
 * @returns {Promise<{bars:object[], source:string}>}
 */
export async function realMarket(assetId, count = 3000, { fetcher = fetchCandles, fetchFn = fetch } = {}) {
  const a = ASSETS[assetId];
  let bars = null, source = null, err = null;
  try {
    const feed = await fetcher(a.tvSymbol, [{ key: 'h1', tf: TIMEFRAME.tv, count }], { timeoutMs: 30000 });
    bars = feed.series.h1;
    source = `TradingView chart feed (${a.tvSymbol})`;
  } catch (e) { err = e; }
  if ((!bars || bars.length < 300) && assetId === 'BTCUSDT') {
    try { bars = await binanceKlines(count, fetchFn); source = 'Binance public klines (BTCUSDT 1h)'; } catch (e) { err = e; }
  }
  if (!bars || bars.length < 300) throw new Error(`Data ${a.name} tidak tersedia: ${err?.message || 'kurang dari 300 candle'}`);
  // `last` = newest (possibly still forming) bar: its close is the current price
  return { bars: closedOnly(bars, TIMEFRAME.seconds), source, last: bars.at(-1) };
}

/** Data-quality report the Market Data agent shows (gaps, flat bars, bad highs/lows). */
export function qualityReport(bars) {
  let gaps = 0, bad = 0, flat = 0;
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i];
    if (b.time - bars[i - 1].time > TIMEFRAME.seconds * 3.5) gaps++; // weekends are 48h+, counted as gaps but expected for gold
    if (b.high < Math.max(b.open, b.close) || b.low > Math.min(b.open, b.close)) bad++;
    if (b.high === b.low) flat++;
  }
  const from = bars[0]?.time, to = bars.at(-1)?.time;
  return { bars: bars.length, from, to, days: (to - from) / 86400, gaps, bad, flat, ok: bars.length >= 500 && bad === 0 };
}
