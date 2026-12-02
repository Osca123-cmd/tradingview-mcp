/**
 * Optional link to TradingView Desktop (CDP port 9222) through this repo's MCP core.
 * Used to read the user's chart symbol and to draw the analysis map on it.
 */
/* global AbortSignal */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as core from '../../src/core/index.js';
import { CDP_HOST, CDP_PORT, disconnect, evaluate, evaluateAsync, getChartApi, getClient, requireFinite } from '../../src/connection.js';
import { waitForChartRender } from '../../src/wait.js';

/**
 * If we connected while TradingView was still starting, the core may have latched onto a
 * non-chart window (e.g. the tooltip page). Drop the connection and retry once.
 */
async function onChart(fn) {
  try { return await fn(); } catch (e) {
    if (!/_activeChartWidgetWV|TradingViewApi|No TradingView chart/i.test(e.message)) throw e;
    try { await disconnect(); } catch { /* ignore */ }
    return fn();
  }
}

// ids of shapes this app drew, per symbol, persisted so a server restart can still clean them up
const STORE = fileURLToPath(new URL('../.drawn.json', import.meta.url));
let drawn = {};
try { drawn = JSON.parse(readFileSync(STORE, 'utf8')) || {}; } catch { drawn = {}; }
const saveDrawn = () => { try { writeFileSync(STORE, JSON.stringify(drawn)); } catch { /* read-only dir */ } };
const drawnCount = () => Object.values(drawn).reduce((n, ids) => n + ids.length, 0);

async function cdpReachable() {
  try {
    const r = await fetch(`http://${CDP_HOST}:${CDP_PORT}/json/version`, { signal: AbortSignal.timeout(1200) });
    return r.ok;
  } catch { return false; }
}

