import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULTS, HARD, sanitizeSettings, pickSignal, buildLayers, openSetup, manageSetup, openBlocker, zoneUsed, parseComment, commentFor,
  targetsOf, trackVirtual, adoptSetup, marketCondition,
} from '../lib/autotrader.js';
import { MARKETS, marketFor } from '../lib/markets.js';

// Wed 2026-12-02 10:00 UTC
const NOW = Date.UTC(2026, 11, 2, 10, 0, 0);

const buyPlan = (over = {}) => ({
  dir: 'buy', viable: true, grade: 'A', score: 7, status: 'waiting', statusText: 'Menunggu', entryMode: 'limit',
  zone: { tf: 'H4', low: 2640, high: 2648, dist: 4 }, entry: 2643, sl: 2636,
  tps: [{ label: 'TP1', kind: 'realistic', price: 2664, rr: 3 }, { label: 'TP2 (extended)', kind: 'extended', price: 2680, rr: 5.3 }],
  ...over,
});
const analysis = (plan, over = {}) => ({ regime: { type: 'TREND_STRONG', dir: 'up', label: 'UPTREND KUAT' }, timeframes: { h4: { atr: 20 } }, plans: { buy: plan, sell: null, primary: 'buy' }, ...over });
const broker = (over = {}) => ({
  account: { login: 1, trade_mode: 'demo', balance: 5000, equity: 5000, trade_allowed: true },
  symbol: { name: 'XAUUSD', bid: 2652, ask: 2652.2, point: 0.01, stops_level: 0, contract_size: 100, vol_min: 0.01, vol_step: 0.01, tick_time: NOW / 1000 },
  positions: [], orders: [], today: { closed_profit: 0 },
  ...over,
});
const S = sanitizeSettings({ ...DEFAULTS, enabled: true });
const at = (bid) => ({ ...broker().symbol, bid, ask: bid + 0.2 });

test('settings never exceed 5 layers or 0.02 lot', () => {
  const s = sanitizeSettings({ maxLayers: 12, lot: 1 });
  assert.equal(s.maxLayers, HARD.maxLayers);
  assert.equal(s.lot, HARD.maxLot);
  assert.equal(sanitizeSettings({ lot: 0.01, maxLayers: 2 }).lot, 0.01);
  assert.equal(sanitizeSettings({}).enabled, false, 'bot starts off');
  const btc = sanitizeSettings({}, MARKETS.BTCUSD);
  assert.equal(btc.magic, 240778);
  assert.equal(btc.feed, 'BITSTAMP:BTCUSD');
  assert.equal(btc.maxSpread, 60);
});

test('EA symbols map to markets', () => {
  assert.equal(marketFor('XAUUSDm').id, 'XAUUSD');
  assert.equal(marketFor('GOLD').id, 'XAUUSD');
  assert.equal(marketFor('BTCUSD.r').id, 'BTCUSD');
  assert.equal(marketFor('Bitcoin').id, 'BTCUSD');
  assert.equal(marketFor('EURUSD'), null);
  assert.equal(marketFor('CRYPTO1', 'BTCUSD').id, 'BTCUSD', 'EA Market input wins');
});

test('agent 1 reads the market condition', () => {
  assert.equal(marketCondition(analysis(buyPlan())).condition, 'UPTREND');
  assert.equal(marketCondition({ regime: { type: 'TREND', dir: 'down' } }).condition, 'DOWNTREND');
  assert.equal(marketCondition({ regime: { type: 'RANGE', dir: null } }).condition, 'SIDEWAYS');
});

test('signal filter mirrors the backtest', () => {
  assert.ok(pickSignal(analysis(buyPlan())).plan);
  assert.match(pickSignal(analysis(buyPlan({ grade: 'C' }))).reason, /Grade C/);
  assert.match(pickSignal(analysis(buyPlan(), { regime: { type: 'CHOP' } })).reason, /choppy/);
  assert.match(pickSignal(analysis(buyPlan({ zone: { low: 2600, high: 2608, dist: 44 } }))).reason, /jauh/);
  const r = pickSignal(analysis(buyPlan({ entryMode: 'confirm', status: 'inzone' })));
  assert.ok(r.wait && !r.plan);
});

