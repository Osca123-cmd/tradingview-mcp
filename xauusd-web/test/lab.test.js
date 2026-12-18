import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import { ASSETS } from '../lib/lab/assets.js';
import { backtest } from '../lib/lab/backtest.js';
import { createRiskManager, positionSize, sanitizeRisk } from '../lib/lab/risk.js';
import { createAudit } from '../lib/lab/audit.js';
import { createVault } from '../lib/lab/vault.js';
import { createBinance, createOanda } from '../lib/lab/brokers.js';
import { createLab } from '../lib/lab/lab.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'labtest-'));
const XAU = ASSETS.XAUUSD, BTC = ASSETS.BTCUSDT;

/** Flat bars (range ±1) with hand-placed signals, so SL/TP outcomes are known in advance. */
function flatBars(n, t0 = Date.UTC(2026, 0, 5, 0) / 1000) {
  return Array.from({ length: n }, (_, i) => ({ time: t0 + i * 3600, open: 2000, high: 2001, low: 1999, close: 2000, volume: 1 }));
}
const noSig = (n) => ({ entry: new Array(n).fill(0), exitL: new Array(n).fill(0), exitS: new Array(n).fill(0) });
const spec = { family: 'test', params: { slAtr: 2, tpAtr: 3, maxHold: 50 } };

// ---------------------------------------------------------------- backtest
test('backtest: stop-loss wins when one bar touches both SL and TP', () => {
  const bars = flatBars(40);
  const sig = noSig(40);
  sig.entry[20] = 1;                                     // long, fills at bar 21's open
  bars[22] = { ...bars[22], high: 2100, low: 1900 };     // touches both stop and target
  const r = backtest(bars, spec, XAU, { sig, regimes: new Array(40).fill('RANGE'), startEquity: 10000 });
  assert.equal(r.trades.length, 1);
  assert.equal(r.trades[0].reason, 'SL');
  assert.ok(r.trades[0].pnl < 0);
  // a stop-out costs about the risk budget (2% of 10 000), never much more
  assert.ok(Math.abs(r.trades[0].R + 1) < 0.15, `R=${r.trades[0].R}`);
  assert.ok(-r.trades[0].pnl <= 10000 * 0.02 * 1.1);
});

test('backtest: take-profit, metrics and no look-ahead', () => {
  const bars = flatBars(60);
  const sig = noSig(60);
  sig.entry[20] = 1;
  bars[23] = { ...bars[23], high: 2100 };                // target only
  sig.entry[40] = -1;
  bars[42] = { ...bars[42], high: 2100 };                // short stopped out
  const r = backtest(bars, spec, XAU, { sig, regimes: new Array(60).fill('RANGE'), startEquity: 10000 });
  assert.deepEqual(r.trades.map(t => t.reason), ['TP', 'SL']);
  assert.equal(r.trades[0].i0, 21, 'entry fills at the bar after the signal');
  const m = r.metrics;
  assert.equal(m.trades, 2);
  assert.equal(m.winRate, 0.5);
  assert.ok(m.profitFactor > 1);
  assert.ok(m.maxDD > 0 && m.maxDD < 0.05);
});

test('backtest: daily loss limit blocks new entries after N losses in a day', () => {
  const bars = flatBars(24 * 3, Date.UTC(2026, 0, 5, 0) / 1000);
  const sig = noSig(bars.length);
  // 8 long signals on day 1, each filled and stopped out on the next bar; one more on day 2
  for (const i of [14, 15, 16, 17, 18, 19, 20, 21]) { sig.entry[i] = 1; bars[i + 1] = { ...bars[i + 1], low: 1900 }; }
  sig.entry[30] = 1; bars[31] = { ...bars[31], low: 1900 };
  const r = backtest(bars, spec, XAU, { sig, regimes: new Array(bars.length).fill('RANGE'), startEquity: 10000, maxDailyLosses: 6 });
  const day1 = r.trades.filter(t => t.t0 < bars[24].time);
  assert.equal(day1.length, 6, 'only 6 trades on the halted day');
  assert.ok(r.skipped.dailyLimit >= 1);
  assert.ok(r.trades.some(t => t.t0 >= bars[24].time), 'trading resumes the next day');
});

test('backtest: BTC spot never opens a short', () => {
  const bars = flatBars(40).map(b => ({ ...b, open: 90000, high: 90100, low: 89900, close: 90000 }));
  const sig = noSig(40);
  sig.entry[20] = -1;
  const r = backtest(bars, spec, BTC, { sig, regimes: new Array(40).fill('RANGE'), startEquity: 10000 });
  assert.equal(r.trades.length, 0);
  assert.equal(r.skipped.short, 1);
});

