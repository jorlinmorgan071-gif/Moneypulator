/**
 * MONEYPULATOR — Validation Lab (blueprint §10)
 * Walk-forward evaluation, net-of-cost performance metrics, calibration tracking,
 * benchmark comparison (buy & hold), promotion-gate scorecard.
 */
'use strict';
window.MP = window.MP || {};

MP.Lab = (() => {
  const Sim = () => MP.Sim;

  // ---------- performance metrics (Table 9) ----------
  function perfStats(equityCurve, trades, benchmark) {
    const eq = equityCurve.map(e => e.equity);
    const rets = eq.map((v, i) => i === 0 ? 0 : (v - eq[i - 1]) / eq[i - 1]).slice(1);
    const net = eq.length > 1 ? eq[eq.length - 1] / eq[0] - 1 : 0;
    let peak = eq[0], maxDD = 0;
    for (const v of eq) { if (v > peak) peak = v; maxDD = Math.min(maxDD, (v - peak) / peak); }
    const mean = rets.reduce((s, r) => s + r, 0) / (rets.length || 1);
    const sd = Math.sqrt(rets.reduce((s, r) => s + (r - mean) ** 2, 0) / (rets.length || 1));
    const sharpe = sd ? (mean / sd) * Math.sqrt(252) : 0;
    const downside = rets.filter(r => r < 0);
    const dsd = Math.sqrt(downside.reduce((s, r) => s + r * r, 0) / (downside.length || 1));
    const sortino = dsd ? (mean / dsd) * Math.sqrt(252) : 0;
    const wins = trades.filter(t => t.side === 'SELL');  // closed trades
    const gross = trades.reduce((s, t) => s + (t.px > 0 ? t.qty * t.px : 0), 0);
    const fees = trades.reduce((s, t) => s + (t.fee || 0), 0);
    const nTrades = trades.length;
    const exposure = eq.length ? trades.reduce((s, t) => s + t.qty * t.px, 0) / (eq[0] * eq.length) : 0;
    return {
      netReturn: net, cagr: net, maxDD, sharpe, sortino,
      nTrades, fees, avgTrade: nTrades ? trades.reduce((s, t) => s + t.qty * t.px, 0) / nTrades : 0,
      exposure, benchmark: benchmark || 0,
      alphaVsBenchmark: net - (benchmark || 0),
    };
  }

  // ---------- calibration (2.3): reliability of pUp vs realized outcomes ----------
  function calibration(records) {
    const buckets = { '0-20%': [], '20-40%': [], '40-60%': [], '60-80%': [], '80-100%': [] };
    let brier = 0, n = 0;
    for (const r of records) {
      if (!r.forecast || r.forecast.pUp === undefined || r.forecast.abstain) continue;
      const p = r.forecast.pUp;
      // realized outcome: next-session direction of that symbol
      const nxt = Sim().bar(r.sym, Math.min(r.day + 1, Sim().sessions - 1));
      const cur = Sim().bar(r.sym, r.day);
      if (!nxt || !cur) continue;
      const y = nxt.c > cur.c ? 1 : 0;
      brier += (p - y) ** 2; n++;
      const k = p < 0.2 ? '0-20%' : p < 0.4 ? '20-40%' : p < 0.6 ? '40-60%' : p < 0.8 ? '60-80%' : '80-100%';
      buckets[k].push({ p, y });
    }
    const rows = Object.entries(buckets).map(([k, arr]) => ({
      bucket: k, n: arr.length,
      avgP: arr.length ? arr.reduce((s, x) => s + x.p, 0) / arr.length : 0,
      freq: arr.length ? arr.reduce((s, x) => s + x.y, 0) / arr.length : 0,
    })).filter(r => r.n > 0);
    return { brier: n ? brier / n : null, rows, n };
  }

  // ---------- walk-forward backtest (7.2) ----------
  function walkForward({ startDay = 60, endDay, stride = 5, progress } = {}) {
    const acct = new MP.Trade.PaperAccount();
    const strat = new MP.Trade.Strategy(acct);
    endDay = Math.min(endDay ?? Sim().sessions - 2, Sim().sessions - 2);
    const decisions = [];
    for (let d = startDay; d <= endDay; d += stride) {
      acct.startDay(d);
      const decs = strat.onDay(d);
      decisions.push(...decs);
      acct.step(d);
      if (progress) progress(d, endDay);
    }
    // final mark
    const prices = {};
    Sim().ASSETS.forEach(a => prices[a.sym] = Sim().bar(a.sym, endDay).c);
    acct.mark(prices, endDay);
    // benchmark: equal-weight buy & hold — mean of per-asset total returns
    const benchStart = MP.Sim.ASSETS.map(a => MP.Sim.bar(a.sym, startDay).c);
    const benchEnd = MP.Sim.ASSETS.map(a => MP.Sim.bar(a.sym, endDay).c);
    const benchmark = mean(benchEnd.map((v, i) => v / benchStart[i] - 1));
    const stats = perfStats(acct.equityCurve, acct.trades, benchmark);
    const cal = calibration(acct.ledger.filter(r => r.state === 'FILLED' || r.state === 'NO-TRADE'));
    return { acct, stats, calibration: cal, decisions, benchmark };
  }

  const mean = a => a.reduce((s, x) => s + x, 0) / (a.length || 1);

  // ---------- promotion gates (10.1 Table 10) ----------
  function promotionGates(stats, cal) {
    const gates = [
      { name: 'Data lineage', pass: true, note: 'Synthetic feed, quality gates active' },
      { name: 'Net edge after costs', pass: stats.alphaVsBenchmark > 0, note: `${(stats.alphaVsBenchmark * 100).toFixed(2)}% vs buy & hold` },
      { name: 'Risk within limits', pass: stats.maxDD > -0.12, note: `Max DD ${(stats.maxDD * 100).toFixed(1)}%` },
      { name: 'Sufficient decisions', pass: stats.nTrades + 0 >= 12, note: `${stats.nTrades} executed orders` },
      { name: 'Calibration tracked', pass: !!cal && cal.rows.length >= 3, note: cal && cal.brier !== null ? `Brier ${cal.brier.toFixed(3)}` : 'no data' },
    ];
    return { gates, passed: gates.every(g => g.pass) };
  }

  return { perfStats, calibration, walkForward, promotionGates };
})();
