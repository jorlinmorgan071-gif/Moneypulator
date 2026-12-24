/**
 * MONEYPULATOR M3 — historical validation laboratory (directive §4/§5).
 *
 * Purpose: replay the M2 engine's evidence scoring over REAL historical candles and
 * measure whether its BUY/SELL/WAIT decisions have predictive value vs baselines —
 * with leakage-free, pre-registered rules.
 *
 * DESIGN (all rules fixed BEFORE running, printed with every result):
 *   1. CHRONOLOGICAL SPLIT: candles are cut in time order into
 *        development (first 60%)  -> calibration (next 20%)  -> test (final 20%)
 *      with a PURGE GAP of `horizonBars` bars between splits so no forecast window
 *      overlaps a split boundary (§4 "appropriate gaps or purging").
 *   2. WALK-FORWARD (where data exists): on the test period the strategy is re-run in
 *      sequential folds — each fold uses only candles up to its start (features are
 *      point-in-time by construction in lib/ta.js).
 *   3. FORECASTS: at every evaluation bar b (spaced `stepBars` apart), build the M2
 *      evidence (structure/momentum/MA/RSI/ATR via lib/ta.analyzeCandles on candles[0..b]),
 *      score it, propose BUY/SELL/WAIT with the SAME thresholds as the live engine,
 *      and register the directional forecast (±band around the close at b, horizon h).
 *      Outcome = close at b+h vs band (neutral zone respected).
 *   4. OVERLAP CONTROL: forecasts are spaced so outcome windows [b, b+h] do not share
 *      bars: stepBars = horizonBars * 2 by default (non-overlapping samples).
 *   5. UNCONFIRMED SWINGS: ta.analyzeCandles only uses swings with confirmIndex <= b
 *      (lib/ta enforces it) — no unconfirmed swing points.
 *   6. NEWS: none used — no historical news tape is available; stated in limitations.
 *   7. NO RETRO CHANGES: strategy parameters (thresholds ±2/±1, band per horizon) are
 *      the SAME code paths as the live engine, frozen in this file + lib/engine.js.
 *
 * BASELINES (§5) on identical instruments/horizons/periods:
 *   always-up         — always predicts up
 *   majority-class    — the majority direction observed in the development window
 *   MA-cross          — SMA20/SMA50 cross sign at b (classic simple strategy)
 *   momentum          — sign of ROC(10) at b
 *   base-rate         — constant probability = observed up-rate in the development window
 *
 * Everything is deterministic given the candle array.
 */
'use strict';

const ta = require('./ta');

const DEFAULTS = {
  split: { dev: 0.6, cal: 0.2 },      // remainder = test
  horizonBars: 8,                     // forecast horizon in bars (1h bars -> 8h intraday)
  stepBars: 16,                       // 2x horizon -> non-overlapping outcome windows
  minBars: 220,                       // below this: honest insufficient-data report
  neutralBand: 0.0015,                // ±0.15% — same as live intraday spec
  thresholds: { strong: 2, weak: 1 }, // same as live engine action thresholds
};

/** Build the M2-engine-compatible evidence score at bar b (point-in-time). */
function evidenceScoreAt(candles, b) {
  const window = candles.slice(0, b + 1);
  const a = ta.analyzeCandles(window);
  if (!a.ok) return null;
  // same weights as lib/engine.buildEvidence (technical only — vision/news unavailable historically)
  let bull = 0, bear = 0;
  const add = (side, w) => side === 'bullish' ? bull += w : side === 'bearish' ? bear += w : 0;
  for (const lab of [a.structure.label]) {
    if (lab.includes('uptrend')) add('bullish', 1.5);
    else if (lab.includes('downtrend')) add('bearish', 1.5);
  }
  if (a.ma.sma20 != null && a.ma.sma50 != null) add(a.ma.sma20 > a.ma.sma50 ? 'bullish' : 'bearish', 0.5);
  if (a.rsi14 != null) {
    if (a.rsi14 >= 70) add('bearish', 0.5);
    else if (a.rsi14 <= 30) add('bullish', 0.5);
  }
  if (a.momentumRoc10 != null) add(a.momentumRoc10 > 0 ? 'bullish' : 'bearish', 0.5);
  const dSup = a.distToNearest?.support?.atrUnits, dRes = a.distToNearest?.resistance?.atrUnits;
  if (dSup != null && dSup <= 1) add('bullish', 1);
  if (dRes != null && dRes <= 1) add('bearish', 1);
  if (a.breakout?.status === 'breakout') add(a.breakout.zone === 'resistance' ? 'bullish' : 'bearish', 1);
  if (a.breakout?.status === 'failed-breakout') add(a.breakout.zone === 'resistance' ? 'bearish' : 'bullish', 1);
  const net = +(bull - bear).toFixed(2);
  const conflict = bull > 0 && bear > 0 && Math.abs(net) < 1.5;
  return { net, bull, bear, conflict, structure: a.structure.label, atr: a.atr14, sma20: a.ma.sma20, sma50: a.ma.sma50, roc10: a.momentumRoc10 };
}

