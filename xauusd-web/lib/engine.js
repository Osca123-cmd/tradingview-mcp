/**
 * XAUUSD analysis engine.
 * Structure from H4 + M30, entry/validation on M5 (supply-demand, SnR, FVG, BOS/CHoCH, liquidity, price action).
 * The market regime (strong trend / trend / range / breakout) picks the playbook: which zones qualify,
 * where SL goes, and how far TP1/TP2/TP3 are pushed (RR adapts to the market).
 * Standing rules kept in every regime:
 *  - trend verdict first; counter-trend is flagged (and avoided in strong trends / breakouts)
 *  - wide zones (> ~8 pts): entry 60-75% deep, scale-in offered
 *  - narrow zones (< ~6 pts): wider SL buffer + stop-hunt warning
 *  - TP1 never below 1:1.5, staged TPs that respect structure in the way
 *  - closed candles only for structure; invalid zones dropped; backup zone always given
 */
import { ema, rsi, atr, macd, adx, last } from './indicators.js';
import { findSwings, detectStructure, findFVGs, findZones, findEqualLevels, priceActionSignals } from './smc.js';
import { closedOnly } from './tvfeed.js';
import { detectRegime, playbook } from './regime.js';

export const TFS = {
  d1: { label: 'D1', sec: 86400, tv: '1D', count: 150 },
  h4: { label: 'H4', sec: 14400, tv: '240', count: 400 },
  m30: { label: 'M30', sec: 1800, tv: '30', count: 400 },
  m5: { label: 'M5', sec: 300, tv: '5', count: 400 },
};

const r2 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);

export function analyzeTF(key, rawBars, nowSec, labelOverride) {
  const meta = TFS[key];
  const bars = closedOnly(rawBars, meta.sec, nowSec);
  const closes = bars.map(b => b.close);
  const atrArr = atr(bars, 14);
  const atrV = last(atrArr) || 1;
  const e20 = ema(closes, 20), e50 = ema(closes, 50), e200 = ema(closes, 200);
  const rsiArr = rsi(closes, 14);
  const m = macd(closes);
  const ad = adx(bars, 14);
  const swings = findSwings(bars, 3);
  const structure = detectStructure(bars, swings);
  const fvgs = findFVGs(bars, atrV * 0.15);
  const label = labelOverride || meta.label;
  const zones = findZones(bars, structure, atrV, label);
  const eq = findEqualLevels(swings, atrV * 0.12);

  const close = closes.at(-1);
  const ema50 = last(e50), ema200 = last(e200), ema20 = last(e20);
  const highs = swings.filter(s => s.type === 'high');
  const lows = swings.filter(s => s.type === 'low');
  const lastHigh = highs.at(-1), lastLow = lows.at(-1);

  // trend score: structure (±2) + swing sequence (±1 each) + EMA position (±1 each)
  const reasons = [];
  let score = 0;
  if (structure.trend === 'up') { score += 2; reasons.push('struktur terakhir break ke atas'); }
  else if (structure.trend === 'down') { score -= 2; reasons.push('struktur terakhir break ke bawah'); }
  if (lastHigh?.label === 'HH') { score += 1; reasons.push('Higher High'); } else if (lastHigh?.label === 'LH') { score -= 1; reasons.push('Lower High'); }
  if (lastLow?.label === 'HL') { score += 1; reasons.push('Higher Low'); } else if (lastLow?.label === 'LL') { score -= 1; reasons.push('Lower Low'); }
  if (ema50 != null) { if (close > ema50) { score += 1; reasons.push('harga di atas EMA50'); } else { score -= 1; reasons.push('harga di bawah EMA50'); } }
  if (ema50 != null && ema200 != null) { if (ema50 > ema200) score += 1; else score -= 1; }
  const verdict = score >= 3 ? 'NAIK' : score <= -3 ? 'TURUN' : 'SIDEWAYS';

  return {
    key, label, bars, atr: atrV, close, atrSeries: atrArr, ema50Series: e50,
    ema20, ema50, ema200,
    rsi: last(rsiArr), macd: { line: last(m.line), signal: last(m.signal), hist: last(m.hist) },
    adx: last(ad.adx), pdi: last(ad.pdi), mdi: last(ad.mdi),
    swings, structure, fvgs, zones, eq,
    trend: { score, verdict, reasons },
  };
}

function prevWeekHL(d1) {
  if (!d1.length) return null;
  const weekStart = (t) => { const d = new Date(t * 1000); const day = (d.getUTCDay() + 6) % 7; return Math.floor(t / 86400) - day; };
  const lastWeek = weekStart(d1.at(-1).time);
  const prev = d1.filter(b => weekStart(b.time) === lastWeek - 7);
  if (!prev.length) return null;
  return { high: Math.max(...prev.map(b => b.high)), low: Math.min(...prev.map(b => b.low)) };
}

