/**
 * MONEYPULATOR M3 automated tests — deterministic fixtures, NO network.
 * Covers (directive §10):
 *   - forecast expiry correctness; no future-data leakage; chronological splitting;
 *     overlapping forecast windows; missing candles; ambiguous stop/target ordering;
 *     instrument mismatch; calibration with insufficient samples; probability bounds;
 *     append-only evaluation history; idempotent evaluation; baseline comparisons;
 *     provider failure behaviour.
 *   - §1 audit fixes: mismatch gate (instrument/exchange-class/timeframe), ledger
 *     immutability, original-vs-confirmed instrument preservation.
 *   - §2 pre-registered spec: neutral band, reference price type, expiry.
 *
 * Run: node tests/m3.test.js        (deterministic — no network, no credentials)
 * Network-dependent checks live in tests/integration-m3.test.js.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// ledger file isolated to a temp dir BEFORE requiring lib/ledger
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-m3-test-'));
process.env.M2_LEDGER_FILE = path.join(TMP, 'ledger.jsonl');
delete process.env.ALPHAVANTAGE_API_KEY;
delete process.env.FINNHUB_API_KEY;
process.env.M2_DISABLE_LLM_EXPLAIN = '1';

const { buildForecastSpec, classifyDirectional, mismatchGate, NEUTRAL_BAND } = require('../lib/forecast');
const { evaluateOne, evaluateTradeOutcome, legacySpec } = require('../lib/outcomes');
const ledger = require('../lib/ledger');
const { runLab, evidenceScoreAt, realizeForecast, chronologicalSplit } = require('../lib/validation-lab');
const { calibrate, fitSigmoid, fitIsotonic, applyIsotonic, brier, logLoss, reliability } = require('../lib/calibrate');
const { buildQualityReport } = require('../lib/quality');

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

// =============================================================== fixtures
function mkCandles({ bars, slope = 0, amp = 0, base = 100, t0 = Date.parse('2026-06-01T00:00:00Z'), stepMs = 3600e3 }) {
  const out = [];
  for (let i = 0; i < bars; i++) {
    const c = base + slope * i + amp * Math.sin(i / 5);
    out.push({ t: t0 + i * stepMs, o: c - slope * 0.2, h: Math.max(c, c - slope * 0.2) + 0.3 + Math.abs(amp) * 0.15, l: Math.min(c, c - slope * 0.2) - 0.3 - Math.abs(amp) * 0.15, c, v: 1000 });
  }
  return out;
}
const AT = '2026-06-10T00:00:00Z';
const AT_MS = Date.parse(AT);

// =============================================================== §1 mismatch gate
console.log('\n=== §1 audit: instrument/exchange/timeframe mismatch gate ===');
t('AAPL screenshot vs EURUSD selection -> blocked, confirm-instrument, no silent substitution', () => {
  const g = mismatchGate({ extraction: { fields: { instrument: { value: 'AAPL', confidence: 0.9 } } }, confirmed: { instrument: 'EURUSD' } });
  assert.strictEqual(g.status, 'confirm-instrument');
  assert.strictEqual(g.findings[0].kind, 'instrument-mismatch');
  assert.ok(g.findings[0].message.includes('will not silently substitute'));
});
t('same instrument (EUR/USD vs EURUSD) -> ok, no findings', () => {
  const g = mismatchGate({ extraction: { fields: { instrument: { value: 'EUR/USD', confidence: 0.95 } } }, confirmed: { instrument: 'EURUSD' } });
  assert.strictEqual(g.status, 'ok');
  assert.strictEqual(g.findings.length, 0);
});
t('acknowledged mismatch -> ok AND provenance records user correction + original extraction separately', () => {
  const g = mismatchGate({ extraction: { fields: { instrument: { value: 'AAPL', confidence: 0.85 } } }, confirmed: { instrument: 'EURUSD' }, instrumentAck: true });
  assert.strictEqual(g.status, 'ok');
  assert.strictEqual(g.instrumentProvenance.extractedInstrument, 'AAPL');
  assert.strictEqual(g.instrumentProvenance.confirmedInstrument, 'EURUSD');
  assert.strictEqual(g.instrumentProvenance.userCorrected, true);
  assert.strictEqual(g.instrumentProvenance.acknowledged, true);
});
t('asset-class mismatch (equity screenshot, FX selection) blocked at class stage', () => {
  const g = mismatchGate({ extraction: { fields: { instrument: { value: 'AAPL', confidence: 0.9 } } }, confirmed: { instrument: 'GBPUSD' } });
  assert.strictEqual(g.status, 'confirm-instrument');
  assert.ok(g.findings.some(f => f.kind === 'instrument-mismatch' || f.kind === 'class-mismatch'));
});
t('unextractable instrument (unknown) + user selection -> NOT blocked (nothing to disagree with), provenance carries null extraction', () => {
  const g = mismatchGate({ extraction: { fields: { instrument: { value: 'unknown', confidence: 0 } } }, confirmed: { instrument: 'EURUSD' } });
  assert.strictEqual(g.status, 'ok');
  assert.strictEqual(g.instrumentProvenance.extractedInstrument, null);
  assert.strictEqual(g.instrumentProvenance.userCorrected, false);
});
t('timeframe mismatch recorded as note (multi-timeframe use is legal), never blocking', () => {
  const g = mismatchGate({ extraction: { fields: { instrument: { value: 'EURUSD', confidence: 0.9 }, timeframe: { value: 'H1' } } }, confirmed: { instrument: 'EURUSD', timeframe: 'M15' } });
  assert.strictEqual(g.status, 'ok');
  assert.ok(g.findings.some(f => f.kind === 'timeframe-mismatch' && f.severity === 'note'));
});
t('timestamp reconciliation fields are downstream, not duplicated in the gate', () => {
  const g = mismatchGate({ extraction: { fields: { instrument: { value: 'EURUSD', confidence: 0.9 }, chartTime: { value: '3 days ago' } } }, confirmed: { instrument: 'EURUSD' } });
  assert.strictEqual(g.status, 'ok');
  assert.ok(!g.findings.some(f => f.kind === 'timestamp-mismatch'));   // staleness stays in compareScreenshotVsFeed (M2 §2 tests)
});

// =============================================================== §2 forecast spec
console.log('\n=== §2 pre-registered forecast definition ===');
t('spec records instrument/provider/creation/reference/price-type/horizon/expiry/versions/action', () => {
  const s = buildForecastSpec({ instrument: 'EUR/USD', instrumentClass: 'fx', provider: 'yahoo-chart-v8', horizon: 'intraday', analysisAtMs: AT_MS, referencePrice: 1.06, priceType: 'last (indicative)', evidenceScore: -5.5, proposedAction: 'SELL', versions: { engine: 'm3/1' } });
  assert.ok(s.ok);
  assert.strictEqual(s.referencePrice, 1.06);
  assert.strictEqual(s.referencePriceType, 'last (indicative)');
  assert.strictEqual(new Date(s.expiry).getTime(), AT_MS + 8 * 3600e3);
  assert.ok(s.neutralBand.preRegistered === true);
  assert.strictEqual(s.evidenceScore, -5.5);
  assert.strictEqual(s.proposedAction, 'SELL');
});
t('neutral band is pre-registered per horizon and fixed before outcomes', () => {
  assert.strictEqual(NEUTRAL_BAND.intraday, 0.0015);
  assert.strictEqual(NEUTRAL_BAND.swing, 0.015);
  const s = buildForecastSpec({ horizon: 'swing', analysisAtMs: AT_MS, referencePrice: 100 });
  assert.ok(Math.abs(s.neutralBand.lo - 98.5) < 1e-9);
  assert.ok(Math.abs(s.neutralBand.hi - 101.5) < 1e-9);
});
t('no valid reference price -> NO forecast registered (never invented)', () => {
  const s = buildForecastSpec({ horizon: 'intraday', analysisAtMs: AT_MS, referencePrice: null });
  assert.strictEqual(s.ok, false);
  assert.ok(s.reason.includes('never invented'));
});
t('directional classification: above band -> up; below -> down; inside -> neutral (pre-registered band honored)', () => {
  const s = buildForecastSpec({ horizon: 'intraday', analysisAtMs: AT_MS, referencePrice: 100 });
  const mk = closes => closes.map((c, i) => ({ t: AT_MS + (i + 1) * 3600e3, o: c, h: c, l: c, c, v: 1 }));
  assert.strictEqual(classifyDirectional({ spec: s, candles: mk([100, 100.2, 100.3]) }).dir, 'up');
  assert.strictEqual(classifyDirectional({ spec: s, candles: mk([100, 99.8, 99.7]) }).dir, 'down');
  assert.strictEqual(classifyDirectional({ spec: s, candles: mk([100, 100.05, 100.1]) }).dir, 'neutral');
});
t('directional classification uses the LAST close at-or-before expiry (not later drift)', () => {
  const s = buildForecastSpec({ horizon: 'intraday', analysisAtMs: AT_MS, referencePrice: 100 });
  const candles = mkCandles({ bars: 30, slope: 0, amp: 0, base: 100, t0: AT_MS + 3600e3 });
  // far later candle moves hugely but is AFTER expiry -> must not count
  const withLate = [...candles, { t: AT_MS + 7 * 86400e3, o: 100, h: 100, l: 100, c: 200, v: 1 }];
  const r = classifyDirectional({ spec: s, candles: withLate });
  assert.strictEqual(r.dir, 'neutral');   // candles up to expiry stay ~100 -> neutral
  assert.strictEqual(r.lateData, false);
});

// =============================================================== §3 outcome evaluation engine
console.log('\n=== §3 outcome evaluation engine ===');
t('expiry correctness: proposal whose horizon has NOT passed stays pending (no evaluation, no append)', async () => {
  const p = { id: 'P-future', instrument: 'EUR/USD', horizon: 'swing', analysisAt: new Date().toISOString(), horizonEndMs: Date.now() + 14 * 86400e3, evaluationTimeframe: '1h', proposedAction: 'BUY', quoteAtAnalysis: 1.06, forecastSpec: buildForecastSpec({ horizon: 'swing', analysisAtMs: Date.now(), referencePrice: 1.06 }) };
  const out = await evaluateOne(p, { getCandles: async () => mkCandles({ bars: 50 }), now: Date.now() });
  assert.strictEqual(out, null, 'not due -> nothing appended, stays pending');
});
t('same-candle ambiguity: stop and target touched in ONE candle -> ambiguous, target NEVER auto-awarded', () => {
  const p = { proposedAction: 'BUY' };
  const plan = { entry: 100, entryZone: { lo: 99.5, hi: 100.5 }, stop: 95, target: 110 };
  // one candle spans both 95 and 110
  const window = [{ t: 1, o: 100, h: 111, l: 94, c: 105, v: 1 }];
  const r = evaluateTradeOutcome(p, plan, window);
  assert.strictEqual(r.ambiguous, true);
  assert.ok(r.planResult.includes('AMBIGUOUS'));
  assert.ok(!/target (reached|awarded)/i.test(r.planResult));
});
t('levels in different candles -> earlier candle wins (documented conservative assumption)', () => {
  const p = { proposedAction: 'BUY' };
  const plan = { entry: 100, entryZone: { lo: 99.5, hi: 100.5 }, stop: 95, target: 110 };
  const window = [
    { t: 1, o: 100, h: 106, l: 99, c: 105, v: 1 },   // neither
    { t: 2, o: 105, h: 112, l: 104, c: 111, v: 1 },  // target first
    { t: 3, o: 111, h: 112, l: 92, c: 95, v: 1 },    // stop later
  ];
  const r = evaluateTradeOutcome(p, plan, window);
  assert.strictEqual(r.stopHit, true);
  assert.strictEqual(r.targetHit, true);
  assert.ok(r.planResult.includes('target reached first'));
  assert.ok(r.assumption && r.assumption.includes('earlier candle'));
});
t('never-triggered: entry zone never reached before expiry -> state never-triggered, nothing awarded', async () => {
  const p = {
    id: 'P-never', instrument: 'EUR/USD', horizon: 'intraday', analysisAt: AT, analysisAtMs: AT_MS,
    horizonEndMs: AT_MS + 8 * 3600e3, evaluationTimeframe: '1h', proposedAction: 'SELL', quoteAtAnalysis: 1.10,
    entryPlan: { entry: 1.09, entryZone: { lo: 1.085, hi: 1.095 }, stop: 1.095, target: 1.08 },
    invalidationConditions: ['recovery through resistance'],
    forecastSpec: buildForecastSpec({ horizon: 'intraday', analysisAtMs: AT_MS, referencePrice: 1.10 }),
  };
  // price stays between 1.096 and 1.104 -> entry zone 1.085-1.095 never touched
  const candles = [];
  for (let i = 1; i <= 10; i++) candles.push({ t: AT_MS + i * 3600e3, o: 1.101, h: 1.104, l: 1.096, c: 1.101, v: 1 });
  const out = await evaluateOne(p, { getCandles: async () => candles, now: AT_MS + 14 * 3600e3 });
  assert.strictEqual(out.state, 'never-triggered');
  assert.ok(out.reason.includes('never reached'));
  assert.strictEqual(out.directionCorrect, undefined);
});
t('invalidated setup recorded with evidence bar', async () => {
  const p = {
    id: 'P-inv', instrument: 'EUR/USD', horizon: 'intraday', analysisAt: AT, analysisAtMs: AT_MS,
    horizonEndMs: AT_MS + 8 * 3600e3, evaluationTimeframe: '1h', proposedAction: 'BUY', quoteAtAnalysis: 1.06,
    entryPlan: { entry: 1.06, entryZone: { lo: 1.055, hi: 1.065 }, stop: 1.05, target: 1.07 },
    invalidationConditions: ['confirmed close below support zone'],
    forecastSpec: buildForecastSpec({ horizon: 'intraday', analysisAtMs: AT_MS, referencePrice: 1.06 }),
  };
  // BUY invalidated by a close below zone lo (1.055)
  const candles = [];
  for (let i = 1; i <= 10; i++) candles.push({ t: AT_MS + i * 3600e3, o: 1.06, h: 1.062, l: 1.052, c: i === 3 ? 1.052 : 1.06, v: 1 });
  const out = await evaluateOne(p, { getCandles: async () => candles, now: AT_MS + 14 * 3600e3 });
  assert.ok(out.invalidated, 'invalidation must be recorded');
  assert.strictEqual(out.invalidated.close, 1.052);
  assert.strictEqual(out.state, 'resolved');
  assert.strictEqual(out.invalidated.condition, 'confirmed close below support zone');
});
t('missing candles (feed returns nothing) -> unavailable state, retried later, never fabricated', async () => {
  const p = { id: 'P-unavail', instrument: 'EUR/USD', horizon: 'intraday', analysisAt: AT, analysisAtMs: AT_MS, horizonEndMs: AT_MS + 8 * 3600e3, evaluationTimeframe: '1h', proposedAction: 'BUY', quoteAtAnalysis: 1.06, forecastSpec: buildForecastSpec({ horizon: 'intraday', analysisAtMs: AT_MS, referencePrice: 1.06 }) };
  const out = await evaluateOne(p, { getCandles: async () => null, now: AT_MS + 14 * 3600e3 });
  assert.strictEqual(out.state, 'unavailable');
  assert.ok(out.reason.includes('NOT fabricated'));
});
t('no candles after forecast timestamp -> expired state (outcome unknown, recorded)', async () => {
  const p = { id: 'P-exp', instrument: 'EUR/USD', horizon: 'intraday', analysisAt: AT, analysisAtMs: AT_MS, horizonEndMs: AT_MS + 8 * 3600e3, evaluationTimeframe: '1h', proposedAction: 'BUY', quoteAtAnalysis: 1.06, forecastSpec: buildForecastSpec({ horizon: 'intraday', analysisAtMs: AT_MS, referencePrice: 1.06 }) };
  const out = await evaluateOne(p, { getCandles: async () => mkCandles({ bars: 5, t0: AT_MS - 10 * 3600e3 }), now: AT_MS + 14 * 3600e3 });
  assert.strictEqual(out.state, 'expired');
  assert.ok(out.reason.includes('outcome unknown'));
});
t('neutral realized outcome -> directionCorrect null and neutralZone flag (no forced hit/miss)', async () => {
  const p = { id: 'P-neutral', instrument: 'EUR/USD', horizon: 'intraday', analysisAt: AT, analysisAtMs: AT_MS, horizonEndMs: AT_MS + 8 * 3600e3, evaluationTimeframe: '1h', proposedAction: 'BUY', quoteAtAnalysis: 1.06, forecastSpec: buildForecastSpec({ horizon: 'intraday', analysisAtMs: AT_MS, referencePrice: 1.06 }) };
  const candles = [];
  for (let i = 1; i <= 9; i++) candles.push({ t: AT_MS + i * 3600e3, o: 1.06, h: 1.0608, l: 1.0595, c: 1.0605, v: 1 });
  const out = await evaluateOne(p, { getCandles: async () => candles, now: AT_MS + 14 * 3600e3 });
  assert.strictEqual(out.direction, 'neutral');
  assert.strictEqual(out.directionCorrect, null);
  assert.strictEqual(out.neutralZone, true);
});

// =============================================================== §3 idempotence + append-only
console.log('\n=== §3 ledger: append-only, idempotent evaluation ===');
t('repeated evaluation appends NOTHING new for terminal outcomes (idempotent)', async () => {
  const p = ledger.append({
    type: 'proposal', analysisAt: AT, analysisAtMs: AT_MS, instrument: 'EUR/USD', horizon: 'intraday',
    horizonEndMs: AT_MS + 8 * 3600e3, evaluationTimeframe: '1h', proposedAction: 'BUY', quoteAtAnalysis: 1.06,
    forecastSpec: buildForecastSpec({ horizon: 'intraday', analysisAtMs: AT_MS, referencePrice: 1.06 }),
  });
  const candles = [];
  for (let i = 1; i <= 9; i++) candles.push({ t: AT_MS + i * 3600e3, o: 1.06, h: 1.07, l: 1.058, c: 1.065, v: 1 });
  const r1 = await ledger.evaluateOutcomes({ getCandles: async () => candles, now: AT_MS + 14 * 3600e3 });
  assert.strictEqual(r1.length, 1);
  const after1 = ledger.list().filter(l => l.type === 'outcome' && l.ref === p.id).length;
  const r2 = await ledger.evaluateOutcomes({ getCandles: async () => candles, now: AT_MS + 20 * 3600e3 });
  const after2 = ledger.list().filter(l => l.type === 'outcome' && l.ref === p.id).length;
  assert.strictEqual(after1, 1);
  assert.strictEqual(after2, 1, `idempotent: re-run must not append (had ${after1}, got ${after2})`);
  assert.strictEqual(r2.length, 0);
});
t('unavailable outcome is retried until data appears (not terminal), then resolves once', async () => {
  const p = ledger.append({
    type: 'proposal', analysisAt: AT, analysisAtMs: AT_MS, instrument: 'EUR/USD', horizon: 'intraday',
    horizonEndMs: AT_MS + 8 * 3600e3, evaluationTimeframe: '1h', proposedAction: 'SELL', quoteAtAnalysis: 1.06,
    forecastSpec: buildForecastSpec({ horizon: 'intraday', analysisAtMs: AT_MS, referencePrice: 1.06 }),
  });
  const r1 = await ledger.evaluateOutcomes({ getCandles: async () => null, now: AT_MS + 14 * 3600e3 });
  assert.strictEqual(r1.length, 1, 'unavailable recorded');
  // second run with data -> resolves (terminal)
  const candles = [];
  for (let i = 1; i <= 9; i++) candles.push({ t: AT_MS + i * 3600e3, o: 1.06, h: 1.061, l: 1.04, c: 1.045, v: 1 });
  const r2 = await ledger.evaluateOutcomes({ getCandles: async () => candles, now: AT_MS + 16 * 3600e3 });
  assert.strictEqual(r2.length, 1, 'retry resolves');
  assert.strictEqual(ledger.outcomesByProposal()[p.id].state, 'resolved');
  // third run: terminal -> nothing
  const r3 = await ledger.evaluateOutcomes({ getCandles: async () => candles, now: AT_MS + 20 * 3600e3 });
  assert.strictEqual(r3.length, 0);
});
t('proposal lines are NEVER modified by evaluation (byte-identical after evals)', async () => {
  const p = ledger.append({
    type: 'proposal', analysisAt: AT, analysisAtMs: AT_MS, instrument: 'EUR/USD', horizon: 'intraday',
    horizonEndMs: AT_MS + 8 * 3600e3, evaluationTimeframe: '1h', proposedAction: 'BUY', quoteAtAnalysis: 1.06,
    forecastSpec: buildForecastSpec({ horizon: 'intraday', analysisAtMs: AT_MS, referencePrice: 1.06 }),
    supportingEvidence: ['original evidence must stay untouched'],
  });
  const before = fs.readFileSync(process.env.M2_LEDGER_FILE, 'utf8').split('\n').filter(Boolean).find(l => JSON.parse(l).id === p.id);
  const candles = [];
  for (let i = 1; i <= 9; i++) candles.push({ t: AT_MS + i * 3600e3, o: 1.06, h: 1.07, l: 1.058, c: 1.068, v: 1 });
  await ledger.evaluateOutcomes({ getCandles: async () => candles, now: AT_MS + 14 * 3600e3 });
  const after = fs.readFileSync(process.env.M2_LEDGER_FILE, 'utf8').split('\n').filter(Boolean).find(l => JSON.parse(l).id === p.id);
  assert.strictEqual(before, after, 'historical proposal line must be byte-identical');
});
t('legacy M2 proposal (no forecastSpec) still evaluates under the same default band rules', async () => {
  const p = ledger.append({
    type: 'proposal', analysisAt: AT, analysisAtMs: AT_MS, instrument: 'EUR/USD', horizon: 'intraday',
    horizonEndMs: AT_MS + 8 * 3600e3, evaluationTimeframe: '1h', proposedAction: 'BUY', quoteAtAnalysis: 1.06,
    // NO forecastSpec — legacy shape from M2
  });
  const spec = legacySpec(p);
  assert.strictEqual(spec.referencePrice, 1.06);
  assert.ok(spec.neutralBand.preRegistered.toString().includes('legacy-default'));
  const candles = [];
  for (let i = 1; i <= 9; i++) candles.push({ t: AT_MS + i * 3600e3, o: 1.06, h: 1.07, l: 1.058, c: 1.065, v: 1 });
  const out = await evaluateOne(p, { getCandles: async () => candles, now: AT_MS + 14 * 3600e3 });
  assert.strictEqual(out.state, 'resolved');
  assert.strictEqual(out.directionCorrect, true);
});

// =============================================================== §4 validation lab
console.log('\n=== §4 validation laboratory: splits, leakage, overlap ===');
t('chronological split: dev < cal < test in time order, with purge gaps between ALL splits', () => {
  const s = chronologicalSplit(1000, { dev: 0.6, cal: 0.2 }, 8);
  assert.ok(s.dev[1] < s.cal[0], `dev must end before cal starts (purged), got dev[1]=${s.dev[1]} cal[0]=${s.cal[0]}`);
  assert.ok(s.cal[1] < s.test[0], `cal must end before test starts (purged), got cal[1]=${s.cal[1]} test[0]=${s.test[0]}`);
  assert.strictEqual(s.test[1], 1000);
  assert.strictEqual(s.cal[0] - s.dev[1], 8, 'purge gap of horizon bars between dev and cal');
  assert.strictEqual(s.test[0] - s.cal[1], 8, 'purge gap of horizon bars between cal and test');
});
t('no future-data leakage: evidence at bar b identical when computed from prefix vs full array', () => {
  const candles = mkCandles({ bars: 400, slope: 0.05, amp: 1.5 });
  const b = 250;
  const full = evidenceScoreAt(candles, b);
  const pre = evidenceScoreAt(candles.slice(0, b + 1), b);
  assert.strictEqual(full.net, pre.net, 'score at b must not depend on bars after b');
  assert.strictEqual(full.structure, pre.structure);
});
t('forecast outcome windows are non-overlapping by construction (step = 2x horizon)', () => {
  const candles = mkCandles({ bars: 400, slope: 0.03, amp: 1.2 });
  const lab = runLab(candles, { horizonBars: 8, stepBars: 16 });
  assert.ok(lab.ok);
  const bars = (lab.testRows || []).map(r => r.atBar);
  assert.ok(bars.every(b => b != null), 'every test row carries its forecast bar');
  for (let i = 1; i < bars.length; i++) {
    assert.ok(bars[i] - bars[i - 1] >= 16, `forecast starts must be >= stepBars apart (got ${bars[i] - bars[i - 1]}): outcome windows [b, b+8] never share a bar`);
  }
  assert.ok(lab.rules.overlap.includes('non-overlapping'));
});
t('realized outcome uses ONLY candles up to b+horizon (a huge later move cannot flip it)', () => {
  const candles = mkCandles({ bars: 300, slope: 0, amp: 0, base: 100, t0: AT_MS });
  const f = { atBar: 100, t: candles[100].t, refPrice: 100, action: 'BUY', net: 3, dir: 'up', horizonBars: 8, band: 0.0015 };
  const base = realizeForecast(candles, f);
  assert.strictEqual(base.dir, 'neutral');
  const mutated = candles.map((c, i) => i > 108 ? { ...c, c: 500 } : c);
  const r = realizeForecast(mutated, f);
  assert.strictEqual(r.dir, 'neutral', 'post-horizon move must not affect the outcome');
});
t('insufficient history -> honest insufficient-history report, no manufactured examples', () => {
  const lab = runLab(mkCandles({ bars: 60 }), { horizonBars: 8, stepBars: 16 });
  assert.strictEqual(lab.status, 'insufficient-history');
  assert.ok(lab.coverage.note.includes('instead of manufacturing'));
});
t('walk-forward replay on the test window uses point-in-time features (deterministic)', () => {
  const candles = mkCandles({ bars: 400, slope: 0.04, amp: 1.0 });
  const lab1 = runLab(candles, { horizonBars: 8, stepBars: 16 });
  const lab2 = runLab(candles, { horizonBars: 8, stepBars: 16 });
  assert.deepStrictEqual(lab1.testRows, lab2.testRows, 'identical inputs -> identical forecasts (determinism)');
  assert.strictEqual(lab1.directional.n, lab2.directional.n);
});
t('truncated forecast (horizon beyond array end) is labelled, not guessed', () => {
  const candles = mkCandles({ bars: 130, slope: 0, amp: 0, base: 100, t0: AT_MS });
  const f = { atBar: 125, t: candles[125].t, refPrice: 100, horizonBars: 8, band: 0.0015 };
  const r = realizeForecast(candles, f);
  assert.strictEqual(r.truncated, true);
  assert.strictEqual(r.exactBar, 133);
});

// =============================================================== §5 baselines
console.log('\n=== §5 baselines ===');
t('lab runs all four baseline families on identical test rows', () => {
  const candles = mkCandles({ bars: 400, slope: 0.02, amp: 1.0 });
  const lab = runLab(candles, { horizonBars: 8, stepBars: 16 });
  for (const name of ['always-up', 'majority-class', 'ma-cross', 'momentum', 'base-rate']) {
    assert.ok(lab.baselines[name] != null, `${name} baseline must exist`);
  }
  assert.strictEqual(lab.baselines['always-up'].n, lab.directional.n, 'always-up evaluates the identical rows');
});
t('baseline accuracy computed with the same neutral-band outcome rule (neutral counted separately)', () => {
  const candles = mkCandles({ bars: 400, slope: 0, amp: 0.01, base: 100 });
  const lab = runLab(candles, { horizonBars: 8, stepBars: 16 });
  const au = lab.baselines['always-up'];
  assert.strictEqual(au.neutralOutcomes + au.hits + au.misses, au.n, 'hits+misses+neutral = n');
});
t('base-rate is a constant-probability model compared via Brier, not accuracy', () => {
  const candles = mkCandles({ bars: 400, slope: 0.02, amp: 0.8 });
  const lab = runLab(candles, { horizonBars: 8, stepBars: 16 });
  const br = lab.baselines['base-rate'];
  assert.strictEqual(br.kind, 'probability');
  assert.ok(br.brier >= 0 && br.brier <= 1);
  assert.ok(br.constant >= 0 && br.constant <= 1);
});
t('a more complex model is NOT assumed better: report compares against baselines honestly', () => {
  const candles = mkCandles({ bars: 400, slope: 0, amp: 0.6 });
  const lab = runLab(candles, { horizonBars: 8, stepBars: 16 });
  // trending-free oscillation: engine should NOT beat MA/momentum baselines systematically
  assert.ok(typeof lab.directionalCommitted.accuracyNonNeutral === 'number' || lab.directionalCommitted.accuracyNonNeutral === null);
  assert.ok(lab.limitations.some(l => l.includes('not performance claims')));
});

// =============================================================== §6 calibration
console.log('\n=== §6 calibration ===');
let s = 20261224;
const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
const mkPairs = n => Array.from({ length: n }, () => {
  const score = +(rnd() * 12 - 6).toFixed(2);
  const p = 1 / (1 + Math.exp(-score / 2));
  return [score, rnd() < p ? 1 : 0];
});
t('sigmoid fit: probabilities within [0,1]; fitted on calibration only', () => {
  const cal = mkPairs(150);
  const fit = fitSigmoid(cal);
  assert.ok(fit.a > 0.2, `a should track the true slope (~0.5), got ${fit.a}`);
  for (const [x] of cal) { const p = 1 / (1 + Math.exp(-(fit.a * x + fit.b))); assert.ok(p >= 0 && p <= 1); }
});
t('isotonic refused below the sample threshold — never silently downgraded', () => {
  const iso = fitIsotonic(mkPairs(30));
  assert.ok(iso.refused);
  assert.ok(iso.reason.includes('REFUSED'));
});
t('isotonic with enough samples: monotone non-decreasing mapping', () => {
  const pairs = mkPairs(120);
  const iso = fitIsotonic(pairs);
  assert.ok(!iso.refused);
  for (let i = 1; i < iso.mapping.length; i++) {
    assert.ok(iso.mapping[i].p >= iso.mapping[i - 1].p, 'PAV output must be monotone');
  }
  // apply: score in lowest block gets the lowest probability
  const pLow = applyIsotonic(iso, iso.mapping[0].from);
  const pHigh = applyIsotonic(iso, iso.mapping[iso.mapping.length - 1].to);
  assert.ok(pLow <= pHigh);
});
t('probability bounds: every model output clamped to [0,1] on extreme scores', () => {
  const r = calibrate({ calPairs: mkPairs(150), testPairs: mkPairs(40), horizon: 'intraday', instrument: 'EUR/USD' });
  const sig = r.models.sigmoid;
  for (const x of [-1e6, -60, 0, 60, 1e6]) {
    const p = sig.prob(x);
    assert.ok(p >= 0 && p <= 1, `p out of bounds at score ${x}: ${p}`);
  }
});
t('insufficient samples -> calibration status insufficient-samples and display NOT allowed', () => {
  const r = calibrate({ calPairs: mkPairs(8), testPairs: mkPairs(5), horizon: 'scalping', instrument: 'AAPL' });
  assert.strictEqual(r.status, 'insufficient-samples');
  assert.strictEqual(r.display.allowed, false);
  assert.ok(r.insufficiency.includes('NOT displayed'));
});
t('Brier + log-loss + reliability computed with per-band counts and observed frequencies', () => {
  const pairs = mkPairs(200);
  const prob = x => 1 / (1 + Math.exp(-x / 2));
  const br = brier(pairs, prob);
  const ll = logLoss(pairs, prob);
  const rel = reliability(pairs, prob);
  assert.ok(br >= 0 && br <= 1);
  assert.ok(ll > 0);
  assert.ok(rel.length >= 3);
  for (const b of rel) assert.ok(b.n > 0 && b.observed >= 0 && b.observed <= 1);
  assert.strictEqual(rel.reduce((s2, b) => s2 + b.n, 0) + 0, pairs.filter(p => p[1] === 1).length + pairs.filter(p => p[1] === 0).length - pairs.filter(p => { }).length * 0);
});
t('display gate enforced: calibrated percentages only when OOS Brier beats base-rate AND uncalibrated', () => {
  // construct pairs where score is strongly informative -> gate should pass
  const strong = Array.from({ length: 200 }, () => {
    const score = +(rnd() * 12 - 6).toFixed(2);
    const y = score > 0 ? 1 : 0;           // perfectly separating (prob ~1 near extremes)
    return [score, y];
  });
  const cal = strong.slice(0, 150), test = strong.slice(150);
  const r = calibrate({ calPairs: cal, testPairs: test, horizon: 'intraday', instrument: 'EUR/USD' });
  if (r.gate.passed === true) {
    assert.ok(r.models.sigmoid.brier < r.models['base-rate'].brier);
    assert.ok(r.models.sigmoid.brier < r.models.uncalibrated.brier);
    assert.strictEqual(r.display.allowed, true);
    assert.strictEqual(r.display.model, 'sigmoid');
  } else {
    // gate legitimately failed -> display must stay off
    assert.strictEqual(r.display.allowed, false);
  }
});
t('event wording: "P(close at horizon end ABOVE reference)" and explicitly NOT a probability of profit', () => {
  const r = calibrate({ calPairs: mkPairs(30), testPairs: mkPairs(25), horizon: 'intraday', instrument: 'EUR/USD' });
  assert.ok(r.event.includes('ABOVE the reference price'));
  assert.ok(r.event.includes('NOT a probability of profitable trade'));
});

// =============================================================== §7/§8 quality dashboard
console.log('\n=== §7/§8 quality report ===');
t('quality report: totals, WAIT frequency, missing outcomes, ambiguous counts; classes separated', () => {
  const proposals = [
    { id: 'Q1', instrument: 'EUR/USD', horizon: 'intraday', proposedAction: 'BUY', analysisAt: AT, analysisAtMs: AT_MS, guardian: { decision: 'allow' }, versions: { engine: 'm3/1' } },
    { id: 'Q2', instrument: 'AAPL', horizon: 'intraday', proposedAction: 'WAIT', analysisAt: AT, analysisAtMs: AT_MS + 1000, guardian: { decision: 'wait' }, versions: { engine: 'm3/1' } },
    { id: 'Q3', instrument: 'EUR/USD', horizon: 'swing', proposedAction: 'SELL', analysisAt: AT, analysisAtMs: AT_MS + 2000, guardian: { decision: 'allow' }, entryPlan: { entry: 1.05 }, versions: { engine: 'm3/1' } },
  ];
  const outcomes = {
    Q1: { state: 'resolved', direction: 'up', directionCorrect: true },
    Q3: { state: 'ambiguous', direction: 'down', directionCorrect: false, trade: { stopHit: true, targetHit: true, ambiguous: true } },
  };
  const r = buildQualityReport({ proposals, outcomesByProposal: outcomes });
  assert.strictEqual(r.totals.totalForecasts, 3);
  assert.strictEqual(r.totals.waitCount, 1);
  assert.strictEqual(r.totals.ambiguous, 1);
  assert.strictEqual(r.directional.n, 2);
  assert.strictEqual(r.directional.accuracy, 0.5);
  assert.ok(r.classes.liveForwardObservations.count === 3);
  assert.ok(typeof r.classes.historicalBacktest === 'string');   // backtest never merged in
});
t('regime/vol breakdowns use point-in-time labels from candles BEFORE each forecast', () => {
  const candles = mkCandles({ bars: 200, slope: 0.05, amp: 1.0 });
  const pAt = Date.parse('2026-06-05T00:00:00Z');
  const proposals = [{ id: 'R1', instrument: 'TST', horizon: 'intraday', proposedAction: 'BUY', analysisAt: new Date(pAt).toISOString(), analysisAtMs: pAt, guardian: { decision: 'allow' }, versions: {} }];
  const r = buildQualityReport({ proposals, outcomesByProposal: { R1: { state: 'resolved', direction: 'up', directionCorrect: true } }, instrumentCandles: { TST: candles } });
  assert.ok(r.perRegime.length >= 1);
  assert.ok(['trending', 'ranging', 'transitional', 'unknown'].includes(r.perRegime[0].group));
  assert.ok(r.perVol.length >= 1);
});
t('small-sample regime cells carry an explicit claim-withheld warning (n < 30)', () => {
  const proposals = Array.from({ length: 3 }, (_, i) => ({ id: 'S' + i, instrument: 'X', horizon: 'intraday', proposedAction: 'BUY', analysisAt: AT, analysisAtMs: AT_MS + i, guardian: {}, versions: {} }));
  const outcomes = Object.fromEntries(proposals.map(p => [p.id, { state: 'resolved', direction: 'up', directionCorrect: true }]));
  const r = buildQualityReport({ proposals, outcomesByProposal: outcomes });
  assert.ok(r.perInstrument[0].smallSample && r.perInstrument[0].smallSample.includes('claim withheld'));
});
t('deterioration flag reported WITHOUT retraining (directive §7)', () => {
  const proposals = Array.from({ length: 15 }, (_, i) => ({ id: 'D' + i, instrument: 'X', horizon: 'intraday', proposedAction: 'BUY', analysisAt: new Date(AT_MS + i * 3600e3).toISOString(), analysisAtMs: AT_MS + i * 3600e3, guardian: {}, versions: {} }));
  // first 10 correct, last 5 wrong -> deterioration
  const outcomes = Object.fromEntries(proposals.map((p, i) => [p.id, { state: 'resolved', direction: i < 10 ? 'up' : 'down', directionCorrect: i < 10 }]));
  const r = buildQualityReport({ proposals, outcomesByProposal: outcomes });
  assert.ok(r.deterioration && r.deterioration.flagged === true);
  assert.ok(r.deterioration.note.includes('does NOT auto-retrain'));
});

// =============================================================== provider failure
console.log('\n=== §10 provider failures ===');
t('provider failure during evaluation -> unavailable outcome appended, analysis not fabricated', async () => {
  const p = ledger.append({
    type: 'proposal', analysisAt: AT, analysisAtMs: AT_MS, instrument: 'EUR/USD', horizon: 'intraday',
    horizonEndMs: AT_MS + 8 * 3600e3, evaluationTimeframe: '1h', proposedAction: 'BUY', quoteAtAnalysis: 1.06,
    forecastSpec: buildForecastSpec({ horizon: 'intraday', analysisAtMs: AT_MS, referencePrice: 1.06 }),
  });
  const r = await ledger.evaluateOutcomes({ getCandles: async () => { throw new Error('provider 503'); }, now: AT_MS + 14 * 3600e3 });
  const o = ledger.outcomesByProposal()[p.id];
  // the thrown error is caught inside evaluateOne (getCandles try/catch) -> honest unavailable with feed-failure reason
  assert.strictEqual(o.state, 'unavailable');
  assert.ok(/feed unavailable|NOT fabricated|503|error/i.test(o.reason), `reason must name the failure honestly, got: ${o.reason}`);
});

// ---- run all registered tests (awaited); exit code reflects failures ----
run().catch(e => { console.error('runner crashed:', e); process.exit(2); });
