/* global AbortSignal */
/** TradingView technical ratings (the "Technicals" gauge) from TradingView's public scanner. */

const TFS = ['5', '30', '240', '1D'];

function label(v) {
  if (v == null) return null;
  if (v > 0.5) return 'Strong Buy';
  if (v > 0.1) return 'Buy';
  if (v >= -0.1) return 'Neutral';
  if (v >= -0.5) return 'Sell';
  return 'Strong Sell';
}

export async function getRatings(symbol) {
  const cols = [];
  for (const tf of TFS) {
    const sfx = tf === '1D' ? '' : `|${tf}`;
    cols.push(`Recommend.All${sfx}`, `Recommend.MA${sfx}`, `Recommend.Other${sfx}`);
  }
  for (const market of ['cfd', 'forex', 'global']) {
    try {
      const res = await fetch(`https://scanner.tradingview.com/${market}/scan`, {
        method: 'POST',
        // text/plain keeps browser requests "simple" (the scanner's CORS preflight doesn't allow Content-Type)
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify({ symbols: { tickers: [symbol] }, columns: cols }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) continue;
      const j = await res.json();
      const d = j?.data?.[0]?.d;
      if (!d) continue;
      const out = {};
      TFS.forEach((tf, i) => {
        const all = d[i * 3], ma = d[i * 3 + 1], osc = d[i * 3 + 2];
        out[tf] = { all, ma, osc, label: label(all), maLabel: label(ma), oscLabel: label(osc) };
      });
      return out;
    } catch { /* try next market */ }
  }
  return null;
}

/** Latest price of a TradingView symbol from the scanner (works cross-origin from a static page). */
export async function getLastPrice(symbol) {
  for (const market of ['cfd', 'forex', 'global']) {
    try {
      const res = await fetch(`https://scanner.tradingview.com/${market}/scan`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify({ symbols: { tickers: [symbol] }, columns: ['close'] }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) continue;
      const close = (await res.json())?.data?.[0]?.d?.[0];
      if (Number.isFinite(close)) return close;
    } catch { /* try next market */ }
  }
  return null;
}
