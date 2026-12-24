/**
 * MONEYPULATOR M2 — provider-independent market-data layer (directive §3).
 *
 * Public API (UI/backend never talk to a provider directly):
 *   resolveInstrument(raw)         -> { class, normalized, display, yahooSymbol, error? }
 *   getMarketData(rawInstrument)    -> multi-timeframe candles + quote + session + lineage
 *
 * Routing: PRIMARY Yahoo chart v8 (keyless) -> OPTIONAL fallback Alpha Vantage
 * (env ALPHAVANTAGE_API_KEY) -> explicit unavailable. Frankfurter remains a DAILY
 * REFERENCE layer for FX (kept from M1; used for reconciliation, never as "live").
 *
 * Data classification rule: every timeframe result carries dataClass in
 * {live, delayed, reference, synthetic} with an honest qualifier; missing candles are
 * NEVER fabricated and a failed timeframe is labelled unavailable — analysis proceeds
 * with the timeframes that did return data.
 */
'use strict';

const { classifyInstrument, toYahooSymbol, displayInstrument } = require('./symbols');
const yahoo = require('../providers/market-yahoo');
const alphavantage = require('../providers/market-alphavantage');

/** M2 timeframes in order low -> high (§4). */
const TIMEFRAMES = ['1m', '5m', '15m', '1h', '4h', '1d'];
/** Which timeframes can be expected per class (docs; actual availability verified per call). */
const TF_SUPPORT = {
  yahoo: { fx: ['5m', '15m', '1h', '4h', '1d'], equity: ['1m', '5m', '15m', '1h', '4h', '1d'], index: ['1h', '4h', '1d'], crypto: ['5m', '15m', '1h', '4h', '1d'], metal: ['1h', '4h', '1d'] },
  alphavantage: { equity: ['1m', '5m', '15m', '1h', '1d'], fx: ['1d'] },
};

function resolveInstrument(raw) {
  const c = classifyInstrument(raw);
  if (!c.normalized) return { ok: false, error: `instrument "${raw || ''}" could not be parsed — enter it manually (e.g. EURUSD or AAPL)`, class: 'unknown', normalized: null };
  return {
    ok: true, class: c.class, normalized: c.normalized,
    display: displayInstrument(c.normalized, c.class),
    yahooSymbol: toYahooSymbol(c.normalized, c.class),
    detail: c.detail,
  };
}

async function timeframeOnce(inst, tf) {
  // primary
  const y = await yahoo.getCandles(inst.yahooSymbol, tf);
  if (y.status === 'ok') return { ...y, via: 'yahoo' };
  // optional fallback (only for classes/timeframes AV supports)
  const avOk = TF_SUPPORT.alphavantage[inst.class]?.includes(tf);
  if (alphavantage.isConfigured() && avOk) {
    const av = await alphavantage.getCandles(inst, tf);
    if (av.status === 'ok') return { ...av, via: 'alphavantage' };
    return { status: av.status, timeframe: tf, via: 'alphavantage', lineage: av.lineage, candles: [], quote: null, session: null, dataClass: null };
  }
  return { status: y.status, timeframe: tf, via: 'yahoo', lineage: y.lineage, candles: [], quote: null, session: null, dataClass: null };
}

/**
 * Retrieve multi-timeframe market data for one instrument.
 * @param {object} opts { instrument, timeframes?: ['5m',...] (default: class-appropriate set) }
 * @returns { status: 'ok'|'insufficient'|'unavailable', instrument, timeframes: {tf: result}, quote, session, notes }
 */
async function getMarketData(rawInstrument, opts = {}) {
  const inst = resolveInstrument(rawInstrument);
  if (!inst.ok) {
    return { status: 'unavailable', instrument: { raw: rawInstrument, class: 'unknown' }, error: inst.error, timeframes: {}, quote: null, session: null, notes: ['instrument could not be resolved — no data fetched'] };
  }
  const tfs = opts.timeframes && opts.timeframes.length ? opts.timeframes : TF_SUPPORT.yahoo[inst.class];
  const requested = TIMEFRAMES.filter(tf => tfs.includes(tf));

  const results = await Promise.all(requested.map(tf => timeframeOnce(inst, tf)));
  const timeframes = {};
  results.forEach((r, i) => { timeframes[requested[i]] = r; });

  const okCount = requested.filter(tf => timeframes[tf].status === 'ok').length;
  // best quote: prefer the lowest timeframe that returned one (freshest)
  let quote = null, session = null;
  for (const tf of requested) {
    const r = timeframes[tf];
    if (r.status === 'ok' && r.quote?.price != null) { quote = { ...r.quote, timeframe: tf, dataClass: r.dataClass }; session = r.session; break; }
  }
  const notes = [];
  requested.filter(tf => timeframes[tf].status !== 'ok')
    .forEach(tf => notes.push(`${tf}: ${timeframes[tf].status} — ${timeframes[tf].lineage?.error || 'no candles returned'}`));
  if (okCount === 0) notes.push('NO timeframe returned candles — analysis cannot proceed on market data (INSUFFICIENT DATA will be returned, not fabricated).');
  if (inst.class === 'fx') notes.push('FX quotes from the primary provider are indicative spot; bid/ask and spread are NOT available keyless — labelled, not invented.');

  return {
    status: okCount > 0 ? 'ok' : 'unavailable',
    instrument: inst,
    requestedTimeframes: requested,
    timeframes,
    quote, session,
    notes,
  };
}

module.exports = { resolveInstrument, getMarketData, TIMEFRAMES, TF_SUPPORT };
