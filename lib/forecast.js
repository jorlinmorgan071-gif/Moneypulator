/**
 * MONEYPULATOR M3 — forecast specification (directive §2) + instrument-mismatch gate (§1).
 *
 * WHAT MONEYPULATOR PREDICTS — pre-registered, BEFORE the result is known:
 *
 *   EVENT (directional): "the instrument's close at horizon end is above the upper
 *   neutral band / below the lower neutral band / inside the neutral band, relative
 *   to the reference price recorded at forecast creation."
 *     - reference price = quote at analysis time (provider timestamp carried), type 'last'
 *     - neutral band = ±band (default 0.15%) around the reference price, pre-registered
 *       per horizon (NOT re-chosen after seeing the outcome)
 *     - price source = the evaluation timeframe's closes (Yahoo chart v8 — research grade)
 *     - expiry = analysis timestamp + horizon end (per HORIZON_END_MS)
 *
 *   TRADE OUTCOME (separate): if a data-supported entry plan existed (entry/stop/target
 *   from M2), did stop or target get hit first after applicable costs? A correct
 *   directional forecast is NOT proof of a profitable trade — both are recorded.
 *
 * RE-REGISTRATION IS FORBIDDEN: once a forecast is appended to the ledger, its event
 * definition, band, reference and expiry never change (enforced by the ledger being
 * append-only; evaluation only reads the forecast's own recorded fields).
 */
'use strict';

const { normalizeInstrument, classifyInstrument } = require('./symbols');

// Pre-registered horizon end (kept identical to M2 so old records stay valid)
const HORIZON_END_MS = { scalping: 60 * 60e3, intraday: 8 * 3600e3, swing: 14 * 86400e3, custom: 24 * 3600e3 };

// Pre-registered neutral band per horizon (fraction of reference price).
// Intraday FX moves ~0.3-0.6%; a ±0.15% band around the reference keeps "unchanged"
// from being awarded to noise. Bands are FIXED HERE — before any outcome is known.
const NEUTRAL_BAND = {
  scalping: 0.0005,   // ±0.05% — minutes-scale noise floor
  intraday: 0.0015,    // ±0.15%
  swing:    0.015,     // ±1.5% — multi-day moves need a wider neutral zone
  custom:   0.0015,
};

/** Build the pre-registered forecast spec for a proposal (directive §2 record list). */
function buildForecastSpec({ instrument, instrumentClass, provider, horizon, analysisAtMs, referencePrice, priceType = 'last', evidenceScore, proposedAction, versions, dataFreshness }) {
  if (referencePrice == null || !Number.isFinite(referencePrice) || referencePrice <= 0) {
    return { ok: false, reason: 'no valid reference price at forecast creation — no forecast is registered (never invented)' };
  }
  const band = NEUTRAL_BAND[horizon] ?? NEUTRAL_BAND.custom;
  return {
    ok: true,
    specVersion: 'forecast-spec/1',
    event: 'directional band event: close at expiry ABOVE upper band, BELOW lower band, or INSIDE neutral band (relative to reference price)',
    instrument, instrumentClass, provider,
    forecastCreatedAt: new Date(analysisAtMs).toISOString(),
    referencePrice, referencePriceType: priceType,
    horizon, expiry: new Date(analysisAtMs + (HORIZON_END_MS[horizon] || 24 * 3600e3)).toISOString(),
    neutralBand: { lo: referencePrice * (1 - band), hi: referencePrice * (1 + band), bandPct: +(100 * band).toFixed(3) + '%', preRegistered: true },
    evidenceScore: evidenceScore ?? null,     // raw uncalibrated score at creation
    proposedAction,                           // BUY / SELL / WAIT / INSUFFICIENT DATA
    versions: versions ?? null,
    dataFreshness: dataFreshness ?? null,
  };
}

/**
 * Classify the realized directional outcome from candles strictly after the forecast.
 * @returns { dir: 'up'|'down'|'neutral'|null, closeAtExpiry, basis }
 * Rules: use the LAST close at-or-before expiry; compare against the pre-registered band.
 */
