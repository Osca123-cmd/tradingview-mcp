/**
 * Auto-trading decisions (pure functions — no I/O, easy to test). Used by the agents in lib/bot.js.
 *
 * Agent 1 (analyst) — the engine (engine.js) reads the market (uptrend / downtrend / sideways) and builds
 * plans; pickSignal() only lets through the primary plan when it passes the walk-forward backtest's entry
 * filters: viable, grade A/B, not "warning"/"skip", zone within 1.5 ATR H4, has TP1, nothing in chop,
 * sweep-and-reclaim confirmation in ranges, each zone traded once.
 *
 * Execution — up to `maxLayers` layers of `lot` spread through the zone (scale-in), one shared SL, and the
 * broker TP of every layer at TP3.
 *
 * Agent 2 (monitor) — manageSetup() / trackVirtual():
 *   TP1 reached → SL+ (SL moved past the entry, into profit) and unfilled layers cancelled
 *   TP2 reached → SL raised to TP1
 *   TP3 reached → the broker's TP closes the layers: WIN
 * Outcomes: WIN (TP3) · TP1_LOCKED (stopped at TP1 after TP2) · BE_PLUS (stopped at SL+ after TP1) ·
 * LOSS (SL before TP1) · MISSED (price ran to TP1 before any fill) · EXPIRED / CANCELLED (never filled) ·
 * CLOSED (closed by the bot: news, max hold, close-all).
 *
 * Prices here are broker prices: the analysis has already been shifted onto the broker's quotes.
 */
import { MARKETS } from './markets.js';

export const HARD = { maxLayers: 5, maxLot: 0.02 }; // the user's limits — settings can only go lower

/** Default settings of one market. */
export function defaultsFor(market = MARKETS.XAUUSD) {
  return {
    enabled: false,        // agents start switched off
    autoTrade: true,       // false = signals only (browser / Telegram), no orders on MT5
    feed: market.defaultFeed, // TradingView feed the analysis runs on (shifted to broker prices)
    maxLayers: 5,
    lot: 0.02,
    maxRiskPct: 5,         // max loss if every layer hits SL, % of balance — fewer layers are placed if over
    dailyLossPct: 5,       // no new setups once today's loss reaches this, % of balance
    maxSpread: market.maxSpread, // price units; no new setups when wider
    orderTtlH: 12,         // unfilled layers are cancelled after this
    maxHoldH: 48,          // open layers are closed after this
    minLayerRR: 1,         // a layer whose RR to TP1 is below this is not placed
    slPlusR: 0.1,          // SL+ after TP1: entry + this fraction of the layer's risk (at least a few points)
    allowReal: false,      // demo lock: real accounts need this AND env BOT_ALLOW_REAL=1
    magic: market.magic,
  };
}
export const DEFAULTS = defaultsFor(MARKETS.XAUUSD);

const r2 = (v) => Math.round(v * 100) / 100;
const PREFIX = 'XAI';
const FEED_RE = /^[A-Z0-9_]{1,20}:[A-Z0-9_.!]{1,20}$/;

/** Clamp user settings to safe ranges (and the user's hard limits). */
export function sanitizeSettings(input = {}, market = MARKETS.XAUUSD) {
  const d = defaultsFor(market);
  const s = { ...d, ...input };
  const num = (v, lo, hi, def) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : def);
  const u = market.unit;
  return {
    enabled: !!s.enabled,
    autoTrade: s.autoTrade !== false,
    feed: FEED_RE.test(String(s.feed)) ? String(s.feed) : d.feed,
    maxLayers: Math.round(num(s.maxLayers, 1, HARD.maxLayers, d.maxLayers)),
    lot: r2(num(s.lot, 0.01, HARD.maxLot, d.lot)),
    maxRiskPct: num(s.maxRiskPct, 0.5, 20, d.maxRiskPct),
    dailyLossPct: num(s.dailyLossPct, 1, 50, d.dailyLossPct),
    maxSpread: num(s.maxSpread, 0.1 * u, 5 * u, d.maxSpread),
    orderTtlH: num(s.orderTtlH, 1, 72, d.orderTtlH),
    maxHoldH: num(s.maxHoldH, 1, 168, d.maxHoldH),
    minLayerRR: num(s.minLayerRR, 0.5, 5, d.minLayerRR),
    slPlusR: num(s.slPlusR, 0, 0.5, d.slPlusR),
    allowReal: !!s.allowReal,
    magic: Math.round(num(s.magic, 1, 2 ** 31 - 1, d.magic)),
  };
}

