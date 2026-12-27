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
const forwardEngine = require('./lib/forward-engine');
const portfolio = require('./lib/portfolio');
const paperGuardian = require('./lib/paper-guardian');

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

// ============================================================ M5: forward engine + demo portfolio

/** Quote freshness for an instrument from the market layer (stale detection, §4). */
async function quoteFreshness(instrument) {
  try {
    const { getMarketData } = require('./lib/market');
    const m = await getMarketData(instrument, { timeframes: ['1h'] });
    const rate = m.quote?.price, asOfMs = Date.parse(m.quote?.quoteTime || '');
    if (!(rate > 0) || !asOfMs) return { ok: false, error: 'no quote' };
    const ageMinutes = (Date.now() - asOfMs) / 60e3;
    return { ok: true, price: rate, quoteTime: m.quote.quoteTime, ageMinutes: +ageMinutes.toFixed(1), stale: ageMinutes > 120 };
  } catch (e) { return { ok: false, error: e.message }; }
}

/**
 * POST /api/m5/observe — record a forward observation for a strategy (§2).
 * Strategies: m2-engine-v1 (the M2 engine via a live market snapshot), momentum-v1,
 * ma-cross-v1, majority-v1 (experimental strategies — no winner declared).
 * The observation is pre-registered BEFORE any outcome exists and is append-only.
 */
async function handleM5Observe(body) {
  const b = body || {};
  const strategyId = b.strategyId;
  const instrument = String(b.instrument || 'EURUSD').toUpperCase();
  if (!['m2-engine-v1', 'momentum-v1', 'ma-cross-v1', 'majority-v1'].includes(strategyId)) {
    return { status: 'bad-request', error: 'strategyId must be one of m2-engine-v1 | momentum-v1 | ma-cross-v1 | majority-v1 (experimental strategies; no winner declared)' };
  }
  // M5.1: classify the REAL instrument (never a hardcoded 'fx')
  const { classifyInstrument } = require('./lib/symbols');
  const cls = classifyInstrument(instrument);
  const instrumentClass = cls.class === 'unknown' ? 'unknown' : cls.class;
  // live market snapshot (point-in-time features from REAL candles — no fabrication)
  const fresh = await quoteFreshness(instrument);
  if (!fresh.ok) return { status: 'insufficient-data', error: `no live quote for ${instrument}: ${fresh.error}`, note: 'observation NOT recorded — never fabricated' };
  try {
    const { getMarketData } = require('./lib/market');
    const m = await getMarketData(instrument, { timeframes: ['1h'] });
    const c = m.timeframes['1h'];
    if (!c || c.status !== 'ok' || !c.candles?.length) return { status: 'insufficient-data', error: 'no 1h candles from the market layer — observation not recorded' };
    // M5.1: features from CLOSED bars only — the last bar whose interval extends past
    // `now` is FORMING (partial close) and is dropped before scoring (A-16 fix).
    const allCandles = c.candles;
    const nowMs = Date.now();
    const tfMs = 3600e3;
    const lastStart = allCandles[allCandles.length - 1].t;
    const forming = lastStart + tfMs > nowMs;
    const closedBars = allCandles.slice(0, forming ? allCandles.length - 1 : allCandles.length);
    if (closedBars.length < 50) {
      return { status: 'insufficient-data', error: `only ${closedBars.length} closed 1h bars for ${instrument} — features need >= 50 closed bars (forming bar excluded)`, note: 'observation NOT recorded — never scored on partial-bar data' };
    }
    const candles = closedBars;
    // strategy signals — point-in-time, frozen rules (documented in lib/strategy-lab.js)
    const { engineScoreAt } = require('./lib/strategy-lab');
    const e = engineScoreAt(candles, candles.length - 1);
    const formingFlag = { formingBarExcluded: forming, barsUsed: closedBars.length };
    let action = 'WAIT', supporting = [], contradictory = [];
    if (strategyId === 'm2-engine-v1' && e) {
      action = e.net >= 2 ? 'BUY' : e.net <= -2 ? 'SELL' : 'WAIT';
      supporting = e.net > 0 ? [`net evidence score ${e.net}`] : [];
      contradictory = e.net < 0 ? [`net evidence score ${e.net} opposes`] : [];
    } else if (strategyId === 'momentum-v1' && e) {
      action = e.roc10 > 0 ? 'BUY' : e.roc10 < 0 ? 'SELL' : 'WAIT';
      supporting = [`ROC10 ${(e.roc10 * 100).toFixed(2)}%`];
      contradictory = [];
    } else if (strategyId === 'ma-cross-v1' && e) {
      action = e.sma20 > e.sma50 ? 'BUY' : e.sma20 < e.sma50 ? 'SELL' : 'WAIT';
      supporting = [`SMA20 ${e.sma20?.toFixed(4)} vs SMA50 ${e.sma50?.toFixed(4)}`];
      contradictory = [];
    } else if (strategyId === 'majority-v1') {
      action = 'BUY';   // constant majority-class baseline (calibration up-rate computed on earlier window, but as a forward strategy this is the always-up family — recorded honestly)
      supporting = ['constant baseline: always up (reference strategy)'];
    }
    if (!e && strategyId !== 'majority-v1') action = 'INSUFFICIENT DATA';
    const rec = forwardEngine.recordObservation({
      strategyId, strategyVersion: strategyId === 'm2-engine-v1' ? 'v1-frozen' : 'v1-frozen',
      instrument, instrumentClass, dataHygiene: formingFlag,
      provider: c.lineage?.provider || 'yahoo-chart-v8',
      referencePrice: fresh.price, quoteType: 'last (indicative quote at observation — no bid/ask on keyless feed)',
      horizon: b.horizon || 'intraday',
      dataFreshness: { quoteTime: fresh.quoteTime, ageMinutes: fresh.ageMinutes, stale: fresh.stale },
      technicalFeatures: e ? { net: e.net, roc10: e.roc10, sma20: e.sma20, sma50: e.sma50, atrPct: e.atrPct } : null,
      marketRegime: e?.regime || null,
      action,
      supportingEvidence: supporting, contradictoryEvidence: contradictory,
      entryConditions: null, invalidationRules: null,
      newsReferences: [],
      evaluationTimeframe: '1h',
    });
    if (!rec.ok) return { status: 'bad-request', error: rec.error };
    return { status: 'ok', observation: { id: rec.observation.id, action, strategyId, instrument, referencePrice: fresh.price, expires: rec.observation.evaluationRules.expiry }, note: 'append-only forward observation — pre-registered before any outcome exists' };
  } catch (e) { return { status: 'error', error: e.message }; }
}

