/**
 * MONEYPULATOR M3 — probability calibration (directive §6).
 *
 * The M2 evidence score (net in roughly [-6, +6]) is NOT a probability. This module
 * maps historical (score, outcome) pairs to calibrated P(up) — ONLY when out-of-sample
 * criteria pass.
 *
 * METHODS (§6):
 *   uncalibrated  — baseline: raw sigmoid-normalized score as pseudo-probability (labelled)
 *   sigmoid       — logistic regression on the score: p = sigmoid(a*score + b), fitted by
 *                   gradient descent on the CALIBRATION window only
 *   isotonic      — pool-adjacent-violators monotone mapping; ONLY when calibration sample
 *                   >= ISOTONIC_MIN (default 50); otherwise refused with a reason
 *
 * METRICS (per model + horizon, §6):
 *   Brier, log-loss, reliability bands (10 equal bands), observed frequency per band,
 *   sample counts per band, comparison vs the base-rate constant-probability baseline,
 *   and uncertainty/insufficient-sample warnings.
 *
 * OUT-OF-SAMPLE GATE (documented; gating display of calibrated percentages):
 *   A calibrated probability is only DISPLAYED when, evaluated on the TEST window:
 *     1. n_test >= 20, AND
 *     2. Brier_calibrated < Brier_baseRate (beats the constant base-rate), AND
 *     3. Brier_calibrated < Brier_uncalibrated (beats the uncalibrated baseline).
 *   Otherwise the UI keeps "uncalibrated evidence score" and states which gate failed.
 *   A lower Brier alone does not prove calibration — reliability bands are also reported.
 *
 * THE EVENT (pre-registered): P(close at horizon end is ABOVE the reference price) —
 * i.e. p(up). NOT the probability of a profitable trade.
 */
'use strict';

const ISOTONIC_MIN = 50;
const TEST_MIN = 20;
const GATE_MARGIN = 0.005;   // Brier must beat the comparators by at least 0.005 — a pass by noise-level margin (e.g. 0.0002) does NOT enable display

const sigmoid = x => 1 / (1 + Math.exp(-x));

/** Fit 1-D logistic (a*score+b) by plain gradient descent. Deterministic init a=0,b=0. */
function fitSigmoid(pairs, { epochs = 400, lr = 0.05, l2 = 1e-3 } = {}) {
  if (!pairs.length) return null;
  let a = 0, b = 0;
  for (let ep = 0; ep < epochs; ep++) {
    let ga = 0, gb = 0;
    for (const [s, y] of pairs) {
      const p = sigmoid(a * s + b);
      const e = p - y;
      ga += e * s; gb += e;
    }
    a -= lr * (ga / pairs.length + l2 * a);
    b -= lr * (gb / pairs.length + l2 * b);
  }
  return { a: +a.toFixed(6), b: +b.toFixed(6), n: pairs.length };
}

/** Pool-adjacent-violators isotonic regression on 1-D scores -> [0,1] probabilities. */
function fitIsotonic(pairs) {
  if (pairs.length < ISOTONIC_MIN) return { refused: true, reason: `isotonic requires >= ${ISOTONIC_MIN} samples; got ${pairs.length} — REFUSED (not silently downgraded)` };
  const sorted = pairs.slice().sort((x, y) => x[0] - y[0]);
  // PAV blocks
  const blocks = [];   // {sumY, n, avg, scoreLo, scoreHi}
  for (const [s, y] of sorted) {
    let blk = { sumY: y, n: 1 };
    blocks.push(blk);
    // merge backwards while ordering violated
    while (blocks.length > 1 && blocks[blocks.length - 2].sumY / blocks[blocks.length - 2].n > blocks[blocks.length - 1].sumY / blocks[blocks.length - 1].n) {
      const b2 = blocks.pop(), b1 = blocks.pop();
      blocks.push({ sumY: b1.sumY + b2.sumY, n: b1.n + b2.n });
    }
  }
  let i = 0;
  const mapping = [];
  for (const blk of blocks) {
    const scoreLo = sorted[i][0], scoreHi = sorted[i + blk.n - 1][0];
    mapping.push({ from: scoreLo, to: scoreHi, p: +(blk.sumY / blk.n).toFixed(4), n: blk.n });
    i += blk.n;
  }
  return { mapping, n: pairs.length };
}

