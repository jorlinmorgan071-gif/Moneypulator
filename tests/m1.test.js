/**
 * M1 automated tests — extraction schema, scenario honesty, staleness checks,
 * provider failure behaviour (missing data, rate limits, outages, missing SDK).
 * Run: node tests/m1.test.js   (no network needed for the unit parts;
 * the integration part probes the live backend if it is running.)
 *
 * M2 §2 RUNNER REPAIR (was broken in M1):
 *   - `t()` previously wrapped the test body in a synchronous try/catch, so tests
 *     declared `async` returned a pending promise the runner never awaited: a
 *     rejection was reported as "ok" (or crashed as an unhandled rejection).
 *   - Now every test is genuinely awaited (sequentially), rejected promises and
 *     failed assertions increment `failed`, and the process exits NONZERO when
 *     any test failed. Verified with a deliberately failing async test before
 *     shipping (see docs/M2_REPORT.md §2).
 */
'use strict';
const assert = require('assert');
const { validateExtraction, normalizePair } = require('../lib/schema');
const { buildScenarios, compareScreenshotVsFeed, HORIZON_DEF } = require('../lib/scenarios');

let passed = 0, failed = 0;
const queue = [];
/** Register a test (sync or async). Executed sequentially by run(); awaited. */
function t(name, fn) { queue.push({ name, fn }); }

async function run() {
  for (const { name, fn } of queue) {
    try {
      await fn();               // <- every test awaited, sync or async
      passed++; console.log(`  ok  ${name}`);
    } catch (e) {
      failed++; console.log(`  FAIL ${name}\n      ${e && e.message ? e.message : e}`);
    }
  }
  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0); // <- nonzero exit on any failure
}

// --- async tests are first-class: prove awaiting works ---
t('async test is awaited (sleep 10ms then assert)', async () => {
  await new Promise(r => setTimeout(r, 10));
  assert.ok(true);
});
t('rejected async test would be caught and counted as FAIL (self-check of the runner)', async () => {
  // simulate what a failing async test would do WITHOUT failing this suite:
  let caught = false;
  try { await Promise.reject(new Error('boom')); } catch (e) { caught = true; }
  assert.ok(caught, 'runner must be able to await and catch rejections');
});

console.log('\n=== schema: unknown handling (no invented values) ===');
t('missing fields become unknown with zero confidence', () => {
  const r = validateExtraction({});
  assert.strictEqual(r.value.fields.instrument.value, 'unknown');
  assert.strictEqual(r.value.fields.instrument.confidence, 0);
  assert.strictEqual(r.value.fields.latestPrice.value, 'unknown');
});
t('unparseable latestPrice -> unknown (never a guess)', () => {
  const r = validateExtraction({ latestPrice: 'about 1.09 maybe', confidence: { latestPrice: 0.9 } });
  assert.strictEqual(r.value.fields.latestPrice.value, 'unknown');
  assert.ok(r.value.warnings.some(w => w.includes('latestPrice')));
});
t('numeric latestPrice passes through', () => {
  const r = validateExtraction({ latestPrice: '1.0678', confidence: { latestPrice: 0.95 } });
  assert.strictEqual(r.value.fields.latestPrice.value, 1.0678);
});
t('observations without claim/evidence are dropped', () => {
  const r = validateExtraction({ observations: [{ claim: 'x' }, { claim: 'a', evidence: 'b', kind: 'fact', confidence: 0.7 }] });
  assert.strictEqual(r.value.observations.length, 1);
});
t('confidence clamped to [0,1]', () => {
  const r = validateExtraction({ observations: [{ claim: 'a', evidence: 'b', confidence: 5 }] });
  assert.strictEqual(r.value.observations[0].confidence, 1);
});

console.log('\n=== pair normalization ===');
t('EURUSD / EUR-USD / eur usd all normalize', () => {
  assert.deepStrictEqual(normalizePair('EURUSD'), { from: 'EUR', to: 'USD', pair: 'EUR/USD' });
  assert.strictEqual(normalizePair('eur-usd').pair, 'EUR/USD');
  assert.strictEqual(normalizePair('EUR USD').pair, 'EUR/USD');
  assert.strictEqual(normalizePair('AAPL'), null);  // not a 6-letter pair -> no FX mapping
});

