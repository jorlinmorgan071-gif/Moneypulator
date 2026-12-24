# M1 Implementation Plan — Phase 2 (branch `phase2-m1`)

Directive: MONEYPULATOR Phase 2 — Multimodal Market Intelligence, §9 milestone M1 only.
Scope: screenshot intake → structured vision extraction → user confirmation → real market context → scenario analysis with honest uncertainty. No execution, no M2+ features.

## Verified provider decisions (sandbox-checked before this plan)

| Concern | Choice | Why | Verified |
| --- | --- | --- | --- |
| Vision | z-ai-web-dev-sdk (`createVision`), server-side only, base64 images | already provisioned in sandbox; directive: real vision service, keys server-side | local PNG via base64 → correct chart read (symbol, price range) |
| Market data | Frankfurter API (ECB FX, no key, daily rates) | forex per FxPro workflow; no key needed = no credential risk; limitations labelled (daily, no bid/ask, no OHLCV candles) | 200 OK, latest + time series |
| News | GDELT DOC API (no key) | free, structured articles with URLs and timestamps; labelled as index not analysis | 200 OK, articles with seendate/URL |
| Asset class | forex pairs (EUR/USD first) | per directive §4 FxPro workflow | — |

Known limits to label in UI: Frankfurter = daily ECB fixings (not tick data, no bid/ask); GDELT = English-language global news index, 15-min granularity; vision model = capable but can misread — hence confirmation step and `unknown` fields.

## New architecture (backend required — directive §3/§6)

```
browser (index.html, PWA-style, no build step)
  └── POST /api/analyze  {imageBase64, confirmed:{instrument,timeframe,asOf,horizon}}
        ├── providers/vision-zai.js   → structured extraction (schema-validated, unknowns allowed)
        ├── providers/market-frankfurter.js → latest + 90d series (source, timestamps, delay)
        ├── providers/news-gdelt.js    → related articles (URL, publisher, times)
        ├── lib/schema.js              → extraction schema validation (assert no invented values)
        └── lib/scenarios.js           → bullish/bearish/neutral from REAL numeric series + vision observations
             (qualitative only: no invented percentages — calibration is M2)
```

- Server: `server.js` (node:http, zero npm deps at runtime; SDK loaded from sandbox global path via env `ZAI_SDK_PATH` fallback).
- Config errors explicit: `PORT`, `ZAI_SDK_PATH`; if SDK missing → vision endpoint returns `provider: unavailable` with message, frontend shows unavailable state — never fake analysis.
- All provider responses carry `{source, retrievedAt, asOf, delayLabel, status}` lineage objects.

## Files to add/change

**Add:** `server.js`, `providers/vision-zai.js`, `providers/market-frankfurter.js`, `providers/news-gdelt.js`, `lib/schema.js`, `lib/scenarios.js`, `js/m1.js` (frontend module), `tests/m1.test.js`, `docs/M1_PLAN.md` (this file), `docs/M1_REPORT.md` (handoff report at the end).

**Change (honesty fixes per §1):** `index.html` (new "M1 ANALYSIS" view + FEED LIVE→SYNTHETIC label), `js/jarvis.js` (synthetic-labelling phrases), `README.md` (synthetic-results disclaimer), `css/hud.css` (restrained analysis cards, mobile).

## Frontend flow (directive §2 exactly)

1. Upload / paste / drag&drop image → preview + replace/remove; format+size validation (PNG/JPG/WebP ≤8MB).
2. Extraction call → show extracted fields with confidence; `unknown` clearly marked; user can correct instrument / timeframe / chart time / horizon (scalping|intraday|swing|custom) + general-vs-specific intent.
3. Confirmation → analysis: lineage panel (feed status per source), price comparison screenshot-vs-feed with staleness flag, structured scenarios (bullish/bearish/neutral or WAIT/INSUFFICIENT) with evidence for/against, conditions, invalidation, horizon.
4. Analysis record stored in localStorage (id, inputs, sources, model versions, timestamp) — for later outcome evaluation (M2); deletion control included.

## Non-goals (M1)

- No calibrated probabilities (scores labelled uncalibrated; no % invented).
- No paper-trade execution from analysis (M3), no multi-timeframe, no outcome scoring (M2).
- Existing synthetic mode untouched and explicitly relabelled.

## Acceptance mapping (§10 → tests)

| Criterion | Test |
| --- | --- |
| Real vision roundtrip, no mocks | integration test hits live SDK; failure → unavailable state test |
| Correctable fields + horizon | browser test |
| Traceable sources + unavailable labels | lineage objects asserted in unit tests |
| Evidence both sides + no invented numbers | scenario builder unit tests |
| Phone + desktop widths | 375px + 1440px browser checks |
| Synthetic tests still pass | `node scripts/test-engine.js` |
| Provider failure tests | mocked-fetch unit tests (rate limit, outage, malformed) |
