import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBot } from '../lib/bot.js';

const T0 = Date.UTC(2026, 11, 2, 10, 0, 0);

const plan = {
  dir: 'buy', viable: true, grade: 'A', score: 7, status: 'waiting', statusText: 'Menunggu', entryMode: 'limit',
  zone: { tf: 'H4', low: 2640, high: 2648, dist: 4 }, entry: 2643, sl: 2636, warnings: [],
  tps: [{ label: 'TP1', kind: 'realistic', price: 2664, rr: 3 }, { label: 'TP2 (extended)', kind: 'extended', price: 2680, rr: 5.3 }],
};
const fakeAnalysis = { symbol: 'OANDA:XAUUSD', price: 2652.1, offset: 0, regime: { type: 'TREND_STRONG', label: 'TREND NAIK KUAT', playbook: { name: 'Trend kuat' } }, timeframes: { h4: { atr: 20 } }, plans: { buy: plan, sell: null, primary: 'buy' } };

/** A tiny fake MetaTrader: executes the command lines like the EA would. */
function fakeMt5(mode = 'demo') {
  let ticket = 1000;
  const mt = {
    account: { login: 5551234, server: 'Broker-Demo', trade_mode: mode, balance: 5000, equity: 5000, trade_allowed: true, currency: 'USD' },
    symbol: { name: 'XAUUSD', bid: 2652, ask: 2652.2, point: 0.01, digits: 2, stops_level: 0, contract_size: 100, vol_min: 0.01, vol_step: 0.01, tick_time: 0 },
    positions: [], orders: [], results: [], today: { closed_profit: 0 },
    body(now) { const b = { account: mt.account, symbol: { ...mt.symbol, tick_time: Math.floor(now / 1000) }, positions: mt.positions, orders: mt.orders, results: mt.results, today: mt.today, ea: { version: 'test' } }; mt.results = []; return b; },
    run(text) {
      const lines = text.trim().split('\n');
      assert.match(lines[0], /^OK\|\d+$/);
      const cmds = lines.slice(1).map(l => l.split('|'));
      for (const [, id, action, type, vol, price, sl, tp, tk, ...c] of cmds) {
        const comment = c.join('|');
        if (action === 'OPEN') {
          const t = ++ticket;
          if (type.includes('LIMIT')) mt.orders.push({ ticket: t, type, volume: +vol, price: +price, sl: +sl, tp: +tp, comment, magic: 240777, time_setup: 0 });
          else mt.positions.push({ ticket: t, type, volume: +vol, price_open: +price, sl: +sl, tp: +tp, comment, magic: 240777, profit: 0, time: 0 });
          mt.results.push({ id, ok: true, ticket: t });
        } else if (action === 'CANCEL') { mt.orders = mt.orders.filter(o => o.ticket !== +tk); mt.results.push({ id, ok: true }); }
        else if (action === 'CLOSE') { mt.positions = mt.positions.filter(o => o.ticket !== +tk); mt.results.push({ id, ok: true }); }
        else if (action === 'MODIFY') { const p = mt.positions.find(o => o.ticket === +tk); if (p) { p.sl = +sl; p.tp = +tp; } mt.results.push({ id, ok: !!p }); }
      }
      return cmds;
    },
    fill(n) { // first n pending orders fill
      for (const o of mt.orders.splice(0, n)) mt.positions.push({ ...o, price_open: o.price, profit: 0, time: 0 });
    },
  };
  return mt;
}

async function setup(mode = 'demo') {
  let now = T0;
  const bot = createBot({ dir: mkdtempSync(join(tmpdir(), 'bot-')), env: {}, analyzeFn: async () => fakeAnalysis, now: () => now, log: () => {} });
  const mt = fakeMt5(mode);
  const poll = async (dt = 2000) => { now += dt; const r = mt.run(bot.sync(mt.body(now))); await bot.analyzeNow(); return r; };
  return { bot, mt, poll, setNow: (v) => { now = v; } };
}

test('bot off: connects, analyses nothing, sends nothing', async () => {
  const { bot, poll } = await setup();
  assert.deepEqual(await poll(), []);
  assert.deepEqual(await poll(), []);
  const s = bot.status();
  assert.equal(s.connected, true);
  assert.match(s.status, /OFF/);
  assert.equal(s.settings.maxLayers, 5);
  assert.equal(s.settings.lot, 0.02);
});

