import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHub } from '../lib/bot.js';

const T0 = Date.UTC(2026, 11, 2, 10, 0, 0); // Wednesday

const plan = {
  dir: 'buy', viable: true, grade: 'A', score: 7, status: 'waiting', statusText: 'Menunggu', entryMode: 'limit',
  zone: { tf: 'H4', low: 2640, high: 2648, dist: 4, cause: 'BOS + displacement', conf: ['Zona H4', 'Fresh (belum disentuh)'] }, entry: 2643, sl: 2636, warnings: [],
  checklist: [{ ok: true, text: 'Searah kondisi market (UPTREND KUAT)' }, { ok: true, text: 'Zona fresh' }, { ok: false, text: 'Belum ada konfirmasi M5' }],
  tps: [{ label: 'TP1', kind: 'realistic', price: 2664, rr: 3, reason: 'PDH' }, { label: 'TP2 (extended)', kind: 'extended', price: 2680, rr: 5.3 }],
};
const fakeAnalysis = {
  symbol: 'OANDA:XAUUSD', price: 2652.1, offset: 0, trend: { text: 'NAIK' },
  regime: { type: 'TREND_STRONG', dir: 'up', label: 'UPTREND KUAT', why: ['ADX H4 32'], playbook: { name: 'Trend-following (pullback)' } },
  timeframes: { h4: { atr: 20 } }, plans: { buy: plan, sell: null, primary: 'buy' }, recent: [],
};
const btcPlan = {
  ...plan, zone: { tf: 'H4', low: 97200, high: 97600, dist: 400, conf: [] }, entry: 97400, sl: 96900,
  tps: [{ label: 'TP1', kind: 'realistic', price: 98600, rr: 2.4 }, { label: 'TP2 (extended)', kind: 'extended', price: 99400, rr: 4 }],
};
const btcAnalysis = { ...fakeAnalysis, symbol: 'BITSTAMP:BTCUSD', price: 98010, plans: { buy: btcPlan, sell: null, primary: 'buy' }, timeframes: { h4: { atr: 900 } } };

/** Fake network: Forex Factory calendar + Telegram. */
function fakeNet(events = []) {
  const sent = [];
  const fetchFn = async (url, opt = {}) => {
    if (String(url).includes('faireconomy')) return { ok: true, status: 200, json: async () => events };
    if (String(url).includes('api.telegram.org')) { sent.push(JSON.parse(opt.body)); return { ok: true, status: 200, json: async () => ({ ok: true }) }; }
    throw new Error('unexpected ' + url);
  };
  return { fetchFn, sent };
}

/** A tiny fake MetaTrader: executes the command lines like the EA would. */
function fakeMt5(mode = 'demo', symbol = { name: 'XAUUSD', bid: 2652, ask: 2652.2, contract_size: 100 }, magic = 240777) {
  let ticket = symbol.name.startsWith('BTC') ? 5000 : 1000;
  const mt = {
    account: { login: 5551234, server: 'Broker-Demo', trade_mode: mode, balance: 5000, equity: 5000, trade_allowed: true, currency: 'USD' },
    symbol: { point: 0.01, digits: 2, stops_level: 0, vol_min: 0.01, vol_step: 0.01, tick_time: 0, ...symbol },
    positions: [], orders: [], results: [], today: { closed_profit: 0 }, closed: [],
    body(now) { const b = { account: mt.account, symbol: { ...mt.symbol, tick_time: Math.floor(now / 1000) }, positions: mt.positions, orders: mt.orders, results: mt.results, today: mt.today, closed: mt.closed, ea: { version: 'test', magic } }; mt.results = []; return b; },
    run(text) {
      const lines = text.trim().split('\n');
      assert.match(lines[0], /^OK\|\d+$/);
      const cmds = lines.slice(1).map(l => l.split('|'));
      for (const [, id, action, type, vol, price, sl, tp, tk, ...c] of cmds) {
        const comment = c.join('|');
        if (action === 'OPEN') {
          const t = ++ticket;
          if (type.includes('LIMIT')) mt.orders.push({ ticket: t, type, volume: +vol, price: +price, sl: +sl, tp: +tp, comment, magic, time_setup: 0 });
          else mt.positions.push({ ticket: t, type, volume: +vol, price_open: +price, sl: +sl, tp: +tp, comment, magic, profit: 0, time: 0 });
          mt.results.push({ id, ok: true, ticket: t });
        } else if (action === 'CANCEL') { mt.orders = mt.orders.filter(o => o.ticket !== +tk); mt.results.push({ id, ok: true }); }
        else if (action === 'CLOSE') { mt.positions = mt.positions.filter(o => o.ticket !== +tk); mt.results.push({ id, ok: true }); }
        else if (action === 'MODIFY') { const p = mt.positions.find(o => o.ticket === +tk); if (p) { p.sl = +sl; p.tp = +tp; } mt.results.push({ id, ok: !!p }); }
      }
      return cmds;
    },
    fill(n) { for (const o of mt.orders.splice(0, n)) mt.positions.push({ ...o, price_open: o.price, profit: 0, time: 0 }); },
    quote(bid) { mt.symbol.bid = bid; mt.symbol.ask = r2(bid + (mt.symbol.name.startsWith('BTC') ? 20 : 0.2)); },
  };
  return mt;
}
const r2 = (v) => Math.round(v * 100) / 100;

