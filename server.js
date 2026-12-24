/**
 * MONEYPULATOR M3 backend — node:http server, zero runtime npm deps.
 * Endpoints:
 *   GET  /api/health             -> provider availability states
 *   POST /api/extract            -> {imageBase64} -> structured vision extraction (schema-validated)
 *   POST /api/analyze            -> FULL M3 PIPELINE: vision -> MISMATCH GATE (§1: instrument
 *                                    disagreement requires instrumentAck) -> intent check ->
 *                                    market data -> technicals -> context -> reconciliation ->
 *                                    proposal -> Risk Guardian -> explanation -> ledger append
 *                                    WITH pre-registered forecast spec (§2) + provenance
 *   GET  /api/ledger             -> decision ledger: proposals + latest outcomes (append-only)
 *   POST /api/ledger/evaluate    -> manually trigger outcome evaluation (idempotent, look-ahead-free)
 *   GET  /api/quality            -> decision-quality dashboard (§8) from the live forward ledger
 *   POST /api/quality/lab        -> run the historical validation laboratory on REAL Yahoo history
 *                                    (chronological splits + purge + baselines + calibration)
 * Serves the static frontend (index.html, css/, js/, libs/, assets/) so one process runs the app.
 *
 * ENV (all optional):
 *   PORT                  backend port (default 8824)
 *   ZAI_SDK_PATH          z-ai SDK path override (vision + explanation LLM)
 *   ALPHAVANTAGE_API_KEY  optional market-data fallback provider
 *   FINNHUB_API_KEY       optional economic calendar source
 *   EVAL_INTERVAL_MIN     optional scheduled outcome-evaluation interval (minutes; >=5)
 *   M2_DISABLE_LLM_EXPLAIN=1  force deterministic explanation text
 *   M3_LAB_INSTRUMENT     validation-lab default instrument (default EURUSD)
 * No API key is ever exposed to the frontend; all provider calls are server-side.
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const { analyzeChart } = require('./providers/vision-zai');
const frankfurter = require('./providers/market-frankfurter');
const yahoo = require('./providers/market-yahoo');
const alphavantage = require('./providers/market-alphavantage');
const { runAnalysis, HORIZON_END_MS } = require('./lib/engine');
const ledger = require('./lib/ledger');
const { calendarState } = require('./lib/context');
const { mismatchGate, buildForecastSpec } = require('./lib/forecast');
const { buildQualityReport } = require('./lib/quality');
const { runLab } = require('./lib/validation-lab');
const { calibrate } = require('./lib/calibrate');

const PORT = Number(process.env.PORT) || 8824;
const ROOT = __dirname;
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json',
              '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

const MAX_BODY = 12 * 1024 * 1024; // 12 MB (image ~8MB + JSON overhead)

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(new Error('payload too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(body);
}

function serveStatic(req, res) {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(ROOT, p));
  if (!file.startsWith(ROOT)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}

async function handleExtract(body) {
  const { imageBase64 } = body || {};
  if (!imageBase64 || typeof imageBase64 !== 'string') return { status: 'bad-request', error: 'imageBase64 required' };
  return analyzeChart(imageBase64);
}

/** Market snapshot for the ledger (§10): compact, traceable, no secrets. */
function marketSnapshot(out) {
  const tfs = {};
  for (const [tf, r] of Object.entries(out.mtf.timeframes)) {
    tfs[tf] = {
      status: r.status, via: r.via, provider: r.lineage?.provider, bars: r.bars,
      firstT: r.firstT, lastT: r.lastT, dataClass: r.dataClass?.dataClass ?? null,
      lastClose: r.technicals?.lastPrice ?? null, atrPct: r.technicals?.atrPct ?? null,
      structure: r.technicals?.structure?.label ?? null, rsi14: r.technicals?.rsi14 ?? null,
      closes: r.closes ?? null, // last 60 closes (compact snapshot)
    };
  }
  return { quote: out.market.rate ?? null, quoteTime: out.market.asOf ?? null, dataClass: out.market.dataClass?.dataClassLabel ?? null, session: out.market.session?.market ?? null, timeframes: tfs };
}

