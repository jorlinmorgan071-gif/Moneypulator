/**
 * MONEYPULATOR M4 — strategy research lab (directive §2/§3/§4/§6).
 *
 * PREDECLARED CANDIDATES — rules documented BEFORE evaluation, frozen in this file:
 *
 *   V1  "m2-engine-v1"   the existing M2 strategy, FROZEN as version 1: net evidence
 *                         score from lib/ta features (structure, MA, RSI, momentum,
 *                         S/R proximity, breakout), commit BUY/SELL at |net| >= 2, WAIT
 *                         otherwise. Exactly the live-engine weights — never retuned.
 *   V2  "ma-cross"       SMA20 > SMA50 -> long; SMA20 < SMA50 -> flat/short (baseline class)
 *   V3  "momentum"       ROC10 > 0 -> long; else flat (baseline class)
 *   V4  "trend-vol"      MA-cross AND ATR% above its 60-bar median -> take the signal;
 *                         below median vol -> stand aside (volatility filter)
 *   A1..A5 "m2-minus-X"  V1 ablations: remove ONE evidence group at a time
 *                         (structure / MA / rsi-extreme / zones+breakout / momentum)
 *                         to measure which groups help or hurt.
 *
 * EXECUTION MODEL (§4, predeclared):
 *   - Signal at bar b (features from [0..b] only — no look-ahead).
 *   - ENTRY at the OPEN of bar b+1 (the first price observable after the signal;
 *     never the close of b, which is not actionable before it prints).
 *   - EXIT: time-boxed at the close of bar b+1+H (H = 8 bars); direction is
 *     long/short, no stop/target invention for candidates that do not define them.
 *   - COST SCENARIOS (documented, clearly labelled — not claims of executable profit):
 *       gross       : zero costs
 *       retail      : 1.0 pip round-trip + 0.5 pip slippage (typical retail FX spread)
 *       pessimistic : 2.0 pips round-trip + 1.0 pip slippage
 *   - Position sizing: 1 unit notional per trade; returns are per-trade P&L in %
 *     of entry price. Max drawdown computed on the cumulative per-trade return series.
 *   - Same-candle stop/target ambiguity: not applicable to these candidates (no
 *     stop/target); the live-ledger ambiguity rule stays in lib/outcomes.js.
 *
 * VALIDATION DESIGN (§3):
 *   - The M3 test window (EUR/USD 1h, bars 9880..end) was INSPECTED in M3 — treated
 *     as previously-viewed. M4 splits: dev = M3 dev+cal (bars 0..9872, purge 8) for
 *     any threshold fitting; VALIDATION = the M3 test window (reported, but labelled
 *     "previously viewed"); genuinely untouched data = OTHER SYMBOLS (GBPUSD, JPY),
 *     evaluated once at the end and clearly labelled as such.
 *   - All thresholds here are FIXED CONSTANTS (no fitting at all) — recorded per run.
 *   - Walk-forward: features are point-in-time by construction; the row grid steps
 *     by 2H bars so outcome windows never overlap.
 */
'use strict';

const ta = require('./ta');
const { evidenceScoreAt } = require('./validation-lab');

// -------------------------------------------------------------- candidate definitions
const HORIZON = 8;         // holding period in bars (1h bars -> 8h)
const STEP = 16;           // non-overlapping outcome windows
const BAND = 0.0015;       // neutral band (M3 constant, unchanged)

/** Evidence groups for the V1 ablations — each removes one group from the score. */
const GROUPS = ['structure', 'ma', 'rsi-extreme', 'zones-breakout', 'momentum'];

/** V1 frozen evidence score with an optional group removed (ablation). */
function engineScoreAt(candles, b, removeGroup = null) {
  const window = candles.slice(0, b + 1);
  const a = ta.analyzeCandles(window);
  if (!a.ok) return null;
  let bull = 0, bear = 0;
  const add = (side, w) => { if (side === 'bullish') bull += w; else if (side === 'bearish') bear += w; };
  if (removeGroup !== 'structure') {
    if (a.structure.label.includes('uptrend')) add('bullish', 1.5);
    else if (a.structure.label.includes('downtrend')) add('bearish', 1.5);
  }
  if (removeGroup !== 'ma') {
    if (a.ma.sma20 != null && a.ma.sma50 != null) add(a.ma.sma20 > a.ma.sma50 ? 'bullish' : 'bearish', 0.5);
  }
  if (removeGroup !== 'rsi-extreme') {
    if (a.rsi14 != null) {
      if (a.rsi14 >= 70) add('bearish', 0.5);
      else if (a.rsi14 <= 30) add('bullish', 0.5);
    }
  }
  if (removeGroup !== 'zones-breakout') {
    const dSup = a.distToNearest?.support?.atrUnits, dRes = a.distToNearest?.resistance?.atrUnits;
    if (dSup != null && dSup <= 1) add('bullish', 1);
    if (dRes != null && dRes <= 1) add('bearish', 1);
    if (a.breakout?.status === 'breakout') add(a.breakout.zone === 'resistance' ? 'bullish' : 'bearish', 1);
    if (a.breakout?.status === 'failed-breakout') add(a.breakout.zone === 'resistance' ? 'bearish' : 'bullish', 1);
  }
  if (removeGroup !== 'momentum') {
    if (a.momentumRoc10 != null) add(a.momentumRoc10 > 0 ? 'bullish' : 'bearish', 0.5);
  }
  return {
    net: +(bull - bear).toFixed(2), atrPct: a.atrPct, sma20: a.ma.sma20, sma50: a.ma.sma50, roc10: a.momentumRoc10,
    regime: a.regime.label,
  };
}

