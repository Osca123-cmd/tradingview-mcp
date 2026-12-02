/**
 * Auto-trading runtime: keeps settings / the live setup on disk, refreshes the analysis, and talks to the
 * MetaTrader 5 EA (mt5/XAU_AI_Bridge.mq5).
 *
 * The EA polls POST /api/bridge/sync every couple of seconds with the account, XAUUSD quote, open
 * positions / pending orders and the results of earlier commands. Every sync runs one decision tick
 * (lib/autotrader.js) and answers with plain-text command lines the EA executes:
 *   OK|<poll ms>
 *   CMD|<id>|OPEN|BUY_LIMIT|0.02|2643.50|2636.00|2664.00|0|XAI-ab12-L1
 *   CMD|<id>|MODIFY||0|0|2644.10|2664.00|<ticket>|
 *   CMD|<id>|CLOSE||0|0|0|0|<ticket>|      CMD|<id>|CANCEL||0|0|0|0|<ticket>|
 * No EA connected = no trading. Nothing is opened while a command is still waiting for its result.
 */
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fetchCandles } from './tvfeed.js';
import { getRatings } from './scanner.js';
import { analyze, TFS } from './engine.js';
import { shiftSeries, MAX_OFFSET } from './symbols.js';
import {
  DEFAULTS, sanitizeSettings, openBlocker, pickSignal, zoneUsed, openSetup, manageSetup, ours, parseComment, adoptSetup,
} from './autotrader.js';

const r2 = (v) => Math.round(v * 100) / 100;
const POLL_MS = 2000;
const ANALYSIS_EVERY = 60e3;     // fresh analysis each minute while the bot is on or a setup is live
const RESULT_TIMEOUT = 30e3;     // a command the EA never answered stops blocking after this
const CONNECTED_MS = 15e3;

/** Engine run on the feed, shifted onto the broker's quote so every level is a broker price. */
export async function analyzeForBroker(feed, brokerMid) {
  const specs = Object.entries(TFS).map(([key, t]) => ({ key, tf: t.tv, count: t.count }));
  const [data, ratings] = await Promise.all([fetchCandles(feed, specs), getRatings(feed).catch(() => null)]);
  for (const k of ['h4', 'm30', 'm5']) if (!data.series[k]?.length) throw new Error(`Data ${k.toUpperCase()} dari TradingView kosong`);
  const feedPx = data.series.m5.at(-1).close;
  const offset = brokerMid ? r2(brokerMid - feedPx) : 0;
  if (Math.abs(offset) > MAX_OFFSET) throw new Error(`Harga broker (${brokerMid}) beda ${offset} dari feed ${feed} — pilih feed lain`);
  const a = analyze(shiftSeries(data.series, offset), ratings, feed, brokerMid ? { price: brokerMid } : {});
  delete a.chart; // bars for the chart page aren't needed here
  a.offset = offset;
  return a;
}

const fmt = (v) => (Number.isFinite(v) ? v.toFixed(2) : '0');
const clean = (s) => String(s ?? '').replace(/[|\r\n]/g, ' ').slice(0, 31);

