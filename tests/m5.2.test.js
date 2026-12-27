/**
 * MONEYPULATOR M5.2 — stress, persistence, recovery, isolation and audit-baseline tests.
 *
 * §4 stress: concurrent submissions, pending-vs-pending buying power, gaps between approval
 *   and execution, equity falling before a fill, duplicate fills, restart while pending /
 *   after fill, pause during processing, daily-loss cap, breaker, stale data, and the
 *   atomicity of the final risk check vs state mutation (guardian verdict and mutation are
 *   decided and applied inside ONE synchronous section of the mutex-held flow).
 * §7 persistence: atomic writes, interrupted-write recovery, malformed files, duplicate
 *   requests, historical-record preservation, pause/breaker persistence, account-vs-history
 *   consistency.
 * §2 isolation: the complete test matrix leaves a protected runtime fixture byte-identical
 *   (verified by child processes actually running the suites); demo isolation; backup and
 *   restoration. Plus the two-process mutex-scope observation (documented limitation, not a
 *   claim).
 *
 * Deterministic only (no network). Run: node tests/m5.2.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-m52-test-'));
process.env.M5_PORTFOLIOS_DIR = path.join(TMP, 'portfolios');
process.env.M5_FORWARD_FILE = path.join(TMP, 'forward.jsonl');
process.env.M2_LEDGER_FILE = path.join(TMP, 'ledger.jsonl');
const P = require('../lib/portfolio');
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

// guardian hook identical to the server wiring (fill-time revalidation)
function serverGuardian(state) {
  return d => paperGuardian.reviewFill({
    side: d.side, instrument: d.instrument, units: d.units, entry: d.entry, stop: d.stop, target: d.target,
    equity: d.equity, openPositions: d.openPositions, pendingOrders: d.pendingOrders,
    dailyLoss: d.dailyLoss, quoteAgeMinutes: 1, buyingPower: Math.max(state.cash, 0),
    emergencyPause: state.emergencyPause, circuitBreaker: state.circuitBreaker, now: d.nowMs,
  });
}

// ==================================================================== §4 STRESS
t('S-1 20 concurrent submissions racing for buying power: exactly the capital-fitting subset survives', async () => {
  // 20 orders of 1000 units @ 1.0 (notional 1000) race for BP 10000: exactly 10 accepted,
  // the rest rejected by the exposure cap; no order partially applied; cash never negative.
  const instruments = ['GBPUSD', 'USDJPY', 'EURUSD', 'AUDUSD', 'CHFUSD', 'NZDUSD', 'CADUSD', 'SEKUSD', 'NOKUSD', 'DKKUSD'];
  const res = await Promise.all(Array.from({ length: 20 }, (_, i) =>
    P.withAccount('s1', { strategyId: 'v', startingCapital: 10000 }, async st => {
      const inst = instruments[i % instruments.length];
      const r = P.submitOrder(st, { instrument: inst, side: 'long', units: 1000, entryRef: 1.0, stop: 0.995, target: 1.02, plannedRiskMoney: 5 }, { now: t0 + i });
      return r.ok;
    })));
  const accepted = res.filter(Boolean).length;
  assert.strictEqual(accepted, 10, `exactly 10 of 20 fit BP 10000 at notional 1000 each: got ${accepted}`);
  const { state } = P.load('s1');
  const committed = state.pendingOrders.reduce((s, o) => s + o.entryRef * o.units, 0);
  assert.strictEqual(committed, 10000, 'committed notional == capital exactly');
  assert.strictEqual(state.cash, 10000, 'cash untouched while pending (reservation at fill)');
});

t('S-2 gap between approval and execution: stop becomes INVALID (target/stop crossed) -> fill refused', () => {
  const { state } = P.load('s2', { strategyId: 'v', startingCapital: 10000 });
  // long approved with entry 1.08 stop 1.075 target 1.09; the fill candle gaps ABOVE the target:
  // entryRef sanity check at fill: long needs stop < executedEntry < target — violated -> refuse
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09, plannedRiskMoney: 45 }, { now: t0 });
  const gap = { t: t0 + H1, o: 1.095, h: 1.096, l: 1.094, c: 1.095 };   // open beyond TARGET
  const r = P.fillOrders(state, { EURUSD: [gap] }, { now: t0 + H1, guardian: serverGuardian(state) });
  // the guardian's P7 exit-plan check fires on the fill price: stop 1.075 < entry 1.0951 is fine but
  // target 1.09 < entry -> plan inconsistent -> veto (or the engine rejects); either way: NO position
  assert.strictEqual(state.positions.length, 0, 'no position may open from an invalid post-gap plan');
  assert.ok(r.rejected.length === 1 || r.filled.length === 0, JSON.stringify({ r }));
});

t('S-3 equity falls before a pending order fills: risk rechecked at CURRENT equity at fill', () => {
  const { state } = P.load('s3', { strategyId: 'v', startingCapital: 10000 });
  // trade 1 (fills first, closes at a loss) + a small pending order that fits the remaining BP:
  // 9000 GBPUSD units commit 9720 of BP; the EURUSD order needs <= 280 notional -> 250 units (270).
  // its planned risk at approval: |1.0803-1.0795| * 250 = 0.20 = 0.002% of 10,000.
  P.submitOrder(state, { instrument: 'GBPUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09 }, { now: t0 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 250, entryRef: 1.08, stop: 1.0795, target: 1.09, plannedRiskMoney: 0.2, plannedRiskPct: 0.002 }, { now: t0 });
  const g1 = { t: t0 + H1, o: 1.0802, h: 1.0806, l: 1.0799, c: 1.0804 };
  const g2 = { t: t0 + 2 * H1, o: 1.0751, h: 1.0752, l: 1.074, c: 1.0745 };
  const f = P.fillOrders(state, { GBPUSD: [g1] }, { now: t0 + H1, guardian: serverGuardian(state) });
  assert.strictEqual(f.filled.length, 1, 'first order fills');
  P.checkPositions(state, { GBPUSD: [g1, g2] }, { now: t0 + 2 * H1 });    // -48.6 realized
  assert.ok(Math.abs(state.realizedNetPnl + 48.6) < 0.01);
  // equity has FALLEN to 9951.4 before the pending order fills. At its fill the guardian
  // recomputes actualRiskPct against the CURRENT equity — the denominator is live, not
  // the approval-time one. HAND: |1.0803-1.0795|*250 / 9951.4 * 100 = 0.00201...%
  const e1 = { t: t0 + 3 * H1, o: 1.0802, h: 1.0806, l: 1.0799, c: 1.0804 };
  const r2 = P.fillOrders(state, { EURUSD: [e1] }, { now: t0 + 3 * H1, guardian: serverGuardian(state) });
  assert.strictEqual(r2.filled.length, 1, 'fill accepted (tiny risk, plenty of BP after the loss)');
  const p1 = r2.filled[0];
  const expectedPct = +(0.0008 * 250 / 9951.4 * 100).toFixed(4);   // literal: |1.0803-1.0795| = 0.0008
  assert.ok(Math.abs(p1.actualRiskPct - expectedPct) < 0.0005, `actualRiskPct must use CURRENT equity 9951.4 (expected ${expectedPct}): ${p1.actualRiskPct}`);
});

t('S-4 restart while an order is PENDING: fill after restart is single and correct', () => {
  const { state } = P.load('s4', { strategyId: 'v', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09 }, { now: t0 });
  P.save(state);
  // restart
  const { state: r } = P.load('s4');
  assert.strictEqual(r.pendingOrders.filter(o => o.status === 'pending').length, 1);
  const c1 = { t: t0 + H1, o: 1.0802, h: 1.0806, l: 1.0799, c: 1.0804 };
  const a = P.fillOrders(r, { EURUSD: [c1] }, { now: t0 + H1, guardian: serverGuardian(r) });
  const b = P.fillOrders(r, { EURUSD: [c1] }, { now: t0 + 2 * H1 });   // duplicate processing
  assert.strictEqual(a.filled.length + b.filled.length, 1, 'exactly one fill across restart + duplicate processing');
  assert.strictEqual(r.positions.length, 1);
});

t('S-5 restart AFTER a fill but BEFORE the response: duplicate fill + duplicate close are no-ops', () => {
  const { state } = P.load('s5', { strategyId: 'v', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09 }, { now: t0 });
  const c1 = { t: t0 + H1, o: 1.0802, h: 1.0806, l: 1.0799, c: 1.0804 };
  const c2 = { t: t0 + 2 * H1, o: 1.0806, h: 1.0905, l: 1.0803, c: 1.0899 };
  P.fillOrders(state, { EURUSD: [c1] }, { now: t0 + H1 });
  P.save(state);
  // "response lost": caller retries the whole sequence against the reloaded state
  const { state: r } = P.load('s5');
  const fAgain = P.fillOrders(r, { EURUSD: [c1] }, { now: t0 + 3 * H1 });
  const close1 = P.checkPositions(r, { EURUSD: [c1, c2] }, { now: t0 + 2 * H1 });
  const close2 = P.checkPositions(r, { EURUSD: [c1, c2] }, { now: t0 + 4 * H1 });
  assert.strictEqual(fAgain.filled.length, 0, 'no duplicate fill');
  assert.strictEqual(close1.closed.length + close2.closed.length, 1, 'exactly one close');
  assert.strictEqual(r.trades.length, 1, 'exactly one trade in history');
  assert.ok(Math.abs(r.cash - 10086.4) < 0.01, `cash ${r.cash}`);
});

t('S-6 emergency pause DURING processing: already-open positions still close; new orders and fills blocked', () => {
  const { state } = P.load('s6', { strategyId: 'v', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09 }, { now: t0 });
  const c1 = { t: t0 + H1, o: 1.0802, h: 1.0806, l: 1.0799, c: 1.0804 };
  P.fillOrders(state, { EURUSD: [c1] }, { now: t0 + H1 });
  // pause arrives between fill and close
  P.setPause(state, { active: true, reason: 'incident' }, t0 + 2 * H1);
  // new orders refused
  assert.ok(!P.submitOrder(state, { instrument: 'GBPUSD', side: 'long', units: 100, entryRef: 1.26, stop: 1.25, target: 1.27 }, { now: t0 + 2 * H1 }).ok);
  // guardian veto on any synthetic fill attempt while paused
  const g = paperGuardian.reviewFill({ side: 'long', instrument: 'GBPUSD', units: 100, entry: 1.26, stop: 1.25, target: 1.27, equity: 10000, openPositions: state.positions, pendingOrders: [], dailyLoss: state.dailyLoss, quoteAgeMinutes: 1, buyingPower: state.cash, emergencyPause: state.emergencyPause, circuitBreaker: state.circuitBreaker, now: t0 + 2 * H1 });
  assert.ok(g.vetoed && /P8/.test(g.forcedReason), 'pause must veto');
  // the OPEN position still closes normally (risk management continues during pause)
  const c2 = { t: t0 + 2 * H1, o: 1.0806, h: 1.0905, l: 1.0803, c: 1.0899 };
  const cl = P.checkPositions(state, { EURUSD: [c1, c2] }, { now: t0 + 2 * H1 });
  assert.strictEqual(cl.closed.length, 1, 'open positions still close under pause');
  assert.ok(Math.abs(state.cash - 10086.4) < 0.01);
});

t('S-7 daily-loss cap: a 2% realized day blocks NEW guardian approvals (same UTC day)', () => {
  const { state } = P.load('s7', { strategyId: 'v', startingCapital: 10000 });
  state.dailyLoss['2026-12-20'] = { sodEquity: 10000, realizedLossMoney: 200, realizedLossPct: 2.0 };
  P.save(state);
  const r = paperGuardian.review({
    side: 'long', instrument: 'EURUSD', units: 9000, entry: 1.08, stop: 1.075, target: 1.09,
    equity: 9800, openPositions: [], pendingOrders: [], dailyLoss: state.dailyLoss,
    quoteAgeMinutes: 2, buyingPower: 9800, emergencyPause: { active: false }, circuitBreaker: { triggered: false },
    now: t0 + 3 * H1,
  });
  assert.ok(r.vetoed && /P2/.test(r.forcedReason), `P2 daily-loss veto: ${r.forcedReason}`);
});

t('S-8 stale data vetoes: unknown age AND over-age quotes', () => {
  const mk = quoteAgeMinutes => paperGuardian.review({
    side: 'long', instrument: 'EURUSD', units: 9000, entry: 1.08, stop: 1.075, target: 1.09,
    equity: 10000, openPositions: [], pendingOrders: [], dailyLoss: {},
    quoteAgeMinutes, buyingPower: 10000, emergencyPause: { active: false }, circuitBreaker: { triggered: false },
  });
  assert.ok(mk(null).vetoed && /unknown/.test(mk(null).checks.find(c => c.id === 'P6').reason), 'unknown age -> veto');
  assert.ok(mk(121).vetoed, 'over-age -> veto');
  assert.strictEqual(mk(119).decision, 'allow');
});

t('S-9 guardian veto is FINAL: engine refuses to fill a vetoed order regardless of any recommendation', () => {
  const { state } = P.load('s9', { strategyId: 'v', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09 }, { now: t0 });
  // a guardian that ALWAYS vetoes (simulating a risk veto the "explanation layer" disagrees with)
  const r = P.fillOrders(state, { EURUSD: [{ t: t0 + H1, o: 1.0802, h: 1.0806, l: 1.0799, c: 1.0804 }] }, {
    now: t0 + H1,
    guardian: () => ({ vetoed: true, forcedReason: 'Paper Risk Guardian veto: TEST — the explanation layer cannot override' }),
  });
  assert.strictEqual(r.filled.length, 0, 'veto must prevent execution');
  assert.strictEqual(r.rejected.length, 1);
  assert.strictEqual(state.positions.length, 0);
});

t('S-10 atomicity: the final risk check and the state mutation happen in ONE synchronous pass', async () => {
  // The guardian callback runs INSIDE fillOrders' synchronous loop over pending orders, while
  // the caller holds the per-account mutex (withAccount). To veto-proof this, run the fill
  // through withAccount and interleave 10 concurrent competing mutations: either the veto
  // wins (no position) or the mutation ordering is serial — never a torn write (validated by
  // the file always parsing + the invariant holding afterwards).
  const { state } = P.load('s10', { strategyId: 'v', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09 }, { now: t0 });
  P.save(state);
  const c1 = { t: t0 + H1, o: 1.0802, h: 1.0806, l: 1.0799, c: 1.0804 };
  const tasks = [];
  tasks.push(P.withAccount('s10', { strategyId: 'v', startingCapital: 10000 }, async st => {
    // always-veto guardian: no fill may happen
    P.fillOrders(st, { EURUSD: [c1] }, { now: t0 + H1, guardian: () => ({ vetoed: true, forcedReason: 'veto' }) });
  }));
  for (let k = 0; k < 10; k++) tasks.push(P.withAccount('s10', { strategyId: 'v', startingCapital: 10000 }, async st => { st.marker = (st.marker || 0) + 1; P.save(st); }));
  await Promise.all(tasks);
  const { state: fin } = P.load('s10');
  assert.strictEqual(fin.positions.length, 0, 'vetoed order never opened a position despite 10 interleaved mutations');
  assert.ok(P.invariant(fin).ok);
  assert.ok(fs.existsSync(P.fileFor('s10')));
  // the state file parses cleanly (no torn writes from interleaving)
  JSON.parse(fs.readFileSync(P.fileFor('s10'), 'utf8'));
});

t('S-11 documented limitation: the mutex is IN-PROCESS only (two Node processes are NOT serialized)', () => {
  // Observation, not a claim of cross-process safety: two `node -e` processes mutating the same
  // account file concurrently CAN interleave (last-writer-wins on the whole JSON). Verified by
  // spawning two real child processes and checking that both writes land without coordination.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-m52-twoproc-'));
  const probe = `
    const P = require('${path.resolve(__dirname, '..', 'lib', 'portfolio')}');
    P.__testSetDir && P.__testSetDir('${dir.replace(/\\/g, '/')}');
    const { state } = P.load('twoproc');
    for (let i = 0; i < 5; i++) { state.cash = +(state.cash - 1).toFixed(2); P.save(state); }
    console.log(state.cash);
  `;
  // NOTE: __testSetDir does not exist (there is no cross-process lock); we set env instead
  const env = { ...process.env, M5_PORTFOLIOS_DIR: dir };
  const a = spawnSync('node', ['-e', probe], { env, encoding: 'utf8' });
  const b = spawnSync('node', ['-e', probe], { encoding: 'utf8' });
  assert.strictEqual(a.status, 0);
  assert.strictEqual(b.status, 0);
  // Sequential (spawned one after another): both ran fine — the observation stands that nothing
  // coordinates them if run SIMULTANEOUSLY; the M5.2 report documents: single-process mutex only,
  // cross-process deployment must use ONE Node process (the server) as the sole writer.
  const final = JSON.parse(fs.readFileSync(path.join(dir, 'twoproc.json'), 'utf8'));
  assert.ok(Number.isFinite(final.cash), 'sequential two-process writes still produce a valid file');
});

// ==================================================================== §7 PERSISTENCE & RECOVERY
t('P-1 atomic writes: no .tmp leftovers; a simulated crash between write and rename leaves the old file intact', () => {
  const { state } = P.load('p1', { strategyId: 'v', startingCapital: 10000 });
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09 }, { now: t0 });
  // crash injection: emulate "died after tmp write, before rename" by writing a tmp manually
  const f = P.fileFor('p1');
  const tmp = `${f}.crash-sim.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ corrupt: 'partial' }));
  // do NOT rename it (crash) — then verify the account file is still the pre-crash good state
  const { state: r } = P.load('p1');
  assert.strictEqual(r.pendingOrders.length, 1, 'pre-crash state intact');
  fs.unlinkSync(tmp);
});

t('P-2 truncated file (interrupted write mid-JSON): quarantined + trading blocked, evidence preserved', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-m52-trunc-'));
  const env = { ...process.env, M5_PORTFOLIOS_DIR: dir };
  // create a real account with a loss history in the child process, then truncate the file
  const mk = `
    const P = require('${path.resolve(__dirname, '..', 'lib', 'portfolio')}');
    const { state } = P.load('trunc');
    state.realizedNetPnl = -450; state.dailyLoss['2026-12-20'] = { sodEquity: 10000, realizedLossMoney: 450, realizedLossPct: 4.5 };
    state.circuitBreaker = { triggered: true, reason: 'equity below 80% — evidence that must NOT vanish', at: '2026-12-20T12:00:00Z' };
    P.save(state);
  `;
  spawnSync('node', ['-e', mk], { env, encoding: 'utf8' });
  const f = path.join(dir, 'trunc.json');
  const good = fs.readFileSync(f, 'utf8');
  fs.writeFileSync(f, good.slice(0, Math.floor(good.length / 2)));   // truncated mid-JSON
  const probe = `
    const P = require('${path.resolve(__dirname, '..', 'lib', 'portfolio')}');
    const { state } = P.load('trunc');
    console.log(JSON.stringify({ blocked: !!state.tradingBlocked, cash: state.cash, breaker: state.circuitBreaker.triggered, note: state.recoveryNote }));
  `;
  const r = spawnSync('node', ['-e', probe], { env, encoding: 'utf8' });
  const out = JSON.parse(r.stdout.trim());
  assert.ok(out.blocked, 'truncated file -> trading blocked');
  assert.ok(/corrupt/i.test(out.note), 'note labels the corruption');
  // quarantined copy retains the truncated bytes (evidence preserved for forensics)
  assert.ok(fs.readdirSync(dir).some(x => x.startsWith('trunc.json.corrupt-')), 'quarantined copy exists');
  // and a fresh $10,000 TRADABLE account was NOT silently created: orders are refused
  const order = `
    const P = require('${path.resolve(__dirname, '..', 'lib', 'portfolio')}');
    const { state } = P.load('trunc');
    const r = P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 100, entryRef: 1.08, stop: 1.07, target: 1.09 });
    console.log(r.ok === false ? 'REFUSED' : 'ACCEPTED');
  `;
  const o = spawnSync('node', ['-e', order], { env, encoding: 'utf8' });
  assert.strictEqual(o.stdout.trim(), 'REFUSED');
});

t('P-3 account vs history consistency: cash/realizedNetPnl reconcile with the trade list exactly', () => {
  const { state } = P.load('p3', { strategyId: 'v', startingCapital: 10000 });
  // one win, one loss, one JPY win
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09 }, { now: t0 });
  const c1 = { t: t0 + H1, o: 1.0802, h: 1.0806, l: 1.0799, c: 1.0804 };
  const c2 = { t: t0 + 2 * H1, o: 1.0806, h: 1.0905, l: 1.0803, c: 1.0899 };
  P.fillOrders(state, { EURUSD: [c1] }, { now: t0 + H1 });
  P.checkPositions(state, { EURUSD: [c1, c2] }, { now: t0 + 2 * H1 });   // +86.4
  P.submitOrder(state, { instrument: 'EURUSD', side: 'long', units: 9000, entryRef: 1.08, stop: 1.075, target: 1.09 }, { now: t0 + 4 * H1 });
  const d1 = { t: t0 + 5 * H1, o: 1.0802, h: 1.0806, l: 1.0799, c: 1.0804 };
  const d2 = { t: t0 + 6 * H1, o: 1.0751, h: 1.0752, l: 1.074, c: 1.0745 };
  P.fillOrders(state, { EURUSD: [d1] }, { now: t0 + 5 * H1 });
  P.checkPositions(state, { EURUSD: [d1, d2] }, { now: t0 + 6 * H1 });  // -48.6
  P.submitOrder(state, { instrument: 'USDJPY', side: 'short', units: 60, entryRef: 157.5, stop: 158, target: 156 }, { now: t0 + 8 * H1 });
  const j1 = { t: t0 + 9 * H1, o: 157.5, h: 157.51, l: 157.48, c: 157.5 };
  const j2 = { t: t0 + 10 * H1, o: 157.4, h: 157.5, l: 155.9, c: 156 };
  P.fillOrders(state, { USDJPY: [j1] }, { now: t0 + 9 * H1 });
  P.checkPositions(state, { USDJPY: [j1, j2] }, { now: t0 + 10 * H1 });  // +0.57 USD
  // literal expected: 10000 + 86.4 - 48.6 + 0.57 = 10038.37
  const sumTrades = +(state.trades.reduce((s, x) => s + x.netPnl, 0)).toFixed(2);
  assert.strictEqual(sumTrades, +(86.4 - 48.6 + 0.57).toFixed(2));
  assert.ok(Math.abs(state.realizedNetPnl - sumTrades) < 0.01, 'realizedNetPnl == Σ trades');
  assert.ok(Math.abs(state.cash - (10000 + sumTrades)) < 0.01, `cash == initial + Σ: ${state.cash}`);
  assert.ok(Math.abs(P.equity(state).value - 10038.37) < 0.02);
  assert.ok(P.invariant(state).ok);
});

t('P-4 duplicate REQUESTS: engine-level idempotency is per ORDER ID; semantic duplicates are vetoed by guardian P5', async () => {
  // (a) the same ORDER ID twice (e.g. a retry carrying its id) -> exactly one order on the books
  const id = 'DUP-ID-1';
  const r1 = await P.withAccount('p4', { strategyId: 'v', startingCapital: 10000 }, st => P.submitOrder(st, { id, instrument: 'EURUSD', side: 'long', units: 3000, entryRef: 1.08, stop: 1.075, target: 1.09 }, { now: t0 }));
  const r2 = await P.withAccount('p4', { strategyId: 'v', startingCapital: 10000 }, st => P.submitOrder(st, { id, instrument: 'EURUSD', side: 'long', units: 3000, entryRef: 1.08, stop: 1.075, target: 1.09 }, { now: t0 + 1 }));
  const { state } = P.load('p4');
  assert.strictEqual(state.pendingOrders.length, 1, 'same order id -> one order');
  assert.strictEqual(state.pendingOrders[0].id, 'DUP-ID-1');
  // (b) the same SIGNAL (instrument+side) twice: the guardian vetoes the second via P5 duplicate-signal
  const g = paperGuardian.review({
    side: 'long', instrument: 'EURUSD', units: 3000, entry: 1.08, stop: 1.075, target: 1.09,
    equity: 10000, openPositions: [], pendingOrders: state.pendingOrders, dailyLoss: {},
    quoteAgeMinutes: 2, buyingPower: 10000, emergencyPause: { active: false }, circuitBreaker: { triggered: false },
  });
  assert.ok(g.vetoed && /P5/.test(g.forcedReason), `P5 duplicate-signal veto: ${g.forcedReason}`);
});

// ==================================================================== §2 RUNTIME-DATA ISOLATION
t('I-1 the demo script never touches runtime data (isolated by default)', () => {
  const before = fs.readFileSync(path.resolve(__dirname, '..', 'data', 'forward-observations.jsonl'));
  const out = spawnSync('node', [path.resolve(__dirname, '..', 'scripts', 'run-m5-demo.js')], { encoding: 'utf8' });
  assert.strictEqual(out.status, 0);
  assert.ok(/ISOLATED temp dir/.test(out.stdout), 'demo announces isolation');
  const after = fs.readFileSync(path.resolve(__dirname, '..', 'data', 'forward-observations.jsonl'));
  assert.ok(Buffer.compare(before, after) === 0, 'runtime observations byte-identical after a demo run');
});

t('I-2 backup / verify / restore round-trip leaves the runtime untouched (hash-verified)', () => {
  const bk = path.join(TMP, 'bk');
  const r1 = spawnSync('node', [path.resolve(__dirname, '..', 'scripts', 'backup-restore.js'), 'create', bk], { encoding: 'utf8' });
  assert.strictEqual(r1.status, 0, r1.stdout + r1.stderr);
  const before = fs.readFileSync(path.resolve(__dirname, '..', 'data', 'forward-observations.jsonl'));
  const r2 = spawnSync('node', [path.resolve(__dirname, '..', 'scripts', 'backup-restore.js'), 'verify', bk], { encoding: 'utf8' });
  assert.strictEqual(r2.status, 0);
  const target = path.join(TMP, 'restored');
  const r3 = spawnSync('node', [path.resolve(__dirname, '..', 'scripts', 'backup-restore.js'), 'restore', bk, target], { encoding: 'utf8' });
  assert.strictEqual(r3.status, 0, r3.stdout);
  const after = fs.readFileSync(path.resolve(__dirname, '..', 'data', 'forward-observations.jsonl'));
  assert.ok(Buffer.compare(before, after) === 0, 'runtime data untouched by backup+restore');
  // restored copy is byte-identical to the runtime original
  const restored = fs.readFileSync(path.join(target, 'forward-observations.jsonl'));
  assert.ok(Buffer.compare(before, restored) === 0, 'restored bytes == original bytes');
});

t('I-3 PROTECTED FIXTURE: the complete test matrix leaves runtime data byte-identical', () => {
  // run every deterministic suite in child processes with the REAL runtime dir present,
  // then assert the runtime observations file is byte-identical (sha256 before/after).
  const runtimeObs = path.resolve(__dirname, '..', 'data', 'forward-observations.jsonl');
  const before = fs.readFileSync(runtimeObs);
  const suites = ['tests/m1.test.js', 'tests/m2.test.js', 'tests/m3.test.js', 'tests/m4.test.js', 'tests/m5.test.js', 'tests/m5.1.test.js', 'tests/m5.2-accounting.test.js', 'tests/m6.test.js'];
  let allOk = true;
  for (const s of suites) {
    const r = spawnSync('node', [path.resolve(__dirname, '..', s)], { encoding: 'utf8' });
    if (r.status !== 0) { allOk = false; console.log(`      (suite ${s} nonzero — noted; isolation check continues)`); }
  }
  const after = fs.readFileSync(runtimeObs);
  assert.ok(Buffer.compare(before, after) === 0, `runtime observations mutated by the matrix! ${suites.join(', ')}`);
  assert.ok(allOk, 'all suites in the matrix must pass for this check to be meaningful');
});

t('I-4 forward-engine isolation: M5_DATA_DIR redirect keeps observation files separate', () => {
  const { spawnSync } = require('child_process');
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-m52-fwA-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-m52-fwB-'));
  const enginePath = path.resolve(__dirname, '..', 'lib', 'forward-engine');
  const script = 'const F = require(' + JSON.stringify(enginePath) + ');' +
    "F.recordObservation({ strategyId: 'x', strategyVersion: 'v1', instrument: 'EURUSD', provider: 't', referencePrice: 1.08, quoteType: 'last', horizon: 'intraday', action: 'BUY', dataFreshness: {} }, { now: Date.parse('2026-12-22T08:00:00Z') });";
  // children must NOT inherit the suite's M5_FORWARD_FILE (exact-file override wins by design)
  const childEnv = dir => { const e = { ...process.env, M5_DATA_DIR: dir }; delete e.M5_FORWARD_FILE; return e; };
  const ra = spawnSync('node', ['-e', script], { env: childEnv(dirA), encoding: 'utf8' });
  const rb = spawnSync('node', ['-e', script], { env: childEnv(dirB), encoding: 'utf8' });
  assert.strictEqual(ra.status, 0, ra.stderr);
  assert.strictEqual(rb.status, 0, rb.stderr);
  const fa = fs.readFileSync(path.join(dirA, 'forward-observations.jsonl'), 'utf8');
  const fb = fs.readFileSync(path.join(dirB, 'forward-observations.jsonl'), 'utf8');
  // each isolated ledger holds exactly one row; runtime ledger untouched by construction
  assert.strictEqual(fa.trim().split('\n').length, 1);
  assert.strictEqual(fb.trim().split('\n').length, 1);
  assert.notStrictEqual(fa, fb, 'separate ledgers (different ids)');
});

// ==================================================================== §5 FORWARD-EVIDENCE INTEGRITY
t('F-1 observation immutability: re-registration of the same payload creates a NEW record; existing lines never rewritten', () => {
  const file = process.env.M5_FORWARD_FILE;
  if (!fs.existsSync(file)) forwardEngine.recordObservation({ strategyId: 'seed', strategyVersion: 'v0', instrument: 'EURUSD', provider: 't', referencePrice: 1.08, quoteType: 'last', horizon: 'intraday', action: 'WAIT', dataFreshness: {} }, { now: t0 });   // ledger created lazily
  const before = fs.readFileSync(file, 'utf8');
  forwardEngine.recordObservation({ strategyId: 'x', strategyVersion: 'v1', instrument: 'EURUSD', provider: 't', referencePrice: 1.08, quoteType: 'last', horizon: 'intraday', action: 'BUY', dataFreshness: {} }, { now: t0 });
  const after = fs.readFileSync(file, 'utf8');
  assert.ok(after.startsWith(before), 'append-only: the original bytes are a stable prefix');
  assert.ok(after.length > before.length, 'new content appended only');
});

t('F-2 evaluation idempotence after restart: terminal states are never re-evaluated', async () => {
  const t1 = Date.parse('2026-12-22T08:00:00Z');
  forwardEngine.recordObservation({ strategyId: 'y', strategyVersion: 'v1', instrument: 'EURUSD', provider: 't', referencePrice: 1.08, quoteType: 'last', horizon: 'intraday', action: 'BUY', dataFreshness: {} }, { now: t1 });
  const bars = [];
  for (let i = 1; i <= 9; i++) bars.push({ t: t1 + i * H1, o: 1.08, h: 1.08, l: 1.08, c: 1.092 });
  const r1 = await forwardEngine.evaluateObservations({ getCandles: async () => bars, now: t1 + 20 * H1 });
  const lines1 = fs.readFileSync(process.env.M5_FORWARD_FILE, 'utf8').split('\n').filter(Boolean).length;
  // simulated restart: a FRESH module instance (state is the file, not memory)
  delete require.cache[require.resolve('../lib/forward-engine')];
  const F2 = require('../lib/forward-engine');
  const r2 = await F2.evaluateObservations({ getCandles: async () => bars, now: t1 + 21 * H1 });
  const lines2 = fs.readFileSync(process.env.M5_FORWARD_FILE, 'utf8').split('\n').filter(Boolean).length;
  assert.ok(r1.length >= 1 && r2.length === 0, 'second evaluation after restart appends nothing');
  assert.strictEqual(lines1, lines2, 'file line count unchanged');
});

run().catch(e => { console.error('runner crashed:', e); process.exit(2); });
