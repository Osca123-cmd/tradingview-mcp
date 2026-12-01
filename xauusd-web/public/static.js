/**
 * Static mode (GitHub Pages): no server, so analysis and backtest run in the browser.
 * Candles: Gate.io XAUT/USDT (TradingView's chart feed refuses non-TradingView origins), shifted onto
 * the chosen broker's XAUUSD price from the TradingView scanner so levels match the broker chart.
 * The build copies ../lib next to this file as ./lib.
 */
import { analyze, TFS } from './lib/engine.js';
import { getRatings, getLastPrice } from './lib/scanner.js';
import { fetchGateCandles } from './lib/gate.js';
import { runBacktest } from './lib/backtest.js';
import { SYMBOLS as ALL, shiftSeries } from './lib/symbols.js';

export const SYMBOLS = ALL.filter(s => s.scanner);
const GATE = 'GATE:XAUT_USDT';

/**
 * @param symbol broker feed to sync to (e.g. OANDA:XAUUSD)
 * @param offset extra MetaTrader calibration in dollars
 */
export async function analyzeNow(symbol, offset = 0) {
  const t0 = Date.now();
  const specs = Object.entries(TFS).map(([key, t]) => ({ key, tf: t.tv, count: t.count }));
  const [feed, ratings, brokerPrice] = await Promise.all([
    fetchGateCandles(GATE, specs),
    getRatings(symbol).catch(() => null),
    getLastPrice(symbol).catch(() => null),
  ]);
  const xaut = feed.series.m5.at(-1)?.close;
  if (brokerPrice == null || xaut == null) throw new Error(`Harga ${symbol} tidak bisa diambil untuk sinkronisasi — coba feed lain`);
  const sync = Math.round((brokerPrice - xaut) * 100) / 100; // XAUT → broker XAUUSD
  const result = analyze(shiftSeries(feed.series, sync + offset), ratings, symbol);
  result.offset = offset;
  result.sync = { from: 'XAUT/USDT Gate.io', shift: sync, brokerPrice };
  result.source = {
    feed: `Candle Gate.io XAUT/USDT, disinkronkan ke harga ${symbol} (${sync >= 0 ? '+' : ''}${sync} dolar)`,
    ratings: ratings ? `TradingView scanner (${symbol})` : 'tidak tersedia',
    description: 'Gold spot / U.S. dollar (disinkronkan)', exchange: symbol.split(':')[0], missing: [],
  };
  result.tookMs = Date.now() - t0;
  return result;
}

let bt = null;
/** Backtest runs on XAUT itself; results are in R, so the broker shift does not change them. */
export function backtest() {
  bt ||= runBacktest(GATE, { fetcher: fetchGateCandles }).catch((e) => { bt = null; throw e; });
  return bt;
}