async function setup({ mode = 'demo', events = [], dir = mkdtempSync(join(tmpdir(), 'hub-')) } = {}) {
  let now = T0;
  const net = fakeNet(events);
  const analyses = { 'OANDA:XAUUSD': fakeAnalysis, 'BITSTAMP:BTCUSD': btcAnalysis };
  const hub = createHub({ dir, env: {}, analyzeFn: async (feed) => analyses[feed], now: () => now, log: () => {}, fetchFn: net.fetchFn, timers: false });
  await hub.news.refresh(true);
  const mt = fakeMt5(mode);
  const poll = async (dt = 2000, m = mt) => { now += dt; const r = m.run(hub.sync(m.body(now))); await hub.analyzeNow(); return r; };
  return { hub, mt, poll, net, dir, setNow: (v) => { now = v; }, getNow: () => now };
}
const flush = () => new Promise(r => setImmediate(r));

test('agents off: EA connects, nothing is sent', async () => {
  const { hub, poll } = await setup();
  assert.deepEqual(await poll(), []);
  assert.deepEqual(await poll(), []);
  const s = hub.status().markets.XAUUSD;
  assert.equal(s.connected, true);
  assert.match(s.status, /OFF/);
  assert.equal(s.settings.maxLayers, 5);
  assert.equal(hub.status().markets.BTCUSD.connected, false);
});

test('full trade: signal → MT5 layers → TP1 SL+ → TP2 SL at TP1 → TP3 WIN, journal + Telegram', async () => {
  const { hub, mt, poll, net } = await setup();
  hub.updateSettings({ telegram: { enabled: true, token: '123456789:AAEhBP0av28sThisIsAFakeTokenForTests', chatId: '987654321' } });
  hub.updateSettings({ market: 'XAUUSD', enabled: true });
  await poll(); // first poll kicks off the analysis
  const sent = await poll();
  assert.equal(sent.length, 5);
  assert.ok(sent.every(c => c[2] === 'OPEN' && c[3] === 'BUY_LIMIT' && c[4] === '0.02' && c[7] === '2687.00'));
  for (let i = 0; i < 3; i++) assert.deepEqual(await poll(), [], 'no second setup while one is live');

  mt.fill(3);
  await poll();
  mt.quote(2664.4); // TP1
  const t1 = await poll();
  assert.equal(t1.filter(c => c[2] === 'CANCEL').length, 2);
  assert.equal(t1.filter(c => c[2] === 'MODIFY').length, 3);
  assert.ok(mt.positions.every(p => p.sl > p.price_open), 'SL+');
  assert.deepEqual(await poll(), [], 'SL+ is not re-sent');

  mt.quote(2680.5); // TP2
  const t2 = await poll();
  assert.equal(t2.filter(c => c[2] === 'MODIFY').length, 3);
  assert.ok(mt.positions.every(p => p.sl === 2664), 'SL at TP1');

  // TP3: broker closes them at TP
  mt.closed = mt.positions.map(p => ({ position: p.ticket, reason: 'TP', profit: 85, swap: 0, commission: 0 }));
  mt.positions = [];
  mt.quote(2687.2);
  await poll();
  const st = hub.status();
  assert.equal(st.markets.XAUUSD.setup, null);
  assert.equal(st.markets.XAUUSD.history[0].outcome, 'WIN');
  const row = st.journal.rows[0];
  assert.equal(row.outcome, 'WIN');
  assert.equal(row.pnl, 255);
  assert.equal(row.mode, 'auto');
  assert.equal(row.condition, 'UPTREND');
  assert.ok(row.reasons.some(r => /Zona demand H4 2640–2648/.test(r)));
  assert.ok(row.reasons.some(r => /Checklist/.test(r)));
  assert.ok(row.timeline.length >= 5);
  assert.deepEqual(st.signals.map(x => x.kind).reverse(), ['signal', 'filled', 'tp1', 'tp2', 'win']);
  await flush();
  assert.equal(net.sent.length, 5, 'every signal also went to Telegram');
  assert.match(net.sent[0].text, /BUY XAUUSD/);
  assert.match(net.sent[0].text, /TP3: 2687/);
  assert.match(hub.journal.csv(), /WIN — TP3 tercapai/);
  assert.equal(st.journal.stats.win, 1);
  assert.deepEqual(await poll(), [], 'zone is not traded again');
});

