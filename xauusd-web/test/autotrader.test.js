import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULTS, HARD, sanitizeSettings, pickSignal, buildLayers, openSetup, manageSetup, openBlocker, zoneUsed, parseComment, commentFor,
} from '../lib/autotrader.js';

// Wed 2026-12-02 10:00 UTC
const NOW = Date.UTC(2026, 11, 2, 10, 0, 0);

const buyPlan = (over = {}) => ({
  dir: 'buy', viable: true, grade: 'A', score: 7, status: 'waiting', statusText: 'Menunggu', entryMode: 'limit',
  zone: { tf: 'H4', low: 2640, high: 2648, dist: 4 }, entry: 2643, sl: 2636,
  tps: [{ label: 'TP1', kind: 'realistic', price: 2664, rr: 3 }, { label: 'TP2 (extended)', kind: 'extended', price: 2680, rr: 5.3 }],
  ...over,
});
const analysis = (plan, over = {}) => ({ regime: { type: 'TREND_STRONG' }, timeframes: { h4: { atr: 20 } }, plans: { buy: plan, sell: null, primary: 'buy' }, ...over });
const broker = (over = {}) => ({
  account: { login: 1, trade_mode: 'demo', balance: 5000, equity: 5000, trade_allowed: true },
  symbol: { name: 'XAUUSD', bid: 2652, ask: 2652.2, point: 0.01, stops_level: 0, contract_size: 100, vol_min: 0.01, vol_step: 0.01, tick_time: NOW / 1000 },
  positions: [], orders: [], today: { closed_profit: 0 },
  ...over,
});
const S = sanitizeSettings({ ...DEFAULTS, enabled: true });

test('settings never exceed 5 layers or 0.02 lot', () => {
  const s = sanitizeSettings({ maxLayers: 12, lot: 1 });
  assert.equal(s.maxLayers, HARD.maxLayers);
  assert.equal(s.lot, HARD.maxLot);
  assert.equal(sanitizeSettings({ lot: 0.01, maxLayers: 2 }).lot, 0.01);
  assert.equal(sanitizeSettings({}).enabled, false, 'bot starts off');
});

test('signal filter mirrors the backtest', () => {
  assert.ok(pickSignal(analysis(buyPlan())).plan);
  assert.match(pickSignal(analysis(buyPlan({ grade: 'C' }))).reason, /Grade C/);
  assert.match(pickSignal(analysis(buyPlan(), { regime: { type: 'CHOP' } })).reason, /choppy/);
  assert.match(pickSignal(analysis(buyPlan({ zone: { low: 2600, high: 2608, dist: 44 } }))).reason, /jauh/);
  const r = pickSignal(analysis(buyPlan({ entryMode: 'confirm', status: 'inzone' })));
  assert.ok(r.wait && !r.plan);
});

test('5 buy-limit layers of 0.02 through the zone, shared SL, staged TPs', () => {
  const b = buildLayers(buyPlan(), broker(), S);
  assert.equal(b.layers.length, 5);
  for (const l of b.layers) {
    assert.equal(l.type, 'BUY_LIMIT');
    assert.equal(l.volume, 0.02);
    assert.equal(l.sl, 2636);
    assert.ok(l.price <= 2648 && l.price >= 2640, `inside zone: ${l.price}`);
  }
  const prices = b.layers.map(l => l.price);
  assert.deepEqual([...prices].sort((a, c) => c - a), prices, 'shallow first, deeper after');
  assert.deepEqual(b.layers.map(l => l.target), ['TP1', 'TP1', 'TP1', 'TP2', 'TP2']);
  // risk = sum(|price - sl|) * 0.02 * 100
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
    dir: 'sell', viable: true, grade: 'B', status: 'waiting', entryMode: 'limit', zone: { tf: 'M30', low: 2660, high: 2668, dist: 8 }, sl: 2672,
    tps: [{ label: 'TP1', kind: 'realistic', price: 2640 }, { label: 'TP2 (extended)', kind: 'extended', price: 2625 }],
  };
  const b = buildLayers(plan, broker(), S);
  assert.equal(b.layers.length, 5);
  for (const l of b.layers) { assert.equal(l.type, 'SELL_LIMIT'); assert.ok(l.price > 2652.2 && l.price < 2672); }
});

test('range confirmation: two market layers then deeper limits', () => {
  const plan = buyPlan({ entryMode: 'confirm', status: 'confirmed', zone: { tf: 'H4', low: 2645, high: 2655, dist: 0 }, sl: 2641 });
  const b = buildLayers(plan, broker(), S);
  assert.deepEqual(b.layers.slice(0, 2).map(l => l.type), ['BUY', 'BUY']);
  assert.equal(b.layers[0].price, 2652.2);
  assert.ok(b.layers.slice(2).every(l => l.type === 'BUY_LIMIT' && l.price < 2652));
});