function asianRange(m5raw) {
  if (!m5raw.length) return null;
  const lastDay = Math.floor(m5raw.at(-1).time / 86400);
  const bars = m5raw.filter(b => Math.floor(b.time / 86400) === lastDay && new Date(b.time * 1000).getUTCHours() < 8);
  if (bars.length < 6) return null;
  return { high: Math.max(...bars.map(b => b.high)), low: Math.min(...bars.map(b => b.low)), from: bars[0].time, to: bars.at(-1).time };
}

/** Liquidity sweeps: wick beyond a level then close back inside, in the last `n` bars. */
function findSweeps(bars, levels, n) {
  const out = [];
  for (let i = Math.max(0, bars.length - n); i < bars.length; i++) {
    const b = bars[i];
    for (const lv of levels) {
      if (lv.side === 'high' && b.high > lv.price && b.close < lv.price) out.push({ ...lv, dir: 'bear', time: b.time });
      if (lv.side === 'low' && b.low < lv.price && b.close > lv.price) out.push({ ...lv, dir: 'bull', time: b.time });
    }
  }
  // keep latest per level, and only sweeps price has not since run through
  const lastClose = bars.at(-1)?.close;
  const seen = new Map();
  for (const s of out) seen.set(`${s.name}@${s.price}`, s);
  return [...seen.values()].filter(s => (s.dir === 'bull' ? lastClose > s.price : lastClose < s.price));
}

function clusterLevels(levels, tol) {
  const sorted = [...levels].sort((a, b) => a.price - b.price);
  const out = [];
  for (const lv of sorted) {
    const prev = out.at(-1);
    if (prev && Math.abs(lv.price - prev.price) <= tol) {
      if (!prev.labels.includes(lv.label)) prev.labels.push(lv.label);
      prev.strong = prev.strong || lv.strong;
      prev.target = prev.target || lv.target;
    } else out.push({ price: lv.price, labels: [lv.label], strong: !!lv.strong, target: !!lv.target });
  }
  return out;
}

/** with = trade along the regime, counter = against it, range = either edge of a sideways market. */
/** Price scale of the instrument: gold = 1 (every absolute constant here is in gold dollars), BTC ≈ 50. */
const U = (ctx) => ctx.cfg?.unit || 1;

function roleOf(dir, regime) {
  if (regime.type === 'RANGE' || regime.type === 'CHOP') return 'range';
  return (regime.dir === 'up') === (dir === 'buy') ? 'with' : 'counter';
}

function candidateZones(dir, ctx) {
  const { price, h4, m30, regime, dealing } = ctx;
  const isBuy = dir === 'buy';
  const zoneDir = isBuy ? 'demand' : 'supply';
  const atrH4 = h4.atr, atrM30 = m30.atr;
  const role = roleOf(dir, regime);
  const r = regime.range;

  let cands = [...h4.zones, ...m30.zones]
    .filter(z => z.valid && z.dir === zoneDir && z.touches < 3)
    .filter(z => isBuy ? z.low < price && z.high > price - atrH4 * 4 : z.high > price && z.low < price + atrH4 * 4)
    .map(z => ({ ...z }));

  // regime-specific zones
  if (regime.type === 'RANGE') {
    const w = Math.max(atrM30 * 0.6, Math.min(r.height * 0.2, atrH4 * 0.6));
    const edge = isBuy
      ? { low: r.low, high: r.low + w, cause: 'Batas bawah range' }
      : { low: r.high - w, high: r.high, cause: 'Batas atas range' };
    if (isBuy ? edge.low < price : edge.high > price) {
      cands.push({ ...edge, dir: zoneDir, tf: 'Range', time: r.from, touches: 0, valid: true, synthetic: true });
    }
    // only zones at the edge of the range are tradable; the middle is a coin flip
    const band = r.height * 0.35;
    cands = cands.filter(z => z.synthetic || (isBuy ? (z.low + z.high) / 2 <= r.low + band : (z.low + z.high) / 2 >= r.high - band));
  }
  if (regime.type === 'BREAKOUT' && role === 'with') {
    const edgeP = regime.dir === 'up' ? r.high : r.low;
    const half = Math.max(atrM30 * 0.5, 1.5 * U(ctx));
    const z = { low: edgeP - half, high: edgeP + half, cause: `Retest level breakout ${edgeP.toFixed(2)}`, dir: zoneDir, tf: 'Retest', time: r.from, touches: 0, valid: true, synthetic: true };
    if (isBuy ? z.low < price : z.high > price) cands.push(z);
  }

  for (const z of cands) {
    const conf = [];
    let s = 0;
    if (z.tf === 'H4') { s += 3; conf.push('Zona H4'); } else if (z.synthetic) s += 3; else s += 2;
    const overlap = cands.find(o => o !== z && o.tf !== z.tf && o.low <= z.high && o.high >= z.low);
    if (overlap) { s += 2; conf.push(`Konfluens ${z.tf} + ${overlap.tf}`); }
    if (z.touches === 0) { s += 2; if (!z.synthetic) conf.push('Fresh (belum disentuh)'); } else if (z.touches === 1) s += 1;
    if (/CHoCH/.test(z.cause)) { s += 1; conf.push('Asal CHoCH'); }
    if (/Displacement/.test(z.cause)) { s += 1; conf.push('Displacement + FVG'); }
    if (z.synthetic) conf.push(z.cause);
    const fvgNear = [...m30.fvgs, ...h4.fvgs].find(g => g.dir === (isBuy ? 'bull' : 'bear') && g.bottom <= z.high + atrM30 && g.top >= z.low - atrM30);
    if (fvgNear) { s += 1; z.fvg = fvgNear; }
    const mid = (z.high + z.low) / 2;
    z.discount = isBuy ? mid < dealing.eq : mid > dealing.eq;
    if (z.discount && regime.type !== 'TREND_STRONG') s += 1;
    const dist = isBuy ? Math.max(0, price - z.high) : Math.max(0, z.low - price);
    z.dist = dist;
    // strong trends rarely retrace deep: prefer the nearer, shallower zones
    s -= (dist / atrH4) * (regime.type === 'TREND_STRONG' && role === 'with' ? 1.5 : 1);
    z.score = s;
    z.conf = conf;
  }
  // weak trend: only buy in discount / sell in premium of the H4 dealing range (pullback deep enough)
  const tf = ctx.cfg.trendFilter;
  if (regime.type === 'TREND' && role === 'with' && tf !== 'none') {
    cands = cands.filter(z => (tf === 'discount' || tf === 'both' ? (z.discount || z.synthetic) : true)
      && (tf === 'htf' || tf === 'both' ? (z.tf === 'H4' || z.conf.some(c => /Konfluens/.test(c))) : true));
  }
  cands.sort((a, b) => a.dist - b.dist);
  return cands;
}