/**
 * M3 pipeline handler. Steps:
 *   vision -> MISMATCH GATE (§1) -> intent check -> engine -> ledger append WITH
 *   pre-registered forecast spec (§2) + instrument provenance (original extraction
 *   and user correction preserved SEPARATELY, never silently substituted).
 */
async function handleAnalyze(body) {
  const { imageBase64, confirmed, intent, instrumentAck } = body || {};
  if (!imageBase64 || typeof imageBase64 !== 'string') return { status: 'bad-request', error: 'imageBase64 required' };
  const conf = confirmed || {};

  // 1) vision extraction (screenshot is an INPUT, not the market truth)
  const vision = await analyzeChart(imageBase64);
  if (vision.status === 'unavailable' || vision.status === 'error') {
    return { status: 'vision-unavailable', vision, instrument: conf.instrument || null, note: 'Analysis stopped: vision provider unavailable. No fake extraction is produced.' };
  }
  const extraction = vision.extraction;

  // 2) MISMATCH GATE (M3 §1): screenshot instrument vs selected instrument disagreement
  //    -> explicit acknowledgement required; NEVER silent substitution.
  const gate = mismatchGate({ extraction, confirmed: conf, instrumentAck: !!instrumentAck });
  if (gate.status === 'confirm-instrument') {
    return { status: 'confirm-instrument', gate, vision, extraction, request: conf, note: gate.note };
  }

  // 3) intent requirements (§6) — ask only for missing info
  const confirmedFull = {
    instrument: conf.instrument || extraction?.fields?.instrument?.value,
    timeframe: conf.timeframe || extraction?.fields?.timeframe?.value,
    chartTime: conf.chartTime || extraction?.fields?.chartTime?.value || '',
    horizon: conf.horizon, intent: intent || conf.intent,
    existingPosition: conf.existingPosition, riskBudgetPct: conf.riskBudgetPct,
  };

  // 4) engine
  const out = await runAnalysis({ extraction, confirmed: confirmedFull, now: Date.now() });
  if (['need-input', 'unsupported-instrument', 'insufficient-data'].includes(out.status)) {
    return { ...out, vision, extraction, request: confirmedFull };
  }
  if (out.status !== 'ok') return { ...out, vision, extraction, request: confirmedFull };

  // 5) pre-registered forecast spec (M3 §2) — created BEFORE any outcome is known
  const spec = buildForecastSpec({
    instrument: out.instrument.display || out.instrument.normalized,
    instrumentClass: out.instrument.class,
    provider: out.proposal.dataFreshness.provider,
    horizon: out.request.horizon,
    analysisAtMs: Date.parse(out.asOf),
    referencePrice: out.market.rate,
    priceType: 'last (indicative quote at analysis — the feed carries no bid/ask)',
    evidenceScore: out.proposal.evidenceStrength.net,
    proposedAction: out.proposal.action,
    versions: out.engineVersions,
    dataFreshness: out.proposal.dataFreshness,
  });

  // 6) ledger append (§10) — every proposal incl. WAIT / guardian-rejected
  const rec = ledger.append({
    type: 'proposal',
    analysisAt: out.asOf, analysisAtMs: Date.parse(out.asOf),
    instrument: out.instrument.display || out.instrument.normalized, instrumentClass: out.instrument.class,
    horizon: out.request.horizon, horizonEndMs: Date.parse(out.asOf) + (HORIZON_END_MS[out.request.horizon] || 24 * 3600e3),
    evaluationTimeframe: out.mtf.mainTimeframe,
    quoteAtAnalysis: out.market.rate ?? null,
    proposedAction: out.proposal.action, conditional: out.proposal.conditional, noDirection: ['WAIT', 'INSUFFICIENT DATA'].includes(out.proposal.action),
    entryPlan: out.proposal.entryPlan || null,
    supportingEvidence: out.proposal.supportingEvidence, opposingEvidence: out.proposal.opposingEvidence,
    invalidationConditions: out.proposal.invalidateConditions,
    guardian: { decision: out.proposal.riskGuardian.decision, forcedReason: out.proposal.riskGuardian.forcedReason },
    screenshotExtraction: {
      fields: extraction?.fields, observations: extraction?.observations, quality: extraction?.fields?.quality?.value,
      instrumentProvenance: gate.instrumentProvenance ?? null,    // original extraction vs user correction, preserved (M3 §1)
      mismatchFindings: gate.findings ?? [],
    },
    forecastSpec: spec.ok ? spec : null,   // pre-registered event/neutral band/expiry (M3 §2)
    marketSnapshot: marketSnapshot(out),
    newsReferences: (out.news.articles || []).slice(0, 5).map(a => ({ title: a.title, url: a.url, publisher: a.publisher, publishedAt: a.publishedAt })),
    versions: { ...out.engineVersions, forecast: spec.specVersion || null },
    outcome: 'pending',
  });

  return { ...out, vision, extraction, forecastSpec: spec.ok ? spec : null, ledger: { id: rec.id, savedAt: rec.analysisAt, file: 'data/ledger.jsonl (append-only)' } };
}

