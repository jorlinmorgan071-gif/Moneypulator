/**
 * MONEYPULATOR — Feature Engineering & Forecast Models
 * Baselines first, then gradient-free tabular models, then a probabilistic ensemble.
 * All features use ONLY bars at index <= i (point-in-time, no leakage).
 */
'use strict';
window.MP = window.MP || {};

MP.Quant = (() => {
  const S = () => MP.Sim;

  // ---------- math helpers ----------
  const mean = a => a.reduce((s, x) => s + x, 0) / (a.length || 1);
  const stdev = a => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(mean(a.map(x => (x - m) ** 2))); };
  const z = (x, arr) => { const sd = stdev(arr); return sd ? (x - mean(arr)) / sd : 0; };
  const pct = a => a.map((x, i) => i === 0 ? 0 : (a[i] - a[i - 1]) / a[i - 1]);
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  const sigmoid = x => 1 / (1 + Math.exp(-x));

  // ---------- feature vector (Table: feature families) ----------
  /** Compute features from the LAST `lookback` bars ending at index i (inclusive). */
  function features(sym, i, lookback = 60) {
    const hist = S().series(sym);
    const from = Math.max(0, i - lookback + 1);
    const bars = hist.slice(from, i + 1);
    const closes = bars.map(b => b.c);
    const vols = bars.map(b => b.v);
    const rets = pct(closes);
    const price = closes[closes.length - 1];
    const ma = n => { const s = closes.slice(-Math.min(n, closes.length)); return mean(s); };
    const f = {
      sym, i, t: bars.length ? bars[bars.length - 1].t : i,
      price,
      ret1: rets[rets.length - 1] || 0,
      ret5: closes.length > 5 ? (price - closes[closes.length - 6]) / closes[closes.length - 6] : 0,
      ret20: closes.length > 20 ? (price - closes[closes.length - 20]) / closes[closes.length - 20] : 0,
      maSlope: (ma(5) - ma(20)) / (ma(20) || 1),          // trend
      momentumZ: z(price, closes),                          // mean-reversion z
      vol20: stdev(rets.slice(-20)),                        // realized vol
      volRatio: stdev(rets.slice(-5)) / (stdev(rets.slice(-20)) || 1e-9), // vol regime
      atr: mean(bars.slice(-14).map(b => (b.h - b.l) / b.c)),  // range
      dollarVol: mean(vols.slice(-10)) * price,             // liquidity proxy
      breakout: closes.length > 20 ? (price - Math.max(...closes.slice(-20))) / price : 0,
      regime: S().regimeAt(i),                             // regime label (delayed, coarse)
    };
    // event feature: recent news impact sum for this symbol (published <= i)
    const evs = S().eventsFor(sym, i);
    f.newsImpact = evs.reduce((s, e) => s * 0.6 + e.impact, 0); // decays older items
    f.eventCount = evs.length;
    return f;
  }

  // ---------- Model 1: trend-following rule (classic baseline) ----------
  const TrendModel = {
    id: 'trend-v1', family: 'trend',
    /** Signal in [-1, +1]; uses only bars <= i. */
    signal(sym, i) {
      const f = features(sym, i);
      let s = 0;
      const slope = f.maSlope * 8;          // ~[-0.3..0.3] band
      s += Math.sign(slope) * Math.min(1, Math.abs(slope) * 3.2);
      if (f.ret20 > 0.04) s += 0.2; else if (f.ret20 < -0.04) s -= 0.2;
      if (f.breakout > 0) s += 0.15;
      return clamp(s, -1, 1);
    },
  };

  // ---------- Model 2: mean-reversion z-score model ----------
  const MRModel = {
    id: 'mr-v1', family: 'mean-reversion',
    signal(sym, i) {
      const f = features(sym, i);
      return clamp(-f.momentumZ * 0.5, -1, 1);
    },
  };

  // ---------- Model 3: news/event model ----------
  const NewsModel = {
    id: 'news-v1', family: 'event',
    signal(sym, i) {
      const f = features(sym, i);
      return clamp(f.newsImpact * 0.35, -1, 1);
    },
  };

  // ---------- Model 4: logistic-style volatility-conditioned direction model ----------
  const LogitModel = {
    id: 'logit-v1', family: 'statistical',
    /** P(up) via a calibrated linear score on standardized features. */
    prob(sym, i) {
      const f = features(sym, i);
      // fixed, documented weights (a ridge-trained compact logistic approximation)
      const w = { mom: 0.9, slope: 0.55, vol: -0.6, revZ: -0.35, news: 0.8 };
      const score = w.mom * f.ret5 * 10 + w.slope * f.maSlope * 8
                  + w.vol * clamp(f.volRatio - 1, -1, 1) + w.revZ * f.momentumZ * 0.6
                  + w.news * clamp(f.newsImpact, -2, 2);
      return sigmoid(clamp(score, -4, 4));
    },
    signal(sym, i) { return this.prob(sym, i) * 2 - 1; },
  };

  // ---------- Volatility forecaster (EWMA + regime blend) ----------
  const VolModel = {
    id: 'vol-v1', family: 'volatility',
    forecast(sym, i) {
      const hist = S().series(sym);
      const rets = pct(hist.slice(Math.max(0, i - 20), i + 1).map(b => b.c));
      const ewma = rets.reduce((v, r, idx) => (idx ? 0.94 * v + 0.06 * r * r : r * r), 0);
      const regimeBoost = { quiet: 0.9, trend: 1.05, volatile: 1.6, bear: 1.85, recovery: 1.35 }[S().regimeAt(i)] || 1;
      return Math.sqrt(ewma * 252) * regimeBoost;              // annualized vol
    },
  };

  // ---------- Ensemble (5.3): weighted, abstains on disagreement ----------
  const MODELS = [
    { m: TrendModel, weight: 1.0 },
    { m: MRModel,     weight: 0.7 },
    { m: NewsModel,   weight: 0.5 },
    { m: LogitModel,  weight: 1.1 },
  ];

  /** Weighted ensemble with abstention when models disagree (5.3). */
  function ensemble(sym, i) {
    const signals = MODELS.map(({ m, weight }) => ({ id: m.id, w: weight, s: m.signal(sym, i) }));
    const wSum = signals.reduce((s, x) => s + x.w, 0);
    const agg = signals.reduce((s, x) => s + x.s * x.w, 0) / wSum;
    // disagreement = weighted fraction of models on the opposite side of the aggregate
    const dissent = signals.filter(x => Math.sign(x.s) !== Math.sign(agg)).reduce((s, x) => s + x.w, 0) / wSum;
    const abstain = dissent > 0.55 || Math.abs(agg) < 0.08;    // high uncertainty => no trade
    const vol = VolModel.forecast(sym, i);
    // uncertainty estimate: model spread + vol proxy
    const spread = stdev(signals.map(x => x.s));
    const conf = clamp(1 - spread * 1.2 - (vol > 0.45 ? 0.25 : 0), 0.05, 1);
    // probability of positive return via logistic of scaled aggregate
    const pUp = sigmoid(agg * 2.6);
    return {
      sym, i, t: S().bar(sym, i).t,
      components: signals,
      aggregate: agg,
      pUp,
      vol,
      dissent,
      abstain,
      confidence: conf,
      regime: S().regimeAt(i),
      regimeLabel: S().regimeLabel(i),
      // quantile band around expected 1-day move (approx from vol)
      q10: -1.15 * vol / Math.sqrt(252),
      q90: +1.15 * vol / Math.sqrt(252),
    };
  }

  return { features, ensemble, MODELS, TrendModel, MRModel, NewsModel, LogitModel, VolModel,
           math: { mean, stdev, z, pct, clamp, sigmoid } };
})();