function buildPlan(dir, ctx) {
  const { price, h4, m30, m5, levels, regime, pb } = ctx;
  const isBuy = dir === 'buy';
  const sgnT = isBuy ? 1 : -1; // direction of profit
  const atrH4 = h4.atr, atrM30 = m30.atr;
  const role = roleOf(dir, regime);
  const r = regime.range;

  const cands = candidateZones(dir, ctx);
  const worthy = cands.filter(z => z.score >= 2.5);
  const pick = worthy.length ? worthy : cands;
  let zone = pick[0];
  if (!zone) return null;
  const backup = pick.find(z => (isBuy ? z.high < zone.low : z.low > zone.high));

  // top-down refinement: a wide HTF zone is traded from the freshest M30/M5 order block inside it
  const u = U(ctx);
  if (zone.high - zone.low > Math.max(8 * u, atrM30 * 1.2)) {
    const inner = [...m30.zones, ...(m5.label === 'M5' ? m5.zones : [])]
      .filter(z => z.valid && z.dir === zone.dir && z.touches < 2 && z !== zone && z.low >= zone.low - 0.5 * u && z.high <= zone.high + 0.5 * u && (z.high - z.low) < (zone.high - zone.low) * 0.6)
      .filter(z => isBuy ? z.low < price : z.high > price)
      .sort((a, b) => (isBuy ? b.high - a.high : a.low - b.low));
    if (inner.length) {
      const z = inner[0];
      zone = { ...zone, low: z.low, high: z.high, refinedFrom: `${zone.tf} ${r2(zone.low)}–${r2(zone.high)}`, tf: `${z.tf} (dlm ${zone.tf})`, touches: z.touches,
        conf: [...zone.conf, `OB ${z.tf} di dalam zona ${zone.tf}`], dist: isBuy ? Math.max(0, price - z.high) : Math.max(0, z.low - price) };
    }
  }

  // ---- entry (deep in wide zones, scale-in for wide/retested zones)
  const w = zone.high - zone.low;
  const near = isBuy ? Math.min(zone.high, price) : Math.max(zone.low, price);
  const span = Math.abs(near - (isBuy ? zone.low : zone.high));
  const depth = w > 8 * u ? 0.65 : w > 4 * u ? 0.5 : 0.35;
  const entry = near - sgnT * span * depth;
  const scaleIn = (w > 6 * u || zone.touches > 0)
    ? [0.15, 0.5, 0.85].map((d, i) => ({ pct: [30, 40, 30][i], price: r2(near - sgnT * span * d) }))
    : null;

  // ---- stop loss: wick-proof buffer, wider for narrow zones and hot volatility; beyond the range edge in a range
  const m5bars = m5.bars.slice(-60);
  const avgWick = m5bars.reduce((a, b) => a + (isBuy ? Math.min(b.open, b.close) - b.low : b.high - Math.max(b.open, b.close)), 0) / Math.max(1, m5bars.length);
  const narrow = w < 6 * u;
  let buffer = narrow ? Math.max(2 * u, atrM30 * 0.5, avgWick * 2) : Math.max(0.8 * u, atrM30 * 0.25, avgWick);
  if (regime.volatility === 'TINGGI') buffer *= 1.3;
  let slBase = isBuy ? zone.low : zone.high;
  // in a range, a zone hugging the edge puts SL beyond the edge (survives the classic edge sweep)
  if (regime.type === 'RANGE' && Math.abs((isBuy ? r.low : r.high) - slBase) < atrH4 * 0.5) slBase = isBuy ? Math.min(zone.low, r.low) : Math.max(zone.high, r.high);
  const sl = slBase - sgnT * buffer;
  const risk = Math.abs(entry - sl);
  const rrOf = (p) => ((p - entry) * sgnT) / risk;

  // ---- targets: structure in the way + regime targets
  const obstacles = [];
  const add = (p, label, strong, target = false) => { if (p != null && (p - entry) * sgnT > 0) obstacles.push({ price: p, label, strong, target }); };
  for (const tf of [h4, m30]) {
    for (const z of tf.zones) if (z.valid && z.dir === (isBuy ? 'supply' : 'demand')) add(isBuy ? z.low : z.high, `${isBuy ? 'Supply' : 'Demand'} ${tf.label}`, true);
    for (const g of tf.fvgs) if (g.dir === (isBuy ? 'bear' : 'bull')) add(isBuy ? g.bottom : g.top, `FVG ${tf.label}`, false);
    for (const s of tf.swings.slice(-10)) if (s.type === (isBuy ? 'high' : 'low')) add(s.price, `Swing ${s.type} ${tf.label}`, tf.label === 'H4');
  }
  for (const lv of levels) add(lv.price, lv.name, lv.strong);

  let cap = Infinity; // nothing beyond this is realistic
  if (regime.type === 'RANGE') {
    add(r.mid, 'Tengah range (EQ)', true, true);
    add(isBuy ? r.high : r.low, isBuy ? 'Batas atas range' : 'Batas bawah range', true, true);
    cap = (isBuy ? r.high : r.low);
  }
  if (regime.type === 'BREAKOUT' && role === 'with') {
    add(regime.dir === 'up' ? r.high + r.height : r.low - r.height, 'Measured move (tinggi range)', true, true);
  }
  if (regime.type === 'TREND_STRONG' && role === 'with') {
    const hs = h4.swings.filter(s => s.type === 'high').at(-1), ls = h4.swings.filter(s => s.type === 'low').at(-1);
    if (hs && ls) add(entry + sgnT * Math.abs(hs.price - ls.price), 'Proyeksi leg H4 (AB=CD)', false, true);
  }
  if (role === 'counter' && pb.counter === 'scalp') cap = entry + sgnT * risk * 2.2; // quick scalp only

  const clusters = clusterLevels(obstacles.filter(o => (cap === Infinity || (o.price - cap) * sgnT <= 1e-9)), atrM30 * 0.3)
    .filter(c => Math.abs(c.price - entry) > risk * 0.25);
  if (!isBuy) clusters.reverse();

  const front = (p) => p - sgnT * Math.min(0.5 * u, atrM30 * 0.1); // exit a little before the level
  const tp1Min = role === 'with' ? (regime.type === 'TREND' && ctx.cfg.trendTp1Min ? ctx.cfg.trendTp1Min : pb.tp1Min) : 1.5;
  const maxR = regime.type === 'TREND_STRONG' ? 6 : 4.5;
  const tps = [];
  const warnings = [];
  let viable = true;

  const blockers = clusters.filter(c => c.strong && rrOf(front(c.price)) < tp1Min);
  if (blockers.length) {
    const b = blockers[0];
    const p = front(b.price);
    if (rrOf(p) >= 0.6) {
      tps.push({ kind: 'partial', label: 'TP0 (partial)', price: r2(p), rr: r2(rrOf(p)), reason: `Hambatan terdekat: ${b.labels.join(', ')}` });
      warnings.push(`Ada hambatan (${b.labels.join(', ')}) di ${r2(b.price)} sebelum 1:${tp1Min} — amankan sebagian / SL ke BE di sana.`);
    }
  }
  const beyond = clusters.filter(c => rrOf(front(c.price)) >= tp1Min);
  let tp1;
  if (beyond.length && rrOf(front(beyond[0].price)) <= maxR) {
    tp1 = { kind: 'realistic', label: 'TP1', price: r2(front(beyond[0].price)), reason: beyond[0].labels.join(', ') };
  } else {
    const p = entry + sgnT * tp1Min * risk;
    tp1 = { kind: 'realistic', label: 'TP1', price: r2(p), reason: `RR 1:${tp1Min} (tidak ada struktur dekat)` };
    if (cap !== Infinity && (p - cap) * sgnT > 0) {
      viable = false;
      warnings.unshift(regime.type === 'RANGE'
        ? `Range terlalu sempit untuk RR 1:${tp1Min} dari zona ini — SKIP, tunggu harga lebih dekat ke batas range.`
        : 'Target scalp counter-trend tidak cukup ruang — SKIP.');
    }
  }
  tp1.rr = r2(rrOf(tp1.price));
  tps.push(tp1);

  if (role !== 'counter') {
    const next = beyond.find(c => rrOf(front(c.price)) >= tp1.rr + 0.8 && rrOf(front(c.price)) <= maxR + 2);
    if (next) tps.push({ kind: 'extended', label: 'TP2 (extended)', price: r2(front(next.price)), rr: r2(rrOf(front(next.price))), reason: `${next.labels.join(', ')} — hanya jika TP1 tembus` });
    const run = beyond.filter(c => (c.target || c.labels.some(l => /PDH|PDL|PWH|PWL|EQH|EQL|H4/.test(l))) && (!next || rrOf(c.price) > rrOf(next.price) + 0.5));
    if (run.length && regime.type !== 'RANGE') tps.push({ kind: 'extended', label: 'TP3 (runner)', price: r2(front(run[0].price)), rr: r2(rrOf(front(run[0].price))), reason: `Target: ${run[0].labels.join(', ')}` });
  }

  // ---- status vs price + confirmation
  const inZone = price <= zone.high && price >= zone.low;
  const beyondZone = isBuy ? price < zone.low : price > zone.high;
  const pa = priceActionSignals(m5.bars, 4).filter(s => s.dir === (isBuy ? 'bull' : 'bear') && (isBuy ? s.low <= zone.high + buffer : s.high >= zone.low - buffer));
  const m5choch = m5.structure.events.filter(e => e.dir === (isBuy ? 'bull' : 'bear') && e.idx >= m5.bars.length - 12);
  // range: sweep of the edge then close back inside is the classic trigger
  const edgeSweep = regime.type === 'RANGE' && m30.bars.slice(-6).some(b => isBuy ? b.low < r.low && b.close > r.low : b.high > r.high && b.close < r.high);
  const confirms = [...pa.map(p => p.name), ...m5choch.map(e => `${e.type} M5`), ...(edgeSweep ? ['sweep batas range + close kembali'] : [])];
  let status, statusText;
  if (beyondZone) { status = 'warning'; statusText = 'Harga menembus zona (candle belum close) — tunggu close, siapkan zona backup'; }
  else if (inZone && confirms.length) { status = 'confirmed'; statusText = `Harga di zona + konfirmasi: ${confirms.join(', ')}`; }
  else if (inZone) { status = 'inzone'; statusText = 'Harga sudah di zona — tunggu konfirmasi price action M5 (engulfing / pin bar / CHoCH)'; }
  else { status = 'waiting'; statusText = `Menunggu harga ${isBuy ? 'turun' : 'naik'} ke zona (${r2(zone.dist)} poin lagi)`; }
  if (pb.noTrade && !ctx.cfg.chopTrade) { viable = false; warnings.unshift('Market SIDEWAYS CHOPPY — tidak ada setup bagus. Rencana ini hanya referensi; lebih baik tunggu.'); }
  if (!viable) { status = 'skip'; statusText = pb.noTrade ? 'TUNGGU — market choppy, tidak ada edge' : 'SKIP — RR tidak memenuhi di kondisi market ini'; }

  if (narrow) warnings.push(`Zona sempit (${r2(w)} poin) — rawan stop-hunt, SL diberi buffer ${r2(buffer)} poin.`);
  if (w > 8 * u) warnings.push(`Zona lebar (${r2(w)} poin) — entry ditaruh ${Math.round(depth * 100)}% ke dalam zona; pertimbangkan scale-in.`);
  if (zone.touches >= 1) warnings.push(`Zona sudah disentuh ${zone.touches}x — kekuatannya berkurang.`);
  if (regime.volatility === 'TINGGI') warnings.push(`Volatilitas tinggi (ATR ${regime.volRatio.toFixed(1)}× normal) — SL dilebarkan, kecilkan lot.`);
  if (role === 'counter' && pb.counter === 'avoid') warnings.unshift(`MELAWAN ${regime.label} — TIDAK DISARANKAN. Hanya untuk referensi; tunggu tanda pembalikan (CHoCH H4).`);
  else if (role === 'counter') warnings.unshift(`COUNTER-TREND scalp melawan ${regime.label} — lot kecil, keluar penuh di TP1.`);

  // inducement / sweep: liquidity between price and zone, or a recent sweep in the trade direction
  const induce = levels.some(l => isBuy ? (l.side === 'low' && l.price > zone.high && l.price < price) : (l.side === 'high' && l.price < zone.low && l.price > price));
  const swept = edgeSweep || ctx.sweeps.some(s => s.dir === (isBuy ? 'bull' : 'bear'));
  const fitText = role === 'with' ? `Searah kondisi market (${regime.label})`
    : role === 'range' ? (zone.synthetic || zone.conf.length ? `Di batas range (${regime.label})` : 'Zona range')
      : `Melawan ${regime.label}`;
  const confluent = zone.tf === 'H4' || zone.synthetic || zone.conf.some(c => /Konfluens/.test(c));

  const checklist = [
    { ok: role !== 'counter', text: fitText },
    { ok: zone.touches <= 1, text: zone.touches === 0 ? 'Zona fresh' : `Zona disentuh ${zone.touches}x` },
    { ok: confluent, text: `Zona ${zone.tf}${zone.conf.some(c => /Konfluens/.test(c)) ? ' + konfluens' : ''}` },
    { ok: !!zone.fvg || /Displacement|Retest|range/i.test(zone.cause), text: 'FVG / displacement / level kunci' },
    { ok: regime.type === 'TREND_STRONG' && role === 'with' ? true : zone.discount, text: isBuy ? 'Area discount (atau trend kuat)' : 'Area premium (atau trend kuat)' },
    { ok: induce || swept, text: swept ? 'Liquidity sudah di-sweep' : induce ? 'Ada inducement sebelum zona' : 'Belum ada sweep / inducement' },
    { ok: viable && !blockers.length && tp1.rr >= tp1Min, text: blockers.length ? `Ada hambatan sebelum 1:${tp1Min}` : `TP1 bersih RR 1:${tp1.rr}` },
    { ok: status === 'confirmed', text: status === 'confirmed' ? 'Konfirmasi price action' : 'Belum ada konfirmasi M5' },
  ];
  const score = checklist.filter(c => c.ok).length;
  let grade = score >= 6 ? 'A' : score >= 4 ? 'B' : 'C';
  if (role === 'counter' && pb.counter === 'scalp' && grade === 'A') grade = 'B';
  if ((role === 'counter' && pb.counter === 'avoid') || !viable) grade = 'C';
  // weak trend has no edge on B setups in the backtest: only A setups are tradable there
  if (regime.type === 'TREND' && ctx.cfg.trendMinGrade === 'A' && grade === 'B') { grade = 'C'; warnings.push('Trend biasa (bukan trend kuat): hanya setup grade A yang layak — ini grade B, sebaiknya skip.'); }

  return {
    dir, role, withTrend: role === 'with', viable, grade, score, status, statusText,
    // range: enter on the sweep-and-reclaim candle, not a resting limit (backtest: limits get run over when ranges break)
    entryMode: regime.type === 'RANGE' && ctx.cfg.rangeEntry !== 'limit' ? 'confirm' : 'limit',
    zone: { tf: zone.tf, low: r2(zone.low), high: r2(zone.high), width: r2(w), touches: zone.touches, cause: zone.cause, time: zone.time, conf: zone.conf, dist: r2(zone.dist) },
    backup: backup ? { tf: backup.tf, low: r2(backup.low), high: r2(backup.high), width: r2(backup.high - backup.low), cause: backup.cause, time: backup.time } : null,
    entry: r2(entry), scaleIn, sl: r2(sl), risk: r2(risk), buffer: r2(buffer), narrow, tp1Min,
    tps, warnings, checklist,
    manage: role === 'counter' ? ['Lot kecil, ambil penuh di TP1, jangan ditahan.'] : pb.manage,
  };
}

