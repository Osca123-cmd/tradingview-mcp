/**
 * XAUUSD Analyzer — local web app.
 *   node xauusd-web/server.js   →  http://127.0.0.1:8790
 * Data: TradingView chart feed (candles) + TradingView scanner (technical ratings).
 * Optional: TradingView Desktop via CDP to read your chart symbol and draw the analysis on it.
 *
 * Online / public mode (XAU_PUBLIC=1, or automatically on Replit): listens on 0.0.0.0:$PORT,
 * TradingView Desktop features are switched off, only the listed feeds are accepted and
 * analyses are cached briefly so visitors can't hammer TradingView through this server.
 */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, dirname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchCandles } from './lib/tvfeed.js';
import { getRatings } from './lib/scanner.js';
import { analyze, TFS } from './lib/engine.js';
import { runBacktest } from './lib/backtest.js';
import { SYMBOLS, shiftSeries, MAX_OFFSET } from './lib/symbols.js';
import Anthropic from '@anthropic-ai/sdk';
import { streamAnalysis, describeError, validate, MODEL } from './lib/vision.js';
import { createHub } from './lib/bot.js';
import { MARKETS } from './lib/markets.js';
import { timingSafeEqual } from 'node:crypto';

const PUBLIC_MODE = process.env.XAU_PUBLIC === '1' || !!process.env.REPL_ID;
const HOST = process.env.HOST || (PUBLIC_MODE ? '0.0.0.0' : '127.0.0.1');
const PORT = Number(process.env.PORT) || 8790;
const ANALYZE_TTL = PUBLIC_MODE ? 20000 : 0; // ms an analysis is reused per symbol

// the Desktop bridge needs this repo's CDP core; load it only for local use
const desktop = PUBLIC_MODE ? null : await import('./lib/desktop.js');
const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), 'public');
const SYMBOL_RE = /^[A-Z0-9_]{1,20}:[A-Z0-9_.!]{1,20}$/;

// ---- auto trading (MT5 EA bridge). Online mode needs BOT_TOKEN, since the page and the EA reach it over the internet.
const LOOPBACK = ['127.0.0.1', '::1', 'localhost'].includes(HOST);
const bot = PUBLIC_MODE && !process.env.BOT_TOKEN ? null
  : createHub({ dir: process.env.BOT_DIR || join(dirname(fileURLToPath(import.meta.url)), '.bot') });
// MT5's WebRequest only reaches ports 80 / 443, so the EA gets its own listener on 80 (BRIDGE_PORT=0 turns it off)
const BRIDGE_PORT = Number(process.env.BRIDGE_PORT ?? (PUBLIC_MODE ? 0 : 80));


const lastAnalysis = new Map();
const inflight = new Map(); // symbol -> { at, promise } (public-mode cache)
const allowed = (symbol) => SYMBOL_RE.test(symbol) && (!PUBLIC_MODE || SYMBOLS.some(x => x.id === symbol));
const backtests = new Map(); // symbol -> { at, promise }
const BT_TTL = 6 * 3600 * 1000;

function getBacktest(symbol) {
  const hit = backtests.get(symbol);
  if (hit && Date.now() - hit.at < BT_TTL) return hit.promise;
  const promise = runBacktest(symbol).catch((e) => { backtests.delete(symbol); throw e; });
  backtests.set(symbol, { at: Date.now(), promise });
  return promise;
}

/**
 * @param offset broker calibration in dollars (MetaTrader price minus feed price); shifts every level.
 * The desktop drawing keeps the unshifted copy, because TradingView's chart shows the feed's own prices.
 */
