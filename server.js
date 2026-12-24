/**
 * MONEYPULATOR M1 backend — node:http server, zero runtime npm deps.
 * Endpoints:
 *   GET  /api/health          -> provider availability states
 *   POST /api/extract         -> {imageBase64} -> structured vision extraction (schema-validated)
 *   POST /api/analyze         -> full pipeline: market + news + scenarios
 *   POST /api/analyze-record  -> persist analysis record (echoed for localStorage on client)
 * Serves the static frontend (index.html, css/, js/, libs/, assets/) so one process runs the app.
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const { analyzeChart } = require('./providers/vision-zai');
const frankfurter = require('./providers/market-frankfurter');
const { pairNews } = require('./providers/news-gdelt');
const { buildScenarios, compareScreenshotVsFeed, HORIZON_DEF } = require('./lib/scenarios');
const { normalizePair } = require('./lib/schema');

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

async function handleAnalyze(body) {
  const { imageBase64, confirmed, intent } = body || {};
  if (!imageBase64 || typeof imageBase64 !== 'string') return { status: 'bad-request', error: 'imageBase64 required' };
  const conf = confirmed || {};
  const horizon = conf.horizon && HORIZON_DEF[conf.horizon] ? conf.horizon : 'swing';
  const instrumentRaw = conf.instrument || 'EURUSD';
  const pair = normalizePair(instrumentRaw);

  // 1) vision extraction
  const vision = await analyzeChart(imageBase64);
  if (vision.status === 'unavailable' || vision.status === 'error') {
    return { status: 'vision-unavailable', vision, instrument: pair, horizon, note: 'Analysis stopped: vision provider unavailable. No fake extraction is produced.' };
  }
  const extraction = vision.extraction;

  // 2) market context (fall back to extraction instrument if user didn't confirm one)
  let market = null, lineageMarket = null, features = null;
  if (pair) {
    const [latest, seriesRes] = await Promise.all([
      frankfurter.latestRate(pair.from, pair.to),
      frankfurter.rateSeries(pair.from, pair.to, 90),
    ]);
    market = { rate: latest.rate, asOf: latest.asOf };
    lineageMarket = { latest: latest.lineage, series: seriesRes.lineage };
    features = frankfurter.computeFeatures(seriesRes.series);
    if (!features) lineageMarket.series.status = 'unavailable', lineageMarket.series.error = 'insufficient observations for features';
  }

  // 3) news (non-blocking failure)
  const news = pair ? await pairNews(pair.from, pair.to) : { lineage: null, articles: [] };

  // 4) screenshot-vs-feed comparison + scenarios
  const checks = compareScreenshotVsFeed(extraction, market);
  const scenarios = buildScenarios({ features, extraction, marketLineage: lineageMarket, asOf: market?.asOf });

  return {
    status: 'ok',
    asOf: new Date().toISOString(),
    request: { instrument: instrumentRaw, horizon, intent: intent || 'general', userConfirmed: !!conf.instrument },
    pair: pair ? pair.pair : null,
    vision,
    extraction,
    market: { rate: market?.rate ?? null, asOf: market?.asOf ?? null, lineage: lineageMarket, features },
    news,
    checks,
    scenarios,
    horizonDef: HORIZON_DEF[horizon],
    records: {
      note: 'client persists this record locally; outcome evaluation is M2',
      fields: { request: conf, pair: pair?.pair || null, horizon, visionModel: vision.model || 'z-ai createVision' },
    },
  };
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' }); res.end(); return; }
  const url = req.url.split('?')[0];

  if (req.method === 'GET' && url === '/api/health') {
    const sdkPath = process.env.ZAI_SDK_PATH || '/home/z/.bun/install/global/node_modules/z-ai-web-dev-sdk/dist/index.js';
    return json(res, 200, {
      status: 'ok',
      providers: {
        vision: { name: 'z-ai-web-dev-sdk (createVision)', available: fs.existsSync(sdkPath), sdkPath },
        market: { name: 'frankfurter (ECB daily FX)', available: true, needsKey: false },
        news: { name: 'GDELT DOC 2.0', available: true, needsKey: false },
      },
      limits: { maxImageBody: '12MB total request', marketData: 'daily ECB fixings only', news: 'English global index, ~15min updates' },
    });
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

  serveStatic(req, res);
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`MONEYPULATOR M1 backend on http://localhost:${PORT} (health: /api/health)`));
}
module.exports = { server, handleExtract, handleAnalyze };