// ---- order comments: "XAI-<setup>-L<layer>-<tp1>-<tp2>" (no '|': it separates fields in the EA protocol).
// TP3 is the broker TP; TP1/TP2 ride in the comment so a restarted server can keep managing the setup.
const px = (v) => String(r2(v));
export function commentFor(setupId, layer, tp1, tp2) {
  const base = `${PREFIX}-${setupId}-L${layer}`;
  if (!(tp1 > 0 && tp2 > 0)) return base;
  const full = `${base}-${px(tp1)}-${px(tp2)}`;
  if (full.length <= 31) return full;
  const short = `${base}-${Math.round(tp1)}-${Math.round(tp2)}`; // BTC: whole dollars are plenty
  return short.length <= 31 ? short : base;
}
export function parseComment(c) {
  const m = /^XAI-([A-Za-z0-9]+)-L(\d)(?:-(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?))?/.exec(String(c || ''));
  return m ? { setupId: m[1], layer: Number(m[2]), tp1: m[3] ? Number(m[3]) : null, tp2: m[4] ? Number(m[4]) : null } : null;
}

/** Positions / pending orders that belong to the bot (magic number + our comment). */
export function ours(broker, s) {
  const mine = (x) => Number(x.magic) === s.magic; // magic is the ownership test; some brokers rewrite comments
  return { positions: (broker?.positions || []).filter(mine), orders: (broker?.orders || []).filter(mine) };
}

/** Agent 1's market read: UPTREND / DOWNTREND / SIDEWAYS from the regime (H4 + M30). */
export function marketCondition(analysis) {
  const g = analysis?.regime;
  if (!g) return null;
  const condition = g.dir === 'up' ? 'UPTREND' : g.dir === 'down' ? 'DOWNTREND' : 'SIDEWAYS';
  return { condition, label: g.label, type: g.type, why: g.why || [], playbook: g.playbook?.name || null, volatility: g.volatility || null };
}

/** Why the bot may not open a new setup right now (null = allowed). Management is never blocked. */
export function openBlocker({ broker, settings: s, market = MARKETS.XAUUSD, env = {}, now = Date.now(), analysisAt, news = null }) {
  const acc = broker?.account;
  if (!acc) return 'EA belum terhubung';
  if (!s.enabled) return 'Bot OFF';
  if (!s.autoTrade) return 'Mode sinyal saja — auto trade mati';
  if (news) return news;
  if (acc.trade_mode !== 'demo' && !(s.allowReal && env.BOT_ALLOW_REAL === '1')) {
    return `Kunci DEMO aktif — akun ${String(acc.trade_mode || '?').toUpperCase()} tidak boleh dipakai bot`;
  }
  if (acc.hedging === false) return 'Akun NETTING — layer butuh akun hedging (buka akun demo hedging di broker)';
  if (acc.trade_allowed === false) return 'Trading tidak diizinkan di MT5 (tombol Algo Trading mati / akun read-only)';
  const sym = broker.symbol;
  if (!sym || !(sym.bid > 0) || !(sym.ask > 0)) return 'Harga broker belum ada';
  if (sym.tick_time && now / 1000 - sym.tick_time > 180) return 'Market tutup / tidak ada tick baru';
  const spread = sym.ask - sym.bid;
  if (spread > s.maxSpread) return `Spread lebar (${r2(spread)} > ${s.maxSpread})`;
  const d = new Date(now);
  if (!market.tradesWeekend && (d.getUTCDay() === 6 || d.getUTCDay() === 0 || (d.getUTCDay() === 5 && d.getUTCHours() >= 19))) return 'Akhir pekan — tidak buka posisi baru';
  const lossToday = -Math.min(0, (broker.today?.closed_profit || 0) + ours(broker, s).positions.reduce((a, p) => a + (p.profit || 0) + (p.swap || 0), 0));
  if (acc.balance > 0 && lossToday >= acc.balance * s.dailyLossPct / 100) return `Batas rugi harian ${s.dailyLossPct}% tercapai`;
  if (!analysisAt || now - analysisAt > 5 * 60 * 1000) return 'Menunggu analisa terbaru';
  return null;
}