/** Apply a fitted isotonic mapping to a score. */
function applyIsotonic(fit, score) {
  if (!fit || fit.refused || !fit.mapping) return null;
  for (const m of fit.mapping) {
    if (score >= m.from && score <= m.to) return m.p;
  }
  const edge = fit.mapping[0].p != null && score < fit.mapping[0].from ? fit.mapping[0].p : fit.mapping[fit.mapping.length - 1].p;
  return edge ?? null;
}

// ------------------------------------------------------------------ metrics
function brier(pairs, prob) {
  if (!pairs.length) return null;
  return +(pairs.reduce((s, [ , y], i) => s + (prob(pairs[i][0], i) - y) ** 2, 0) / pairs.length).toFixed(4);
}
function logLoss(pairs, prob) {
  if (!pairs.length) return null;
  let s = 0;
  for (let i = 0; i < pairs.length; i++) {
    const p = Math.min(1 - 1e-9, Math.max(1e-9, prob(pairs[i][0], i)));
    s += -(pairs[i][1] * Math.log(p) + (1 - pairs[i][1]) * Math.log(1 - p));
  }
  return +(s / pairs.length).toFixed(4);
}
/** Reliability: 10 equal probability bands with counts + observed frequency. */
function reliability(pairs, prob) {
  const BANDS = 10;
  const bands = Array.from({ length: BANDS }, (_, i) => ({ lo: i / BANDS, hi: (i + 1) / BANDS, n: 0, hit: 0, sumP: 0 }));
  for (let i = 0; i < pairs.length; i++) {
    const p = prob(pairs[i][0], i);
    const b = bands.find(x => p >= x.lo && (p < x.hi || (x.hi === 1 && p === 1)));
    if (b) { b.n++; b.hit += pairs[i][1]; b.sumP += p; }
  }
  return bands.filter(b => b.n > 0).map(b => ({
    band: `[${b.lo.toFixed(1)}, ${b.hi.toFixed(1)}${b.hi === 1 ? ']' : ')'}]`, n: b.n,
    predicted: +(b.sumP / b.n).toFixed(4), observed: +(b.hit / b.n).toFixed(4),
  }));
}

/**
 * Evaluate the three model forms on calibration pairs, gate on test pairs.
 * @param {object} arg { calPairs: [[score, 1|0]], testPairs: [[score, 1|0]], horizon, instrument, baseRate? }
 *   (up -> 1, down -> 0; NEUTRAL outcomes are excluded — the event is p(up) vs p(down), neutral is a third state)
 */
