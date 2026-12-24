/**
 * Scenario engine — M1 (directive §5).
 * Builds bullish / bearish / neutral scenarios from REAL numeric series features and
 * the vision model's observations. Qualitative only: uncalibrated model scores are
 * labelled as such — NO invented percentages, NO fabricated prices.
 * WAIT / INSUFFICIENT DATA is a first-class outcome.
 */
'use strict';

const HORIZON_DEF = {
  scalping: 'minutes–hours (intraday ticks; ECB daily data CANNOT resolve this — labelled limitation)',
  intraday: 'within the next trading day (daily data is a coarse proxy only)',
  swing: 'several days to a few weeks',
  custom: 'user-defined; specify explicitly',
};

function buildScenarios({ features, extraction, marketLineage, asOf }) {
  const out = {
    asOf: asOf || (features ? features.asOf : new Date().toISOString()),
    horizonNote: null,
    scenarios: [],
    verdict: 'WAIT',
    verdictReason: null,
    scoreLabel: 'uncalibrated directional score (NOT a probability; calibration is M2)',
    limitations: [],
  };

  // --- data gates ---
  if (!features) {
    return { ...out, verdict: 'INSUFFICIENT DATA', verdictReason: 'no usable market series (feed unavailable or too few observations)' };
  }
  if (features.obsCount < 10) {
    return { ...out, verdict: 'INSUFFICIENT DATA', verdictReason: `only ${features.obsCount} observations — below minimum sample (10)` };
  }

  // --- deterministic evidence from the numeric feed ---
  const evidence = [];
  const above = features.devFrom20 > 0;
  evidence.push({ side: above ? 'bullish' : 'bearish',
    fact: `Latest ECB fixing ${features.latest} is ${above ? 'above' : 'below'} the 20-day mean (${features.mean20}) by ${(Math.abs(features.devFrom20) * 100).toFixed(2)}%` });
  if (features.daysSinceHi <= 3) evidence.push({ side: 'neutral', fact: `At/near the 90-day high (${features.hi90}), last seen ${features.daysSinceHi} observations ago` });
  if (features.daysSinceLo <= 3) evidence.push({ side: 'neutral', fact: `At/near the 90-day low (${features.lo90}), last seen ${features.daysSinceLo} observations ago` });
  const rangePos = (features.latest - features.lo90) / (features.hi90 - features.lo90 || 1);
  evidence.push({ side: 'neutral', fact: `Position within 90-day range: ${(rangePos * 100).toFixed(0)}% (0=low, 1=high)` });

  // --- vision observations as labelled evidence (facts only; hypotheses noted) ---
  const visionFacts = (extraction?.observations || []).filter(o => o.kind === 'fact');
  const visionHypotheses = (extraction?.observations || []).filter(o => o.kind === 'hypothesis');

  // --- uncalibrated score: simple baseline combination, explicitly NOT a probability ---
  // positive: above mean, upward position in range; negative: below mean, near range low.
  let score = 0;
  score += above ? 1 : -1;
  score += (rangePos - 0.5) * 2;
  score = Math.max(-2, Math.min(2, score));
  const direction = score > 0.5 ? 'bullish' : score < -0.5 ? 'bearish' : 'neutral';

  // --- scenario construction ---
  const mk = (name, dir) => ({
    name,
    direction: dir,
    scoreLabel: out.scoreLabel,
    evidenceFor: evidence.filter(e => e.side === dir).map(e => e.fact)
      .concat(visionFacts.filter(o => /up|higher|support|rise|bull/i.test(o.claim)).map(o => `${o.claim} [vision, conf ${(o.confidence * 100).toFixed(0)}%]`)),
    evidenceAgainst: evidence.filter(e => e.side !== dir && e.side !== 'neutral').map(e => e.fact)
      .concat(visionFacts.filter(o => /down|lower|resistance|fall|bear/i.test(o.claim)).map(o => `${o.claim} [vision, conf ${(o.confidence * 100).toFixed(0)}%]`)),
    conditions: [],
    invalidation: null,
    horizon: null,
  });

  const bull = mk('Bullish scenario', 'bullish');
  bull.conditions = ['Series holds above the 20-day mean on subsequent fixings', 'Range position improves above ~70%'];
  bull.invalidation = 'Two consecutive daily fixings back below the 20-day mean';
  const bear = mk('Bearish scenario', 'bearish');
  bear.conditions = ['Series loses the 20-day mean on subsequent fixings', 'Range position deteriorates below ~30%'];
  bear.invalidation = 'Fixing recovers above the 20-day mean';
  const neutral = mk('Neutral / range scenario', 'neutral');
  neutral.conditions = ['Price oscillates within the existing 90-day range without mean break'];
  neutral.invalidation = 'Range boundary break with consecutive closes outside the range';

  out.scenarios = [bull, bear, neutral];

  // --- verdict ---
  if (Math.abs(score) <= 0.5) {
    out.verdict = 'WAIT';
    out.verdictReason = 'Models/data do not indicate a clear directional edge; evidence is mixed (uncalibrated score near zero)';
  } else {
    out.verdict = direction.toUpperCase() + ' — uncalibrated lean';
    out.verdictReason = `Simple baseline score ${score.toFixed(2)} (above/below 20-day mean + range position). This is a score, not a probability; not validated for accuracy.`;
  }

  // --- limitations (directive: label everything) ---
  out.limitations.push('ECB daily fixings only: no intraday data, no bid/ask, no volume — scalping horizons cannot be resolved');
  if (extraction?.fields?.timeframe?.value === 'unknown') out.limitations.push('Chart timeframe unreadable — horizon mapping is unverified');
  if (visionHypotheses.length) out.limitations.push('Pattern hypotheses (e.g. ' + visionHypotheses.map(h => `"${h.claim}"`).slice(0, 2).join(', ') + ') are treated as hypotheses, not facts');
  out.limitations.push('No calibrated probabilities in M1; direction labels come from simple deterministic baselines');

  return out;
}