/**
 * @param series {d1,h4,m30,m5} raw bars (the last one may still be forming)
 * @param opts.now unix seconds "now" (backtests pass the replay time)
 */
export function analyze(series, ratings, symbol, opts = {}) {
  const now = opts.now ?? Date.now() / 1000;
  const d1 = analyzeTF('d1', series.d1 || [], now);
  const h4 = analyzeTF('h4', series.h4 || [], now);
  const m30 = analyzeTF('m30', series.m30 || [], now);
  const m5 = series.m5?.length ? analyzeTF('m5', series.m5, now) : analyzeTF('m30', series.m30 || [], now, 'M30');
  const live = (series.m5 || []).at(-1) || (series.m30 || []).at(-1);
  const price = opts.price ?? live?.close ?? m5.close;

  // overall trend verdict (H4 weighted double)
  const combo = h4.trend.score * 2 + m30.trend.score;
  let trendText;
  if (h4.trend.verdict === m30.trend.verdict) trendText = h4.trend.verdict;
  else if (h4.trend.verdict === 'NAIK') trendText = m30.trend.verdict === 'TURUN' ? 'NAIK (M30 sedang pullback)' : 'NAIK (M30 konsolidasi)';
  else if (h4.trend.verdict === 'TURUN') trendText = m30.trend.verdict === 'NAIK' ? 'TURUN (M30 sedang pullback)' : 'TURUN (M30 konsolidasi)';
  else trendText = `SIDEWAYS (M30 ${m30.trend.verdict.toLowerCase()})`;

  // defaults chosen from the walk-forward backtest (see backtest.js): weak trend = H4 zones + grade A only; chop = no trade
  const cfg = { trendFilter: 'htf', trendMinGrade: 'A', chopTrade: false, ...(opts.cfg || {}) };
  const regime = detectRegime(h4, m30, price);
  const pb = playbook(regime);
  const trendDir = regime.dir === 'up' ? 'buy' : regime.dir === 'down' ? 'sell' : null;

  // H4 dealing range (last ~10 days) for premium / discount
  const recent = h4.bars.slice(-60);
  const rh = Math.max(...recent.map(b => b.high)), rl = Math.min(...recent.map(b => b.low));
  const dealing = { high: r2(rh), low: r2(rl), eq: (rh + rl) / 2 };
  dealing.zone = price > dealing.eq ? 'PREMIUM' : 'DISCOUNT';
  dealing.pct = Math.round(((price - rl) / (rh - rl)) * 100);

  // key levels
  const levels = [];
  const pd = d1.bars.at(-1);
  if (pd) { levels.push({ name: 'PDH', price: pd.high, side: 'high', strong: true }); levels.push({ name: 'PDL', price: pd.low, side: 'low', strong: true }); }
  const pw = prevWeekHL(d1.bars);
  if (pw) { levels.push({ name: 'PWH', price: pw.high, side: 'high', strong: true }); levels.push({ name: 'PWL', price: pw.low, side: 'low', strong: true }); }
  const asia = asianRange(series.m5?.length ? series.m5 : (series.m30 || []));
  if (asia) { levels.push({ name: 'Asia High', price: asia.high, side: 'high' }); levels.push({ name: 'Asia Low', price: asia.low, side: 'low' }); }
  for (const tf of [h4, m30]) for (const p of tf.eq) levels.push({ name: `${p.label} ${tf.label}`, price: p.price, side: p.type, strong: true });
  const step = cfg.roundStep || 50 * (cfg.unit || 1);
  for (let k = -2; k <= 2; k++) {
    const p = (Math.round(price / step) + k) * step;
    levels.push({ name: `Round ${p}`, price: p, side: p > price ? 'high' : 'low' });
  }
  for (const l of levels) l.price = r2(l.price);

  const liqLevels = levels.filter(l => !/Round/.test(l.name));
  const sweepMap = new Map();
  for (const s of [...findSweeps(m30.bars, liqLevels, 16), ...findSweeps(m5.bars, liqLevels, 24)]) sweepMap.set(`${s.name}@${s.price}`, s);
  const sweeps = [...sweepMap.values()];

  const ctx = { price, h4, m30, m5, levels, trendDir, trendText, dealing, sweeps, regime, pb, cfg };
  const buy = buildPlan('buy', ctx);
  const sell = buildPlan('sell', ctx);

  let primary = trendDir;
  if (!primary) {
    // range: the edge price is approaching; viable and better graded wins
    const sc = (p) => (p ? (p.viable ? 10 : 0) + p.score - (p.zone.dist || 0) / h4.atr : -99);
    primary = sc(buy) >= sc(sell) ? 'buy' : 'sell';
  }

  if (opts.lite) return { price, regime, plans: { buy, sell, primary }, atrH4: h4.atr };

  const tfSummary = (t) => ({
    tf: t.label, verdict: t.trend.verdict, score: t.trend.score, reasons: t.trend.reasons,
    close: r2(t.close), ema20: r2(t.ema20), ema50: r2(t.ema50), ema200: r2(t.ema200),
    rsi: r2(t.rsi), adx: r2(t.adx), atr: r2(t.atr), macdHist: r2(t.macd.hist),
    lastEvent: t.structure.events.at(-1) ? { type: t.structure.events.at(-1).type, dir: t.structure.events.at(-1).dir, level: r2(t.structure.events.at(-1).level), time: t.structure.events.at(-1).time } : null,
  });

  const narrative = buildNarrative({ price, trendText, h4, m30, m5, dealing, buy, sell, primary, sweeps, ratings, regime, pb });

  const overlay = (t) => ({
    zones: t.zones.filter(z => z.valid).slice(-12).map(z => ({ dir: z.dir, low: r2(z.low), high: r2(z.high), time: z.time, touches: z.touches, cause: z.cause, tf: z.tf })),
    fvgs: t.fvgs.slice(-10).map(g => ({ dir: g.dir, top: r2(g.top), bottom: r2(g.bottom), time: g.time, filledPct: Math.round(g.filledPct * 100) })),
    events: t.structure.events.slice(-8).map(e => ({ type: e.type, dir: e.dir, level: r2(e.level), swingTime: e.swingTime, time: e.time })),
    swings: t.swings.slice(-16).map(s => ({ type: s.type, label: s.label, price: r2(s.price), time: s.time })),
  });

  return {
    symbol, generatedAt: Date.now(), price: r2(price),
    lastBarTime: live?.time,
    trend: { text: trendText, dir: trendDir, combo },
    regime: {
      type: regime.type, dir: regime.dir, label: regime.label, why: regime.why,
      adx: r2(regime.adx), er: r2(regime.er), volatility: regime.volatility, volRatio: r2(regime.volRatio),
      range: { high: r2(regime.range.high), low: r2(regime.range.low), mid: r2(regime.range.mid), height: r2(regime.range.height) },
      playbook: { name: pb.name, summary: pb.summary, tp1Min: pb.tp1Min, counter: pb.counter },
    },
    dealing: { ...dealing, eq: r2(dealing.eq) },
    timeframes: { d1: tfSummary(d1), h4: tfSummary(h4), m30: tfSummary(m30), m5: tfSummary(m5) },
    ratings,
    levels: levels.filter(l => !/Round/.test(l.name) || Math.abs(l.price - price) < h4.atr * 2),
    sweeps: sweeps.map(s => ({ name: s.name, price: s.price, dir: s.dir, time: s.time })),
    plans: { buy, sell, primary },
    narrative,
    chart: {
      bars: {
        h4: (series.h4 || []).slice(-200), m30: (series.m30 || []).slice(-250), m5: (series.m5 || []).slice(-250),
      },
      overlays: { h4: overlay(h4), m30: overlay(m30), m5: overlay(m5) },
    },
  };
}