/** Each candidate returns { dir: 'long'|'short'|null, why } at bar b — point-in-time. */
const CANDIDATES = {
  'm2-engine-v1': {
    label: 'V1 — existing M2 strategy, FROZEN (commit |net| >= 2)',
    ablation: null,
    signalAt: (candles, b) => {
      const e = engineScoreAt(candles, b);
      if (!e) return null;
      if (e.net >= 2) return { dir: 'long', why: `net evidence ${e.net}` };
      if (e.net <= -2) return { dir: 'short', why: `net evidence ${e.net}` };
      return { dir: null, why: `WAIT (net ${e.net})` };
    },
  },
  'ma-cross': {
    label: 'V2 — MA crossover (SMA20 vs SMA50)',
    ablation: null,
    signalAt: (candles, b) => {
      const e = engineScoreAt(candles, b);
      if (!e || e.sma20 == null || e.sma50 == null) return null;
      return e.sma20 > e.sma50 ? { dir: 'long', why: 'SMA20>SMA50' } : { dir: 'short', why: 'SMA20<SMA50' };
    },
  },
  'momentum': {
    label: 'V3 — momentum (ROC10 sign)',
    ablation: null,
    signalAt: (candles, b) => {
      const e = engineScoreAt(candles, b);
      if (!e || e.roc10 == null) return null;
      return e.roc10 > 0 ? { dir: 'long', why: 'ROC10>0' } : { dir: 'short', why: 'ROC10<0' };
    },
  },
  'trend-vol': {
    label: 'V4 — MA cross WITH volatility filter (ATR% > 60-bar median)',
    ablation: null,
    signalAt: (candles, b) => {
      const e = engineScoreAt(candles, b);
      if (!e || e.sma20 == null || e.sma50 == null) return null;
      // ATR% median over the 60 bars BEFORE b (point-in-time filter)
      const win = candles.slice(Math.max(0, b - 59), b + 1);
      const atrs = [];
      for (let end = 20; end <= win.length; end += 5) {
        const a = ta.analyzeCandles(win.slice(0, end));
        if (a.ok && a.atrPct != null) atrs.push(a.atrPct);
      }
      if (atrs.length < 8 || e.atrPct == null) return { dir: null, why: 'vol filter unavailable — stand aside' };
      atrs.sort((x, y) => x - y);
      const med = atrs[Math.floor(atrs.length / 2)];
      if (e.atrPct <= med) return { dir: null, why: `low vol (ATR% ${e.atrPct.toFixed(3)} <= median ${med.toFixed(3)}) — stand aside` };
      return e.sma20 > e.sma50 ? { dir: 'long', why: `SMA20>SMA50, ATR% ${e.atrPct.toFixed(3)} > med ${med.toFixed(3)}` } : { dir: 'short', why: `SMA20<SMA50, ATR% ${e.atrPct.toFixed(3)} > med ${med.toFixed(3)}` };
    },
  },
};
// ablation candidates A1..A5: V1 with one group removed (commit threshold unchanged)
for (const g of GROUPS) {
  CANDIDATES[`m2-minus-${g}`] = {
    label: `A? — V1 without the ${g} evidence group`,
    ablation: g,
    signalAt: (candles, b) => {
      const e = engineScoreAt(candles, b, g);
      if (!e) return null;
      if (e.net >= 2) return { dir: 'long', why: `net ${e.net} (no ${g})` };
      if (e.net <= -2) return { dir: 'short', why: `net ${e.net} (no ${g})` };
      return { dir: null, why: `WAIT (net ${e.net}, no ${g})` };
    },
  };
}