/** The primary plan if it passes the backtest's entry filters, else { reason }. */
export function pickSignal(analysis) {
  if (!analysis?.plans) return { reason: 'Belum ada analisa' };
  const p = analysis.plans[analysis.plans.primary];
  if (!p) return { reason: 'Tidak ada zona untuk arah utama' };
  if (analysis.regime?.type === 'CHOP') return { reason: 'Market choppy — tidak trade' };
  if (!p.viable || p.status === 'skip') return { reason: p.statusText || 'Setup tidak layak' };
  if (p.grade === 'C') return { reason: `Grade C (${p.score}/8) — hanya A/B yang dieksekusi` };
  if (p.status === 'warning') return { reason: p.statusText };
  const atrH4 = analysis.timeframes?.h4?.atr || analysis.atrH4;
  if (atrH4 && (p.zone.dist ?? 0) > atrH4 * 1.5) return { reason: `Zona masih jauh (${p.zone.dist} poin) — menunggu harga mendekat` };
  if (!p.tps?.some(t => t.label === 'TP1')) return { reason: 'Tidak ada TP1' };
  if (p.entryMode === 'confirm' && p.status !== 'confirmed') return { reason: 'Range: menunggu sweep + konfirmasi di zona', wait: true };
  return { plan: p };
}

/**
 * TP1 / TP2 / TP3 of a plan. The engine gives TP1 always and TP2 / TP3 when there is structure for them;
 * a missing one is set 1R beyond the previous target.
 */
export function targetsOf(plan) {
  const sg = plan.dir === 'buy' ? 1 : -1;
  const risk = Math.abs(plan.entry - plan.sl) || 1;
  const beyond = (a, b) => (b - a) * sg > risk * 0.2;
  const tp1 = plan.tps.find(t => t.label === 'TP1').price;
  const ext = plan.tps.filter(t => t.kind === 'extended').map(t => t.price);
  const tp2Raw = ext.find(p => beyond(tp1, p));
  const tp2 = tp2Raw ?? r2(tp1 + sg * risk);
  const tp3Raw = ext.find(p => beyond(tp2, p));
  const tp3 = tp3Raw ?? r2(tp2 + sg * risk);
  return { tp1, tp2, tp3, synthetic: { tp2: tp2Raw == null, tp3: tp3Raw == null } };
}

const overlap = (a, b) => {
  const lo = Math.max(a.low, b.low), hi = Math.min(a.high, b.high);
  return hi <= lo ? 0 : (hi - lo) / Math.min(a.high - a.low || 1e-9, b.high - b.low || 1e-9);
};
/**
 * Fresh-zone rule: a zone (same side, mostly overlapping) that was traded is not traded again for 7 days;
 * one that never filled only rests until `until` (backtest: unfilled zones may be retried later).
 */
export function zoneUsed(plan, used = [], now = Date.now()) {
  return used.some(u => u.dir === plan.dir && now < (u.until ?? u.at + 7 * 86400e3) && overlap(u, plan.zone) > 0.5);
}

const normLot = (v, sym) => {
  const step = sym.vol_step || 0.01, min = sym.vol_min || 0.01;
  return Math.max(min, Math.round(v / step) * step);
};

/**
 * Turn a plan into layer orders (every layer: shared SL, broker TP at TP3).
 * @returns {{ layers: object[], riskUsd: number, tp1, tp2, tp3, note?: string } | { reason: string }}
 */
