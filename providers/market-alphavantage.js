/**
 * OPTIONAL FALLBACK market-data provider — Alpha Vantage (needs ALPHAVANTAGE_API_KEY).
 *
 * WHY FALLBACK, NOT PRIMARY (directive §3 — probe-verified):
 *   - Requires an API key even for evaluation; free tier is 25 requests/DAY (5/min) —
 *     far too tight for multi-timeframe analysis (6 timeframes = 6+ calls per analysis).
 *   - FX intraday (FX_INTRADAY) is a PREMIUM endpoint — not usable on the free tier.
 *   - With no key configured the adapter returns an explicit `unavailable` state —
 *     never fake data (directive: "If credentials are required, implement environment
 *     configuration and an honest unavailable state").
 *
 * Supported WITH a key: equity intraday 1/5/15/30/60min + daily + global quote; FX daily.
 * Never supported here: 4h (no native interval), bid/ask, FX intraday (premium).
 */
'use strict';

const BASE = 'https://www.alphavantage.co/query';
const KEY = () => process.env.ALPHAVANTAGE_API_KEY || '';

const TF_MAP = {
  '1m': { fn: 'TIME_SERIES_INTRADAY', interval: '1min' },
  '5m': { fn: 'TIME_SERIES_INTRADAY', interval: '5min' },
  '15m': { fn: 'TIME_SERIES_INTRADAY', interval: '15min' },
  '1h': { fn: 'TIME_SERIES_INTRADAY', interval: '60min' },
  '4h': null,                       // no native 4h interval — honest refusal
  '1d': { fn: 'daily' },            // equity daily vs FX daily resolved by class
};

async function getJSON(params, timeoutMs = 15000) {
  const url = `${BASE}?${new URLSearchParams(params).toString()}`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
    const body = await res.text();
    clearTimeout(t);
    if (!res.ok) return { status: 'error', httpStatus: res.status, body: body.slice(0, 200) };
    try { return { status: 'ok', data: JSON.parse(body) }; }
    catch { return { status: 'error', httpStatus: res.status, body: 'malformed JSON' }; }
  } catch (e) {
    clearTimeout(t);
    return { status: 'error', httpStatus: 0, body: e.name === 'AbortError' ? 'timeout' : e.message };
  }
}

const notConfigured = timeframe => ({
  status: 'unavailable',
  timeframe,
  lineage: {
    provider: 'alphavantage', source: 'Alpha Vantage (fallback — NOT configured)',
    retrievedAt: new Date().toISOString(),
    status: 'unavailable',
    error: 'ALPHAVANTAGE_API_KEY is not set — fallback inactive. Configure it server-side (never in the frontend) to enable. Free tier: 25 requests/day.',
    coverage: 'with key: equity intraday 1–60min + daily + quote; FX daily. FX intraday is premium; 4h unsupported.',
  },
  candles: [], quote: null, session: null, dataClass: null,
});

/** Parse AV "Time Series" maps into candles. keyFormatIn is either a date or datetime string. */
function parseSeries(data, seriesKey) {
  const series = data[seriesKey];
  if (!series) return [];
  return Object.entries(series).map(([stamp, v]) => ({
    t: new Date(stamp.includes(' ') ? stamp.replace(' ', 'T') + 'Z' : stamp + 'T00:00:00Z').getTime(),
    o: parseFloat(v['1. open']), h: parseFloat(v['2. high']),
    l: parseFloat(v['3. low']), c: parseFloat(v['4. close']),
    v: v['5. volume'] != null ? parseFloat(v['5. volume']) : null,
  })).filter(c => isFinite(c.c)).sort((a, b) => a.t - b.t);
}

/**
 * Get OHLCV candles. `instrument` = { class, normalized, avSymbol (equity ticker or from/to currencies) }.
 */
async function getCandles(instrument, timeframe) {
  if (!KEY()) return notConfigured(timeframe);
  const spec = TF_MAP[timeframe];
  const lineage = {
    provider: 'alphavantage', source: 'Alpha Vantage (fallback tier)',
    retrievedAt: new Date().toISOString(),
    coverage: `timeframe ${timeframe}; volume where reported; no bid/ask; free tier 25 req/day`,
    status: 'real', error: null, cached: false,
  };
  if (!spec) {
    lineage.status = 'unsupported';
    lineage.error = 'Alpha Vantage has no native 4h interval — refused rather than fabricated';
    return { status: 'unsupported', timeframe, lineage, candles: [], quote: null, session: null, dataClass: null };
  }
  let params;
  if (instrument.class === 'fx') {
    if (timeframe !== '1d') {
      lineage.status = 'unsupported';
      lineage.error = 'FX intraday is a PREMIUM Alpha Vantage endpoint — refused on the fallback tier';
      return { status: 'unsupported', timeframe, lineage, candles: [], quote: null, session: null, dataClass: null };
    }
    params = { function: 'FX_DAILY', from_symbol: instrument.normalized.slice(0, 3), to_symbol: instrument.normalized.slice(3), apikey: KEY() };
  } else if (instrument.class === 'equity') {
    params = spec.fn === 'daily'
      ? { function: 'TIME_SERIES_DAILY', symbol: instrument.normalized, outputsize: 'full', apikey: KEY() }
      : { function: spec.fn, symbol: instrument.normalized, interval: spec.interval, outputsize: 'compact', apikey: KEY() };
  } else {
    lineage.status = 'unsupported';
    lineage.error = `asset class ${instrument.class} not covered by this fallback adapter`;
    return { status: 'unsupported', timeframe, lineage, candles: [], quote: null, session: null, dataClass: null };
  }
  const r = await getJSON(params);
  if (r.status !== 'ok') { lineage.status = 'unavailable'; lineage.error = `HTTP ${r.httpStatus}: ${r.body}`; return { status: 'unavailable', timeframe, lineage, candles: [], quote: null, session: null, dataClass: null }; }
  if (r.data.Note || r.data.Information || r.data['Error Message']) {
    lineage.status = 'unavailable';
    lineage.error = String(r.data.Note || r.data.Information || r.data['Error Message']).slice(0, 160);
    return { status: 'unavailable', timeframe, lineage, candles: [], quote: null, session: null, dataClass: null };
  }
  const seriesKey = Object.keys(r.data).find(k => /Time Series/i.test(k));
  const candles = parseSeries(r.data, seriesKey);
  const last = candles[candles.length - 1];
  return {
    status: candles.length ? 'ok' : 'empty',
    timeframe,
    candles,
    count: candles.length,
    quote: last ? { price: last.c, currency: null, quoteTime: new Date(last.t).toISOString(), bid: null, ask: null, spread: null, note: 'close of the last candle — not a live quote' } : null,
    session: null,
    dataClass: { dataClass: 'delayed', dataClassLabel: 'delayed (Alpha Vantage end-of-bar data; 15–20 min typical)', quoteAgeMinutes: null },
    lineage: { ...lineage, interval: timeframe },
  };
}

module.exports = { getCandles, isConfigured: () => !!KEY(), TF_MAP };