test('news: no new setup from 15 minutes before a high-impact USD release', async () => {
  const release = new Date(T0 + 10 * 60e3).toISOString();
  const { hub, poll, net } = await setup({ events: [{ title: 'Non-Farm Employment Change', country: 'USD', date: release, impact: 'High' }, { title: 'German Ifo', country: 'EUR', date: release, impact: 'High' }] });
  hub.updateSettings({ telegram: { enabled: true, token: '123456789:AAEhBP0av28sThisIsAFakeTokenForTests', chatId: '987654321' } });
  hub.updateSettings({ market: 'XAUUSD', enabled: true });
  await poll();
  assert.deepEqual(await poll(), []);
  const s = hub.status().markets.XAUUSD;
  assert.match(s.status, /Non-Farm/);
  assert.equal(s.agents.news.active, true);
  await flush();
  assert.equal(net.sent.filter(m => /Non-Farm/.test(m.text)).length, 1, 'news warning sent once');
  assert.ok(!net.sent.some(m => /Ifo/.test(m.text)), 'EUR news ignored');
});

test('news: the 15-minute minimum cannot be lowered', async () => {
  const { hub } = await setup();
  hub.updateSettings({ news: { minutesBefore: 5 } });
  assert.equal(hub.status().global.news.minutesBefore, 15);
  hub.updateSettings({ news: { minutesBefore: 30 } });
  assert.equal(hub.status().global.news.minutesBefore, 30);
});

test('news calendar unavailable: trading is held', async () => {
  let now = T0;
  const hub = createHub({ dir: mkdtempSync(join(tmpdir(), 'hub-')), env: {}, analyzeFn: async () => fakeAnalysis, now: () => now, log: () => {}, fetchFn: async () => ({ ok: false, status: 503 }), timers: false });
  await hub.news.refresh(true);
  const mt = fakeMt5();
  hub.updateSettings({ market: 'XAUUSD', enabled: true });
  for (let i = 0; i < 2; i++) { now += 2000; mt.run(hub.sync(mt.body(now))); await hub.analyzeNow(); }
  assert.match(hub.status().markets.XAUUSD.status, /Kalender berita/);
  assert.equal(mt.orders.length, 0);
});

test('XAUUSD and BTCUSD EAs trade side by side', async () => {
  const { hub, mt, poll } = await setup();
  const btc = fakeMt5('demo', { name: 'BTCUSD', bid: 98000, ask: 98020, contract_size: 1 }, 240778);
  hub.updateSettings({ market: 'XAUUSD', enabled: true });
  hub.updateSettings({ market: 'BTCUSD', enabled: true });
  const x = [...await poll(), ...await poll()];
  assert.equal(x.length, 5);
  const b = [...await poll(2000, btc), ...await poll(2000, btc)];
  assert.equal(b.length, 5);
  assert.ok(b.every(c => c[3] === 'BUY_LIMIT' && Number(c[5]) > 97000 && c[7] === '99900.00'));
  assert.equal(mt.orders.length, 5);
  assert.equal(btc.orders.length, 5);
  const s = hub.status().markets;
  assert.equal(s.XAUUSD.mode, 'AUTO TRADE MT5');
  assert.equal(s.BTCUSD.setup.market, 'BTCUSD');
});

test('signal-only: no EA connected → signal to browser/Telegram, followed on the feed', async () => {
  const { hub, net } = await setup();
  hub.updateSettings({ telegram: { enabled: true, token: '123456789:AAEhBP0av28sThisIsAFakeTokenForTests', chatId: '987654321' } });
  hub.updateSettings({ market: 'XAUUSD', enabled: true });
  hub.heartbeat(); await hub.analyzeNow(); hub.heartbeat();
  const s = hub.status();
  assert.equal(s.markets.XAUUSD.mode, 'SINYAL SAJA');
  assert.equal(s.markets.XAUUSD.setup.virtual, true);
  assert.equal(s.signals[0].kind, 'signal');
  assert.match(s.signals[0].title, /sinyal/);
  assert.equal(s.journal.rows[0].mode, 'signal');
  await flush();
  assert.equal(net.sent.length, 1);
});

test('demo lock: a real account gets no orders', async () => {
  const { hub, poll } = await setup({ mode: 'real' });
  hub.updateSettings({ market: 'XAUUSD', enabled: true, allowReal: true }); // without env BOT_ALLOW_REAL=1
  await poll();
  assert.deepEqual(await poll(), []);
  assert.match(hub.status().markets.XAUUSD.status, /DEMO/);
});