test('three targets: engine TPs first, a missing one 1R further', () => {
  assert.deepEqual(targetsOf(buyPlan()), { tp1: 2664, tp2: 2680, tp3: 2687, synthetic: { tp2: false, tp3: true } });
  const t = targetsOf(buyPlan({ tps: [{ label: 'TP1', kind: 'realistic', price: 2664 }] }));
  assert.equal(t.tp2, 2671);
  assert.equal(t.tp3, 2678);
  const full = targetsOf(buyPlan({ tps: [...buyPlan().tps, { label: 'TP3 (runner)', kind: 'extended', price: 2700 }] }));
  assert.equal(full.tp3, 2700);
});

test('5 buy-limit layers of 0.02 through the zone, shared SL, broker TP at TP3', () => {
  const b = buildLayers(buyPlan(), broker(), S);
  assert.equal(b.layers.length, 5);
  for (const l of b.layers) {
    assert.equal(l.type, 'BUY_LIMIT');
    assert.equal(l.volume, 0.02);
    assert.equal(l.sl, 2636);
    assert.equal(l.tp, 2687);
    assert.ok(l.price <= 2648 && l.price >= 2640, `inside zone: ${l.price}`);
  }
  const prices = b.layers.map(l => l.price);
  assert.deepEqual([...prices].sort((a, c) => c - a), prices, 'shallow first, deeper after');
  const expect = prices.reduce((a, p) => a + (p - 2636) * 2, 0);
  assert.ok(Math.abs(b.riskUsd - expect) < 0.05);
});

test('risk cap drops the shallowest layers', () => {
  const b = buildLayers(buyPlan(), broker({ account: { trade_mode: 'demo', balance: 1000 } }), S); // cap 50 USD
  assert.ok(b.layers.length < 5 && b.layers.length > 0);
  assert.ok(b.riskUsd <= 50);
  assert.ok(b.note);
  const tiny = buildLayers(buyPlan(), broker({ account: { trade_mode: 'demo', balance: 200 } }), S);
  assert.match(tiny.reason, /melebihi/);
});

test('sell plan mirrors buy plan', () => {
  const plan = {
    dir: 'sell', viable: true, grade: 'B', status: 'waiting', entryMode: 'limit', zone: { tf: 'M30', low: 2660, high: 2668, dist: 8 }, entry: 2664, sl: 2672,
    tps: [{ label: 'TP1', kind: 'realistic', price: 2640 }, { label: 'TP2 (extended)', kind: 'extended', price: 2625 }],
  };
  const b = buildLayers(plan, broker(), S);
  assert.equal(b.layers.length, 5);
  for (const l of b.layers) { assert.equal(l.type, 'SELL_LIMIT'); assert.ok(l.price > 2652.2 && l.price < 2672); assert.equal(l.tp, 2617); }
});

test('range confirmation: two market layers then deeper limits', () => {
  const plan = buyPlan({ entryMode: 'confirm', status: 'confirmed', zone: { tf: 'H4', low: 2645, high: 2655, dist: 0 }, entry: 2650, sl: 2641, tps: [{ label: 'TP1', kind: 'realistic', price: 2670 }] });
  const b = buildLayers(plan, broker(), S);
  assert.deepEqual(b.layers.slice(0, 2).map(l => l.type), ['BUY', 'BUY']);
  assert.equal(b.layers[0].price, 2652.2);
  assert.ok(b.layers.slice(2).every(l => l.type === 'BUY_LIMIT' && l.price < 2652));
});

test('BTC: layers scale with the instrument', () => {
  const sym = { name: 'BTCUSD', bid: 98000, ask: 98020, point: 0.01, stops_level: 0, contract_size: 1, vol_min: 0.01, vol_step: 0.01, tick_time: NOW / 1000 };
  const plan = { dir: 'buy', viable: true, grade: 'A', score: 7, status: 'waiting', entryMode: 'limit', zone: { tf: 'H4', low: 97200, high: 97600, dist: 400 }, entry: 97400, sl: 96900,
    tps: [{ label: 'TP1', kind: 'realistic', price: 98600 }, { label: 'TP2 (extended)', kind: 'extended', price: 99400 }] };
  const sB = sanitizeSettings({ enabled: true }, MARKETS.BTCUSD);
  const b = buildLayers(plan, broker({ symbol: sym }), sB, MARKETS.BTCUSD);
  assert.equal(b.layers.length, 5);
  assert.equal(b.tp3, 99900);
  assert.ok(b.riskUsd < 100, `0.02 BTC × ~$500 × 5 ≈ $55: ${b.riskUsd}`);
  const ok = openBlocker({ broker: broker({ symbol: { ...sym, tick_time: Date.UTC(2026, 11, 5, 12) / 1000 } }), settings: sB, market: MARKETS.BTCUSD, now: Date.UTC(2026, 11, 5, 12), analysisAt: Date.UTC(2026, 11, 5, 12) });
  assert.equal(ok, null, 'bitcoin trades on the weekend');
});