async function runAnalysis(symbol, offset = 0) {
  const specs = Object.entries(TFS).map(([key, t]) => ({ key, tf: t.tv, count: t.count }));
  const [feed, ratings] = await Promise.all([fetchCandles(symbol, specs), getRatings(symbol).catch(() => null)]);
  const missing = specs.filter(s => !feed.series[s.key]?.length).map(s => TFS[s.key].label);
  if (missing.includes('H4') || missing.includes('M30') || missing.includes('M5')) {
    throw new Error(`Data TradingView tidak lengkap (${missing.join(', ')} kosong) — coba lagi atau ganti feed`);
  }
  const result = analyze(shiftSeries(feed.series, offset), ratings, symbol);
  result.offset = offset;
  result.source = {
    feed: 'TradingView chart feed (data.tradingview.com)',
    ratings: ratings ? 'TradingView scanner' : 'tidak tersedia',
    description: feed.symbolInfo?.description, exchange: feed.symbolInfo?.exchange,
    missing,
  };
  lastAnalysis.set(symbol, offset ? analyze(feed.series, ratings, symbol) : result);
  return result;
}

function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

async function readJson(req, limit = 1e5) {
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > limit) throw new Error('Data terlalu besar'); }
  return raw ? JSON.parse(raw) : {};
}

// a key typed in the page wins; otherwise the server's own credentials (local use only)
const serverHasKey = () => !PUBLIC_MODE && !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);

async function aiAnalyze(req, res) {
  const body = await readJson(req, 16e6);
  const mode = body.mode, images = body.images;
  try { validate(mode, images); } catch (e) { return send(res, 400, { error: e.message }); }
  const pageKey = String(req.headers['x-anthropic-key'] || '').trim();
  if (!pageKey && !serverHasKey()) return send(res, 401, { error: 'API key Anthropic belum diisi — buka Pengaturan dan tempel API key kamu.' });
  const client = new Anthropic(pageKey ? { apiKey: pageKey } : {});
  // newline-delimited JSON events: {t:"text",v}, {t:"done",...}, {t:"error",v}
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  const emit = (o) => res.write(JSON.stringify(o) + '\n');
  // stop paying for tokens when the page cancels or closes
  const ctrl = new AbortController();
  res.on('close', () => { if (!res.writableEnded) ctrl.abort(); });
  try {
    const info = await streamAnalysis(client, mode, images, (t) => emit({ t: 'text', v: t }), { signal: ctrl.signal });
    emit({ t: 'done', ...info });
  } catch (e) {
    if (ctrl.signal.aborted) return res.end();
    console.error('[xauusd-web] ai', e?.status || '', e?.message);
    emit({ t: 'error', v: describeError(Anthropic, e) });
  }
  res.end();
}

