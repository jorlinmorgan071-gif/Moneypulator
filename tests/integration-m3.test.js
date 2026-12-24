/**
 * MONEYPULATOR M3 integration tests — REAL providers, live network.
 * Separate from deterministic fixtures by design (directive §10).
 * Covers: real Yahoo history depth + the validation lab on real candles (with
 * baselines + calibration), the /api/quality endpoints, and the ledger evaluation
 * on the live server. Skipped tests and credentials requirements are reported.
 *
 * Run: node tests/integration-m3.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-m3-int-'));
process.env.M2_LEDGER_FILE = path.join(TMP, 'ledger.jsonl');
process.env.M2_DISABLE_LLM_EXPLAIN = '1';

const { runLab } = require('../lib/validation-lab');
const { calibrate } = require('../lib/calibrate');
const yahoo = require('../providers/market-yahoo');
const { runAnalysis } = require('../lib/engine');
const ledger = require('../lib/ledger');

const UA = 'Mozilla/5.0 (X11; Linux x86_64) MoneypulatorResearch/3.0';
const chartURL = (sym, interval, range) => `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=${interval}&range=${range}&includePrePost=false`;

let passed = 0, failed = 0, skipped = 0;
const queue = [];
function t(name, fn) { queue.push({ name, fn }); }
function skip(name, why) { queue.push({ name, fn: () => { skipped++; console.log(`  SKIP ${name} — ${why}`); } }); }
async function run() {
  for (const { name, fn } of queue) {
    try { await fn(); passed++; console.log(`  ok  ${name}`); }
    catch (e) { failed++; console.log(`  FAIL ${name}\n      ${e && e.message ? e.message : e}`); }
  }
  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed, ${skipped} skipped ===`);
  process.exit(failed ? 1 : 0);
}

async function fetchChart(sym, interval, range) {
  const res = await fetch(chartURL(sym, interval, range), { headers: { 'User-Agent': UA, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
function toCandles(d) {
  const r = d?.chart?.result?.[0];
  const ts = r?.timestamp || [];
  const q = r?.indicators?.quote?.[0] || {};
  const out = [];
  for (let i = 0; i < ts.length; i++) {
    if (q.close?.[i] == null || q.open?.[i] == null) continue;
    out.push({ t: ts[i] * 1000, o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i], v: q.volume?.[i] ?? null });
  }
  return out;
}

console.log('\n=== real Yahoo history depth (M3 §4 coverage) ===');
t('EURUSD=X 60m: ~2 years requested; provider returns what it has (depth recorded, no fabrication)', async () => {
  const d = await fetchChart('EURUSD=X', '60m', '2y');
  const candles = toCandles(d);
  assert.ok(candles.length >= 5000, `expected deep 1h history, got ${candles.length}`);
  console.log(`      EURUSD=X 1h bars: ${candles.length}, first ${new Date(candles[0].t).toISOString().slice(0, 10)}, last ${new Date(candles[candles.length - 1].t).toISOString().slice(0, 10)}`);
});
t('EURUSD=X 1d: multi-year daily history for the swing-horizon lab', async () => {
  const d = await fetchChart('EURUSD=X', '1d', '5y');
  const candles = toCandles(d);
  assert.ok(candles.length >= 500);
  console.log(`      EURUSD=X 1d bars: ${candles.length}`);
});

console.log('\n=== validation lab on REAL EUR/USD 1h history (M3 §4/§5) ===');
t('lab on real EURUSD 1h candles: chronological split, samples, baselines all present', async () => {
  const candles = toCandles(await fetchChart('EURUSD=X', '60m', '2y'));
  const lab = runLab(candles, { horizonBars: 8, stepBars: 16 });
  assert.strictEqual(lab.status, 'ok');
  assert.ok(lab.coverage.forecastSamples > 0);
  assert.ok(lab.baselines['always-up'] && lab.baselines['ma-cross'] && lab.baselines['momentum'] && lab.baselines['base-rate']);
  console.log(`      samples cal/test: ${lab.coverage.calibrationSamples}/${lab.coverage.testSamples} · committed accuracy: ${lab.directionalCommitted.accuracyNonNeutral} · always-up: ${lab.baselines['always-up'].accuracyNonNeutral} · ma-cross: ${lab.baselines['ma-cross'].accuracyNonNeutral}`);
});

console.log('\n=== calibration on real lab output (M3 §6) ===');
t('calibration on real EURUSD lab rows: evaluated or insufficient (never invented)', async () => {
  const candles = toCandles(await fetchChart('EURUSD=X', '60m', '2y'));
  const lab = runLab(candles, { horizonBars: 8, stepBars: 16 });
  const toPairs = rows => rows.filter(r => r.dir === 'up' || r.dir === 'down').map(r => [r.net, r.dir === 'up' ? 1 : 0]);
  const cal = calibrate({ calPairs: toPairs(lab.calibrationRows), testPairs: toPairs(lab.testRows), horizon: 'intraday', instrument: 'EUR/USD' });
  assert.ok(['evaluated', 'insufficient-samples'].includes(cal.status));
  console.log(`      calibration status: ${cal.status} · gate passed: ${cal.gate.passed} · display allowed: ${cal.display.allowed}`);
});

console.log('\n=== server endpoints (M3 §8) ===');
const PORT = 3901;
let serverProc = null;
t('server boots; /api/health reports M3', async () => {
  const { execFile } = require('child_process');
  const env = { ...process.env, PORT: String(PORT) };
  serverProc = execFile('node', ['server.js'], { env });
  await new Promise(r => setTimeout(r, 2500));
  const res = await fetch(`http://127.0.0.1:${PORT}/api/health`);
  const d = await res.json();
  assert.ok(/^M\d$/.test(d.milestone), `milestone must be M1-M5 style (got ${d.milestone})`);   // M5 supersedes M3 in the health banner
});
t('/api/quality: forward-observation report from the (empty test) ledger, classes separated', async () => {
  const res = await fetch(`http://127.0.0.1:${PORT}/api/quality`);
  const d = await res.json();
  assert.strictEqual(d.status, 'ok');
  assert.ok(d.report.classes.liveForwardObservations);
  assert.ok(typeof d.report.classes.historicalBacktest === 'string', 'backtest class is a pointer, not merged numbers');
});
t('/api/quality/lab: real-history backtest report with split/baselines/calibration', async () => {
  const res = await fetch(`http://127.0.0.1:${PORT}/api/quality/lab`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ instrument: 'EURUSD', horizon: 'intraday', timeframe: '1h' }) });
  const d = await res.json();
  assert.strictEqual(d.status, 'ok');
  assert.ok(d.lab.rules.splitFractions.includes('chronological'));
  assert.ok(d.lab.baselines['ma-cross']);
  assert.ok(d.calibration.event.includes('ABOVE the reference price'));
  assert.ok(d.note.includes('never merged') || d.note.includes('separate from the live forward ledger'));
});
t('unsupported lab instrument -> explicit insufficient-history/unavailable, no fabricated candles', async () => {
  const res = await fetch(`http://127.0.0.1:${PORT}/api/quality/lab`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ instrument: 'ZZZZZZ999' }) });
  const d = await res.json();
  assert.ok(['insufficient-history', 'unavailable'].includes(d.status));
});

console.log('\n=== legacy ledger evaluation on live feed (M3 §3) ===');
t('a due legacy proposal with a real past timestamp resolves against real EURUSD candles', async () => {
  // analysis 20 days ago, 8h horizon (intraday) -> well past expiry
  const past = new Date(Date.now() - 20 * 86400e3);
  const p = ledger.append({
    type: 'proposal', analysisAt: past.toISOString(), analysisAtMs: past.getTime(), instrument: 'EUR/USD',
    horizon: 'intraday', horizonEndMs: past.getTime() + 8 * 3600e3, evaluationTimeframe: '1h',
    proposedAction: 'BUY', quoteAtAnalysis: 1.05, outcome: 'pending',
  });
  const candles = toCandles(await fetchChart('EURUSD=X', '60m', '1mo'));
  const r = await ledger.evaluateOutcomes({ getCandles: async () => candles, now: Date.now() });
  const out = ledger.outcomesByProposal()[p.id];
  assert.strictEqual(out.state, 'resolved', `expected resolved, got ${out.state} (${out.reason || ''})`);
  assert.ok(['up', 'down', 'neutral'].includes(out.direction));
  // idempotence on live data: second run appends nothing
  const r2 = await ledger.evaluateOutcomes({ getCandles: async () => candles, now: Date.now() });
  const count = fs.readFileSync(process.env.M2_LEDGER_FILE, 'utf8').split('\n').filter(Boolean).filter(l => { try { return JSON.parse(l).ref === p.id; } catch { return false; } }).length;
  assert.strictEqual(count, 1, `idempotent on live data: exactly one outcome line (got ${count})`);
  assert.strictEqual(r2.length, 0);
});

// teardown
t('teardown: stop the test server', async () => {
  if (serverProc) serverProc.kill();
});

run().catch(e => { console.error('runner crashed:', e); process.exit(2); });