export function buildLayers(plan, broker, s, market = MARKETS.XAUUSD) {
  const u = market.unit;
  const sym = broker.symbol;
  const isBuy = plan.dir === 'buy', sg = isBuy ? 1 : -1;
  const { bid, ask } = sym;
  const mid = (bid + ask) / 2;
  const stopsDist = Math.max((sym.stops_level || 0) * (sym.point || 0.01), 0.1 * u);
  const contract = sym.contract_size || 100;
  const lot = r2(normLot(Math.min(s.lot, HARD.maxLot), sym));
  const { tp1, tp2, tp3 } = targetsOf(plan);
  const sl = plan.sl;
  const n = Math.min(s.maxLayers, HARD.maxLayers);

  const near = isBuy ? Math.min(plan.zone.high, mid) : Math.max(plan.zone.low, mid);
  const far = isBuy ? plan.zone.low : plan.zone.high;
  const span = Math.abs(near - far);
  const confirm = plan.entryMode === 'confirm';
  const nMarket = confirm ? Math.min(2, n) : 0;

  const raw = [];
  for (let i = 0; i < n; i++) {
    if (i < nMarket) { raw.push({ market: true, price: isBuy ? ask : bid }); continue; }
    const k = n - nMarket;
    const j = i - nMarket;
    const d = confirm ? 0.5 + (k > 1 ? (0.4 * j) / (k - 1) : 0) : (n > 1 ? 0.15 + (0.7 * i) / (n - 1) : 0.5);
    raw.push({ market: false, price: near - sg * span * d });
  }

  const layers = [];
  for (const [i, l] of raw.entries()) {
    let price = r2(l.price), type;
    if (l.market) type = isBuy ? 'BUY' : 'SELL';
    else if (isBuy ? price < ask - stopsDist : price > bid + stopsDist) type = isBuy ? 'BUY_LIMIT' : 'SELL_LIMIT';
    else if (!confirm && (isBuy ? mid <= plan.zone.high : mid >= plan.zone.low)) { type = isBuy ? 'BUY' : 'SELL'; price = isBuy ? ask : bid; } // price already inside the zone
    else continue;
    if ((price - sl) * sg < Math.max(stopsDist, 0.5 * u)) continue; // too close to (or past) the stop
    const rr1 = ((tp1 - price) * sg) / ((price - sl) * sg);
    if (rr1 < s.minLayerRR) continue;
    if (layers.some(x => Math.abs(x.price - price) < 0.15 * u && x.type === type)) price = r2(price - sg * 0.2 * u * layers.length);
    layers.push({ layer: i + 1, type, volume: lot, price, sl, tp: tp3, rr1: r2(rr1), rr3: r2(((tp3 - price) * sg) / ((price - sl) * sg)) });
  }
  if (!layers.length) return { reason: 'Tidak ada layer dengan RR / jarak SL yang layak' };

  // risk cap: drop the shallowest layers (largest risk) until the total fits
  const riskOf = (ls) => ls.reduce((a, x) => a + Math.abs(x.price - sl) * x.volume * contract, 0);
  const cap = (broker.account?.balance || 0) * s.maxRiskPct / 100;
  let note;
  while (layers.length && riskOf(layers) > cap) layers.shift();
  if (!layers.length) {
    return { reason: `Risiko 1 layer (${r2(Math.abs(raw[0].price - sl) * lot * contract)} USD) melebihi batas ${s.maxRiskPct}% saldo` };
  }
  if (layers.length < raw.length) note = `${layers.length}/${n} layer dipasang (batas risiko ${s.maxRiskPct}% saldo / RR)`;
  return { layers, riskUsd: r2(riskOf(layers)), tp1, tp2, tp3, note };
}

