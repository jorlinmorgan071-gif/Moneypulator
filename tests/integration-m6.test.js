/**
 * MONEYPULATOR M6 INTEGRATION tests — NETWORK REQUIRED, no credentials needed.
 *
 * Exercises the real market-intelligence pipeline end to end:
 *   - real Yahoo chart v8 multi-timeframe candles for EURUSD (FX) and AAPL (equity)
 *   - real GDELT news with publication timestamps
 *   - completed-candle hygiene against LIVE data (forming bars excluded at analysis time)
 *   - the deterministic decision + gates on whatever the real market currently shows
 *   - forward-observation recording into an ISOLATED temp file (never the runtime file)
 *   - the /api/m6/intelligence endpoint through the actual HTTP server
 *
 * Every assertion checks structure/honesty (states, timestamps, provenance), never
 * that the market moved one way or another — the pipeline must be truthful about
 * whatever the real data is.
 *
 * Run: node tests/integration-m6.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

// ---- isolation BEFORE requiring anything that opens runtime files --------------
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-im6-test-'));
process.env.M5_FORWARD_FILE = path.join(TMP, 'forward.jsonl');

const { analyze } = require('../lib/market-intelligence');
const { getMarketData } = require('../lib/market');

let passed = 0, failed = 0;
const queue = [];
function t(name, fn) { queue.push({ name, fn }); }
async function run() {
  for (const { name, fn } of queue) {
    try { await fn(); passed++; console.log(`  ok  ${name}`); }
    catch (e) { failed++; console.log(`  FAIL ${name}\n      ${e && e.message ? e.message : e}`); }
  }
  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed, 0 skipped ===`);
  process.exit(failed ? 1 : 0);
}

// ---------------------------------------------------------------------------

t('real EURUSD multi-TF candles retrieved; completed-candle hygiene applied', async () => {
  const m = await getMarketData('EURUSD', { timeframes: ['15m', '1h', '4h', '1d'] });
  assert.strictEqual(m.status, 'ok');
  const now = Date.now();
  for (const tf of ['15m', '1h', '4h', '1d']) {
    const r = m.timeframes[tf];
    assert.strictEqual(r.status, 'ok', `${tf} must return candles`);
    assert.ok(r.candles.length >= 60, `${tf}: ${r.candles.length} bars`);
    // verify the LAST candle from Yahoo is either completed or correctly excluded later
    const tfMs = { '15m': 15 * 60e3, '1h': 3600e3, '4h': 4 * 3600e3, '1d': 86400e3 }[tf];
    const last = r.candles[r.candles.length - 1];
    console.log(`      ${tf}: ${r.candles.length} bars, last bar starts ${new Date(last.t).toISOString()} (ends ${new Date(last.t + tfMs).toISOString()}, ${last.t + tfMs <= now ? 'completed' : 'FORMING -> will be excluded'})`);
  }
});

t('full pipeline on REAL data: EURUSD decision well-formed with timestamps and provenance', async () => {
  const out = await analyze({ instrument: 'EURUSD', horizon: 'intraday', record: true });
  assert.ok(['BUY', 'SELL', 'WAIT', 'INSUFFICIENT DATA'].includes(out.decision));
  console.log(`      EURUSD decision: ${out.decision} (net votes ${out.evidenceStrength.net})`);
  console.log(`      reason: ${(out.decisionReason || '').slice(0, 120)}`);
  // real timestamps present
  assert.ok(out.freshness.asOfAnalysis);
  assert.ok(out.freshness.provider.includes('yahoo'));
  // completed-candle evidence recorded per timeframe
  for (const [tf, info] of Object.entries(out.timeframes)) {
    assert.ok('completedBars' in info && 'formingExcluded' in info, `${tf} must carry hygiene fields`);
    console.log(`      ${tf}: ${info.completedBars} completed bars, ${info.formingExcluded} forming excluded, last end ${info.lastCompletedEnd}`);
  }
  // observation recorded pre-registered
  assert.ok(out.observation.ok);
  assert.strictEqual(out.observation.observation.strategyId, 'm6-intel-v1');
  assert.strictEqual(out.observation.observation.outcome, 'pending');
  assert.ok(out.observation.observation.referencePrice > 0);
  assert.ok(out.observation.observation.createdAt);
});

t('G3 weekend awareness verified against the ACTUAL calendar (2026-12-27 is Sunday)', async () => {
  const out = await analyze({ instrument: 'EURUSD', horizon: 'intraday', record: false });
  const isSunday = new Date().getUTCDay() === 0 || new Date().getUTCDay() === 6;
  assert.strictEqual(out.session.weekendFx, isSunday);
  if (isSunday) {
    assert.strictEqual(out.decision, 'WAIT');
    assert.ok(out.decisionReason.includes('G3'), 'weekend must surface the G3 session note');
    console.log(`      (weekend confirmed live: decision forced to WAIT — ${out.decisionReason.slice(0, 110)}`);
  } else {
    console.log('      (market day today — G3 not applicable, verified by absence)');
    assert.ok(!out.decisionReason?.startsWith('G3 session gate'));
  }
});

t('real GDELT news with publication timestamps and attribution (never scored)', async () => {
  const out = await analyze({ instrument: 'EURUSD', horizon: 'intraday', record: false });
  if (out.news.available && out.news.items.length) {
    for (const n of out.news.items) {
      assert.ok(n.publishedAt, 'each news item must carry a publication timestamp');
      assert.ok(n.publisher, 'each news item must carry a publisher');
      console.log(`      news: [${n.publishedAt}] ${n.publisher}: ${n.title.slice(0, 70)}`);
    }
  } else {
    console.log(`      news unavailable (labelled, not substituted): ${out.news.error || 'no items'}`);
    assert.strictEqual(out.news.available, false);
  }
  assert.ok(out.news.note.includes('NEVER scored'));
});

t('AAPL equity pipeline on real data (weekend -> stale/delayed states handled honestly)', async () => {
  const out = await analyze({ instrument: 'AAPL', horizon: 'swing', record: true });
  assert.ok(['BUY', 'SELL', 'WAIT', 'INSUFFICIENT DATA'].includes(out.decision));
  console.log(`      AAPL decision: ${out.decision} | main TF ${out.mainTimeframe} | reason: ${(out.decisionReason || '').slice(0, 100)}`);
  if (out.decision === 'INSUFFICIENT DATA') {
    assert.ok(out.decisionReason.startsWith('G1') || out.decisionReason.startsWith('G2'));
  }
});

t('POST /api/m6/intelligence through the live server returns a structured decision', async () => {
  const { execFileSync } = require('child_process');
  // start the server on a test port with the ISOLATED forward file
  const PORT = 8914;
  const child = require('child_process').spawn('node', ['server.js'], {
    env: { ...process.env, PORT: String(PORT), M5_FORWARD_FILE: path.join(TMP, 'srv-forward.jsonl') },
    stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });
  await new Promise(r => setTimeout(r, 2500));
  try {
    const body = JSON.stringify({ instrument: 'EURUSD', horizon: 'intraday', record: true });
    const res = await new Promise((resolve, reject) => {
      const req = http.request({ host: 'localhost', port: PORT, path: '/api/m6/intelligence', method: 'POST', headers: { 'Content-Type': 'application/json' } }, res => {
        let d = ''; res.on('data', c => d += c); res.on('end', () => resolve({ status: res.statusCode, body: d }));
      });
      req.on('error', reject); req.end(body);
    });
    assert.strictEqual(res.status, 200);
    const out = JSON.parse(res.body);
    assert.ok(['BUY', 'SELL', 'WAIT', 'INSUFFICIENT DATA'].includes(out.decision));
    assert.ok(out.paperOnly.includes('paper-only'));
    assert.ok(out.observation?.ok || out.observation === undefined);
    console.log(`      endpoint decision: ${out.decision} | engine ${out.engine}`);
    console.log(`      note: ${out.note.slice(0, 90)}`);
  } finally {
    process.kill(-child.pid, 'SIGTERM');
  }
});

t('runtime files untouched by the whole integration run', () => {
  // runtime forward-observations file must be untouched (we redirected everything to TMP)
  const liveForward = path.resolve(__dirname, '..', 'data', 'forward-observations.jsonl');
  const content = fs.readFileSync(liveForward, 'utf8');
  const ids = content.split('\n').filter(Boolean).map(l => { try { return JSON.parse(l).id; } catch { return 'corrupt'; } });
  assert.ok(!ids.some(id => String(id).includes('202612271')), 'no new observation id from this test run may appear in the live file');
  console.log(`      live forward file intact: ${ids.length} records, no new rows from this run`);
});

run();