// -------------------------------------------------------------- execution simulator
/** One simulated trade: next-bar-OPEN entry, time-boxed close-exit, cost scenarios. */
function simulateTrade(candles, b, dir, horizon = HORIZON) {
  const entryBar = b + 1;
  if (entryBar >= candles.length) return null;               // no next bar -> no trade
  const entry = candles[entryBar].o;                          // OPEN of b+1 (observable action price)
  const exitBar = Math.min(entryBar + horizon - 1, candles.length - 1);
  const exit = candles[exitBar].c;                            // close of the last held bar
  const raw = dir === 'long' ? exit / entry - 1 : -(exit / entry - 1);
  const truncated = exitBar === candles.length - 1 && entryBar + horizon - 1 > candles.length - 1;
  return {
    dir, entryBar, entry: +entry.toFixed(6), exitBar, exit: +exit.toFixed(6),
    grossPct: +(100 * raw).toFixed(4), truncated: !!truncated,
    at: new Date(candles[entryBar].t).toISOString(),
  };
}

const COST_SCENARIOS = [
  { key: 'gross', roundTripPips: 0, slippagePips: 0, note: 'zero costs — upper bound, NOT executable' },
  { key: 'retail', roundTripPips: 1.0, slippagePips: 0.5, note: '1.0 pip round-trip spread + 0.5 pip slippage — typical retail FX, ASSUMPTION not measurement' },
  { key: 'pessimistic', roundTripPips: 2.0, slippagePips: 1.0, note: '2.0 pips round-trip + 1.0 pip slippage — stress assumption' },
];

/** Apply a cost scenario to a trade's gross % (pip size for EURUSD-style 5-digit FX). */
function applyCosts(trade, scenario, pipSize = 0.0001) {
  const costPct = 100 * ((scenario.roundTripPips + scenario.slippagePips) * pipSize) / trade.entry;
  return +(trade.grossPct - costPct).toFixed(4);
}

/** Trading metrics for one candidate's trade list under one cost scenario. */
function tradeMetrics(trades, costPcts) {
  if (!trades.length) {
    return { trades: 0, netReturnPct: 0, avgWinPct: null, avgLossPct: null, expectancyPctPerTrade: null, profitFactor: null, maxDrawdownPct: 0, winRate: null, note: 'no trades taken — all metrics explicitly zero/null, never invented' };
  }
  const rets = costPcts;
  const n = trades.length;
  const wins = rets.filter(r => r > 0), losses = rets.filter(r => r <= 0);
  const sum = +rets.reduce((s, r) => s + r, 0).toFixed(4);
  const avgWin = wins.length ? +(wins.reduce((s, r) => s + r, 0) / wins.length).toFixed(4) : null;
  const avgLoss = losses.length ? +(losses.reduce((s, r) => s + r, 0) / losses.length).toFixed(4) : null;
  const expectancy = +(sum / n).toFixed(4);
  const grossProfit = wins.reduce((s, r) => s + r, 0);
  const grossLoss = -losses.reduce((s, r) => s + r, 0);
  const profitFactor = grossLoss > 0 ? +(grossProfit / grossLoss).toFixed(3) : grossProfit > 0 ? Infinity : null;
  // max drawdown on cumulative per-trade equity (equal 1-unit positions)
  let cum = 0, peak = 0, mdd = 0;
  for (const r of rets) { cum += r; if (cum > peak) peak = cum; mdd = Math.max(mdd, peak - cum); }
  return {
    trades: n, netReturnPct: sum, avgWinPct: avgWin, avgLossPct: avgLoss, expectancyPctPerTrade: expectancy,
    profitFactor: profitFactor === Infinity ? 'inf (no losing trades)' : profitFactor,
    maxDrawdownPct: +mdd.toFixed(4), winRate: +(wins.length / n).toFixed(4),
  };
}

/**
 * Evaluate ONE candidate over a row grid. Returns per-forecast rows + metrics per cost scenario.
 * @param {object} arg { candles, rows: [bar indices], candidate, realizedDirs: {bar: dir} }
 * The rows/labels come from the SHARED grid so every candidate is compared on the
 * exact same timestamps and eligible outcomes (matched samples).
 */
