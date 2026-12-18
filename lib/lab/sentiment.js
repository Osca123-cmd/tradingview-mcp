/**
 * Sentiment agent: scores recent headlines with a small finance word list (positive / negative words with
 * negation handling), weights newer headlines more, and returns a score in [-1, 1].
 *   Demo: built-in example headlines (labelled as examples).
 *   Paper / Live: Google News RSS search for the asset (and CoinDesk's RSS for bitcoin). If no feed answers the
 *   agent reports "tidak tersedia" and abstains — it never invents news.
 */

const POS = ['surge', 'surges', 'rally', 'rallies', 'gain', 'gains', 'rise', 'rises', 'rising', 'jump', 'jumps', 'record', 'high', 'highs', 'bullish', 'soar', 'soars', 'boost', 'inflow', 'inflows', 'approval', 'approve', 'approved', 'adoption', 'demand', 'rebound', 'recovers', 'recovery', 'buy', 'buying', 'accumulate', 'support', 'strong', 'upgrade', 'optimism', 'beat', 'breakout', 'safe-haven', 'haven', 'cut', 'cuts', 'easing', 'dovish'];
const NEG = ['fall', 'falls', 'falling', 'drop', 'drops', 'plunge', 'plunges', 'slump', 'crash', 'crashes', 'loss', 'losses', 'bearish', 'sell-off', 'selloff', 'selling', 'outflow', 'outflows', 'ban', 'bans', 'hack', 'hacked', 'lawsuit', 'fraud', 'weak', 'weakness', 'fear', 'fears', 'risk', 'concern', 'concerns', 'decline', 'declines', 'low', 'lows', 'tumble', 'tumbles', 'slide', 'slides', 'hawkish', 'hike', 'hikes', 'liquidation', 'liquidations', 'downgrade', 'pressure', 'strong dollar', 'yields rise'];
const NEGATORS = /\b(no|not|never|without|fails? to|despite)\b/i;

/** Score one headline: (pos - neg) / matches, negation flips the sign. */
export function scoreHeadline(text) {
  const t = ` ${String(text).toLowerCase()} `;
  let pos = 0, neg = 0;
  const hits = [];
  for (const w of POS) if (t.includes(` ${w} `) || t.includes(` ${w},`) || t.includes(` ${w}.`)) { pos++; hits.push(`+${w}`); }
  for (const w of NEG) if (t.includes(` ${w} `) || t.includes(` ${w},`) || t.includes(` ${w}.`)) { neg++; hits.push(`-${w}`); }
  if (!pos && !neg) return { score: 0, hits };
  let s = (pos - neg) / (pos + neg);
  if (NEGATORS.test(t)) s = -s * 0.5;
  return { score: s, hits };
}

/** Aggregate: newer headlines weigh more (half-life 24 hours). */
export function aggregate(items, now = Date.now()) {
  if (!items.length) return { score: 0, n: 0, label: 'Netral', available: false, items: [] };
  let w = 0, s = 0;
  const scored = items.map(it => {
    const { score, hits } = scoreHeadline(it.title);
    const age = Math.max(0, (now - (it.time || now)) / 3600e3);
    const weight = 0.5 ** (age / 24);
    w += weight; s += score * weight;
    return { ...it, score, hits, weight };
  });
  const score = w ? s / w : 0;
  const label = score > 0.25 ? 'Bullish' : score > 0.08 ? 'Sedikit bullish' : score < -0.25 ? 'Bearish' : score < -0.08 ? 'Sedikit bearish' : 'Netral';
  return { score, n: items.length, label, available: true, items: scored.sort((a, b) => (b.time || 0) - (a.time || 0)).slice(0, 12) };
}

const DEMO_HEADLINES = {
  XAUUSD: [
    'Gold rises as softer dollar and rate cut bets boost safe-haven demand',
    'Gold slides from record high as Treasury yields rise',
    'Central bank buying keeps gold demand strong, council says',
    'Gold steady ahead of US inflation data',
    'Gold falls as strong dollar weighs, traders eye Fed minutes',
    'Physical gold demand in Asia shows signs of recovery',
  ],
  BTCUSDT: [
    'Bitcoin ETF inflows jump for a third straight week',
    'Bitcoin drops as long liquidations hit derivatives market',
    'Institutional adoption of bitcoin continues, survey shows',
    'Crypto exchange hack sparks selling pressure',
    'Bitcoin rebounds above key support as funding normalises',
    'Regulators weigh new rules for crypto exchanges',
  ],
};

export function demoSentiment(assetId, now = Date.now()) {
  const items = DEMO_HEADLINES[assetId].map((title, k) => ({ title, source: 'contoh (demo)', time: now - k * 3 * 3600e3 }));
  return { ...aggregate(items, now), sources: ['Contoh headline (mode Demo, bukan berita nyata)'] };
}

function parseRss(xml) {
  const out = [];
  const re = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = re.exec(xml)) && out.length < 40) {
    const tag = (name) => (m[1].match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`)) || [])[1] || '';
    const clean = (s) => s.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
    const title = clean(tag('title'));
    if (!title) continue;
    const time = Date.parse(clean(tag('pubDate'))) || null;
    out.push({ title: title.slice(0, 220), time, source: clean(tag('source')) || null, link: clean(tag('link')).slice(0, 400) || null });
  }
  return out;
}

const FEEDS = {
  XAUUSD: ['https://news.google.com/rss/search?q=gold+price+OR+XAUUSD+when:2d&hl=en-US&gl=US&ceid=US:en'],
  BTCUSDT: ['https://news.google.com/rss/search?q=bitcoin+when:2d&hl=en-US&gl=US&ceid=US:en', 'https://www.coindesk.com/arc/outboundfeeds/rss/'],
};

export async function liveSentiment(assetId, { fetchFn = fetch, now = Date.now() } = {}) {
  const items = [], sources = [], errors = [];
  await Promise.all(FEEDS[assetId].map(async (url) => {
    try {
      const res = await fetchFn(url, { signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'Mozilla/5.0 (StrategyLab RSS reader)' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const got = parseRss(await res.text()).filter(it => !it.time || now - it.time < 3 * 86400e3);
      items.push(...got);
      sources.push(`${new URL(url).hostname} (${got.length})`);
    } catch (e) { errors.push(`${new URL(url).hostname}: ${e.message}`); }
  }));
  const seen = new Set();
  const uniq = items.filter(it => { const k = it.title.toLowerCase().slice(0, 60); if (seen.has(k)) return false; seen.add(k); return true; });
  return { ...aggregate(uniq, now), sources, errors };
}

export { parseRss };