test('demo lock, daily loss, spread, weekend, news, signal-only and Bot OFF block new setups', () => {
  const ok = { broker: broker(), settings: S, now: NOW, analysisAt: NOW };
  assert.equal(openBlocker(ok), null);
  assert.match(openBlocker({ ...ok, broker: broker({ account: { trade_mode: 'real', balance: 5000 } }) }), /DEMO/);
  assert.match(openBlocker({ ...ok, broker: broker({ account: { trade_mode: 'real', balance: 5000 } }), settings: { ...S, allowReal: true } }), /DEMO/, 'needs env too');
  assert.equal(openBlocker({ ...ok, broker: broker({ account: { trade_mode: 'real', balance: 5000 } }), settings: { ...S, allowReal: true }, env: { BOT_ALLOW_REAL: '1' } }), null);
  assert.match(openBlocker({ ...ok, broker: broker({ today: { closed_profit: -260 } }) }), /rugi harian/);
  assert.match(openBlocker({ ...ok, broker: broker({ symbol: { ...broker().symbol, ask: 2653 } }) }), /Spread/);
  assert.match(openBlocker({ ...ok, now: Date.UTC(2026, 11, 5, 12), broker: broker({ symbol: { ...broker().symbol, tick_time: Date.UTC(2026, 11, 5, 12) / 1000 } }) }), /pekan/);
  assert.match(openBlocker({ ...ok, settings: { ...S, enabled: false } }), /OFF/);
  assert.match(openBlocker({ ...ok, settings: { ...S, autoTrade: false } }), /sinyal saja/);
  assert.match(openBlocker({ ...ok, news: 'News USD — trading dihentikan' }), /News/);
  assert.match(openBlocker({ ...ok, broker: broker({ account: { trade_mode: 'demo', balance: 5000, hedging: false } }) }), /NETTING/);
  assert.match(openBlocker({ ...ok, analysisAt: NOW - 10 * 60e3 }), /analisa/);
});

test('fresh-zone rule', () => {
  const used = [{ dir: 'buy', low: 2641, high: 2649, at: NOW - 3600e3 }];
  assert.ok(zoneUsed(buyPlan(), used, NOW));
  assert.ok(!zoneUsed(buyPlan(), used, NOW + 8 * 86400e3));
  assert.ok(!zoneUsed(buyPlan(), [{ ...used[0], until: NOW - 1 }], NOW), 'unfilled zone cooldown over');
  assert.ok(!zoneUsed({ ...buyPlan(), dir: 'sell' }, used, NOW));
});

function liveSetup() {
  const r = openSetup(buyPlan(), broker(), S, { now: NOW, id: 'ab12' });
  const orders = r.commands.map((c, i) => ({ ticket: 100 + i, type: c.type, volume: c.volume, price: c.price, sl: c.sl, tp: c.tp, comment: c.comment, magic: S.magic }));
  return { setup: r.setup, orders };
}
const fill = (orders, n, base = 200) => orders.slice(0, n).map((o, i) => ({ ...o, ticket: base + i, price_open: o.price, time: NOW / 1000, profit: 0 }));

