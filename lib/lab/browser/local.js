/**
 * Strategy Lab running entirely in the browser — the GitHub Pages version (no server).
 *   - Demo: identical to the server (synthetic market, virtual money)
 *   - Paper: real hourly candles from Gate.io (XAUT/USDT as the gold proxy, BTC/USDT), fills simulated in the browser
 *   - Live and broker/exchange API keys: server only. Keys never go into a browser, and a closed tab can't
 *     watch a real position.
 * node:fs / node:path / node:crypto resolve to ./fs.js, ./path.js, ./crypto.js through the page's import map.
 */
import { createLab } from '../lab.js';
import { dispatchLab } from '../dispatch.js';
import { fetchGateCandles } from '../../gate.js';
import { closedOnly } from '../../tvfeed.js';
import { wipeAll } from './fs.js';

const PAIR = { XAUUSD: 'XAUT_USDT', BTCUSDT: 'BTC_USDT' };

/** Same shape as market.realMarket: { bars (closed only), source, last } */
async function gateMarket(asset, count = 3000) {
  const pair = PAIR[asset];
  const feed = await fetchGateCandles(`GATE:${pair}`, [{ key: 'h1', tf: '60', count }]);
  const bars = feed.series.h1;
  if (!bars || bars.length < 300) throw new Error(`Data ${pair} dari Gate.io kurang dari 300 candle`);
  const name = pair.replace('_', '/');
  return {
    bars: closedOnly(bars, 3600), last: bars.at(-1),
    source: `Gate.io ${name} 1 jam${asset === 'XAUUSD' ? ' (XAUT = token 1 troy ounce emas, proksi XAUUSD)' : ''}`,
  };
}
// News RSS feeds refuse cross-origin reads, so the sentiment agent abstains in the browser version.
const noNews = async () => ({ available: false, score: 0, n: 0, label: 'Netral', items: [], sources: [], errors: ['Berita tidak bisa dibaca dari GitHub Pages (diblokir CORS)'] });

let lab = null;
const start = () => (lab ||= createLab({ dir: 'lab', env: { LAB_SECRET: 'browser' }, marketFn: gateMarket, sentimentFn: noNews, log: () => {} }));
const isSnapshot = (d) => d && typeof d === 'object' && 'modes' in d && 'mode' in d;
const mark = (d) => (isSnapshot(d) ? { ...d, static: true } : d);

export async function request(path, body) {
  const [p, q = ''] = path.split('?');
  if (p.startsWith('/api/lab/keys')) throw new Error('Versi GitHub Pages tidak menyimpan kunci API. Untuk Testnet / Live jalankan server di laptop: node xauusd-web/server.js');
  const r = await dispatchLab(start(), p, { method: body ? 'POST' : 'GET', body: body || {}, query: new URLSearchParams(q) });
  if (r.status !== 200) throw new Error(r.data?.error || `error ${r.status}`);
  return mark(r.data);
}

/** Same events as /api/lab/stream: a snapshot first, then every lab event. */
export function subscribe(fn) {
  const l = start();
  fn({ type: 'snapshot', state: mark(l.snapshot()) });
  return l.subscribe((e) => fn(e.type === 'snapshot' ? { ...e, state: mark(e.state) } : e));
}

/** Forget everything this browser stored for the lab (state, audit log) and start over. */
export function reset() { lab?.stop(); lab = null; wipeAll(); }