function tokenOk(req) {
  const got = Buffer.from(String(req.headers['x-bot-token'] || ''));
  const want = Buffer.from(bot.token);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** /api/bridge/* (the EA) and /api/bot/* (the dashboard). Returns false when the path isn't ours. */
async function handleBot(req, res, url) {
  const p = url.pathname;
  if (!p.startsWith('/api/bridge/') && !p.startsWith('/api/bot/')) return false;
  if (!bot) { send(res, 503, { error: 'Auto trading mati di versi online — set BOT_TOKEN di server' }); return true; }

  if (p === '/api/bridge/sync' && req.method === 'POST') {
    if (!tokenOk(req)) { send(res, 401, 'ERR|token salah\n', 'text/plain; charset=utf-8'); return true; }
    const body = await readJson(req, 5e5);
    send(res, 200, bot.sync(body), 'text/plain; charset=utf-8');
    return true;
  }
  if (p.startsWith('/api/bridge/')) { send(res, 404, { error: 'not found' }); return true; }

  // dashboard: a token when reachable from outside; locally, only our own host name (blocks DNS rebinding)
  const local = LOOPBACK && !PUBLIC_MODE;
  if (!local && !tokenOk(req)) { send(res, 401, { error: 'Token bot salah / belum diisi' }); return true; }
  if (local && !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(String(req.headers.host))) { send(res, 403, { error: 'forbidden' }); return true; }

  if (p === '/api/bot/ping') send(res, 200, { ok: true });
  else if (p === '/api/bot/status') send(res, 200, { ...bot.status({ withToken: local }), bridgePort: BRIDGE_PORT, local });
  else if (p === '/api/bot/settings' && req.method === 'POST') {
    const body = await readJson(req);
    const m = body.market && MARKETS[body.market];
    if (body.market && !m) send(res, 400, { error: 'Market tidak dikenal' });
    else if (PUBLIC_MODE && m && body.feed && !m.feeds.includes(body.feed)) send(res, 400, { error: 'Feed tidak ada di daftar' });
    else send(res, 200, { ok: true, status: bot.updateSettings(body) });
  }
  else if (p === '/api/bot/close-all' && req.method === 'POST') {
    const body = await readJson(req);
    bot.closeAll(MARKETS[body.market] ? body.market : undefined);
    send(res, 200, { ok: true });
  }
  else if (p === '/api/bot/analyze' && req.method === 'POST') {
    const body = await readJson(req);
    await bot.analyzeNow(MARKETS[body.market] ? body.market : undefined);
    send(res, 200, { ok: true });
  }
  else if (p === '/api/bot/telegram-test' && req.method === 'POST') {
    try { await bot.testTelegram(); send(res, 200, { ok: true }); } catch (e) { send(res, 400, { error: `Telegram: ${e.message}` }); }
  }
  else if (p === '/api/bot/journal') {
    const market = url.searchParams.get('market');
    send(res, 200, { stats: bot.journal.stats(MARKETS[market] ? market : undefined), rows: bot.journal.list({ market: MARKETS[market] ? market : undefined, limit: 500 }) });
  }
  else if (p === '/api/bot/journal.csv') {
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="jurnal-trading.csv"', 'Cache-Control': 'no-store' });
    res.end('\ufeff' + bot.journal.csv());
  }
  else send(res, 404, { error: 'not found' });
  return true;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    // POSTs only from our own page (blocks cross-site requests to localhost)
    if (req.method === 'POST') {
      const origin = req.headers.origin;
      if ((origin && origin !== `http://${req.headers.host}`) || !String(req.headers['content-type']).includes('application/json')) {
        return send(res, 403, { error: 'forbidden' });
      }
    }

    if (await handleBot(req, res, url)) return;

    if (url.pathname === '/api/symbols') return send(res, 200, SYMBOLS);

    // raw bars for the in-page chart snapshots (fallback when TradingView Desktop isn't available)
    if (url.pathname === '/api/candles') {
      const symbol = (url.searchParams.get('symbol') || 'OANDA:XAUUSD').toUpperCase();
      const tf = url.searchParams.get('tf');
      if (!allowed(symbol) || !['1', '60'].includes(tf)) return send(res, 400, { error: 'symbol / timeframe tidak valid' });
      const offset = Math.round(Number(url.searchParams.get('offset') || 0) * 100) / 100;
      if (!Number.isFinite(offset) || Math.abs(offset) > MAX_OFFSET) return send(res, 400, { error: 'offset tidak valid' });
      const feed = await fetchCandles(symbol, [{ key: 'c', tf, count: tf === '1' ? 200 : 160 }]);
      return send(res, 200, { symbol, tf, bars: shiftSeries(feed.series, offset).c || [] });
    }

    if (url.pathname === '/api/ai/config') return send(res, 200, { model: MODEL, serverKey: serverHasKey(), desktop: !!desktop });
    if (url.pathname === '/api/ai/analyze' && req.method === 'POST') return aiAnalyze(req, res);

    if (url.pathname === '/api/analyze') {
      const symbol = (url.searchParams.get('symbol') || 'OANDA:XAUUSD').toUpperCase();
      if (!allowed(symbol)) return send(res, 400, { error: 'symbol tidak valid' });
      const offset = Math.round(Number(url.searchParams.get('offset') || 0) * 100) / 100;
      if (!Number.isFinite(offset) || Math.abs(offset) > MAX_OFFSET) return send(res, 400, { error: `offset harus antara -${MAX_OFFSET} dan ${MAX_OFFSET}` });
      const t0 = Date.now();
      const key = `${symbol}|${offset}`;
      let hit = inflight.get(key);
      if (!hit || Date.now() - hit.at > ANALYZE_TTL) {
        hit = { at: Date.now(), promise: runAnalysis(symbol, offset) };
        inflight.set(key, hit);
        hit.promise.catch(() => inflight.delete(key));
      }
      const result = { ...(await hit.promise), tookMs: Date.now() - t0 };
      return send(res, 200, result);
    }

    if (url.pathname === '/api/backtest') {
      const symbol = (url.searchParams.get('symbol') || 'OANDA:XAUUSD').toUpperCase();
      if (!allowed(symbol)) return send(res, 400, { error: 'symbol tidak valid' });
      const r = await getBacktest(symbol);
      const { symbol: sym, from, to, regimeTime, all, base, byRegime, split, ms } = r;
      return send(res, 200, { symbol: sym, from, to, regimeTime, all, base, byRegime, split, ms });
    }

    if (url.pathname.startsWith('/api/desktop/') && !desktop) {
      return url.pathname === '/api/desktop/status'
        ? send(res, 200, { connected: false, online: true, reason: 'Versi online: fitur TradingView Desktop hanya ada saat web dijalankan di laptop' })
        : send(res, 403, { error: 'Tidak tersedia di versi online' });
    }

    if (url.pathname === '/api/desktop/status') return send(res, 200, await desktop.status());

    if (url.pathname === '/api/desktop/draw' && req.method === 'POST') {
      const body = await readJson(req);
      const symbol = String(body.symbol || 'OANDA:XAUUSD').toUpperCase();
      const a = lastAnalysis.get(symbol);
      if (!a) return send(res, 409, { error: 'Jalankan Analisa Market dulu' });
      return send(res, 200, await desktop.drawAnalysis(a, { which: body.which === 'both' ? 'both' : 'primary' }));
    }

    if (url.pathname === '/api/desktop/capture' && req.method === 'POST') {
      return send(res, 200, { images: await desktop.captureTimeframes() });
    }

    if (url.pathname === '/api/desktop/clear' && req.method === 'POST') {
      return send(res, 200, { removed: await desktop.clearOurDrawings() });
    }

    // static files
    const rel = url.pathname === '/' ? 'index.html' : normalize(decodeURIComponent(url.pathname)).replace(/^[\\/]+/, '');
    if (rel.includes('..')) return send(res, 400, 'bad path', 'text/plain');
    const file = join(PUBLIC, rel);
    const data = await readFile(file).catch(() => null);
    if (!data) return send(res, 404, 'not found', 'text/plain');
    return send(res, 200, data, MIME[extname(file)] || 'application/octet-stream');
  } catch (e) {
    console.error('[xauusd-web]', e);
    return send(res, 500, { error: e.message || String(e) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`XAUUSD Analyzer jalan di http://${HOST}:${PORT}${PUBLIC_MODE ? ' (mode online)' : ''}`);
  if (bot) console.log(`AI Trading Agents (XAUUSD + BTCUSD): http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}/bot.html`);
});

if (bot && BRIDGE_PORT && BRIDGE_PORT !== PORT) {
  const bridge = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    try {
      if (url.pathname.startsWith('/api/bridge/') && await handleBot(req, res, url)) return;
      send(res, 404, 'not found', 'text/plain');
    } catch (e) {
      console.error('[bridge]', e);
      send(res, 500, `ERR|${String(e.message || e).replace(/\n/g, ' ')}\n`, 'text/plain; charset=utf-8');
    }
  });
  bridge.on('error', (e) => {
    console.error(`[bridge] Tidak bisa membuka port ${BRIDGE_PORT} untuk EA MT5 (${e.code}). ` +
      (e.code === 'EADDRINUSE' ? 'Port dipakai program lain (IIS / Skype / web server) — matikan dulu, atau set BRIDGE_PORT ke port lain.' : 'Jalankan sebagai Administrator, atau set BRIDGE_PORT.'));
  });
  bridge.listen(BRIDGE_PORT, HOST, () => console.log(`Bridge EA MT5: http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}${BRIDGE_PORT === 80 ? '' : ':' + BRIDGE_PORT}/api/bridge/sync`));
}
