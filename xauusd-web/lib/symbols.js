/**
 * Broker XAUUSD feeds available on TradingView (checked 2026-12-01), plus price-shift helpers.
 * scanner: true = the TradingView scanner also returns a live price for it, which the static
 * (GitHub Pages) build needs to sync its Gate.io XAUT candles to that broker.
 */

export const SYMBOLS = [
  { id: 'OANDA:XAUUSD', scanner: true, name: 'OANDA' },
  { id: 'TVC:GOLD', scanner: true, name: 'TVC Gold (CFD)' },
  { id: 'FOREXCOM:XAUUSD', scanner: true, name: 'FOREX.com' },
  { id: 'PEPPERSTONE:XAUUSD', scanner: true, name: 'Pepperstone' },
  { id: 'ICMARKETS:XAUUSD', name: 'IC Markets' },
  { id: 'FX:XAUUSD', scanner: true, name: 'FXCM' },
  { id: 'VANTAGE:XAUUSD', name: 'Vantage' },
  { id: 'FPMARKETS:XAUUSD', name: 'FP Markets' },
  { id: 'EIGHTCAP:XAUUSD', scanner: true, name: 'Eightcap' },
  { id: 'TICKMILL:XAUUSD', name: 'Tickmill' },
  { id: 'FXPRO:XAUUSD', name: 'FxPro' },
  { id: 'CAPITALCOM:XAUUSD', name: 'Capital.com' },
  { id: 'BLACKBULL:XAUUSD', scanner: true, name: 'BlackBull' },
  { id: 'FUSIONMARKETS:XAUUSD', name: 'Fusion Markets' },
  { id: 'THINKMARKETS:XAUUSD', name: 'ThinkMarkets' },
  { id: 'EASYMARKETS:XAUUSD', scanner: true, name: 'easyMarkets' },
  { id: 'SKILLING:XAUUSD', scanner: true, name: 'Skilling' },
  { id: 'SAXO:XAUUSD', scanner: true, name: 'Saxo' },
  { id: 'DARWINEX:XAUUSD', name: 'Darwinex' },
  { id: 'GBEBROKERS:XAUUSD', name: 'GBE brokers' },
];

export const MAX_OFFSET = 50; // dollars; anything bigger is a typo, not a broker difference

/** Shift every OHLC price by `off` (broker calibration). Times and volumes are untouched. */
export function shiftSeries(series, off) {
  if (!off) return series;
  const out = {};
  for (const [k, bars] of Object.entries(series)) {
    out[k] = (bars || []).map(b => ({ ...b, open: b.open + off, high: b.high + off, low: b.low + off, close: b.close + off }));
  }
  return out;
}