export function createBot({ dir, env = process.env, analyzeFn = analyzeForBroker, now = () => Date.now(), log: print = console.log }) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'state.json');
  let saved = {};
  try { saved = JSON.parse(readFileSync(file, 'utf8')); } catch { /* first run */ }

  const st = {
    settings: sanitizeSettings(saved.settings || DEFAULTS),
    token: env.BOT_TOKEN || saved.token || randomBytes(12).toString('hex'),
    used: (saved.used || []).filter(u => now() < (u.until ?? u.at + 7 * 86400e3)),
    setup: saved.setup || null,
    logs: saved.logs || [],
    history: saved.history || [],
  };
  const rt = { broker: null, lastSync: 0, analysis: null, analysisAt: 0, analysisError: null, analyzing: null, queue: [], seq: 0, status: 'Menunggu EA terhubung', closeAll: false };

  function persist() {
    const tmp = file + '.tmp';
    writeFileSync(tmp, JSON.stringify({ settings: st.settings, token: env.BOT_TOKEN ? undefined : st.token, used: st.used, setup: st.setup, logs: st.logs.slice(-200), history: st.history.slice(-100) }, null, 1));
    renameSync(tmp, file);
  }
  function log(msg, level = 'info') {
    st.logs.push({ t: now(), level, msg });
    if (st.logs.length > 300) st.logs.splice(0, st.logs.length - 300);
    print(`[bot] ${msg}`);
  }
  persist();

  const newId = () => randomBytes(3).toString('hex');
  const inflight = () => rt.queue.filter(c => !c.done);
  const queue = (cmds) => {
    for (const c of cmds) {
      const key = `${c.action}:${c.ticket ?? c.comment}`;
      if (inflight().some(q => q.key === key)) continue; // already asked, waiting for the EA
      rt.queue.push({ ...c, id: `${Date.now().toString(36)}${(rt.seq++).toString(36)}`, key, createdAt: now() });
      if (c.why) log(`${c.action} #${c.ticket}: ${c.why}`);
    }
  };

  function refreshAnalysis(force = false) {
    if (rt.analyzing) return rt.analyzing;
    if (!force && now() - rt.analysisAt < ANALYSIS_EVERY) return null;
    const sym = rt.broker?.symbol;
    const mid = sym?.bid > 0 && sym?.ask > 0 ? (sym.bid + sym.ask) / 2 : null;
    rt.analyzing = analyzeFn(st.settings.feed, mid)
      .then((a) => { rt.analysis = a; rt.analysisAt = now(); rt.analysisError = null; })
      .catch((e) => { rt.analysisError = e.message || String(e); rt.analysisAt = now(); log(`Analisa gagal: ${rt.analysisError}`, 'warn'); })
      .finally(() => { rt.analyzing = null; });
    return rt.analyzing;
  }

  function handleResults(results = []) {
    for (const r of results) {
      const c = rt.queue.find(q => q.id === String(r.id));
      if (!c || c.done) continue;
      c.done = true;
      c.ok = !!r.ok;
      const what = c.action === 'OPEN' ? `${c.type} ${c.volume} @ ${c.price} (${c.comment})` : `${c.action} #${c.ticket}`;
      if (r.ok) log(`✓ ${what}${r.ticket ? ` → tiket ${r.ticket}` : ''}`);
      else log(`✗ ${what} ditolak broker: ${r.retcode ?? ''} ${r.message ?? ''}`.trim(), 'error');
    }
    // every OPEN of a not-yet-confirmed setup failed → drop it, rest the zone 30 min
    if (st.setup && !st.setup.confirmed) {
      const opens = rt.queue.filter(q => q.action === 'OPEN' && parseComment(q.comment)?.setupId === st.setup.id);
      if (opens.length && opens.every(q => q.done && !q.ok)) {
        log(`Setup ${st.setup.id} batal: semua order ditolak`, 'error');
        st.used.push({ dir: st.setup.dir, low: st.setup.zone.low, high: st.setup.zone.high, at: now(), until: now() + 30 * 60e3 });
        st.setup = null;
      }
    }
    // forget answered / abandoned commands
    for (const q of rt.queue) if (!q.done && q.sentAt && now() - q.sentAt > RESULT_TIMEOUT) { q.done = true; log(`EA tidak melaporkan hasil ${q.action} ${q.comment || '#' + q.ticket}`, 'warn'); }
    rt.queue = rt.queue.filter(q => !q.done || now() - q.createdAt < 60e3).slice(-100);
  }

  function tick() {
    const b = rt.broker, s = st.settings;
    if (rt.closeAll) {
      rt.closeAll = false;
      const { positions, orders } = ours(b, s);
      if (st.setup) st.setup = { ...st.setup, botClosed: [...new Set([...(st.setup.botClosed || []), ...positions.map(p => p.ticket)])] };
      queue([...positions.map(p => ({ action: 'CLOSE', ticket: p.ticket, why: 'Tutup semua (manual)' })), ...orders.map(o => ({ action: 'CANCEL', ticket: o.ticket, why: 'Tutup semua (manual)' }))]);
    }
    // bot tickets on the broker but no setup in memory (server restarted / state lost): take them back over
    if (!st.setup) {
      const mine = ours(b, s);
      const adopted = adoptSetup(mine.positions, mine.orders, now());
      if (adopted) {
        st.setup = adopted;
        log(`Posisi bot ditemukan tanpa data setup (server restart?) — diambil alih: ${mine.positions.length} posisi, ${mine.orders.length} order, ${adopted.dir.toUpperCase()}, SL ${adopted.sl ?? '-'}, TP1 ${adopted.tp1 ?? '-'}`, 'warn');
      }
    }
    if (s.enabled || st.setup) refreshAnalysis();

    if (st.setup) {
      const m = manageSetup(st.setup, b, s, now());
      m.events.forEach(e => log(e));
      queue(m.commands);
      if (m.finished) {
        const f = m.finished;
        st.used.push({ dir: f.dir, low: f.zone.low, high: f.zone.high, at: now(), ...(f.filled ? {} : { until: now() + 2 * 3600e3 }) });
        st.history.push({ id: f.id, dir: f.dir, at: f.createdAt, end: now(), filled: !!f.filled, tp1Hit: !!f.tp1Hit, grade: f.grade, zone: f.zone });
      }
      st.setup = m.setup;
      rt.status = st.setup ? `Mengelola setup ${st.setup.dir.toUpperCase()} ${st.setup.id}${st.setup.tp1Hit ? ' (TP1 tercapai)' : ''}` : 'Setup selesai';
      return;
    }

    const blocker = openBlocker({ broker: b, settings: s, env, now: now(), analysisAt: rt.analysisError ? 0 : rt.analysisAt });
    if (blocker) { rt.status = blocker; return; }
    if (inflight().length) { rt.status = 'Menunggu hasil perintah dari EA'; return; }
    const sig = pickSignal(rt.analysis);
    if (!sig.plan) { rt.status = sig.reason; return; }
    if (zoneUsed(sig.plan, st.used, now())) { rt.status = `Zona ${sig.plan.zone.low}–${sig.plan.zone.high} sudah dipakai — menunggu zona baru`; return; }
    const o = openSetup(sig.plan, b, s, { now: now(), id: newId() });
    if (o.reason) { rt.status = o.reason; return; }
    st.setup = o.setup;
    const p = sig.plan;
    log(`SETUP ${p.dir.toUpperCase()} grade ${p.grade} — ${rt.analysis.regime?.label || ''}: zona ${p.zone.tf} ${p.zone.low}–${p.zone.high}, SL ${p.sl}, TP1 ${o.setup.tp1}, TP2 ${o.setup.finalTp}, ${o.setup.layers.length} layer, risiko maks ${o.setup.riskUsd} USD${o.note ? ` (${o.note})` : ''}`);
    queue(o.commands);
    rt.status = `Setup ${o.setup.id} dikirim ke MT5`;
  }

  return {
    get token() { return st.token; },

    /** One EA poll. Returns the plain-text reply. */
    sync(body) {
      const first = !rt.broker || now() - rt.lastSync > CONNECTED_MS;
      rt.broker = {
        account: body.account || null, symbol: body.symbol || null, positions: body.positions || [], orders: body.orders || [],
        today: body.today || {}, ea: body.ea || null,
      };
      rt.lastSync = now();
      if (first) log(`EA terhubung: akun ${body.account?.login ?? '?'} (${String(body.account?.trade_mode || '?').toUpperCase()}) di ${body.account?.server ?? '?'}, simbol ${body.symbol?.name ?? '?'}`);
      handleResults(body.results);
      try { tick(); } catch (e) { log(`Error: ${e.message}`, 'error'); }
      persist();
      const out = [`OK|${POLL_MS}`];
      for (const c of rt.queue) {
        if (c.done || c.sentAt) continue;
        c.sentAt = now();
        out.push(['CMD', c.id, c.action, c.type || '', c.volume ? c.volume.toFixed(2) : '0', fmt(c.price), fmt(c.sl), fmt(c.tp), c.ticket || 0, clean(c.comment)].join('|'));
      }
      return out.join('\n') + '\n';
    },

    status({ withToken = false } = {}) {
      const b = rt.broker, s = st.settings;
      const connected = !!b && now() - rt.lastSync < CONNECTED_MS;
      const mine = b ? ours(b, s) : { positions: [], orders: [] };
      const a = rt.analysis;
      const p = a?.plans?.[a.plans.primary];
      return {
        connected, lastSync: rt.lastSync || null,
        account: b?.account || null, symbol: b?.symbol || null, ea: b?.ea || null, today: b?.today || null,
        positions: mine.positions.map(x => ({ ...x, layer: parseComment(x.comment)?.layer })),
        orders: mine.orders.map(x => ({ ...x, layer: parseComment(x.comment)?.layer })),
        otherPositions: b ? (b.positions || []).length - mine.positions.length : 0,
        settings: s, allowRealEnv: env.BOT_ALLOW_REAL === '1',
        status: connected ? rt.status : 'EA belum terhubung — pasang XAU_AI_Bridge di chart MT5',
        setup: st.setup,
        analysis: a ? {
          at: rt.analysisAt, feed: a.symbol, offset: a.offset, price: a.price,
          regime: a.regime ? { label: a.regime.label, type: a.regime.type, playbook: a.regime.playbook?.name, summary: a.regime.playbook?.summary, volatility: a.regime.volatility } : null,
          trend: a.trend?.text,
          plan: p ? { dir: p.dir, grade: p.grade, score: p.score, status: p.statusText, entryMode: p.entryMode, zone: p.zone, entry: p.entry, sl: p.sl, tps: p.tps, warnings: p.warnings } : null,
        } : null,
        analysisError: rt.analysisError,
        analyzing: !!rt.analyzing,
        pending: inflight().length,
        history: st.history.slice(-20).reverse(),
        logs: st.logs.slice(-80).reverse(),
        ...(withToken ? { token: st.token } : {}),
      };
    },

    updateSettings(patch = {}) {
      const before = st.settings;
      st.settings = sanitizeSettings({ ...before, ...patch });
      const changed = Object.keys(st.settings).filter(k => st.settings[k] !== before[k]);
      if (changed.length) log(`Pengaturan diubah: ${changed.map(k => `${k}=${st.settings[k]}`).join(', ')}`);
      if (changed.includes('feed')) { rt.analysis = null; rt.analysisAt = 0; }
      persist();
      return st.settings;
    },

    /** Kill switch: bot off, every bot position closed and every bot order cancelled on the next EA poll. */
    closeAll() {
      st.settings = { ...st.settings, enabled: false };
      rt.closeAll = true;
      log('TUTUP SEMUA diminta — bot dimatikan', 'warn');
      persist();
    },

    analyzeNow() { return refreshAnalysis(true) || Promise.resolve(); },
  };
}