function calibrate({ calPairs, testPairs, horizon, instrument, baseRate = null }) {
  const nCal = calPairs.length, nTest = testPairs.length;
  const insufficient = nCal < 20 || nTest < TEST_MIN;
  const event = 'P(close at horizon end is ABOVE the reference price) — directional event only, NOT a probability of profitable trade';

  const models = {};
  // uncalibrated (baseline): p = sigmoid(score/2) — monotone pseudo-probability, labelled uncalibrated
  models.uncalibrated = {
    kind: 'uncalibrated', n: nCal,
    prob: s => sigmoid(s / 2),
    note: 'raw score squeezed through a fixed sigmoid — NOT fitted, NOT calibrated; displayed for comparison only',
  };
  // sigmoid fitted on calibration window
  const fit = fitSigmoid(calPairs);
  models.sigmoid = fit
    ? { kind: 'sigmoid', n: nCal, params: fit, prob: s => sigmoid(fit.a * s + fit.b), note: 'logistic a*score+b fitted on the calibration window only' }
    : { kind: 'sigmoid', n: 0, refused: true, note: 'no calibration samples — refused' };
  // isotonic — sample-gated
  const iso = fitIsotonic(calPairs);
  models.isotonic = iso.refused
    ? { kind: 'isotonic', n: nCal, refused: true, note: iso.reason }
    : { kind: 'isotonic', n: nCal, blocks: iso.mapping.length, prob: s => applyIsotonic(iso, s), note: `PAV isotonic with ${iso.mapping.length} blocks on ${nCal} samples` };

  // base-rate constant model (§5/§6 comparison)
  const calUpRate = nCal ? calPairs.filter(p => p[1] === 1).length / nCal : null;
  models['base-rate'] = calUpRate != null
    ? { kind: 'base-rate', n: nCal, constant: +calUpRate.toFixed(4), prob: () => calUpRate, note: 'constant p(up) = calibration-window up-rate' }
    : { kind: 'base-rate', n: 0, refused: true };

  // ---- evaluate on TEST pairs ----
  const evaluated = {};
  for (const [name, m] of Object.entries(models)) {
    if (m.refused || !m.prob) { evaluated[name] = { refused: true, reason: m.note || 'unavailable' }; continue; }
    const br = brier(testPairs, m.prob);
    const ll = logLoss(testPairs, m.prob);
    evaluated[name] = {
      n: nTest, brier: br, logLoss: ll,
      reliability: reliability(testPairs, m.prob),
      ...m,
    };
  }

  // ---- OOS GATE (§6): may calibrated percentages be DISPLAYED? ----
  const baseBrier = evaluated['base-rate'] && !evaluated['base-rate'].refused ? evaluated['base-rate'].brier : null;
  const uncBrier = evaluated.uncalibrated && !evaluated.uncalibrated.refused ? evaluated.uncalibrated.brier : null;
  const sigBrier = evaluated.sigmoid && !evaluated.sigmoid.refused ? evaluated.sigmoid.brier : null;
  const gates = {
    sample: nTest >= TEST_MIN && nCal >= 20,
    beatsBaseRate: sigBrier != null && baseBrier != null ? sigBrier < baseBrier - GATE_MARGIN : null,
    beatsUncalibrated: sigBrier != null && uncBrier != null ? sigBrier < uncBrier - GATE_MARGIN : null,
    rules: `display gate: n_test >= ${TEST_MIN} AND Brier_sigmoid < Brier_baseRate - ${GATE_MARGIN} AND Brier_sigmoid < Brier_uncalibrated - ${GATE_MARGIN} — all evaluated on the untouched test window. A pass by a noise-level margin (e.g. 0.0002) does NOT enable display.`,
  };
  const gatePassed = gates.sample === true && gates.beatsBaseRate === true && gates.beatsUncalibrated === true;
  const isoGatePassed = gates.sample === true && evaluated.isotonic && !evaluated.isotonic.refused && baseBrier != null && evaluated.isotonic.brier != null && evaluated.isotonic.brier < baseBrier - GATE_MARGIN && evaluated.isotonic.brier < uncBrier - GATE_MARGIN;

  return {
    ok: !insufficient,
    status: insufficient ? 'insufficient-samples' : 'evaluated',
    event, instrument, horizon,
    insufficiency: insufficient ? `calibration n=${nCal}, test n=${nTest} — below thresholds (need >=20 cal, >=${TEST_MIN} test); calibrated percentages are NOT displayed; score stays 'uncalibrated evidence score'` : null,
    models: evaluated,
    gate: { ...gates, passed: gatePassed, isotonicPassed: isoGatePassed },
    display: gatePassed
      ? { allowed: true, model: 'sigmoid', note: 'out-of-sample gates passed — calibrated P(up) may be displayed for this instrument+horizon, with sample sizes and Brier attached' }
      : { allowed: false, model: null, note: insufficient ? 'insufficient samples — uncalibrated evidence score retained' : 'a display gate failed — uncalibrated evidence score retained; which gate failed is listed in gate.rules' },
    warnings: [
      ...(nTest < TEST_MIN ? ['test sample below minimum — results are indicative only'] : []),
      ...(nTest < 100 ? ['small test sample: Brier differences of a few points are within noise; reliability bands are wide'] : []),
      'A lower Brier score alone does not prove better calibration — reliability bands must be inspected.',
      'Neutral outcomes are excluded from the up/down event; they are tracked separately in the quality report.',
    ],
  };
}

module.exports = { calibrate, fitSigmoid, fitIsotonic, applyIsotonic, brier, logLoss, reliability, sigmoid, ISOTONIC_MIN, TEST_MIN };
