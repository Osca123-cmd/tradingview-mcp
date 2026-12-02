/* global document, window, requestAnimationFrame, LightweightCharts */
/**
 * Fallback "screenshot" when TradingView Desktop isn't reachable (phone, GitHub Pages):
 * draw the H1 / M1 candles with TradingView's lightweight-charts off-screen and snapshot
 * the canvas, with a legend naming symbol, timeframe and data source so the analyst can read it.
 */

const TZ = -new Date().getTimezoneOffset() * 60; // show local time on the time axis
const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

/**
 * @param bars [{time, open, high, low, close}] oldest first (unix seconds)
 * @returns {Promise<{mediaType, data, url}>}
 */
export async function snapshotChart({ bars, symbol, tf, source, width = 1400, height = 820 }) {
  if (!window.LightweightCharts) throw new Error('Library chart belum termuat');
  if (!bars?.length) throw new Error(`Tidak ada data candle ${tf}`);
  const host = document.createElement('div');
  host.style.cssText = `position:fixed;left:-20000px;top:0;width:${width}px;height:${height}px;`;
  document.body.appendChild(host);
  const chart = LightweightCharts.createChart(host, {
    width, height,
    layout: { background: { color: '#0f1318' }, textColor: '#c9d1d9', fontSize: 14, fontFamily: 'Arial, sans-serif' },
    grid: { vertLines: { color: 'rgba(60,70,85,.35)' }, horzLines: { color: 'rgba(60,70,85,.35)' } },
    rightPriceScale: { borderColor: '#2a3240', scaleMargins: { top: 0.12, bottom: 0.06 } },
    timeScale: { borderColor: '#2a3240', timeVisible: true, secondsVisible: false, rightOffset: 4 },
    crosshair: { mode: 2 },
  });
  try {
    const series = chart.addCandlestickSeries({
      upColor: '#26a69a', downColor: '#ef5350', borderUpColor: '#26a69a', borderDownColor: '#ef5350', wickUpColor: '#26a69a', wickDownColor: '#ef5350',
      priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
    });
    series.setData(bars.map(b => ({ time: b.time + TZ, open: b.open, high: b.high, low: b.low, close: b.close })));
    chart.timeScale().fitContent();
    await frame();
    const canvas = chart.takeScreenshot();
    const ctx = canvas.getContext('2d');
    const k = canvas.width / width; // takeScreenshot renders at devicePixelRatio
    const last = bars.at(-1);
    const legend = `${symbol} · ${tf} · O ${last.open.toFixed(2)} H ${last.high.toFixed(2)} L ${last.low.toFixed(2)} C ${last.close.toFixed(2)}`;
    ctx.fillStyle = 'rgba(15,19,24,.85)';
    ctx.fillRect(0, 0, Math.min(canvas.width, 980 * k), 58 * k);
    ctx.fillStyle = '#e9b949'; ctx.font = `bold ${Math.round(22 * k)}px Arial, sans-serif`;
    ctx.fillText(legend, 14 * k, 27 * k);
    ctx.fillStyle = '#8b95a4'; ctx.font = `${Math.round(14 * k)}px Arial, sans-serif`;
    ctx.fillText(source, 14 * k, 49 * k);
    const url = canvas.toDataURL('image/png');
    return { mediaType: 'image/png', data: url.split(',')[1], url };
  } finally {
    chart.remove();
    host.remove();
  }
}
