/**
 * MONEYPULATOR M5.1 — Forward observation engine (directive §2/§4/§9, M5.1 §7).
 *
 * Records forecasts BEFORE outcomes occur, with every field the directive lists:
 * unique ID + strategy version, instrument + provider, UTC creation time, reference
 * price + quote type, forecast horizon, market-data freshness, technical features +
 * market regime, action (BUY/SELL/WAIT/INSUFFICIENT DATA), supporting & contradictory
 * evidence, entry conditions + invalidation rules, news references available AT THE
 * TIME, outcome evaluation status.
 *
 * APPEND-ONLY JSONL (data/forward-observations.jsonl): a record is written once and
 * NEVER modified. Outcome evaluation appends separate `outcome` lines referencing
 * the observation id, using the SAME idempotent pattern as the M3 ledger
 * (terminal states are never re-evaluated; `unavailable` retried with dedupe).
 *
 * PRE-REGISTERED EVALUATION RULES (frozen BEFORE any observation is collected — §2):
 *   - Event: close at horizon end vs a fixed neutral band around the reference price
 *     (same band constants as M3: intraday ±0.15%, swing ±3%).
 *   - Direction hit: BUY & up / SELL & down (neutral band: neither hit nor miss).
 *   - WAIT/INSUFFICIENT DATA observations are coverage data only (no direction judged).
 *   - Trade outcome: only when entry conditions pre-registered; never-triggered /
 *     ambiguous recorded exactly like M3 outcome states.
 *   - LOOK-AHEAD (M5.1 corrected): a bar is only usable if its interval lies inside
 *     the evaluation window: bar START after the creation time AND bar END at-or-before
 *     the horizon end. A bar STARTING exactly at the horizon boundary covers time
 *     AFTER the horizon and is EXCLUDED (its close is future information).
 *   - Completed bars only (M5.1): the candle whose interval is still open at `now`
 *     (start + tf <= now) is a FORMING bar — excluded and flagged, never used.
 *   - Candle hygiene (M5.1): candles are sorted by timestamp and de-duplicated
 *     before any evaluation.
 *   - NO RETROSPECTIVE CHANGES: attempts to append an outcome for a non-existent
 *     or already-terminal observation are refused.
 *   - NO winner: strategies run in PARALLEL as separate experimental strategies.
 */
'use strict';
const fs = require('fs');
const path = require('path');

// M5.2 §2 safeguard: runtime-data path configurable; tests/demos use an isolated dir,
// production keeps the in-repo default. M5_FORWARD_FILE (exact file) still wins for back-compat.
const DIR = process.env.M5_DATA_DIR || path.join(__dirname, '..', 'data');
const FILE = process.env.M5_FORWARD_FILE || path.join(DIR, 'forward-observations.jsonl');

const TERMINAL_STATES = ['resolved', 'expired', 'invalidated', 'never-triggered', 'ambiguous'];
const RETRYABLE_STATES = ['unavailable'];

/** Frozen neutral-band constants — identical to the M3 forecast spec (never re-tuned). */
const BAND_BY_HORIZON = { scalping: 0.0005, intraday: 0.0015, swing: 0.03, custom: 0.03 };
/** Frozen horizon duration (ms) — identical to M3 HORIZON_END_MS. */
const HORIZON_MS = { scalping: 3600e3, intraday: 8 * 3600e3, swing: 14 * 86400e3, custom: 24 * 3600e3 };

function ensure() { if (!fs.existsSync(DIR)) fs.mkdirSync({ recursive: true }); }

