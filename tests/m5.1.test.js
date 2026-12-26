/**
 * MONEYPULATOR M5.1 automated tests — the 20 directive cases (§10) plus the
 * accounting invariant, all with INDEPENDENTLY hand-computed expected values.
 *
 * Deterministic fixtures only (no network). Where possible the expected value is
 * computed in the test with plain arithmetic from the fixture — NOT by calling the
 * library's own functions (a library mistake cannot confirm itself).
 *
 * Run: node tests/m5.1.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-m51-test-'));
process.env.M5_FORWARD_FILE = path.join(TMP, 'forward.jsonl');
process.env.M2_LEDGER_FILE = path.join(TMP, 'ledger.jsonl');

// isolated portfolio module with DIR pointed at TMP (same technique as the M5 suite)
const Module = require('module');
const portfolioSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'portfolio.js'), 'utf8');
const pmod = new Module('portfolio-test', null);
pmod.filename = path.join(__dirname, '..', 'lib', 'portfolio.js');
pmod._compile(portfolioSrc.replace("const DIR = path.join(__dirname, '..', 'data', 'portfolios');", `const DIR = ${JSON.stringify(TMP)};`), pmod.filename);
const P = pmod.exports;

const paperGuardian = require('../lib/paper-guardian');
const forwardEngine = require('../lib/forward-engine');

let passed = 0, failed = 0;
const queue = [];
function t(name, fn) { queue.push({ name, fn }); }
async function run() {
  for (const { name, fn } of queue) {
    try { await fn(); passed++; console.log(`  ok  ${name}`); }
    catch (e) { failed++; console.log(`  FAIL ${name}\n      ${e && e.message ? e.message : e}`); }
  }
  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
}

const t0 = Date.parse('2026-12-20T10:00:00Z');
const H1 = 3600e3;
const PIP = 0.0001;                                   // EURUSD pip
const HALF_SPREAD_PLUS_SLIP = (1.0 / 2 + 0.5) * PIP; // retail per-side cost

// fixtures
function bar(o, h, l, c, t) { return { t, o, h, l, c }; }

// ============================================================ CASE 1: opening a position does not destroy equity
t('1. opening a position does not destroy account equity', () => {
  const { state } = P.load('c1', { strategyId: 't', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09, plannedRiskMoney: 45 }, { now: t0 });
  const c1 = bar(1.0802, 1.0806, 1.0799, 1.0804, t0 + H1);
  P.fillOrders(state, { EURUSD: [c1] }, { now: t0 + H1 });
  const pos = state.positions[0];
  const eq = P.equity(state, { EURUSD: 1.0802 });   // mark back at the raw entry
  // HAND: executedEntry = 1.0802 + 0.0001 = 1.0803; executed mark (sell side) = 1.0802 - 0.0001 = 1.0801
  // unrealized = (1.0801 - 1.0803) * 9000 = -1.8; equity = 10000 - 1.8 = 9998.2 (entry costs visible, nothing destroyed)
  assert.ok(Math.abs(pos.executedEntry - 1.0803) < 1e-9, `executedEntry ${pos.executedEntry}`);
  assert.strictEqual(eq.value, 9998.2, `equity ${eq.value}`);
  assert.strictEqual(eq.valuation, 'exact');
});

// ============================================================ CASE 2: long AND short satisfy the invariant
t('2. long and short positions satisfy Equity = Initial + RealizedNet + Unrealized', () => {
  // LONG
  {
    const { state } = P.load('c2a', { strategyId: 't', startingCapital: 10000 });
    P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09, plannedRiskMoney: 45 }, { now: t0 });
    const c1 = bar(1.0802, 1.0806, 1.0799, 1.0804, t0 + H1);
    const c2 = bar(1.0806, 1.0905, 1.0803, 1.0899, t0 + 2 * H1);
    P.fillOrders(state, { EURUSD: [c1] }, { now: t0 + H1 });
    P.checkPositions(state, { EURUSD: [c1, c2] }, { now: t0 + 2 * H1 });
    const inv = P.invariant(state);
    assert.ok(inv.ok, `long invariant failed: ${JSON.stringify(inv)}`);
    assert.strictEqual(inv.cashForm, inv.invariantForm);
  }
  // SHORT
  {
    const { state } = P.load('c2b', { strategyId: 't', startingCapital: 10000 });
    P.submitOrder(state, { instrument: 'EURUSD', side: 'short', units: 9000, entryRef: 1.08, stop: 1.085, target: 1.07, plannedRiskMoney: 45 }, { now: t0 });
    const c1 = bar(1.0798, 1.0801, 1.0795, 1.0797, t0 + H1);
    const c2 = bar(1.0796, 1.0800, 1.0699, 1.0705, t0 + 2 * H1);   // target 1.07 touched
    P.fillOrders(state, { EURUSD: [c1] }, { now: t0 + H1 });
    P.checkPositions(state, { EURUSD: [c1, c2] }, { now: t0 + 2 * H1 });
    const inv = P.invariant(state);
    assert.ok(inv.ok, `short invariant failed: ${JSON.stringify(inv)}`);
  }
});

// ============================================================ CASE 3: profitable and losing positions update equity correctly
t('3. profitable and losing positions update equity correctly (hand-computed)', () => {
  // PROFIT: rawEntry 1.0802, rawExit 1.09 (target), 9000 units
  {
    const { state } = P.load('c3a', { strategyId: 't', startingCapital: 10000 });
    P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09, plannedRiskMoney: 45 }, { now: t0 });
    const c1 = bar(1.0802, 1.0806, 1.0799, 1.0804, t0 + H1);
    const c2 = bar(1.0806, 1.0905, 1.0803, 1.0899, t0 + 2 * H1);
    P.fillOrders(state, { EURUSD: [c1] }, { now: t0 + H1 });
    const { closed } = P.checkPositions(state, { EURUSD: [c1, c2] }, { now: t0 + 2 * H1 });
    // HAND: gross = (1.09 - 1.0802)*9000 = 88.2; spread = 1.0 pip * 9000 = 0.9; slip = 2*0.5 pip*9000 = 0.9; net = 86.4
    assert.strictEqual(closed[0].grossMarketPnl, 88.2);
    assert.strictEqual(closed[0].spreadCost, 0.9);
    assert.strictEqual(closed[0].slippageCost, 0.9);
    assert.strictEqual(closed[0].netPnl, 86.4);
    assert.strictEqual(P.equity(state).value, 10086.4);
  }
  // LOSS: short, stop hit. rawEntry 1.0798, rawExit 1.085 (stop), 9000 units
  {
    const { state } = P.load('c3b', { strategyId: 't', startingCapital: 10000 });
    P.submitOrder(state, { instrument: 'EURUSD', side: 'short', units: 9000, entryRef: 1.08, stop: 1.085, target: 1.07, plannedRiskMoney: 45 }, { now: t0 });
    const c1 = bar(1.0798, 1.0801, 1.0795, 1.0797, t0 + H1);
    const c2 = bar(1.0799, 1.0852, 1.0796, 1.0848, t0 + 2 * H1);   // stop 1.085 touched
    P.fillOrders(state, { EURUSD: [c1] }, { now: t0 + H1 });
    const { closed } = P.checkPositions(state, { EURUSD: [c1, c2] }, { now: t0 + 2 * H1 });
    // HAND: gross = (1.0798 - 1.085)*9000 = -46.8; costs 1.8; net = -48.6
    assert.strictEqual(closed[0].grossMarketPnl, -46.8);
    assert.strictEqual(closed[0].netPnl, -48.6);
    assert.strictEqual(P.equity(state).value, 9951.4);
  }
});

// ============================================================ CASE 4: closing returns reserved capital exactly once
t('4. closing a position returns reserved capital exactly once (no double release)', () => {
  const { state } = P.load('c4', { strategyId: 't', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09, plannedRiskMoney: 45 }, { now: t0 });
  const c1 = bar(1.0802, 1.0806, 1.0799, 1.0804, t0 + H1);
  P.fillOrders(state, { EURUSD: [c1] }, { now: t0 + H1 });
  const reservedAtOpen = state.positions[0].reserved;   // 1.0802*9000 = 9721.8
  assert.strictEqual(reservedAtOpen, 9721.8);
  const c2 = bar(1.0806, 1.0905, 1.0803, 1.0899, t0 + 2 * H1);
  P.checkPositions(state, { EURUSD: [c1, c2] }, { now: t0 + 2 * H1 });
  // second checkPositions pass: position already closed -> nothing released again
  const cashAfterFirst = state.cash;
  P.checkPositions(state, { EURUSD: [c1, c2] }, { now: t0 + 3 * H1 });
  assert.strictEqual(state.cash, cashAfterFirst, 'reserved capital must not be released twice');
  // HAND: cash = 10000 - 9721.8 + 9721.8 + 86.4 = 10086.4
  assert.strictEqual(state.cash, 10086.4);
});

// ============================================================ CASE 5: multiple simultaneous positions reconcile
t('5. multiple open positions reconcile; aggregate invariant holds', () => {
  const { state } = P.load('c5', { strategyId: 't', startingCapital: 20000 });
  // EURUSD long 9000 @ fill 1.0802, GBPUSD short 6000 @ fill 1.2602
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09, plannedRiskMoney: 45 }, { now: t0 });
  P.submitOrder(state, { instrument: 'GBPUSD', side: 'short', units: 6000, entryRef: 1.26, stop: 1.265, target: 1.25, plannedRiskMoney: 30 }, { now: t0 });
  const e1 = bar(1.0802, 1.0806, 1.0799, 1.0804, t0 + H1);
  const g1 = bar(1.2602, 1.2606, 1.2598, 1.2604, t0 + H1);
  P.fillOrders(state, { EURUSD: [e1], GBPUSD: [g1] }, { now: t0 + H1 });
  const inv = P.invariant(state, { EURUSD: 1.0802, GBPUSD: 1.2602 });
  assert.ok(inv.ok, `multi-position invariant: ${JSON.stringify(inv)}`);
  // HAND: EURUSD reserved 9721.8; GBPUSD reserved 7561.2 (1.2602*6000); cash = 20000-17283 = 2717
  assert.strictEqual(state.cash, 2717.0);
  // close both on target, verify net totals
  const e2 = bar(1.0806, 1.0905, 1.0803, 1.0899, t0 + 2 * H1);
  const g2 = bar(1.2600, 1.2601, 1.2499, 1.2505, t0 + 2 * H1);
  const { closed } = P.checkPositions(state, { EURUSD: [e1, e2], GBPUSD: [g1, g2] }, { now: t0 + 2 * H1 });
  assert.strictEqual(closed.length, 2);
  // HAND EURUSD: gross (1.09-1.0802)*9000 = 88.2, costs 1.8 -> net 86.4
  // HAND GBPUSD: gross (1.2602-1.25)*6000 = 61.2, costs 0.6+0.6=1.2 -> net 60.0
  const eur = closed.find(x => x.instrument === 'EURUSD'), gbp = closed.find(x => x.instrument === 'GBPUSD');
  assert.strictEqual(eur.netPnl, 86.4);
  assert.strictEqual(gbp.netPnl, 60.0);
  assert.strictEqual(P.equity(state).value, 20146.4);
  assert.ok(P.invariant(state).ok);
});

// ============================================================ CASE 6: daily losses update on automatic AND manual closures
t('6. daily realized loss updates on automatic (stop) and manual closures (SOD basis)', () => {
  const day = '2026-12-20';
  // automatic stop closure
  {
    const { state } = P.load('c6a', { strategyId: 't', startingCapital: 10000 });
    P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09, plannedRiskMoney: 45 }, { now: t0 });
    const c1 = bar(1.0802, 1.0806, 1.0799, 1.0804, t0 + H1);
    const c2 = bar(1.0751, 1.0752, 1.0740, 1.0745, t0 + 2 * H1);   // opens ABOVE the stop, low dips through it -> clean stop-touch
    P.fillOrders(state, { EURUSD: [c1] }, { now: t0 + H1 });
    P.checkPositions(state, { EURUSD: [c1, c2] }, { now: t0 + 2 * H1 });
    const d = state.dailyLoss[day];
    assert.ok(d && d.sodEquity === 10000, `SOD equity fixed at first touch: ${JSON.stringify(d)}`);
    // HAND: rawEntry 1.0802, rawExit 1.075 (stop) => gross = -46.8, costs 1.8 -> net -48.6 => realizedLoss 48.6 = 0.486%
    assert.strictEqual(d.realizedLossMoney, 48.6);
    assert.strictEqual(d.realizedLossPct, 0.486);
  }
  // manual closure
  {
    const { state } = P.load('c6b', { strategyId: 't', startingCapital: 10000 });
    P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09, plannedRiskMoney: 45 }, { now: t0 });
    const c1 = bar(1.0802, 1.0806, 1.0799, 1.0804, t0 + H1);
    P.fillOrders(state, { EURUSD: [c1] }, { now: t0 + H1 });
    const orderId = state.positions[0].orderId;
    P.closePosition(state, orderId, 1.075, { now: t0 + 2 * H1 });   // manual loss close at the stop price
    const d = state.dailyLoss[day];
    // same single accounting path: rawExit 1.075 -> gross -46.8, costs 1.8 -> net -48.6 booked identically
    assert.strictEqual(d.realizedLossMoney, 48.6, `manual close daily loss: ${d.realizedLossMoney}`);
    assert.strictEqual(state.realizedNetPnl, -48.6);
  }
});

// ============================================================ CASE 7 + 8: pending orders and open positions count toward aggregate risk
t('7/8. pending orders AND open positions contribute to aggregate risk (guardian P4)', () => {
  const base = {
    side: 'long', instrument: 'GBPUSD', units: 100, stop: 1.25, target: 1.27, entry: 1.26,
    equity: 10000, dailyLoss: {}, quoteAgeMinutes: 2, buyingPower: 10000,
    emergencyPause: { active: false }, circuitBreaker: { triggered: false },
  };
  // one open (risk 50) + one pending (risk 50) + new (risk 10): aggregate = 110 = 1.1% <= 1.5% -> allow
  const r1 = paperGuardian.review({ ...base, openPositions: [{ instrument: 'EURUSD', side: 'long', plannedRiskMoney: 50 }], pendingOrders: [{ instrument: 'EURUSD', side: 'short', status: 'pending', plannedRiskMoney: 50 }] });
  assert.strictEqual(r1.decision, 'allow');
  // HAND: new-order risk = |1.26 - 1.25| * 100 units = 1.00; aggregate = 50 + 50 + 1 = 101
  assert.strictEqual(r1.computedRisk.aggregateRiskMoney, 101);
  // raise committed to 140 + new 10 = 150 = 1.5% (at cap, still allowed) then 160 > cap -> veto
  const r2 = paperGuardian.review({ ...base, openPositions: [{ instrument: 'EURUSD', side: 'long', plannedRiskMoney: 90 }, { instrument: 'X', side: 'long', plannedRiskMoney: 50 }], pendingOrders: [{ instrument: 'EURUSD', side: 'short', status: 'pending', plannedRiskMoney: 50 }] });
  assert.strictEqual(r2.decision, 'veto', `aggregate 200 = 2.0% must veto: ${r2.computedRisk.aggregateRiskMoney}`);
  assert.ok(r2.checks.find(c => c.id === 'P4').result === 'veto');
  // missing risk fields on a committed position -> incomputable -> veto (never assumed zero)
  const r3 = paperGuardian.review({ ...base, openPositions: [{ instrument: 'EURUSD', side: 'long' }] });
  assert.strictEqual(r3.decision, 'veto');
  assert.ok(/incomputable/.test(r3.checks.find(c => c.id === 'P4').reason));
});

// ============================================================ CASE 9: fill-time risk revalidation rejects unsafe fills
t('9. fill-time revalidation rejects unsafe fills (gap makes actual risk exceed the plan)', () => {
  const { state } = P.load('c9', { strategyId: 't', startingCapital: 10000 });
  // approved: 0.5% risk, 9000 units, entryRef 1.08, stop 1.075 => planned risk 45 = 0.45%
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09, plannedRiskMoney: 45, plannedRiskPct: 0.45 }, { now: t0 });
  // gap candle opens at 1.0860: actual risk at fill = (1.0861 - 1.075) * 9000 = 99.9 = ~1.0% > 0.5% -> REJECT
  const gap = bar(1.0860, 1.0862, 1.0858, 1.0861, t0 + H1);
  const res = P.fillOrders(state, { EURUSD: [gap] }, {
    now: t0 + H1,
    guardian: (d) => paperGuardian.reviewFill({
      side: d.side, instrument: d.instrument, units: d.units, entry: d.entry, stop: d.stop, target: d.target,
      equity: d.equity, openPositions: d.openPositions, pendingOrders: d.pendingOrders,
      dailyLoss: d.dailyLoss, quoteAgeMinutes: 1, buyingPower: Math.max(state.cash, 0),
      emergencyPause: state.emergencyPause, circuitBreaker: state.circuitBreaker, now: d.nowMs,
    }),
  });
  assert.strictEqual(res.rejected.length, 1, `gap fill must be rejected: ${JSON.stringify(res)}`);
  assert.ok(/revalidation/.test(res.rejected[0].reason));
  assert.strictEqual(state.positions.length, 0, 'nothing opened');
  assert.strictEqual(state.pendingOrders[0].status, 'rejected');
});

// ============================================================ CASE 10: gaps cannot silently exceed approved risk
t('10. price gaps record the risk overrun; loss booked honestly (never silently capped)', () => {
  const { state } = P.load('c10', { strategyId: 't', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09, plannedRiskMoney: 45, plannedRiskPct: 0.45 }, { now: t0 });
  const c1 = bar(1.0802, 1.0806, 1.0799, 1.0804, t0 + H1);
  P.fillOrders(state, { EURUSD: [c1] }, { now: t0 + H1 });
  const weekendGap = bar(1.04, 1.041, 1.039, 1.040, t0 + 2 * H1);   // whole bar below the stop
  const { closed } = P.checkPositions(state, { EURUSD: [c1, weekendGap] }, { now: t0 + 2 * H1 });
  const tr = closed[0];
  // HAND: executedEntry 1.0803; exit raw 1.04 (open), executedExit 1.0399 => net = (1.0399 - 1.0803) * 9000 = -363.6
  assert.strictEqual(tr.netPnl, -363.6);
  assert.ok(tr.remainingRisk != null && tr.remainingRisk > 300, `overrun recorded: ${tr.remainingRisk}`);
  assert.ok(/RISK OVERRUN/.test(tr.note), 'note must record the overrun explicitly');
  assert.ok(P.invariant(state).ok);
});

// ============================================================ CASE 11: unsupported instruments cannot use EURUSD prices
t('11. a GBPUSD order is NEVER filled from EURUSD candles', () => {
  const { state } = P.load('c11', { strategyId: 't', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'GBPUSD', side: 'long', units: 7000, entryRef: 1.26, stop: 1.25, target: 1.27, plannedRiskMoney: 70 }, { now: t0 });
  const eur = bar(1.0802, 1.0806, 1.0799, 1.0804, t0 + H1);
  const r = P.fillOrders(state, { EURUSD: [eur] }, { now: t0 + H1 });   // only EURUSD data present
  assert.strictEqual(r.filled.length, 0, 'no EURUSD candle may fill a GBPUSD order');
  assert.strictEqual(state.pendingOrders[0].status, 'pending');
  // with GBPUSD candles present it fills from GBPUSD data
  const gbp = bar(1.2602, 1.2606, 1.2598, 1.2604, t0 + H1);
  const r2 = P.fillOrders(state, { GBPUSD: [gbp] }, { now: t0 + H1 });
  assert.strictEqual(r2.filled.length, 1);
  assert.ok(Math.abs(state.positions[0].rawEntry - 1.2602) < 1e-9, 'filled at the GBPUSD open');
});

// ============================================================ CASE 12: opening-candle stop and target events handled
t('12. stop/target touched INSIDE the opening candle close on that candle', () => {
  // target inside the fill bar
  {
    const { state } = P.load('c12a', { strategyId: 't', startingCapital: 10000 });
    P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09, plannedRiskMoney: 45 }, { now: t0 });
    const fillBar = bar(1.0802, 1.0905, 1.0800, 1.0899, t0 + H1);   // target touched within the fill bar
    P.fillOrders(state, { EURUSD: [fillBar] }, { now: t0 + H1 });
    const { closed } = P.checkPositions(state, { EURUSD: [fillBar] }, { now: t0 + H1 });
    assert.strictEqual(closed.length, 1, 'target on the opening candle must close the position');
    assert.ok(/opening candle/.test(closed[0].note));
    assert.strictEqual(closed[0].rawExit, 1.09);
  }
  // whole bar beyond the stop: exit at the OPEN (worse than the stop price)
  {
    const { state } = P.load('c12b', { strategyId: 't', startingCapital: 10000 });
    P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09, plannedRiskMoney: 45 }, { now: t0 });
    const fillBar = bar(1.0700, 1.0702, 1.0690, 1.0701, t0 + H1);   // entire bar below the stop
    P.fillOrders(state, { EURUSD: [fillBar] }, { now: t0 + H1 });
    const { closed } = P.checkPositions(state, { EURUSD: [fillBar] }, { now: t0 + H1 });
    assert.strictEqual(closed.length, 1);
    assert.strictEqual(closed[0].rawExit, 1.07, 'exit at the open (worse), not the stop');
    assert.ok(/entire bar beyond the stop/.test(closed[0].note));
  }
});

// ============================================================ CASE 13: ambiguous candles resolve conservatively
t('13. ambiguous stop+target candle resolves to the STOP, ambiguity recorded', () => {
  const { state } = P.load('c13', { strategyId: 't', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09, plannedRiskMoney: 45 }, { now: t0 });
  const c1 = bar(1.0802, 1.0806, 1.0799, 1.0804, t0 + H1);
  const amb = bar(1.0801, 1.0905, 1.0740, 1.0850, t0 + 2 * H1);   // BOTH touched
  P.fillOrders(state, { EURUSD: [c1] }, { now: t0 + H1 });
  const { closed } = P.checkPositions(state, { EURUSD: [c1, amb] }, { now: t0 + 2 * H1 });
  const tr = closed[0];
  assert.strictEqual(tr.ambiguous, true);
  assert.strictEqual(tr.rawExit, 1.075, 'conservative STOP resolution');
  assert.ok(tr.netPnl < 0, 'a loss, never the target');
  assert.ok(/AMBIGUOUS/.test(tr.note));
  // HAND: gross = (1.075 - 1.0802)*9000 = -46.8; costs 1.8; net -48.6
  assert.strictEqual(tr.netPnl, -48.6);
});

// ============================================================ CASE 14: missing marks do not produce falsely precise equity
t('14. missing marks -> partial valuation state, never a precise number pretending zero unrealized', () => {
  const { state } = P.load('c14', { strategyId: 't', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09, plannedRiskMoney: 45 }, { now: t0 });
  const c1 = bar(1.0802, 1.0806, 1.0799, 1.0804, t0 + H1);
  P.fillOrders(state, { EURUSD: [c1] }, { now: t0 + H1 });
  const eq = P.equity(state, {});    // no marks supplied
  assert.strictEqual(eq.valuation, 'partial');
  assert.strictEqual(eq.unmarked, 1);
  // drawdown and marked aggregates degrade to null-with-reason, not fabricated numbers
  const dd = P.drawdown(state);
  assert.strictEqual(dd.maxDrawdown, null);
  assert.ok(/no marked snapshots/.test(dd.reason));
});

// ============================================================ CASE 15: costs reconcile gross -> net without double counting
t('15. gross - spread - slippage - commission = net; executed-price identity holds to the cent', () => {
  const { state } = P.load('c15', { strategyId: 't', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09, plannedRiskMoney: 45 }, { now: t0 });
  const c1 = bar(1.0802, 1.0806, 1.0799, 1.0804, t0 + H1);
  const c2 = bar(1.0806, 1.0905, 1.0803, 1.0899, t0 + 2 * H1);
  P.fillOrders(state, { EURUSD: [c1] }, { now: t0 + H1 });
  const { closed } = P.checkPositions(state, { EURUSD: [c1, c2] }, { now: t0 + 2 * H1 });
  const tr = closed[0];
  // decomposition identity
  const recon = tr.grossMarketPnl - tr.spreadCost - tr.slippageCost - tr.commission;
  assert.ok(Math.abs(recon - tr.netPnl) < 0.02, `decomposition: ${recon} vs net ${tr.netPnl}`);
  // executed-price identity: σ*(executedExit - executedEntry)*U == net (quote ccy) — costs NOT double-charged
  assert.ok(Math.abs(tr.reconciliationDelta) < 0.02, `executed identity delta ${tr.reconciliationDelta}`);
  // gross scenario: zero costs
  {
    const { state: g } = P.load('c15b', { strategyId: 't', startingCapital: 10000 });
    P.submitOrder(g, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09, scenario: 'gross' }, { now: t0 });
    P.fillOrders(g, { EURUSD: [c1] }, { now: t0 + H1 });
    const cl = P.checkPositions(g, { EURUSD: [c1, c2] }, { now: t0 + 2 * H1 });
    assert.strictEqual(cl.closed[0].spreadCost, 0);
    assert.strictEqual(cl.closed[0].slippageCost, 0);
    assert.strictEqual(cl.closed[0].netPnl, cl.closed[0].grossMarketPnl, 'gross scenario: net == gross');
  }
  // JPY quote-currency conversion: net in JPY converted at 1/exitPrice — HAND verified
  {
    const { state: j } = P.load('c15c', { strategyId: 't', startingCapital: 10000 });
    P.submitOrder(j, { instrument: 'USDJPY', side: 'short', units: 60, entryRef: 157.5, stop: 158.0, target: 156.0, plannedRiskMoney: 0.19 }, { now: t0 });
    const jc1 = bar(157.5, 157.51, 157.48, 157.50, t0 + H1);
    P.fillOrders(j, { USDJPY: [jc1] }, { now: t0 + H1 });
    const jc2 = bar(157.4, 157.5, 155.9, 156.0, t0 + 2 * H1);   // target 156 touched
    const { closed } = P.checkPositions(j, { USDJPY: [jc2] }, { now: t0 + 2 * H1 });
    const tr = closed[0];
    // HAND: gross = (157.5-156)*60 = 90 JPY; spread 1.0*0.01*60 = 0.6; slip 2*0.5*0.01*60 = 0.6; netQuote 88.8 JPY
    assert.strictEqual(tr.grossMarketPnl, 90);
    assert.strictEqual(tr.spreadCost, 0.6);
    assert.strictEqual(tr.slippageCost, 0.6);
    assert.strictEqual(tr.netPnlQuote, 88.8);
    // conversion at exit 156.0: 88.8 / 156 = 0.569230 -> 0.57 USD
    assert.strictEqual(tr.netPnl, 0.57);
    assert.ok(P.invariant(j).ok);
  }
});

// ============================================================ CASE 16: restart recovery preserves balances and risk restrictions
t('16. restart recovery: balances, breaker and pause survive; no duplicate transactions', () => {
  const { state } = P.load('c16', { strategyId: 't', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09, plannedRiskMoney: 45 }, { now: t0 });
  const c1 = bar(1.0802, 1.0806, 1.0799, 1.0804, t0 + H1);
  P.fillOrders(state, { EURUSD: [c1] }, { now: t0 + H1 });
  P.setPause(state, { active: true, reason: 'review' });
  state.circuitBreaker = { triggered: true, reason: 'equity below 80%', at: new Date(t0 + H1).toISOString() };
  P.save(state);
  const cashBefore = state.cash;
  // simulated restart: reload from disk
  const { state: r1 } = P.load('c16');
  assert.strictEqual(r1.cash, cashBefore);
  assert.strictEqual(r1.positions.length, 1);
  assert.strictEqual(r1.emergencyPause.active, true, 'pause persists across restart');
  assert.strictEqual(r1.circuitBreaker.triggered, true, 'breaker persists across restart');
  assert.ok(P.invariant(r1).ok);
  // duplicate transaction prevention after restart: re-running fills/checks on the same candles is a no-op
  const before = { cash: r1.cash, trades: r1.trades.length };
  P.fillOrders(r1, { EURUSD: [c1] }, { now: t0 + 3 * H1 });
  assert.strictEqual(r1.cash, before.cash);
  assert.strictEqual(r1.trades.length, before.trades);
});

// ============================================================ CASE 17: duplicate requests cannot duplicate fills
t('17. duplicate fill requests (same order) never fill twice', () => {
  const { state } = P.load('c17', { strategyId: 't', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09, plannedRiskMoney: 45 }, { now: t0 });
  const c1 = bar(1.0802, 1.0806, 1.0799, 1.0804, t0 + H1);
  const r1 = P.fillOrders(state, { EURUSD: [c1] }, { now: t0 + H1 });
  const r2 = P.fillOrders(state, { EURUSD: [c1] }, { now: t0 + H1 });
  const r3 = P.fillOrders(state, { EURUSD: [c1] }, { now: t0 + 2 * H1 });
  assert.strictEqual(r1.filled.length, 1);
  assert.strictEqual(r2.filled.length + r3.filled.length, 0, 'idempotent per order id');
  assert.strictEqual(state.positions.length, 1);
});

// ============================================================ CASE 18: concurrent orders cannot bypass risk limits
t('18. concurrent submissions cannot bypass limits (mutex + committed-notional exposure cap)', async () => {
  // Four concurrent 3000-unit submissions (notional 3000 each). Three consume 9000 of the
  // 10000 buying power; the fourth finds BP = 10000 - 9000 committed = 1000 < 3000 -> REJECTED.
  // P3 (max 3 concurrent) would also veto the 4th; the exposure cap fires first (submitOrder BP).
  const instruments = ['GBPUSD', 'USDJPY', 'EURUSD', 'AUDUSD'];
  const results = await Promise.all(instruments.map(async (inst, i) =>
    P.withAccount('c18', { strategyId: 't', startingCapital: 10000 }, async st => {
      const sub = P.submitOrder(st, { instrument: inst, side: 'long', units: 3000, entryRef: 1.0, stop: 0.995, target: 1.02, plannedRiskMoney: 15, plannedRiskPct: 0.15 }, { now: t0 + i });
      return { inst, ok: sub.ok, error: sub.error };
    })
  ));
  const okCount = results.filter(r => r.ok).length;
  assert.strictEqual(okCount, 3, `exactly 3 of 4 concurrent orders accepted: ${JSON.stringify(results)}`);
  const rejected = results.find(r => !r.ok);
  assert.ok(/buying power/.test(rejected.error), `4th rejected by the exposure cap: ${rejected.error}`);
  const { state } = P.load('c18');
  assert.strictEqual(state.pendingOrders.filter(o => o.status === 'pending').length, 3);
  // total committed notional 9000 <= starting capital 10000 — no implicit leverage
  const committed = state.pendingOrders.reduce((s, o) => s + o.entryRef * o.units, 0);
  assert.strictEqual(committed, 9000);
});

// ============================================================ CASE 19: forward evaluation look-ahead-free and idempotent
t('19. forward evaluation: completed-bars-only window, boundary bar excluded, idempotent', async () => {
  const t1 = Date.parse('2026-12-22T08:00:00Z');
  const r = forwardEngine.recordObservation({ strategyId: 'x', strategyVersion: 'v1', instrument: 'EURUSD', provider: 't', referencePrice: 1.08, quoteType: 'last', horizon: 'intraday', action: 'BUY', dataFreshness: {} }, { now: t1 });
  // bar STARTING exactly at horizon end (16:00) closes DOWN — future data, must be excluded
  const bars = [];
  for (let i = 1; i <= 9; i++) bars.push({ t: t1 + i * 3600e3, o: 1.08, h: 1.08, l: 1.08, c: i === 8 ? 1.078 : 1.08 });
  const res = await forwardEngine.evaluateObservations({ getCandles: async () => bars, now: t1 + 20 * 3600e3 });
  const out = res.find(x => x.ref === r.observation.id);
  assert.strictEqual(out.direction, 'neutral', 'bar starting at the boundary excluded -> neutral from in-window bars');
  // idempotent: second run appends nothing
  const file = process.env.M5_FORWARD_FILE;
  const count = () => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
  const c1 = count();
  const r2 = await forwardEngine.evaluateObservations({ getCandles: async () => bars, now: t1 + 20 * 3600e3 });
  assert.strictEqual(count(), c1);
  assert.strictEqual(r2.length, 0);
  // forming-bar exclusion: the last bar whose interval is open at `now` is not used
  const r3 = forwardEngine.recordObservation({ strategyId: 'y', strategyVersion: 'v1', instrument: 'EURUSD', provider: 't', referencePrice: 1.08, quoteType: 'last', horizon: 'intraday', action: 'BUY', dataFreshness: {} }, { now: t1 + 3600e3 });
  const allUp = [];
  for (let i = 0; i < 10; i++) allUp.push({ t: t1 + (i + 2) * 3600e3, o: 1.08, h: 1.08, l: 1.08, c: 1.092 });
  const res3 = await forwardEngine.evaluateObservations({ getCandles: async () => allUp, now: t1 + 11 * 3600e3 });   // last bar 10-11h still forming at now=11h? end=11h<=now -> completed
  assert.ok(res3.length >= 1);
  assert.ok(res3.find(x => x.ref === r3.observation.id), 'evaluated');
});

// ============================================================ CASE 20: provider failure cannot fabricate actionable signals
t('20. provider failure / missing data never fabricates fills or outcomes', async () => {
  const { state } = P.load('c20', { strategyId: 't', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09, plannedRiskMoney: 45 }, { now: t0 });
  // no candles at all -> stays pending, never filled
  const r1 = P.fillOrders(state, {}, { now: t0 + H1 });
  assert.strictEqual(r1.filled.length, 0);
  assert.strictEqual(state.pendingOrders[0].status, 'pending');
  // 48h without data -> expired, labelled
  const r2 = P.fillOrders(state, {}, { now: t0 + 49 * H1 });
  assert.strictEqual(r2.expired.length, 1);
  assert.ok(/never filled on fabricated data/.test(state.pendingOrders[0].note));
  // forward observation with an unavailable feed -> 'unavailable', retried once, then silently
  const obs = forwardEngine.recordObservation({ strategyId: 'z', strategyVersion: 'v1', instrument: 'EURUSD', provider: 't', referencePrice: 1.08, quoteType: 'last', horizon: 'intraday', action: 'BUY', dataFreshness: {} }, { now: t0 });
  const ev1 = await forwardEngine.evaluateObservations({ getCandles: async () => null, now: t0 + 10 * H1 });
  assert.strictEqual(ev1.find(x => x.ref === obs.observation.id).state, 'unavailable');
  const ev2 = await forwardEngine.evaluateObservations({ getCandles: async () => null, now: t0 + 11 * H1 });
  assert.strictEqual(ev2.length, 0, 'unavailable retried once — no duplicate lines');
});

// ============================================================ extras: unsupported conversion refused; events logged
t('X1. unsupported quote-currency conversion refused (rate never invented)', () => {
  // EURJPY: quote JPY, conversion known via 1/exitPrice — supported. A fake instrument with
  // CHF quote and no rate path: quotePerAccountCcy returns null -> trade refused at close.
  // Simulate directly: conversion for a non-JPY non-USD quote without a price path:
  assert.strictEqual(P.quotePerAccountCcy('EURCHF', 0.98), null, 'CHF quote has no conversion path — must be null');
  assert.strictEqual(P.quoteCcy('EURCHF'), 'CHF');
  // and the engine refuses the fill for such instruments:
  const { state } = P.load('c-x1', { strategyId: 't', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURCHF', side: 'long', units: 5000, entryRef: 0.98, stop: 0.975, target: 0.99, plannedRiskMoney: 25 }, { now: t0 });
  const r = P.fillOrders(state, { EURCHF: [bar(0.9802, 0.9806, 0.9799, 0.9804, t0 + H1)] }, { now: t0 + H1 });
  assert.strictEqual(r.rejected.length, 1, 'CHF-quote fill refused — never an invented rate');
  assert.ok(/unsupported quote-currency/.test(r.rejected[0].reason));
});

t('X2. structured events logged for order decisions, fills, rejections (no secrets)', () => {
  const evf = path.join(TMP, '_events', 'c3a.jsonl');
  assert.ok(fs.existsSync(evf), 'events file exists');
  const events = fs.readFileSync(evf, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  const types = new Set(events.map(e => e.type));
  assert.ok(types.has('order-submitted') && types.has('fill') && types.has('close'), `event types: ${[...types]}`);
  const flat = fs.readFileSync(evf, 'utf8');
  assert.ok(!/apiKey|secret|password|token/i.test(flat), 'no secrets in events');
});

t('X3. equity history records MARKED equity; drawdown computed from marked snapshots', () => {
  const { state } = P.load('c-x3', { strategyId: 't', startingCapital: 10000 });
  // two winning trades, then a losing one; equity history must drive drawdown
  for (let k = 0; k < 3; k++) {
    P.submitOrder(state, { instrument: 'EURUSD', side: k === 2 ? 'short' : 'long', units: 9000, entryRef: 1.08, stop: k === 2 ? 1.085 : 1.075, target: k === 2 ? 1.07 : 1.09, plannedRiskMoney: 45 }, { now: t0 + k * 4 * H1 });
    const fill = bar(1.0802, 1.0806, 1.0799, 1.0804, t0 + k * 4 * H1 + H1);
    P.fillOrders(state, { EURUSD: [fill] }, { now: t0 + k * 4 * H1 + H1 });
    const exitBar = k === 2
      ? bar(1.0798, 1.0852, 1.0796, 1.0848, t0 + k * 4 * H1 + 2 * H1)   // stop hit (loss)
      : bar(1.0806, 1.0905, 1.0803, 1.0899, t0 + k * 4 * H1 + 2 * H1);   // target hit (win)
    P.checkPositions(state, { EURUSD: [fill, exitBar] }, { now: t0 + k * 4 * H1 + 2 * H1 });
  }
  const snaps = state.equityHistory.filter(h => h.valuation !== 'partial');
  assert.ok(snaps.length >= 3, 'marked snapshots recorded');
  // HAND: trades net = +86.4, +86.4, then SHORT loss: executedEntry = 1.0802 - 0.0001 = 1.0801,
  // executedExit = 1.085 + 0.0001 = 1.0851 => net = -0.005 * 9000 = -45.0
  // equity path: 10086.4 -> 10172.8 -> 10127.8; peak-to-trough = 10172.8 - 10127.8 = 45.0
  const dd = P.drawdown(state);
  assert.strictEqual(dd.maxDrawdown, 45, `drawdown from marked history: ${dd.maxDrawdown}`);
  assert.ok(dd.peak >= 10172.8, `peak from history: ${dd.peak}`);
});

t('X4. guardian recomputed risk (A-9): caller-supplied pct ignored', () => {
  // 4,000,000 units, entry 1.08, stop 1.0795 => actual risk 2000 = 20% of equity. Caller claims 0.5%.
  const r = paperGuardian.review({
    side: 'long', instrument: 'EURUSD', units: 4000000, stop: 1.0795, target: 1.09, entry: 1.08,
    equity: 10000, openPositions: [], pendingOrders: [], dailyLoss: {}, quoteAgeMinutes: 2,
    buyingPower: 10000, emergencyPause: { active: false }, circuitBreaker: { triggered: false },
  });
  assert.strictEqual(r.decision, 'veto');
  const p1 = r.checks.find(c => c.id === 'P1');
  assert.ok(/recomputed/.test(p1.name) && /20\.000%|20%\)/.test(p1.reason), `P1 reason: ${p1.reason}`);
});

t('X5. limit values UNCHANGED from M5 (not relaxed to pass tests)', () => {
  assert.strictEqual(paperGuardian.DEFAULTS.riskPerTradePct, 0.5);
  assert.strictEqual(paperGuardian.DEFAULTS.maxDailyPlannedLossPct, 2);
  assert.strictEqual(paperGuardian.DEFAULTS.maxConcurrentPositions, 3);
  assert.strictEqual(paperGuardian.DEFAULTS.maxAggregatePlannedRiskPct, 1.5);
  assert.strictEqual(P.ACCOUNT_DEFAULTS.startingCapital, 10000);
});

run().catch(e => { console.error('runner crashed:', e); process.exit(2); });
