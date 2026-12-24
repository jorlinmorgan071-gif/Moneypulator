/**
 * Vision provider — z-ai-web-dev-sdk (server-side only).
 * Real multimodal call with a strict extraction prompt; JSON parsed and schema-validated.
 * If the SDK or credentials are unavailable, returns an explicit unavailable state — never a mock.
 */
'use strict';
const fs = require('fs');
const { validateExtraction } = require('../lib/schema');

const SDK_PATH = process.env.ZAI_SDK_PATH || '/home/z/.bun/install/global/node_modules/z-ai-web-dev-sdk/dist/index.js';

const PROMPT = `You are a precise chart-reading assistant for a trading research tool.
Analyze this chart screenshot and return STRICT JSON only (no markdown, no commentary) with this shape:
{
  "instrument": "symbol as printed, e.g. EUR/USD or EURUSD — or null if unreadable",
  "platform": "broker/exchange name if visible (e.g. FxPro, TradingView, MetaTrader, OANDA) — or null",
  "timeframe": "visible timeframe (M5, H1, D1...) — or null",
  "chartTime": "date/time shown in the chart — or null",
  "latestPrice": "last visible price as a number — or null if not clearly legible",
  "candleType": "candles|line|bars|area — or null",
  "latestCandleForming": true if the rightmost candle looks still forming (no closing level visible) — false otherwise — or null if not identifiable",
  "indicators": ["visible indicator names, e.g. RSI, MA(20) — empty if none legible"],
  "trend": "up|down|range|null per visible structure",
  "levels": [{"type": "support|resistance|trendline", "value": number-or-null, "note": "short description"}],
  "annotations": ["visible drawn annotations, empty if none"],
  "quality": "good|blurry|cropped|unreadable",
  "observations": [
    {"claim": "one visible fact or pattern", "evidence": "where/how it is visible", "kind": "fact|hypothesis", "confidence": 0.0-1.0}
  ],
  "confidence": {"instrument": 0-1, "timeframe": 0-1, "latestPrice": 0-1, "trend": 0-1}
}
Rules:
- Mark anything not clearly legible as null — do NOT guess values.
- Patterns (double top, flag, breakout, order block, liquidity sweep...) must be kind "hypothesis", never "fact".
- Do not infer order flow, hidden liquidity, news, or off-screen history.
- "levels" only where visibly drawn or clearly repeated touches.
- "platform": read the broker/exchange branding if legible (FxPro, TradingView, MetaTrader 4/5, etc.).
Return only the JSON object.`;

function extractJSON(text) {
  if (!text) return null;
  let t = text.trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) t = fence[1].trim();
  const s = t.indexOf('{'), e = t.lastIndexOf('}');
  if (s === -1 || e === -1) return null;
  try { return JSON.parse(t.slice(s, e + 1)); } catch { return null; }
}

async function analyzeChart(base64Png) {
  // Provider availability gate — explicit config errors per directive.
  let ZAI;
  try {
    if (!fs.existsSync(SDK_PATH)) throw new Error(`SDK not found at ${SDK_PATH} (set ZAI_SDK_PATH)`);
    ZAI = require(SDK_PATH).default;
  } catch (e) {
    return { status: 'unavailable', provider: 'z-ai-vision', error: `vision provider unavailable: ${e.message}`, extraction: null };
  }

  try {
    const zai = await ZAI.create();
    const r = await zai.chat.completions.createVision({
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: PROMPT },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${base64Png}` } },
        ],
      }],
      thinking: { type: 'disabled' },
    });
    const text = r.choices?.[0]?.message?.content || '';
    const parsed = extractJSON(text);
    if (!parsed) {
      return { status: 'unparseable', provider: 'z-ai-vision', error: 'vision response was not valid JSON', raw: text.slice(0, 400), extraction: null };
    }
    const v = validateExtraction(parsed);
    return {
      status: v.ok ? 'ok' : 'degraded',
      provider: 'z-ai-vision',
      model: 'createVision (thinking disabled)',
      retrievedAt: new Date().toISOString(),
      extraction: v.value,
      warnings: v.value.warnings,
    };
  } catch (e) {
    return { status: 'error', provider: 'z-ai-vision', error: `vision request failed: ${e.message}`, extraction: null };
  }
}

module.exports = { analyzeChart };
