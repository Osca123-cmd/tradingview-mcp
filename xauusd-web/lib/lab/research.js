/**
 * Research-paper agent: a small library of published work on trend, momentum, reversal, regimes, sentiment,
 * gold and crypto, plus a rule-based extractor that turns a paper's summary into "insights" the strategy
 * generator uses as priors. Papers the user adds go through the same extractor.
 *
 * The summaries are short paraphrases of each paper's headline finding — read the paper before relying on it.
 */

export const LIBRARY = [
  {
    id: 'moskowitz2012', title: 'Time Series Momentum', authors: 'Moskowitz, Ooi & Pedersen', year: 2012,
    venue: 'Journal of Financial Economics 104(2)', assets: ['multi', 'gold'],
    summary: 'Across equity index, currency, commodity and bond futures, an instrument\'s own past 12-month return predicts its future return. The time series momentum persists for about a year and partially reverses afterwards. A diversified trend strategy performed well in extreme markets.',
  },
  {
    id: 'hurst2017', title: 'A Century of Evidence on Trend-Following Investing', authors: 'Hurst, Ooi & Pedersen', year: 2017,
    venue: 'Journal of Portfolio Management 44(1)', assets: ['multi'],
    summary: 'Trend-following returns were positive in every decade since 1880 across many asset classes, with low correlation to traditional assets and strong performance during most major crisis periods. Trend strategies need diversification and risk control.',
  },
  {
    id: 'brock1992', title: 'Simple Technical Trading Rules and the Stochastic Properties of Stock Returns', authors: 'Brock, Lakonishok & LeBaron', year: 1992,
    venue: 'Journal of Finance 47(5)', assets: ['equity'],
    summary: 'Moving-average crossover and trading-range breakout rules on the Dow Jones index (1897–1986) produced returns that common null models such as a random walk could not explain. Buy signals were followed by higher returns and lower volatility than sell signals.',
  },
  {
    id: 'lo2000', title: 'Foundations of Technical Analysis: Computational Algorithms, Statistical Inference, and Empirical Implementation', authors: 'Lo, Mamaysky & Wang', year: 2000,
    venue: 'Journal of Finance 55(4)', assets: ['equity'],
    summary: 'Using kernel regression to detect chart patterns, several technical patterns provide incremental information about the distribution of future returns, although they are not necessarily profitable after costs.',
  },
  {
    id: 'jegadeesh1990', title: 'Evidence of Predictable Behavior of Security Returns', authors: 'Jegadeesh', year: 1990,
    venue: 'Journal of Finance 45(3)', assets: ['equity'],
    summary: 'Monthly stock returns show significant negative first-order serial correlation: short-term losers tend to rebound and winners tend to reverse, a short-term reversal effect that supports mean reversion at short horizons.',
  },
  {
    id: 'baur2010', title: 'Is Gold a Hedge or a Safe Haven? An Analysis of Stocks, Bonds and Gold', authors: 'Baur & Lucey', year: 2010,
    venue: 'Financial Review 45(2)', assets: ['gold'],
    summary: 'Gold is a hedge against stocks on average and a safe haven during extreme stock market falls, but the safe haven property is short-lived, lasting roughly 15 trading days after the shock. Volatility shocks and stress regimes change gold\'s behaviour.',
  },
  {
    id: 'liu2021', title: 'Risks and Returns of Cryptocurrency', authors: 'Liu & Tsyvinski', year: 2021,
    venue: 'Review of Financial Studies 34(6)', assets: ['crypto'],
    summary: 'Cryptocurrency returns have little exposure to stock, currency or commodity factors. They are predicted by crypto-specific factors: strong time series momentum and investor attention measured by search and social media activity.',
  },
  {
    id: 'liu2022', title: 'Common Risk Factors in Cryptocurrency', authors: 'Liu, Tsyvinski & Wu', year: 2022,
    venue: 'Journal of Finance 77(2)', assets: ['crypto'],
    summary: 'Three factors — cryptocurrency market, size and momentum — capture the cross-section of expected cryptocurrency returns. Momentum returns are significant, consistent with a trend effect in crypto.',
  },
  {
    id: 'hamilton1989', title: 'A New Approach to the Economic Analysis of Nonstationary Time Series and the Business Cycle', authors: 'Hamilton', year: 1989,
    venue: 'Econometrica 57(2)', assets: ['multi'],
    summary: 'Introduces the Markov regime-switching model: a series alternates between discrete regimes with different means and volatility, and the regime can be inferred from the data. Strategies should adapt to the current regime.',
  },
  {
    id: 'ang2002', title: 'International Asset Allocation with Regime Shifts', authors: 'Ang & Bekaert', year: 2002,
    venue: 'Review of Financial Studies 15(4)', assets: ['multi'],
    summary: 'Equity returns show a high-volatility, high-correlation bear regime and a calm regime. Accounting for regime switching changes optimal allocation; in the volatile regime risk should be reduced.',
  },
  {
    id: 'tetlock2007', title: 'Giving Content to Investor Sentiment: The Role of Media in the Stock Market', authors: 'Tetlock', year: 2007,
    venue: 'Journal of Finance 62(3)', assets: ['equity'],
    summary: 'High media pessimism in a daily news column predicts downward pressure on market prices followed by a reversion to fundamentals; unusually high or low pessimism predicts high trading volume. News sentiment carries short-lived information.',
  },
  {
    id: 'bailey2014', title: 'Pseudo-Mathematics and Financial Charlatanism: The Effects of Backtest Overfitting on Out-of-Sample Performance', authors: 'Bailey, Borwein, López de Prado & Zhu', year: 2014,
    venue: 'Notices of the AMS 61(5)', assets: ['multi'],
    summary: 'Testing many strategy configurations on the same data makes a high in-sample Sharpe ratio easy to find by chance; such overfit backtests tend to fail out-of-sample. Always hold out data and count the trials.',
  },
  {
    id: 'baileylp2014', title: 'The Deflated Sharpe Ratio: Correcting for Selection Bias, Backtest Overfitting and Non-Normality', authors: 'Bailey & López de Prado', year: 2014,
    venue: 'Journal of Portfolio Management 40(5)', assets: ['multi'],
    summary: 'The Sharpe ratio of the best of many backtests must be deflated for the number of trials and for non-normal returns (skew, fat tails) before it is evidence of skill.',
  },
  {
    id: 'wilder1978', title: 'New Concepts in Technical Trading Systems', authors: 'Wilder', year: 1978,
    venue: 'Buku (Trend Research)', assets: ['multi'], kind: 'book',
    summary: 'Defines the RSI, the Average True Range (ATR) and the directional movement index (ADX). ATR measures volatility for stop placement; ADX measures trend strength; RSI flags overbought and oversold conditions.',
  },
  {
    id: 'bollinger2001', title: 'Bollinger on Bollinger Bands', authors: 'Bollinger', year: 2001,
    venue: 'Buku (McGraw-Hill)', assets: ['multi'], kind: 'book',
    summary: 'Bands set two standard deviations around a moving average adapt to volatility. A squeeze — unusually narrow bandwidth — often precedes a volatility expansion and breakout.',
  },
];

