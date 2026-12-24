/**
 * MONEYPULATOR M3 — outcome evaluation engine (directive §3).
 *
 * States a forecast can end in (§3):
 *   pending            horizon not yet reached; nothing evaluated
 *   resolved           enough post-forecast data; directional + trade outcome computed
 *   expired            horizon passed but no data could be retrieved -> outcome stays unknown
 *   unavailable        feed failure at evaluation time (recorded, never fabricated)
 *   invalidated        setup invalidated before expiry (confirmation/invalidation condition
 *                      hit against post-forecast candles — recorded with evidence)
 *   never-triggered    a trade outcome whose ENTRY never occurred (price never reached the
 *                      recorded entry zone before expiry) — no trade, nothing awarded
 *   ambiguous          stop and target both touched inside ONE candle and their order
 *                      cannot be determined from OHLC -> NEVER auto-award the target.
 *
 * IDEMPOTENCE (§3): re-running evaluation appends NOTHING new for a forecast that
 * already has a terminal outcome line (resolved/expired/unavailable/invalidated/
 * never-triggered/ambiguous). Pending forecasts (no candles yet) are re-tried later.
 * The original proposal line is NEVER modified — evaluation history is append-only.
 *
 * LOOK-AHEAD: only candles with t > forecast creation are read.
 */
'use strict';

const { classifyDirectional } = require('./forecast');

const TERMINAL_STATES = ['resolved', 'expired', 'invalidated', 'never-triggered', 'ambiguous'];
// 'unavailable' is NOT terminal: data may appear later, so it is retried (deduped in ledger.js)
const RETRYABLE_STATES = ['unavailable'];
const STATE_FROM_STATUS = { 'ok': null, 'empty': 'expired', 'unavailable': 'unavailable', 'unknown-symbol': 'expired' };

/**
 * Evaluate one proposal record.
 * @param {object} p        ledger proposal (with forecast spec — M3 records — or legacy M2 shape)
 * @param {object} ctx { getCandles: async (instrument, timeframe) => candles|null|undefined, now: ms }
 * @returns {object|null} the outcome line to append, or null when nothing should be appended
 */
