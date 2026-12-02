/**
 * Gate.io candles for XAUT/USDT (Tether Gold: one token = one troy ounce of gold).
 * Gate's public API allows cross-origin requests, so this source works straight from a
 * static page (GitHub Pages), where TradingView's chart feed refuses the connection.
 * XAUT tracks spot gold closely but is not a broker XAUUSD feed: a few dollars apart and it
 * keeps trading on weekends.
 */

const API = 'https://api.gateio.ws/api/v4/spot/candlesticks';
const INTERVAL = { '1': ['1m', 60], '5': ['5m', 300], '30': ['30m', 1800], '60': ['1h', 3600], '240': ['4h', 14400], '1D': ['1d', 86400] };
const PAGE = 1000; // Gate's max points per request

async function page(pair, interval, to) {
  const url = `${API}?currency_pair=${encodeURIComponent(pair)}&interval=${interval}&limit=${PAGE}${to ? `&to=${to}` : ''}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Gate.io ${res.status}`);
  const rows = await res.json();
  if (!Array.isArray(rows)) throw new Error('Gate.io: respons tidak dikenal');
  // [time, quote volume, close, high, low, open, base volume, window closed]
  return rows.map(r => ({ time: Number(r[0]), open: Number(r[5]), high: Number(r[3]), low: Number(r[4]), close: Number(r[2]), volume: Number(r[6]) }));
}

async function history(pair, tf, count) {
  const [interval, sec] = INTERVAL[tf] || [];
  if (!interval) throw new Error(`timeframe ${tf} tidak didukung Gate.io`);
  let bars = await page(pair, interval);
  while (bars.length < count) {
    const older = await page(pair, interval, bars[0].time - sec);
    const fresh = older.filter(b => b.time < bars[0].time);
    if (!fresh.length) break;
    bars = fresh.concat(bars);
  }
  return bars.slice(-count);
}

/** Same shape as tvfeed.fetchCandles: { symbolInfo, series: { [key]: bars } } */
export async function fetchGateCandles(symbol, specs) {
  const pair = String(symbol).split(':').pop();
  const out = await Promise.all(specs.map(s => history(pair, s.tf, s.count)));
  const series = {};
  specs.forEach((s, i) => { series[s.key] = out[i]; });
  return { symbolInfo: { description: 'Tether Gold (XAUT) / USDT', exchange: 'Gate.io' }, series };
}
