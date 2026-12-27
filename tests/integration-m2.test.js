/**
 * MONEYPULATOR M2 INTEGRATION tests — NETWORK REQUIRED. Run separately from the
 * deterministic suite (directive §13: "separate integration tests for actual external
 * providers. Clearly identify which tests were run and which require credentials").
 *
 * Run: node tests/integration-m2.test.js
 * Credentials: NONE required for the tested paths (this is the point of the provider
 * selection). Optional providers degrade to explicit unavailable states when unconfigured.
 *
 * Covers:
 *   - Yahoo chart v8: EURUSD=X multi-timeframe candles, AAPL daily candles + quote meta
 *   - 4h aggregation lineage labelling
 *   - Frankfurter daily reference
 *   - Alpha Vantage honest-unavailable path (no key)
 *   - Full real pipeline: actual AAPL screenshot -> vision -> market -> proposal -> ledger
 *     (uses the z-ai SDK; skipped with an explicit label if the SDK is absent)
 *   - GDELT news: tolerates rate-limiting -> labelled unavailable, never fabricated
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

// M5.2 §2 runtime-data isolation (INCIDENT 001 class of gap): integration tests must NEVER
// write to the real runtime ledger. Isolated temp ledger; runtime file stays untouched.
const os = require('os');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-im2-test-'));
process.env.M2_LEDGER_FILE = path.join(TMP, 'ledger.jsonl');

const yahoo = require('../providers/market-yahoo');
const alphavantage = require('../providers/market-alphavantage');
const frankfurter = require('../providers/market-frankfurter');
const { getMarketData, resolveInstrument } = require('../lib/market');
const { pairNews } = require('../providers/news-gdelt');

let passed = 0, failed = 0, skipped = 0;
const queue = [];
function t(name, fn) { queue.push({ name, fn }); }
async function run() {
  for (const { name, fn } of queue) {
    try { await fn(); passed++; console.log(`  ok  ${name}`); }
    catch (e) { failed++; console.log(`  FAIL ${name}\n      ${e && e.message ? e.message : e}`); }
  }
  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed, ${skipped} skipped (credentials/network) ===`);
  process.exit(failed ? 1 : 0);
}
function skip(name, why) { skipped++; console.log(`  SKIP ${name} — ${why}`); }

console.log('\n=== market provider: Yahoo chart v8 (primary, keyless) ===');
t('EURUSD=X 1h candles: bars > 0, OHLC sane, lineage labels the endpoint unofficial', async () => {
  const r = await yahoo.getCandles('EURUSD=X', '1h');
  assert.strictEqual(r.status, 'ok');
  assert.ok(r.candles.length >= 50, `bars ${r.candles.length}`);
  for (const c of r.candles.slice(-5)) assert.ok(c.h >= c.l && c.h >= c.o && c.h >= c.c && c.l <= Math.min(c.o, c.c), 'OHLC sanity');
  assert.ok(r.lineage.source.includes('UNOFFICIAL'));
  assert.ok(r.quote.price > 0);
  assert.ok(r.dataClass.dataClassLabel.length > 10);
});
t('EURUSD=X 5m + 1d candles return data with distinct bar counts', async () => {
  const [m5, d1] = await Promise.all([yahoo.getCandles('EURUSD=X', '5m'), yahoo.getCandles('EURUSD=X', '1d')]);
  assert.strictEqual(m5.status, 'ok'); assert.strictEqual(d1.status, 'ok');
  assert.ok(m5.candles.length > d1.candles.length * 0.1);
  assert.ok(d1.candles.length >= 100, `1d bars ${d1.candles.length}`);
});
t('EURUSD=X 4h: aggregated from 60m and LABELLED as aggregated (no native 4h claimed)', async () => {
  const r = await yahoo.getCandles('EURUSD=X', '4h');
  assert.strictEqual(r.status, 'ok');
  assert.ok(r.lineage.interval.includes('aggregated'), r.lineage.interval);
  assert.ok(r.candles.length >= 100);
});
t('AAPL 1d candles + quote meta: instrumentType EQUITY, exchange, timezone present', async () => {
  const r = await yahoo.getCandles('AAPL', '1d');
  assert.strictEqual(r.status, 'ok');
  assert.strictEqual(r.quote.instrumentType, 'EQUITY');
  assert.ok(r.quote.exchange);
  assert.ok(r.session && r.session.timezone);
  assert.ok(r.dataClass && r.dataClass.dataClass);
});
t('unknown symbol returns an explicit non-ok status with lineage error (never invented data)', async () => {
  const r = await yahoo.getCandles('ZZZZZZZZ9=X', '1h');
  assert.notStrictEqual(r.status, 'ok');
  assert.strictEqual(r.candles.length, 0);
  assert.ok(r.lineage.error);
});

console.log('\n=== market layer routing ===');
t('getMarketData EURUSD: multi-timeframe result with honest notes (spread unavailable stated)', async () => {
  const m = await getMarketData('EURUSD');
  assert.strictEqual(m.status, 'ok');
  assert.ok(m.quote && m.quote.price > 0);
  assert.ok(m.notes.some(n => n.toLowerCase().includes('indicative') || n.toLowerCase().includes('spread') || n.toLowerCase().includes('bid/ask')));
  assert.ok(Object.keys(m.timeframes).length >= 4);
});
t('resolveInstrument: EURUSD -> fx/EURUSD=X; AAPL -> equity/AAPL', () => {
  assert.deepStrictEqual({ c: resolveInstrument('EURUSD').class, y: resolveInstrument('EURUSD').yahooSymbol }, { c: 'fx', y: 'EURUSD=X' });
  assert.strictEqual(resolveInstrument('AAPL').class, 'equity');
});

console.log('\n=== reference + fallback providers ===');
t('Frankfurter daily reference for EUR/USD (reference class, not live)', async () => {
  const r = await frankfurter.latestRate('EUR', 'USD');
  assert.ok(r.rate > 0);
  assert.ok(r.lineage.source.includes('European Central Bank') || r.lineage.source.includes('exchangerate'));
});
t('Alpha Vantage unconfigured -> explicit unavailable state (no candles fabricated)', async () => {
  if (alphavantage.isConfigured()) return skip('Alpha Vantage unconfigured', 'ALPHAVANTAGE_API_KEY is set in this environment — real fallback call instead');
  const r = await alphavantage.getCandles({ class: 'equity', normalized: 'AAPL' }, '1d');
  assert.strictEqual(r.status, 'unavailable');
  assert.strictEqual(r.candles.length, 0);
  assert.ok(r.lineage.error.includes('ALPHAVANTAGE_API_KEY'));
});

console.log('\n=== news (GDELT, rate-limit tolerated) ===');
t('GDELT pairNews: articles OR honest unavailable — never fabricated', async () => {
  const r = await pairNews('EUR', 'USD');
  assert.ok(r.lineage.status === 'real' || r.lineage.status === 'unavailable');
  if (r.articles.length) {
    for (const a of r.articles) assert.ok(a.url && a.title);
  } else {
    assert.ok(r.lineage.error, 'empty result must carry the labelled error');
  }
});

console.log('\n=== FULL REAL PIPELINE: screenshot -> vision -> market -> proposal -> ledger ===');
const SDK = process.env.ZAI_SDK_PATH || '/home/z/.bun/install/global/node_modules/z-ai-web-dev-sdk/dist/index.js';
if (fs.existsSync(SDK) && fs.existsSync(path.join(__dirname, '..', 'assets', 'm1-screenshot.png'))) {
  t('real AAPL screenshot through /api/analyze handler: full proposal + ledger append', async () => {
    const { handleAnalyze } = require('../server');
    const img = fs.readFileSync(path.join(__dirname, '..', 'assets', 'm1-screenshot.png')).toString('base64');
    const req = { imageBase64: img, confirmed: { instrument: 'AAPL', timeframe: 'H1', chartTime: '', horizon: 'intraday', intent: 'entry', existingPosition: 'none' }, intent: 'entry' };
    let out = await handleAnalyze(req);
    // M3 §1 gate: the vision read may disagree with the confirmed instrument (e.g. the model
    // reads a different instrument from this asset image). If it blocks, the acknowledgement
    // re-send path is exercised — both outcomes preserve the original extraction separately.
    if (out.status === 'confirm-instrument') {
      assert.ok(out.gate && out.gate.findings.length >= 1, 'blocked path must carry the finding');
      out = await handleAnalyze({ ...req, instrumentAck: true });
      assert.strictEqual(out.status, 'ok', 'acknowledged mismatch must proceed');
      assert.ok(out.extraction, 'original extraction preserved on the record');
    }
    assert.strictEqual(out.status, 'ok');
    assert.ok(out.proposal && ['BUY', 'SELL', 'WAIT'].includes(out.proposal.action));
    assert.ok(out.proposal.riskGuardian.checks.length >= 9);
    assert.ok(out.ledger && out.ledger.id, 'proposal must be saved to the ledger');
    assert.ok(out.mtf.timeframes['1h'].technicals || out.mtf.timeframes['1d'].technicals);
    assert.ok(out.proposal.explanation.text.length > 50);
  });
} else {
  skip('real AAPL screenshot pipeline', 'z-ai SDK or demo screenshot not present');
}

// ---- run ----
run().catch(e => { console.error('runner crashed:', e); process.exit(2); });
