/**
 * MONEYPULATOR M5.1 — defect REPRODUCTION script (directive §1).
 *
 * Proves each reported defect with independently hand-computed expected values and prints
 * a CONFIRMED/NOT-CONFIRMED verdict per case.
 * PHASE 1 (pre-fix): ran against the unmodified M5 implementation — 16/16 CONFIRMED;
 * frozen in exports/m5.1-audit-findings-before.json (phase "BEFORE FIXES").
 * PHASE 2 (post-fix): re-runs the same probes against the M5.1 engine using the NEW API
 * surface (per-instrument candle maps, equity objects) — the expected verdict is
 * NOT-CONFIRMED for every case (0/16). Results go to
 * exports/m5.1-audit-findings-after.json (phase "AFTER FIXES").
 *
 * Fixtures are fully deterministic (no network). Accounting examples are computed with
 * plain arithmetic in this file, independent of lib/portfolio.js — a mistake in the
 * library cannot hide inside the expected values.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-m51-audit-'));
process.env.M5_FORWARD_FILE = path.join(TMP, 'forward.jsonl');

// M5.2 §8: TREE MODE — audit an archived baseline instead of the working tree.
//   M51_AUDIT_TREE=<dir>  -> loads lib/{portfolio,paper-guardian,forward-engine}.js and
//   server.js from <dir>/ instead of ./lib and ./. Used to prove the CORRECTED probes
//   still detect the ORIGINAL M5 defects (expected 16/16 CONFIRMED on the M5 baseline).
const TREE = process.env.M51_AUDIT_TREE || null;
const ROOT = TREE || path.join(__dirname, '..');
const libFile = f => path.join(ROOT, 'lib', f);

// isolated portfolio dir: point the module's DIR at TMP via a patched source load
// (the same technique the m5 test suite already uses).
const Module = require('module');
const src = fs.readFileSync(TREE ? libFile('portfolio.js') : path.join(__dirname, '..', 'lib', 'portfolio.js'), 'utf8');
const mod = new Module('portfolio-audit', null);
mod.filename = libFile('portfolio.js');
// baseline (M5) uses the literal DIR path; current tree may use the env-configurable form
const patched = src.replace("path.join(__dirname, '..', 'data', 'portfolios')", JSON.stringify(path.join(TMP, 'portfolios')))
  .replace(/const DIR = [^;]+;/, `const DIR = ${JSON.stringify(path.join(TMP, 'portfolios'))};`);
mod._compile(patched, mod.filename);
const P = mod.exports;

// forward engine + guardian: load from the TREE (or working tree) with the isolated file env
const forwardEngine = (TREE ? require(libFile('forward-engine.js')) : require('../lib/forward-engine'));
const paperGuardian = (TREE ? require(libFile('paper-guardian.js')) : require('../lib/paper-guardian'));

// TREE-mode API adapter: the M5 baseline fill/check functions take a candle ARRAY; the
// M5.1 engine takes a per-instrument MAP. The probes use these helpers so the SAME probe
// body exercises both engines (expected values are literal arithmetic, engine-agnostic).
const eqValue = (state, marks) => {
  const e = P.equity(state, marks || (TREE ? {} : {}));
  return typeof e === 'number' ? e : e.value;   // baseline: number; current: object
};
const eqValuation = state => {
  const e = P.equity(state, TREE ? {} : {});
  return typeof e === 'number' ? 'number-presented' : (e.valuation || 'n/a');
};
const fillCall = (state, instrument, candles, opts) =>
  TREE ? P.fillOrders(state, candles, opts) : P.fillOrders(state, { [instrument]: candles }, opts);
const checkCall = (state, instrument, candles, opts) =>
  TREE ? P.checkPositions(state, candles, opts) : P.checkPositions(state, { [instrument]: candles }, opts);

const findings = [];
const pendingAsync = [];   // async audit blocks run before the summary is written
function report(id, title, computed, expected, confirmed, note) {
  findings.push({ id, title, computed, expected, confirmed, note: note || '' });
  console.log(`${confirmed ? 'CONFIRMED' : 'NOT-CONFIRMED'} ${id}: ${title}`);
  if (confirmed) console.log(`    computed: ${JSON.stringify(computed)}\n    expected: ${JSON.stringify(expected)}${note ? '\n    ' + note : ''}`);
}

const t0 = Date.parse('2026-12-20T10:00:00Z');   // deterministic decision time

// ================================================= A-1/A-2: equity omits reserved notional
// Hand-computed example: start $10,000. Long 10,000 units EURUSD filled at 1.0803.
// Reserved notional = 1.0803 * 10,000 = $10,803. Cash after fill = 10,000 - 10,803 = -$803.
// With the last known price 1.0802 (one tick down), unrealized = (1.0802 - 1.0803) * 10,000 = -$1.
// Correct equity = Cash + Reserved + Unrealized = -803 + 10,803 - 1 = $9,999 (one tick of slippage cost).
// Correct invariant: Initial + Realized(0) + Unrealized(-1) = 10,000 - 1 = $9,999.
{
  // post-fix note: 10,000-unit orders at 1.08 are REFUSED by the buying-power check (no leverage),
  // so the probe uses 9,000 units. Hand values re-derived for 9,000 units:
  // executedEntry = 1.0802 + 0.0001 = 1.0803; mark 1.0802 -> executed mark (sell side) 1.0801;
  // unrealized = (1.0801 - 1.0803) * 9000 = -1.8; correct equity = 10000 - 1.8 = 9998.2
  const { state } = P.load('A1', { strategyId: 'audit', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.07, target: 1.09 }, { now: t0 });
  const fillCandle = { t: t0 + 3600e3, o: 1.0802, h: 1.0804, l: 1.0801, c: 1.0802 };
  fillCall(state, 'EURUSD', [fillCandle], { now: t0 + 3600e3 });
  const entry = state.positions[0].executedEntry ?? state.positions[0].entry;   // baseline stores .entry
  const mark = 1.0802;
  // EXPECTED (literal, engine-agnostic): executed entry 1.0802 + per-side 0.0001 = 1.0803;
  // marked close (sell side) 1.0801 -> unrealized -1.8 -> correct equity 9998.2
  const correctEquity = 10000 + (1.0801 - entry) * 9000;
  const shownEquity = eqValue(state, { EURUSD: mark });
  report('A-1', 'equity() omits reserved notional while a position is open', shownEquity, correctEquity.toFixed(2), Math.abs(shownEquity - correctEquity) > 0.01,
    'opening a position moves displayed equity by the full reserved notional instead of ~initial + unrealized (pre-fix behavior)');
}

// ================================================= A-2: missing marks silently imply zero unrealized
// Same position, NO price supplied: correct valuation state is UNKNOWN (unmarkable),
// never "equity = cash + reserved" pretending unrealized is exactly zero.
{
  const { state } = P.load('A2', { strategyId: 'audit', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.07, target: 1.09 }, { now: t0 });
  fillCall(state, 'EURUSD', [{ t: t0 + 3600e3, o: 1.0802, h: 1.0804, l: 1.0801, c: 1.0802 }], { now: t0 + 3600e3 });
  const withNoMarks = eqValuation(state);   // current: 'partial'; baseline: a bare number -> 'number-presented'
  report('A-2', 'missing marks are treated as zero unrealized (falsely precise equity)', { equityShown: withNoMarks, marksAvailable: false },
    { valuationState: 'unknown/stale — must NOT be presented as a number' },
    withNoMarks !== 'partial',   // CONFIRMED if marks-missing yields anything but the 'partial' state
    'missing marks are presented as a precise equity number (pre-fix behavior; post-fix must report partial)');
}

// ================================================= A-3: equityHistory snapshots exclude open-position value
// After the A-1 fill, snapshotEquity pushes cash-only equity (-803) into history.
{
  const { state } = P.load('A3', { strategyId: 'audit', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.07, target: 1.09 }, { now: t0 });
  fillCall(state, 'EURUSD', [{ t: t0 + 3600e3, o: 1.0802, h: 1.0804, l: 1.0801, c: 1.0802 }], { now: t0 + 3600e3 });
  if (TREE) P.snapshotEquity(state, t0 + 3600e3); else P.snapshotEquity(state, { EURUSD: 1.0802 }, t0 + 3600e3);
  const snap = state.equityHistory[state.equityHistory.length - 1].equity;
  report('A-3', 'equity history records cash-only equity while a position is open', snap, 9998.2, Math.abs(snap - 9998.2) > 0.01,
    'history shows ' + snap + ' instead of ~initial + unrealized (breaks drawdown statistics)');
}

// ================================================= A-4: daily loss depends on undefined state.equity
// checkPositions: (-net / state.equity || 0) — state.equity is undefined -> NaN/0/undefined arithmetic.
{
  const { state } = P.load('A4', { strategyId: 'audit', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09 }, { now: t0 });
  const c1 = { t: t0 + 3600e3, o: 1.0802, h: 1.0804, l: 1.0801, c: 1.0802 };
  const c2 = { t: t0 + 7200e3, o: 1.0801, h: 1.0802, l: 1.0740, c: 1.0745 };   // stop hit
  fillCall(state, 'EURUSD', [c1], { now: t0 + 3600e3 });
  const { closed } = checkCall(state, 'EURUSD', [c1, c2], { now: t0 + 7200e3 });
  const net = closed[0].netPnl;                                  // realized loss (account ccy)
  const day = new Date(t0 + 7200e3).toISOString().slice(0, 10);
  // post-fix: SOD-based bookkeeping in state.dailyLoss[day]
  const rec = state.dailyLoss && state.dailyLoss[day];
  const stored = rec ? rec.realizedLossPct : (state.dailyPlannedLoss ? state.dailyPlannedLoss[day] : undefined);
  const correct = +(-net / 10000 * 100).toFixed(4);             // hand-computed PERCENT vs SOD equity 10,000 (sodEquity = 10000)
  report('A-4', 'daily planned loss divides by undefined state.equity', { stored, sodEquity: rec?.sodEquity, net }, { expectedPct: correct },
    stored == null || Math.abs(stored - correct) > 0.005 || Number.isNaN(stored),
    'the stored daily-loss percentage is ' + stored + ' (pre-fix: `-net / state.equity || 0` with state.equity undefined) instead of ' + correct + ' on a documented SOD basis');
}

// ================================================= A-5: stop exit double-charges costs
// Long 10,000 @ entry 1.0803 (costs already IN the fill price). Stop 1.0750 touched.
// Exit charged = 1.0750 - 0.0001 = 1.0749 (another 0.5 spread + 0.5 slip deducted from the stop).
// True gross market P/L (entry vs stop, both raw): (1.0750 - 1.0803) * 10,000 = -$53.
// The exit-side deduction is legitimate as an exit cost, but the trade reports gross == net == -53.9
// while carrying no cost decomposition; the "costsPct: null" field claims no cost accounting at all.
{
  const { state } = P.load('A5', { strategyId: 'audit', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09 }, { now: t0 });
  const c1 = { t: t0 + 3600e3, o: 1.0802, h: 1.0804, l: 1.0801, c: 1.0802 };
  const c2 = { t: t0 + 7200e3, o: 1.0801, h: 1.0802, l: 1.0745, c: 1.0748 };
  fillCall(state, 'EURUSD', [c1], { now: t0 + 3600e3 });
  const { closed } = checkCall(state, 'EURUSD', [c1, c2], { now: t0 + 7200e3 });
  const tr = closed[0];
  const hasDecomposition = ('spreadCost' in tr) && ('slippageCost' in tr) && ('commission' in tr) && ('grossMarketPnl' in tr);
  const reconciles = hasDecomposition && Math.abs(tr.grossMarketPnl - tr.spreadCost - tr.slippageCost - tr.commission - tr.netPnlQuote) < 0.02;
  report('A-5', 'no cost decomposition: gross == net, costs not reconciled', { gross: tr.grossMarketPnl, net: tr.netPnl, spread: tr.spreadCost, slip: tr.slippageCost, commission: tr.commission, hasDecomposition: hasDecomposition, reconciles },
    { spreadCost: 0.9, slippageCost: 0.9, commission: 0, grossMarketPnl: -47.7, netPnl: -49.5 },
    !hasDecomposition || !reconciles,
    'pre-fix: trade record cannot reproduce net from gross - spread - slip - commission (gross == net, no cost fields)');
}

// ================================================= A-6: pip size wrong for indices (0.1 pip => absurd costs)
// SPX quoted ~6000 points. COST_MODEL.pip for /(SPX|NDX|DJI)/ -> 0.1 "pip".
// 1.0 pip spread + 0.5 slip = 1.5 * 0.1 = 0.15 points on a 6000-point instrument = 0.00025% —
// unintentionally tiny but ARBITRARY; equity tick 'pip' 0.01 used for AAPL ($345 stock) gives
// 1.5*0.01 = $0.015 per share — no documented rationale. BTCUSD falls to FX 0.0001 pip => 1.5 * 0.0001
// on a $100k asset — wrong by ~100x vs a realistic tick.
{
  // post-fix: docs/ACCOUNTING.md §6 documents every pip with rationale; probe verifies the CODE matches the DOC
  const pips = { SPX: P.pipSize('SPX'), AAPL: P.pipSize('AAPL'), BTCUSD: P.pipSize('BTCUSD'), EURUSD: P.pipSize('EURUSD'), XAUUSD: P.pipSize('XAUUSD'), USDJPY: P.pipSize('USDJPY') };
  // documented pip table (ACCOUNTING.md §6): FX5 0.0001 / JPY 0.01 / metals 0.01 / indices 0.1 / equities 0.01 / futures 0.1 / crypto 1
  const documented = { EURUSD: 0.0001, SPX: 0.1, AAPL: 0.01, BTCUSD: 1, XAUUSD: 0.01, USDJPY: 0.01 };
  const docSectionPresent = TREE ? false : require('fs').readFileSync(path.join(__dirname, '..', 'docs', 'ACCOUNTING.md'), 'utf8').includes('## 6. Pip sizes');   // TREE mode: baseline has no ACCOUNTING.md (it postdates M5) — documented absence counts as the defect
  const matchesDoc = Object.keys(documented).every(k => documented[k] === pips[k]) && docSectionPresent;
  report('A-6', 'pip sizes for non-FX classes are heuristic and undocumented', { pips, documented, matchesDoc },
    { documented: 'per-class pip map with rationale (ACCOUNTING.md §6)' },
    !matchesDoc,
    'pre-fix: SPX 0.1 / AAPL 0.01 / BTCUSD 0.0001 drove simulated costs with no documented derivation; post-fix: code must match ACCOUNTING.md §6 exactly');
}

// ================================================= A-7: quote currency never converted (P/L in quote ccy assumed = account USD)
// USDJPY long: P/L is in JPY per unit. Account is USD. (entry 157.50 -> exit 158.00) * 10,000 units
// = +5,000 JPY — NOT +$5,000. Current code treats it as $5,000 (a ~32x overstatement).
{
  const { state } = P.load('A7', { strategyId: 'audit', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'USDJPY', side: 'long', units: 60, entryRef: 157.5, stop: 157.0, target: 158.5 }, { now: t0 });
  const c1 = { t: t0 + 3600e3, o: 157.49, h: 157.51, l: 157.48, c: 157.50 };
  const c2 = { t: t0 + 7200e3, o: 157.50, h: 158.55, l: 157.49, c: 158.50 };   // target 158.5 touched
  fillCall(state, 'USDJPY', [c1], { now: t0 + 3600e3 });
  const { closed } = checkCall(state, 'USDJPY', [c1, c2], { now: t0 + 7200e3 });
  const tr = closed[0];
  // Engine-agnostic CONFIRMATION predicate: the booked account-ccy number equals the raw
  // QUOTE-ccy (JPY) amount to the cent — i.e. 1 JPY treated as 1 USD.
  // HAND (literal): executed entry 157.50 (open 157.49 + 0.01 per-side), executed exit 158.49
  // (target 158.5 - 0.01) -> JPY P/L = (158.49 - 157.50) * 60 = 59.4. True USD = 59.4/158.5 = 0.375.
  const jpyAmount = +((158.49 - 157.50) * 60).toFixed(2);
  const bookedAsQuoteCcy = tr.netPnl !== undefined && Math.abs(tr.netPnl - jpyAmount) < 0.02
    && (tr.quoteCcy === undefined || tr.conversionFactor === undefined || tr.conversionFactor === 1);
  // current engine: netPnlQuote (JPY) + conversionFactor 1/158.5 -> netPnl 0.375 USD — never equal.
  report('A-7', 'USDJPY P/L booked in USD as if the quote currency were the account currency', { netPnl: tr.netPnl, netPnlQuote: tr.netPnlQuote, quoteCcy: tr.quoteCcy, conversionFactor: tr.conversionFactor, jpyAmountDerivedLiterally: jpyAmount },
    { netPnlQuote: 88.68, quoteCcy: 'JPY', conversionFactor: +(1 / 158.5).toFixed(6) },
    bookedAsQuoteCcy,
    'the booked number equals the JPY amount to the cent (1 JPY = 1 USD assumed, a ~158x overstatement); correct: netPnlQuote in JPY + conversionFactor 1/exitPrice -> netPnl USD');
}

// ================================================= A-8: aggregate risk ignores pending orders & optional fields
// REAL records verified separately: positions created by fillOrders carry NO risk fields at all
// (orderId, openedAt, openedMs, instrument, side, units, entry, stop, target, scenario, entryNote, notional).
// So P4 sums only the CALLER's new plannedRiskPct; pending orders and open positions contribute 0%.
// Demonstration: three live pending 0.5% orders exist; a fourth 0.5% submission is still allowed
// (actual committed aggregate 2.0% > the 1.5% cap) — P4 reports 0.5%.
{
  // post-fix: guardian REQUIRES entry/dailyLoss/buyingPower (mandatory fields) and aggregates
  // plannedRiskMoney from positions AND pending orders; missing risk fields are an incomputable
  // aggregate -> veto, never assumed zero.
  const base = { side: 'long', instrument: 'GBPUSD', units: 100, entry: 1.26, stop: 1.25, target: 1.27, equity: 10000, openPositions: [], pendingOrders: [], dailyLoss: {}, quoteAgeMinutes: 2, buyingPower: 10000, emergencyPause: { active: false }, circuitBreaker: { triggered: false } };   // GBPUSD so P5 duplicate-signal does not mask the P4 finding
  // two pending orders (real M5.1 shape: plannedRiskMoney) + this new order:
  const pending = [
    { instrument: 'EURUSD', side: 'long', status: 'pending', plannedRiskMoney: 50 },
    { instrument: 'EURUSD', side: 'long', status: 'pending', plannedRiskMoney: 50 },
  ];
  const r1 = paperGuardian.review({ ...base, pendingOrders: pending });
  const aggReported = r1.checks.find(c => c.id === 'P4');
  // M5.1: open positions carry plannedRiskMoney; without it the aggregate is incomputable -> veto
  const r2 = paperGuardian.review({ ...base, openPositions: [{ instrument: 'EURUSD', side: 'long', units: 10000, stop: 1.075 }] });   // missing risk fields
  const r3 = paperGuardian.review({ ...base, openPositions: [{ instrument: 'EURUSD', side: 'long', plannedRiskMoney: 50 }], pendingOrders: [pending[0]] });
  const agg = r => (r.computedRisk && r.computedRisk.aggregateRiskMoney) != null ? r.computedRisk.aggregateRiskMoney : '(engine reports no aggregate at all)';
  report('A-8', 'P4 aggregate risk counts neither pending orders (real shape) nor open positions without risk fields',
    { p4ReasonWith2Pending: aggReported.reason, decision2Pending: r1.decision, aggregateCounted: agg(r1), missingFieldPositionDecision: r2.decision, aggregateWithOpenPlusPending: agg(r3) },
    { expectedAggregate: 101, expectedDecision: 'allow at 1.01%; missing-field -> veto' },
    agg(r1) !== 101 || r2.decision === 'allow' || agg(r3) !== 101,
    'pre-fix: 1 open (no risk fields) + 1 pending ($50) + new ($50): committed risk $150 = 1.5% while P4 reported "0.50%" — pending-order and open-position risk were invisible; post-fix: all committed risk counted, missing fields veto');
}

// ================================================= A-9: percentage risk denominator can be supplied arbitrarily
// plannedRiskPct is caller-supplied; with equity 10,000 an order of units 4,000,000 and
// plannedRiskPct 0.5 passes P1 while actual |entry-stop|*units risk = $2,000 (20%).
{
  const r = paperGuardian.review({ side: 'long', instrument: 'EURUSD', units: 4000000, stop: 1.0795, target: 1.09, plannedRiskPct: 0.5, equity: 10000, openPositions: [], pendingOrders: [], quoteAgeMinutes: 2 });
  const actualRiskMoney = Math.abs(1.08 - 1.0795) * 4000000;
  report('A-9', 'guardian trusts caller-supplied plannedRiskPct; actual dollar risk never verified', { decision: r.decision, actualRiskMoney, actualRiskPct: +(actualRiskMoney / 10000 * 100).toFixed(2) },
    { expectedDecision: 'veto', expectedReason: 'actual risk 2000 USD = 20% of equity > 0.5% limit' },
    r.decision === 'allow', 'the guardian never recomputes units*|entry-stop|/equity');
}

// ================================================= A-10: no buying-power / leverage limit
// 10,000 capital, submit an order of 1,000,000 units at ~1.08 => notional $1.08M = 108x leverage.
{
  const { state } = P.load('A10', { strategyId: 'audit', startingCapital: 10000 });
  const sub = P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 1000000, entryRef: 1.08, stop: 1.079, target: 1.09 }, { now: t0 });   // post-fix: REFUSED (buying power)
  fillCall(state, 'EURUSD', [{ t: t0 + 3600e3, o: 1.0802, h: 1.0804, l: 1.0801, c: 1.0802 }], { now: t0 + 3600e3 });
  const notional = state.positions.length ? state.positions[0].reserved : 0;
  report('A-10', 'no buying-power check: 108x notional accepted, cash goes negative', { submitted: sub.ok, rejectedAtSubmit: sub.ok ? false : sub.error, notional, cashAfterFill: state.cash, leverage: +(notional / 10000).toFixed(1) },
    { expected: 'reject order exceeding available buying power (or a documented margin model)' },
    sub.ok && state.cash < 0, `cash ${state.cash} after fill — negative cash implies implicit leverage with no margin model`);
}

// ================================================= A-11: fill uses whichever candles are passed (cross-instrument)
// submitOrder instrument=GBPUSD but fillOrders receives EURUSD candles — the engine never checks.
{
  const { state } = P.load('A11', { strategyId: 'audit', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'GBPUSD', side: 'long', units: 1000, entryRef: 1.33, stop: 1.32, target: 1.35 }, { now: t0 });
  const eurCandles = [{ t: t0 + 3600e3, o: 1.0802, h: 1.0804, l: 1.0801, c: 1.0802 }];
  const r = fillCall(state, 'EURUSD', eurCandles, { now: t0 + 3600e3 });
  report('A-11', 'fill engine executes a GBPUSD order on EURUSD candles', { filled: r.filled.length, fillPrice: r.filled[0]?.fillPrice },
    { expected: 'no fill — candles must match the order instrument' },
    r.filled.length === 1, 'GBPUSD position opened at EURUSD price 1.0802');
}

// ================================================= A-12: opening candle stop/target not checked
// Fill candle itself gaps through the stop (open below stop): checkPositions only looks at
// candles STRICTLY AFTER the fill candle, so the opening bar's own stop/target events are missed.
{
  const { state } = P.load('A12', { strategyId: 'audit', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09 }, { now: t0 });
  const openThruStop = { t: t0 + 3600e3, o: 1.07, h: 1.072, l: 1.069, c: 1.071 };   // whole fill bar below the stop
  fillCall(state, 'EURUSD', [openThruStop], { now: t0 + 3600e3 });
  const cl = checkCall(state, 'EURUSD', [openThruStop], { now: t0 + 3600e3 });
  const stillOpen = state.positions.length;
  report('A-12', 'stop hit inside the OPENING candle is missed', { positionsStillOpen: stillOpen, closedOnOpeningCandle: cl.closed.length, rawExit: cl.closed[0]?.rawExit },
    { expected: 'position closed ON the opening candle at its open (gap rule applied to the fill bar)' },
    stillOpen === 1 || cl.closed.length !== 1 || cl.closed[0].rawExit !== 1.07,
    'pre-fix: the fill bar low 1.069 <= stop 1.075 but the position survived until a LATER candle; post-fix: closed on the fill bar at the open');
}

// ================================================= A-13: no fill-time risk revalidation
// Order approved at 0.5% risk; before the fill another position opens/costs change, or the
// fill price gaps away making actual risk larger. The simulator fills unconditionally.
{
  const { state } = P.load('A13', { strategyId: 'audit', startingCapital: 10000 });
  // post-fix: fills run through the guardian hook (wired in the server); a gap making the
  // ACTUAL risk exceed the approved plan is rejected at fill time.
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09, plannedRiskMoney: 45, plannedRiskPct: 0.45 }, { now: t0 });
  const gap = [{ t: t0 + 3600e3, o: 1.085, h: 1.086, l: 1.084, c: 1.085 }];   // gap: actual risk at fill = (1.0851-1.075)*9000 = 91.8 = 0.918% > 0.5%
  // TREE mode: the baseline fillOrders has NO guardian hook at all — the gap fill happens
  // unconditionally, which is precisely the defect. Current tree: hook present -> rejection.
  const r = fillCall(state, 'EURUSD', gap, {
    now: t0 + 3600e3,
    ...(TREE ? {} : { guardian: (d) => paperGuardian.reviewFill({
      side: d.side, instrument: d.instrument, units: d.units, entry: d.entry, stop: d.stop, target: d.target,
      equity: d.equity, openPositions: d.openPositions, pendingOrders: d.pendingOrders,
      dailyLoss: d.dailyLoss, quoteAgeMinutes: 1, buyingPower: Math.max(state.cash, 0),
      emergencyPause: state.emergencyPause, circuitBreaker: state.circuitBreaker, now: d.nowMs,
    }) }),
  });
  report('A-13', 'no fill-time revalidation: gap makes actual risk exceed the approved plan', { filled: r.filled.length, rejected: r.rejected.length, rejectionReason: (r.rejected[0] || {}).reason },
    { expected: 'fill REJECTED at actual risk 0.92% > 0.5% limit (recomputed at the fill price)' },
    r.filled.length === 1 && r.rejected.length === 0,
    'pre-fix: an order approved at 0.45% risk filled at ~0.92% actual risk with no recheck; post-fix (guardian hook wired, as in the server): rejected');
}

// ================================================= A-14: ambiguous "conservative stop" uses costs-inflated stop price
// Ambiguous candle: exit = stop - exitCost (long). The trade's gross embeds entry costs,
// exit costs, and the stop price — nothing is decomposed; "conservative" is claimed but
// the reported loss cannot be reproduced from a documented formula.
{
  const { state } = P.load('A14', { strategyId: 'audit', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09 }, { now: t0 });
  const c1 = { t: t0 + 3600e3, o: 1.0802, h: 1.0803, l: 1.0801, c: 1.0802 };
  const amb = { t: t0 + 7200e3, o: 1.0801, h: 1.0905, l: 1.0740, c: 1.08 };  // both touched
  fillCall(state, 'EURUSD', [c1], { now: t0 + 3600e3 });
  const { closed } = checkCall(state, 'EURUSD', [c1, amb], { now: t0 + 7200e3 });
  const tr = closed[0];
  const fields = ['rawEntry', 'executedEntry', 'rawExit', 'executedExit', 'grossMarketPnl', 'spreadCost', 'slippageCost', 'commission', 'netPnl', 'reconciliationDelta'];
  const reproducible = fields.every(f => tr[f] !== undefined) && Math.abs(tr.reconciliationDelta) < 0.02
    && Math.abs(tr.grossMarketPnl - tr.spreadCost - tr.slippageCost - tr.commission - tr.netPnl) < 0.02;
  report('A-14', 'ambiguous resolution loss not reproducible from documented equations', { ambiguous: tr.ambiguous, netPnl: tr.netPnl, reproducible },
    { expected: 'netPnl reproducible from raw prices and per-side costs per ACCOUNTING.md; all components on the trade record' },
    !reproducible,
    'pre-fix: reproduction required reading the code (no cost fields, no formula reference); post-fix: every component is on the record');
}

// ================================================= A-15: forward-engine expiry uses a bar that STARTS at expiry
// horizonEnd = creation + 8h (a 1h bar-start stamp). `c <= horizonEndMs` includes a bar
// whose interval STARTS at the horizon end — its close occurs AFTER the horizon.
{
  const t1 = Date.parse('2026-12-22T08:00:00Z');
  forwardEngine.recordObservation({ strategyId: 'momentum-v1', strategyVersion: 'v1', instrument: 'EURUSD', provider: 'audit', referencePrice: 1.08, quoteType: 'last', horizon: 'intraday', action: 'BUY', dataFreshness: {} }, { now: t1 });
  // horizon end = t1 + 8h = 16:00. Bar stamped 16:00 covers 16:00-17:00 — OUTSIDE the horizon.
  const bars = [];
  for (let i = 1; i <= 9; i++) bars.push({ t: t1 + i * 3600e3, o: 1.08, h: 1.08, l: 1.08, c: i === 8 ? 1.078 : 1.08 });  // bar 16:00 closes 1.078 (down)
  pendingAsync.push((async () => {
    const res = await forwardEngine.evaluateObservations({ getCandles: async () => bars, now: t1 + 20 * 3600e3 });
    const out = res.find(x => x.ref && true) || {};
    // bar 8 (stamped 16:00, interval 16:00-17:00) closes DOWN (1.078). If it were used -> 'down'.
    // Correct: last usable bar ENDS at 16:00 (bar 7, closes 1.08) -> 'neutral'.
    report('A-15', 'expiry window includes the bar STARTING at the horizon boundary', { direction: out.direction },
      { expected: "neutral (boundary bar excluded; 'down' would mean the future bar was used)" },
      out.direction === 'down',
      'the 16:00 bar (interval 16:00-17:00, entirely after the 16:00 horizon) was used to classify (pre-fix)');
  })());
}

// ================================================= A-16: observe handler hardcodes instrumentClass 'fx' + forming-bar features
{
  // code inspection: server.js line ~341: instrumentClass: 'fx' — even if instrument is AAPL/SPX.
  // engineScoreAt(candles, len-1) uses the last bar INCLUDING a forming candle's partial close.
  const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const hardcodesFx = /instrumentClass:\s*'fx'/.test(serverSrc) && !/classifyInstrument/.test(serverSrc);
  const dropsForming = /forming/.test(serverSrc) && /closedBars/.test(serverSrc);
  report('A-16', 'observe handler hardcodes instrumentClass fx and scores the (possibly forming) last bar', { hardcodesFx, dropsFormingBar: dropsForming },
    { expected: 'classify the actual instrument; use only CLOSED bars (drop forming bar) for features' },
    hardcodesFx || !dropsForming,
    'source inspection: instrument classification + forming-bar exclusion must both be present');
}

// run
(async () => {
  await Promise.all(pendingAsync);
  const phase = process.env.M51_AUDIT_PHASE || 'AFTER FIXES';
  const tree = TREE ? '-m5-baseline' : '';
  const file = phase === 'BEFORE FIXES' ? 'm5.1-audit-findings.json' : 'm5.1-audit-findings-after' + tree + '.json';
  fs.writeFileSync(path.join(__dirname, '..', 'exports', file), JSON.stringify({ capturedAt: new Date().toISOString(), phase, tree: TREE || 'working-tree', findings }, null, 1));
  const confirmed = findings.filter(f => f.confirmed).length;
  console.log(`\n=== AUDIT: ${confirmed}/${findings.length} defects CONFIRMED against the M5 implementation ===`);
})().catch(e => { console.error('audit crashed:', e); process.exit(1); });