// ---------------------------------------------------------------- risk manager
test('risk: settings are clamped to max 2% per trade and at least 6 daily losses', () => {
  assert.deepEqual(sanitizeRisk({ riskPct: 0.05, maxDailyLosses: 3 }), { riskPct: 0.02, maxDailyLosses: 6, maxOpenRiskMult: 3 });
  assert.equal(sanitizeRisk({ riskPct: 0.01, maxDailyLosses: 9 }).riskPct, 0.01);
  assert.equal(sanitizeRisk({ maxDailyLosses: 9 }).maxDailyLosses, 9);
  assert.equal(sanitizeRisk({ maxDailyLosses: 99 }).maxDailyLosses, 20);
});

test('risk: position size risks 2% of equity at the stop', () => {
  const qty = positionSize({ equity: 10000, entry: 2000, sl: 1990, asset: XAU, riskPct: 0.02 });
  assert.equal(qty, 19); // 200 / (10 + 0.30 spread + slippage) → floored to whole units
  const loss = qty * (10 + XAU.spread);
  assert.ok(loss <= 200, `loss at stop ${loss}`);
  const btcQty = positionSize({ equity: 10000, entry: 90000, sl: 89000, asset: BTC, riskPct: 0.02 });
  assert.ok(btcQty * 90000 <= 10000 + 1e-6, 'spot BTC capped at 1× leverage');
});

test('risk: halts after 6 losses in a day, resets next day; kill switch blocks orders', () => {
  let t = Date.UTC(2026, 0, 5, 8);
  const rm = createRiskManager({}, () => t);
  const order = { equity: 10000, entry: 2000, sl: 1990, tp: 2030, dir: 1, asset: XAU, mode: 'paper' };
  assert.equal(rm.preTrade(order).ok, true);
  let halt = null;
  for (let k = 0; k < 6; k++) halt = rm.onClosed(-10, 10000 - 10 * (k + 1), { mode: 'paper' }) || halt;
  assert.match(halt, /6 loss/);
  const blocked = rm.preTrade(order);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.checks.find(c => c.name.startsWith('Batas rugi harian')).pass, false);
  // another mode keeps its own counter
  assert.equal(rm.preTrade({ ...order, mode: 'demo' }).ok, true);
  t += 24 * 3600 * 1000;
  assert.equal(rm.preTrade(order).ok, true, 'new UTC day');
  rm.engageKill('user', 'test');
  const k = rm.preTrade(order);
  assert.equal(k.ok, false);
  assert.equal(k.checks[0].pass, false);
  rm.resetKill();
  assert.equal(rm.preTrade(order).ok, true);
});

test('risk: a day loss of riskPct × maxDailyLosses also halts', () => {
  const rm = createRiskManager({}, () => Date.UTC(2026, 0, 5, 8));
  rm.today('paper', 10000);
  assert.match(rm.onClosed(-1200, 8800, { mode: 'paper' }), /rugi harian 12\.0%/);
});

// ---------------------------------------------------------------- audit
test('audit: hash chain verifies and detects tampering', () => {
  const dir = tmp();
  const a = createAudit({ dir });
  a.log('user', 'strategy.approve', { id: 'x' }, 'demo');
  a.log('execution', 'order.open', { qty: 1 }, 'demo');
  a.log('user', 'kill.engage', { reason: 't' }, 'demo');
  assert.deepEqual(a.verify().ok, true);
  assert.equal(a.list({ limit: 1 })[0].action, 'kill.engage', 'newest first');
  const file = join(dir, 'audit.jsonl');
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  const e = JSON.parse(lines[1]); e.detail.qty = 100;
  lines[1] = JSON.stringify(e);
  writeFileSync(file, lines.join('\n') + '\n');
  const v = createAudit({ dir }).verify();
  assert.equal(v.ok, false);
  assert.equal(v.at, 2);
});

// ---------------------------------------------------------------- vault
test('vault: encrypts at rest, masks for the page, rejects a wrong secret', () => {
  const dir = tmp();
  const v = createVault({ dir, env: { LAB_SECRET: 's3cret' } });
  v.set('binance_testnet', { apiKey: 'AKEY123456789', apiSecret: 'SUPERSECRETVALUE' });
  assert.deepEqual(v.get('binance_testnet'), { apiKey: 'AKEY123456789', apiSecret: 'SUPERSECRETVALUE' });
  const raw = readFileSync(join(dir, 'vault.json'), 'utf8');
  assert.ok(!raw.includes('SUPERSECRETVALUE') && !raw.includes('AKEY123456789'));
  const st = JSON.stringify(v.status());
  assert.ok(!st.includes('SUPERSECRETVALUE'));
  assert.equal(v.status().binance_testnet.hint, '••••6789');
  assert.equal(v.status().binance_testnet.connected, true);
  assert.throws(() => v.set('binance_testnet', { apiKey: 'a b', apiSecret: 'x' }));
  assert.throws(() => v.set('nope', {}));
  const other = createVault({ dir, env: { LAB_SECRET: 'different' } });
  assert.equal(other.get('binance_testnet'), null);
  assert.equal(other.has('binance_testnet'), false);
});