test('agent 2: TP1 → SL+, TP2 → SL to TP1, TP3 → WIN', () => {
  const { setup, orders } = liveSetup();
  const positions = fill(orders, 3);
  let m = manageSetup(setup, broker({ positions, orders: orders.slice(3) }), S, NOW + 60e3);
  assert.equal(m.commands.length, 0);
  assert.ok(m.setup.filled);
  assert.deepEqual(m.events.map(e => e.type), ['filled']);

  // TP1: unfilled layers cancelled, SL+ on every running layer (past its entry, in profit)
  m = manageSetup(m.setup, broker({ positions, orders: orders.slice(3), symbol: at(2664.5) }), S, NOW + 120e3);
  assert.deepEqual(m.events.map(e => e.type), ['tp1']);
  assert.equal(m.commands.filter(c => c.action === 'CANCEL').length, 2);
  const mods = m.commands.filter(c => c.action === 'MODIFY');
  assert.equal(mods.length, 3);
  for (const c of mods) {
    const p = positions.find(x => x.ticket === c.ticket);
    assert.ok(c.sl > p.price_open && c.sl < p.price_open + 2, `SL+ ${c.sl} just above entry ${p.price_open}`);
    assert.equal(c.tp, 2687, 'TP stays at TP3');
  }
  for (const c of mods) positions.find(x => x.ticket === c.ticket).sl = c.sl;
  m = manageSetup(m.setup, broker({ positions, symbol: at(2662) }), S, NOW + 150e3);
  assert.equal(m.commands.length, 0, 'SL+ is not re-sent');

  // TP2: SL raised to TP1
  m = manageSetup(m.setup, broker({ positions, symbol: at(2680.5) }), S, NOW + 180e3);
  assert.deepEqual(m.events.map(e => e.type), ['tp2']);
  const mods2 = m.commands.filter(c => c.action === 'MODIFY');
  assert.equal(mods2.length, 3);
  assert.ok(mods2.every(c => c.sl === 2664));

  // TP3: the broker TP closes everything → WIN
  m = manageSetup(m.setup, broker({ symbol: at(2687.1), closed: positions.map(p => ({ position: p.ticket, reason: 'TP', profit: 80 })) }), S, NOW + 240e3);
  assert.equal(m.setup, null);
  assert.equal(m.finished.outcome, 'WIN');
  assert.equal(m.finished.pnl, 240);
  assert.deepEqual(m.events.map(e => e.type), ['win']);
});

test('agent 2 outcomes: stopped at SL+, at TP1, or at the original SL', () => {
  const run = (moves) => {
    const { setup, orders } = liveSetup();
    const positions = fill(orders, 5);
    let m = manageSetup(setup, broker({ positions }), S, NOW + 60e3);
    for (const bid of moves) m = manageSetup(m.setup, broker({ positions, symbol: at(bid) }), S, NOW + 90e3);
    return manageSetup(m.setup, broker({ symbol: at(2650) }), S, NOW + 120e3).finished;
  };
  assert.equal(run([]).outcome, 'LOSS');
  assert.equal(run([2665]).outcome, 'BE_PLUS');
  assert.equal(run([2665, 2681]).outcome, 'TP1_LOCKED');
  assert.ok(run([2665, 2681]).r > 1);
  assert.equal(run([]).r, -1);
});

test('price runs to TP1 before any fill: setup cancelled and finished', () => {
  const { setup, orders } = liveSetup();
  let m = manageSetup(setup, broker({ orders }), S, NOW + 60e3);
  m = manageSetup(m.setup, broker({ orders, symbol: at(2665) }), S, NOW + 90e3);
  assert.equal(m.commands.filter(c => c.action === 'CANCEL').length, 5);
  m = manageSetup(m.setup, broker(), S, NOW + 120e3);
  assert.equal(m.setup, null);
  assert.equal(m.finished.outcome, 'MISSED');
});

test('news: pending layers cancelled; positions closed only when asked', () => {
  const { setup, orders } = liveSetup();
  const positions = fill(orders, 2);
  const news = { active: true, why: 'News USD NFP 15 menit lagi — trading dihentikan', closePositions: false };
  let m = manageSetup(setup, broker({ positions, orders: orders.slice(2) }), S, NOW + 60e3, { news });
  assert.equal(m.commands.filter(c => c.action === 'CANCEL').length, 3);
  assert.equal(m.commands.filter(c => c.action === 'CLOSE').length, 0);
  assert.ok(m.events.some(e => e.type === 'news'));
  m = manageSetup(setup, broker({ positions, orders: orders.slice(2) }), S, NOW + 60e3, { news: { ...news, closePositions: true } });
  assert.equal(m.commands.filter(c => c.action === 'CLOSE').length, 2);
});

