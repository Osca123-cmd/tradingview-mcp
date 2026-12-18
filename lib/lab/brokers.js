/**
 * Execution adapters. All share one interface:
 *   price(asset) → {bid, ask, mid}          account() → {equity, currency}
 *   open({asset, dir, qty, sl, tp, clientId}) → {id, entry, qty, sl, tp}
 *   check(asset, pos, bar?) → null | {exit, pnl, reason}     (did the broker close it: SL / TP)
 *   close(asset, pos) → {exit, pnl}
 *
 *   SimBroker      — Demo (synthetic prices) and internal Paper (real prices, simulated fills)
 *   BinanceSpot    — testnet.binance.vision (Paper/Testnet) or api.binance.com (Live). Market buy, then an
 *                    OCO sell (take-profit LIMIT_MAKER + stop-loss STOP_LOSS_LIMIT) rests at the exchange.
 *   Oanda          — api-fxpractice.oanda.com (Paper/Testnet) or api-fxtrade.oanda.com (Live). Market order
 *                    with stopLossOnFill / takeProfitOnFill attached at the broker.
 * Stops and targets live at the broker for the real adapters, so a server restart never leaves a position naked.
 */
import { createHmac } from 'node:crypto';
import { ASSETS } from './assets.js';
import { floorStep, roundStep } from './util.js';

// ---------------------------------------------------------------- simulator
export function createSimBroker({ name, startEquity = 10000, priceFn }) {
  let cash = startEquity, seq = 0;
  const open = new Map();
  const fillPx = (asset, px, dir, side) => { // side +1 = opening, -1 = closing
    const a = ASSETS[asset], adj = a.spread / 2 + px * a.slippagePct;
    return dir * side > 0 ? px + adj : px - adj;
  };
  const mtm = async () => {
    let eq = cash;
    for (const p of open.values()) { const q = await priceFn(p.asset); eq += (q.mid - p.entry) * p.dir * p.qty; }
    return eq;
  };
  const settle = (p, exitRaw, reason) => {
    const a = ASSETS[p.asset];
    const exit = fillPx(p.asset, exitRaw, p.dir, -1);
    const fee = exit * p.qty * a.feePct;
    const gross = (exit - p.entry) * p.dir * p.qty;
    cash += gross - fee;
    open.delete(p.id);
    return { exit, pnl: gross - fee - p.fee, reason };
  };
  return {
    kind: 'sim', name, label: name,
    price: (asset) => priceFn(asset),
    async account() { return { equity: await mtm(), cash, currency: 'USD' }; },
    async open({ asset, dir, qty, sl, tp, price }) {
      const px = price ?? (await priceFn(asset)).mid;
      const entry = fillPx(asset, px, dir, +1);
      const fee = entry * qty * ASSETS[asset].feePct;
      cash -= fee;
      const id = `${name}-${++seq}`;
      open.set(id, { id, asset, dir, qty, entry, sl, tp, fee });
      return { id, entry, qty, sl, tp, fee };
    },
    /** SL/TP against a bar's range (demo) or the latest price (paper). Stop wins when both are touched. */
    async check(asset, pos, bar) {
      const p = open.get(pos.id);
      if (!p) return { exit: pos.entry, pnl: 0, reason: 'LOST' };
      const hi = bar?.high ?? (await priceFn(asset)).mid, lo = bar?.low ?? hi, o = bar?.open ?? hi;
      if (p.dir > 0 ? lo <= p.sl : hi >= p.sl) return settle(p, p.dir > 0 ? Math.min(o, p.sl) : Math.max(o, p.sl), 'SL');
      if (p.dir > 0 ? hi >= p.tp : lo <= p.tp) return settle(p, p.dir > 0 ? Math.max(o, p.tp) : Math.min(o, p.tp), 'TP');
      return null;
    },
    async close(asset, pos, price) {
      const p = open.get(pos.id);
      if (!p) return { exit: pos.entry, pnl: 0, reason: 'LOST' };
      return settle(p, price ?? (await priceFn(asset)).mid, 'CLOSE');
    },
    openCount: () => open.size,
  };
}

// ---------------------------------------------------------------- Binance Spot
const BINANCE = { paper: 'https://testnet.binance.vision', live: 'https://api.binance.com' };