// ---------------------------------------------------------------- broker adapters (mocked HTTP)
function mockFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, ...init });
    const u = new URL(url);
    const key = `${init.method || 'GET'} ${u.pathname}`;
    const body = routes[key];
    if (!body) return { ok: false, status: 404, json: async () => ({ msg: 'no route ' + key }) };
    return { ok: true, status: 200, json: async () => (typeof body === 'function' ? body(u, init) : body) };
  };
  return { fn, calls };
}

test('binance: signs requests with HMAC-SHA256 and places market buy + OCO', async () => {
  const creds = { apiKey: 'K', apiSecret: 'S' };
  const { fn, calls } = mockFetch({
    'GET /api/v3/exchangeInfo': { symbols: [{ filters: [{ filterType: 'LOT_SIZE', stepSize: '0.00001', minQty: '0.00001' }, { filterType: 'PRICE_FILTER', tickSize: '0.01' }, { filterType: 'NOTIONAL', minNotional: '5' }] }] },
    'GET /api/v3/ticker/bookTicker': { bidPrice: '90000', askPrice: '90001' },
    'POST /api/v3/order': { orderId: 1, executedQty: '0.01000', cummulativeQuoteQty: '900.01', fills: [] },
    'POST /api/v3/orderList/oco': { orderListId: 77, orders: [{ orderId: 2 }, { orderId: 3 }] },
  });
  const b = createBinance({ mode: 'paper', creds, fetchFn: fn, now: () => 1700000000000 });
  const r = await b.open({ dir: 1, qty: 0.0100049, sl: 89000.123, tp: 93000.456, clientId: 'abc' });
  assert.equal(r.id, '77');
  assert.equal(r.qty, 0.01);
  for (const c of calls.filter(c => c.method === 'POST')) {
    const u = new URL(c.url);
    assert.ok(u.origin === 'https://testnet.binance.vision', 'paper uses testnet');
    assert.equal(c.headers['X-MBX-APIKEY'], 'K');
    const sig = u.searchParams.get('signature');
    u.searchParams.delete('signature');
    assert.equal(sig, createHmac('sha256', 'S').update(u.searchParams.toString()).digest('hex'));
  }
  const oco = new URL(calls.find(c => c.url.includes('/orderList/oco')).url).searchParams;
  assert.equal(oco.get('side'), 'SELL');
  assert.equal(oco.get('abovePrice'), '93000.46');
  assert.equal(oco.get('belowStopPrice'), '89000.12');
  await assert.rejects(() => b.open({ dir: -1, qty: 0.01, sl: 1, tp: 1, clientId: 'x' }), /short/);
  assert.throws(() => createBinance({ mode: 'demo', creds }), /tidak valid/);
});

test('oanda: market order with SL/TP attached at the broker; live uses fxtrade', async () => {
  let sent = null;
  const { fn, calls } = mockFetch({
    'POST /v3/accounts/101-1/orders': (u, init) => { sent = JSON.parse(init.body); return { orderFillTransaction: { price: '2000.50', tradeOpened: { tradeID: '42' } } }; },
  });
  const o = createOanda({ mode: 'live', creds: { token: 'T', accountId: '101-1' }, fetchFn: fn });
  const r = await o.open({ dir: -1, qty: 19.7, sl: 2010.456, tp: 1970.1, clientId: 'abc' });
  assert.equal(r.id, '42');
  assert.equal(r.entry, 2000.5);
  assert.equal(sent.order.units, '-19');
  assert.equal(sent.order.instrument, 'XAU_USD');
  assert.equal(sent.order.stopLossOnFill.price, '2010.46');
  assert.equal(sent.order.takeProfitOnFill.price, '1970.10');
  assert.ok(calls[0].url.startsWith('https://api-fxtrade.oanda.com/'));
  assert.equal(calls[0].headers.Authorization, 'Bearer T');
});

// ---------------------------------------------------------------- lab: gate + demo pipeline end to end
test('lab: live is locked until allowed + keys + typed confirmation', () => {
  const lab = createLab({ dir: tmp(), env: {}, autoDemo: false, demoTickMs: 0, realTickMs: 0 });
  assert.throws(() => lab.setMode('live', { confirm: 'LIVE' }), /LAB_ALLOW_LIVE=1/);
  lab.stop();
  const dir = tmp();
  const lab2 = createLab({ dir, env: { LAB_ALLOW_LIVE: '1', LAB_SECRET: 'x' }, autoDemo: false, demoTickMs: 0, realTickMs: 0 });
  assert.throws(() => lab2.setMode('live', { confirm: 'LIVE' }), /Kunci API live/);
  lab2.setKeys('oanda_live', { token: 'Zq9SecretTokenValue', accountId: '101-1' });
  assert.throws(() => lab2.setMode('live', { confirm: 'yes' }), /Ketik LIVE/);
  assert.equal(lab2.setMode('live', { confirm: 'LIVE' }).mode, 'live');
  const snap = JSON.stringify(lab2.snapshot());
  assert.ok(!snap.includes('Zq9SecretTokenValue'), 'secret never in the snapshot');
  lab2.stop();
});

