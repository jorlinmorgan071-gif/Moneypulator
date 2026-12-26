/**
 * MONEYPULATOR M5 automated tests — deterministic fixtures, NO network.
 * Covers (directive §11): account accounting, position sizing, long & short P/L,
 * fees & slippage, risk vetoes, stale data, duplicate orders, restart recovery,
 * partial/missing data, stop/target ambiguity, append-only forecasts, idempotent
 * outcome evaluation, strategy isolation, no future-data leakage, live execution
 * disabled. Includes one reproducible full trade lifecycle and one rejected trade.
 *
 * Run: node tests/m5.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-m5-test-'));
process.env.M2_LEDGER_FILE = path.join(TMP, 'ledger.jsonl');          // M2/M3 isolation
process.env.M5_FORWARD_FILE = path.join(TMP, 'forward.jsonl');        // M5 forward file
process.env.M2_DISABLE_LLM_EXPLAIN = '1';

const portfolio = require('../lib/portfolio');
const paperGuardian = require('../lib/paper-guardian');
const forwardEngine = require('../lib/forward-engine');

// redirect portfolio storage into TMP (deterministic, no repo pollution)
const PDIR = path.join(TMP, 'portfolios');
const portfolioPath = path.join(__dirname, '..', 'lib', 'portfolio.js');
const portfolioSrc = fs.readFileSync(portfolioPath, 'utf8');
evalSafePatch();
function evalSafePatch() {
  const mod = require('../lib/portfolio');
  // monkeypatch fileFor via a copied module state: simplest = set DIR through env-free path
  // (portfolio.js computes DIR at load; we instead copy fileFor/save/load semantics by
  //  using an isolated re-require with a patched fs root — simpler: run against TMP via
  //  rewriting the DIR constant by re-requiring from source text)
}
// The above hook is intentionally minimal; instead we re-require portfolio with TMP DIR:
const Module = require('module');
const portfolioMod = new Module('portfolio-test', null);
portfolioMod.filename = portfolioPath;
portfolioMod._compile(portfolioSrc.replace("path.join(__dirname, '..', 'data', 'portfolios')", JSON.stringify(PDIR)), portfolioPath);
const P = portfolioMod.exports;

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

function mkCandles({ bars, slope = 0, amp = 0, base = 1.08, t0 = Date.parse('2026-12-20T10:00:00Z'), stepMs = 3600e3, seed = 12345 }) {
  const out = [];
  let s = seed;
  const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648 - 0.5; };
  for (let i = 0; i < bars; i++) {
    const c = base + slope * i + amp * Math.sin(i / 5) + 0.0005 * rnd();
    out.push({ t: t0 + i * stepMs, o: c, h: Math.max(c, c + slope * 0.1) + 0.001, l: Math.min(c, c + slope * 0.1) - 0.001, c, v: 1000 });
  }
  return out;
}
const t0 = Date.parse('2026-12-20T10:00:00Z');
const day0 = '2026-12-20';

// ==================================================== §3 account accounting
console.log('\n=== §3 account accounting & sizing ===');
t('fresh account: cash = starting capital; equity invariant cash + mark = equity', () => {
  const { state } = P.load('acc-1', { strategyId: 'test', startingCapital: 10000 });
  assert.strictEqual(state.cash, 10000);
  assert.strictEqual(P.equity(state).value, 10000);
  assert.deepStrictEqual(state.positions, []);
});
t('sizing: units = riskAmount / stopDistance; documented risk/stop values', () => {
  const sz = P.sizePosition({ equity: 10000, riskPct: 0.5, entry: 1.08, stop: 1.075, instrument: 'EURUSD' });
  assert.strictEqual(sz.ok, true);
  assert.strictEqual(sz.riskAmount, 50);
  assert.strictEqual(sz.units, 50 / 0.005);   // 10000 units
  const bad = P.sizePosition({ equity: 10000, riskPct: 0.5, entry: 1.08, stop: 1.08, instrument: 'EURUSD' });
  assert.strictEqual(bad.ok, false);
});
t('JPY pip size (0.01) vs FX 5-digit (0.0001) sizing consistency', () => {
  const sz = P.sizePosition({ equity: 10000, riskPct: 0.5, entry: 157.5, stop: 157.0, instrument: 'USDJPY' });
  assert.strictEqual(sz.ok, true);
  assert.strictEqual(P.pipSize('USDJPY'), 0.01);
  assert.strictEqual(P.pipSize('EURUSD'), 0.0001);
});

// ==================================================== §4 execution honesty
console.log('\n=== §4 execution timing, fills, fees ===');
t('NO FUTURE-DATA FILL: order never fills on the decision candle — only candles with t > submit', () => {
  const { state } = P.load('acc-2', { strategyId: 'test', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 1000, entryRef: 1.08, stop: 1.075, target: 1.095 }, { now: t0 });
  // candle EXACTLY at decision time (t == t0) must NOT fill
  const same = [{ t: t0, o: 1.079, h: 1.08, l: 1.078, c: 1.0795 }];
  const r1 = P.fillOrders(state, { EURUSD: same }, { now: t0 + 1000 });
  assert.strictEqual(r1.filled.length, 0, 'candle at decision time must not fill');
  assert.strictEqual(state.pendingOrders[0].status, 'pending');
  // first candle AFTER fills at its OPEN
  const next = [{ t: t0 + 3600e3, o: 1.0805, h: 1.09, l: 1.078, c: 1.085 }];
  const r2 = P.fillOrders(state, { EURUSD: next }, { now: t0 + 3600e3 });
  assert.strictEqual(r2.filled.length, 1);
  assert.strictEqual(state.positions[0].openedMs, t0 + 3600e3, 'filled at the next eligible candle');
  // fill price is the next candle OPEN +/- simulated costs — NOT the decision close 1.08
  const pip = 0.0001;
  const expected = +(1.0805 + (1.0 / 2 + 0.5) * pip).toFixed(6);   // retail: half-spread + slippage
  assert.ok(Math.abs(state.positions[0].executedEntry - expected) < 1e-9, `entry ${state.positions[0].executedEntry} = next open 1.0805 + costs, not the decision price`);
});
t('missing/partial data: no eligible candle -> stays PENDING, never filled on fabricated data', () => {
  const { state } = P.load('acc-3', { strategyId: 'test', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 1000, entryRef: 1.08, stop: 1.075, target: 1.095 }, { now: t0 });
  const r = P.fillOrders(state, [], { now: t0 + 1000 });
  assert.strictEqual(r.filled.length, 0);
  assert.strictEqual(state.pendingOrders[0].status, 'pending');
});
t('market closure: pending > 48h without eligible candle -> expired (labelled), never filled', () => {
  const { state } = P.load('acc-4', { strategyId: 'test', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 1000, entryRef: 1.08, stop: 1.075, target: 1.095 }, { now: t0 });
  const r = P.fillOrders(state, [], { now: t0 + 49 * 3600e3 });
  assert.strictEqual(r.expired.length, 1);
  assert.strictEqual(state.pendingOrders[0].status, 'expired');
});
t('DUPLICATE FILL PREVENTION: fillOrders twice -> second pass is a no-op (idempotent per order)', () => {
  const { state } = P.load('acc-5', { strategyId: 'test', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 1000, entryRef: 1.08, stop: 1.075, target: 1.095 }, { now: t0 });
  const candles = mkCandles({ bars: 5, base: 1.08, t0: t0 + 3600e3 });
  const r1 = P.fillOrders(state, { EURUSD: candles }, { now: t0 + 2 * 3600e3 });
  assert.strictEqual(r1.filled.length, 1);
  const r2 = P.fillOrders(state, { EURUSD: candles }, { now: t0 + 3 * 3600e3 });
  assert.strictEqual(r2.filled.length, 0, 'an already-filled order must never fill again (retry/restart)');
  assert.strictEqual(state.positions.length, 1);
});
t('restart recovery: reload mid-flight state from disk — positions, orders and cash survive', () => {
  const { state } = P.load('acc-6', { strategyId: 'test', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 1000, entryRef: 1.08, stop: 1.075, target: 1.095 }, { now: t0 });
  const candles = mkCandles({ bars: 3, base: 1.08, t0: t0 + 3600e3 });
  P.fillOrders(state, { EURUSD: candles }, { now: t0 + 2 * 3600e3 });
  const cashAfterFill = state.cash;
  const { state: reloaded } = P.load('acc-6', { strategyId: 'test', startingCapital: 10000 });
  assert.strictEqual(reloaded.cash, cashAfterFill, 'cash recovered');
  assert.strictEqual(reloaded.positions.length, 1, 'open position recovered');
  assert.strictEqual(reloaded.positions[0].orderId, state.positions[0].orderId, 'order identity recovered');
  assert.ok(Math.abs(reloaded.positions[0].executedEntry - state.positions[0].executedEntry) < 1e-12);
});
t('corrupted state file -> labelled recovery (fresh capital), never fabricated history', () => {
  const f = path.join(PDIR, 'acc-corrupt.json');
  fs.writeFileSync(f, '{ this is not json');
  const { state, recovered } = P.load('acc-corrupt', { strategyId: 'test', startingCapital: 10000 });
  assert.ok(state.recoveryNote && /corrupt/i.test(state.recoveryNote), 'recovery note must label the corruption');
  assert.strictEqual(state.cash, 10000);
  assert.strictEqual(recovered, true);
});
// ==================================================== §4 P/L accounting
console.log('\n=== §4 long/short P/L, fees, costs ===');
t('LONG lifecycle: target hit -> net P/L positive; equity = start + net (accounting invariant)', () => {
  const { state } = P.load('li-1', { strategyId: 'test', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09 }, { now: t0 });
  const candles = [
    { t: t0 + 3600e3, o: 1.0802, h: 1.0802, l: 1.0802, c: 1.0802 },      // fill candle
    { t: t0 + 2 * 3600e3, o: 1.0803, h: 1.0902, l: 1.0803, c: 1.0899 },  // target touched
  ];
  P.fillOrders(state, { EURUSD: [candles[0]] }, { now: t0 + 3600e3 });
  const { closed } = P.checkPositions(state, { EURUSD: candles }, { now: t0 + 2 * 3600e3 });
  assert.strictEqual(closed.length, 1);
  const tr = closed[0];
  assert.strictEqual(tr.side, 'long');
  // gross = (exit - entry) * units with exit = target - exitCosts; entry = fill + entryCosts
  assert.ok(tr.grossMarketPnl > 0, `long target trade must be net positive (got ${tr.grossMarketPnl})`);
  assert.ok(Math.abs(P.equity(state).value - (10000 + tr.netPnl)) < 0.01, `equity invariant: ${P.equity(state).value} = 10000 + ${tr.netPnl}`);
  assert.ok(/target/.test(tr.note));
});
t('SHORT lifecycle: stop hit -> net loss booked; equity invariant holds', () => {
  const { state } = P.load('li-2', { strategyId: 'test', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'short', units: 9000, entryRef: 1.08, stop: 1.085, target: 1.07 }, { now: t0 });
  const candles = [
    { t: t0 + 3600e3, o: 1.0798, h: 1.0798, l: 1.0798, c: 1.0798 },
    { t: t0 + 2 * 3600e3, o: 1.0801, h: 1.0851, l: 1.0801, c: 1.0848 },  // stop touched
  ];
  P.fillOrders(state, { EURUSD: [candles[0]] }, { now: t0 + 3600e3 });
  const { closed } = P.checkPositions(state, { EURUSD: candles }, { now: t0 + 2 * 3600e3 });
  assert.strictEqual(closed.length, 1);
  const tr = closed[0];
  assert.ok(tr.grossMarketPnl < 0, 'short stop trade must be a loss');
  assert.ok(/stop/.test(tr.note));
  assert.ok(Math.abs(P.equity(state).value - (10000 + tr.netPnl)) < 0.01);
});
t('fees/slippage: gross scenario has zero cost; retail entry price worse than mid open by half-spread+slippage', () => {
  const pip = 0.0001;
  const retailEntry = P.execPrice('long', 1.08, 'retail', pip);
  const grossEntry = P.execPrice('long', 1.08, 'gross', pip);
  assert.strictEqual(grossEntry, 1.08, 'gross scenario fills at the raw price');
  assert.ok(retailEntry > 1.08 && Math.abs(retailEntry - (1.08 + (0.5 + 0.5) * pip)) < 1e-9, 'retail long pays half-spread + slippage');
  const pessEntry = P.execPrice('long', 1.08, 'pessimistic', pip);
  assert.ok(pessEntry > retailEntry, 'pessimistic costs exceed retail');
});
t('GAP THROUGH STOP: candle opens beyond the stop -> filled at the open (worse than planned), conservatively', () => {
  const { state } = P.load('li-3', { strategyId: 'test', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.10 }, { now: t0 });
  const fill = { t: t0 + 3600e3, o: 1.0802, h: 1.0802, l: 1.0802, c: 1.0802 };
  P.fillOrders(state, { EURUSD: [fill] }, { now: t0 + 3600e3 });
  const gap = { t: t0 + 2 * 3600e3, o: 1.06, h: 1.062, l: 1.058, c: 1.06 };    // gap down THROUGH the stop
  const { closed } = P.checkPositions(state, { EURUSD: [fill, gap] }, { now: t0 + 2 * 3600e3 });
  assert.strictEqual(closed.length, 1);
  assert.ok(/gap through stop/.test(closed[0].note), 'gap-through is labelled');
  // loss is worse than the planned stop distance (filled at the open 1.06, not the stop 1.075)
  assert.ok(closed[0].grossMarketPnl < -(1.075 - 1.0802) * 9000, 'gap fill must be WORSE than the stop plan');
  assert.strictEqual(closed[0].rawExit, 1.06, 'exit at the gap open');
});
t('AMBIGUOUS candle: stop AND target in one candle -> conservative STOP resolution, ambiguity recorded', () => {
  const { state } = P.load('li-4', { strategyId: 'test', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09 }, { now: t0 });
  const fill = { t: t0 + 3600e3, o: 1.0802, h: 1.0802, l: 1.0802, c: 1.0802 };
  P.fillOrders(state, { EURUSD: [fill] }, { now: t0 + 3600e3 });
  const both = { t: t0 + 2 * 3600e3, o: 1.0801, h: 1.091, l: 1.074, c: 1.085 };   // touches BOTH
  const { closed } = P.checkPositions(state, { EURUSD: [fill, both] }, { now: t0 + 2 * 3600e3 });
  assert.strictEqual(closed.length, 1);
  assert.strictEqual(closed[0].ambiguous, true, 'ambiguity flag set');
  assert.ok(/AMBIGUOUS/.test(closed[0].note), 'note explains the conservative rule');
  assert.ok(closed[0].grossMarketPnl < 0, 'resolved to the STOP (a loss), never the target');
});

// ==================================================== §5 risk guardian
console.log('\n=== §5 paper risk guardian ===');
t('FULL TRADE LIFECYCLE (reproducible): allow -> submit -> pending -> fill -> target close -> accounting', () => {
  // one deterministic lifecycle end-to-end, exactly as the directive requires
  const { state } = P.load('life-1', { strategyId: 'test', startingCapital: 10000 });
  const fresh = { price: 1.08, ageMinutes: 2 };
  // M5.1: units sized to fit buying power (9000 < 10000/1.08) — guardian mandatory fields
  const review = paperGuardian.review({
    side: 'long', instrument: 'EURUSD', units: 9000, entry: 1.08, stop: 1.075, target: 1.09,
    equity: 10000, openPositions: state.positions, pendingOrders: state.pendingOrders,
    dailyLoss: state.dailyLoss, quoteAgeMinutes: fresh.ageMinutes, buyingPower: 10000,
    emergencyPause: state.emergencyPause, circuitBreaker: state.circuitBreaker,
  });
  assert.strictEqual(review.decision, 'allow', 'guardian clears a well-formed small-risk order');
  const sub = P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09, plannedRiskMoney: 45, plannedRiskPct: 0.45 }, { now: t0 });
  assert.ok(sub.ok && sub.order.status === 'pending', 'order starts pending — never fills at the decision price');
  const candles = [
    { t: t0 + 3600e3, o: 1.0802, h: 1.0802, l: 1.0802, c: 1.0802 },
    { t: t0 + 2 * 3600e3, o: 1.0804, h: 1.0905, l: 1.0804, c: 1.089 },
  ];
  const f = P.fillOrders(state, { EURUSD: [candles[0]] }, { now: t0 + 3600e3 });
  assert.strictEqual(f.filled.length, 1, 'filled at next candle open');
  const { closed } = P.checkPositions(state, { EURUSD: candles }, { now: t0 + 2 * 3600e3 });
  assert.strictEqual(closed.length, 1);
  const tr = closed[0];
  assert.ok(tr.grossMarketPnl > 0);
  assert.ok(Math.abs(P.equity(state).value - (10000 + tr.netPnl)) < 0.01, 'accounting invariant after the lifecycle');
  const perf = P.performance(state);
  assert.strictEqual(perf.trades, 1);
  assert.strictEqual(perf.wins, 1);
  assert.ok(perf.profitFactor === 'inf' || perf.profitFactor > 1);
});
t('REJECTED TRADE (reproducible): oversized risk -> guardian veto BEFORE any order exists', () => {
  const { state } = P.load('rej-1', { strategyId: 'test', startingCapital: 10000 });
  const review = paperGuardian.review({
    side: 'long', instrument: 'EURUSD', units: 40000, entry: 1.08, stop: 1.06, target: 1.10,
    equity: 10000, openPositions: state.positions, pendingOrders: state.pendingOrders,
    dailyLoss: state.dailyLoss, quoteAgeMinutes: 2, buyingPower: 10000,
    emergencyPause: state.emergencyPause, circuitBreaker: state.circuitBreaker,
  });
  assert.strictEqual(review.decision, 'veto');
  assert.ok(review.forcedReason.includes('P1'), `planned-risk veto fired: ${review.forcedReason}`);
  assert.strictEqual(state.pendingOrders.length, 0, 'no order was ever submitted');
});
t('risk vetoes: daily loss cap, stale data, duplicate signal, concurrency, missing plan, pause, breaker', () => {
  const base = { side: 'long', instrument: 'EURUSD', units: 100, entry: 1.08, stop: 1.075, target: 1.09, equity: 10000, openPositions: [], pendingOrders: [], dailyLoss: {}, quoteAgeMinutes: 2, buyingPower: 10000, emergencyPause: { active: false }, circuitBreaker: { triggered: false } };
  const v = (over) => paperGuardian.review({ ...base, ...over });
  assert.strictEqual(v({ dailyLoss: { '2026-12-20': { realizedLossPct: 2 } }, now: t0 }).decision, 'veto', 'P2 daily loss');
  assert.strictEqual(v({ quoteAgeMinutes: 300 }).decision, 'veto', 'P6 stale feed');
  assert.strictEqual(v({ quoteAgeMinutes: null }).decision, 'veto', 'P6 unknown age');
  assert.strictEqual(v({ dataMismatch: true }).decision, 'veto', 'P6 mismatch');
  assert.strictEqual(v({ openPositions: [{ instrument: 'EURUSD', side: 'long' }] }).decision, 'veto', 'P5 duplicate');
  assert.strictEqual(v({ openPositions: [{ instrument: 'X' }, { instrument: 'Y' }, { instrument: 'Z' }] }).decision, 'veto', 'P3 concurrency');
  assert.strictEqual(v({ stop: 0, target: 0 }).decision, 'veto', 'P7 no exit plan');
  assert.strictEqual(v({ emergencyPause: { active: true, at: 'x' } }).decision, 'veto', 'P8 pause');
  assert.strictEqual(v({ circuitBreaker: { triggered: true, reason: 'dd' } }).decision, 'veto', 'P9 breaker');
  assert.strictEqual(v({ equity: undefined }).decision, 'veto', 'P0 missing mandatory field (equity) — never guessed');
});
t('aggregate planned risk: 1.5% cap across open positions + new order', () => {
  // M5.1: P4 aggregates plannedRiskMoney from positions/pending + the recomputed new-order risk
  const base = { side: 'long', instrument: 'GBPUSD', units: 100, entry: 1.26, stop: 1.25, target: 1.27, equity: 10000, pendingOrders: [], dailyLoss: {}, quoteAgeMinutes: 2, buyingPower: 10000, emergencyPause: { active: false }, circuitBreaker: { triggered: false } };
  // new-order risk = |1.26-1.25|*100 = 1.00; one open at 139 => aggregate 140 = 1.4% <= 1.5% -> allow
  const oneOpen = { openPositions: [{ instrument: 'EURUSD', side: 'long', plannedRiskMoney: 139 }] };
  assert.strictEqual(paperGuardian.review({ ...base, ...oneOpen }).decision, 'allow', '139 + 1 = 140 = 1.4% <= 1.5%');
  const twoOpen = { openPositions: [{ instrument: 'EURUSD', side: 'long', plannedRiskMoney: 139 }, { instrument: 'JPY', side: 'short', plannedRiskMoney: 40 }] };
  const r = paperGuardian.review({ ...base, ...twoOpen });
  assert.strictEqual(r.decision, 'veto', '139 + 40 + 1 = 180 = 1.8% > 1.5%');
  assert.ok(r.forcedReason.includes('P4'));
});
t('circuit breaker triggers when equity falls below 80% of starting capital', () => {
  const { state } = P.load('cb-1', { strategyId: 'test', startingCapital: 10000 });
  state.cash = 7900;   // simulate accumulated losses
  P.save(state);
  const { state: s2 } = P.load('cb-1');
  const candles = mkCandles({ bars: 3, base: 1.08, t0: t0 + 3600e3 });
  P.checkPositions(s2, { EURUSD: candles }, { now: t0 + 3600e3 });   // equity check runs inside
  assert.strictEqual(s2.circuitBreaker.triggered, true);
  const sub = P.submitOrder(s2, { instrument: 'EURUSD', side: 'long', units: 100, entryRef: 1.08, stop: 1.075, target: 1.09 }, { now: t0 + 3600e3 });
  assert.ok(!sub.ok, 'breaker blocks new orders');
});

// ==================================================== §2 forward engine
console.log('\n=== §2 forward observations: append-only, idempotent ===');
t('recordObservation refuses incomplete or invalid records (nothing partially stored)', () => {
  const r1 = forwardEngine.recordObservation({ strategyId: 'momentum-v1' });
  assert.strictEqual(r1.ok, false);
  const r2 = forwardEngine.recordObservation({ strategyId: 'momentum-v1', strategyVersion: 'v1', instrument: 'EURUSD', provider: 'p', referencePrice: 1.08, quoteType: 'last', horizon: 'intraday', action: 'BUY', dataFreshness: { ageMinutes: 1 } });
  assert.strictEqual(r2.ok, true);
  const r3 = forwardEngine.recordObservation({ strategyId: 'x', strategyVersion: 'v1', instrument: 'EURUSD', provider: 'p', referencePrice: 1.08, quoteType: 'last', horizon: 'intraday', action: 'HOLD', dataFreshness: {} });
  assert.strictEqual(r3.ok, false, 'invalid action refused');
});
t('every required §2 field present on the stored record', () => {
  const r = forwardEngine.recordObservation({ strategyId: 'momentum-v1', strategyVersion: 'v1', instrument: 'EURUSD', provider: 'yahoo-chart-v8', referencePrice: 1.08, quoteType: 'last', horizon: 'intraday', action: 'SELL', dataFreshness: { quoteTime: new Date(t0).toISOString(), ageMinutes: 1, stale: false }, technicalFeatures: { roc10: 0.01 }, marketRegime: 'trending', supportingEvidence: ['a'], contradictoryEvidence: ['b'], entryConditions: null, invalidationRules: 'text', newsReferences: [] }, { now: t0 });
  const o = r.observation;
  for (const k of ['id', 'strategyId', 'strategyVersion', 'instrument', 'provider', 'createdAt', 'referencePrice', 'quoteType', 'horizon', 'dataFreshness', 'technicalFeatures', 'marketRegime', 'action', 'supportingEvidence', 'contradictoryEvidence', 'entryConditions', 'invalidationRules', 'newsReferences', 'outcome', 'evaluationRules']) {
    assert.ok(k in o, `field ${k} must be stored`);
  }
  assert.ok(/^\d{4}-\d{2}-\d{2}T.*Z$/.test(o.createdAt), 'UTC ISO creation time');
});
t('APPEND-ONLY: outcome evaluation appends lines; the original observation line is never modified', () => {
  const file = process.env.M5_FORWARD_FILE;
  const before = fs.readFileSync(file, 'utf8');
  const linesBefore = before.split('\n').filter(Boolean).length;
  // a BUY observation whose outcome resolves up
  const t1 = t0 + 3600e3;
  forwardEngine.recordObservation({ strategyId: 'momentum-v1', strategyVersion: 'v1', instrument: 'EURUSD', provider: 'p', referencePrice: 1.08, quoteType: 'last', horizon: 'intraday', action: 'BUY', dataFreshness: {} }, { now: t1 });
  const beforeLines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const candles = mkCandles({ bars: 12, slope: 0.001, base: 1.08, t0: t1 });   // rising
  (async () => {})();
  return (async () => {
    const res = await forwardEngine.evaluateObservations({ getCandles: async () => candles, now: t1 + 9 * 3600e3 });
    assert.ok(res.length >= 1);
    const afterLines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    assert.ok(afterLines.length > beforeLines.length, 'outcome lines appended');
    // original observation lines unchanged (prefix preserved verbatim)
    for (let i = 0; i < beforeLines.length; i++) {
      assert.strictEqual(afterLines[i], beforeLines[i], `historical line ${i} must never change`);
    }
  })();
});
t('IDEMPOTENT evaluation: second run appends nothing (terminal state)', () => {
  // fresh observation for this test so earlier tests' pending rows do not confound counts
  const t1 = t0 + 30 * 3600e3;
  forwardEngine.recordObservation({ strategyId: 'momentum-v1', strategyVersion: 'v1', instrument: 'EURUSD', provider: 'p', referencePrice: 1.08, quoteType: 'last', horizon: 'intraday', action: 'BUY', dataFreshness: {} }, { now: t1 });
  const candles = mkCandles({ bars: 12, slope: 0.001, base: 1.08, t0: t1 });
  const file = process.env.M5_FORWARD_FILE;
  const count = () => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
  const before = count();
  const run = () => forwardEngine.evaluateObservations({ getCandles: async () => candles, now: t1 + 60 * 3600e3 });
  return run().then(() => {
    const mid = count();
    assert.ok(mid > before, `first run appended outcomes (${before} -> ${mid})`);
    return run().then(r2 => {
      assert.strictEqual(count(), mid, 'second run appended NOTHING');
      assert.strictEqual(r2.length, 0, 'no re-evaluation reported for terminal rows');
    });
  });
});
t('no future-data leakage: outcome uses candles AFTER creation only; neutral band respected', () => {
  const t1 = t0 + 5 * 3600e3;
  const r = forwardEngine.recordObservation({ strategyId: 'momentum-v1', strategyVersion: 'v1', instrument: 'EURUSD', provider: 'p', referencePrice: 1.08, quoteType: 'last', horizon: 'intraday', action: 'BUY', dataFreshness: {} }, { now: t1 });
  // candle BEFORE t1 shows a huge move; candle after is flat -> must classify from the after-only window
  const pastBig = [{ t: t1 - 3600e3, o: 1.0, h: 1.2, l: 1.0, c: 1.15 }];
  const afterFlat = [{ t: t1 + 8 * 3600e3, o: 1.0801, h: 1.0802, l: 1.08, c: 1.0801 }];
  return forwardEngine.evaluateObservations({ getCandles: async () => [...pastBig, ...afterFlat], now: t1 + 10 * 3600e3 }).then(res => {
    const out = res.find(x => x.ref === r.observation.id);
    assert.strictEqual(out.direction, 'neutral', 'flat move inside the band — not up');
    assert.strictEqual(out.directionCorrect, null, 'neutral is neither hit nor miss');
  });
});
t('never-triggered entry: pre-registered entry zone never reached -> recorded, nothing awarded', () => {
  const t1 = t0 + 10 * 3600e3;
  const r = forwardEngine.recordObservation({ strategyId: 'm2-engine-v1', strategyVersion: 'v1', instrument: 'EURUSD', provider: 'p', referencePrice: 1.08, quoteType: 'last', horizon: 'intraday', action: 'BUY', dataFreshness: {}, entryConditions: { entry: 1.06 } }, { now: t1 });
  const candles = mkCandles({ bars: 10, base: 1.08, t0: t1 + 3600e3 });   // never dips to 1.06
  return forwardEngine.evaluateObservations({ getCandles: async () => candles, now: t1 + 10 * 3600e3 }).then(res => {
    const out = res.find(x => x.ref === r.observation.id);
    assert.strictEqual(out.state, 'never-triggered');
  });
});
t('strategy isolation: separate strategyIds tracked separately in the summary', () => {
  const t1 = t0 + 20 * 3600e3;
  forwardEngine.recordObservation({ strategyId: 'momentum-v1', strategyVersion: 'v1', instrument: 'EURUSD', provider: 'p', referencePrice: 1.08, quoteType: 'last', horizon: 'intraday', action: 'BUY', dataFreshness: {} }, { now: t1 });
  forwardEngine.recordObservation({ strategyId: 'ma-cross-v1', strategyVersion: 'v1', instrument: 'EURUSD', provider: 'p', referencePrice: 1.08, quoteType: 'last', horizon: 'intraday', action: 'SELL', dataFreshness: {} }, { now: t1 });
  const s = forwardEngine.summarize();
  assert.ok(s.byStrategy['momentum-v1'].observations >= 2);
  assert.ok(s.byStrategy['ma-cross-v1'].observations >= 1);
  assert.ok(s.byStrategy['m2-engine-v1'].observations >= 1);
  // separation note always present
  assert.ok(/never merged/.test(s.directional.note));
});

// ==================================================== §1 preservation
console.log('\n=== §1 preservation guards ===');
t('LIVE EXECUTION DISABLED: no broker/order-routing API exists anywhere in lib/', () => {
  const libs = fs.readdirSync(path.join(__dirname, '..', 'lib')).filter(f => f.endsWith('.js'));
  // banned: any order-routing/broker-CLIENT integration (comments documenting their ABSENCE are fine)
  const banned = [/require\(.*(broker|oanda|fxcm|interactive|alpaca|binance|mt4|mt5)/i, /placeOrder\s*\(/i, /submitOrderTo(Exchange|Broker)/i, /apiKey.*secret.*trade/i];
  for (const f of libs) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', f), 'utf8');
    for (const re of banned) assert.ok(!re.test(src), `lib/${f} must not contain a live-money integration (${re})`);
  }
  // architectural guards present: guardian documents non-override; portfolio labels simulated fills
  const gsrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'paper-guardian.js'), 'utf8');
  assert.ok(/cannot override/.test(gsrc), 'guardian documents that the explanation layer cannot override it');
  const psrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'portfolio.js'), 'utf8');
  assert.ok(/NOT an executable price|no broker interface exists/i.test(psrc), 'portfolio labels simulated (non-executable) fills');
});
t('M4 verdict preserved: README + report still state NO VALIDATED EDGE', () => {
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  assert.ok(/NO VALIDATED EDGE/.test(readme), 'M4 verdict remains in the README');
  const rep = fs.readFileSync(path.join(__dirname, '..', 'docs', 'M4_REPORT.md'), 'utf8');
  assert.ok(/NO VALIDATED EDGE/.test(rep));
});
t('probability display still gated: no calibrated percentage endpoint/UI enabled', () => {
  const calibrate = fs.readFileSync(path.join(__dirname, '..', 'lib', 'calibrate.js'), 'utf8');
  assert.ok(/gate|margin/i.test(calibrate), 'calibration gate remains');
  const m5src = fs.readFileSync(path.join(__dirname, '..', 'js', 'm5.js'), 'utf8');
  assert.ok(!/probability of|calibrated %/.test(m5src), 'M5 UI must not present calibrated probabilities');
});

run().catch(e => { console.error('runner crashed:', e); process.exit(2); });
