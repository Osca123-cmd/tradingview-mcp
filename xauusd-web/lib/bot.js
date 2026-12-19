/**
 * Multi-agent trading runtime for XAUUSD and BTCUSD.
 *
 *   Agent 1 analyst  (agents/analyst.js)  reads the market, finds a valid setup, writes the reasons
 *   Agent 2 monitor  (autotrader.manageSetup / trackVirtual)  TP1 → SL+, TP2 → SL at TP1, TP3 → WIN
 *   Agent 3 journal  (agents/journal.js)  records every setup, its reasons, timeline and result
 *   Agent 4 news     (agents/news.js)     stops trading ≥ 15 min before high-impact USD news
 *   + notifier       (agents/notifier.js) browser notifications + Telegram
 *
 * MetaTrader 5: one EA (mt5/XAU_AI_Bridge.mq5) per chart — an XAUUSD chart and a BTCUSD chart. Each EA
 * polls POST /api/bridge/sync every couple of seconds with its account, quote, positions / pending orders,
 * recently closed deals and the results of earlier commands; the hub routes it to its market by the symbol
 * name and answers with plain-text command lines the EA executes:
 *   OK|<poll ms>
 *   CMD|<id>|OPEN|BUY_LIMIT|0.02|2643.50|2636.00|2700.00|0|XAI-ab12cd-L1-2664-2680
 *   CMD|<id>|MODIFY||0|0|2644.10|2700.00|<ticket>|
 *   CMD|<id>|CLOSE||0|0|0|0|<ticket>|      CMD|<id>|CANCEL||0|0|0|0|<ticket>|
 * No EA connected (or auto trade off) = signal-only: the setup is sent to the browser / Telegram and
 * followed on the price feed, but nothing is ordered.
 */
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fetchCandles } from './tvfeed.js';
import { getRatings } from './scanner.js';
import { analyze, TFS } from './engine.js';
import { shiftSeries } from './symbols.js';
import { MARKETS, MARKET_IDS, marketFor } from './markets.js';
import {
  sanitizeSettings, openBlocker, pickSignal, zoneUsed, openSetup, manageSetup, trackVirtual, ours, parseComment, adoptSetup,
  targetsOf, stageText, OUTCOME_TEXT,
} from './autotrader.js';
import { readMarket, reasonsFor } from './agents/analyst.js';
import { createJournal } from './agents/journal.js';
import { createNewsAgent, sanitizeNews, NEWS_DEFAULTS } from './agents/news.js';
import { createNotifier, sanitizeTelegram } from './agents/notifier.js';

const r2 = (v) => Math.round(v * 100) / 100;
const POLL_MS = 2000;
const ANALYSIS_EVERY = 60e3;     // fresh analysis each minute while a market is on or a setup is live
const RESULT_TIMEOUT = 30e3;     // a command the EA never answered stops blocking after this
const CONNECTED_MS = 15e3;
const HEARTBEAT_MS = 10e3;       // markets without an EA are ticked by a timer

/** Engine run on the feed, shifted onto the broker's quote so every level is a broker price. */
export async function analyzeForBroker(feed, brokerMid, market = MARKETS.XAUUSD) {
  const specs = Object.entries(TFS).map(([key, t]) => ({ key, tf: t.tv, count: t.count }));
  const [data, ratings] = await Promise.all([fetchCandles(feed, specs), getRatings(feed).catch(() => null)]);
  for (const k of ['h4', 'm30', 'm5']) if (!data.series[k]?.length) throw new Error(`Data ${k.toUpperCase()} dari TradingView kosong`);
  const feedPx = data.series.m5.at(-1).close;
  const offset = brokerMid ? r2(brokerMid - feedPx) : 0;
  if (Math.abs(offset) > market.maxOffset) throw new Error(`Harga broker (${brokerMid}) beda ${offset} dari feed ${feed} — pilih feed lain`);
  const series = shiftSeries(data.series, offset);
  const a = analyze(series, ratings, feed, { ...(brokerMid ? { price: brokerMid } : {}), cfg: { unit: market.unit, roundStep: market.roundStep } });
  delete a.chart; // bars for the chart page aren't needed here
  a.offset = offset;
  a.recent = series.m5.slice(-72).map(b => ({ time: b.time, high: b.high, low: b.low, close: b.close })); // virtual setups are followed on these
  return a;
}