test('lab: demo run → strategies with full metrics → approve/deploy → trades → kill switch', async () => {
  const lab = createLab({ dir: tmp(), env: {}, autoDemo: false, demoTickMs: 0, realTickMs: 0 });
  const events = {};
  lab.subscribe(e => { events[e.type] = (events[e.type] || 0) + 1; });
  await lab.runLab();
  for (let k = 0; k < 200 && lab.snapshot().run?.status === 'running'; k++) await new Promise(r => setTimeout(r, 50));
  const s = lab.snapshot();
  assert.equal(s.run.status, 'done', JSON.stringify(s.run));
  assert.ok(events.step > 0 && events.thought > 0, 'every step is streamed');
  assert.ok(s.strategies.length > 0);
  for (const st of s.strategies) {
    for (const k of ['totalReturn', 'maxDD', 'sharpe', 'winRate', 'profitFactor']) assert.equal(typeof st.metrics[k], 'number', k);
    assert.ok(['Rendah', 'Sedang', 'Tinggi'].includes(st.riskLevel), st.riskLevel);
    assert.ok('best' in st.byRegime && 'worst' in st.byRegime, 'best / worst regime');
    assert.ok(st.explanation?.why?.length > 0, 'explains why it may work');
    assert.ok(Object.keys(st.votes).length >= 8, 'agent votes');
  }
  const pick = s.strategies.find(x => x.asset === 'XAUUSD') || s.strategies[0];
  assert.throws(() => lab.deploy(pick.id, 'demo'), /setuju/i, 'must approve first');
  lab.approve(pick.id);
  assert.throws(() => lab.deploy(pick.id, 'paper'), 'demo strategies stay in demo');
  lab.deploy(pick.id, 'demo');
  for (let k = 0; k < 400; k++) await lab._demoTick();
  const dep = lab.snapshot().deployments.find(d => d.strategyId === pick.id);
  assert.ok(dep.decisions.length > 0, 'decisions are recorded with reasons');
  const { results } = await lab.engageKill('user', 'test');
  assert.ok(Array.isArray(results));
  const after = lab.snapshot();
  assert.ok(after.deployments.every(d => d.status !== 'running' && !d.position));
  const audit = lab.audit({ limit: 500 });
  assert.equal(audit.verify.ok, true);
  assert.ok(audit.entries.some(e => e.action === 'kill.engage'));
  assert.ok(audit.entries.some(e => e.action === 'strategy.approve'));
  lab.stop();
});

// ---------------------------------------------------------------- GitHub Pages build pieces
test('browser crypto stand-in matches node:crypto (audit chain + signatures)', async () => {
  const nodeCrypto = await import('node:crypto');
  const b = await import('../lib/lab/browser/crypto.js');
  for (const s of ['', 'abc', 'x'.repeat(55), 'y'.repeat(56), 'é漢'.repeat(200)]) {
    assert.equal(b.createHash('sha256').update(s).digest('hex'), nodeCrypto.createHash('sha256').update(s).digest('hex'));
    assert.equal(b.createHmac('sha256', 'k').update(s).digest('hex'), nodeCrypto.createHmac('sha256', 'k').update(s).digest('hex'));
  }
  assert.equal(b.randomBytes(4).toString('hex').length, 8);
  assert.throws(() => b.createCipheriv(), /server/);
});

test('dispatchLab: same API for server and browser', async () => {
  const { dispatchLab } = await import('../lib/lab/dispatch.js');
  const lab = createLab({ dir: tmp(), env: {}, autoDemo: false, demoTickMs: 0, realTickMs: 0 });
  assert.equal((await dispatchLab(lab, '/api/lab/state')).data.mode, 'demo');
  assert.equal((await dispatchLab(lab, '/api/lab/mode', { method: 'POST', body: { mode: 'paper' } })).data.mode, 'paper');
  const live = await dispatchLab(lab, '/api/lab/mode', { method: 'POST', body: { mode: 'live', confirm: 'LIVE' } });
  assert.equal(live.status, 400);
  assert.match(live.data.error, /Live terkunci/);
  assert.equal((await dispatchLab(lab, '/api/lab/nope', { method: 'POST' })).status, 404);
  assert.equal((await dispatchLab(lab, '/api/lab/run')).status, 404, 'actions need POST');
  lab.stop();
});
