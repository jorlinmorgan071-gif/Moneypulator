/**
 * Market-data provider — Yahoo Finance chart v8 (query1.finance.yahoo.com).
 *
 * WHY THIS PROVIDER (directive §3 — chosen from an actual probe, see docs/M2_REPORT.md):
 *   - No API key, no credentials -> usable server-side without secrets.
 *   - Native OHLCV candles at 1m/2m/5m/15m/30m/60m/1d (+1wk/1mo); we aggregate 60m->4h
 *     locally (Yahoo has NO native 4h interval — labelled honestly).
 *   - Latest quote, exchange name, exchange timezone, instrument type, currency in `chart.meta`.
 *
 * HONEST LIMITATIONS (surfaced in every lineage object):
 *   - UNOFFICIAL endpoint: no SLA, no documented rate limit; can break or be throttled.
 *   - FX quotes are indicative spot (no bid/ask, no spread) and delay is UNVERIFIED.
 *   - Equity data is consolidated-tape, typically delayed; not exchange-licensed.
 *   - `dataClass` never claims "live" without qualification: unverified delay is always stated.
 *
 * Point-in-time rule: candles carry provider timestamps; nothing here forecasts.
 */
'use strict';

const BASE = process.env.YAHOO_CHART_BASE || 'https://query1.finance.yahoo.com';
const UA = process.env.YAHOU_UA || 'Mozilla/5.0 (X11; Linux x86_64) MoneypulatorResearch/2.0';

const INTERVAL_PARAM = {           // M2 timeframe -> Yahoo interval + default range (kept conservative)
  '1m': { interval: '1m', range: '1d' },
  '5m': { interval: '5m', range: '5d' },
  '15m': { interval: '15m', range: '5d' },
  '1h': { interval: '60m', range: '1mo' },
  '4h': { interval: '60m', range: '3mo', aggregate: 4 },   // 4x60m -> 4h, UTC-aligned buckets
  '1d': { interval: '1d', range: '1y' },
};
const TF_MINUTES = { '1m': 1, '5m': 5, '15m': 15, '1h': 60, '4h': 240, '1d': 1440 };

const CACHE_TTL_MS = 5 * 60 * 1000;   // candles cached 5 min
const cache = new Map();
let lastCall = 0;

async function getJSON(url, timeoutMs = 15000) {
  const wait = Math.max(0, 400 - (Date.now() - lastCall));  // politeness spacing ~2 req/s
  if (wait) await new Promise(r => setTimeout(r, wait));
  lastCall = Date.now();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': UA, Accept: 'application/json' } });
    const body = await res.text();
    clearTimeout(t);
    if (res.status === 429) return { status: 'rate-limited', httpStatus: 429 };
    if (!res.ok) return { status: 'error', httpStatus: res.status, body: body.slice(0, 200) };
    try { return { status: 'ok', data: JSON.parse(body) }; }
    catch { return { status: 'error', httpStatus: res.status, body: 'malformed JSON' }; }
  } catch (e) {
    clearTimeout(t);
    return { status: 'error', httpStatus: 0, body: e.name === 'AbortError' ? 'timeout' : e.message };
  }
}

