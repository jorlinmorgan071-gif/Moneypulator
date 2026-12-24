/**
 * MONEYPULATOR M2 — trading-intent conversation (directive §6).
 *
 * Establishes, BEFORE any proposal is generated:
 *   - intended holding duration (scalping / intraday / swing / custom)
 *   - whether the user wants a general outlook or an entry proposal
 *   - whether an existing position is open (direction)
 *   - risk tolerance / risk budget — only when position sizing is requested
 *
 * RULES:
 *   - Ask ONLY for missing information. Fields already answered are never re-asked
 *     (the remembered answers carry over between steps of the same analysis session).
 *   - If the available data resolution cannot support the requested horizon, the caller
 *     must explain the limitation and return WAIT or INSUFFICIENT DATA (see engine).
 */
'use strict';

const HORIZONS = [
  { key: 'scalping', label: 'Scalping', hint: 'minutes (needs 1m–5m data)', question: 'Are you planning to hold this for minutes?' },
  { key: 'intraday', label: 'Intraday', hint: 'minutes to hours, within the trading day', question: 'Are you planning to hold this for minutes, hours or within the trading day?' },
  { key: 'swing', label: 'Swing', hint: 'several days to a few weeks', question: 'Are you planning to hold this for several days or more?' },
  { key: 'custom', label: 'Custom', hint: 'user-defined horizon', question: 'What holding period do you have in mind?' },
];
const INTENTS = [
  { key: 'outlook', label: 'General outlook' },
  { key: 'entry', label: 'Entry proposal' },
  { key: 'entry-sizing', label: 'Entry proposal + position sizing' },
];
const POSITIONS = [
  { key: 'none', label: 'No open position' },
  { key: 'long', label: 'Existing LONG position' },
  { key: 'short', label: 'Existing SHORT position' },
];

/**
 * Which required intent fields are still missing, with the exact question to ask.
 * `answered` = { horizon, intent, existingPosition, riskBudgetPct } — anything already
 * answered (with a valid value) is not asked again.
 */
function missingIntents(answered = {}) {
  const missing = [];
  const valid = {
    horizon: HORIZONS.some(h => h.key === answered.horizon),
    intent: INTENTS.some(i => i.key === answered.intent),
    existingPosition: POSITIONS.some(p => p.key === answered.existingPosition),
    riskBudgetPct: answered.riskBudgetPct != null && Number(answered.riskBudgetPct) > 0 && Number(answered.riskBudgetPct) <= 100,
  };
  if (!valid.horizon) {
    const h = HORIZONS.find(x => x.key === answered.horizon);
    missing.push({ field: 'horizon', question: (h && h.question) || HORIZONS[1].question, options: HORIZONS.map(x => ({ value: x.key, label: x.label, hint: x.hint })) });
  }
  if (!valid.intent) {
    missing.push({ field: 'intent', question: 'Do you want a general market outlook, or a specific entry proposal?', options: INTENTS.map(x => ({ value: x.key, label: x.label })) });
  }
  if (!valid.existingPosition) {
    missing.push({ field: 'existingPosition', question: 'Do you currently hold a position in this instrument?', options: POSITIONS.map(x => ({ value: x.key, label: x.label })) });
  }
  // risk budget: only when sizing is requested
  if (answered.intent === 'entry-sizing' && !valid.riskBudgetPct) {
    missing.push({ field: 'riskBudgetPct', question: 'What risk budget do you want to size with (percent of account risked on this trade)?', options: null, numeric: { min: 0.01, max: 100, unit: '% of account' } });
  }
  return missing;
}

/**
 * Can the retrieved data support the requested horizon? (directive §6 last paragraph)
 * @param {string} horizon
 * @param {object} timeframesStatus { '1m': 'ok'|..., '5m': ..., '15m':..., '1h':..., '4h':..., '1d':... }
 */
function horizonSupport(horizon, timeframesStatus) {
  const ok = tf => timeframesStatus[tf] === 'ok';
  const checks = {
    scalping: { need: ['1m', '5m'], ok: ok('5m') || ok('1m'), limitation: 'scalping needs 1m–5m candles; the feed did not return them (FX via the keyless provider starts at 5m and 1m is equity-only) — an honest WAIT or INSUFFICIENT DATA is returned instead of a daily-data guess' },
    intraday: { need: ['5m', '15m', '1h'], ok: ok('15m') || ok('5m') || ok('1h'), limitation: 'intraday horizons need intraday candles; none of 5m/15m/1h returned data' },
    swing: { need: ['1h', '4h', '1d'], ok: ok('1d') || ok('4h') || ok('1h'), limitation: 'swing horizons need at least 1d/4h/1h candles; none returned data' },
    custom: { need: ['any'], ok: Object.values(timeframesStatus).some(s => s === 'ok'), limitation: 'no data returned at all for this instrument' },
  };
  const c = checks[horizon] || checks.custom;
  return { supported: c.ok, need: c.need, limitation: c.ok ? null : c.limitation };
}

module.exports = { missingIntents, horizonSupport, HORIZONS, INTENTS, POSITIONS };
