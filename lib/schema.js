/**
 * M1 extraction schema — MONEYPULATOR Phase 2
 * Validates the vision model's structured output. Missing values must be `unknown`
 * (never invented). Confidence in [0,1] per observation. Evidence required.
 */
'use strict';

const FIELDS = ['instrument', 'timeframe', 'chartTime', 'latestPrice', 'candleType', 'latestCandleForming',
  'indicators', 'trend', 'levels', 'annotations', 'platform', 'quality'];

function validateExtraction(raw) {
  const errors = [];
  const out = {
    schemaVersion: 'm1-extraction/1',
    extractedAt: new Date().toISOString(),
    fields: {},
    observations: [],
    warnings: [],
  };

  if (!raw || typeof raw !== 'object') return { ok: false, errors: ['extraction not an object'], value: null };

  // Per-field confidence + unknown handling
  for (const f of FIELDS) {
    const v = raw[f];
    const conf = raw.confidence && typeof raw.confidence[f] === 'number'
      ? Math.max(0, Math.min(1, raw.confidence[f])) : null;
    if (v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)) {
      out.fields[f] = { value: 'unknown', confidence: conf ?? 0 };
    } else {
      out.fields[f] = { value: v, confidence: conf ?? null };
    }
  }

  // latestPrice: number or unknown — never a guess
  const lp = out.fields.latestPrice;
  if (lp.value !== 'unknown' && typeof lp.value !== 'number') {
    const n = parseFloat(lp.value);
    if (isFinite(n) && n > 0) { out.fields.latestPrice = { value: n, confidence: lp.confidence }; }
    else { out.fields.latestPrice = { value: 'unknown', confidence: 0 }; out.warnings.push('latestPrice unparseable -> unknown'); }
  }

  // observations: each needs {claim, evidence, confidence, kind: fact|hypothesis}
  const obs = Array.isArray(raw.observations) ? raw.observations : [];
  for (const o of obs) {
    if (!o || typeof o.claim !== 'string' || typeof o.evidence !== 'string') {
      out.warnings.push('observation missing claim/evidence — dropped');
      continue;
    }
    out.observations.push({
      claim: o.claim,
      evidence: o.evidence,
      kind: o.kind === 'hypothesis' ? 'hypothesis' : 'fact',
      confidence: Math.max(0, Math.min(1, Number(o.confidence) || 0)),
    });
  }

  // unreadable images -> explicit
  if (out.fields.quality.value === 'unreadable') {
    out.warnings.push('image marked unreadable — request a clearer screenshot or manual input');
  }

  return { ok: errors.length === 0, errors, value: out };
}

/** Frankfurter-compatible pair normalization: accepts EURUSD/EUR-USD/EUR/USD case-insensitively. */
function normalizePair(str) {
  if (!str || typeof str !== 'string') return null;
  const m = str.toUpperCase().replace(/[^A-Z]/g, '');
  const mm = m.match(/^([A-Z]{3})([A-Z]{3})$/);
  if (!mm) return null;
  return { from: mm[1], to: mm[2], pair: `${mm[1]}/${mm[2]}` };
}

module.exports = { validateExtraction, normalizePair, FIELDS };