/** Aggregate N consecutive shorter bars into one UTC-aligned bucket (for 4h from 60m). */
function aggregate(candles, factor, bucketMs) {
  if (factor <= 1) return candles;
  const out = [];
  let cur = null, curKey = null;
  for (const c of candles) {
    const key = Math.floor(c.t / bucketMs);
    if (cur && key === curKey) {
      cur.h = Math.max(cur.h, c.h); cur.l = Math.min(cur.l, c.l);
      cur.c = c.c; cur.v = (cur.v || 0) + (c.v || 0);
    } else {
      if (cur) out.push(cur);
      cur = { t: key * bucketMs, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v ?? null };
      curKey = key;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * Classify the data honestly (directive §3: live / delayed / reference / synthetic).
 * Yahoo's delay is undocumented for this endpoint -> never an unqualified "live".
 */
function classifyData({ quoteAgeMs, instrumentType }) {
  const min = Math.round(quoteAgeMs / 60000);
  if (min <= 10) return {
    dataClass: 'live',
    dataClassLabel: `live (unofficial endpoint — delay unverified${instrumentType === 'CURRENCY' ? '; FX indicative spot' : ''})`,
    quoteAgeMinutes: min,
  };
  if (min <= 1440) return { dataClass: 'delayed', dataClassLabel: `delayed (last update ${min} minutes ago)`, quoteAgeMinutes: min };
  return { dataClass: 'delayed', dataClassLabel: `delayed (last update ${(min / 1440).toFixed(1)} days ago)`, quoteAgeMinutes: min };
}

/** Session status — DERIVED, never claimed as exchange-confirmed. */
function sessionStatus(meta, nowMs = Date.now()) {
  const tz = meta.exchangeTimezoneName || null;
  const last = (meta.regularMarketTime || 0) * 1000;
  const ageMin = Math.round((nowMs - last) / 60000);
  if (meta.instrumentType === 'CURRENCY') {
    const dow = new Date(nowMs).getUTCDay();
    const closed = dow === 0 || dow === 6;   // FX ~24/5
    return { market: closed ? 'closed (weekend — FX trades weekdays)' : 'open (24h weekday market)', estimated: true, basis: 'FX 24/5 convention + quote age', quoteAgeMinutes: ageMin, timezone: tz };
  }
  return {
    market: ageMin <= 15 ? 'likely open (fresh quotes; hours estimated from exchange timezone)' : ageMin <= 3660 ? 'likely outside regular hours or delayed (quote age > 15 min)' : 'closed or stale feed (quote age > 1 day)',
    estimated: true, basis: 'quote-age heuristic — NOT exchange-confirmed; exchange calendar not available keyless',
    quoteAgeMinutes: ageMin, timezone: tz,
  };
}

/**
 * Get OHLCV candles for a Yahoo symbol at an M2 timeframe.
 * @returns { status, symbol, timeframe, candles:[{t,o,h,l,c,v}], count, first/last timestamps,
 *             quote, session, dataClass, lineage }
 */
async function getCandles(yahooSymbol, timeframe) {
  const spec = INTERVAL_PARAM[timeframe];
  if (!spec) return { status: 'bad-request', error: `unsupported timeframe ${timeframe}` };
  const key = `${yahooSymbol}|${timeframe}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    return { ...hit.value, lineage: { ...hit.value.lineage, cached: true, retrievedAt: new Date().toISOString() } };
  }
  const url = `${BASE}/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?interval=${spec.interval}&range=${spec.range}&includePrePost=false&events=div%2Csplit`;
  const r = await getJSON(url);
  const lineage = {
    provider: 'yahoo-chart-v8',
    source: `Yahoo Finance chart v8 (${BASE}) — UNOFFICIAL endpoint, no SLA`,
    retrievedAt: new Date().toISOString(),
    interval: spec.interval + (spec.aggregate ? ` aggregated x${spec.aggregate} to ${timeframe} (UTC-aligned; provider has no native 4h)` : ''),
    range: spec.range,
    coverage: 'OHLCV candles; volume where the venue reports it; no bid/ask, no spread',
    status: r.status === 'ok' ? 'real' : 'unavailable',
    error: r.status === 'ok' ? null : `${r.status}${r.httpStatus ? ` HTTP ${r.httpStatus}` : ''}${r.body ? `: ${r.body}` : ''}`,
    cached: false,
  };
  if (r.status !== 'ok') return { status: r.status === 'error' && r.httpStatus === 404 ? 'unknown-symbol' : 'unavailable', timeframe, lineage, candles: [], quote: null, session: null, dataClass: null };

  const result = r.data?.chart?.result?.[0];
  const meta = result?.meta || {};
  const ts = result?.timestamp || [];
  const q = result?.indicators?.quote?.[0] || {};
  let candles = [];
  for (let i = 0; i < ts.length; i++) {
    if (q.close?.[i] == null || q.open?.[i] == null) continue;
    candles.push({ t: ts[i] * 1000, o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i], v: q.volume?.[i] ?? null });
  }
  if (spec.aggregate) {
    const bucketMs = TF_MINUTES[timeframe] * 60000;
    lineage.nativeInterval = false;
    candles = aggregate(candles, spec.aggregate, bucketMs);
  }
  const quoteAgeMs = Math.max(0, Date.now() - (meta.regularMarketTime || ts[ts.length - 1] || 0) * 1000);
  const value = {
    status: candles.length ? 'ok' : 'empty',
    symbol: meta.symbol || yahooSymbol,
    timeframe,
    candles,
    count: candles.length,
    firstT: candles.length ? new Date(candles[0].t).toISOString() : null,
    lastT: candles.length ? new Date(candles[candles.length - 1].t).toISOString() : null,
    quote: {
      price: meta.regularMarketPrice ?? null,
      previousClose: meta.chartPreviousClose ?? meta.previousClose ?? null,
      currency: meta.currency || null,
      exchange: meta.exchangeName || null,
      instrumentType: meta.instrumentType || null,
      quoteTime: meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000).toISOString() : null,
      bid: null, ask: null, spread: null,
      note: 'bid/ask and spread NOT provided by this endpoint — left null, never invented',
    },
    session: sessionStatus(meta),
    dataClass: classifyData({ quoteAgeMs, instrumentType: meta.instrumentType }),
    lineage,
  };
  if (value.status === 'ok') cache.set(key, { at: Date.now(), value });
  return value;
}

/** Raw chart-URL fetch exposed for the M3 validation lab (period/range history). */
async function _rawChart(url) {
  return getJSON(url);
}

module.exports = { getCandles, INTERVAL_PARAM, classifyData, sessionStatus, aggregate, _rawChart };