function classifyDirectional({ spec, candles }) {
  const after = (candles || []).filter(c => c.t > Date.parse(spec.forecastCreatedAt));
  if (!after.length) return { dir: null, closeAtExpiry: null, basis: 'no candles after forecast creation' };
  const expiryMs = Date.parse(spec.expiry);
  const uptoExpiry = after.filter(c => c.t <= expiryMs);
  const use = uptoExpiry.length ? uptoExpiry : after;   // candles after expiry mean expiry passed without data -> closest available later close is NOT used silently:
  const late = !uptoExpiry.length;
  const closeAtExpiry = use[use.length - 1].c;
  let dir;
  if (closeAtExpiry > spec.neutralBand.hi) dir = 'up';
  else if (closeAtExpiry < spec.neutralBand.lo) dir = 'down';
  else dir = 'neutral';
  return {
    dir, closeAtExpiry,
    basis: `${late ? 'NO candle at-or-before expiry — the first available later close was used and the result is labelled LATE-DATA' : 'last close at-or-before expiry vs pre-registered band'} (band ${spec.neutralBand.bandPct} around reference ${spec.referencePrice})`,
    lateData: late,
  };
}

// ================================================================ §1 mismatch gate
/**
 * Instrument / exchange / timeframe / timestamp mismatch gate (directive §1).
 *
 * The original vision extraction is ALWAYS preserved. When the user-confirmed
 * instrument disagrees with the extracted instrument (e.g. screenshot shows AAPL,
 * user typed EURUSD), the analysis REFUSES to run until an explicit acknowledgement
 * is sent (instrumentAck: true). Never silently substitute another instrument.
 */
function mismatchGate({ extraction, confirmed, instrumentAck = false }) {
  const exInstr = extraction?.fields?.instrument?.value;
  const exInstrConf = extraction?.fields?.instrument?.confidence ?? null;
  const confirmedInstr = confirmed?.instrument || null;
  const exNorm = (exInstr && exInstr !== 'unknown') ? normalizeInstrument(String(exInstr)) : null;
  const cNorm = confirmedInstr ? normalizeInstrument(String(confirmedInstr)) : null;
  const findings = [];
  let blocking = false;

  // 1) instrument mismatch (the AAPL screenshot vs EUR/USD user-selection case)
  if (exNorm && cNorm && exNorm !== cNorm) {
    findings.push({
      kind: 'instrument-mismatch',
      extracted: String(exInstr), extractedConfidence: exInstrConf,
      confirmed: String(confirmedInstr),
      severity: 'blocking',
      message: `The screenshot reads "${exInstr}" but "${confirmedInstr}" was selected. These are different instruments — MONEYPULATOR will not silently substitute one for the other.`,
    });
    blocking = true;
  }
  // 2) class mismatch (e.g. an equity ticker typed for an FX-pair chart) — caught by class too
  if (exNorm && cNorm) {
    const a = classifyInstrument(String(exInstr));
    const b = classifyInstrument(String(confirmedInstr));
    if (a.class !== 'unknown' && b.class !== 'unknown' && a.class !== b.class) {
      findings.push({ kind: 'class-mismatch', extractedClass: a.class, confirmedClass: b.class, severity: 'blocking', message: `Asset class mismatch: screenshot instrument is ${a.class}, selection is ${b.class}.` });
      blocking = true;
    }
  }
  // 3) timeframe mismatch (non-blocking: different tf is legal MTF usage, but recorded)
  const exTf = extraction?.fields?.timeframe?.value;
  const cTf = confirmed?.timeframe || null;
  if (exTf && exTf !== 'unknown' && cTf && String(exTf).toUpperCase().replace(/\s/g, '') !== String(cTf).toUpperCase().replace(/\s/g, '')) {
    findings.push({ kind: 'timeframe-mismatch', extractedTimeframe: String(exTf), confirmedTimeframe: String(cTf), severity: 'note', message: 'Chart timeframe differs from the selected timeframe — recorded; multi-timeframe analysis will use the chart tf where mappable.' });
  }
  // 4) timestamp/price reconciliation happens downstream (compareScreenshotVsFeed), not here.

  if (blocking && !instrumentAck) {
    return {
      status: 'confirm-instrument',
      findings,
      note: 'Explicit acknowledgement required: re-send with instrumentAck: true to confirm you really want to analyze the selected instrument despite the screenshot disagreement.',
    };
  }
  // acknowledged mismatch is preserved on the record, never dropped
  return {
    status: 'ok', findings,
    instrumentProvenance: {
      extractedInstrument: exInstr && exInstr !== 'unknown' ? String(exInstr) : null,
      extractedInstrumentConfidence: exInstrConf,
      confirmedInstrument: confirmedInstr,
      userCorrected: !!(exNorm && cNorm && exNorm !== cNorm),
      acknowledged: blocking ? true : false,
    },
  };
}

module.exports = { buildForecastSpec, classifyDirectional, mismatchGate, HORIZON_END_MS, NEUTRAL_BAND };
