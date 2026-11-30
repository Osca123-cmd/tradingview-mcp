/**
 * Smart-money-concept primitives on closed bars:
 * swings, HH/HL/LH/LL labels, BOS / CHoCH, FVG, order-block supply/demand zones, liquidity pools.
 */

/** Fractal swings. A swing at i is confirmed once k bars to its right have closed. */
export function findSwings(bars, k = 3) {
  const swings = [];
  for (let i = k; i < bars.length - k; i++) {
    let isH = true, isL = true;
    for (let j = 1; j <= k; j++) {
      if (!(bars[i].high > bars[i - j].high && bars[i].high >= bars[i + j].high)) isH = false;
      if (!(bars[i].low < bars[i - j].low && bars[i].low <= bars[i + j].low)) isL = false;
      if (!isH && !isL) break;
    }
    if (isH) swings.push({ type: 'high', idx: i, time: bars[i].time, price: bars[i].high, confirmIdx: i + k });
    if (isL) swings.push({ type: 'low', idx: i, time: bars[i].time, price: bars[i].low, confirmIdx: i + k });
  }
  // HH/LH and HL/LL labels
  let prevH = null, prevL = null;
  for (const s of swings) {
    if (s.type === 'high') { s.label = prevH == null ? 'H' : s.price > prevH.price ? 'HH' : 'LH'; prevH = s; }
    else { s.label = prevL == null ? 'L' : s.price > prevL.price ? 'HL' : 'LL'; prevL = s; }
  }
  return swings;
}

/**
 * Walk bars in time order and record structure breaks on candle CLOSE.
 * Break in the direction of the current trend = BOS, against it = CHoCH.
 */
export function detectStructure(bars, swings) {
  const events = [];
  let trend = null;
  let lastH = null, lastL = null;
  const byConfirm = new Map();
  for (const s of swings) {
    if (!byConfirm.has(s.confirmIdx)) byConfirm.set(s.confirmIdx, []);
    byConfirm.get(s.confirmIdx).push(s);
  }
  for (let t = 0; t < bars.length; t++) {
    for (const s of byConfirm.get(t) || []) {
      if (s.type === 'high') lastH = { ...s, broken: false };
      else lastL = { ...s, broken: false };
    }
    const c = bars[t].close;
    if (lastH && !lastH.broken && t > lastH.idx && c > lastH.price) {
      events.push({ type: trend === 'down' ? 'CHoCH' : 'BOS', dir: 'bull', level: lastH.price, swingIdx: lastH.idx, swingTime: lastH.time, idx: t, time: bars[t].time });
      lastH.broken = true;
      trend = 'up';
    }
    if (lastL && !lastL.broken && t > lastL.idx && c < lastL.price) {
      events.push({ type: trend === 'up' ? 'CHoCH' : 'BOS', dir: 'bear', level: lastL.price, swingIdx: lastL.idx, swingTime: lastL.time, idx: t, time: bars[t].time });
      lastL.broken = true;
      trend = 'down';
    }
  }
  return { events, trend, lastHigh: lastH, lastLow: lastL };
}

/** Fair value gaps (3-candle imbalance), with fill tracking. Returns the gaps that are not fully filled. */
export function findFVGs(bars, minSize = 0) {
  const gaps = [];
  for (let i = 2; i < bars.length; i++) {
    const a = bars[i - 2], c = bars[i];
    if (a.high < c.low && c.low - a.high >= minSize) {
      gaps.push({ dir: 'bull', top: c.low, bottom: a.high, idx: i - 1, time: bars[i - 1].time });
    } else if (a.low > c.high && a.low - c.high >= minSize) {
      gaps.push({ dir: 'bear', top: a.low, bottom: c.high, idx: i - 1, time: bars[i - 1].time });
    }
  }
  for (const g of gaps) {
    g.filledPct = 0;
    for (let j = g.idx + 2; j < bars.length; j++) {
      const b = bars[j];
      const size = g.top - g.bottom;
      if (g.dir === 'bull' && b.low < g.top) g.filledPct = Math.max(g.filledPct, Math.min(1, (g.top - b.low) / size));
      if (g.dir === 'bear' && b.high > g.bottom) g.filledPct = Math.max(g.filledPct, Math.min(1, (b.high - g.bottom) / size));
      if (g.filledPct >= 1) break;
    }
  }
  return gaps.filter(g => g.filledPct < 1);
}

/**
 * Order-block style supply/demand zones.
 * Demand = last bearish candle before the impulse leg that broke structure up (or that displaced with an FVG).
 * Supply = mirror. Zones are then checked against every later candle: closed through = invalid, re-entries = touches.
 */
