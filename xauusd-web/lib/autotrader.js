/**
 * Auto-trading decisions for XAUUSD (pure functions — no I/O, easy to test).
 *
 * The analyzer (engine.js) picks the setup and its RR from the market regime; this module turns the
 * primary plan into broker orders and manages them, with the same entry filters the walk-forward
 * backtest uses (backtest.js):
 *   - primary plan only, viable, grade A/B, not "warning"/"skip", zone within 1.5 ATR H4, has TP1
 *   - limit entries in trends/breakouts, sweep-and-reclaim confirmation in ranges, nothing in chop
 *   - each zone traded once
 * Orders: up to `maxLayers` layers of `lot` spread through the zone (scale-in), one shared SL.
 * Shallow half of the layers take TP1, the deeper half ride to the extended target; once TP1 trades,
 * the rest go to break-even and unfilled layers are cancelled (backtest: 50% at TP1, SL to BE).
 *
 * Prices here are broker prices: the analysis has already been shifted onto the broker's quotes.
 */

export const HARD = { maxLayers: 5, maxLot: 0.02 }; // the user's limits — settings can only go lower

export const DEFAULTS = {
  enabled: false,        // bot starts switched off
  feed: 'OANDA:XAUUSD',  // TradingView feed the analysis runs on (shifted to broker prices)
  maxLayers: 5,
  lot: 0.02,
  maxRiskPct: 5,         // max loss if every layer hits SL, % of balance — fewer layers are placed if over
  dailyLossPct: 5,       // no new setups once today's loss reaches this, % of balance
  maxSpread: 0.6,        // dollars; no new setups when wider
  orderTtlH: 12,         // unfilled layers are cancelled after this
  maxHoldH: 48,          // open layers are closed after this
  minLayerRR: 1,         // a layer whose own RR to its TP is below this is not placed
  allowReal: false,      // demo lock: real accounts need this AND env BOT_ALLOW_REAL=1
  magic: 240777,
};

const r2 = (v) => Math.round(v * 100) / 100;
const PREFIX = 'XAI';

/** Clamp user settings to safe ranges (and the user's hard limits). */
export function sanitizeSettings(input = {}, base = DEFAULTS) {
  const s = { ...base, ...input };
  const num = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : d);
  return {
    enabled: !!s.enabled,
    feed: /^[A-Z0-9_]{1,20}:[A-Z0-9_.!]{1,20}$/.test(String(s.feed)) ? String(s.feed) : DEFAULTS.feed,
    maxLayers: Math.round(num(s.maxLayers, 1, HARD.maxLayers, DEFAULTS.maxLayers)),
    lot: r2(num(s.lot, 0.01, HARD.maxLot, DEFAULTS.lot)),
    maxRiskPct: num(s.maxRiskPct, 0.5, 20, DEFAULTS.maxRiskPct),
    dailyLossPct: num(s.dailyLossPct, 1, 50, DEFAULTS.dailyLossPct),
    maxSpread: num(s.maxSpread, 0.1, 5, DEFAULTS.maxSpread),
    orderTtlH: num(s.orderTtlH, 1, 72, DEFAULTS.orderTtlH),
    maxHoldH: num(s.maxHoldH, 1, 168, DEFAULTS.maxHoldH),
    minLayerRR: num(s.minLayerRR, 0.5, 5, DEFAULTS.minLayerRR),
    allowReal: !!s.allowReal,
    magic: Math.round(num(s.magic, 1, 2 ** 31 - 1, DEFAULTS.magic)),
  };
}

export const commentFor = (setupId, layer) => `${PREFIX}-${setupId}-L${layer}`; // no '|': it separates fields in the EA protocol
export function parseComment(c) {
  const m = /^XAI-([A-Za-z0-9]+)-L(\d)/.exec(String(c || ''));
  return m ? { setupId: m[1], layer: Number(m[2]) } : null;
}

/** Positions / pending orders that belong to the bot (magic number + our comment). */
export function ours(broker, s) {
  const mine = (x) => Number(x.magic) === s.magic; // magic is the ownership test; some brokers rewrite comments
  return { positions: (broker.positions || []).filter(mine), orders: (broker.orders || []).filter(mine) };
}