/** A new live setup + its OPEN commands. */
export function openSetup(plan, broker, s, { now = Date.now(), id, market = MARKETS.XAUUSD }) {
  const built = buildLayers(plan, broker, s, market);
  if (built.reason) return built;
  const vol = built.layers.reduce((a, l) => a + l.volume, 0);
  const setup = {
    id, market: market.id, dir: plan.dir, createdAt: now, sl: plan.sl,
    entry: r2(built.layers.reduce((a, l) => a + l.price * l.volume, 0) / vol),
    tp1: built.tp1, tp2: built.tp2, tp3: built.tp3, stage: 0,
    zone: { low: plan.zone.low, high: plan.zone.high, tf: plan.zone.tf },
    grade: plan.grade, entryMode: plan.entryMode, riskUsd: built.riskUsd, layers: built.layers,
  };
  const commands = built.layers.map(l => ({
    action: 'OPEN', type: l.type, volume: l.volume, price: l.price, sl: l.sl, tp: l.tp, comment: commentFor(id, l.layer, built.tp1, built.tp2),
  }));
  return { setup, commands, note: built.note };
}

const STAGE_TEXT = ['Running', 'TP1 — SL+', 'TP2 — SL di TP1'];
export const stageText = (setup) => (!setup.filled ? 'Pending (menunggu entry)' : STAGE_TEXT[setup.stage || 0]);

/** R result of a finished setup from its outcome (used when the broker's deal P&L isn't known). */
export function rOf(outcome, setup, slPlusR = 0.1) {
  const risk = Math.abs(setup.entry - setup.sl) || 1;
  const sg = setup.dir === 'buy' ? 1 : -1;
  switch (outcome) {
    case 'WIN': return r2(((setup.tp3 - setup.entry) * sg) / risk);
    case 'TP1_LOCKED': return r2(((setup.tp1 - setup.entry) * sg) / risk);
    case 'BE_PLUS': return r2(slPlusR);
    case 'LOSS': return -1;
    default: return 0;
  }
}

/** Stage changes when price trades through TP1 / TP2 (shared by the live and the virtual monitor). */
function advance(next, hi, lo, events, fmt) {
  const isBuy = next.dir === 'buy';
  const reached = (lvl) => (isBuy ? hi >= lvl : lo <= lvl);
  if ((next.stage || 0) < 1 && reached(next.tp1)) {
    next.stage = 1;
    events.push({ type: 'tp1', msg: `TP1 ${fmt(next.tp1)} kena — SL+ dipasang (SL pindah ke atas entry, posisi aman)` });
  }
  if (next.stage === 1 && reached(next.tp2)) {
    next.stage = 2;
    events.push({ type: 'tp2', msg: `TP2 ${fmt(next.tp2)} kena — SL dinaikkan ke TP1 ${fmt(next.tp1)}` });
  }
}

/**
 * Agent 2 on a live MT5 setup: SL+ after TP1, SL to TP1 after TP2, TP3 = WIN (broker TP); cancels stale,
 * run-away and news-blocked pending layers, closes layers held too long, finishes the setup with its outcome.
 * @param opt.news { active, why, closePositions } — trading is stopped for a high-impact news
 * @returns {{ commands: object[], setup: object|null, events: {type,msg}[], finished?: object }}
 */
