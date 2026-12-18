/**
 * The lab's agents and their vote on every finalist strategy.
 * Agents are deterministic rule + statistics agents: each vote carries the numbers it was based on, so the
 * dashboard can show exactly why a strategy was recommended or rejected. The risk agent has a veto.
 */
import { REGIME_LABEL } from './regime.js';
import { FAMILIES, describeParams } from './strategies.js';
import { LIBRARY, extractInsights } from './research.js';
import { strategyRiskCheck } from './risk.js';

export const AGENTS = [
  { id: 'market', name: 'Data Pasar', icon: '📈', weight: 0.6, role: 'Menyerap candle H1, cek kualitas data' },
  { id: 'research', name: 'Riset Makalah', icon: '📚', weight: 0.8, role: 'Ekstraksi temuan makalah → prior strategi' },
  { id: 'technical', name: 'Indikator Teknis', icon: '📐', weight: 0.9, role: 'Membaca kondisi indikator saat ini' },
  { id: 'sentiment', name: 'Sentimen', icon: '📰', weight: 0.6, role: 'Skor sentimen headline berita' },
  { id: 'regime', name: 'Rezim Pasar', icon: '🧭', weight: 1.0, role: 'Mendeteksi rezim & kecocokan strategi' },
  { id: 'generator', name: 'Pembuat Strategi', icon: '🧪', weight: 0, role: 'Membuat kandidat dari keluarga strategi + prior riset' },
  { id: 'backtest', name: 'Backtest & Ketahanan', icon: '🔬', weight: 1.2, role: 'Backtest, out-of-sample, jitter parameter, Monte Carlo' },
  { id: 'risk', name: 'Risiko', icon: '🛡️', weight: 1.2, role: 'Drawdown, ukuran posisi, batas harian — punya hak veto' },
  { id: 'ranking', name: 'Peringkat', icon: '🏆', weight: 0.8, role: 'Skor gabungan & urutan strategi' },
  { id: 'execution', name: 'Eksekusi & Monitor', icon: '⚡', weight: 0.7, role: 'Biaya, venue, eksekusi & pemantauan langsung' },
];
export const VOTERS = AGENTS.filter(a => a.weight > 0);

const pct = (v) => `${(v * 100).toFixed(1)}%`;
const vote = (v, conf, reason) => ({ vote: v, conf: Math.max(0.1, Math.min(1, conf)), reason });

/** Composite score used by the ranking agent (0..100). */
export function compositeScore(c, ctx) {
  const oosSharpe = Math.max(-2, Math.min(3, c.oos.sharpe));
  const pf = Math.max(0, Math.min(3, c.metrics.profitFactor));
  const regimeFit = c.byRegime.stats[ctx.regime.regime]?.avgR > 0 ? 1 : 0;
  const score = 22 * (oosSharpe + 2) / 5 + 15 * pf / 3 + 0.3 * c.robustness + 15 * (1 - Math.min(1, c.metrics.maxDD / 0.3)) + 8 * regimeFit + 10 * Math.min(1, (ctx.support[c.family] || 0) / 6);
  return Math.round(Math.max(0, Math.min(100, score)));
}