export function createBinance({ mode, creds, fetchFn = fetch, now = () => Date.now() }) {
  const base = BINANCE[mode];
  if (!base) throw new Error('Mode Binance tidak valid');
  let filters = null;

  async function call(method, path, params = {}, signed = false) {
    const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]));
    if (signed) {
      q.set('timestamp', String(now())); q.set('recvWindow', '5000');
      q.set('signature', createHmac('sha256', creds.apiSecret).update(q.toString()).digest('hex'));
    }
    const url = `${base}${path}${q.toString() ? `?${q}` : ''}`;
    const res = await fetchFn(url, { method, headers: signed ? { 'X-MBX-APIKEY': creds.apiKey } : {}, signal: AbortSignal.timeout(15000) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Binance ${res.status}: ${j.msg || 'error'}`);
    return j;
  }
  async function getFilters() {
    if (filters) return filters;
    const info = await call('GET', '/api/v3/exchangeInfo', { symbol: 'BTCUSDT' });
    const f = Object.fromEntries((info.symbols?.[0]?.filters || []).map(x => [x.filterType, x]));
    filters = { step: +f.LOT_SIZE?.stepSize || 0.00001, minQty: +f.LOT_SIZE?.minQty || 0.00001, tick: +f.PRICE_FILTER?.tickSize || 0.01, minNotional: +(f.NOTIONAL?.minNotional ?? f.MIN_NOTIONAL?.minNotional ?? 5) };
    return filters;
  }
  const price = async () => {
    const t = await call('GET', '/api/v3/ticker/bookTicker', { symbol: 'BTCUSDT' });
    return { bid: +t.bidPrice, ask: +t.askPrice, mid: (+t.bidPrice + +t.askPrice) / 2 };
  };

  return {
    kind: 'binance', name: `binance-${mode}`, label: mode === 'live' ? 'Binance Spot LIVE' : 'Binance Spot Testnet',
    price,
    async account() {
      const acc = await call('GET', '/api/v3/account', {}, true);
      const bal = (a) => { const b = acc.balances?.find(x => x.asset === a); return b ? +b.free + +b.locked : 0; };
      const px = (await price()).mid;
      return { equity: bal('USDT') + bal('BTC') * px, cash: bal('USDT'), btc: bal('BTC'), currency: 'USDT' };
    },
    async open({ dir, qty, sl, tp, clientId }) {
      if (dir < 0) throw new Error('Binance Spot tidak bisa short');
      const f = await getFilters();
      const q = floorStep(qty, f.step);
      const px = (await price()).ask;
      if (q < f.minQty || q * px < f.minNotional) throw new Error(`Ukuran ${q} BTC di bawah minimum Binance`);
      const o = await call('POST', '/api/v3/order', { symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: q, newClientOrderId: `lab${clientId}`.slice(0, 36), newOrderRespType: 'FULL' }, true);
      const filled = +o.executedQty;
      const entry = filled ? +o.cummulativeQuoteQty / filled : px;
      const feeBtc = (o.fills || []).filter(x => x.commissionAsset === 'BTC').reduce((s, x) => s + +x.commission, 0);
      const sellQty = floorStep(filled - feeBtc, f.step);
      const oco = await call('POST', '/api/v3/orderList/oco', {
        symbol: 'BTCUSDT', side: 'SELL', quantity: sellQty,
        aboveType: 'LIMIT_MAKER', abovePrice: roundStep(tp, f.tick),
        belowType: 'STOP_LOSS_LIMIT', belowStopPrice: roundStep(sl, f.tick), belowPrice: roundStep(sl * 0.998, f.tick), belowTimeInForce: 'GTC',
        listClientOrderId: `labx${clientId}`.slice(0, 36),
      }, true);
      return { id: String(oco.orderListId), entry, qty: sellQty, sl, tp, orderId: o.orderId, ocoOrders: (oco.orders || []).map(x => x.orderId) };
    },
    async check(asset, pos) {
      const list = await call('GET', '/api/v3/orderList', { orderListId: pos.id }, true);
      if (list.listOrderStatus !== 'ALL_DONE') return null;
      for (const leg of list.orders || []) {
        const o = await call('GET', '/api/v3/order', { symbol: 'BTCUSDT', orderId: leg.orderId }, true);
        if (o.status === 'FILLED') {
          const exit = +o.cummulativeQuoteQty / +o.executedQty;
          return { exit, pnl: (exit - pos.entry) * pos.qty - exit * pos.qty * 0.001, reason: o.type === 'LIMIT_MAKER' ? 'TP' : 'SL' };
        }
      }
      return { exit: pos.entry, pnl: 0, reason: 'CANCELLED' }; // OCO cancelled outside the lab
    },
    async close(asset, pos) {
      try { await call('DELETE', '/api/v3/orderList', { symbol: 'BTCUSDT', orderListId: pos.id }, true); } catch { /* already done */ }
      const f = await getFilters();
      const o = await call('POST', '/api/v3/order', { symbol: 'BTCUSDT', side: 'SELL', type: 'MARKET', quantity: floorStep(pos.qty, f.step), newOrderRespType: 'FULL' }, true);
      const exit = +o.cummulativeQuoteQty / +o.executedQty;
      return { exit, pnl: (exit - pos.entry) * pos.qty - exit * pos.qty * 0.001, reason: 'CLOSE' };
    },
    async ping() { await call('GET', '/api/v3/account', {}, true); return true; },
  };
}

// ---------------------------------------------------------------- OANDA v20
const OANDA = { paper: 'https://api-fxpractice.oanda.com', live: 'https://api-fxtrade.oanda.com' };

export function createOanda({ mode, creds, fetchFn = fetch }) {
  const base = OANDA[mode];
  if (!base) throw new Error('Mode OANDA tidak valid');
  const acct = encodeURIComponent(creds.accountId);
  async function call(method, path, body) {
    const res = await fetchFn(`${base}/v3/accounts/${acct}${path}`, {
      method, headers: { Authorization: `Bearer ${creds.token}`, 'Content-Type': 'application/json', 'Accept-Datetime-Format': 'UNIX' },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`OANDA ${res.status}: ${j.errorMessage || 'error'}`);
    return j;
  }
  const price = async () => {
    const j = await call('GET', '/pricing?instruments=XAU_USD');
    const p = j.prices?.[0];
    const bid = +p?.bids?.[0]?.price, ask = +p?.asks?.[0]?.price;
    if (!bid || !ask) throw new Error('OANDA: harga XAU_USD kosong (pasar tutup?)');
    return { bid, ask, mid: (bid + ask) / 2 };
  };
  return {
    kind: 'oanda', name: `oanda-${mode}`, label: mode === 'live' ? 'OANDA fxTrade LIVE' : 'OANDA Practice',
    price,
    async account() { const j = await call('GET', '/summary'); return { equity: +j.account.NAV, cash: +j.account.balance, currency: j.account.currency }; },
    async open({ dir, qty, sl, tp, clientId }) {
      const units = Math.floor(qty) * dir;
      if (!units) throw new Error('Ukuran posisi < 1 unit XAU_USD');
      const j = await call('POST', '/orders', { order: {
        type: 'MARKET', instrument: 'XAU_USD', units: String(units), timeInForce: 'FOK', positionFill: 'DEFAULT',
        stopLossOnFill: { price: sl.toFixed(2) }, takeProfitOnFill: { price: tp.toFixed(2) },
        clientExtensions: { id: `lab-${clientId}`.slice(0, 40), tag: 'strategylab' },
      } });
      if (j.orderCancelTransaction) throw new Error(`OANDA menolak order: ${j.orderCancelTransaction.reason}`);
      const fill = j.orderFillTransaction;
      if (!fill?.tradeOpened) throw new Error('OANDA: order tidak terisi');
      return { id: fill.tradeOpened.tradeID, entry: +fill.price, qty: Math.abs(units), sl, tp };
    },
    async check(asset, pos) {
      const j = await call('GET', `/trades/${encodeURIComponent(pos.id)}`);
      const t = j.trade;
      if (t?.state !== 'CLOSED') return null;
      const exit = +t.averageClosePrice;
      const reason = Math.abs(exit - pos.tp) < Math.abs(exit - pos.sl) ? 'TP' : 'SL';
      return { exit, pnl: +t.realizedPL, reason };
    },
    async close(asset, pos) {
      const j = await call('PUT', `/trades/${encodeURIComponent(pos.id)}/close`, {});
      const f = j.orderFillTransaction;
      return { exit: +f?.price || pos.entry, pnl: +f?.pl || 0, reason: 'CLOSE' };
    },
    async ping() { await call('GET', '/summary'); return true; },
  };
}