const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what} timeout`)), ms))]);

export async function status() {
  if (!(await cdpReachable())) return { connected: false, reason: 'TradingView Desktop tidak terdeteksi di port 9222' };
  try {
    const st = await withTimeout(onChart(() => core.chart.getState()), 8000, 'chart state');
    return { connected: true, symbol: st.symbol, resolution: st.resolution, drawn: drawnCount() };
  } catch (e) {
    return { connected: false, reason: e.message };
  }
}

/** Remove only the shapes this app drew on the symbol now shown (other symbols are kept for later). */
export async function clearOurDrawings() {
  const st = await onChart(() => core.chart.getState());
  const sym = String(st.symbol || '');
  const ids = drawn[sym] || [];
  const api = await getChartApi();
  const present = new Set(await evaluateAsync(`(function(){ return ${api}.getAllShapes().map(function(s){ return s.id; }); })()`) || []);
  let removed = 0;
  for (const id of ids) {
    if (!present.has(id)) continue; // user already deleted it
    try { await core.drawing.removeOne({ entity_id: id }); removed++; } catch { /* ignore */ }
  }
  delete drawn[sym];
  saveDrawn();
  return removed;
}

const LIMIT_RE = /Cannot create/i;
let currentSymbol = '';

/** Create one shape and wait for TradingView's answer (the id, or the refusal when the plan's drawing limit is hit). */
async function create({ shape, point, point2, overrides, text }) {
  const api = await getChartApi();
  const pts = [point, point2].filter(Boolean).map(p => ({ time: requireFinite(p.time, 'time'), price: requireFinite(p.price, 'price') }));
  const opts = JSON.stringify({ shape, overrides: overrides || {}, text: text || '' });
  const call = pts.length > 1
    ? `api.createMultipointShape(${JSON.stringify(pts)}, ${opts})`
    : `api.createShape(${JSON.stringify(pts[0])}, ${opts})`;
  const r = await evaluateAsync(`(async function(){ var api = ${api};
    try { var id = await ${call}; return { id: id || null }; } catch (e) { return { error: String(e && e.message || e) }; } })()`);
  if (r?.id) { (drawn[currentSymbol] ||= []).push(r.id); saveDrawn(); }
  return r || { error: 'no result' };
}

const GREEN = '#22c55e', RED = '#ef4444', BLUE = '#3b82f6', AMBER = '#f59e0b', GREY = '#94a3b8';

/**
 * Draw the analysis map on the active desktop chart, most important objects first.
 * TradingView plans cap the number of drawings per chart (10 on this account), so we stop at the
 * first refusal and report what was left out instead of failing silently.
 */
export async function drawAnalysis(a, { which = 'primary' } = {}) {
  if (!(await cdpReachable())) throw new Error('TradingView Desktop tidak terhubung (jalankan dengan --remote-debugging-port=9222)');
  const st = await onChart(() => core.chart.getState());
  const bare = (s) => String(s || '').split(':').pop().toUpperCase();
  if (bare(st.symbol) !== bare(a.symbol)) {
    await core.chart.setSymbol({ symbol: a.symbol });
  }
  currentSymbol = String((await onChart(() => core.chart.getState())).symbol || a.symbol);
  await clearOurDrawings();

  const now = Math.floor(Date.now() / 1000);
  const right = now + 6 * 3600;
  const queue = [];
  const zoneBox = (z, isBuy, tag, transp) => ({
    name: `${tag} ${z.tf}`,
    spec: {
      shape: 'rectangle', point: { time: z.time, price: z.high }, point2: { time: right, price: z.low },
      overrides: { color: isBuy ? GREEN : RED, backgroundColor: isBuy ? GREEN : RED, fillBackground: true, transparency: transp, linewidth: 1, showLabel: true, textColor: isBuy ? GREEN : RED, horzLabelsAlign: 'right', vertLabelsAlign: 'top', fontSize: 11 },
      text: `${tag} ${isBuy ? 'Demand' : 'Supply'} ${z.tf} ${z.low}-${z.high}`,
    },
  });
  const ray = (from, price, text, color, style = 0, width = 1) => ({
    name: text.split(' ')[0] === 'BUY' || text.split(' ')[0] === 'SELL' ? 'Entry' : text.split(' ')[0],
    spec: { shape: 'horizontal_ray', point: { time: from, price }, overrides: { linecolor: color, linewidth: width, linestyle: style, showLabel: true, textcolor: color, horzLabelsAlign: 'right', vertLabelsAlign: 'bottom', fontsize: 11 }, text },
  });

  const main = a.plans[a.plans.primary];
  const other = a.plans[a.plans.primary === 'buy' ? 'sell' : 'buy'];
  if (main) {
    const isBuy = main.dir === 'buy';
    const from = main.zone.time;
    const scale = main.scaleIn ? ` · scale-in ${main.scaleIn.map(s => s.price).join(' / ')}` : '';
    const tp1 = main.tps.find(t => t.label === 'TP1');
    const partial = main.tps.find(t => t.kind === 'partial');
    const ext = main.tps.filter(t => t.kind === 'extended');
    queue.push(zoneBox(main.zone, isBuy, isBuy ? 'BUY' : 'SELL', 80));
    queue.push(ray(from, main.entry, `${isBuy ? 'BUY' : 'SELL'} ${main.entry}${scale}`, BLUE, 0, 2));
    queue.push(ray(from, main.sl, `SL ${main.sl}`, RED, 2, 1));
    if (partial) queue.push(ray(from, partial.price, `TP0 partial ${partial.price} (1:${partial.rr})`, GREEN, 1, 1));
    if (tp1) queue.push(ray(from, tp1.price, `TP1 ${tp1.price} (1:${tp1.rr})`, GREEN, 0, 1));
    if (ext[0]) queue.push(ray(from, ext[0].price, `TP2 ${ext[0].price} (1:${ext[0].rr})`, GREY, 2, 1));
    if (main.backup) queue.push(zoneBox(main.backup, isBuy, 'Backup', 90));
  }
  if (which === 'both' && other) queue.push(zoneBox(other.zone, other.dir === 'buy', other.dir === 'buy' ? 'Alt BUY' : 'Alt SELL', 88));
  const ev = a.chart.overlays.m30.events.at(-1);
  if (ev) queue.push({ name: `${ev.type} M30`, spec: { shape: 'text', point: { time: ev.time, price: ev.level }, overrides: { color: ev.dir === 'bull' ? GREEN : RED, fontsize: 11, bold: true }, text: `${ev.type} M30 ${ev.level}` } });
  if (main) {
    const ext = main.tps.filter(t => t.kind === 'extended');
    if (ext[1]) queue.push(ray(main.zone.time, ext[1].price, `TP3 ${ext[1].price} (1:${ext[1].rr})`, GREY, 2, 1));
  }
  const fvg = a.chart.overlays.m30.fvgs.filter(g => Math.abs((g.top + g.bottom) / 2 - a.price) < a.timeframes.h4.atr * 1.5).at(-1);
  if (fvg) queue.push({ name: 'FVG M30', spec: { shape: 'rectangle', point: { time: fvg.time, price: fvg.top }, point2: { time: right, price: fvg.bottom }, overrides: { color: AMBER, backgroundColor: AMBER, fillBackground: true, transparency: 88, linewidth: 1, showLabel: true, textColor: AMBER, fontSize: 10 }, text: `FVG M30 ${fvg.dir === 'bull' ? '↑' : '↓'}` } });
  for (const lv of a.levels.filter(l => /^PD[HL]$/.test(l.name))) {
    queue.push(ray(now - 24 * 3600, lv.price, `${lv.name} ${lv.price}`, GREY, 1, 1));
  }

  const drawn = [], skipped = [];
  let limitHit = false, lastError = null;
  for (const item of queue) {
    if (limitHit) { skipped.push(item.name); continue; }
    const r = await create(item.spec);
    if (r.id) drawn.push(item.name);
    else if (LIMIT_RE.test(r.error || '')) { limitHit = true; skipped.push(item.name); }
    else { skipped.push(item.name); lastError = r.error; }
  }
  // a refused drawing opens TradingView's "Add more drawings" upgrade dialog — close it again
  if (limitHit) {
    await new Promise(r => setTimeout(r, 400));
    try { await core.ui.keyboard({ key: 'Escape' }); } catch { /* ignore */ }
  }
  return { drawn: drawn.length, names: drawn, skipped, limitHit, lastError, symbol: a.symbol };
}

/** PNG (base64) of the chart area: candles, price scale, time scale and the symbol legend; no side panels. */
async function captureChartArea() {
  await waitForChartRender().catch(() => {});
  const bounds = await evaluate(`(function () {
    var el = document.querySelector('.layout__area--center') || document.querySelector('.chart-container');
    if (!el) return null;
    var r = el.getBoundingClientRect();
    return r.width > 200 && r.height > 150 ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
  })()`);
  const client = await getClient();
  const { data } = await client.Page.captureScreenshot({ format: 'png', ...(bounds ? { clip: { ...bounds, scale: 1 } } : {}) });
  return data;
}

/**
 * Screenshot the desktop chart on H1 and M1 for the AI analyst, then put the chart back on
 * the timeframe it was on. Returns [{ tf, mediaType, data(base64), symbol }].
 */
export async function captureTimeframes(list = [{ tf: 'H1', res: '60' }, { tf: 'M1', res: '1' }]) {
  if (!(await cdpReachable())) throw new Error('TradingView Desktop tidak terhubung (jalankan dengan --remote-debugging-port=9222)');
  const st = await onChart(() => core.chart.getState());
  const original = String(st.resolution);
  const out = [];
  try {
    for (const { tf, res } of list) {
      await core.chart.setTimeframe({ timeframe: res });
      await new Promise(r => setTimeout(r, 1200)); // let candles, indicators and drawings repaint
      out.push({ tf, mediaType: 'image/png', data: await captureChartArea(), symbol: st.symbol });
    }
  } finally {
    try { await core.chart.setTimeframe({ timeframe: original }); } catch { /* best effort */ }
  }
  return out;
}