export function manageSetup(setup, broker, s, now = Date.now(), { market = MARKETS.XAUUSD, news = null } = {}) {
  const events = [];
  const commands = [];
  if (!setup) return { commands, setup, events };
  const u = market.unit;
  const fmt = (v) => (v == null ? '-' : String(r2(v)));
  const { positions, orders } = ours(broker, s);
  // a bot ticket whose comment the broker rewrote is treated as part of the live setup
  const belongs = (x) => (parseComment(x.comment)?.setupId ?? setup.id) === setup.id;
  const pos = positions.filter(belongs);
  const ord = orders.filter(belongs);
  const isBuy = setup.dir === 'buy', sg = isBuy ? 1 : -1;
  const { bid, ask } = broker.symbol || {};
  const px = isBuy ? bid : ask; // price the position would close at
  const next = { ...setup, stage: setup.stage || 0 };
  const sym = broker.symbol || {};
  const stopsDist = Math.max((sym.stops_level || 0) * (sym.point || 0.01), 0.3 * u);

  if (px) next.best = next.best == null ? px : (isBuy ? Math.max(next.best, px) : Math.min(next.best, px));
  if (pos.length && !next.filled) {
    next.filled = true;
    next.filledAt = now;
    events.push({ type: 'filled', msg: `Entry terisi: ${pos.length} layer ${setup.dir.toUpperCase()} jalan (SL ${fmt(setup.sl)}, TP1 ${fmt(setup.tp1)}, TP2 ${fmt(setup.tp2)}, TP3 ${fmt(setup.tp3)})` });
  }
  if (px && next.filled) advance(next, px, px, events, fmt);
  if (px && !next.filled && !next.missed && setup.tp1 && (isBuy ? px >= setup.tp1 : px <= setup.tp1)) {
    next.missed = true;
    events.push({ type: 'missed', msg: `Harga lari ke TP1 ${fmt(setup.tp1)} sebelum entry terisi — setup dibatalkan` });
  }

  const cancelAll = (why) => { for (const o of ord) commands.push({ action: 'CANCEL', ticket: o.ticket, why }); };
  if (next.stage >= 1 || next.missed) cancelAll(next.missed ? 'Harga lari sebelum terisi' : 'TP1 sudah tercapai');
  else if (news?.active) {
    if (ord.length && !next.newsCancelled) events.push({ type: 'news', msg: `${news.why} — order pending dibatalkan` });
    next.newsCancelled = true;
    cancelAll(news.why);
  } else {
    const age = now - setup.createdAt;
    const beyondSl = px && setup.sl && (isBuy ? px <= setup.sl : px >= setup.sl);
    for (const o of ord) {
      if (age > s.orderTtlH * 3600e3) commands.push({ action: 'CANCEL', ticket: o.ticket, why: `Order lebih dari ${s.orderTtlH} jam` });
      else if (beyondSl) commands.push({ action: 'CANCEL', ticket: o.ticket, why: 'Harga menembus SL setup' });
    }
  }

  // SL management of the running layers
  for (const p of pos) {
    const risk = setup.sl ? Math.abs(p.price_open - setup.sl) : 0;
    let want = null, why = null;
    if (next.stage >= 2) { want = setup.tp1; why = 'TP2 kena: SL ke TP1'; }
    else if (next.stage >= 1) { want = r2(p.price_open + sg * Math.max(0.1 * u, risk * s.slPlusR)); why = 'TP1 kena: SL+'; }
    if (want == null) continue;
    const better = isBuy ? !(p.sl > 0) || p.sl < want - 0.01 * u : !(p.sl > 0) || p.sl > want + 0.01 * u;
    const room = isBuy ? bid - want : want - ask;
    if (better && room > stopsDist) commands.push({ action: 'MODIFY', ticket: p.ticket, sl: want, tp: p.tp, why });
  }

  const close = (p, why) => {
    commands.push({ action: 'CLOSE', ticket: p.ticket, why });
    next.botClosed = [...new Set([...(next.botClosed || []), p.ticket])];
  };
  for (const p of pos) {
    if (news?.active && news.closePositions && next.stage < 1) close(p, `${news.why} — posisi ditutup`);
    else if (p.time && now / 1000 - p.time > s.maxHoldH * 3600) close(p, `Ditahan lebih dari ${s.maxHoldH} jam`);
  }

  // done when the broker shows nothing left (after the EA has seen the orders at least once)
  if (setup.confirmed && !pos.length && !ord.length) {
    const tickets = new Set((setup.seen || []).filter(t => t.pos).map(t => t.ticket));
    const deals = (broker.closed || []).filter(d => tickets.has(Number(d.position)));
    const pnl = deals.length ? r2(deals.reduce((a, d) => a + (d.profit || 0) + (d.swap || 0) + (d.commission || 0), 0)) : null;
    let outcome;
    if (!next.filled) outcome = next.missed ? 'MISSED' : (now - setup.createdAt > s.orderTtlH * 3600e3 ? 'EXPIRED' : 'CANCELLED');
    else if (deals.some(d => d.reason === 'TP') || (next.best != null && (next.best - setup.tp3) * sg >= 0)) outcome = 'WIN';
    else if (next.stage >= 2) outcome = 'TP1_LOCKED';
    else if (next.stage >= 1) outcome = 'BE_PLUS';
    else if ((next.botClosed || []).length) outcome = 'CLOSED';
    else outcome = 'LOSS';
    const finished = { ...next, outcome, pnl, endedAt: now, r: pnl != null && setup.riskUsd ? r2(pnl / setup.riskUsd) : rOf(outcome, setup, s.slPlusR) };
    events.push({ type: outcome === 'WIN' ? 'win' : outcome === 'LOSS' ? 'loss' : 'done', msg: `Setup ${setup.id} selesai: ${OUTCOME_TEXT[outcome]}${pnl != null ? ` (${pnl >= 0 ? '+' : ''}${pnl} USD)` : ''}` });
    return { commands, setup: null, events, finished };
  }
  if (pos.length || ord.length) next.confirmed = true;
  const prevSeen = new Map((setup.seen || []).map(t => [t.ticket, t]));
  next.seen = [...pos.map(p => ({ ticket: p.ticket, tp: p.tp, open: p.price_open, pos: true })), ...ord.map(o => ({ ticket: o.ticket }))];
  // keep positions that closed between syncs, so their deals can still be matched at the end
  for (const [t, v] of prevSeen) if (v.pos && !next.seen.some(x => x.ticket === t)) next.seen.push(v);
  return { commands, setup: next, events };
}

