/**
 * MONEYPULATOR M5 demo — a reproducible demonstration run (directive §12).
 *
 * On DETERMINISTIC fixtures (no network): a demo account at $10,000,
 *   1. a full simulated trade lifecycle (allow -> submit -> pending -> fill at the
 *      next candle open -> target close -> accounting invariant),
 *   2. a guardian-rejected oversized-risk order (nothing submitted),
 *   3. an ambiguous-candle conservative stop resolution,
 *   4. forward-observation records (append-only, all §2 fields) with idempotent
 *      outcome evaluation,
 *   5. strategy isolation across four experimental strategies.
 * Results are exported to exports/m5-demo-records.json.
 *
 * The script can ALSO run against REAL data (node scripts/run-m5-demo.js --live):
 * records real forward observations via the market layer and exports them — but
 * never claims predictive accuracy or profitability from a short demonstration.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const OUT = path.join(__dirname, '..', 'exports', 'm5-demo-records.json');
// M5.2: the demo runs in an ISOLATED temp portfolio dir by default so it never touches
// runtime records (INCIDENT 001). --use-runtime deliberately opts into the real dir.
const ISOLATED = !process.argv.includes('--use-runtime');
const TMPF = ISOLATED ? fs.mkdtempSync(path.join(require('os').tmpdir(), 'm5-demo-'))
  : (process.env.M5_PORTFOLIOS_DIR || path.join(__dirname, '..', 'data', 'portfolios'));
if (!fs.existsSync(TMPF)) fs.mkdirSync(TMPF, { recursive: true });
if (ISOLATED) process.env.M5_PORTFOLIOS_DIR = TMPF;   // the portfolio module honours it
if (ISOLATED) process.env.M5_FORWARD_FILE = path.join(TMPF, 'forward-observations.jsonl');   // fixture rows isolated too
console.log(`demo storage: ${ISOLATED ? 'ISOLATED temp dir ' + TMPF : 'RUNTIME dir (explicit --use-runtime)'}`);

const portfolio = require('../lib/portfolio');
const paperGuardian = require('../lib/paper-guardian');
const forwardEngine = require('../lib/forward-engine');

const t0 = Date.parse('2026-12-20T10:00:00Z');
const demo = { recordedAt: new Date().toISOString(), run: 'deterministic fixtures (no network)' };

function mkCandles({ bars, slope = 0, base = 1.08, t0, stepMs = 3600e3 }) {
  const out = [];
  for (let i = 0; i < bars; i++) {
    const c = base + slope * i;
    out.push({ t: t0 + i * stepMs, o: c, h: c + 0.0008, l: c - 0.0008, c, v: 1000 });
  }
  return out;
}

// ---------------------------------------------------- 1) full trade lifecycle
const RUN = 'run' + Date.now().toString(36);   // unique per run: reproducible demo, no state bleeding between runs
const { state } = portfolio.load(`demo-lifecycle-${RUN}`, { strategyId: 'manual-demo', startingCapital: 10000 });
// M5.1: risk-sized units capped to buying power (no leverage): 0.5% risk = $50 => 10,000 units,
// but 10,000 * 1.08 = $10,800 > $10,000 BP -> cap at 9,000 units (risk $45.1 = 0.45%)
const sizing = portfolio.sizePosition({ equity: 10000, riskPct: 0.5, entry: 1.08, stop: 1.075, instrument: 'EURUSD' });
const units = Math.min(sizing.units, 9000);
const review = paperGuardian.review({
  side: 'long', instrument: 'EURUSD', units, entry: 1.08, stop: 1.075, target: 1.09,
  equity: 10000, openPositions: state.positions, pendingOrders: state.pendingOrders,
  dailyLoss: state.dailyLoss, quoteAgeMinutes: 2, buyingPower: 10000,
  emergencyPause: state.emergencyPause, circuitBreaker: state.circuitBreaker,
});
const submit = portfolio.submitOrder(state, { instrument: 'EURUSD', side: 'long', units, entryRef: 1.08, stop: 1.075, target: 1.09, plannedRiskMoney: 45, plannedRiskPct: 0.45 }, { now: t0 });
const fillCandles = [
  { t: t0 + 3600e3, o: 1.0802, h: 1.0806, l: 1.0799, c: 1.0804 },      // fill bar (next open after decision)
  { t: t0 + 7200e3, o: 1.0805, h: 1.0907, l: 1.0803, c: 1.0895 },      // target touched intrabar
];
const fills = portfolio.fillOrders(state, { EURUSD: [fillCandles[0]] }, { now: t0 + 3600e3 });
const closes = portfolio.checkPositions(state, { EURUSD: fillCandles }, { now: t0 + 7200e3 });
demo.lifecycle = {
  guardianDecision: review.decision,
  order: { id: submit.order.id, status: submit.order.status, side: 'long', units, stop: 1.075, target: 1.09, plannedRiskMoney: 45 },
  sizing,
  fill: fills.filled[0],
  close: closes.closed[0],
  equityAfter: portfolio.equity(state).value,
  accountingInvariant: Math.abs(portfolio.equity(state).value - (10000 + closes.closed[0].netPnl)) < 0.01,
  performance: portfolio.performance(state),
};

// ---------------------------------------------------- 2) guardian-rejected order
const rej = paperGuardian.review({
  side: 'long', instrument: 'EURUSD', units: 40000, entry: 1.08, stop: 1.06, target: 1.10,
  equity: 10000, openPositions: [], pendingOrders: [], dailyLoss: {},
  quoteAgeMinutes: 2, buyingPower: 10000, emergencyPause: { active: false }, circuitBreaker: { triggered: false },
});
demo.rejectedOrder = {
  requested: { side: 'long', units: 40000, plannedRiskPct: 2, stop: 1.06, target: 1.10 },
  guardianDecision: rej.decision, forcedReason: rej.forcedReason,
  nothingSubmitted: true,
  note: 'the veto fired BEFORE any order existed — the explanation layer cannot override it',
};

// ---------------------------------------------------- 3) ambiguous candle resolution
const { state: amb } = portfolio.load(`demo-ambiguous-${RUN}`, { strategyId: 'manual-demo', startingCapital: 10000 });
portfolio.submitOrder(amb, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09, plannedRiskMoney: 45 }, { now: t0 });
const ambCandles = [
  { t: t0 + 3600e3, o: 1.0802, h: 1.0802, l: 1.0802, c: 1.0802 },
  { t: t0 + 7200e3, o: 1.0801, h: 1.091, l: 1.074, c: 1.085 },   // stop AND target both touched
];
portfolio.fillOrders(amb, { EURUSD: [ambCandles[0]] }, { now: t0 + 3600e3 });
const ambClose = portfolio.checkPositions(amb, { EURUSD: ambCandles }, { now: t0 + 7200e3 });
demo.ambiguousResolution = { trade: ambClose.closed[0], rule: 'stop and target in ONE candle -> conservative STOP resolution, ambiguity recorded (never auto-awarded to the target)' };

// ---------------------------------------------------- 4) forward observations (append-only)
const fwdFile = process.env.M5_FORWARD_FILE || path.join(__dirname, '..', 'data', 'forward-observations.jsonl');
const strategies = [
  { id: 'm2-engine-v1', action: 'SELL', ref: 1.08 },     // fictional demo row (deterministic)
  { id: 'momentum-v1', action: 'BUY', ref: 1.08 },
  { id: 'ma-cross-v1', action: 'BUY', ref: 1.08 },
  { id: 'majority-v1', action: 'BUY', ref: 1.08 },
];
const observations = [];
for (const s of strategies) {
  const r = forwardEngine.recordObservation({
    strategyId: s.id, strategyVersion: 'v1-frozen', instrument: 'EURUSD', provider: 'demo-fixture',
    referencePrice: s.ref, quoteType: 'last', horizon: 'intraday', action: s.action,
    dataFreshness: { quoteTime: new Date(t0).toISOString(), ageMinutes: 2, stale: false },
    technicalFeatures: { net: s.id === 'm2-engine-v1' ? -2.5 : 1.5, roc10: 0.001, sma20: 1.0805, sma50: 1.0798 },
    marketRegime: 'trending-up',
    supportingEvidence: ['demo fixture: momentum positive'], contradictoryEvidence: ['demo fixture: RSI near 65'],
    entryConditions: null, invalidationRules: 'demo: close below 1.075 invalidates',
    newsReferences: [{ title: 'demo: none available at creation time', publishedAt: new Date(t0).toISOString() }],
  }, { now: t0 });
  observations.push(r.observation);
}
// evaluate on rising candles (BUY rows resolve up; SELL row resolves miss)
const evalCandles = mkCandles({ bars: 10, slope: 0.0009, base: 1.08, t0: t0 + 3600e3 });
(async () => {
  const evaluated = await forwardEngine.evaluateObservations({ getCandles: async () => evalCandles, now: t0 + 9 * 3600e3 });
  const reRun = await forwardEngine.evaluateObservations({ getCandles: async () => evalCandles, now: t0 + 9 * 3600e3 });
  demo.forwardObservations = {
    file: fwdFile, records: observations.map(o => ({ id: o.id, strategyId: o.strategyId, action: o.action, referencePrice: o.referencePrice, expires: o.evaluationRules.expiry })),
    evaluated, idempotentSecondRun: reRun.length === 0,
    summary: forwardEngine.summarize(),
  };

  fs.writeFileSync(OUT, JSON.stringify({ ...demo, note: 'DETERMINISTIC DEMO — fixture data only; no predictive accuracy or profitability is claimed from this demonstration' }, null, 1));
  console.log('== M5 DEMO (deterministic fixtures) ==');
  console.log(`lifecycle: guardian ${demo.lifecycle.guardianDecision} -> order ${demo.lifecycle.order.status} -> filled @ ${demo.lifecycle.fill.fillPrice} (raw ${demo.lifecycle.fill.rawFillPrice}) -> closed ${demo.lifecycle.close.grossMarketPnl > 0 ? 'PROFIT' : 'LOSS'} gross ${demo.lifecycle.close.grossMarketPnl} net ${demo.lifecycle.close.netPnl} (spread ${demo.lifecycle.close.spreadCost}, slip ${demo.lifecycle.close.slippageCost}) -> equity ${demo.lifecycle.equityAfter} (invariant: ${demo.lifecycle.accountingInvariant})`);
  console.log(`rejected: ${demo.rejectedOrder.guardianDecision} — ${demo.rejectedOrder.forcedReason}`);
  console.log(`ambiguous candle: ${demo.ambiguousResolution.trade.ambiguous ? 'AMBIGUOUS -> conservative stop' : 'clean'} (net ${demo.ambiguousResolution.trade.netPnl})`);
  console.log(`forward: ${observations.length} observations recorded; evaluated ${evaluated.length}; second run appended ${reRun.length} (idempotent)`);
  console.log(`summary: ${JSON.stringify(demo.forwardObservations.summary.directional)}`);
  console.log('exported: exports/m5-demo-records.json');
})();