async function evaluateOne(p, { getCandles, now }) {
  // spec-based (M3) or legacy (M2) — legacy defaults are applied so old records stay evaluable
  const spec = p.forecastSpec || legacySpec(p);
  if (!spec) return null;   // e.g. noDirection without reference price -> stays pending

  const horizonEndMs = Date.parse(spec.expiry);
  const due = now >= horizonEndMs;
  if (!due) {
    // not yet due -> pending, nothing appended (evaluation only when data exists)
    return null;
  }

  // IDEMPOTENCE check happens in the caller (ledger), which knows existing outcome lines.
  let candles = null;
  try { candles = await getCandles(p.instrument, p.evaluationTimeframe || '1h'); } catch { candles = null; }
  if (!candles || !candles.length) {
    return { type: 'outcome', ref: p.id, at: new Date(now).toISOString(), state: 'unavailable',
      reason: 'feed unavailable at evaluation time — outcome NOT fabricated; will be re-tried while pending' };
  }
  const after = candles.filter(c => c.t > Date.parse(spec.forecastCreatedAt));
  if (!after.length) {
    return { type: 'outcome', ref: p.id, at: new Date(now).toISOString(), state: 'expired',
      reason: `no candles after the forecast timestamp ${spec.forecastCreatedAt} (feed granularity/coverage) — outcome unknown, recorded as expired` };
  }
  const expiryMs = horizonEndMs;
  const uptoExpiry = after.filter(c => c.t <= expiryMs);

  // ---- invalidated? (setup invalidation condition pre-registered by the proposal) ----
  // We check the mechanical form available in data: for SELL/BUY proposals, a close back
  // through the entry-zone side inside the window. Invalidation TEXT is preserved verbatim.
  const invalidation = checkInvalidation(p, uptoExpiry.length ? uptoExpiry : after);

  // ---- never-triggered? (entry plan existed but entry never occurred) ----
  const plan = p.entryPlan && p.entryPlan.entry != null ? p.entryPlan : null;
  let neverTriggered = null;
  if (plan && p.proposedAction !== 'WAIT') {
    const zoneLo = plan.entryZone ? plan.entryZone.lo : plan.entry;
    const zoneHi = plan.entryZone ? plan.entryZone.hi : plan.entry;
    const entered = uptoExpiry.length ? uptoExpiry.some(c => c.l <= zoneHi && c.h >= zoneLo) : false;
    // if expiry passed with no data until after, entry cannot be verified -> unavailable, not 'no'
    if (uptoExpiry.length && !entered) neverTriggered = { state: 'never-triggered', reason: `price never reached the recorded entry zone ${zoneLo}–${zoneHi} before expiry — no trade occurred; nothing is awarded` };
  }

  // ---- directional classification (pre-registered spec) ----
  const dir = classifyDirectional({ spec, candles });

  // ---- trade outcome (only when a plan existed AND entry occurred) ----
  const trade = plan && !neverTriggered ? evaluateTradeOutcome(p, plan, uptoExpiry.length ? uptoExpiry : after) : null;

  const state = neverTriggered ? 'never-triggered' : trade && trade.ambiguous ? 'ambiguous' : 'resolved';

  // legacy-compat flat fields (M2 tests + m2.js renderer): returnPct + stop/target booleans
  const entry = spec.referencePrice;
  const lastClose = dir.closeAtExpiry;
  const retPct = lastClose != null ? +(100 * (lastClose / entry - 1)).toFixed(4) : null;
  const win = uptoExpiry.length ? uptoExpiry : after;
  const stopHit = trade ? trade.stopHit : (plan && plan.stop != null && p.proposedAction !== 'WAIT' ? (p.proposedAction === 'BUY' ? win.some(c => c.l <= plan.stop) : win.some(c => c.h >= plan.stop)) : false);
  const targetHit = trade ? trade.targetHit : (plan && plan.target != null && p.proposedAction !== 'WAIT' ? (p.proposedAction === 'BUY' ? win.some(c => c.h >= plan.target) : win.some(c => c.l <= plan.target)) : false);

  const out = {
    type: 'outcome', ref: p.id, at: new Date(now).toISOString(), state,
    status: state === 'unavailable' ? 'unavailable' : state === 'expired' ? 'expired' : state,   // M2 compat alias
    evaluatedAt: new Date(now).toISOString(),
    basis: `candles strictly after ${spec.forecastCreatedAt} and at-or-before ${spec.expiry}; look-ahead prevented`,
    specHashInputs: { ref: spec.referencePrice, band: spec.neutralBand?.bandPct, horizon: spec.horizon },
    direction: dir.dir,                 // 'up'|'down'|'neutral'|null
    closeAtExpiry: dir.closeAtExpiry ?? null,
    lateData: !!dir.lateData,
    entryRef: entry, lastClose, returnPct: retPct,   // legacy-compat flat fields (M2 renderer)
    stopHit, targetHit,                                // legacy-compat flat flags
  };
  // directional correctness vs proposed action
  if (['BUY', 'SELL'].includes(p.proposedAction)) {
    if (dir.dir === 'neutral') out.directionCorrect = null;   // neutral zone: not a hit either way
    else out.directionCorrect = p.proposedAction === 'BUY' ? dir.dir === 'up' : dir.dir === 'down';
    if (dir.dir === 'neutral') out.neutralZone = true;
  }
  if (dir.lateData) out.lateDataNote = 'no candle at-or-before expiry — first later close used, labelled';
  if (invalidation) out.invalidated = invalidation;
  if (neverTriggered) { out.reason = neverTriggered.reason; delete out.directionCorrect; }
  if (trade) {
    out.trade = trade;   // { entryOccurred, stopHit, targetHit, planResult, ambiguous?, assumption? }
  } else if (plan && p.proposedAction !== 'WAIT') {
    out.trade = null; out.tradeNote = 'entry plan existed but trade evaluation unavailable in window';
  }
  return out;
}

/** Legacy M2 proposals (no forecastSpec): synthesize the SAME pre-registered spec shape. */
function legacySpec(p) {
  const ref = p.quoteAtAnalysis;
  if (ref == null) return null;
  const horizon = p.horizon || 'intraday';
  const band = horizon === 'swing' ? 0.015 : horizon === 'scalping' ? 0.0005 : 0.0015;
  const endMs = p.horizonEndMs || (Date.parse(p.analysisAt) + 24 * 3600e3);
  return {
    forecastCreatedAt: p.analysisAt, expiry: new Date(endMs).toISOString(),
    referencePrice: ref, horizon,
    neutralBand: { lo: ref * (1 - band), hi: ref * (1 + band), bandPct: (100 * band).toFixed(3) + '%', preRegistered: 'legacy-default (M2 record evaluated under M3 rules — band applied at evaluation, stated honestly)' },
  };
}