/** GET /api/m5/forward — summary + recent observations (kept separate from all other classes). */
async function handleM5Forward() {
  const summary = forwardEngine.summarize();
  const obs = forwardEngine.observations().slice(-30).reverse();
  const outs = forwardEngine.outcomesByObservation();
  return {
    status: 'ok', summary,
    observations: obs.map(o => ({ id: o.id, at: o.createdAt, strategyId: o.strategyId, instrument: o.instrument, action: o.action, referencePrice: o.referencePrice, horizon: o.horizon, expires: o.evaluationRules?.expiry, outcome: outs[o.id] ? (outs[o.id].state + (outs[o.id].directionCorrect != null ? ' · ' + (outs[o.id].directionCorrect ? 'hit' : 'miss') : '')) : 'pending' })),
    note: 'FORWARD OBSERVATIONS ONLY — never merged with backtests, simulated trades or synthetic tests; no winner among strategies is declared (M4: NO VALIDATED EDGE)',
  };
}

/** POST /api/m5/forward/evaluate — evaluate due observations (idempotent, look-ahead-free). */
async function handleM5ForwardEvaluate(body) {
  const force = !!(body || {}).force;
  const results = await forwardEngine.evaluateObservations({ getCandles: getCandlesForEvaluation, now: Date.now(), force });
  return { status: 'ok', evaluated: results.length, results };
}

/**
 * POST /api/m5/order — submit a SIMULATED demo order through the paper guardian (§3/§5).
 * body: { accountId, instrument, side, riskPct?, stop, target, scenario?, horizon? }
 * The guardian vetoes are FINAL (the explanation layer cannot override them).
 */
