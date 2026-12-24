/**
 * Headless engine test: runs the real browser modules in Node with a DOM shim,
 * advances 60 sessions, runs the validation lab, and prints verification numbers.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ctx = {
  window: {},
  console,
  Math, Date, JSON, Object, Array, Number, String, Boolean, RegExp, Error, isFinite, parseInt, parseFloat, undefined,
  setTimeout: (fn) => fn(),            // run immediately for deterministic test
  requestAnimationFrame: () => 0,
  document: undefined, navigator: {},
};
vm.createContext(ctx);
vm.runInContext('var MP; window.MP = (window.MP || (MP = {}));', ctx);
vm.runInContext('this.MP = window.MP;', ctx);

const load = f => vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx, { filename: f });

load('../js/sim.js');
load('../js/quant.js');
load('../js/trade.js');
load('../js/lab.js');

const { MP } = ctx.window;

// ---------- 1) generate market ----------
const gen = MP.Sim.generate(504);
console.log('sessions:', gen.sessions, 'assets:', MP.Sim.ASSETS.length, 'events:', MP.Sim.allEvents().length);

// spot checks
const aapl = MP.Sim.series('AAPL');
console.log('AAPL last bar:', { o: aapl[503].o.toFixed(2), c: aapl[503].c.toFixed(2), v: aapl[503].v });
console.log('regimes seen:', [...new Set(MP.Sim.regimeTimeline.map(r => r.regime))].join(','));

// ---------- 2) feature sanity: no look-ahead ----------
const f1 = MP.Quant.features('AAPL', 100);
const f2 = MP.Quant.features('AAPL', 101);
console.log('feat@100 price:', f1.price.toFixed(2), 'feat@101 price:', f2.price.toFixed(2));
if (f1.price === f2.price) throw new Error('features not moving with time — look-ahead or static');

// ---------- 3) ensemble output ----------
const fc = MP.Quant.ensemble('NVDA', 200);
console.log('ensemble NVDA@200:', { agg: fc.aggregate.toFixed(3), pUp: fc.pUp.toFixed(3), vol: fc.vol.toFixed(3), abstain: fc.abstain, regime: fc.regime });

// ---------- 4) paper account + strategy over 60 sessions ----------
const acct = new MP.Trade.PaperAccount();
const strat = new MP.Trade.Strategy(acct);
let filled = 0, rejected = 0, notrade = 0;
for (let d = 40; d <= 400; d += 5) {
  acct.startDay(d);
  const before = acct.ledger.length;
  const decs = strat.onDay(d);
  acct.step(d);
  const recs = acct.ledger.slice(before);
  filled += recs.filter(r => r.state === 'FILLED').length;
  rejected += recs.filter(r => r.state === 'REJECTED').length;
  notrade += recs.filter(r => r.state === 'NO-TRADE').length;
}
const prices = {};
MP.Sim.ASSETS.forEach(a => prices[a.sym] = MP.Sim.bar(a.sym, 400).c);
acct.mark(prices, 400);
const snap = acct.snapshot(prices);
console.log('PAPER RUN -> filled:', filled, 'rejected:', rejected, 'abstain:', notrade);
console.log('equity:', snap.equity.toFixed(2), 'cash:', snap.cash.toFixed(2), 'positions:', snap.positions.map(p => `${p.sym}×${p.qty}`).join(' '));
console.log('ledger records:', acct.ledger.length, 'equityCurve points:', acct.equityCurve.length);

// accounting invariant: equity == cash + Σ qty*mark
const inv = snap.equity - (snap.cash + snap.positions.reduce((s, p) => s + p.qty * p.px, 0));
console.log('accounting invariant error:', inv.toFixed(6));

// ---------- 5) validation lab ----------
const res = MP.Lab.walkForward({ startDay: 40, stride: 5 });
console.log('LAB -> net:', (res.stats.netReturn * 100).toFixed(2) + '%', 'bench:', (res.stats.benchmark * 100).toFixed(2) + '%',
  'sharpe:', res.stats.sharpe.toFixed(2), 'maxDD:', (res.stats.maxDD * 100).toFixed(2) + '%',
  'trades:', res.stats.nTrades, 'fees:', res.stats.fees.toFixed(2));
console.log('LAB cal rows:', res.calibration.rows.length, 'brier:', res.calibration.brier === null ? 'null' : res.calibration.brier.toFixed(4));
const gates = MP.Lab.promotionGates(res.stats, res.calibration);
console.log('GATES:', gates.gates.map(g => `${g.pass ? 'PASS' : 'FAIL'}:${g.name}`).join(' | '), '=>', gates.passed ? 'ELIGIBLE' : 'HOLD');

// ---------- 6) kill switch veto test ----------
const acct2 = new MP.Trade.PaperAccount();
acct2.killSwitch = true;
acct2.day = 100;
const r2 = acct2.submit('AAPL', 'BUY', 5, MP.Quant.ensemble('AAPL', 100), 'test');
console.log('kill-switch order state:', r2.state, '| reasons:', r2.guardian.reasons.join(','));
if (r2.state !== 'REJECTED') throw new Error('kill switch failed to veto');

// ---------- 7) determinism: same seed twice ----------
MP.Sim.state.reseed(42); MP.Sim.generate(504);
const c1 = MP.Sim.series('SPY')[250].c;
MP.Sim.state.reseed(42); MP.Sim.generate(504);
const c2 = MP.Sim.series('SPY')[250].c;
console.log('determinism:', c1 === c2 ? 'REPRODUCIBLE' : 'MISMATCH');

console.log('\nALL ENGINE TESTS DONE');