export const OUTCOME_TEXT = {
  WIN: 'WIN — TP3 tercapai',
  TP1_LOCKED: 'Profit — kena SL di TP1 (setelah TP2)',
  BE_PLUS: 'BE+ — kena SL+ setelah TP1',
  LOSS: 'LOSS — kena SL',
  MISSED: 'Batal — harga lari sebelum entry',
  EXPIRED: 'Batal — order kedaluwarsa',
  CANCELLED: 'Batal',
  CLOSED: 'Ditutup bot (news / batas waktu / manual)',
};

/**
 * Agent 2 on a signal-only setup (no MT5 order): walks the M5 bars since the last check like the
 * backtest does (SL checked before the targets inside one bar = conservative).
 * @param bars closed + forming M5 bars {time (sec), high, low, close}
 */
export function trackVirtual(setup, bars, s, now = Date.now(), { market = MARKETS.XAUUSD, news = null } = {}) {
  const events = [];
  const fmt = (v) => String(r2(v));
  const next = { ...setup, stage: setup.stage || 0 };
  const isBuy = setup.dir === 'buy', sg = isBuy ? 1 : -1;
  const risk = Math.abs(setup.entry - setup.sl);
  const plus = Math.max(0.1 * market.unit, risk * s.slPlusR);
  const slNow = () => (next.stage >= 2 ? setup.tp1 : next.stage >= 1 ? r2(setup.entry + sg * plus) : setup.sl);
  const finish = (outcome) => {
    events.push({ type: outcome === 'WIN' ? 'win' : outcome === 'LOSS' ? 'loss' : 'done', msg: `Sinyal ${setup.id} selesai: ${OUTCOME_TEXT[outcome]}` });
    return { setup: null, events, finished: { ...next, outcome, endedAt: now, pnl: null, r: rOf(outcome, setup, s.slPlusR) } };
  };
  // bars from the one forming when the signal went out; the last (forming) bar is looked at again next time
  const start = Math.floor(setup.createdAt / 1000) - 300;
  for (const b of bars.filter(x => (next.checkedTo != null ? x.time >= next.checkedTo : x.time > start))) {
    if (!next.filled) {
      if (isBuy ? b.high >= setup.tp1 && b.low > setup.entry : b.low <= setup.tp1 && b.high < setup.entry) { next.missed = true; events.push({ type: 'missed', msg: `Harga lari ke TP1 ${fmt(setup.tp1)} sebelum entry ${fmt(setup.entry)}` }); return finish('MISSED'); }
      if (isBuy ? b.low <= setup.entry : b.high >= setup.entry) {
        next.filled = true; next.filledAt = b.time * 1000;
        events.push({ type: 'filled', msg: `Entry sinyal ${setup.dir.toUpperCase()} ${fmt(setup.entry)} tersentuh — dipantau (SL ${fmt(setup.sl)}, TP1 ${fmt(setup.tp1)}, TP2 ${fmt(setup.tp2)}, TP3 ${fmt(setup.tp3)})` });
      } else continue;
    }
    const sl = slNow();
    // the bar a target traded in can't also be blamed for the tighter stop (order inside the bar is unknown)
    if (b.time !== next.stageBar && (isBuy ? b.low <= sl : b.high >= sl)) return finish(next.stage >= 2 ? 'TP1_LOCKED' : next.stage >= 1 ? 'BE_PLUS' : 'LOSS');
    const was = next.stage;
    advance(next, b.high, b.low, events, fmt);
    if (next.stage !== was) next.stageBar = b.time;
    if (isBuy ? b.high >= setup.tp3 : b.low <= setup.tp3) return finish('WIN');
  }
  next.checkedTo = bars.at(-1)?.time ?? next.checkedTo;
  if (!next.filled && (news?.active || now - setup.createdAt > s.orderTtlH * 3600e3)) return finish(news?.active ? 'CANCELLED' : 'EXPIRED');
  if (next.filled && now - (next.filledAt || now) > s.maxHoldH * 3600e3) return finish('CLOSED');
  return { setup: next, events };
}