async function handleM5Order(body) {
  const b = body || {};
  const accountId = b.accountId;
  if (!accountId) return { status: 'bad-request', error: 'accountId required (demo accounts: see /api/m5/portfolios)' };
  const instrument = String(b.instrument || 'EURUSD').toUpperCase();
  const fresh = await quoteFreshness(instrument);
  if (!fresh.ok) return { status: 'insufficient-data', error: `no live quote for ${instrument}: ${fresh.error}`, guardianBlocked: true, note: 'never trade on stale/missing data — the order was NOT submitted' };

  // M5.1: all mutations go through the per-account mutex (single writer); the guardian
  // receives the actual account state and computes risk itself (docs/ACCOUNTING.md §10).
  return portfolio.withAccount(accountId, { strategyId: b.strategyId || 'manual' }, async state => {
    const eqObj = portfolio.equity(state);
    const equity = eqObj.value;
    const riskPct = b.riskPct ?? portfolio.ACCOUNT_DEFAULTS.riskPerTradePct;
    const stop = Number(b.stop), target = Number(b.target);
    if (!(stop > 0) || !(target > 0)) return { status: 'bad-request', error: 'stop AND target required — no entry without a defined exit plan' };
    // size by risk, then cap units to available buying power (no leverage model)
    const buyingPower = Math.max(state.cash, 0) - state.pendingOrders.filter(o => (o.status || 'pending') === 'pending').reduce((s, o) => s + o.entryRef * o.units, 0);
    const conv = portfolio.quotePerAccountCcy(instrument, fresh.price) ?? 1;   // USD quotes: 1; JPY pairs convert at fill/exit
    let size = portfolio.sizePosition({ equity, riskPct, entry: fresh.price, stop, instrument });
    if (!size.ok) return { status: 'bad-request', error: size.error };
    if (size.units * fresh.price > buyingPower) {
      const cappedUnits = Math.floor(buyingPower / fresh.price);
      if (cappedUnits <= 0) return { status: 'rejected', error: `order cannot fit buying power ${buyingPower.toFixed(2)} (pending committed capital included) — no leverage model`, note: 'capital-constrained refusal, not a risk-limit change' };
      size = { ...size, units: cappedUnits, riskAmount: +(cappedUnits * Math.abs(fresh.price - stop) * (conv || 1)).toFixed(2), capped: true };
    }

    const review = paperGuardian.review({
      side: b.side === 'short' ? 'short' : 'long', instrument, units: size.units, entry: fresh.price, stop, target,
      equity, openPositions: state.positions, pendingOrders: state.pendingOrders,
      dailyLoss: state.dailyLoss, quoteAgeMinutes: fresh.ageMinutes, dataMismatch: false,
      buyingPower, conversionFactor: conv,
      emergencyPause: state.emergencyPause, circuitBreaker: state.circuitBreaker,
    });
    if (review.vetoed) {
      return { status: 'rejected', guardian: review, note: 'Paper Risk Guardian veto — FINAL (the explanation layer cannot override); nothing was submitted' };
    }
    const order = portfolio.submitOrder(state, {
      instrument, side: b.side === 'short' ? 'short' : 'long', units: size.units,
      entryRef: fresh.price, stop, target, plannedRiskMoney: size.riskAmount, plannedRiskPct: review.computedRisk.actualRiskPct, scenario: b.scenario,
    });
    if (!order.ok) return { status: 'rejected', error: order.error, note: 'portfolio-level validation refused the order' };
    return { status: 'submitted', order: order.order, sizing: { units: size.units, riskAmount: size.riskAmount, stopDistance: size.stopDistance, capped: !!size.capped }, guardian: review, note: 'SIMULATED pending order — fills only at the next eligible candle open after the decision, with fill-time revalidation; costs are assumed scenarios, not executable prices' };
  });
}

