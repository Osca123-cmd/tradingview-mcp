/**
 * Risk manager — every order of every mode passes through here.
 *   - risk per trade: 2% of equity (setting can lower it, never raise it above 2%)
 *   - stop-loss / take-profit: ATR multiples from the approved strategy
 *   - daily loss limit: after N losing trades in one UTC day (N ≥ 6, default 6), or a day's loss of
 *     N × risk% of the day's starting equity, no new trade opens until the next day
 *   - kill switch: blocks every new order and flattens every position until a person resets it
 *   - one open position per deployment; total open risk capped at 3 × risk%
 */
import { floorStep, clamp, dayKey } from './util.js';

export const RISK_DEFAULTS = { riskPct: 0.02, maxDailyLosses: 6, maxOpenRiskMult: 3 };
export const RISK_LIMITS = { riskPct: [0.001, 0.02], maxDailyLosses: [6, 20] };

export function sanitizeRisk(s = {}) {
  return {
    riskPct: clamp(Number(s.riskPct) || RISK_DEFAULTS.riskPct, ...RISK_LIMITS.riskPct),
    maxDailyLosses: Math.round(clamp(Number(s.maxDailyLosses) || RISK_DEFAULTS.maxDailyLosses, ...RISK_LIMITS.maxDailyLosses)),
    maxOpenRiskMult: RISK_DEFAULTS.maxOpenRiskMult,
  };
}

/** Position size so a stop-out costs `riskPct` of equity (costs included), capped by leverage and rounded down. */
export function positionSize({ equity, entry, sl, asset, riskPct }) {
  const dist = Math.abs(entry - sl);
  if (!(dist > 0) || !(equity > 0)) return 0;
  const perUnitCost = asset.spread + entry * (asset.feePct * 2 + asset.slippagePct);
  let qty = (equity * riskPct) / (dist + perUnitCost);
  qty = Math.min(qty, (equity * asset.maxLeverage) / entry);
  qty = floorStep(qty, asset.qtyStep);
  return qty >= asset.minQty ? qty : 0;
}

