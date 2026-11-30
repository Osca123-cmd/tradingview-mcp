/**
 * Market regime: which "mode" the market is in decides the playbook.
 *   TREND_STRONG  — clean directional move: trade pullbacks with the trend only, let winners run (TP1 ≥ 2R)
 *   TREND         — trend with deeper pullbacks: with-trend at 1.5R+, counter-trend only as a short scalp
 *   RANGE         — sideways: buy the range low / sell the range high, target the middle and the other edge
 *   BREAKOUT      — fresh close outside the range: wait for the retest of the broken edge, target the measured move
 *   CHOP          — sideways without clean boundaries: stand aside (backtest: every playbook loses here)
 */

/** Kaufman efficiency ratio: 1 = straight line, 0 = pure chop. */
export function efficiencyRatio(closes, n = 20) {
  if (closes.length <= n) return null;
  const end = closes.length - 1;
  let path = 0;
  for (let i = end - n + 1; i <= end; i++) path += Math.abs(closes[i] - closes[i - 1]);
  return path ? Math.abs(closes[end] - closes[end - n]) / path : 0;
}

function median(arr) {
  const a = arr.filter(v => v != null).sort((x, y) => x - y);
  return a.length ? a[Math.floor(a.length / 2)] : null;
}

/**
 * @param h4,m30 per-TF analysis objects from engine.analyzeTF
 */
export function detectRegime(h4, m30, price) {
  const closes = h4.bars.map(b => b.close);
  const er = efficiencyRatio(closes, 20) ?? 0;
  const erM30 = efficiencyRatio(m30.bars.map(b => b.close), 24) ?? 0;
  const adxV = h4.adx ?? 0;
  const atrH4 = h4.atr;

  // EMA50 slope over 10 H4 bars, in ATRs
  const e50 = h4.ema50Series;
  const slope = e50 && e50.length > 11 && e50.at(-1) != null && e50.at(-11) != null ? (e50.at(-1) - e50.at(-11)) / atrH4 : 0;

  // Range box: H4 bars [-44, -4] (excluding the newest few so a breakout can be seen against it)
  const box = h4.bars.slice(-44, -4);
  const rHigh = Math.max(...box.map(b => b.high));
  const rLow = Math.min(...box.map(b => b.low));
  const height = rHigh - rLow;
  const tol = atrH4 * 0.35;
  const touchesHigh = box.filter(b => b.high >= rHigh - tol).length;
  const touchesLow = box.filter(b => b.low <= rLow + tol).length;

  // breakout = recent M30 closes beyond the box, holding
  const recent = m30.bars.slice(-8);
  const closesAbove = recent.filter(b => b.close > rHigh + atrH4 * 0.1).length;
  const closesBelow = recent.filter(b => b.close < rLow - atrH4 * 0.1).length;
  const lastClose = m30.bars.at(-1)?.close ?? price;

  const combo = h4.trend.score * 2 + m30.trend.score;
  let dir = combo >= 4 ? 'up' : combo <= -4 ? 'down' : null;
  const slopeDir = slope > 0.25 ? 'up' : slope < -0.25 ? 'down' : null;

  let type, why = [];
  const boxIsRange = height < atrH4 * 7 && touchesHigh >= 2 && touchesLow >= 2;

  if (boxIsRange && closesAbove >= 3 && lastClose > rHigh) {
    type = 'BREAKOUT'; dir = 'up';
    why.push(`${closesAbove} candle M30 close di atas range H4 ${rHigh.toFixed(2)}`);
  } else if (boxIsRange && closesBelow >= 3 && lastClose < rLow) {
    type = 'BREAKOUT'; dir = 'down';
    why.push(`${closesBelow} candle M30 close di bawah range H4 ${rLow.toFixed(2)}`);
  } else if (adxV >= 25 && er >= 0.3 && dir && slopeDir === dir) {
    type = 'TREND_STRONG';
    why.push(`ADX H4 ${adxV.toFixed(1)} ≥ 25`, `efisiensi gerak ${(er * 100).toFixed(0)}%`, `EMA50 H4 miring ${slope > 0 ? 'naik' : 'turun'}`);
  } else if (dir && (adxV >= 18 || er >= 0.2 || slopeDir === dir)) {
    type = 'TREND';
    why.push(`struktur H4/M30 ${dir === 'up' ? 'naik' : 'turun'}`, `ADX H4 ${adxV.toFixed(1)}`, `efisiensi ${(er * 100).toFixed(0)}%`);
  } else if (!boxIsRange) {
    type = 'CHOP';
    dir = null;
    why.push(`ADX H4 ${adxV.toFixed(1)}`, `efisiensi gerak ${(er * 100).toFixed(0)}% (choppy)`, `tidak ada range yang jelas (${(height / atrH4).toFixed(1)}× ATR, sentuhan atas ${touchesHigh} / bawah ${touchesLow})`);
  } else {
    type = 'RANGE';
    dir = null;
    why.push(`ADX H4 ${adxV.toFixed(1)}`, `efisiensi gerak ${(er * 100).toFixed(0)}% (choppy)`, `range ${rLow.toFixed(2)}–${rHigh.toFixed(2)}`);
  }

  // volatility vs its own recent normal (M30)
  const atrSeries = m30.atrSeries || [];
  const atrNow = atrSeries.at(-1);
  const atrMed = median(atrSeries.slice(-200));
  const volRatio = atrNow && atrMed ? atrNow / atrMed : 1;
  const volatility = volRatio > 1.4 ? 'TINGGI' : volRatio < 0.7 ? 'RENDAH' : 'NORMAL';

  const labels = {
    TREND_STRONG: dir === 'up' ? 'UPTREND KUAT' : 'DOWNTREND KUAT',
    TREND: dir === 'up' ? 'UPTREND' : 'DOWNTREND',
    RANGE: 'SIDEWAYS / RANGE',
    CHOP: 'SIDEWAYS CHOPPY',
    BREAKOUT: dir === 'up' ? 'BREAKOUT NAIK' : 'BREAKOUT TURUN',
  };

  return {
    type, dir, label: labels[type], why,
    adx: adxV, er, erM30, slope,
    range: { high: rHigh, low: rLow, mid: (rHigh + rLow) / 2, height, touchesHigh, touchesLow, from: box[0]?.time },
    volatility, volRatio,
  };
}