/** Candles for outcome evaluation — strictly from the market layer (provider lineage). */
async function getCandlesForEvaluation(instrument, timeframe) {
  const { getMarketData } = require('./lib/market');
  const m = await getMarketData(instrument, { timeframes: [timeframe] });
  const r = m.timeframes[timeframe];
  return r && r.status === 'ok' ? r.candles : null;
}

/** Real historical candles for the validation lab (M3 §4) — provider depth probed and recorded. */
async function getLabCandles(instrument, timeframe = '1h') {
  const { resolveInstrument } = require('./lib/market');
  const inst = resolveInstrument(instrument);
  if (!inst.ok) return { status: 'unavailable', error: inst.error };
  const spec = { '1h': { interval: '60m', range: '2y' }, '1d': { interval: '1d', range: '5y' } }[timeframe];
  if (!spec) return { status: 'bad-request', error: `lab timeframe must be 1h or 1d (got ${timeframe})` };
  const url = `${process.env.YAHOO_CHART_BASE || 'https://query1.finance.yahoo.com'}/v8/finance/chart/${encodeURIComponent(inst.yahooSymbol)}?interval=${spec.interval}&range=${spec.range}&includePrePost=false`;
  const r = await yahoo._rawChart(url).catch(() => null);
  const result = r?.data?.chart?.result?.[0];
  const ts = result?.timestamp || [];
  const q = result?.indicators?.quote?.[0] || {};
  const candles = [];
  for (let i = 0; i < ts.length; i++) {
    if (q.close?.[i] == null || q.open?.[i] == null) continue;
    candles.push({ t: ts[i] * 1000, o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i], v: q.volume?.[i] ?? null });
  }
  if (!candles.length) return { status: 'unavailable', error: 'no history returned (provider depth/coverage limitation — recorded, not fabricated)' };
  return {
    status: 'ok', instrument: inst.display, timeframe,
    lineage: { provider: 'yahoo-chart-v8', retrievedAt: new Date().toISOString(), interval: spec.interval, range: spec.range, coverage: `provider returned ${candles.length} bars from ${new Date(candles[0].t).toISOString()} to ${new Date(candles[candles.length - 1].t).toISOString()}` },
    candles,
  };
}

