/**
 * Tradable assets of the lab, with the cost model the backtest uses and the venue the execution agent routes to.
 *   XAUUSD → OANDA v20 (practice = testnet, fxtrade = live), CFD: long and short.
 *   BTCUSDT → Binance Spot (testnet.binance.vision = testnet, api.binance.com = live), spot: long only.
 */
export const ASSETS = {
  XAUUSD: {
    id: 'XAUUSD', name: 'Emas (XAUUSD)', short: 'XAU', tvSymbol: 'OANDA:XAUUSD',
    spread: 0.30, feePct: 0, slippagePct: 0.00005,
    annualBars: 24 * 5 * 52, // H1 bars per year (FX hours)
    allowShort: true, maxLeverage: 20, qtyStep: 1, minQty: 1, priceDecimals: 2,
    venue: 'OANDA v20 (XAU_USD)', broker: 'oanda', demoStart: 2650, demoVol: 0.0016, startEquity: 10000,
  },
  BTCUSDT: {
    id: 'BTCUSDT', name: 'Bitcoin (BTCUSDT)', short: 'BTC', tvSymbol: 'BINANCE:BTCUSDT',
    spread: 0, feePct: 0.001, slippagePct: 0.0002, // Binance spot taker 0.1% per side
    annualBars: 24 * 365,
    allowShort: false, maxLeverage: 1, qtyStep: 0.00001, minQty: 0.00001, priceDecimals: 2,
    venue: 'Binance Spot', broker: 'binance', demoStart: 96000, demoVol: 0.0055, startEquity: 10000,
  },
};
export const ASSET_IDS = Object.keys(ASSETS);
export const TIMEFRAME = { label: 'H1', tv: '60', seconds: 3600 };
