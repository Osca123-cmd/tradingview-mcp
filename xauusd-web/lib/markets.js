/**
 * The instruments the agents trade. Each market has its own TradingView feeds, price scale, magic number
 * and trading hours; the MT5 EA on a chart is matched to a market by its symbol name (XAUUSD, XAUUSDm,
 * GOLD … / BTCUSD, BTCUSDm, BITCOIN …) or by the EA's own `Market` input.
 *
 * unit: price scale against gold. The engine's absolute constants (zone width, SL buffer, gaps between
 * layers …) were tuned on gold in dollars; BTC moves ≈ 50× more dollars per candle, so they are scaled.
 */
import { SYMBOLS as GOLD_FEEDS } from './symbols.js';

export const MARKETS = {
  XAUUSD: {
    id: 'XAUUSD', name: 'Gold (XAUUSD)', short: 'XAU',
    feeds: GOLD_FEEDS.map(f => f.id), defaultFeed: 'OANDA:XAUUSD',
    unit: 1, roundStep: 50, maxOffset: 50, digits: 2,
    magic: 240777, maxSpread: 0.6, tradesWeekend: false,
    newsCurrencies: ['USD'],
    match: /XAU|GOLD/i,
  },
  BTCUSD: {
    id: 'BTCUSD', name: 'Bitcoin (BTCUSD)', short: 'BTC',
    feeds: ['BITSTAMP:BTCUSD', 'COINBASE:BTCUSD', 'BINANCE:BTCUSDT', 'KRAKEN:BTCUSD', 'BITFINEX:BTCUSD', 'PEPPERSTONE:BTCUSD', 'CAPITALCOM:BTCUSD'],
    defaultFeed: 'BITSTAMP:BTCUSD',
    unit: 50, roundStep: 1000, maxOffset: 1500, digits: 2,
    magic: 240778, maxSpread: 60, tradesWeekend: true,
    newsCurrencies: ['USD'],
    match: /BTC|XBT|BITCOIN/i,
  },
};

export const MARKET_IDS = Object.keys(MARKETS);

/** Which market an EA belongs to: its `Market` input first, then the chart symbol's name. */
export function marketFor(symbolName, hint) {
  const h = String(hint || '').toUpperCase();
  if (MARKETS[h]) return MARKETS[h];
  return Object.values(MARKETS).find(m => m.match.test(String(symbolName || ''))) || null;
}