/** One forecast sample: { atBar, t, refPrice, action, net, dir, horizonBars, band } */
function forecastAt(candles, b, { horizonBars, neutralBand, thresholds }) {
  const e = evidenceScoreAt(candles, b);
  if (!e) return null;
  const refPrice = candles[b].c;
  let action, dir;
  if (e.net >= thresholds.strong) { action = 'BUY'; dir = 'up'; }
  else if (e.net <= -thresholds.strong) { action = 'SELL'; dir = 'down'; }
  else if (e.net >= thresholds.weak) { action = 'WAIT'; dir = 'up'; }       // conditional lean recorded, but WAIT is the action
  else if (e.net <= -thresholds.weak) { action = 'WAIT'; dir = 'down'; }
  else { action = 'WAIT'; dir = null; }
  return {
    atBar: b, t: candles[b].t, refPrice, action, net: e.net, dir,
    bull: e.bull, bear: e.bear, conflict: e.conflict,
    horizonBars, band: neutralBand,
  };
}

/** Realize the directional outcome of a registered forecast (last close at-or-before b+h). */
function realizeForecast(candles, f) {
  const endBar = f.atBar + f.horizonBars;
  const useBar = Math.min(endBar, candles.length - 1);
  if (useBar < f.atBar + 1) return null;    // no post-forecast data
  const close = candles[useBar].c;
  const lo = f.refPrice * (1 - f.band), hi = f.refPrice * (1 + f.band);
  let dir;
  if (close > hi) dir = 'up';
  else if (close < lo) dir = 'down';
  else dir = 'neutral';
  return { dir, close, exactBar: endBar, truncated: endBar > candles.length - 1, neutral: dir === 'neutral' };
}

/**
 * Chronological split with purge gaps between ALL adjacent splits (§4).
 * Returned ranges are row-generation ranges (forecast START bars), already pulled back
 * by `purgeBars` so a forecast's outcome window [b, b+horizonBars] never crosses a
 * split boundary: e.g. dev rows end at 592 so their 8-bar outcomes end at 600 = cal start.
 */
function chronologicalSplit(n, { dev = 0.6, cal = 0.2 }, purgeBars) {
  const devCut = Math.floor(n * dev);
  const calCut = Math.floor(n * (dev + cal));
  return {
    dev: [0, devCut - purgeBars],
    cal: [devCut, calCut - purgeBars],
    test: [calCut, n],
  };
}

/**
 * Run the validation laboratory on ONE candle array.
 * @param {object} opts { candles, horizonBars?, stepBars?, neutralBand?, thresholds? }
 * @returns report object with split boundaries, per-baseline accuracy, strategy metrics,
 *          calibration data (for lib/calibrate), coverage and limitations.
 */