const fmt = (v) => (Number.isFinite(v) ? v.toFixed(2) : '0');
const clean = (s) => String(s ?? '').replace(/[|\r\n]/g, ' ').slice(0, 31);
const maskToken = (t) => (t ? `${t.slice(0, 4)}…${t.slice(-4)}` : '');

export function createHub({
  dir, env = process.env, analyzeFn = analyzeForBroker, now = () => Date.now(), log: print = console.log,
  fetchFn = globalThis.fetch, timers = true,
}) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'state.json');
  let saved = {};
  try { saved = JSON.parse(readFileSync(file, 'utf8')); } catch { /* first run */ }
  // older single-market state (XAUUSD only)
  if (saved.settings && !saved.markets) saved.markets = { XAUUSD: { settings: saved.settings, used: saved.used, setup: saved.setup, history: saved.history } };

  const st = {
    token: env.BOT_TOKEN || saved.token || randomBytes(12).toString('hex'),
    news: sanitizeNews(saved.news || NEWS_DEFAULTS),
    telegram: sanitizeTelegram(saved.telegram || {}),
    timeZone: saved.timeZone || env.BOT_TZ || 'Asia/Jakarta',
    logs: saved.logs || [],
    markets: {},
  };
  for (const id of MARKET_IDS) {
    const m = saved.markets?.[id] || {};
    st.markets[id] = {
      settings: sanitizeSettings(m.settings || {}, MARKETS[id]),
      used: (m.used || []).filter(u => now() < (u.until ?? u.at + 7 * 86400e3)),
      setup: m.setup || null,
      history: m.history || [],
      lastSignalKey: m.lastSignalKey || null,
    };
  }
  const rt = {};
  for (const id of MARKET_IDS) {
    rt[id] = { broker: null, lastSync: 0, analysis: null, analysisAt: 0, analysisError: null, analyzing: null, queue: [], seq: 0, status: 'Menunggu', closeAll: false, newsKey: null };
  }

  // env TELEGRAM_* wins over the dashboard (handy on Render)
  const telegramCfg = () => (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID
    ? { enabled: true, token: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID, fromEnv: true }
    : st.telegram);

  function log(msg, level = 'info', market = null) {
    st.logs.push({ t: now(), level, market, msg });
    if (st.logs.length > 400) st.logs.splice(0, st.logs.length - 400);
    print(`[agents]${market ? ` [${market}]` : ''} ${msg}`);
  }

  const journal = createJournal({ dir, now });
  const news = createNewsAgent({ fetchFn, now, log: (m, l) => log(m, l) });
  const notifier = createNotifier({ getTelegram: telegramCfg, fetchFn, now, log: (m, l) => log(m, l), initial: saved.signals || [] });

  function persist() {
    const tmp = file + '.tmp';
    const markets = {};
    for (const id of MARKET_IDS) { const m = st.markets[id]; markets[id] = { settings: m.settings, used: m.used, setup: m.setup, history: m.history.slice(-100), lastSignalKey: m.lastSignalKey }; }
    writeFileSync(tmp, JSON.stringify({
      token: env.BOT_TOKEN ? undefined : st.token, news: st.news, telegram: st.telegram, timeZone: st.timeZone,
      markets, logs: st.logs.slice(-200), signals: notifier.all().slice(-60),
    }, null, 1));
    renameSync(tmp, file);
  }
  persist();

  const clock = (t) => new Intl.DateTimeFormat('id-ID', { timeZone: st.timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(t));
  const newId = () => randomBytes(3).toString('hex');

  // ---------------------------------------------------------------- per-market plumbing
  const inflight = (id) => rt[id].queue.filter(c => !c.done);
  function queue(id, cmds) {
    const r = rt[id];
    for (const c of cmds) {
      const key = `${c.action}:${c.ticket ?? c.comment}`;
      if (inflight(id).some(q => q.key === key)) continue; // already asked, waiting for the EA
      r.queue.push({ ...c, id: `${Date.now().toString(36)}${(r.seq++).toString(36)}${id[0]}`, key, createdAt: now() });
      if (c.why) log(`${c.action} #${c.ticket}: ${c.why}`, 'info', id);
    }
  }

  function connected(id) { return !!rt[id].broker && now() - rt[id].lastSync < CONNECTED_MS; }

  function refreshAnalysis(id, force = false) {
    const r = rt[id], m = st.markets[id];
    if (r.analyzing) return r.analyzing;
    if (!force && now() - r.analysisAt < ANALYSIS_EVERY) return null;
    const sym = connected(id) ? r.broker?.symbol : null;
    const mid = sym?.bid > 0 && sym?.ask > 0 ? (sym.bid + sym.ask) / 2 : null;
    r.analyzing = Promise.resolve().then(() => analyzeFn(m.settings.feed, mid, MARKETS[id]))
      .then((a) => { r.analysis = a; r.analysisAt = now(); r.analysisError = null; })
      .catch((e) => { r.analysisError = e.message || String(e); r.analysisAt = now(); log(`Analisa gagal: ${r.analysisError}`, 'warn', id); })
      .finally(() => { r.analyzing = null; });
    return r.analyzing;
  }

  function handleResults(id, results = []) {
    const r = rt[id], m = st.markets[id];
    for (const res of results) {
      const c = r.queue.find(q => q.id === String(res.id));
      if (!c || c.done) continue;
      c.done = true;
      c.ok = !!res.ok;
      const what = c.action === 'OPEN' ? `${c.type} ${c.volume} @ ${c.price} (${c.comment})` : `${c.action} #${c.ticket}`;
      if (res.ok) log(`✓ ${what}${res.ticket ? ` → tiket ${res.ticket}` : ''}`, 'info', id);
      else log(`✗ ${what} ditolak broker: ${res.retcode ?? ''} ${res.message ?? ''}`.trim(), 'error', id);
    }
    // every OPEN of a not-yet-confirmed setup failed → drop it, rest the zone 30 min
    if (m.setup && !m.setup.virtual && !m.setup.confirmed) {
      const opens = r.queue.filter(q => q.action === 'OPEN' && parseComment(q.comment)?.setupId === m.setup.id);
      if (opens.length && opens.every(q => q.done && !q.ok)) {
        log(`Setup ${m.setup.id} batal: semua order ditolak`, 'error', id);
        journal.close(m.setup.id, { outcome: 'CANCELLED', stage: 0 });
        notifier.notify('info', id, `Setup ${m.setup.id} batal`, ['Semua order ditolak broker — lihat log dashboard']);
        m.used.push({ dir: m.setup.dir, low: m.setup.zone.low, high: m.setup.zone.high, at: now(), until: now() + 30 * 60e3 });
        m.setup = null;
      }
    }
    for (const q of r.queue) if (!q.done && q.sentAt && now() - q.sentAt > RESULT_TIMEOUT) { q.done = true; log(`EA tidak melaporkan hasil ${q.action} ${q.comment || '#' + q.ticket}`, 'warn', id); }
    r.queue = r.queue.filter(q => !q.done || now() - q.createdAt < 60e3).slice(-100);
  }

  const ICON = { signal: '📢', filled: '✅', tp1: '🎯', tp2: '🎯🎯', win: '🏆', loss: '❌', done: 'ℹ️', missed: 'ℹ️', news: '⚠️' };

  /** Agent 2's events → log, journal (Agent 3), browser + Telegram. */
  function report(id, setup, events) {
    for (const e of events) {
      log(e.msg, e.type === 'loss' ? 'warn' : 'info', id);
      journal.event(setup.id, e.msg);
      const title = { filled: 'Entry terisi', tp1: 'TP1 kena → SL+', tp2: 'TP2 kena → SL ke TP1', win: 'WIN — TP3', loss: 'LOSS — kena SL', done: 'Setup selesai', missed: 'Setup batal', news: 'News — order dibatalkan' }[e.type] || e.type;
      notifier.notify(e.type, id, `${ICON[e.type] || ''} ${title} ${setup.dir.toUpperCase()} (${setup.id})`.trim(), [e.msg]);
    }
  }

  function finish(id, f) {
    const m = st.markets[id];
    m.used.push({ dir: f.dir, low: f.zone.low, high: f.zone.high, at: now(), ...(f.filled ? {} : { until: now() + 2 * 3600e3 }) });
    m.history.push({ id: f.id, dir: f.dir, at: f.createdAt, end: now(), virtual: !!f.virtual, filled: !!f.filled, stage: f.stage || 0, outcome: f.outcome, pnl: f.pnl, r: f.r, grade: f.grade, zone: f.zone });
    journal.close(f.id, { outcome: f.outcome, pnl: f.pnl, r: f.r, stage: f.stage });
  }

  function announce(id, setup, plan, analysis, mode, note) {
    const cond = readMarket(analysis);
    const reasons = reasonsFor(analysis, plan);
    const lots = setup.layers?.length ? r2(setup.layers.reduce((a, l) => a + l.volume, 0)) : null;
    journal.open({
      id: setup.id, market: id, mode, dir: setup.dir, condition: cond?.condition, regime: cond?.label, grade: plan.grade,
      entry: setup.entry, sl: setup.sl, tp1: setup.tp1, tp2: setup.tp2, tp3: setup.tp3, lots, riskUsd: setup.riskUsd ?? null, reasons,
    });
    const head = `${setup.dir === 'buy' ? '🟢 BUY' : '🔴 SELL'} ${id} — ${mode === 'auto' ? 'dipasang otomatis di MT5' : 'sinyal (tidak dieksekusi)'}`;
    notifier.notify('signal', id, head, [
      `Kondisi: ${cond?.condition} (${cond?.label})`,
      `Entry: ${setup.entry}${setup.layers?.length ? ` (${setup.layers.length} layer di zona ${setup.zone.low}–${setup.zone.high}, total ${lots} lot)` : ` (zona ${setup.zone.low}–${setup.zone.high})`}`,
      `SL: ${setup.sl}`,
      `TP1: ${setup.tp1}  →  SL+ setelah kena`,
      `TP2: ${setup.tp2}  →  SL ke TP1 setelah kena`,
      `TP3: ${setup.tp3}  →  WIN`,
      `Grade ${plan.grade} (${plan.score}/8)${setup.riskUsd ? `, risiko maks ${setup.riskUsd} USD` : ''}${note ? ` — ${note}` : ''}`,
      'Alasan:', ...reasons.slice(0, 6).map(x => `• ${x}`),
    ]);
    log(`SETUP ${setup.dir.toUpperCase()} ${mode === 'auto' ? '(MT5)' : '(sinyal)'} grade ${plan.grade}: entry ${setup.entry}, SL ${setup.sl}, TP1 ${setup.tp1}, TP2 ${setup.tp2}, TP3 ${setup.tp3}${note ? ` (${note})` : ''}`, 'info', id);
  }

  // ---------------------------------------------------------------- one decision step of one market
  function tick(id) {
    const M = MARKETS[id], m = st.markets[id], r = rt[id], s = m.settings;
    const ea = connected(id);
    const b = r.broker;

    // Agent 4: news blackout
    news.refresh();
    const nb = news.blackout(st.news, M.newsCurrencies);
    if (nb.active && (s.enabled || m.setup)) {
      const key = nb.event ? `${nb.event.time}|${nb.event.title}` : 'unknown';
      if (r.newsKey !== key) {
        r.newsKey = key;
        log(nb.why, 'warn', id);
        notifier.notify('news', id, nb.event ? `⚠️ News ${nb.event.currency}: ${nb.event.title}` : '⚠️ Trading ditahan', nb.event
          ? [`Rilis ${clock(nb.event.time)}. Trading dihentikan ${st.news.minutesBefore} menit sebelum s/d ${st.news.minutesAfter} menit sesudah news.`,
            st.news.closePositions ? 'Order pending dibatalkan, posisi yang belum TP1 ditutup.' : 'Order pending dibatalkan; posisi yang sudah jalan tetap dengan SL-nya.']
          : [nb.why]);
      }
    } else if (!nb.active) r.newsKey = null;

    if (ea && r.closeAll) {
      r.closeAll = false;
      const { positions, orders } = ours(b, s);
      if (m.setup && !m.setup.virtual) m.setup = { ...m.setup, botClosed: [...new Set([...(m.setup.botClosed || []), ...positions.map(p => p.ticket)])] };
      queue(id, [...positions.map(p => ({ action: 'CLOSE', ticket: p.ticket, why: 'Tutup semua (manual)' })), ...orders.map(o => ({ action: 'CANCEL', ticket: o.ticket, why: 'Tutup semua (manual)' }))]);
    }
    // bot tickets on the broker but no setup in memory (server restarted / state lost): take them back over
    if (ea && (!m.setup || m.setup.virtual)) {
      const mine = ours(b, s);
      const adopted = adoptSetup(mine.positions, mine.orders, now(), M);
      if (adopted) {
        if (m.setup?.virtual) finish(id, { ...m.setup, outcome: 'CANCELLED', pnl: null, r: 0 });
        m.setup = adopted;
        log(`Posisi bot ditemukan tanpa data setup (server restart?) — diambil alih: ${mine.positions.length} posisi, ${mine.orders.length} order, ${adopted.dir.toUpperCase()}, TP1 ${adopted.tp1 ?? '-'}, TP3 ${adopted.tp3 ?? '-'}`, 'warn', id);
      }
    }
    if (s.enabled || m.setup) refreshAnalysis(id);

    // Agent 2: follow the live / virtual setup
    if (m.setup) {
      let res;
      if (m.setup.virtual) res = { commands: [], ...trackVirtual(m.setup, r.analysis?.recent || [], s, now(), { market: M, news: nb }) };
      else if (ea) res = manageSetup(m.setup, b, s, now(), { market: M, news: nb });
      else { r.status = `Setup ${m.setup.id} jalan di MT5 — menunggu EA tersambung lagi`; return; }
      queue(id, res.commands);
      report(id, m.setup, res.events);
      if (res.finished) finish(id, res.finished);
      m.setup = res.setup;
      r.status = m.setup ? `${m.setup.virtual ? 'Memantau sinyal' : 'Mengelola setup'} ${m.setup.dir.toUpperCase()} ${m.setup.id}: ${stageText(m.setup)}` : 'Setup selesai';
      return;
    }

    if (!s.enabled) { r.status = 'Bot OFF'; return; }
    if (nb.active) { r.status = nb.why; return; }
    const live = ea && s.autoTrade;
    if (live) {
      const blocker = openBlocker({ broker: b, settings: s, market: M, env, now: now(), analysisAt: r.analysisError ? 0 : r.analysisAt });
      if (blocker) { r.status = blocker; return; }
      if (inflight(id).length) { r.status = 'Menunggu hasil perintah dari EA'; return; }
    } else if (r.analysisError || !r.analysisAt || now() - r.analysisAt > 5 * 60e3) { r.status = r.analysisError ? `Analisa gagal: ${r.analysisError}` : 'Menunggu analisa terbaru'; return; }
    else if (!M.tradesWeekend && [0, 6].includes(new Date(now()).getUTCDay())) { r.status = 'Akhir pekan — market tutup'; return; }

    // Agent 1: valid setup?
    const sig = pickSignal(r.analysis);
    if (!sig.plan) { r.status = sig.reason; return; }
    const p = sig.plan;
    if (zoneUsed(p, m.used, now())) { r.status = `Zona ${p.zone.low}–${p.zone.high} sudah dipakai — menunggu zona baru`; return; }

    if (live) {
      const o = openSetup(p, b, s, { now: now(), id: newId(), market: M });
      if (o.reason) { r.status = o.reason; return; }
      m.setup = { ...o.setup, mode: 'auto' };
      announce(id, m.setup, p, r.analysis, 'auto', o.note);
      queue(id, o.commands);
      r.status = `Setup ${o.setup.id} dikirim ke MT5`;
    } else {
      const t = targetsOf(p);
      m.setup = { id: newId(), market: id, virtual: true, mode: 'signal', dir: p.dir, createdAt: now(), entry: p.entry, sl: p.sl, ...t, synthetic: undefined, stage: 0, zone: { low: p.zone.low, high: p.zone.high, tf: p.zone.tf }, grade: p.grade, entryMode: p.entryMode };
      announce(id, m.setup, p, r.analysis, 'signal', ea ? 'auto trade OFF' : 'EA MT5 belum terhubung');
      r.status = `Sinyal ${m.setup.id} dikirim — dipantau di feed harga`;
    }
  }

  function safeTick(id) {
    try { tick(id); } catch (e) { log(`Error: ${e.message}`, 'error', id); }
  }

  /** Timer: markets with no EA connected still get analysed, signalled and monitored. */
  function heartbeat() {
    for (const id of MARKET_IDS) if (!connected(id)) safeTick(id);
    persist();
  }
  if (timers) setInterval(heartbeat, HEARTBEAT_MS).unref();

  function marketStatus(id) {
    const M = MARKETS[id], m = st.markets[id], r = rt[id], b = r.broker, s = m.settings;
    const ea = connected(id);
    const mine = b ? ours(b, s) : { positions: [], orders: [] };
    const a = r.analysis;
    return {
      id, name: M.name, feeds: M.feeds, connected: ea, lastSync: r.lastSync || null,
      account: b?.account || null, symbol: b?.symbol || null, ea: b?.ea || null, today: b?.today || null,
      positions: mine.positions.map(x => ({ ...x, layer: parseComment(x.comment)?.layer })),
      orders: mine.orders.map(x => ({ ...x, layer: parseComment(x.comment)?.layer })),
      otherPositions: b ? (b.positions || []).length - mine.positions.length : 0,
      settings: s, allowRealEnv: env.BOT_ALLOW_REAL === '1',
      status: r.status,
      mode: !s.enabled ? 'OFF' : ea && s.autoTrade ? 'AUTO TRADE MT5' : 'SINYAL SAJA',
      setup: m.setup ? { ...m.setup, seen: undefined, stageText: stageText(m.setup) } : null,
      agents: {
        analyst: a ? { at: r.analysisAt, feed: a.symbol, offset: a.offset, ...readMarket(a) } : null,
        analysisError: r.analysisError, analyzing: !!r.analyzing,
        monitor: m.setup ? stageText(m.setup) : 'Tidak ada setup aktif',
        news: news.blackout(st.news, M.newsCurrencies),
        upcoming: news.upcoming(st.news, M.newsCurrencies),
      },
      pending: inflight(id).length,
      history: m.history.slice(-20).reverse(),
      journal: journal.stats(id),
    };
  }

  return {
    get token() { return st.token; },
    journal, news, notifier,

    /** One EA poll. Returns the plain-text reply. */
    sync(body) {
      const M = marketFor(body.symbol?.name, body.ea?.market);
      if (!M) return `ERR|Simbol ${clean(body.symbol?.name)} bukan XAUUSD / BTCUSD — isi input Market di EA\n`;
      const id = M.id, r = rt[id];
      const first = !connected(id);
      r.broker = {
        account: body.account || null, symbol: body.symbol || null, positions: body.positions || [], orders: body.orders || [],
        today: body.today || {}, closed: body.closed || [], ea: body.ea || null,
      };
      r.lastSync = now();
      if (first) {
        log(`EA terhubung: akun ${body.account?.login ?? '?'} (${String(body.account?.trade_mode || '?').toUpperCase()}) di ${body.account?.server ?? '?'}, simbol ${body.symbol?.name ?? '?'}`, 'info', id);
        if (body.ea?.magic && Number(body.ea.magic) !== st.markets[id].settings.magic) log(`MagicNumber EA (${body.ea.magic}) beda dengan dashboard (${st.markets[id].settings.magic}) — samakan, kalau tidak posisi bot tidak dikenali`, 'warn', id);
      }
      handleResults(id, body.results);
      safeTick(id);
      persist();
      const out = [`OK|${POLL_MS}`];
      for (const c of r.queue) {
        if (c.done || c.sentAt) continue;
        c.sentAt = now();
        out.push(['CMD', c.id, c.action, c.type || '', c.volume ? c.volume.toFixed(2) : '0', fmt(c.price), fmt(c.sl), fmt(c.tp), c.ticket || 0, clean(c.comment)].join('|'));
      }
      return out.join('\n') + '\n';
    },

    heartbeat,

    status({ withToken = false } = {}) {
      const tg = telegramCfg();
      return {
        markets: Object.fromEntries(MARKET_IDS.map(id => [id, marketStatus(id)])),
        global: {
          news: st.news, newsFeed: news.status(), timeZone: st.timeZone,
          telegram: { enabled: !!tg.enabled, chatId: tg.chatId || '', token: maskToken(tg.token), ready: !!(tg.token && tg.chatId), fromEnv: !!tg.fromEnv },
        },
        signals: notifier.all().slice(-40).reverse(),
        journal: { stats: journal.stats(), rows: journal.list({ limit: 50 }) },
        logs: st.logs.slice(-100).reverse(),
        outcomes: OUTCOME_TEXT,
        ...(withToken ? { token: st.token } : {}),
      };
    },

    /** patch = { market: 'XAUUSD', ...settings } or { news: {...} } / { telegram: {...} } / { timeZone } */
    updateSettings(patch = {}) {
      if (patch.news) { st.news = sanitizeNews({ ...st.news, ...patch.news }); log(`Pengaturan news: ${st.news.minutesBefore} menit sebelum, ${st.news.minutesAfter} menit sesudah${st.news.closePositions ? ', tutup posisi' : ''}`); }
      if (patch.telegram) { st.telegram = sanitizeTelegram(patch.telegram, st.telegram); log(`Telegram ${st.telegram.enabled && st.telegram.token && st.telegram.chatId ? 'aktif' : 'belum aktif'}`); }
      if (patch.timeZone && /^[A-Za-z_]+\/[A-Za-z_]+$/.test(patch.timeZone)) {
        try { new Intl.DateTimeFormat('id-ID', { timeZone: patch.timeZone }); st.timeZone = patch.timeZone; } catch { /* unknown zone */ }
      }
      const id = patch.market;
      if (id && MARKETS[id]) {
        const m = st.markets[id];
        const { market: _m, ...rest } = patch;
        const before = m.settings;
        m.settings = sanitizeSettings({ ...before, ...rest }, MARKETS[id]);
        const changed = Object.keys(m.settings).filter(k => m.settings[k] !== before[k]);
        if (changed.length) log(`Pengaturan diubah: ${changed.map(k => `${k}=${m.settings[k]}`).join(', ')}`, 'info', id);
        if (changed.includes('feed')) { rt[id].analysis = null; rt[id].analysisAt = 0; }
      }
      persist();
      return this.status();
    },

    /** Kill switch: market off (all markets without one), every bot position closed and order cancelled on the next EA poll. */
    closeAll(market) {
      for (const id of market ? [market] : MARKET_IDS) {
        const m = st.markets[id];
        if (!m) continue;
        m.settings = { ...m.settings, enabled: false };
        rt[id].closeAll = true;
        if (m.setup?.virtual) { finish(id, { ...m.setup, outcome: 'CANCELLED', pnl: null, r: 0 }); m.setup = null; }
        log('TUTUP SEMUA diminta — bot dimatikan', 'warn', id);
      }
      persist();
    },

    analyzeNow(market) { return Promise.all((market ? [market] : MARKET_IDS).map(id => refreshAnalysis(id, true) || Promise.resolve())); },
    testTelegram() { return notifier.test(); },
  };
}
