/**
 * Static mode (GitHub Pages): no server, so analysis and backtest run in the browser.
 * Candles: Gate.io XAUT/USDT (TradingView's chart feed refuses non-TradingView origins).
 * Ratings: TradingView scanner for OANDA:XAUUSD (it allows cross-origin requests).
 * The build copies ../lib next to this file as ./lib.
 */
import { analyze, TFS } from './lib/engine.js';
import { getRatings } from './lib/scanner.js';
import { fetchGateCandles } from './lib/gate.js';
import { runBacktest } from './lib/backtest.js';

export const SYMBOLS = [{ id: 'GATE:XAUT_USDT', name: 'XAUT/USDT Gate.io (token emas, 24/7)' }];
const RATINGS_SYMBOL = 'OANDA:XAUUSD';

export async function analyzeNow(symbol) {
  const t0 = Date.now();
  const specs = Object.entries(TFS).map(([key, t]) => ({ key, tf: t.tv, count: t.count }));
  const [feed, ratings] = await Promise.all([fetchGateCandles(symbol, specs), getRatings(RATINGS_SYMBOL).catch(() => null)]);
  const result = analyze(feed.series, ratings, symbol);
  result.source = {
    feed: 'Gate.io XAUT/USDT (token emas; bisa selisih beberapa dolar dari XAUUSD broker dan tetap bergerak di akhir pekan)',
    ratings: ratings ? 'TradingView scanner (OANDA:XAUUSD)' : 'tidak tersedia',
    description: feed.symbolInfo.description, exchange: feed.symbolInfo.exchange, missing: [],
  };
  result.tookMs = Date.now() - t0;
  return result;
}

const cache = {};
export function backtest(symbol) {
  cache[symbol] ||= runBacktest(symbol, { fetcher: fetchGateCandles }).catch((e) => { delete cache[symbol]; throw e; });
  return cache[symbol];
}