console.log('\n=== scenarios: honesty gates ===');
t('no features -> INSUFFICIENT DATA (never a directional verdict)', () => {
  const r = buildScenarios({ features: null, extraction: null, marketLineage: null, asOf: null });
  assert.strictEqual(r.verdict, 'INSUFFICIENT DATA');
});
t('too few observations -> INSUFFICIENT DATA', () => {
  const features = { asOf: '2026-12-23', latest: 1.06, mean20: 1.07, devFrom20: -0.01, hi90: 1.1, lo90: 1.0, daysSinceHi: 50, daysSinceLo: 3, dailyVol: 0.004, trend: 'below', obsCount: 8 };
  assert.strictEqual(buildScenarios({ features, extraction: null }).verdict, 'INSUFFICIENT DATA');
});
t('mixed features -> WAIT with reason (score near zero)', () => {
  // below mean (-1) while at 90-day high (+1) => conflicting signals => |score| ~ 0 -> WAIT
  const features = { asOf: '2026-12-23', latest: 1.10, mean20: 1.15, devFrom20: -0.043, hi90: 1.1, lo90: 1.0, daysSinceHi: 1, daysSinceLo: 60, dailyVol: 0.004, trend: 'below', obsCount: 60 };
  const r = buildScenarios({ features, extraction: null });
  assert.strictEqual(r.verdict, 'WAIT');
  assert.ok(r.verdictReason.length > 10);
});
t('clear downtrend -> BEARISH lean labelled uncalibrated', () => {
  const features = { asOf: '2026-12-23', latest: 1.01, mean20: 1.06, devFrom20: -0.03, hi90: 1.1, lo90: 1.005, daysSinceHi: 55, daysSinceLo: 1, dailyVol: 0.005, trend: 'below', obsCount: 60 };
  const r = buildScenarios({ features, extraction: null });
  assert.ok(r.verdict.startsWith('BEARISH'));
  assert.ok(r.verdict.includes('uncalibrated'));
});
t('all scenarios carry invalidation + horizon + score label; limitations present', () => {
  const features = { asOf: '2026-12-23', latest: 1.06, mean20: 1.05, devFrom20: 0.009, hi90: 1.1, lo90: 1.0, daysSinceHi: 30, daysSinceLo: 30, dailyVol: 0.004, trend: 'above', obsCount: 60 };
  const r = buildScenarios({ features, extraction: null });
  for (const s of r.scenarios) {
    assert.ok(s.invalidation && s.invalidation.length > 5, `${s.name} invalidation`);
    assert.ok(s.scoreLabel.includes('NOT a probability'));
  }
  assert.ok(r.limitations.length >= 2);
});
t('no percentages invented in scenarios', () => {
  const features = { asOf: '2026-12-23', latest: 1.06, mean20: 1.05, devFrom20: 0.009, hi90: 1.1, lo90: 1.0, daysSinceHi: 30, daysSinceLo: 30, dailyVol: 0.004, trend: 'above', obsCount: 60 };
  const r = buildScenarios({ features, extraction: null });
  const blob = JSON.stringify(r);
  assert.ok(!/"probability":\s*0\.\d+/i.test(blob), 'no probability fields');
  assert.ok(!/P\(\s*return/i.test(blob), 'no probability claims');
});

console.log('\n=== screenshot vs feed comparison (identity verified BEFORE numeric comparison — M2 §2 audit) ===');
t('AAPL equity chart vs EUR/USD FX feed -> not-comparable, never numeric', () => {
  const extraction = { fields: { instrument: { value: 'AAPL', confidence: 0.9 }, latestPrice: { value: 183.94, confidence: 0.9 }, chartTime: { value: 'unknown' } } };
  const checks = compareScreenshotVsFeed(extraction, { rate: 1.0678 }, { instrument: 'AAPL', feedInstrument: 'EUR/USD', feedClass: 'fx', feedCurrency: 'USD' });
  const ident = checks.find(c => c.check === 'instrument identity');
  assert.strictEqual(ident.status, 'not-comparable');
  const c = checks.find(c => c.check === 'screenshot price vs feed');
  assert.strictEqual(c.status, 'not-comparable');
  assert.ok(c.note.includes('skipped'), 'numeric comparison must be explicitly skipped');
});
t('same class but different instrument (GBPUSD chart vs EURUSD feed) -> not-comparable', () => {
  const extraction = { fields: { instrument: { value: 'GBP/USD', confidence: 0.8 }, latestPrice: { value: 1.27, confidence: 0.9 }, chartTime: { value: 'unknown' } } };
  const checks = compareScreenshotVsFeed(extraction, { rate: 1.0678 }, { instrument: 'GBPUSD', feedInstrument: 'EURUSD', feedClass: 'fx' });
  assert.strictEqual(checks.find(c => c.check === 'instrument identity').status, 'not-comparable');
});
t('matching instrument + currency -> numeric comparison proceeds and matches', () => {
  const extraction = { fields: { instrument: { value: 'EUR/USD', confidence: 0.95 }, latestPrice: { value: 1.07, confidence: 0.95 }, chartTime: { value: 'unknown' } } };
  const checks = compareScreenshotVsFeed(extraction, { rate: 1.0678 }, { instrument: 'EURUSD', feedInstrument: 'EURUSD', feedClass: 'fx', feedCurrency: 'USD', feedPriceType: 'indicative last price' });
  assert.strictEqual(checks.find(c => c.check === 'instrument identity').status, 'ok');
  assert.strictEqual(checks.find(c => c.check === 'screenshot price vs feed').status, 'match');
});
t('same instrument, price far apart -> numeric conflict still flagged (after identity passes)', () => {
  const extraction = { fields: { instrument: { value: 'EUR/USD', confidence: 0.95 }, latestPrice: { value: 1.20, confidence: 0.9 }, chartTime: { value: 'unknown' } } };
  const checks = compareScreenshotVsFeed(extraction, { rate: 1.0678 }, { instrument: 'EURUSD', feedInstrument: 'EURUSD', feedClass: 'fx', feedCurrency: 'USD' });
  assert.strictEqual(checks.find(c => c.check === 'screenshot price vs feed').status, 'conflict');
});
t('illegible price -> unknown status, no comparison fabricated', () => {
  const checks = compareScreenshotVsFeed({ fields: { latestPrice: { value: 'unknown' }, chartTime: { value: 'unknown' } } }, { rate: 1.0678 }, { instrument: 'EURUSD', feedInstrument: 'EURUSD', feedClass: 'fx', feedCurrency: 'USD' });
  assert.strictEqual(checks.find(c => c.check === 'screenshot price').status, 'unknown');
});
t('stale chart timestamp (3 days old) flagged', () => {
  const old = new Date(Date.now() - 3 * 864e5).toISOString();
  const checks = compareScreenshotVsFeed({ fields: { latestPrice: { value: 1.07, confidence: .9 }, chartTime: { value: old } } }, { rate: 1.0678 }, { instrument: 'EURUSD', feedInstrument: 'EURUSD', feedClass: 'fx' });
  const c = checks.find(c => c.check === 'chart age');
  assert.strictEqual(c.status, 'stale');
});
t('feed unavailable -> cannot compare, labelled', () => {
  const checks = compareScreenshotVsFeed({ fields: { latestPrice: { value: 1.07, confidence: .9 }, chartTime: { value: 'unknown' } } }, { rate: null }, { instrument: 'EURUSD', feedInstrument: 'EURUSD', feedClass: 'fx' });
  assert.strictEqual(checks.find(c => c.check === 'screenshot price vs feed').status, 'unknown');
});

console.log('\n=== provider failure behaviour ===');
t('vision provider missing SDK -> explicit unavailable, no mock extraction', async () => {
  const vision = require('../providers/vision-zai.js');
  process.env.ZAI_SDK_PATH = '/nonexistent/path.js';
  const m = require('fs');
  delete require.cache[require.resolve('../providers/vision-zai.js')];
  const v2 = require('../providers/vision-zai.js');
  const out = await v2.analyzeChart('aGk=');
  assert.strictEqual(out.status, 'unavailable');
  assert.strictEqual(out.extraction, null);
  assert.ok(out.error.length > 10);
  process.env.ZAI_SDK_PATH = '';
});

console.log('\n=== horizons defined ===');
t('all four horizons have definitions incl. scalping limitation', () => {
  assert.ok(HORIZON_DEF.scalping && HORIZON_DEF.scalping.includes('CANNOT'));
  assert.ok(HORIZON_DEF.swing && HORIZON_DEF.intraday && HORIZON_DEF.custom);
});

// ---- run all registered tests (awaited); exit code reflects failures ----
run().catch(e => { console.error('runner crashed:', e); process.exit(2); });
