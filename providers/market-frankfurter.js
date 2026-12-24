/**
 * Market data provider — Frankfurter (ECB daily FX fixings, no key).
 * Limitations (labelled in lineage): daily ECB reference rates, no bid/ask, no intraday candles,
 * no weekend data. All responses carry explicit source/timestamp/delay lineage.
 */
'use strict';

const BASE = 'https://api.frankfurter.app';

async function getJSON(url, timeoutMs = 12000) {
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

/** Fallback single-rate source when the primary is down (labelled in lineage). */
async function fallbackLatest(from, to) {
  const r = await getJSON(`https://open.er-api.com/v6/latest/${from}`);
  if (r.status !== 'ok') return null;
  const rate = r.data?.rates?.[to];
  const asOf = r.data?.time_last_update_unix ? new Date(r.data.time_last_update_unix * 1000).toISOString().slice(0, 10) : null;
  return (typeof rate === 'number') ? { rate, asOf, source: 'exchangerate-api.com (open endpoint)' } : null;
}

/** Latest rate for a pair + lineage (with labelled fallback source). */
async function latestRate(from, to) {
  const r = await getJSON(`${BASE}/latest?from=${from}&to=${to}`);
  const lineage = {
    provider: 'frankfurter', source: 'European Central Bank reference rates (via Frankfurter API)',
    retrievedAt: new Date().toISOString(),
    delayLabel: 'daily ECB fixing (previous business day)',
    coverage: 'daily only, no bid/ask, no intraday candles',
    status: r.status === 'ok' ? 'real-delayed' : 'unavailable',
    error: r.status === 'ok' ? null : `HTTP ${r.httpStatus}: ${r.body}`,
  };
  if (r.status !== 'ok') {
    const fb = await fallbackLatest(from, to);
    if (fb) {
      return { lineage: { ...lineage, status: 'real-delayed', source: fb.source, error: `primary unavailable (${lineage.error}); used fallback`, fallback: true }, rate: fb.rate, asOf: fb.asOf, base: from, unit: from };
    }
    return { lineage, rate: null, asOf: null };
  }
  const rate = r.data.rates?.[to];
  const asOf = r.data.date || null;
  if (typeof rate !== 'number' || !asOf) {
    lineage.status = 'unavailable';
    lineage.error = 'response missing rate/date';
    return { lineage, rate: null, asOf: null };
  }
  return { lineage, rate, asOf, base: r.data.base, unit: from };
}

/** ~90-day series for deterministic feature computation. */
async function rateSeries(from, to, days = 90) {
  const end = new Date();
  const start = new Date(end.getTime() - days * 864e5);
  const iso = d => d.toISOString().slice(0, 10);
  const r = await getJSON(`${BASE}/${iso(start)}..${iso(end)}?from=${from}&to=${to}`);
  const lineage = {
    provider: 'frankfurter', source: 'ECB reference rates (Frankfurter time series)',
    retrievedAt: new Date().toISOString(),
    delayLabel: 'daily ECB fixing',
    coverage: `${days}-day window of daily observations`,
    status: r.status === 'ok' ? 'real-delayed' : 'unavailable',
    error: r.status === 'ok' ? null : `HTTP ${r.httpStatus}: ${r.body}`,
  };
  if (r.status !== 'ok') return { lineage, series: [] };
  const entries = Object.entries(r.data.rates || {})
    .map(([date, o]) => ({ date, rate: o[to] }))
    .filter(x => typeof x.rate === 'number')
    .sort((a, b) => a.date.localeCompare(b.date));
  return { lineage, series: entries };
}

/** Deterministic trend/vol features from the daily series (simple baselines per directive §6). */
function computeFeatures(series) {
  if (!series || series.length < 5) return null;
  const v = series.map(x => x.rate);
  const n = v.length;
  const last = v[n - 1];
  const window = v.slice(-20);
  const mean20 = window.reduce((s, x) => s + x, 0) / window.length;
  const rets = v.map((x, i) => i ? x / v[i - 1] - 1 : 0).slice(1);
  const sd = Math.sqrt(rets.reduce((s, x) => s + x * x, 0) / rets.length);
  const hi90 = Math.max(...v), lo90 = Math.min(...v);
  const hiPos = v.indexOf(hi90), loPos = v.indexOf(lo90);
  const upBias = last > mean20;
  return {
    asOf: series[n - 1].date,
    latest: last,
    mean20: +mean20.toFixed(6),
    devFrom20: +(last / mean20 - 1).toFixed(4),
    hi90, lo90,
    daysSinceHi: n - 1 - hiPos,
    daysSinceLo: n - 1 - loPos,
    dailyVol: +sd.toFixed(6),
    trend: upBias ? 'above 20d mean' : 'below 20d mean',
    obsCount: n,
    lastDate: series[n - 1].date,
  };
}

module.exports = { latestRate, rateSeries, computeFeatures };