/** POST /api/m5/fill — process pending orders + check open positions on live candles (§4). */
async function handleM5Fill(body) {
  const accountId = (body || {}).accountId;
  if (!accountId) return { status: 'bad-request', error: 'accountId required' };
  try {
    const { getMarketData } = require('./lib/market');
    const { state } = portfolio.load(accountId);
    // M5.1: candles fetched PER INSTRUMENT (a GBPUSD order is never executed on EURUSD data)
    const instruments = [...new Set([
      ...state.pendingOrders.filter(o => (o.status || 'pending') === 'pending').map(o => o.instrument),
      ...state.positions.map(p => p.instrument),
    ])];
    const candlesByInstrument = {};
    for (const inst of instruments) {
      const m = await getMarketData(inst, { timeframes: ['1h'] });
      const c = m.timeframes['1h'];
      if (c && c.status === 'ok' && c.candles?.length) candlesByInstrument[inst] = c.candles;
      // missing data for an instrument simply leaves its orders pending (never fabricated)
    }
    const result = await portfolio.withAccount(accountId, { strategyId: state.strategyId }, async st => {
      const fills = portfolio.fillOrders(st, candlesByInstrument, {
        guardian: (d) => paperGuardian.reviewFill({
          side: d.side, instrument: d.instrument, units: d.units, entry: d.entry, stop: d.stop, target: d.target,
          equity: d.equity, openPositions: d.openPositions, pendingOrders: d.pendingOrders,
          dailyLoss: d.dailyLoss, quoteAgeMinutes: 1, buyingPower: Math.max(st.cash, 0),
          emergencyPause: st.emergencyPause, circuitBreaker: st.circuitBreaker, now: d.nowMs,
        }),
      });
      const closes = portfolio.checkPositions(st, candlesByInstrument);
      const eq = portfolio.equity(st, portfolio.marksFromCandles(candlesByInstrument));
      return { fills, closes, eq };
    });
    return {
      status: 'ok',
      fills: result.fills, closes: result.closes, equity: result.eq.value, equityValuation: result.eq.valuation, unmarked: result.eq.unmarked,
      instrumentsProcessed: Object.keys(candlesByInstrument),
      note: 'per-instrument candles only; fills revalidated at the fill price (gap risk -> rejection); ambiguous stop/target candles resolve conservatively to the stop',
    };
  } catch (e) { return { status: 'error', error: e.message }; }
}

/** GET /api/m5/portfolios?ids=a,b — portfolio states + performance (simulated trades only).
 * M5.1: equity is an OBJECT { value, valuation, unmarked } — a partial valuation (missing
 * marks) is displayed as such, never as a falsely precise number. Daily loss, drawdown
 * and committed risk come from the persisted M5.1 bookkeeping. */
async function handleM5Portfolios(idsParam) {
  const ids = String(idsParam || '').split(',').map(s => s.trim()).filter(Boolean);
  const list = ids.length ? ids : ['m2-engine-v1', 'momentum-v1', 'ma-cross-v1', 'majority-v1', 'manual-demo'];
  const out = {};
  for (const id of list) {
    const { state, recovered } = portfolio.load(id, { strategyId: id });
    const eq = portfolio.equity(state);          // no live marks -> 'partial' if positions open
    const committedRisk = state.positions.reduce((s, p) => s + (p.plannedRiskMoney || 0), 0)
      + state.pendingOrders.filter(o => (o.status || 'pending') === 'pending').reduce((s, o) => s + (o.plannedRiskMoney || 0), 0);
    out[id] = {
      accountId: state.accountId, startingCapital: state.startingCapital,
      cash: state.cash, equity: eq.value, equityValuation: eq.valuation, unmarkedPositions: eq.unmarked,
      openPositions: state.positions.length, pendingOrders: state.pendingOrders.filter(o => o.status === 'pending').length,
      committedRiskMoney: +committedRisk.toFixed(2),
      dailyLoss: portfolio.dailyLossSummary(state),
      drawdown: portfolio.drawdown(state),
      performance: portfolio.performance(state),
      circuitBreaker: state.circuitBreaker.triggered, emergencyPause: state.emergencyPause.active,
      recoveryNote: state.recoveryNote || null, ...(recovered ? { recovered: true } : {}),
    };
  }
  return { status: 'ok', portfolios: out, costModel: portfolio.COST_MODEL, note: 'SIMULATED accounts only — no broker orders, no real money, no credentials; strategies run in separate portfolios for fair comparison' };
}

