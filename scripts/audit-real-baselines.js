/**
 * M4 §1 AUDIT part 2 — real-data verification of the leak + canonical per-forecast export.
 * Fetches real EURUSD=X 1h candles, runs the M3 lab, and dumps every TEST-window forecast row
 * (engine action/net, every baseline's own prediction, realized dir, timestamps) using the
 * LAB'S OWN row grid (split.cal[0] + k*stepBars) so the export matches the lab exactly.
 */
'use strict';
const fs = require('fs');

const UA = 'Mozilla/5.0 (X11; Linux x86_64) MoneypulatorResearch/4.0';

async function fetchCandles(symbol, interval, range) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&range=${range}&includePrePost=false`;
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${symbol}`);
  const d = await res.json();
  const r = d?.chart?.result?.[0];
  const ts = r?.timestamp || [];
  const q = r?.indicators?.quote?.[0] || {};
  const out = [];
  for (let i = 0; i < ts.length; i++) {
    if (q.close?.[i] == null || q.open?.[i] == null) continue;
    out.push({ t: ts[i] * 1000, o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i], v: q.volume?.[i] ?? null });
  }
  return out;
}

(async () => {
  const candles = await fetchCandles('EURUSD=X', '60m', '2y');
  const n = candles.length;
  console.log(`real candles: ${n} bars, ${new Date(candles[0].t).toISOString()} -> ${new Date(candles[n - 1].t).toISOString()}`);

  const { runLab, evidenceScoreAt, chronologicalSplit } = require('../lib/validation-lab');
  const lab = runLab(candles, { horizonBars: 8, stepBars: 16 });
  const split = chronologicalSplit(n, { dev: 0.6, cal: 0.2 }, 8);
  console.log('lab ok:', lab.ok, '| cal/test samples:', lab.coverage.calibrationSamples, '/', lab.coverage.testSamples, '| split:', JSON.stringify(split));

  const horizonBars = 8, band = 0.0015;
  const calUpRate = lab.calibrationRows.filter(r => r.dir === 'up').length / Math.max(1, lab.calibrationRows.length);
  const rows = [];
  for (let b = split.cal[0]; b <= n - horizonBars - 1; b += 16) {
    if (b < split.cal[1]) continue;   // test rows only
    const e = evidenceScoreAt(candles, b);
    if (!e) continue;
    const ref = candles[b].c, endBar = Math.min(b + horizonBars, n - 1);
    const close = candles[endBar].c;
    const dir = close > ref * (1 + band) ? 'up' : close < ref * (1 - band) ? 'down' : 'neutral';
    rows.push({
      atBar: b, at: new Date(candles[b].t).toISOString(),
      refPrice: +ref.toFixed(6), closeAtExpiry: +close.toFixed(6), realizedDir: dir,
      engineAction: e.net >= 2 ? 'BUY' : e.net <= -2 ? 'SELL' : 'WAIT',
      engineNet: e.net,
      engineDir: e.net >= 1 ? 'up' : e.net <= -1 ? 'down' : null,
      maCross: e.sma20 != null && e.sma50 != null ? (e.sma20 > e.sma50 ? 'up' : 'down') : null,
      momentum: e.roc10 != null ? (e.roc10 > 0 ? 'up' : 'down') : null,
      majority: calUpRate >= 0.5 ? 'up' : 'down',
      alwaysUp: 'up',
      baseRateP: +calUpRate.toFixed(4),
    });
  }
  console.log('export rows (lab grid, test window):', rows.length);

  // ---- corrected matched-sample scoring: every predictor on these SAME rows, own predictions ----
  const scoreOwn = (rowsIn, key) => {
    let hits = 0, misses = 0, neutral = 0, abstain = 0;
    for (const r of rowsIn) {
      const pred = r[key];
      if (pred == null) { abstain++; continue; }
      if (r.realizedDir === 'neutral') { neutral++; continue; }
      if (pred === r.realizedDir) hits++; else misses++;
    }
    return { n: rowsIn.length, hits, misses, neutral, abstain, accNonNeutral: hits + misses ? +(hits / (hits + misses)).toFixed(4) : null };
  };
  const committed = rows.filter(r => r.engineAction !== 'WAIT');
  const engineCommitted = scoreOwn(committed.map(r => ({ ...r, pred: r.engineAction === 'BUY' ? 'up' : 'down' })), 'pred');
  const corrected = {
    engineCommitted, maCross: scoreOwn(rows, 'maCross'), momentum: scoreOwn(rows, 'momentum'),
    majority: scoreOwn(rows, 'majority'), alwaysUp: scoreOwn(rows, 'alwaysUp'),
  };

  console.log('\n== CORRECTED MATCHED-SAMPLE TABLE (M3 reported: ma-cross/momentum 0.7705 — INVALID) ==');
  for (const [k, v] of Object.entries(corrected)) console.log(` ${k}: acc ${v.accNonNeutral} (hits ${v.hits}/misses ${v.misses}/neutral ${v.neutral}${v.abstain ? `/abstain ${v.abstain}` : ''})`);

  fs.writeFileSync('exports/m4-forecasts-eurusd-1h.json', JSON.stringify({
    exportVersion: 'm4-audit/1',
    source: 'yahoo-chart-v8', symbol: 'EURUSD=X', interval: '60m', range: '2y',
    bars: n, first: new Date(candles[0].t).toISOString(), last: new Date(candles[n - 1].t).toISOString(),
    labRules: { horizonBars, stepBars: 16, band, splitFractions: '60/20/20 chronological', purgeBars: horizonBars, rowGrid: `forecast bars = ${split.cal[0]} + k*16, test window b >= ${split.cal[1]}` },
    calibrationUpRate: +calUpRate.toFixed(4),
    correctedAccuracies: corrected,
    rows,
  }, null, 1));
  console.log('\nper-forecast export saved: exports/m4-forecasts-eurusd-1h.json');
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
