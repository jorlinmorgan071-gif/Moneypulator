/**
 * News provider — GDELT DOC 2.0 (no key) with 5s rate-limit spacing, retry/backoff and
 * a 10-minute response cache. Returns articles with URL, publisher, publication and
 * retrieval times. Labelled as a global English-language news INDEX, not analysis;
 * news is not assumed causal or directional.
 */
'use strict';

const MIN_INTERVAL_MS = 5500;          // GDELT asks for one request / 5s
const CACHE_TTL_MS = 10 * 60 * 1000;   // cache pair queries for 10 min
let lastCall = 0;
const cache = new Map();

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function gdeltTime(iso) {
  const m = String(iso).match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : null;
}

async function fetchNewsRaw(query, maxRecords) {
  const q = encodeURIComponent(query);
  const url = `https://api.gdeltproject.org/api/v2/doc/doc?query=${q}&mode=artlist&format=json&maxrecords=${maxRecords}&sort=datedesc`;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      // rate-limit spacing (GDELT: one request / 5s)
      const wait = MIN_INTERVAL_MS - (Date.now() - lastCall);
      if (wait > 0) await sleep(wait);
      lastCall = Date.now();
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 15000);
      const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
      const body = await res.text();
      clearTimeout(t);
      if (res.status === 429 && attempt === 1) {   // rate-limited: back off once
        await sleep(8000); lastCall = Date.now();
        continue;
      }
      if (!res.ok) return { status: 'unavailable', error: `HTTP ${res.status}: ${body.slice(0, 120)}` };
      let data;
      try { data = JSON.parse(body); } catch { return { status: 'unavailable', error: 'malformed JSON from GDELT (possibly rate-limit page)' }; }
      const arts = (data.articles || []).map(a => ({
        title: (a.title || '').trim(),
        url: a.url,
        publisher: a.domain || null,
        publishedAt: gdeltTime(a.seendate),
        retrievedAt: new Date().toISOString(),
      })).filter(a => a.title && a.url);
      return { status: arts.length ? 'ok' : 'empty', articles: arts };
    } catch (e) {
      if (attempt === 1) { await sleep(4000); continue; }
      return { status: 'unavailable', error: e.name === 'AbortError' ? 'timeout' : e.message };
    }
  }
  return { status: 'unavailable', error: 'rate-limited (429) after retry' };
}

/** Cached news for a pair, e.g. EUR/USD -> "EUR USD forex". */
async function pairNews(from, to) {
  const key = `${from}/${to}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    return { lineage: { ...hit.lineage, cached: true, retrievedAt: new Date().toISOString() }, articles: hit.articles };
  }
  const r = await fetchNewsRaw(`(${from} ${to}) forex`, 6);
  const lineage = {
    provider: 'gdelt',
    source: 'GDELT 2.0 Document API — global English-language news index',
    retrievedAt: new Date().toISOString(),
    delayLabel: 'index updates ~15 min; publication times per article',
    coverage: 'not an editorial selection; headlines are not verified claims; news is not assumed causal',
    status: r.status === 'ok' ? 'real' : 'unavailable',
    error: r.error || null,
    cached: false,
  };
  if (r.status === 'ok') cache.set(key, { at: Date.now(), articles: r.articles, lineage });
  return { lineage, articles: r.status === 'ok' ? r.articles : [] };
}

module.exports = { pairNews, fetchNewsRaw };