/** Keyword rules → insight. `family` links the insight to strategy families (research map edges). */
const RULES = [
  { id: 'trend', re: /trend[- ]following|trend strateg|moving[- ]average|crossover/i, text: 'Aturan trend-following / crossover MA punya bukti historis', families: ['ema_cross', 'macd_trend', 'donchian'] },
  { id: 'momentum', re: /momentum/i, text: 'Momentum deret waktu: return masa lalu memprediksi return berikutnya', families: ['tsmom', 'macd_trend', 'ema_cross'] },
  { id: 'breakout', re: /breakout|trading-range/i, text: 'Breakout dari range harga memberi sinyal', families: ['donchian', 'bb_squeeze'] },
  { id: 'reversal', re: /reversal|revert|rebound|negative .*serial correlation|mean reversion/i, text: 'Reversal jangka pendek: gerak ekstrem cenderung berbalik', families: ['rsi_mr'] },
  { id: 'volatility', re: /squeeze|volatility expansion|bandwidth/i, text: 'Kontraksi volatilitas mendahului ekspansi', families: ['bb_squeeze'] },
  { id: 'regime', re: /regime/i, text: 'Perilaku pasar berubah per rezim — strategi harus difilter rezim', families: ['*regime'] },
  { id: 'riskoff', re: /reduce[d]? risk|risk should be reduced|risk control|high-volatility/i, text: 'Kurangi risiko di rezim volatil', families: ['*risk'] },
  { id: 'overfit', re: /overfit|selection bias|deflated|hold out/i, text: 'Waspadai overfitting: wajib uji out-of-sample & hitung jumlah percobaan', families: ['*robust'] },
  { id: 'sentiment', re: /sentiment|media|attention|social media|news/i, text: 'Sentimen berita / atensi investor mengandung informasi jangka pendek', families: ['*sentiment'] },
  { id: 'safehaven', re: /safe haven|hedge against/i, text: 'Emas safe haven saat saham jatuh tajam (efek singkat)', families: ['*gold'] },
  { id: 'atr', re: /average true range|\bATR\b|stop placement/i, text: 'ATR untuk menempatkan stop-loss sesuai volatilitas', families: ['*risk'] },
];