export function castVotes(c, ctx) {
  const m = c.metrics, fam = FAMILIES[c.family];
  const votes = {};
  // market data
  votes.market = ctx.quality.ok && m.trades >= 20
    ? vote('yes', Math.min(1, ctx.quality.bars / 2500), `${ctx.quality.bars} candle H1 (${Math.round(ctx.quality.days)} hari), ${m.trades} trade — sampel cukup`)
    : vote(m.trades < 12 ? 'no' : 'abstain', 0.6, `${m.trades} trade dari ${ctx.quality.bars} candle — sampel ${m.trades < 12 ? 'terlalu kecil' : 'tipis'}`);
  // research
  const sup = ctx.support[c.family] || 0;
  const papers = papersFor(c.family, ctx.papers).slice(0, 2).map(p => `${p.authors.split(/[ ,&]/)[0]} ${p.year}`);
  votes.research = sup >= 3 ? vote('yes', Math.min(1, sup / 8), `didukung ${papers.join(', ')} (skor riset ${sup.toFixed(1)})`)
    : sup > 0 ? vote('abstain', 0.4, `dukungan riset lemah (skor ${sup.toFixed(1)})`) : vote('no', 0.5, 'tidak ada makalah pendukung di perpustakaan');
  // technical: is the indicator state right now the one this family needs?
  const t = ctx.technical;
  if (fam.type === 'trend') votes.technical = t.adx >= 20 ? vote('yes', t.adx / 40, `ADX ${t.adx.toFixed(1)} ≥ 20 — ada trend untuk diikuti`) : vote('no', (25 - t.adx) / 25, `ADX ${t.adx.toFixed(1)} < 20 — trend lemah, sinyal crossover rawan whipsaw`);
  else if (fam.type === 'meanrev') votes.technical = t.adx < 25 ? vote('yes', (30 - t.adx) / 30, `ADX ${t.adx.toFixed(1)} < 25 — pasar cenderung bolak-balik, cocok mean reversion`) : vote('no', t.adx / 50, `ADX ${t.adx.toFixed(1)} tinggi — mean reversion melawan trend`);
  else votes.technical = t.bwRank != null && t.bwRank < 0.4 ? vote('yes', 1 - t.bwRank, `bandwidth Bollinger di persentil ${Math.round(t.bwRank * 100)} — volatilitas menyempit, siap breakout`) : vote('abstain', 0.4, `bandwidth persentil ${Math.round((t.bwRank ?? 0.5) * 100)} — belum ada squeeze`);
  // sentiment
  const s = ctx.sentiment;
  if (!s.available) votes.sentiment = vote('abstain', 0.2, 'sentimen berita tidak tersedia');
  else if (!ctx.asset.allowShort && s.score < -0.25) votes.sentiment = vote('no', Math.abs(s.score), `sentimen ${s.label} (${s.score.toFixed(2)}) — strategi long-only melawan arus berita`);
  else if (Math.abs(s.score) < 0.08) votes.sentiment = vote('abstain', 0.3, `sentimen netral (${s.score.toFixed(2)}, ${s.n} headline)`);
  else votes.sentiment = vote('yes', 0.3 + Math.abs(s.score) / 2, `sentimen ${s.label} (${s.score.toFixed(2)}) dari ${s.n} headline — tidak bertentangan dengan strategi`);
  // regime
  const cur = ctx.regime.regime, here = c.byRegime.stats[cur];
  if (c.byRegime.worst === cur && here.avgR < 0) votes.regime = vote('no', 0.8, `rezim sekarang (${REGIME_LABEL[cur]}) adalah rezim TERBURUK strategi ini (${here.avgR.toFixed(2)}R/trade)`);
  else if (here?.n >= 3 && here.avgR > 0) votes.regime = vote('yes', Math.min(1, 0.5 + here.avgR), `di rezim ${REGIME_LABEL[cur]} rata-rata ${here.avgR.toFixed(2)}R dari ${here.n} trade`);
  else if (here?.n >= 3) votes.regime = vote('no', Math.min(1, 0.4 - here.avgR), `di rezim ${REGIME_LABEL[cur]} rata-rata ${here.avgR.toFixed(2)}R dari ${here.n} trade — tidak ada edge`);
  else votes.regime = vote('abstain', 0.4, `bukti di rezim ${REGIME_LABEL[cur]} tipis (${here?.n ?? 0} trade)`);
  // backtest & robustness
  votes.backtest = c.robustness >= 60 ? vote('yes', c.robustness / 100, `ketahanan ${c.robustness}/100 — OOS ${pct(c.oos.totalReturn)}, ${Math.round(c.jitter.profitable * 100)}% parameter tetangga tetap profit`)
    : c.robustness >= 40 ? vote('abstain', 0.5, `ketahanan ${c.robustness}/100 — sebagian lolos`) : vote('no', 1 - c.robustness / 100, `ketahanan ${c.robustness}/100 — kemungkinan overfit (OOS ${pct(c.oos.totalReturn)})`);
  // risk (veto)
  const rc = c.riskCheck;
  votes.risk = rc.pass ? vote('yes', 0.9, `semua ${rc.checks.length} cek risiko lolos, level ${rc.level}`) : vote('no', 1, `VETO: ${rc.checks.filter(x => !x.pass).map(x => `${x.name} (${x.detail})`).join('; ')}`);
  // ranking
  votes.ranking = c.rank <= 3 ? vote('yes', 1 - (c.rank - 1) * 0.2, `peringkat #${c.rank} untuk ${ctx.asset.short} (skor ${c.score})`) : vote('abstain', 0.3, `peringkat #${c.rank} (skor ${c.score})`);
  // execution
  const costShare = c.costShare;
  votes.execution = costShare < 0.35 ? vote('yes', 0.8 - costShare, `biaya ≈ ${Math.round(costShare * 100)}% dari rata-rata gerak trade; ${ctx.asset.venue}`)
    : vote('no', Math.min(1, costShare), `biaya terlalu besar (${Math.round(costShare * 100)}% dari gerak trade)`);

  let yes = 0, no = 0;
  for (const a of VOTERS) {
    const v = votes[a.id];
    if (v.vote === 'yes') yes += a.weight * v.conf;
    if (v.vote === 'no') no += a.weight * v.conf;
  }
  const consensus = yes + no ? yes / (yes + no) : 0;
  const yesCount = VOTERS.filter(a => votes[a.id].vote === 'yes').length;
  const vetoed = votes.risk.vote === 'no';
  return { votes, consensus, yesCount, vetoed, recommended: !vetoed && consensus >= 0.6 && yesCount >= 5 };
}