/** GET /api/quality — decision-quality dashboard from the live forward ledger (M3 §8). */
async function handleQuality() {
  const proposals = ledger.proposals();
  const outcomesByProposal = ledger.outcomesByProposal();
  // point-in-time regime labels need candle history per instrument — fetched quietly, failures degrade to unknown
  const instrumentCandles = {};
  for (const inst of [...new Set(proposals.map(p => p.instrument))].slice(0, 4)) {
    try {
      const tf = proposals.find(p => p.instrument === inst)?.evaluationTimeframe || '1h';
      const c = await getCandlesForEvaluation(inst, tf);
      if (c) instrumentCandles[inst] = c;
    } catch { /* degrade: regime column shows unknown */ }
  }
  const report = buildQualityReport({ proposals, outcomesByProposal, instrumentCandles });
  return {
    status: 'ok',
    report,
    ledgerFile: 'data/ledger.jsonl',
    note: 'forward observations only — the historical backtest lives in /api/quality/lab and is NEVER merged with these figures; the synthetic deck lab is a third, separate environment',
  };
}

/** POST /api/quality/lab — run the historical validation laboratory on real Yahoo history. */
async function handleQualityLab(body) {
  const instrument = (body || {}).instrument || process.env.M3_LAB_INSTRUMENT || 'EURUSD';
  const timeframe = (body || {}).timeframe || '1h';
  const horizon = (body || {}).horizon || 'intraday';
  const history = await getLabCandles(instrument, timeframe);
  if (history.status !== 'ok') {
    return { status: 'insufficient-history', instrument, timeframe, error: history.error, note: 'the lab reports the provider limitation instead of manufacturing data' };
  }
  // horizon in bars: intraday (8h) -> 8 bars of 1h; swing (14d) -> 14 bars of 1d
  const horizonBars = horizon === 'swing' ? 14 : 8;
  const lab = runLab(history.candles, { horizonBars, stepBars: horizonBars * 2 });
  // calibration on the lab's calibration rows (score -> up/down; neutral excluded from the event)
  const toPairs = rows => rows.filter(r => r.dir === 'up' || r.dir === 'down').map(r => [r.net, r.dir === 'up' ? 1 : 0]);
  const cal = calibrate({
    calPairs: toPairs(lab.calibrationRows || []),
    testPairs: toPairs((lab.testRows || []).map(r => ({ ...r, net: r.net }))),
    horizon, instrument: history.instrument,
  });
  return {
    status: lab.ok ? 'ok' : 'insufficient-history',
    instrument: history.instrument, timeframe, horizon, horizonBars,
    dataLineage: history.lineage,
    lab, calibration: cal,
    note: 'HISTORICAL BACKTEST — separate from the live forward ledger; results are research-grade evidence with stated limitations, not performance claims',
  };
}