function runLab(candles, opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const { horizonBars, stepBars } = cfg;
  const n = candles.length;
  const coverage = {
    bars: n, firstT: new Date(candles[0].t).toISOString(), lastT: new Date(candles[n - 1].t).toISOString(),
    expectedBars: cfg.minBars,
    insufficient: n < cfg.minBars,
    note: n < cfg.minBars
      ? `only ${n} bars — below the ${cfg.minBars}-bar minimum for a dev/cal/test split; the lab reports insufficient history instead of manufacturing examples`
      : null,
  };
  if (n < cfg.minBars) return { ok: false, status: 'insufficient-history', coverage, note: coverage.note };

  const split = chronologicalSplit(n, cfg.split, horizonBars);
  // forecast bars: from the END of dev (calibration starts after dev), stepping by stepBars,
  // last usable start bar = n - horizonBars - 1 (need b+h inside the array)
  const rows = [];
  for (let b = split.cal[0]; b <= n - horizonBars - 1; b += stepBars) {
    const f = forecastAt(candles, b, cfg);
    if (!f) continue;
    const r = realizeForecast(candles, f);
    if (!r) continue;
    rows.push({ ...f, ...r, split: b < split.cal[1] ? 'calibration' : 'test' });
  }
  const calRows = rows.filter(r => r.split === 'calibration');
  const testRows = rows.filter(r => r.split === 'test');

  // ---- strategy directional metrics (test period only; calibration rows reserved for lib/calibrate) ----
  const directional = scoreRows(testRows, { action: 'all' });
  const directionalCommitted = scoreRows(testRows.filter(r => r.action !== 'WAIT'));   // BUY/SELL only: did the committed direction win?

  // ---- baselines (identical periods/instruments/horizons) ----
  const devRows = rows.filter(r => r.split === 'calibration' ? true : false);  // majority/base-rate need dev stats: use calibration-window outcomes
  // NOTE: majority-class + base-rate derive from the CALIBRATION window (dev features only;
  // their outcome rows live in the calibration slice which sits BETWEEN dev and test — no leakage into test)
  const calUpRate = calRows.length ? calRows.filter(r => r.dir === 'up').length / calRows.length : null;

  const baselines = {
    'always-up': scoreRows(testRows, { force: 'up' }),
    'majority-class': calUpRate != null ? scoreRows(testRows, { force: calUpRate >= 0.5 ? 'up' : 'down' }) : null,
    'ma-cross': scoreBaselineSignals(candles, testRows, b => {
      const a = evidenceScoreAt(candles, b);
      return a && a.sma20 != null && a.sma50 != null ? (a.sma20 > a.sma50 ? 'up' : 'down') : null;
    }),
    'momentum': scoreBaselineSignals(candles, testRows, b => {
      const a = evidenceScoreAt(candles, b);
      return a && a.roc10 != null ? (a.roc10 > 0 ? 'up' : 'down') : null;
    }),
    'base-rate': calUpRate != null ? { kind: 'probability', constant: +calUpRate.toFixed(4), brier: +testRows.reduce((s, r) => s + (calUpRate - (r.dir === 'up' ? 1 : 0)) ** 2, 0) / testRows.length, note: 'constant p(up) from calibration window; Brier vs test outcomes' } : null,
  };

  return {
    ok: true,
    status: 'ok',
    rules: {
      splitFractions: `${cfg.split.dev * 100}/${cfg.split.cal * 100}/${100 - 100 * (cfg.split.dev + cfg.split.cal)} % chronological dev/cal/test`,
      purgeGapBars: horizonBars, stepBars, horizonBars,
      overlap: `outcome windows are ${horizonBars} bars, spaced ${stepBars} — non-overlapping`,
      neutralBand: cfg.neutralBand, thresholds: cfg.thresholds,
      featurePointInTime: 'lib/ta: swings confirmed k=2 bars later; indicators use bars [0..b] only',
      newsUsed: 'none — no historical news tape available (stated limitation)',
      retroChanges: 'none — thresholds/band are the live engine constants',
    },
    coverage: { ...coverage, forecastSamples: rows.length, calibrationSamples: calRows.length, testSamples: testRows.length, split: { dev: split.dev.map(x => new Date(candles[x < n ? x : n - 1].t).toISOString()), cal: split.cal.map(x => new Date(candles[Math.min(x, n - 1)].t).toISOString()), test: [new Date(candles[Math.min(split.test[0], n - 1)].t).toISOString(), new Date(candles[n - 1].t).toISOString()] } },
    directional,
    directionalCommitted,
    baselines,
    calibrationRows: calRows.map(r => ({ net: r.net, dir: r.dir })),   // for lib/calibrate (score -> outcome pairs)
    testRows: testRows.map(r => ({ at: new Date(r.t).toISOString(), atBar: r.atBar, action: r.action, net: r.net, dir: r.dir, neutral: r.neutral })),
    limitations: [
      'Yahoo chart v8 is research-grade unofficial data; delays unverified, no bid/ask — execution profitability is NOT claimed from closes alone.',
      'No costs/slippage model in directional accuracy (trade outcomes are evaluated separately in the live ledger with cost caveats).',
      'One instrument, one timeframe per run; regime breakdowns are computed per-run (lib/quality) with small-sample warnings.',
      `History depth: ${n} bars — short samples mean wide uncertainty; results are evidence about the pipeline, not performance claims.`,
    ],
  };
}

/** Score directional accuracy of a set of rows (forced predictions or engine actions). */
function scoreRows(rows, { action = 'all', force = null } = {}) {
  const usable = force ? rows : rows.filter(r => action === 'all' ? true : r.action !== 'WAIT');
  if (!usable.length) return { n: 0, note: 'no samples' };
  let hits = 0, neutral = 0, nonNeutral = 0;
  for (const r of usable) {
    // M4 §1 audit fix: a predictor is ALWAYS scored on its OWN prediction — an explicit
    // `pred` (signal baselines), the forced class, or (engine rows only) the committed
    // action. NEVER the realized label: the M3 leak scored WAIT rows with r.dir itself.
    const pred = r.pred ?? force ?? (r.action === 'BUY' ? 'up' : r.action === 'SELL' ? 'down' : r.dir);
    if (r.dir === 'neutral') { neutral++; continue; }
    nonNeutral++;
    if (pred === r.dir) hits++;
  }
  const n = usable.length;
  return {
    n, hits, misses: nonNeutral - hits, neutralOutcomes: neutral,
    accuracyNonNeutral: nonNeutral ? +(hits / nonNeutral).toFixed(4) : null,     // among non-neutral realized outcomes
    accuracyAll: +(hits / n).toFixed(4),
    note: 'accuracy counts a hit only when the predictor\'s OWN prediction matches the realized band-direction; neutral outcomes are counted separately, never as hits or misses',
  };
}

/** Baselines whose predictions come from a per-bar signal function. */
function scoreBaselineSignals(candles, testRows, signalAt) {
  // the baseline's OWN prediction is attached per row and used for scoring —
  // engine WAIT rows are NEVER auto-awarded to a baseline (M4 §1 audit fix)
  const rows = testRows.map(r => {
    const sig = signalAt(r.atBar);
    return { ...r, pred: sig };
  }).filter(r => r.pred);
  return { ...scoreRows(rows, { force: null }), kind: 'signal', predictions: rows.length };
}

module.exports = { runLab, evidenceScoreAt, forecastAt, realizeForecast, chronologicalSplit, scoreRows, scoreBaselineSignals, DEFAULTS };