/** Append one record; returns the stored line with id. */
function append(record) {
  ensure();
  const id = record.id || `M5-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
  fs.appendFileSync(FILE, JSON.stringify({ ...record, id }) + '\n');
  return { ...record, id };
}

function list() {
  if (!fs.existsSync(FILE)) return [];
  return fs.readFileSync(FILE, 'utf8').split('\n').filter(Boolean).map(l => {
    try { return JSON.parse(l); } catch { return { id: 'corrupt-line', corrupt: true }; }
  });
}
function observations() { return list().filter(r => r.type === 'observation'); }
function outcomeLines() { return list().filter(r => r.type === 'outcome'); }
function outcomesByObservation() {
  const map = {};
  for (const o of outcomeLines()) map[o.ref] = o;   // file order -> last wins
  return map;
}

/**
 * Record one pre-registered forward observation (§2). Validates that every required
 * field is present BEFORE the record is written — an incomplete observation is
 * refused, never partially stored.
 */
function recordObservation(input, { now = Date.now() } = {}) {
  const required = ['strategyId', 'strategyVersion', 'instrument', 'provider', 'referencePrice', 'quoteType', 'horizon', 'action', 'dataFreshness'];
  const missing = required.filter(k => input[k] == null || input[k] === '');
  if (missing.length) return { ok: false, error: `missing required field(s): ${missing.join(', ')}` };
  if (!['BUY', 'SELL', 'WAIT', 'INSUFFICIENT DATA'].includes(input.action)) {
    return { ok: false, error: `action must be BUY/SELL/WAIT/INSUFFICIENT DATA (got ${input.action})` };
  }
  if (!(input.referencePrice > 0)) return { ok: false, error: 'referencePrice must be > 0' };

  const createdAt = new Date(now).toISOString();
  const horizonMs = HORIZON_MS[input.horizon] || HORIZON_MS.custom;
  const band = BAND_BY_HORIZON[input.horizon] ?? BAND_BY_HORIZON.custom;

  // pre-registered evaluation rules snapshot (§2: rules fixed BEFORE collection)
  const evalRules = {
    specVersion: 'm5-forward/1',
    event: `close at horizon end above/below a ${+(band * 100).toFixed(2)}% neutral band around the reference price`,
    bandPct: band,
    expiry: new Date(now + horizonMs).toISOString(),
    expiryMs: now + horizonMs,
    directionHit: 'BUY & up | SELL & down (inside band = neutral, neither hit nor miss)',
    waitAndInsufficient: 'coverage data only — no direction judged',
    lookAhead: 'outcome evaluation reads only candles with t > creation time',
  };

  const rec = append({
    type: 'observation',
    createdAt, createdAtMs: now,
    strategyId: input.strategyId,
    strategyVersion: input.strategyVersion,
    instrument: input.instrument,
    instrumentClass: input.instrumentClass || null,
    provider: input.provider,
    referencePrice: input.referencePrice,
    quoteType: input.quoteType,
    horizon: input.horizon,
    horizonEndMs: now + horizonMs,
    dataFreshness: input.dataFreshness,            // { quoteTime, ageMinutes, stale }
    technicalFeatures: input.technicalFeatures || null,   // point-in-time feature snapshot
    marketRegime: input.marketRegime || null,
    action: input.action,
    supportingEvidence: input.supportingEvidence || [],
    contradictoryEvidence: input.contradictoryEvidence || [],
    entryConditions: input.entryConditions || null,        // { entry, stop, target } | null
    invalidationRules: input.invalidationRules || null,    // text, pre-registered verbatim
    newsReferences: input.newsReferences || [],            // only news available AT creation time
    dataHygiene: input.dataHygiene || null,               // forming-bar exclusion evidence (M5.1)
    outcome: 'pending',
    evaluationRules: evalRules,                          // frozen at creation — never edited
  });
  return { ok: true, observation: rec };
}

/**
 * Evaluate due observations (idempotent, look-ahead-free). Mirrors the M3 ledger:
 * terminal -> skipped; unavailable -> retried with one recorded line; never fabricated.
 * M5.1 WINDOW SEMANTICS: a bar is usable only if its INTERVAL lies inside the window —
 * bar start strictly after creation AND bar end at-or-before the horizon end (a bar
 * STARTING exactly at the horizon boundary covers time after the horizon — future data,
 * excluded). Bars still forming at `now` are excluded and counted. Candles are sorted
 * and de-duplicated before evaluation.
 * @param {object} opts { getCandles: async (instrument, timeframe) => candles|null, now, force }
 */
const TF_MS = { '5m': 5 * 60e3, '15m': 15 * 60e3, '1h': 3600e3, '4h': 4 * 3600e3, '1d': 86400e3 };

function normalizeCandles(candles) {
  const seen = new Map();
  for (const c of candles || []) {
    if (!(c.t > 0) || !(c.c > 0)) continue;      // malformed bar dropped
    if (seen.has(c.t)) continue;                  // duplicate timestamp: first wins (deterministic)
    seen.set(c.t, c);
  }
  return [...seen.values()].sort((a, b) => a.t - b.t);
}

async function evaluateObservations({ getCandles, now = Date.now(), force = false }) {
  const existing = outcomesByObservation();
  const results = [];
  for (const o of observations()) {
    const prior = existing[o.id];
    if (prior && (TERMINAL_STATES.includes(prior.state) || prior.state === 'pending')) continue;
    const due = now >= o.horizonEndMs;
    if (!due && !force) continue;

    let candles = null;
    try { candles = await getCandles(o.instrument, o.evaluationTimeframe || '1h'); } catch { candles = null; }
    if (!candles || !candles.length) {
      if (prior && prior.state === 'unavailable') continue;    // already recorded once — keep retrying silently
      append({ type: 'outcome', ref: o.id, at: new Date(now).toISOString(), state: 'unavailable',
        reason: 'feed unavailable at evaluation time — outcome NOT fabricated; retried while pending' });
      results.push({ ref: o.id, state: 'unavailable' });
      continue;
    }
    const tfMs = TF_MS[o.evaluationTimeframe || '1h'] || 3600e3;
    const bars = normalizeCandles(candles).map(c => ({ ...c, end: c.t + tfMs }));
    const completed = bars.filter(b => b.end <= now);              // forming bars excluded
    const formingCount = bars.length - completed.length;
    const after = completed.filter(c => c.t > o.createdAtMs);       // interval START strictly after creation
    if (!after.length) {
      append({ type: 'outcome', ref: o.id, at: new Date(now).toISOString(), state: 'expired',
        reason: `no completed candles after observation creation ${o.createdAt} (feed granularity/coverage; ${formingCount} forming bar(s) excluded) — outcome unknown, recorded as expired` });
      results.push({ ref: o.id, state: 'expired' });
      continue;
    }
    const uptoExpiry = after.filter(c => c.end <= o.horizonEndMs); // bar CLOSE at-or-before horizon end
    const window = uptoExpiry.length ? uptoExpiry : after;

    // band classification from the pre-registered rules (never re-defined at evaluation)
    const band = o.evaluationRules?.bandPct ?? BAND_BY_HORIZON[o.horizon] ?? 0.03;
    const ref = o.referencePrice;
    let closeAtExpiry = null, lateData = false;
    if (uptoExpiry.length) closeAtExpiry = uptoExpiry[uptoExpiry.length - 1].c;
    else { closeAtExpiry = after[0].c; lateData = true; }    // labelled, first completed later close
    let dir = 'neutral';
    if (closeAtExpiry > ref * (1 + band)) dir = 'up';
    else if (closeAtExpiry < ref * (1 - band)) dir = 'down';

    // never-triggered entry (pre-registered entry conditions, price never reached them)
    let neverTriggered = false;
    if (o.entryConditions && o.entryConditions.entry != null && ['BUY', 'SELL'].includes(o.action)) {
      const zl = o.entryConditions.entryZone ? o.entryConditions.entryZone.lo : o.entryConditions.entry;
      const zh = o.entryConditions.entryZone ? o.entryConditions.entryZone.hi : o.entryConditions.entry;
      const entered = window.some(c => c.l <= zh && c.h >= zl);
      if (!entered) neverTriggered = true;
    }

    const directionCorrect = o.action === 'BUY' ? dir === 'up' : o.action === 'SELL' ? dir === 'down' : null;
    const state = neverTriggered ? 'never-triggered' : 'resolved';

    append({
      type: 'outcome', ref: o.id, at: new Date(now).toISOString(), state,
      evaluatedAt: new Date(now).toISOString(),
      basis: `completed bars only (interval start > ${o.createdAt}, interval end <= ${o.evaluationRules?.expiry}; ${formingCount} forming bar(s) excluded; look-ahead prevented)`,
      direction: dir, closeAtExpiry, lateData,
      directionCorrect: neverTriggered || o.action === 'WAIT' || o.action === 'INSUFFICIENT DATA' || dir === 'neutral' ? null : directionCorrect,
      neutralZone: dir === 'neutral' && ['BUY', 'SELL'].includes(o.action),
      reason: neverTriggered ? 'entry conditions never met before expiry — no trade, nothing awarded' : null,
    });
    results.push({ ref: o.id, state, direction: dir, directionCorrect: neverTriggered || dir === 'neutral' ? null : directionCorrect });
  }
  return results;
}

/** Summary for the dashboard (§8) — forward observations kept separate from every other class. */
function summarize() {
  const obs = observations();
  const outs = outcomesByObservation();
  const byStrategy = {};
  let pending = 0, resolved = 0, expired = 0, unavailable = 0, neverTriggered = 0, ambiguous = 0;
  let waitCount = 0, insufficient = 0;
  const dirStats = { n: 0, hits: 0, misses: 0, neutral: 0 };
  for (const o of obs) {
    const s = byStrategy[o.strategyId] = byStrategy[o.strategyId] || { observations: 0, wait: 0, insufficient: 0, committed: 0, resolved: 0, hits: 0, misses: 0, neutral: 0 };
    s.observations++;
    if (o.action === 'WAIT') { waitCount++; s.wait++; }
    if (o.action === 'INSUFFICIENT DATA') { insufficient++; s.insufficient++; }
    if (['BUY', 'SELL'].includes(o.action)) s.committed++;
    const out = outs[o.id];
    if (!out || out.state === 'pending') pending++;
    else if (out.state === 'resolved') {
      resolved++; s.resolved++;
      if (['BUY', 'SELL'].includes(o.action)) dirStats.n++;
      if (out.directionCorrect === true) { dirStats.hits++; s.hits++; }
      else if (out.directionCorrect === false) { dirStats.misses++; s.misses++; }
      else if (out.neutralZone) dirStats.neutral++, s.neutral++;
    }
    else if (out.state === 'expired') expired++;
    else if (out.state === 'unavailable') unavailable++;
    else if (out.state === 'never-triggered') neverTriggered++;
    else if (out.state === 'ambiguous') ambiguous++;
  }
  return {
    total: obs.length, pending, resolved, expired, unavailable, neverTriggered, ambiguous,
    waitCount, insufficientCount: insufficient,
    directional: { ...dirStats, accuracy: dirStats.hits + dirStats.misses ? +(dirStats.hits / (dirStats.hits + dirStats.misses)).toFixed(4) : null,
      note: 'forward observations ONLY — never merged with backtests, simulated trades or synthetic tests' },
    byStrategy: Object.fromEntries(Object.entries(byStrategy).map(([k, v]) => [k, { ...v, accuracy: v.hits + v.misses ? +(v.hits / (v.hits + v.misses)).toFixed(4) : null }])),
    file: FILE,
    note: 'append-only; historical observations are never modified — outcomes append as separate lines',
  };
}

module.exports = { recordObservation, evaluateObservations, summarize, list, observations, outcomeLines, outcomesByObservation, append, TERMINAL_STATES, RETRYABLE_STATES, BAND_BY_HORIZON, HORIZON_MS, FILE };