test('kill switch closes bot positions and cancels bot orders only', async () => {
  const { hub, mt, poll } = await setup();
  hub.updateSettings({ market: 'XAUUSD', enabled: true });
  await poll(); await poll();
  mt.fill(2);
  mt.positions.push({ ticket: 1, type: 'BUY', volume: 1, price_open: 2600, sl: 0, tp: 0, comment: 'manual', magic: 0, profit: 0, time: 0 });
  hub.closeAll('XAUUSD');
  const sent = await poll();
  assert.equal(sent.filter(c => c[2] === 'CLOSE').length, 2);
  assert.equal(sent.filter(c => c[2] === 'CANCEL').length, 3);
  assert.deepEqual(mt.positions.map(p => p.ticket), [1], 'manual trade untouched');
  assert.equal(hub.status().markets.XAUUSD.settings.enabled, false);
  await poll(); await poll();
  const h = hub.status().markets.XAUUSD;
  assert.equal(h.setup, null);
  assert.equal(h.history[0].outcome, 'CLOSED');
});

test('rejected orders drop the setup and rest the zone', async () => {
  const { hub, mt, poll } = await setup();
  hub.updateSettings({ market: 'XAUUSD', enabled: true });
  await poll();
  const orig = mt.run;
  mt.run = (text) => { const cmds = orig(text); mt.orders = []; mt.results = mt.results.map(r => ({ ...r, ok: false, retcode: 10019, message: 'No money' })); return cmds; };
  assert.equal((await poll()).length, 5);
  mt.run = orig;
  await poll();
  assert.equal(hub.status().markets.XAUUSD.setup, null);
  assert.ok(hub.status().logs.some(l => /ditolak/.test(l.msg)));
  assert.deepEqual(await poll(), [], 'zone rests for 30 min');
});

test('state survives a restart; the old single-market state is migrated', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-'));
  const opts = { dir, env: {}, analyzeFn: async () => fakeAnalysis, log: () => {}, timers: false };
  const a = createHub(opts);
  a.updateSettings({ market: 'BTCUSD', enabled: true, maxLayers: 3, lot: 0.01 });
  const b = createHub(opts);
  assert.equal(b.status().markets.BTCUSD.settings.maxLayers, 3);
  assert.equal(b.token, a.token);
  assert.ok(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).token);

  const old = mkdtempSync(join(tmpdir(), 'hub-'));
  writeFileSync(join(old, 'state.json'), JSON.stringify({ token: 'abcdef0123456789', settings: { enabled: true, lot: 0.01 }, used: [], setup: null, logs: [], history: [] }));
  const c = createHub({ ...opts, dir: old });
  assert.equal(c.token, 'abcdef0123456789');
  assert.equal(c.status().markets.XAUUSD.settings.lot, 0.01);
  assert.equal(c.status().markets.XAUUSD.settings.enabled, true);
});

test('after a restart with lost state, bot tickets are adopted and still managed', async () => {
  const { hub, mt, poll } = await setup();
  hub.updateSettings({ market: 'XAUUSD', enabled: true });
  await poll(); await poll();
  mt.fill(3);
  await poll();
  // a fresh server with an empty disk (Render free tier restart): bot is OFF again
  let now = T0 + 60e3;
  const h2 = createHub({ dir: mkdtempSync(join(tmpdir(), 'hub-')), env: {}, analyzeFn: async () => fakeAnalysis, now: () => now, log: () => {}, fetchFn: fakeNet().fetchFn, timers: false });
  await h2.news.refresh(true);
  const poll2 = async () => { now += 2000; const r = mt.run(h2.sync(mt.body(now))); await h2.analyzeNow(); return r; };
  h2.updateSettings({ market: 'XAUUSD', enabled: true });
  for (let i = 0; i < 3; i++) assert.ok((await poll2()).every(c => c[2] !== 'OPEN'), 'no second setup on top of the old layers');
  const s = h2.status().markets.XAUUSD.setup;
  assert.equal(s.adopted, true);
  assert.equal(s.tp1, 2664);
  assert.equal(s.tp3, 2687);
  mt.quote(2664.4);
  const after = await poll2();
  assert.equal(after.filter(c => c[2] === 'CANCEL').length, 2);
  assert.equal(after.filter(c => c[2] === 'MODIFY').length, 3);
});

test('an EA on an unknown symbol is refused', async () => {
  const { hub } = await setup();
  assert.match(hub.sync({ symbol: { name: 'EURUSD' } }), /^ERR\|/);
});