/** Compare screenshot-extracted price/time with feed values; flag staleness (directive §2). */
function compareScreenshotVsFeed(extraction, market) {
  const checks = [];
  const price = extraction?.fields?.latestPrice?.value;
  if (price === 'unknown' || typeof price !== 'number') {
    checks.push({ check: 'screenshot price', status: 'unknown', note: 'price not legible — no comparison possible' });
  } else if (typeof market?.rate === 'number') {
    const diff = Math.abs(price - market.rate) / market.rate;
    if (diff > 0.02) checks.push({ check: 'screenshot price vs feed', status: 'conflict', note: `screenshot ${price} vs ECB fixing ${market.rate} (${(diff * 100).toFixed(2)}% apart) — likely a different broker price/stale chart; verify before use` });
    else checks.push({ check: 'screenshot price vs feed', status: 'match', note: `within 2% of ECB fixing ${market.rate} (${(diff * 100).toFixed(2)}%)` });
  } else {
    checks.push({ check: 'screenshot price vs feed', status: 'unknown', note: 'feed unavailable — cannot compare' });
  }
  const chartTime = extraction?.fields?.chartTime?.value;
  if (chartTime && chartTime !== 'unknown') {
    const ageH = (Date.now() - new Date(chartTime).getTime()) / 36e5;
    if (isFinite(ageH) && ageH > 48) checks.push({ check: 'chart age', status: 'stale', note: `chart timestamp is ${(ageH / 24).toFixed(1)} days old — do not treat as a live setup` });
    else if (!isFinite(ageH)) checks.push({ check: 'chart age', status: 'unknown', note: 'chart time not parseable' });
    else checks.push({ check: 'chart age', status: 'ok', note: `chart timestamp within 48h` });
  } else {
    checks.push({ check: 'chart age', status: 'unknown', note: 'no visible timestamp — staleness cannot be verified' });
  }
  return checks;
}

module.exports = { buildScenarios, compareScreenshotVsFeed, HORIZON_DEF };