/**
 * Rebuild the live setup from the bot's own tickets after the server lost its state (a restart on a host
 * without a persistent disk): direction from the order type, shared SL, TP3 = the broker TP, TP1/TP2 from
 * the order comment. An SL already past the entry means TP1 was reached; an SL at TP1 means TP2 was.
 */
export function adoptSetup(positions, orders, now = Date.now(), market = MARKETS.XAUUSD) {
  const all = [...positions, ...orders];
  if (!all.length) return null;
  const isBuy = /^BUY/.test(all[0].type), sg = isBuy ? 1 : -1;
  const tps = [...new Set(all.map(x => x.tp).filter(v => v > 0))].sort((a, b) => (isBuy ? b - a : a - b));
  const sls = all.map(x => x.sl).filter(v => v > 0);
  const prices = all.map(x => x.price_open ?? x.price);
  const times = all.map(x => x.time ?? x.time_setup).filter(v => v > 0);
  const meta = all.map(x => parseComment(x.comment)).filter(Boolean);
  const id = meta.find(m => m.setupId)?.setupId || 'adopt';
  const tp1 = meta.find(m => m.tp1)?.tp1 ?? null, tp2 = meta.find(m => m.tp2)?.tp2 ?? null;
  const tp3 = tps[0] ?? null;
  const entry = r2(prices.reduce((a, b) => a + b, 0) / prices.length);
  const origSl = sls.length ? (isBuy ? Math.min(...sls) : Math.max(...sls)) : null;
  let stage = 0;
  if (tp1 && positions.some(p => p.sl > 0 && (p.sl - tp1) * sg >= -0.01 * market.unit)) stage = 2;
  else if (positions.some(p => p.sl > 0 && (p.sl - p.price_open) * sg > 0)) stage = 1;
  return {
    id, market: market.id, dir: isBuy ? 'buy' : 'sell', createdAt: times.length ? Math.min(...times) * 1000 : now,
    sl: origSl, entry, tp1: tp1 ?? tp3, tp2: tp2 ?? tp3, tp3, stage,
    zone: { low: Math.min(...prices), high: Math.max(...prices), tf: '?' },
    grade: '?', entryMode: 'limit', riskUsd: null, filled: positions.length > 0, confirmed: true, adopted: true, layers: [],
  };
}