/** Why the bot may not open a new setup right now (null = allowed). Management is never blocked. */
export function openBlocker({ broker, settings: s, env = {}, now = Date.now(), analysisAt }) {
  const acc = broker?.account;
  if (!acc) return 'EA belum terhubung';
  if (!s.enabled) return 'Bot OFF';
  if (acc.trade_mode !== 'demo' && !(s.allowReal && env.BOT_ALLOW_REAL === '1')) {
    return `Kunci DEMO aktif — akun ${String(acc.trade_mode || '?').toUpperCase()} tidak boleh dipakai bot`;
  }
  if (acc.hedging === false) return 'Akun NETTING — 5 layer butuh akun hedging (buka akun demo hedging di broker)';
  if (acc.trade_allowed === false) return 'Trading tidak diizinkan di MT5 (tombol Algo Trading mati / akun read-only)';
  const sym = broker.symbol;
  if (!sym || !(sym.bid > 0) || !(sym.ask > 0)) return 'Harga broker belum ada';
  if (sym.tick_time && now / 1000 - sym.tick_time > 180) return 'Market tutup / tidak ada tick baru';
  const spread = sym.ask - sym.bid;
  if (spread > s.maxSpread) return `Spread lebar (${r2(spread)} > ${s.maxSpread})`;
  const d = new Date(now);
  if (d.getUTCDay() === 6 || d.getUTCDay() === 0 || (d.getUTCDay() === 5 && d.getUTCHours() >= 19)) return 'Akhir pekan — tidak buka posisi baru';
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
 * Turn a plan into layer orders.
 * @returns {{ layers: object[], riskUsd: number, note?: string } | { reason: string }}
 */
export function buildLayers(plan, broker, s) {
  const sym = broker.symbol;
  const isBuy = plan.dir === 'buy', sg = isBuy ? 1 : -1;
  const { bid, ask } = sym;
  const mid = (bid + ask) / 2;
  const stopsDist = Math.max((sym.stops_level || 0) * (sym.point || 0.01), 0.1);
  const contract = sym.contract_size || 100;
  const lot = r2(normLot(Math.min(s.lot, HARD.maxLot), sym));
  const tp1 = plan.tps.find(t => t.label === 'TP1').price;
  const finalTp = ([...plan.tps].reverse().find(t => t.kind === 'extended') || { price: tp1 }).price;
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
    if ((price - sl) * sg < Math.max(stopsDist, 0.5)) continue; // too close to (or past) the stop
    const tp = i < Math.ceil(n / 2) ? tp1 : finalTp;
    const rr = ((tp - price) * sg) / ((price - sl) * sg);
    if (rr < s.minLayerRR) continue;
    if (layers.some(x => Math.abs(x.price - price) < 0.15 && x.type === type)) price = r2(price - sg * 0.2 * layers.length);
    layers.push({ layer: i + 1, type, volume: lot, price, sl, tp, rr: r2(rr), target: tp === tp1 ? 'TP1' : 'TP2' });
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
  return { layers, riskUsd: r2(riskOf(layers)), tp1, finalTp, note };
}

/** A new setup + its OPEN commands. */
export function openSetup(plan, broker, s, { now = Date.now(), id }) {
  const built = buildLayers(plan, broker, s);
  if (built.reason) return built;
  const setup = {
    id, dir: plan.dir, createdAt: now, sl: plan.sl, tp1: built.tp1, finalTp: built.finalTp,
    zone: { low: plan.zone.low, high: plan.zone.high, tf: plan.zone.tf },
    grade: plan.grade, entryMode: plan.entryMode, riskUsd: built.riskUsd, tp1Hit: false, layers: built.layers,
  };
  const commands = built.layers.map(l => ({
    action: 'OPEN', type: l.type, volume: l.volume, price: l.price, sl: l.sl, tp: l.tp, comment: commentFor(id, l.layer),
  }));
  return { setup, commands, note: built.note };
}

/**
 * Manage the live setup: break-even after TP1, cancel stale / run-away / invalidated pending layers,
 * close layers held too long, finish the setup when nothing is left.
 * @returns {{ commands: object[], setup: object|null, events: string[] }}
 */
export function manageSetup(setup, broker, s, now = Date.now()) {
  const events = [];
  const commands = [];
  if (!setup) return { commands, setup, events };
  const { positions, orders } = ours(broker, s);
  // a bot ticket whose comment the broker rewrote is treated as part of the live setup
  const belongs = (x) => (parseComment(x.comment)?.setupId ?? setup.id) === setup.id;
  const pos = positions.filter(belongs);
  const ord = orders.filter(belongs);
  const isBuy = setup.dir === 'buy';
  const { bid, ask } = broker.symbol || {};
  const px = isBuy ? bid : ask; // price the position would close at
  const next = { ...setup };

  if (pos.length) next.filled = true;
  if (!next.tp1Hit && px && setup.tp1 && (isBuy ? px >= setup.tp1 : px <= setup.tp1)) {
    next.tp1Hit = true;
    events.push(next.filled ? `TP1 ${setup.tp1} tercapai — sisa layer ke break-even` : `Harga lari ke TP1 ${setup.tp1} sebelum terisi — setup dibatalkan`);
  }
  // a TP1 layer the broker closed (gone, price nearer TP than SL) also means TP1 traded — covers a quick wick between syncs
  if (!next.tp1Hit && px && setup.tp1) {
    // ignore tickets the bot (or the kill switch) closed itself; price must be past halfway from the fill to TP1
    const closedByUs = new Set(setup.botClosed || []);
    const gone = (setup.seen || []).filter(t => t.pos && Math.abs(t.tp - setup.tp1) < 0.01 && !closedByUs.has(t.ticket) && !pos.some(p => p.ticket === t.ticket));
    const pastHalf = (t) => (isBuy ? px >= (t.open + setup.tp1) / 2 : px <= (t.open + setup.tp1) / 2);
    if (gone.some(pastHalf)) {
      next.tp1Hit = true;
      events.push(`Layer TP1 ditutup broker di ${setup.tp1} — sisa layer ke break-even`);
    }
  }

  if (next.tp1Hit) {
    for (const o of ord) commands.push({ action: 'CANCEL', ticket: o.ticket, why: 'TP1 sudah tercapai' });
    for (const p of pos) {
      const be = r2(p.price_open + (isBuy ? 0.1 : -0.1));
      const better = isBuy ? (p.sl || 0) < be - 0.01 : !p.sl || p.sl > be + 0.01;
      const room = isBuy ? bid - be : be - ask;
      if (better && room > 0.3) commands.push({ action: 'MODIFY', ticket: p.ticket, sl: be, tp: p.tp, why: 'SL ke break-even' });
    }
  } else {
    const age = now - setup.createdAt;
    const beyondSl = px && setup.sl && (isBuy ? px <= setup.sl : px >= setup.sl);
    for (const o of ord) {
      if (age > s.orderTtlH * 3600e3) commands.push({ action: 'CANCEL', ticket: o.ticket, why: `Order lebih dari ${s.orderTtlH} jam` });
      else if (beyondSl) commands.push({ action: 'CANCEL', ticket: o.ticket, why: 'Harga menembus SL setup' });
    }
  }
  for (const p of pos) {
    if (p.time && now / 1000 - p.time > s.maxHoldH * 3600) {
      commands.push({ action: 'CLOSE', ticket: p.ticket, why: `Ditahan lebih dari ${s.maxHoldH} jam` });
      next.botClosed = [...new Set([...(next.botClosed || []), p.ticket])];
    }
  }

  // done when the broker shows nothing left (after the EA has seen the orders at least once)
  if (setup.confirmed && !pos.length && !ord.length) {
    events.push(`Setup ${setup.id} selesai`);
    return { commands, setup: null, events, finished: next };
  }
  if (pos.length || ord.length) next.confirmed = true;
  next.seen = [...pos.map(p => ({ ticket: p.ticket, tp: p.tp, open: p.price_open, pos: true })), ...ord.map(o => ({ ticket: o.ticket }))];
  return { commands, setup: next, events };
}

/**
 * Rebuild the live setup from the bot's own tickets after the server lost its state (a restart on a host
 * without a persistent disk): direction from the order type, shared SL, nearest TP = TP1, farthest = final.
 * Layers already at break-even mean TP1 was reached.
 */
export function adoptSetup(positions, orders, now = Date.now()) {
  const all = [...positions, ...orders];
  if (!all.length) return null;
  const isBuy = /^BUY/.test(all[0].type);
  const tps = [...new Set(all.map(x => x.tp).filter(v => v > 0))].sort((a, b) => (isBuy ? a - b : b - a));
  const sls = all.map(x => x.sl).filter(v => v > 0);
  const prices = all.map(x => x.price_open ?? x.price);
  const times = all.map(x => x.time ?? x.time_setup).filter(v => v > 0);
  const id = all.map(x => parseComment(x.comment)?.setupId).find(Boolean) || 'adopt';
  const atBe = positions.some(p => p.sl > 0 && (isBuy ? p.sl >= p.price_open : p.sl <= p.price_open));
  return {
    id, dir: isBuy ? 'buy' : 'sell', createdAt: times.length ? Math.min(...times) * 1000 : now,
    sl: sls.length ? (isBuy ? Math.min(...sls) : Math.max(...sls)) : null,
    tp1: tps[0] ?? null, finalTp: tps.at(-1) ?? null,
    zone: { low: Math.min(...prices), high: Math.max(...prices), tf: '?' },
    grade: '?', entryMode: 'limit', riskUsd: null, tp1Hit: atBe, filled: positions.length > 0, confirmed: true, adopted: true, layers: [],
  };
}