/** The playbook for each regime: how plans are built, targeted and managed. */
export function playbook(regime) {
  switch (regime.type) {
    case 'TREND_STRONG':
      return {
        name: 'Trend-following (pullback)',
        summary: 'Ikuti trend saja. Entry di pullback ke zona demand/supply searah trend, biarkan profit berjalan.',
        tp1Min: 2.0, counter: 'avoid',
        manage: [
          'Ambil 50% di TP1 (≥ 1:2), geser SL ke break-even.',
          'Sisa posisi di-trail di bawah/atas swing M30 terakhir menuju TP2/TP3.',
          'Jangan counter-trend: pullback di trend kuat sering cuma jeda.',
        ],
      };
    case 'TREND':
      return {
        name: 'Trend + pullback dalam',
        summary: 'Utamakan searah trend dari zona yang dalam (discount/premium). Counter-trend hanya scalp cepat.',
        tp1Min: 1.5, counter: 'scalp',
        manage: [
          'Ambil 50% di TP1 (≥ 1:1.5), SL ke break-even.',
          'TP2 di struktur berikutnya; tutup sisa kalau muncul CHoCH M30 melawan posisi.',
          'Counter-trend: lot kecil, keluar penuh di TP1.',
        ],
      };
    case 'BREAKOUT':
      return {
        name: 'Breakout + retest',
        summary: 'Jangan kejar candle breakout. Tunggu retest ke level yang ditembus, target = tinggi range (measured move).',
        tp1Min: 1.5, counter: 'avoid',
        manage: [
          'Entry di retest level breakout; batal kalau candle M30 close kembali ke dalam range (fakeout).',
          'Ambil 50% di TP1, SL ke break-even; sisa ke measured move.',
          'Fakeout = sinyal kuat ke arah sebaliknya, siapkan setup lawan.',
        ],
      };
    case 'CHOP':
      return {
        name: 'Stand aside (tunggu)',
        summary: 'Sideways tanpa batas jelas — jangan entry. Tunggu range terbentuk (batas disentuh ≥ 2x) atau breakout dengan displacement.',
        tp1Min: 2.0, counter: 'both', noTrade: true,
        manage: [
          'Tidak ada setup: market choppy, zona gampang tembus bolak-balik.',
          'Kalau tetap mau entry: hanya di zona H4 dengan konfirmasi M5 kuat, lot minimum, TP ≥ 1:2.',
          'Tunggu sampai kondisi berubah jadi RANGE, TREND, atau BREAKOUT.',
        ],
      };
    default:
      return {
        name: 'Range trading (mean reversion)',
        summary: 'Beli di batas bawah, jual di batas atas. Target tengah range lalu sisi seberang. Hindari entry di tengah range.',
        tp1Min: 1.5, counter: 'both',
        manage: [
          'Paling bagus setelah sweep batas range lalu candle close kembali ke dalam.',
          'Ambil sebagian di tengah range (EQ), sisa di batas seberang.',
          'Keluar kalau candle H4/M30 close tegas di luar range — rezim berubah jadi breakout.',
        ],
      };
  }
}