test('demo lock, daily loss, spread, weekend and Bot OFF block new setups', () => {
  const ok = { broker: broker(), settings: S, now: NOW, analysisAt: NOW };
  assert.equal(openBlocker(ok), null);
  assert.match(openBlocker({ ...ok, broker: broker({ account: { trade_mode: 'real', balance: 5000 } }) }), /DEMO/);
  assert.match(openBlocker({ ...ok, broker: broker({ account: { trade_mode: 'real', balance: 5000 } }), settings: { ...S, allowReal: true } }), /DEMO/, 'needs env too');
  assert.equal(openBlocker({ ...ok, broker: broker({ account: { trade_mode: 'real', balance: 5000 } }), settings: { ...S, allowReal: true }, env: { BOT_ALLOW_REAL: '1' } }), null);
  assert.match(openBlocker({ ...ok, broker: broker({ today: { closed_profit: -260 } }) }), /rugi harian/);
  assert.match(openBlocker({ ...ok, broker: broker({ symbol: { ...broker().symbol, ask: 2653 } }) }), /Spread/);
  assert.match(openBlocker({ ...ok, now: Date.UTC(2026, 11, 5, 12), broker: broker({ symbol: { ...broker().symbol, tick_time: Date.UTC(2026, 11, 5, 12) / 1000 } }) }), /pekan/);
  assert.match(openBlocker({ ...ok, settings: { ...S, enabled: false } }), /OFF/);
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
  // what the broker shows after the EA placed them
  const orders = r.commands.map((c, i) => ({ ticket: 100 + i, type: c.type, volume: c.volume, price: c.price, sl: c.sl, tp: c.tp, comment: c.comment, magic: S.magic }));
  return { setup: r.setup, orders };
}

test('TP1 reached: cancel unfilled layers, rest to break-even', () => {
  const { setup, orders } = liveSetup();
  const positions = orders.slice(0, 3).map((o, i) => ({ ...o, ticket: 200 + i, price_open: o.price, time: NOW / 1000, profit: 10 }));
  let m = manageSetup(setup, broker({ positions, orders: orders.slice(3) }), S, NOW + 60e3);
  assert.equal(m.commands.length, 0);
  m = manageSetup(m.setup, broker({ positions, orders: orders.slice(3), symbol: { ...broker().symbol, bid: 2664.5, ask: 2664.7 } }), S, NOW + 120e3);
  assert.equal(m.commands.filter(c => c.action === 'CANCEL').length, 2);
  const mods = m.commands.filter(c => c.action === 'MODIFY');
  assert.equal(mods.length, 3);
  for (const c of mods) assert.ok(c.sl > 2640 && c.sl < 2650);
});

test('price runs to TP1 before any fill: setup cancelled and finished', () => {
  const { setup, orders } = liveSetup();
  let m = manageSetup(setup, broker({ orders }), S, NOW + 60e3);
  m = manageSetup(m.setup, broker({ orders, symbol: { ...broker().symbol, bid: 2665, ask: 2665.2 } }), S, NOW + 90e3);
  assert.equal(m.commands.filter(c => c.action === 'CANCEL').length, 5);
  m = manageSetup(m.setup, broker(), S, NOW + 120e3);
  assert.equal(m.setup, null);
  assert.equal(m.finished.filled, undefined);
});

test('stale orders expire, old positions close, manual trades are left alone', () => {
  const { setup, orders } = liveSetup();
  const manual = { ticket: 999, type: 'BUY', volume: 1, price_open: 2600, sl: 0, tp: 0, comment: '', magic: 0, time: 0 };
  const pos = { ...orders[0], ticket: 300, price_open: orders[0].price, time: NOW / 1000 };
  const m = manageSetup({ ...setup, confirmed: true }, broker({ positions: [pos, manual], orders: orders.slice(1) }), S, NOW + 49 * 3600e3);
  assert.equal(m.commands.filter(c => c.action === 'CANCEL').length, 4);
  assert.deepEqual(m.commands.filter(c => c.action === 'CLOSE').map(c => c.ticket), [300]);
});

test('comment round-trip', () => {
  assert.deepEqual(parseComment(commentFor('ab12', 3)), { setupId: 'ab12', layer: 3 });
  assert.equal(parseComment('hello'), null);
  assert.ok(commentFor('abcdef12', 5).length <= 31);
});

test('a TP1 layer closed by the broker between syncs still triggers break-even', () => {
  const { setup, orders } = liveSetup();
  const positions = orders.map((o, i) => ({ ...o, ticket: 400 + i, price_open: o.price, time: NOW / 1000 }));
  let m = manageSetup(setup, broker({ positions }), S, NOW + 60e3);
  // TP1 layers gone, price pulled back a little below TP1 (still much nearer TP1 than SL)
  m = manageSetup(m.setup, broker({ positions: positions.slice(3), symbol: { ...broker().symbol, bid: 2661, ask: 2661.2 } }), S, NOW + 90e3);
  assert.ok(m.setup.tp1Hit);
  assert.equal(m.commands.filter(c => c.action === 'MODIFY').length, 2);
  // a stop-out instead (price near SL) is not mistaken for TP1
  const s2 = liveSetup();
  const p2 = s2.orders.map((o, i) => ({ ...o, ticket: 500 + i, price_open: o.price, time: NOW / 1000 }));
  let m2 = manageSetup(s2.setup, broker({ positions: p2 }), S, NOW + 60e3);
  m2 = manageSetup(m2.setup, broker({ positions: p2.slice(3), symbol: { ...broker().symbol, bid: 2637, ask: 2637.2 } }), S, NOW + 90e3);
  assert.ok(!m2.setup.tp1Hit);
});

test('a bot position whose comment the broker rewrote is still managed', () => {
  const { setup, orders } = liveSetup();
  const pos = { ...orders[0], ticket: 600, price_open: orders[0].price, comment: '[tp 2664.00]', time: NOW / 1000 };
  const m = manageSetup({ ...setup, confirmed: true }, broker({ positions: [pos], symbol: { ...broker().symbol, bid: 2664.5, ask: 2664.7 } }), S, NOW + 60e3);
  assert.equal(m.commands.filter(c => c.action === 'MODIFY' && c.ticket === 600).length, 1);
});
