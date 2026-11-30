/**
 * TradingView data feed — pulls OHLCV bars straight from TradingView's own
 * chart websocket (the same feed tradingview.com uses), no login needed.
 * One websocket, one chart session per timeframe.
 */

const WS_URL = 'wss://data.tradingview.com/socket.io/websocket?type=chart';

function frame(m, p) {
  const s = JSON.stringify({ m, p });
  return `~m~${s.length}~m~${s}`;
}

function parseFrames(raw) {
  const out = [];
  let i = 0;
  while (i < raw.length) {
    if (!raw.startsWith('~m~', i)) break;
    const lenEnd = raw.indexOf('~m~', i + 3);
    if (lenEnd < 0) break;
    const len = Number(raw.slice(i + 3, lenEnd));
    const start = lenEnd + 3;
    out.push(raw.slice(start, start + len));
    i = start + len;
  }
  return out;
}

/**
 * @param {string} symbol e.g. "OANDA:XAUUSD"
 * @param {{key:string, tf:string, count:number}[]} specs tf in TradingView resolution format ("5","30","240","1D")
 * @returns {Promise<{symbolInfo:object, series:Record<string, {time,open,high,low,close,volume}[]>}>}
 */
export function fetchCandles(symbol, specs, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL, { headers: { Origin: 'https://www.tradingview.com' } });
    const series = {};
    const done = new Set();
    let symbolInfo = null;
    let settled = false;

    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve({ symbolInfo, series });
    };

    const timer = setTimeout(() => {
      const missing = specs.filter(s => !done.has(s.key)).map(s => s.key);
      if (missing.length < specs.length && Object.keys(series).length) {
        // partial data is still useful; report which TFs are missing
        finish();
      } else {
        finish(new Error(`Timeout ambil data TradingView (${missing.join(', ')})`));
      }
    }, timeoutMs);

    ws.onopen = () => {
      ws.send(frame('set_auth_token', ['unauthorized_user_token']));
      specs.forEach((spec, idx) => {
        const cs = `cs_xau_${idx}_${Math.random().toString(36).slice(2, 8)}`;
        spec._cs = cs;
        ws.send(frame('chart_create_session', [cs, '']));
        ws.send(frame('resolve_symbol', [cs, 'sym', '=' + JSON.stringify({ symbol, adjustment: 'splits', session: 'regular' })]));
        ws.send(frame('create_series', [cs, 'ser', 's1', 'sym', spec.tf, spec.count, '']));
      });
    };

    ws.onmessage = (ev) => {
      for (const payload of parseFrames(String(ev.data))) {
        if (payload.startsWith('~h~')) { ws.send(`~m~${payload.length}~m~${payload}`); continue; }
        let msg;
        try { msg = JSON.parse(payload); } catch { continue; }
        if (!msg.m) continue;
        const spec = specs.find(s => s._cs === msg.p?.[0]);
        switch (msg.m) {
          case 'symbol_resolved':
            if (!symbolInfo) symbolInfo = msg.p[2];
            break;
          case 'timescale_update': {
            const bars = msg.p[1]?.ser?.s;
            if (spec && Array.isArray(bars)) {
              series[spec.key] = bars.map(b => ({
                time: b.v[0], open: b.v[1], high: b.v[2], low: b.v[3], close: b.v[4], volume: b.v[5] ?? 0,
              }));
            }
            break;
          }
          case 'series_completed':
            if (spec) {
              done.add(spec.key);
              if (done.size === specs.length) finish();
            }
            break;
          case 'symbol_error':
          case 'series_error':
          case 'critical_error':
          case 'protocol_error':
            finish(new Error(`TradingView feed error: ${msg.m} ${JSON.stringify(msg.p).slice(0, 200)}`));
            break;
          default:
            break;
        }
      }
    };

    ws.onerror = (e) => finish(new Error(`Websocket TradingView gagal: ${e.message || 'unknown'}`));
    ws.onclose = () => { if (!settled) finish(done.size ? undefined : new Error('Koneksi TradingView tertutup')); };
  });
}

/** Drop the still-forming last bar so structure is read from closed candles only. */
export function closedOnly(bars, tfSeconds, nowSec = Date.now() / 1000) {
  if (!bars?.length) return [];
  const last = bars[bars.length - 1];
  return last.time + tfSeconds > nowSec ? bars.slice(0, -1) : bars.slice();
}
