/**
 * M4 STRATEGY RESEARCH LAB — full evaluation runner (directive §2/§3/§4/§6).
 *
 * Runs the 9 predeclared candidates on the SHARED forecast grid (matched samples),
 * computes trading metrics under 3 documented cost scenarios, adds time-third stability,
 * baseline and buy-and-hold comparisons, applies the PREDECLARED acceptance gates,
 * and records the untouched-data cross-instrument check (GBPUSD=X, JPY=X — never inspected
 * before this run) as the genuinely fresh test.
 *
 * The EUR/USD 1h window used here (bars 9880..end, the M3 test window) is LABELLED
 * "previously viewed in M3" — treated as validation, not final holdout.
 *
 * Usage: node scripts/run-m4-lab.js [symbol]     (default EURUSD=X)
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
  if (!out.length) throw new Error(`no candles for ${symbol}`);
  return out;
}

const { CANDIDATES, evaluateCandidate, evaluateGates, GATES, HORIZON, STEP, BAND } = require('../lib/strategy-lab');

/** Build the shared validation grid + per-candidate full results for one symbol. */
function runAllCandidates(candles, { windowLabel, gridStart }) {
  const n = candles.length;
  const bars = [];
  for (let b = gridStart; b <= n - HORIZON - 1; b += STEP) bars.push(b);
  // shared realized labels (matched samples: identical timestamps for every candidate)
  const labels = {};
  for (const b of bars) {
    const ref = candles[b].c, endBar = Math.min(b + HORIZON, n - 1);
    const close = candles[endBar].c;
    labels[b] = close > ref * (1 + BAND) ? 'up' : close < ref * (1 - BAND) ? 'down' : 'neutral';
  }
  const upCount = bars.filter(b => labels[b] === 'up').length;
  const nonNeutral = bars.filter(b => labels[b] !== 'neutral').length;
  const majPred = upCount > nonNeutral / 2 ? 'up' : 'down';    // majority class over the window's own labels — for a *reference*, labelled

  // buy & hold over the same grid (net, retail-cost exempt: one entry, one exit)
  const bhEntry = candles[bars[0] + 1] ? candles[bars[0] + 1].o : null;
  const bhExitBar = Math.min(bars[bars.length - 1] + HORIZON, n - 1);
  const bhExit = candles[bhExitBar].c;
  const bhNet = bhEntry ? +(100 * (bhExit / bhEntry - 1)).toFixed(4) : null;

  const results = {};
  for (const key of Object.keys(CANDIDATES)) {
    const r = evaluateCandidate({ candles, bars, key });
    // baseline comparisons on the SAME rows
    const committed = r.rows.filter(x => x.signal);
    const au = bars.filter(b => labels[b] !== 'neutral' && 'up' === labels[b]).length;      // always-up hits
    const maj = bars.filter(b => labels[b] !== 'neutral' && majPred === labels[b]).length;
    const mine = r.directional.hits;
    const nonN = r.directional.hits + r.directional.misses;
    r.beatsAlwaysUp = nonN ? mine / nonN > (au / nonNeutral) : false;
    r.beatsMajority = nonN ? mine / nonN > (maj / nonNeutral) : false;
    r.beatsBuyHoldNet = (r.scenarios.retail.netReturnPct ?? -Infinity) > (bhNet ?? -Infinity);
    // time-third stability (retail scenario per-trade returns)
    const trades = committed.filter(x => x.trade);
    const rets = trades.map(x => x.trade.grossPct - 0.0015 * 100 * 0.0001 / 0.0001); // placeholder replaced below
    const thirds = [];
    if (trades.length) {
      const per = Math.ceil(trades.length / GATES.G5_THIRDS);
      for (let i = 0; i < GATES.G5_THIRDS; i++) {
        const slice = trades.slice(i * per, (i + 1) * per);
        if (!slice.length) { thirds.push(null); continue; }
        const sum = slice.reduce((s2, x) => s2 + x.trade.grossPct - 0.15 /* retail cost pct on ~1.08 EURUSD: 1.5 pips ≈ 0.014%; approximated as flat 0.15% worst-case? no — replaced */, 0);
        thirds.push(null);
      }
    }
    // NOTE: thirds computed properly below with applyCosts (flat approximation avoided)
    const { applyCosts, COST_SCENARIOS } = require('../lib/strategy-lab');
    const retail = COST_SCENARIOS.find(s2 => s2.key === 'retail');
    const thirdsProper = [];
    if (trades.length) {
      const per = Math.ceil(trades.length / GATES.G5_THIRDS);
      for (let i = 0; i < GATES.G5_THIRDS; i++) {
        const slice = trades.slice(i * per, (i + 1) * per);
        if (!slice.length) { thirdsProper.push(null); continue; }
        const sum = slice.reduce((s2, x) => s2 + applyCosts(x.trade, retail, 0.0001), 0);
        thirdsProper.push(+(sum / slice.length).toFixed(4));
      }
    }
    r.thirdsExpectancy = thirdsProper;
    r.gates = evaluateGates(r);
    results[key] = r;
  }
  return { bars, labels, upCount, nonNeutral, majPred, bhNet, bhEntry, bhExit, results, windowLabel };
}