function buildNarrative({ price, trendText, h4, m30, m5, dealing, buy, sell, primary, sweeps, ratings, regime, pb }) {
  const lines = [];
  lines.push(`Kondisi market: ${regime.label} (${regime.why.join(', ')}). Volatilitas ${regime.volatility.toLowerCase()}.`);
  lines.push(`Strategi: ${pb.name} — ${pb.summary}`);
  lines.push(`Trend H4/M30: ${trendText}. Harga ${r2(price)} di area ${dealing.zone} (${dealing.pct}% dari range H4 ${dealing.low}–${dealing.high}).`);
  const ev = (t) => { const e = t.structure.events.at(-1); return e ? `${e.type} ${e.dir === 'bull' ? 'bullish' : 'bearish'} di ${r2(e.level)}` : 'belum ada break struktur'; };
  lines.push(`Struktur: H4 ${ev(h4)}; M30 ${ev(m30)}; M5 ${ev(m5)}.`);
  lines.push(`Momentum: RSI H4 ${r2(h4.rsi)}, RSI M30 ${r2(m30.rsi)}, ADX H4 ${r2(h4.adx)}. ATR M30 ≈ ${r2(m30.atr)} poin.`);
  if (sweeps.length) lines.push(`Liquidity sweep terbaru: ${sweeps.slice(-3).map(s => `${s.name} (${s.dir === 'bull' ? 'sweep bawah → bullish' : 'sweep atas → bearish'})`).join(', ')}.`);
  if (ratings?.['30'] != null) lines.push(`Rating teknikal TradingView: M5 ${ratings['5']?.label ?? '-'}, M30 ${ratings['30']?.label ?? '-'}, H4 ${ratings['240']?.label ?? '-'}, D1 ${ratings['1D']?.label ?? '-'}.`);
  const p = primary === 'buy' ? buy : sell;
  if (p) {
    lines.push(`Rencana utama: ${p.dir.toUpperCase()} dari zona ${p.zone.tf} ${p.zone.low}–${p.zone.high}, entry ${p.entry}, SL ${p.sl}, ${p.tps.map(t => `${t.label} ${t.price} (1:${t.rr})`).join(', ')}. Grade ${p.grade}.`);
    lines.push(`Status: ${p.statusText}.`);
    if (p.backup) lines.push(`Kalau zona utama jebol (candle close menembus), zona backup: ${p.backup.tf} ${p.backup.low}–${p.backup.high}.`);
  }
  return lines;
}