test('bot on (demo): one setup of 5 layers, no duplicates, break-even after TP1', async () => {
  const { bot, mt, poll } = await setup();
  bot.updateSettings({ enabled: true });
  await poll(); // first poll kicks off the analysis
  const sent = await poll();
  assert.equal(sent.length, 5);
  assert.ok(sent.every(c => c[2] === 'OPEN' && c[3] === 'BUY_LIMIT' && c[4] === '0.02'));
  assert.equal(mt.orders.length, 5);
  for (let i = 0; i < 5; i++) assert.deepEqual(await poll(), [], 'no second setup while one is live');

  mt.fill(3);
  assert.deepEqual(await poll(), []);
  mt.symbol.bid = 2664.4; mt.symbol.ask = 2664.6; // TP1 trades
  const after = await poll();
  assert.equal(after.filter(c => c[2] === 'CANCEL').length, 2);
  assert.equal(after.filter(c => c[2] === 'MODIFY').length, 3);
  assert.equal(mt.orders.length, 0);
  assert.ok(mt.positions.every(p => p.sl > p.price_open));
  assert.deepEqual(await poll(), [], 'break-even is not re-sent');

  // all closed by the broker → setup finishes, zone is not traded again
  mt.positions = [];
  await poll();
  assert.equal(bot.status().setup, null);
  assert.deepEqual(await poll(), []);
  assert.match(bot.status().status, /sudah dipakai/);
});

test('demo lock: a real account gets no orders', async () => {
  const { bot, poll } = await setup('real');
  bot.updateSettings({ enabled: true, allowReal: true }); // without env BOT_ALLOW_REAL=1
  await poll();
  assert.deepEqual(await poll(), []);
  assert.match(bot.status().status, /DEMO/);
});

test('kill switch closes bot positions and cancels bot orders only', async () => {
  const { bot, mt, poll } = await setup();
  bot.updateSettings({ enabled: true });
  await poll(); await poll();
  mt.fill(2);
  mt.positions.push({ ticket: 1, type: 'BUY', volume: 1, price_open: 2600, sl: 0, tp: 0, comment: 'manual', magic: 0, profit: 0, time: 0 });
  bot.closeAll();
  const sent = await poll();
  assert.equal(sent.filter(c => c[2] === 'CLOSE').length, 2);
  assert.equal(sent.filter(c => c[2] === 'CANCEL').length, 3);
  assert.deepEqual(mt.positions.map(p => p.ticket), [1], 'manual trade untouched');
  assert.equal(bot.status().settings.enabled, false);
  // positions closed by the kill switch are not mistaken for a TP1 hit
  await poll(); await poll();
  assert.equal(bot.status().setup, null);
  assert.equal(bot.status().history[0].tp1Hit, false);
});

test('rejected orders drop the setup and rest the zone', async () => {
  const { bot, mt, poll } = await setup();
  bot.updateSettings({ enabled: true });
  await poll();
  const orig = mt.run;
  mt.run = (text) => { const cmds = orig(text); mt.orders = []; mt.results = mt.results.map(r => ({ ...r, ok: false, retcode: 10019, message: 'No money' })); return cmds; };
  assert.equal((await poll()).length, 5);
  mt.run = orig;
  await poll();
  assert.equal(bot.status().setup, null);
  assert.ok(bot.status().logs.some(l => /ditolak/.test(l.msg)));
  assert.deepEqual(await poll(), [], 'zone rests for 30 min');
});

test('state survives a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-'));
  const a = createBot({ dir, env: {}, analyzeFn: async () => fakeAnalysis, log: () => {} });
  a.updateSettings({ enabled: true, maxLayers: 3, lot: 0.01 });
  const b = createBot({ dir, env: {}, analyzeFn: async () => fakeAnalysis, log: () => {} });
  assert.equal(b.status().settings.maxLayers, 3);
  assert.equal(b.token, a.token);
  assert.ok(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).token);
});

test('after a restart with lost state, bot tickets are adopted and still managed', async () => {
  const { bot, mt, poll } = await setup();
  bot.updateSettings({ enabled: true });
  await poll(); await poll();
  mt.fill(3);
  await poll();
  // a fresh server with an empty disk (Render free tier restart): bot is OFF again
  let now = T0 + 60e3;
  const b2 = createBot({ dir: mkdtempSync(join(tmpdir(), 'bot-')), env: {}, analyzeFn: async () => fakeAnalysis, now: () => now, log: () => {} });
  const poll2 = async () => { now += 2000; const r = mt.run(b2.sync(mt.body(now))); await b2.analyzeNow(); return r; };
  b2.updateSettings({ enabled: true });
  for (let i = 0; i < 3; i++) assert.ok((await poll2()).every(c => c[2] !== 'OPEN'), 'no second setup on top of the old layers');
  assert.equal(b2.status().setup.adopted, true);
  assert.equal(b2.status().setup.tp1, 2664);
  mt.symbol.bid = 2664.4; mt.symbol.ask = 2664.6;
  const after = await poll2();
  assert.equal(after.filter(c => c[2] === 'CANCEL').length, 2);
  assert.equal(after.filter(c => c[2] === 'MODIFY').length, 3);
});