function evaluateCandidate({ candles, bars, candidate, key }) {
  const rows = [];
  const def = CANDIDATES[key];
  for (const b of bars) {
    const sig = def.signalAt(candles, b);
    const trade = sig && sig.dir ? simulateTrade(candles, b, sig.dir) : null;
    // realized label (same construction as the audit export: close at b+H vs band at close of b)
    const ref = candles[b].c, endBar = Math.min(b + HORIZON, candles.length - 1);
    const close = candles[endBar].c;
    const realizedDir = close > ref * (1 + BAND) ? 'up' : close < ref * (1 - BAND) ? 'down' : 'neutral';
    rows.push({
      atBar: b, at: new Date(candles[b].t).toISOString(),
      signal: sig ? sig.dir : null, why: sig ? sig.why : 'no data',
      realizedDir, trade: trade ? { dir: trade.dir, entry: trade.entry, exit: trade.exit, entryBar: trade.entryBar, exitBar: trade.exitBar, grossPct: trade.grossPct, truncated: trade.truncated } : null,
    });
  }
  const trades = rows.filter(r => r.trade);
  const scenarios = {};
  for (const sc of COST_SCENARIOS) {
    scenarios[sc.key] = {
      assumptions: sc.note,
      ...tradeMetrics(trades, trades.map(tr => applyCosts(tr.trade, sc, 0.0001))),
    };
  }
  // directional accuracy (committed only, own predictions — no leak possible: signal is the prediction)
  const committed = rows.filter(r => r.signal);
  let hits = 0, misses = 0, neutral = 0;
  for (const r of committed) {
    if (r.realizedDir === 'neutral') { neutral++; continue; }
    if ((r.signal === 'long' && r.realizedDir === 'up') || (r.signal === 'short' && r.realizedDir === 'down')) hits++; else misses++;
  }
  return {
    key, label: def.label, ablation: def.ablation || null,
    coverage: {
      bars: bars.length, signals: committed.length, abstained: rows.length - committed.length,
      abstentionRate: +((rows.length - committed.length) / rows.length).toFixed(4),
    },
    directional: { n: committed.length, hits, misses, neutral, accNonNeutral: hits + misses ? +(hits / (hits + misses)).toFixed(4) : null },
    scenarios,
    rows,
  };
}

/**
 * M4 PREDECLARED ACCEPTANCE GATES (directive §6 — defined BEFORE the final evaluation):
 * A candidate demonstrates a credible edge ONLY if ALL pass on the chosen evaluation window:
 *   G1 sample        : >= 40 committed forecasts (non-neutral outcomes among them >= 20)
 *   G2 net-positive  : net return > 0 under the RETAIL cost scenario
 *   G3 drawdown      : max drawdown < 10% of cumulative per-trade return magnitude
 *   G4 beat-baselines: directional acc beats always-up AND majority-class AND (net) beats
 *                      the buy-and-hold of the same window
 *   G5 stability     : positive expectancy in each time-third of the window
 *   G6 robust-cost   : still net-positive under the PESSIMISTIC cost scenario
 * If no candidate passes all gates: report "NO VALIDATED EDGE" — no forced winner,
 * no probability percentages (the M3 display gate stays closed independently).
 */
const GATES = {
  G1_MIN_COMMITTED: 40,
  G1_MIN_NON_NEUTRAL: 20,
  G3_MAX_DD: 10,
  G5_THIRDS: 3,
  gateDefinitions: 'G1 sample >= 40 committed & >= 20 non-neutral · G2 net>0 retail · G3 maxDD<10 · G4 beat always-up+majority+buy&hold (dir + net) · G5 positive expectancy each third · G6 net>0 pessimistic',
};

function evaluateGates(results) {
  const g = {};
  g.G1_sample = results.directional.n >= GATES.G1_MIN_COMMITTED && (results.directional.hits + results.directional.misses) >= GATES.G1_MIN_NON_NEUTRAL;
  g.G2_netPositive = (results.scenarios.retail.netReturnPct ?? -Infinity) > 0;
  g.G3_drawdown = (results.scenarios.retail.maxDrawdownPct ?? Infinity) < GATES.G3_MAX_DD;
  g.G4_beatsBaselines = results.beatsAlwaysUp === true && results.beatsMajority === true && results.beatsBuyHoldNet === true;
  g.G5_stability = results.thirdsExpectancy ? results.thirdsExpectancy.every(t => t != null && t > 0) : false;
  g.G6_robustCost = (results.scenarios.pessimistic.netReturnPct ?? -Infinity) > 0;
  g.passed = Object.entries(g).filter(([k, v]) => k !== 'passed').every(([, v]) => v === true);
  if (!g.passed) {
    g.failed = Object.entries(g).filter(([k, v]) => k !== 'passed' && v !== true).map(([k]) => k);
  }
  return g;
}

module.exports = { CANDIDATES, GROUPS, evaluateCandidate, simulateTrade, applyCosts, COST_SCENARIOS, HORIZON, STEP, BAND, engineScoreAt, GATES, evaluateGates };