/** Mechanical invalidation check: a close back through the entry-zone side opposite the proposed direction. */
function checkInvalidation(p, window) {
  if (!window || !window.length || !p.invalidationConditions?.length) return null;
  const plan = p.entryPlan;
  if (!plan || plan.entry == null || !['BUY', 'SELL'].includes(p.proposedAction)) return null;
  // BUY: invalidation ~ close below entry zone lo; SELL: close above entry zone hi
  const zoneLo = plan.entryZone ? plan.entryZone.lo : plan.entry;
  const zoneHi = plan.entryZone ? plan.entryZone.hi : plan.entry;
  const hit = p.proposedAction === 'BUY'
    ? window.find(c => c.c < zoneLo)
    : window.find(c => c.c > zoneHi);
  if (!hit) return null;
  return { atBar: new Date(hit.t).toISOString(), close: hit.c, condition: p.invalidationConditions[0], note: 'mechanical proxy: close back through the entry-zone side; original invalidation text preserved above' };
}

/**
 * Trade outcome with the SAME-CANDLE AMBIGUITY RULE (directive §3):
 * if stop and target are both touched within one candle and their order cannot be
 * determined from OHLC, mark ambiguous — NEVER automatically award the target.
 * If BOTH are touched in different candles, the EARLIER candle wins (documented
 * conservative assumption); same candle -> ambiguous.
 */
function evaluateTradeOutcome(p, plan, window) {
  const stop = plan.stop, target = plan.target;
  const buy = p.proposedAction === 'BUY';
  const stopHitIdx = [], targetHitIdx = [];
  window.forEach((c, i) => {
    const sHit = buy ? c.l <= stop : c.h >= stop;
    const tHit = target != null && (buy ? c.h >= target : c.l <= target);
    if (sHit) stopHitIdx.push(i);
    if (tHit) targetHitIdx.push(i);
  });
  const entryZoneLo = plan.entryZone ? plan.entryZone.lo : plan.entry;
  const entryZoneHi = plan.entryZone ? plan.entryZone.hi : plan.entry;
  const firstEntryIdx = window.findIndex(c => c.l <= entryZoneHi && c.h >= entryZoneLo);
  const entryOccurred = firstEntryIdx >= 0;
  if (!entryOccurred) return { entryOccurred: false, stopHit: false, targetHit: false, planResult: 'entry never occurred in the evaluated window', note: 'no trade — nothing awarded' };
  if (!stopHitIdx.length && !targetHitIdx.length) return { entryOccurred, stopHit: false, targetHit: false, planResult: 'neither level reached within the evaluated window' };
  if (stopHitIdx.length && targetHitIdx.length) {
    const firstStop = Math.min(...stopHitIdx), firstTarget = Math.min(...targetHitIdx);
    if (firstStop === firstTarget) {
      // SAME candle — order cannot be determined from OHLC -> ambiguous, never auto-award target
      return { entryOccurred, stopHit: true, targetHit: true, ambiguous: true, planResult: 'AMBIGUOUS: stop and target both touched inside the same candle — order not determinable from OHLC; target NOT automatically awarded', rule: 'same-candle ambiguity rule (directive §3)' };
    }
    // different candles: earlier touch wins (documented conservative assumption)
    const stopFirst = firstStop < firstTarget;
    return { entryOccurred, stopHit: true, targetHit: true, planResult: stopFirst ? 'stop reached first (earlier candle — documented assumption)' : 'target reached first (earlier candle — documented assumption)', assumption: 'when levels touch in different candles, the earlier candle is taken as first; intra-candle order is unknowable from OHLC' };
  }
  return { entryOccurred, stopHit: stopHitIdx.length > 0, targetHit: targetHitIdx.length > 0, planResult: stopHitIdx.length ? 'stop level reached' : 'target level reached' };
}

module.exports = { evaluateOne, legacySpec, evaluateTradeOutcome, TERMINAL_STATES, RETRYABLE_STATES };
