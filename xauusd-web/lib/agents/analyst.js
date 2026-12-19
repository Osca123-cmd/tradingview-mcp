/**
 * Agent 1 — Market analyst. Reads the market with the analysis engine (engine.js): condition
 * (UPTREND / DOWNTREND / SIDEWAYS), regime and playbook, then looks for a valid setup with the backtest's
 * entry filters (autotrader.pickSignal). It also writes the reasons a setup was taken, which Agent 3 keeps
 * in the journal: these are the actual rules that passed, not a story written afterwards.
 */
import { marketCondition, pickSignal, targetsOf } from '../autotrader.js';

/** One-glance summary of the market for the dashboard / Telegram. */
export function readMarket(analysis) {
  const cond = marketCondition(analysis);
  if (!cond) return null;
  const sig = pickSignal(analysis);
  const p = analysis.plans?.[analysis.plans.primary];
  return {
    ...cond,
    trend: analysis.trend?.text || null,
    price: analysis.price,
    setup: sig.plan ? 'VALID' : 'TIDAK ADA',
    why: sig.plan ? `Setup ${sig.plan.dir.toUpperCase()} grade ${sig.plan.grade} lolos filter` : sig.reason,
    plan: p ? { dir: p.dir, grade: p.grade, score: p.score, status: p.statusText, entryMode: p.entryMode, zone: p.zone, entry: p.entry, sl: p.sl, tps: p.tps, warnings: p.warnings } : null,
  };
}

/** Why this setup was taken: market condition, zone, checklist items that passed, targets. */
export function reasonsFor(analysis, plan) {
  const out = [];
  const g = analysis.regime;
  const cond = marketCondition(analysis);
  if (g) out.push(`Kondisi market: ${cond.condition} — ${g.label}${g.why?.length ? ` (${g.why.slice(0, 3).join(', ')})` : ''}`);
  if (g?.playbook?.name) out.push(`Strategi: ${g.playbook.name}`);
  if (analysis.trend?.text) out.push(`Trend H4/M30: ${analysis.trend.text}`);
  const z = plan.zone || {};
  out.push(`Zona ${plan.dir === 'buy' ? 'demand' : 'supply'} ${z.tf ?? ''} ${z.low}–${z.high}${z.cause ? ` (${z.cause})` : ''}`);
  if (z.conf?.length) out.push(`Konfluens: ${z.conf.join(', ')}`);
  const ok = (plan.checklist || []).filter(c => c.ok).map(c => c.text);
  if (ok.length) out.push(`Checklist lolos ${plan.score ?? ok.length}/8: ${ok.join('; ')}`);
  out.push(`Grade ${plan.grade}${plan.statusText ? ` — ${plan.statusText}` : ''}`);
  const t = targetsOf(plan);
  const tp = (label) => plan.tps.find(x => x.label.startsWith(label));
  out.push(`Target: TP1 ${t.tp1}${tp('TP1')?.reason ? ` (${tp('TP1').reason})` : ''}, TP2 ${t.tp2}${t.synthetic.tp2 ? ' (+1R)' : ''}, TP3 ${t.tp3}${t.synthetic.tp3 ? ' (+1R)' : ''}`);
  for (const w of (plan.warnings || []).slice(0, 2)) out.push(`Catatan: ${w}`);
  return out;
}
