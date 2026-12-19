/**
 * Agent 3 — Trading journal. Every setup (executed on MT5 or signal-only) gets one record: market,
 * direction, condition, entry / SL / TP1-3, the reasons it was taken (Agent 1), a timeline of what
 * Agent 2 did (fill, TP1 → SL+, TP2 → SL at TP1, TP3 / SL) and the outcome with P&L and R.
 * Kept in <dir>/journal.json (last 1000 records), exported as CSV for a spreadsheet.
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { OUTCOME_TEXT } from '../autotrader.js';

const MAX = 1000;
const WINS = new Set(['WIN', 'TP1_LOCKED', 'BE_PLUS']);

export function createJournal({ dir, now = () => Date.now() }) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'journal.json');
  let rows = [];
  try { rows = JSON.parse(readFileSync(file, 'utf8')); } catch { /* first run */ }
  if (!Array.isArray(rows)) rows = [];

  const save = () => {
    if (rows.length > MAX) rows.splice(0, rows.length - MAX);
    writeFileSync(file + '.tmp', JSON.stringify(rows, null, 1));
    renameSync(file + '.tmp', file);
  };
  const find = (id) => rows.find(r => r.id === id);

  return {
    /** A new setup. `entry` = { id, market, mode, dir, condition, regime, grade, entry, sl, tp1, tp2, tp3, lots, riskUsd, reasons[] } */
    open(entry) {
      if (find(entry.id)) return find(entry.id);
      const row = { ...entry, openedAt: now(), status: 'OPEN', outcome: null, timeline: [{ t: now(), msg: 'Setup dibuat' }] };
      rows.push(row);
      save();
      return row;
    },
    event(id, msg) {
      const r = find(id);
      if (!r) return;
      r.timeline.push({ t: now(), msg });
      if (r.timeline.length > 40) r.timeline.splice(1, r.timeline.length - 40);
      save();
    },
    close(id, { outcome, pnl = null, r = null, stage }) {
      const row = find(id);
      if (!row || row.status === 'CLOSED') return row;
      Object.assign(row, { status: 'CLOSED', outcome, outcomeText: OUTCOME_TEXT[outcome] || outcome, pnl, r, closedAt: now(), stage });
      row.timeline.push({ t: now(), msg: `Hasil: ${row.outcomeText}${pnl != null ? ` (${pnl} USD)` : ''}${r != null ? `, ${r}R` : ''}` });
      save();
      return row;
    },
    list({ market, limit = 100 } = {}) {
      return rows.filter(r => !market || r.market === market).slice(-limit).reverse();
    },
    /** Win rate counts only setups that filled (WIN, TP1_LOCKED, BE_PLUS vs LOSS); cancelled ones don't count. */
    stats(market) {
      const done = rows.filter(r => r.status === 'CLOSED' && (!market || r.market === market));
      const traded = done.filter(r => WINS.has(r.outcome) || r.outcome === 'LOSS' || r.outcome === 'CLOSED');
      const count = (o) => done.filter(r => r.outcome === o).length;
      const sumR = traded.reduce((a, r) => a + (r.r || 0), 0);
      const pnl = traded.reduce((a, r) => a + (r.pnl || 0), 0);
      return {
        total: done.length, traded: traded.length, open: rows.filter(r => r.status === 'OPEN' && (!market || r.market === market)).length,
        win: count('WIN'), tp1Locked: count('TP1_LOCKED'), bePlus: count('BE_PLUS'), loss: count('LOSS'), closed: count('CLOSED'),
        cancelled: count('MISSED') + count('EXPIRED') + count('CANCELLED'),
        winRate: traded.length ? Math.round((traded.filter(r => WINS.has(r.outcome)).length / traded.length) * 100) : null,
        tp3Rate: traded.length ? Math.round((count('WIN') / traded.length) * 100) : null,
        sumR: Math.round(sumR * 100) / 100, pnl: Math.round(pnl * 100) / 100,
      };
    },
    csv() {
      const head = ['id', 'market', 'mode', 'dir', 'condition', 'regime', 'grade', 'opened', 'closed', 'entry', 'sl', 'tp1', 'tp2', 'tp3', 'lots', 'risk_usd', 'outcome', 'pnl_usd', 'r', 'reasons', 'timeline'];
      const iso = (t) => (t ? new Date(t).toISOString() : '');
      const q = (v) => { const s = String(v ?? ''); return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
      const lines = rows.map(r => [r.id, r.market, r.mode, r.dir, r.condition, r.regime, r.grade, iso(r.openedAt), iso(r.closedAt), r.entry, r.sl, r.tp1, r.tp2, r.tp3, r.lots, r.riskUsd, r.outcomeText || r.status, r.pnl, r.r,
        (r.reasons || []).join(' | '), (r.timeline || []).map(e => `${iso(e.t)} ${e.msg}`).join(' | ')].map(q).join(','));
      return [head.join(','), ...lines].join('\n') + '\n';
    },
  };
}