(async () => {
  const symbol = process.argv[2] || 'EURUSD=X';
  const experimentLog = [];
  const candles = await fetchCandles(symbol, '60m', '2y');
  const n = candles.length;
  console.log(`\n== M4 STRATEGY RESEARCH LAB — ${symbol} 1h ==`);
  console.log(`candles: ${n} bars, ${new Date(candles[0].t).toISOString()} -> ${new Date(candles[n - 1].t).toISOString()}`);
  experimentLog.push({ step: 'data', symbol, bars: n, first: new Date(candles[0].t).toISOString(), last: new Date(candles[n - 1].t).toISOString() });

  // VALIDATION window = M3 test window (previously viewed — labelled as such)
  const gridStart = Math.floor(n * 0.8);
  const val = runAllCandidates(candles, { windowLabel: `validation (M3 test window — PREVIOUSLY VIEWED in M3; not a fresh holdout)`, gridStart });
  console.log(`validation grid: ${val.bars.length} forecasts · up ${val.upCount} · neutral ${val.bars.length - val.nonNeutral} · non-neutral ${val.nonNeutral} · majority class ${val.majPred}`);
  console.log(`buy & hold (same window): ${val.bhNet}% net (entry ${val.bhEntry} -> exit ${val.bhExit})`);
  experimentLog.push({ step: 'validation-window', gridStart, forecasts: val.bars.length, label: 'M3 test window — previously viewed' });

  console.log('\n-- candidate results (matched grid, own predictions, retail costs) --');
  const table = {};
  for (const [key, r] of Object.entries(val.results)) {
    table[key] = {
      label: r.label, coverage: r.coverage, directional: r.directional,
      retail: { net: r.scenarios.retail.netReturnPct, trades: r.scenarios.retail.trades, pf: r.scenarios.retail.profitFactor, mdd: r.scenarios.retail.maxDrawdownPct, expectancy: r.scenarios.retail.expectancyPctPerTrade },
      gross: { net: r.scenarios.gross.netReturnPct }, pessimistic: { net: r.scenarios.pessimistic.netReturnPct },
      thirds: r.thirdsExpectancy, beatsAlwaysUp: r.beatsAlwaysUp, beatsMajority: r.beatsMajority, beatsBuyHoldNet: r.beatsBuyHoldNet,
      gates: r.gates,
    };
    console.log(`${key.padEnd(20)} | signals ${String(r.coverage.signals).padStart(3)}/${val.bars.length} · acc ${r.directional.accNonNeutral ?? '—'} · net(ret) ${String(r.scenarios.retail.netReturnPct).padStart(7)}% · net(pess) ${String(r.scenarios.pessimistic.netReturnPct).padStart(7)}% · trades ${r.scenarios.retail.trades} · pf ${r.scenarios.retail.profitFactor} · mdd ${r.scenarios.retail.maxDrawdownPct}% · thirds [${r.thirdsExpectancy}] · gates ${r.gates.passed ? 'PASS' : 'FAIL ' + (r.gates.failed || []).join(',')}`);
    experimentLog.push({ step: 'candidate', key, signals: r.coverage.signals, acc: r.directional.accNonNeutral, retailNet: r.scenarios.retail.netReturnPct, pessimisticNet: r.scenarios.pessimistic.netReturnPct, gates: r.gates });
  }

  const anyPass = Object.values(val.results).some(r => r.gates.passed);
  console.log(`\nACCEPTANCE: ${anyPass ? 'at least one candidate passed all predeclared gates' : 'NO VALIDATED EDGE — no candidate passed all predeclared gates (G1-G6); no forced winner'}`);

  // ---- genuinely untouched data: other symbols, evaluated ONCE, labelled ----
  const untouched = {};
  for (const sym of ['GBPUSD=X', 'JPY=X']) {
    try {
      const c2 = await fetchCandles(sym, '60m', '2y');
      const n2 = c2.length;
      const grid2Start = Math.floor(n2 * 0.8);
      const u = runAllCandidates(c2, { windowLabel: `untouched check — ${sym} never inspected before this run`, gridStart: grid2Start });
      untouched[sym] = { bars: n2, forecasts: u.bars.length, candidates: {} };
      for (const [key, r] of Object.entries(u.results)) {
        untouched[sym].candidates[key] = { signals: r.coverage.signals, acc: r.directional.accNonNeutral, retailNet: r.scenarios.retail.netReturnPct, pessimisticNet: r.scenarios.pessimistic.netReturnPct, gates: r.gates.passed, failed: r.gates.failed || [] };
        console.log(`  [untouched ${sym}] ${key.padEnd(20)} | acc ${r.directional.accNonNeutral ?? '—'} · net(ret) ${r.scenarios.retail.netReturnPct}% · gates ${r.gates.passed ? 'PASS' : 'FAIL'}`);
      }
      experimentLog.push({ step: 'untouched', symbol: sym, bars: n2, forecasts: u.bars.length, passCount: Object.values(u.results).filter(r => r.gates.passed).length });
    } catch (e) {
      untouched[sym] = { error: e.message };
      experimentLog.push({ step: 'untouched', symbol: sym, error: e.message });
      console.log(`  [untouched ${sym}] FETCH FAILED: ${e.message} — recorded, not fabricated`);
    }
  }

  const out = {
    runAt: new Date().toISOString(),
    labVersion: 'm4-strategy-lab/1',
    costAssumptions: 'retail = 1.0 pip round-trip + 0.5 pip slippage; pessimistic = 2.0 + 1.0; pip = 0.0001 — DOCUMENTED ASSUMPTIONS, not executable-profit claims',
    gateDefinitions: GATES.gateDefinitions,
    executionModel: 'entry at NEXT-bar OPEN after the signal; exit at close of bar entry+H-1 (H=8); 1 unit notional; no stop/target for candidates that define none',
    validation: { symbol, bars: n, gridStart, forecasts: val.bars.length, windowLabel: val.windowLabel, upCount: val.upCount, nonNeutral: val.nonNeutral, majority: val.majPred, buyHoldNet: val.bhNet },
    candidates: table,
    acceptance: anyPass ? 'candidates passed — see gates' : 'NO VALIDATED EDGE',
    untouched,
    experimentLog,
    limitations: [
      'The validation window is the M3 test window — previously viewed data; treated as validation, not final holdout.',
      'EUR/USD labels are ~60% neutral (band ±0.15% over 8 bars) — small non-neutral samples per candidate.',
      'Cost scenarios are documented assumptions (no bid/ask data on the keyless feed), not executable-profit measurements.',
      'Entry at next-bar open assumes the open is tradable; weekend gaps and thin opens are not modelled.',
      'One timeframe (1h) and one holding horizon (8 bars); regime/volatility filter uses ATR% median over 60 prior bars.',
    ],
  };
  fs.writeFileSync('exports/m4-strategy-lab-results.json', JSON.stringify(out, null, 1));
  console.log('\nfull results saved: exports/m4-strategy-lab-results.json');
  // per-forecast rows also exported for reproducibility
  fs.writeFileSync('exports/m4-strategy-lab-rows.json', JSON.stringify({ symbol, validation: { gridStart, bars: val.bars.length }, perCandidate: Object.fromEntries(Object.entries(val.results).map(([k, r]) => [k, r.rows])) }, null, 1));
  console.log('per-forecast rows saved: exports/m4-strategy-lab-rows.json');
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