test('stale orders expire, old positions close, manual trades are left alone', () => {
  const { setup, orders } = liveSetup();
  const manual = { ticket: 999, type: 'BUY', volume: 1, price_open: 2600, sl: 0, tp: 0, comment: '', magic: 0, time: 0 };
  const pos = { ...orders[0], ticket: 300, price_open: orders[0].price, time: NOW / 1000 };
  const m = manageSetup({ ...setup, confirmed: true }, broker({ positions: [pos, manual], orders: orders.slice(1) }), S, NOW + 49 * 3600e3);
  assert.equal(m.commands.filter(c => c.action === 'CANCEL').length, 4);
  assert.deepEqual(m.commands.filter(c => c.action === 'CLOSE').map(c => c.ticket), [300]);
});

test('comment carries TP1/TP2 and fits MT5 (31 chars)', () => {
  assert.deepEqual(parseComment(commentFor('ab12cd', 3, 2664, 2680)), { setupId: 'ab12cd', layer: 3, tp1: 2664, tp2: 2680 });
  assert.deepEqual(parseComment(commentFor('ab12cd', 3)), { setupId: 'ab12cd', layer: 3, tp1: null, tp2: null });
  const btc = commentFor('ab12cd', 5, 104123.57, 105990.25);
  assert.ok(btc.length <= 31, btc);
  assert.equal(parseComment(btc).tp2, 105990);
  assert.equal(parseComment('hello'), null);
});

test('a bot position whose comment the broker rewrote is still managed', () => {
  const { setup, orders } = liveSetup();
  const pos = { ...orders[0], ticket: 600, price_open: orders[0].price, comment: '[tp 2687.00]', time: NOW / 1000 };
  const m = manageSetup({ ...setup, confirmed: true, filled: true }, broker({ positions: [pos], symbol: at(2664.5) }), S, NOW + 60e3);
  assert.equal(m.commands.filter(c => c.action === 'MODIFY' && c.ticket === 600).length, 1);
});

test('adopt after a restart: TP1/TP2 from the comment, stage from the SL', () => {
  const { orders } = liveSetup();
  const positions = fill(orders, 3);
  let a = adoptSetup(positions, [], NOW);
  assert.equal(a.tp1, 2664); assert.equal(a.tp2, 2680); assert.equal(a.tp3, 2687); assert.equal(a.stage, 0);
  a = adoptSetup(positions.map(p => ({ ...p, sl: p.price_open + 1 })), [], NOW);
  assert.equal(a.stage, 1);
  a = adoptSetup(positions.map(p => ({ ...p, sl: 2664 })), [], NOW);
  assert.equal(a.stage, 2);
});

test('signal-only setup is followed on M5 bars', () => {
  const t0 = NOW / 1000;
  const sig = { id: 'v1', dir: 'buy', createdAt: NOW, entry: 2643, sl: 2636, tp1: 2664, tp2: 2680, tp3: 2687, stage: 0, zone: { low: 2640, high: 2648 }, virtual: true };
  const bar = (i, low, high) => ({ time: t0 + i * 300, low, high, close: (low + high) / 2 });
  let v = trackVirtual(sig, [bar(0, 2650, 2655)], S, NOW + 60e3);
  assert.ok(!v.setup.filled);
  v = trackVirtual(v.setup, [bar(0, 2650, 2655), bar(1, 2642, 2650)], S, NOW + 400e3);
  assert.ok(v.setup.filled);
  v = trackVirtual(v.setup, [bar(1, 2642, 2650), bar(2, 2650, 2665)], S, NOW + 700e3);
  assert.equal(v.setup.stage, 1);
  // same bar seen again with a low under SL+ is not a stop (order inside the bar unknown)
  v = trackVirtual(v.setup, [bar(2, 2642, 2665)], S, NOW + 720e3);
  assert.ok(v.setup);
  v = trackVirtual(v.setup, [bar(2, 2642, 2665), bar(3, 2660, 2681), bar(4, 2675, 2690)], S, NOW + 1300e3);
  assert.equal(v.setup, null);
  assert.equal(v.finished.outcome, 'WIN');
  assert.deepEqual(v.events.map(e => e.type), ['tp2', 'win']);
  // never filled → expires
  const e = trackVirtual(sig, [bar(0, 2650, 2655)], S, NOW + 13 * 3600e3);
  assert.equal(e.finished.outcome, 'EXPIRED');
});