async function handleLedgerEvaluate(body) {
  const force = !!(body || {}).force;
  const results = await ledger.evaluateOutcomes({ getCandles: getCandlesForEvaluation, now: Date.now(), force });
  return { status: 'ok', evaluated: results.length, results };
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' }); res.end(); return; }
  const url = req.url.split('?')[0];

  if (req.method === 'GET' && url === '/api/health') {
    const sdkPath = process.env.ZAI_SDK_PATH || '/home/z/.bun/install/global/node_modules/z-ai-web-dev-sdk/dist/index.js';
    return json(res, 200, {
      status: 'ok', milestone: 'M3',
      providers: {
        vision: { name: 'z-ai-web-dev-sdk (createVision)', available: fs.existsSync(sdkPath), sdkPath: 'server-side only' },
        market: { name: 'yahoo-chart-v8 (PRIMARY, keyless, unofficial)', available: true, needsKey: false },
        marketFallback: { name: 'alphavantage (optional fallback)', available: alphavantage.isConfigured(), needsKey: true, env: 'ALPHAVANTAGE_API_KEY (server-side)' },
        reference: { name: 'frankfurter (ECB daily reference FX)', available: true, needsKey: false },
        news: { name: 'GDELT DOC 2.0', available: true, needsKey: false },
        calendar: { name: 'economic calendar', ...calendarState() },
        explain: { name: 'z-ai chat (bounded LLM explanation)', available: fs.existsSync(sdkPath), fallback: 'deterministic template' },
      },
      limits: {
        maxImageBody: '12MB total request',
        marketData: 'OHLCV 1m–1d (FX from 5m; 4h aggregated from 60m); quotes indicative; NO bid/ask keyless',
        news: 'English global index, ~15min updates; rate-limited',
        execution: 'NONE — analysis-only system; no order routing anywhere',
      },
      env: { PORT: String(PORT), EVAL_INTERVAL_MIN: process.env.EVAL_INTERVAL_MIN || 'off', M2_DISABLE_LLM_EXPLAIN: process.env.M2_DISABLE_LLM_EXPLAIN || '0' },
    });
  }

  if (req.method === 'POST' && url === '/api/quality/lab') {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch { /* defaults allowed */ }
    try { return json(res, 200, await handleQualityLab(body)); }
    catch (e) { return json(res, 500, { status: 'error', error: e.message }); }
  }

  if (req.method === 'GET' && url === '/api/quality') {
    try { return json(res, 200, await handleQuality()); }
    catch (e) { return json(res, 500, { status: 'error', error: e.message }); }
  }

  if (req.method === 'POST' && (url === '/api/extract' || url === '/api/analyze')) {
    let body;
    try { body = JSON.parse(await readBody(req)); }
    catch (e) { return json(res, 413, { status: 'bad-request', error: `body unreadable/too large: ${e.message}` }); }
    try {
      const out = url === '/api/extract' ? await handleExtract(body) : await handleAnalyze(body);
      return json(res, out.status === 'bad-request' ? 400 : 200, out);
    } catch (e) {
      return json(res, 500, { status: 'error', error: e.message });
    }
  }

  if (req.method === 'GET' && url === '/api/ledger') {
    const proposals = ledger.proposals().slice().reverse();     // newest first
    const outcomes = ledger.outcomesByProposal();
    return json(res, 200, {
      status: 'ok', file: 'data/ledger.jsonl (append-only; historical proposals are never overwritten)',
      count: proposals.length,
      records: proposals.slice(0, 50).map(p => ({
        id: p.id, analysisAt: p.analysisAt, instrument: p.instrument, horizon: p.horizon,
        action: p.proposedAction, conditional: !!p.conditional, guardian: p.guardian?.decision,
        quoteAtAnalysis: p.quoteAtAnalysis, entryPlan: p.entryPlan ? { entry: p.entryPlan.entry, stop: p.entryPlan.stop, target: p.entryPlan.target, rr: p.entryPlan.rr } : null,
        supportingCount: (p.supportingEvidence || []).length, opposingCount: (p.opposingEvidence || []).length,
        outcome: p.outcome === 'pending' ? (outcomes[p.id] || { status: 'pending (horizon not yet reached)', note: 'outcome evaluation uses only candles AFTER the analysis timestamp' }) : p.outcome,
      })),
    });
  }

  if (req.method === 'POST' && url === '/api/ledger/evaluate') {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch { /* empty body allowed */ }
    try { return json(res, 200, await handleLedgerEvaluate(body)); }
    catch (e) { return json(res, 500, { status: 'error', error: e.message }); }
  }

  serveStatic(req, res);
});

// Optional scheduled outcome evaluation (§10) — off by default, min 5 minutes.
if (require.main === module) {
  const evalMin = Number(process.env.EVAL_INTERVAL_MIN);
  if (evalMin >= 5) {
    setInterval(async () => {
      try {
        const r = await ledger.evaluateOutcomes({ getCandles: getCandlesForEvaluation, now: Date.now() });
        if (r.length) console.log(`[scheduled-eval] ${r.length} proposal(s) evaluated`);
      } catch (e) { console.error('[scheduled-eval] failed:', e.message); }
    }, evalMin * 60e3);
    console.log(`scheduled outcome evaluation: every ${evalMin} min`);
  }
  server.listen(PORT, () => console.log(`MONEYPULATOR M2 backend on http://localhost:${PORT} (health: /api/health)`));
}
module.exports = { server, handleExtract, handleAnalyze, handleLedgerEvaluate };