export function extractInsights(paper) {
  const text = `${paper.title}. ${paper.summary}`;
  return RULES.filter(r => r.re.test(text)).map(r => ({ id: r.id, text: r.text, families: r.families }));
}

/**
 * Research map: papers → insights → strategy families, plus per-family support scores (how many papers
 * back it, weighted by asset relevance) that the generator uses as priors.
 */
export function buildResearchMap(papers = LIBRARY, assetId = null) {
  const nodes = [], edges = [], support = {};
  const insightSeen = new Map();
  const assetTag = assetId === 'BTCUSDT' ? 'crypto' : assetId === 'XAUUSD' ? 'gold' : null;
  for (const p of papers) {
    nodes.push({ id: `p:${p.id}`, kind: 'paper', label: `${p.authors.split(/[ ,&]/)[0]} ${p.year}`, title: p.title, venue: p.venue, assets: p.assets, user: !!p.user });
    const relevance = assetTag && p.assets.includes(assetTag) ? 1.5 : 1;
    for (const ins of extractInsights(p)) {
      if (!insightSeen.has(ins.id)) {
        insightSeen.set(ins.id, ins);
        nodes.push({ id: `i:${ins.id}`, kind: 'insight', label: ins.text });
      }
      edges.push({ from: `p:${p.id}`, to: `i:${ins.id}` });
      for (const f of ins.families) support[f] = (support[f] || 0) + relevance;
    }
  }
  for (const ins of insightSeen.values()) {
    for (const f of ins.families) {
      const id = f.startsWith('*') ? `c:${f.slice(1)}` : `f:${f}`;
      if (!nodes.some(n => n.id === id)) nodes.push({ id, kind: f.startsWith('*') ? 'control' : 'family', label: f.startsWith('*') ? CONTROL_LABEL[f.slice(1)] : f });
      if (!edges.some(e => e.from === `i:${ins.id}` && e.to === id)) edges.push({ from: `i:${ins.id}`, to: id });
    }
  }
  return { nodes, edges, support, insights: [...insightSeen.values()] };
}

const CONTROL_LABEL = { regime: 'Filter rezim', risk: 'Kontrol risiko (ATR, sizing)', robust: 'Uji OOS + jitter + Monte Carlo', sentiment: 'Gate sentimen', gold: 'Konteks emas' };

/** Validate a paper the user pastes in. */
export function sanitizePaper(p) {
  const s = (v, n) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
  const paper = {
    id: `u${Date.now().toString(36)}`, title: s(p.title, 200), authors: s(p.authors, 120) || 'Pengguna', year: Number(p.year) || new Date().getFullYear(),
    venue: s(p.venue, 120) || 'Ditambahkan pengguna', assets: ['multi'], summary: s(p.summary, 3000), user: true,
  };
  if (paper.title.length < 3 || paper.summary.length < 40) throw new Error('Isi judul dan ringkasan/abstrak (minimal 40 karakter)');
  if (/gold|xau|emas/i.test(paper.summary + paper.title)) paper.assets.push('gold');
  if (/crypto|bitcoin|btc/i.test(paper.summary + paper.title)) paper.assets.push('crypto');
  return paper;
}