/** POST /api/m5/reset — new account id, old history preserved (§3). */
async function handleM5Reset(body) {
  const b = body || {};
  const oldId = b.accountId;
  if (!oldId) return { status: 'bad-request', error: 'accountId required' };
  const { state: old } = portfolio.load(oldId);
  const fresh = portfolio.resetAccount(old, { startingCapital: b.startingCapital, strategyId: b.strategyId });
  return { status: 'ok', newAccountId: fresh.accountId, resetFrom: fresh.resetFrom, note: 'old account file untouched — history preserved' };
}

/** POST /api/m5/pause — set/clear the emergency pause (persisted; restart keeps it). */
async function handleM5Pause(body) {
  const b = body || {};
  const accountId = b.accountId;
  if (!accountId) return { status: 'bad-request', error: 'accountId required' };
  return portfolio.withAccount(accountId, {}, async st => {
    const before = st.emergencyPause.active;
    const p = portfolio.setPause(st, { active: !!b.active, reason: b.reason || (b.active ? 'manual emergency pause' : null) });
    return { status: 'ok', accountId, emergencyPause: p, changed: before !== p.active,
      note: 'pause state is persisted — a restart does NOT clear it (risk restrictions survive restarts)' };
  });
}

/** GET /api/m5/events?accountId=X&limit=50 — structured decision/fill/reject event log (no secrets). */
function handleM5Events(query) {
  const params = new URLSearchParams(query || '');
  const accountId = params.get('accountId');
  const limit = Math.min(Number(params.get('limit')) || 50, 500);
  if (!accountId) return { status: 'bad-request', error: 'accountId required' };
  const fsx = require('fs');
  const f = path.join(__dirname, 'data', 'portfolios', '_events', `${accountId}.jsonl`);
  if (!fsx.existsSync(f)) return { status: 'ok', accountId, events: [], note: 'no events recorded yet' };
  const events = fsx.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).slice(-limit);
  return { status: 'ok', accountId, events: events.reverse(), note: 'append-only structured event log: order decisions, fills, rejections, closures, breaker and pause events' };
}

/** GET /api/m5/perf — the M5 dashboard aggregate (§8): separated classes, NO VALIDATED EDGE shown until criteria met. */
async function handleM5Perf() {
  const fwd = forwardEngine.summarize();
  const portfolios = (await handleM5Portfolios()).portfolios;
  return {
    status: 'ok',
    m4Verdict: 'NO VALIDATED EDGE (M4, frozen: no candidate passed the predeclared gates; nothing here overrides it)',
    forwardObservations: { total: fwd.total, pending: fwd.pending, resolved: fwd.resolved, directional: fwd.directional, byStrategy: fwd.byStrategy, waitFrequency: fwd.total ? +(fwd.waitCount / fwd.total).toFixed(4) : null },
    simulatedTrades: portfolios,
    separation: {
      historicalBacktests: 'docs/M4_REPORT.md + /api/quality/lab (M3/M4 lab) — separate class, never merged here',
      forwardObservations: '/api/m5/forward — this class only',
      simulatedTrades: '/api/m5/portfolios — this class only',
      syntheticTests: 'command-deck synthetic environment — separate class, never merged here',
      note: 'the four classes are NEVER combined into a single accuracy figure',
    },
    probabilityDisplay: 'disabled — M3 calibration gate unmet; percentages are not shown (directive §9)',
    acceptanceCriteriaPending: 'M5 forward acceptance criteria (predeclared): >= 40 committed forward observations per strategy with >= 20 non-neutral outcomes, net>0 under pessimistic costs, stability across thirds — until then NO VALIDATED EDGE is the standing verdict',
  };
}

// ============================================================ M6: market intelligence