export function createRiskManager(saved = {}, now = () => Date.now()) {
  const st = {
    settings: sanitizeRisk(saved.settings),
    kill: saved.kill || null,            // { at, by, reason } while engaged
    // per mode: { key, losses, wins, pnl, startEquity, haltedReason }. Demo counts days on its simulated clock.
    days: saved.days || {},
  };
  const today = (mode = 'paper', equity = null, at = now()) => {
    const key = dayKey(at);
    let d = st.days[mode];
    if (!d || d.key !== key) d = st.days[mode] = { key, losses: 0, wins: 0, pnl: 0, startEquity: equity ?? null, haltedReason: null };
    if (d.startEquity == null && equity != null) d.startEquity = equity;
    return d;
  };

  return {
    get settings() { return st.settings; },
    get kill() { return st.kill; },
    update(s) { st.settings = sanitizeRisk({ ...st.settings, ...s }); return st.settings; },
    engageKill(by, reason) { st.kill = { at: now(), by, reason: String(reason || 'manual').slice(0, 200) }; return st.kill; },
    resetKill() { const k = st.kill; st.kill = null; return k; },
    today,

    /**
     * Every check is returned (pass or fail) so the dashboard can show why an order was or wasn't sent.
     * @returns {{ok:boolean, qty:number, checks:{name:string, pass:boolean, detail:string}[]}}
     */
    preTrade({ equity, entry, sl, tp, dir, asset, openRiskPct = 0, hasPosition = false, liveAllowed = true, mode = 'paper', at = now() }) {
      const d = today(mode, equity, at);
      const s = st.settings;
      const dailyLossLimit = s.riskPct * s.maxDailyLosses;
      const dayLossPct = d.startEquity ? -Math.min(0, d.pnl) / d.startEquity : 0;
      const qty = positionSize({ equity, entry, sl, asset, riskPct: s.riskPct });
      const rr = Math.abs(tp - entry) / Math.abs(entry - sl);
      const checks = [
        { name: 'Kill switch', pass: !st.kill, detail: st.kill ? `aktif sejak ${new Date(st.kill.at).toISOString().slice(11, 16)} UTC — ${st.kill.reason}` : 'tidak aktif' },
        { name: 'Mode diizinkan', pass: liveAllowed, detail: liveAllowed ? 'ok' : 'mode live terkunci (LAB_ALLOW_LIVE / kunci API / konfirmasi)' },
        { name: `Batas rugi harian (${s.maxDailyLosses}× loss)`, pass: d.losses < s.maxDailyLosses && dayLossPct < dailyLossLimit, detail: `${d.losses}/${s.maxDailyLosses} loss hari ini, rugi ${(dayLossPct * 100).toFixed(1)}% dari batas ${(dailyLossLimit * 100).toFixed(0)}%` },
        { name: 'Satu posisi per strategi', pass: !hasPosition, detail: hasPosition ? 'masih ada posisi terbuka' : 'flat' },
        { name: 'Total risiko terbuka', pass: openRiskPct + s.riskPct <= s.riskPct * s.maxOpenRiskMult + 1e-9, detail: `${(openRiskPct * 100).toFixed(1)}% + ${(s.riskPct * 100).toFixed(1)}% ≤ ${(s.riskPct * s.maxOpenRiskMult * 100).toFixed(0)}%` },
        { name: 'Arah didukung venue', pass: dir > 0 || asset.allowShort, detail: dir > 0 || asset.allowShort ? (dir > 0 ? 'long' : 'short') : `${asset.venue} spot: tidak bisa short` },
        { name: `Ukuran posisi (risiko ${(s.riskPct * 100).toFixed(1)}%)`, pass: qty > 0, detail: qty > 0 ? `${qty} unit, SL ${Math.abs(entry - sl).toFixed(2)} dari entry` : 'di bawah ukuran minimum' },
        { name: 'SL/TP valid', pass: dir > 0 ? sl < entry && tp > entry : sl > entry && tp < entry, detail: `RR 1:${Number.isFinite(rr) ? rr.toFixed(2) : '—'}` },
      ];
      return { ok: checks.every(c => c.pass), qty, checks, riskAmount: equity * s.riskPct };
    },

    /** Record a closed trade; returns the halt reason when this trade hit the daily limit. */
    onClosed(pnl, equityAfter, { mode = 'paper', at = now() } = {}) {
      const d = today(mode, equityAfter - pnl, at);
      d.pnl += pnl;
      if (pnl < 0) d.losses++; else d.wins++;
      const s = st.settings;
      const lossPct = d.startEquity ? -Math.min(0, d.pnl) / d.startEquity : 0;
      if (!d.haltedReason && (d.losses >= s.maxDailyLosses || lossPct >= s.riskPct * s.maxDailyLosses)) {
        d.haltedReason = d.losses >= s.maxDailyLosses ? `${d.losses} loss hari ini` : `rugi harian ${(lossPct * 100).toFixed(1)}%`;
        return d.haltedReason;
      }
      return null;
    },
    snapshot() { return { settings: st.settings, kill: st.kill, days: st.days }; },
  };
}

/** Strategy-level risk check before a strategy can be proposed (pipeline step "Pemeriksaan risiko"). */
export function strategyRiskCheck(c) {
  const m = c.metrics, oos = c.oos, mc = c.mc;
  const checks = [
    { name: 'Max drawdown ≤ 25%', pass: m.maxDD <= 0.25, detail: `${(m.maxDD * 100).toFixed(1)}%` },
    { name: 'Monte Carlo DD 95% ≤ 35%', pass: !mc || mc.dd95 <= 0.35, detail: mc ? `${(mc.dd95 * 100).toFixed(1)}%` : 'trade terlalu sedikit' },
    { name: 'Jumlah trade ≥ 20', pass: m.trades >= 20, detail: `${m.trades} trade` },
    { name: 'Out-of-sample tidak rugi', pass: oos.totalReturn > 0, detail: `${(oos.totalReturn * 100).toFixed(1)}% (${oos.trades} trade)` },
    { name: 'Profit factor ≥ 1.1', pass: m.profitFactor >= 1.1, detail: m.profitFactor.toFixed(2) },
    { name: 'Peluang rugi (MC) < 40%', pass: !mc || mc.pLoss < 0.4, detail: mc ? `${(mc.pLoss * 100).toFixed(0)}%` : '—' },
  ];
  const ddRef = Math.max(m.maxDD, mc?.dd95 ?? 0);
  const level = ddRef < 0.12 ? 'Rendah' : ddRef < 0.22 ? 'Sedang' : 'Tinggi';
  return { pass: checks.filter(x => !x.pass).length === 0, failed: checks.filter(x => !x.pass).length, checks, level };
}