export function papersFor(family, papers = LIBRARY) {
  return papers.filter(p => extractInsights(p).some(i => i.families.includes(family)));
}

/** Plain-language "why this may work / when it fails" for the strategy card. */
export function explain(c, ctx) {
  const fam = FAMILIES[c.family], m = c.metrics;
  const papers = papersFor(c.family, ctx.papers).slice(0, 3);
  const best = c.byRegime.best, worst = c.byRegime.worst;
  const why = [
    fam.thesis,
    papers.length ? `Dasar riset: ${papers.map(p => `${p.authors} (${p.year}) — "${p.title}"`).join('; ')}.` : 'Belum ada makalah pendukung di perpustakaan.',
    best ? `Data: paling kuat di rezim ${REGIME_LABEL[best]} (${c.byRegime.stats[best].avgR.toFixed(2)}R/trade, ${c.byRegime.stats[best].n} trade).` : '',
    `Out-of-sample (${Math.round((1 - ctx.splitFrac) * 100)}% data terakhir yang tidak dilihat saat memilih parameter): return ${pct(c.oos.totalReturn)}, Sharpe ${c.oos.sharpe.toFixed(2)}.`,
  ].filter(Boolean);
  const risks = [
    worst ? `Lemah di rezim ${REGIME_LABEL[worst]} (${c.byRegime.stats[worst].avgR.toFixed(2)}R/trade).` : '',
    c.mc ? `Monte Carlo: 95% simulasi drawdown ≤ ${pct(c.mc.dd95)}; peluang rugi ${Math.round(c.mc.pLoss * 100)}%.` : '',
    `Dipilih dari ${ctx.candidates} kandidat — Sharpe in-sample terlalu optimistis (bias seleksi, lihat Bailey & López de Prado 2014).`,
    ctx.demo ? 'Mode Demo memakai data sintetis: angka ini menunjukkan cara kerja lab, bukan performa pasar nyata.' : '',
    !ctx.asset.allowShort ? `${ctx.asset.venue} spot: sinyal short dilewati (long only).` : '',
  ].filter(Boolean);
  return { why, risks, params: describeParams(c) };
}