/**
 * POST /api/m6/intelligence — the M6 market-intelligence pipeline (§4):
 * real completed candles multi-TF -> deterministic structure/trend/volatility rules ->
 * session/weekend awareness -> real news with timestamps -> structured decision
 * (BUY/SELL/WAIT/INSUFFICIENT DATA) with evidence, contradictions, freshness,
 * pre-registered invalidation and risk context. The decision is recorded as a
 * pre-registered forward observation BEFORE any outcome is known (m6-intel-v1).
 */
async function handleM6Intelligence(body) {
  const b = body || {};
  const instrument = String(b.instrument || 'EURUSD');
  const horizon = ['scalping', 'intraday', 'swing'].includes(b.horizon) ? b.horizon : 'intraday';
  const record = b.record === false ? false : true;   // default: record (forward observation)
  const { analyze } = require('./lib/market-intelligence');
  const out = await analyze({ instrument, horizon, record });
  out.paperOnly = 'execution stays paper-only — no live-money order routing exists in this system';
  return out;
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' }); res.end(); return; }
  const url = req.url.split('?')[0];

  if (req.method === 'GET' && url === '/api/health') {
    const sdkPath = process.env.ZAI_SDK_PATH || '/home/z/.bun/install/global/node_modules/z-ai-web-dev-sdk/dist/index.js';
    return json(res, 200, {
      status: 'ok', milestone: 'M5',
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

  // ---------------- M5: forward intelligence + demo portfolio ----------------
  if (req.method === 'POST' && url === '/api/m5/observe') {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch { /* empty body allowed */ }
    try { return json(res, 200, await handleM5Observe(body)); }
    catch (e) { return json(res, 500, { status: 'error', error: e.message }); }
  }
  if (req.method === 'GET' && url === '/api/m5/forward') {
    try { return json(res, 200, await handleM5Forward()); }
    catch (e) { return json(res, 500, { status: 'error', error: e.message }); }
  }
  if (req.method === 'POST' && url === '/api/m5/forward/evaluate') {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch { /* empty body allowed */ }
    try { return json(res, 200, await handleM5ForwardEvaluate(body)); }
    catch (e) { return json(res, 500, { status: 'error', error: e.message }); }
  }
  if (req.method === 'POST' && url === '/api/m5/order') {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { status: 'bad-request', error: 'unreadable JSON body' }); }
    try { return json(res, 200, await handleM5Order(body)); }
    catch (e) { return json(res, 500, { status: 'error', error: e.message }); }  }
  if (req.method === 'POST' && url === '/api/m5/fill') {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch { /* empty body allowed */ }
    try { return json(res, 200, await handleM5Fill(body)); }
    catch (e) { return json(res, 500, { status: 'error', error: e.message }); }
  }
  if (req.method === 'GET' && url === '/api/m5/portfolios') {
    try { return json(res, 200, await handleM5Portfolios((req.url.split('?')[1] || '').replace(/^[^=]*=/, ''))); }
    catch (e) { return json(res, 500, { status: 'error', error: e.message }); }
  }
  if (req.method === 'POST' && url === '/api/m5/pause') {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { status: 'bad-request', error: 'unreadable JSON body' }); }
    try { return json(res, 200, await handleM5Pause(body)); }
    catch (e) { return json(res, 500, { status: 'error', error: e.message }); }
  }
  if (req.method === 'GET' && url === '/api/m5/events') {
    try { return json(res, 200, handleM5Events(req.url.split('?')[1] || '')); }
    catch (e) { return json(res, 500, { status: 'error', error: e.message }); }
  }
  if (req.method === 'POST' && url === '/api/m5/reset') {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { status: 'bad-request', error: 'unreadable JSON body' }); }
    try { return json(res, 200, await handleM5Reset(body)); }
    catch (e) { return json(res, 500, { status: 'error', error: e.message }); }
  }
  if (req.method === 'GET' && url === '/api/m5/perf') {
    try { return json(res, 200, await handleM5Perf()); }
    catch (e) { return json(res, 500, { status: 'error', error: e.message }); }
  }

  // ---------------- M6: market intelligence ----------------
  if (req.method === 'POST' && url === '/api/m6/intelligence') {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch { /* empty body allowed — defaults */ }
    try { return json(res, 200, await handleM6Intelligence(body)); }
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