export function findZones(bars, structure, atrVal, tfLabel) {
  const raw = [];
  const minW = atrVal * 0.25;

  const makeZone = (dir, obIdx, originIdx, cause) => {
    let lo = bars[obIdx].low, hi = bars[obIdx].high;
    // a tiny OB candle is widened with its neighbour so the zone reflects a real base
    if (hi - lo < minW && obIdx > 0) { lo = Math.min(lo, bars[obIdx - 1].low); hi = Math.max(hi, bars[obIdx - 1].high); }
    // a huge OB candle is refined to its body, then capped from the origin side (low for demand, high for supply)
    const maxW = atrVal * 1.0;
    if (hi - lo > maxW) {
      const b = bars[obIdx];
      if (dir === 'demand') { hi = Math.max(lo + minW, Math.min(hi, Math.max(b.open, b.close))); if (hi - lo > maxW) hi = lo + maxW; }
      else { lo = Math.min(hi - minW, Math.max(lo, Math.min(b.open, b.close))); if (hi - lo > maxW) lo = hi - maxW; }
    }
    raw.push({ dir, low: lo, high: hi, idx: obIdx, time: bars[obIdx].time, originIdx, cause, tf: tfLabel });
  };

  // 1) zones from structure breaks
  for (const ev of structure.events) {
    if (ev.dir === 'bull') {
      // lowest point between the broken swing and the break = origin of the impulse
      let lowIdx = ev.swingIdx;
      for (let j = ev.swingIdx; j <= ev.idx; j++) if (bars[j].low < bars[lowIdx].low) lowIdx = j;
      let ob = -1;
      for (let j = lowIdx; j >= Math.max(0, lowIdx - 6); j--) if (bars[j].close < bars[j].open) { ob = j; break; }
      if (ob < 0) ob = lowIdx;
      makeZone('demand', ob, ev.idx, `${ev.type} bullish`);
    } else {
      let highIdx = ev.swingIdx;
      for (let j = ev.swingIdx; j <= ev.idx; j++) if (bars[j].high > bars[highIdx].high) highIdx = j;
      let ob = -1;
      for (let j = highIdx; j >= Math.max(0, highIdx - 6); j--) if (bars[j].close > bars[j].open) { ob = j; break; }
      if (ob < 0) ob = highIdx;
      makeZone('supply', ob, ev.idx, `${ev.type} bearish`);
    }
  }

  // 2) zones from displacement candles (big body that left an FVG)
  for (let i = 2; i < bars.length - 1; i++) {
    const b = bars[i];
    const body = Math.abs(b.close - b.open);
    if (body < atrVal * 1.3) continue;
    const prev = bars[i - 1], next = bars[i + 1];
    if (b.close > b.open && prev.high < next.low) {
      let ob = i - 1;
      for (let j = i - 1; j >= Math.max(0, i - 4); j--) if (bars[j].close < bars[j].open) { ob = j; break; }
      makeZone('demand', ob, i, 'Displacement + FVG');
    } else if (b.close < b.open && prev.low > next.high) {
      let ob = i - 1;
      for (let j = i - 1; j >= Math.max(0, i - 4); j--) if (bars[j].close > bars[j].open) { ob = j; break; }
      makeZone('supply', ob, i, 'Displacement + FVG');
    }
  }

  // dedupe: merge overlapping zones of the same direction, keep the earliest origin
  raw.sort((a, b) => a.idx - b.idx);
  const zones = [];
  for (const z of raw) {
    const dup = zones.find(o => o.dir === z.dir && z.low <= o.high && z.high >= o.low && Math.abs(o.idx - z.idx) <= 8);
    if (dup) {
      if (!dup.cause.includes(z.cause)) dup.cause += ` · ${z.cause}`;
      dup.originIdx = Math.max(dup.originIdx, z.originIdx);
      continue;
    }
    zones.push({ ...z });
  }

  // validity + touches, measured only after the impulse that created the zone
  for (const z of zones) {
    z.touches = 0;
    z.valid = true;
    let outside = true;
    for (let j = z.originIdx + 1; j < bars.length; j++) {
      const b = bars[j];
      if (z.dir === 'demand') {
        if (b.close < z.low) { z.valid = false; z.invalidTime = b.time; break; }
        const inside = b.low <= z.high;
        if (inside && outside) z.touches++;
        outside = !inside;
      } else {
        if (b.close > z.high) { z.valid = false; z.invalidTime = b.time; break; }
        const inside = b.high >= z.low;
        if (inside && outside) z.touches++;
        outside = !inside;
      }
    }
    z.width = z.high - z.low;
  }
  return zones;
}

/** Equal highs / equal lows = resting liquidity. */
export function findEqualLevels(swings, tol) {
  const pools = [];
  const check = (type) => {
    const list = swings.filter(s => s.type === type).slice(-12);
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        if (Math.abs(list[i].price - list[j].price) <= tol) {
          const price = type === 'high' ? Math.max(list[i].price, list[j].price) : Math.min(list[i].price, list[j].price);
          if (!pools.some(p => p.type === type && Math.abs(p.price - price) <= tol)) {
            pools.push({ type, label: type === 'high' ? 'EQH' : 'EQL', price, time: list[i].time, time2: list[j].time });
          }
        }
      }
    }
  };
  check('high'); check('low');
  return pools;
}

/** Single-candle price-action triggers on the last few closed bars. */
export function priceActionSignals(bars, lookback = 4) {
  const out = [];
  for (let i = Math.max(1, bars.length - lookback); i < bars.length; i++) {
    const b = bars[i], p = bars[i - 1];
    const body = Math.abs(b.close - b.open);
    const range = b.high - b.low || 1e-9;
    const upper = b.high - Math.max(b.open, b.close);
    const lower = Math.min(b.open, b.close) - b.low;
    if (b.close > b.open && p.close < p.open && b.close >= p.open && b.open <= p.close) out.push({ dir: 'bull', name: 'Bullish engulfing', idx: i, time: b.time, low: b.low, high: b.high });
    if (b.close < b.open && p.close > p.open && b.close <= p.open && b.open >= p.close) out.push({ dir: 'bear', name: 'Bearish engulfing', idx: i, time: b.time, low: b.low, high: b.high });
    if (lower >= body * 2 && lower / range >= 0.55) out.push({ dir: 'bull', name: 'Pin bar / hammer', idx: i, time: b.time, low: b.low, high: b.high });
    if (upper >= body * 2 && upper / range >= 0.55) out.push({ dir: 'bear', name: 'Pin bar / shooting star', idx: i, time: b.time, low: b.low, high: b.high });
  }
  return out;
}
