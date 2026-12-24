# M1 Handoff Report — Screenshot Analysis Pipeline (Phase 2)

Milestone M1 of the Phase 2 directive: screenshot intake → structured vision extraction → user confirmation → real market context → honest scenario analysis. Branch: `phase2-m1` → merged to `main`.

## Changed files

**Added**
- `server.js` — node:http backend (zero runtime deps; serves the frontend + `/api/health`, `/api/extract`, `/api/analyze`)
- `providers/vision-zai.js` — real vision provider (z-ai-web-dev-sdk `createVision`, base64 in, strict JSON extraction prompt; unavailable → explicit state, never a mock)
- `providers/market-frankfurter.js` — ECB daily FX (latest + 90-day series + deterministic features; labelled fallback to exchangerate-api open endpoint)
- `providers/news-gdelt.js` — GDELT DOC 2.0 with 5s rate spacing, retry/backoff, 10-min cache; articles carry URL/publisher/publication+retrieval times
- `lib/schema.js` — extraction schema validation (unknown handling, confidence clamps, observation evidence requirements, pair normalization)
- `lib/scenarios.js` — scenario engine (bullish/bearish/neutral with evidence for/against, conditions, invalidation; WAIT/INSUFFICIENT DATA first-class; screenshot-vs-feed comparison with staleness flags)
- `js/m1.js` + M1 view in `index.html` + `css/hud.css` (M1 section) — upload/paste/drag&drop → extract → confirm/correct → analysis; lineage panel; records in localStorage with deletion
- `tests/m1.test.js` — 19 automated tests
- `docs/M1_PLAN.md`, `docs/M1_REPORT.md` (this file)

**Changed (honesty fixes per §1 of the directive)**
- `index.html` — `FEED LIVE` → `SYNTHETIC FEED`; nav relabels decks as SYNTHETIC and M1 as REAL DATA
- `js/main.js` — boot log and spoken line now state synthetic test mode
- `js/jarvis.js` — status/greeting/identity replies state synthetic data, point to the M1 tab for real-data analysis
- `README.md` — synthetic-mode disclaimer (results are test numbers, not performance), walk-forward caveats (fixed scores, no periodic retraining; `pUp` uncalibrated), M1 section with run instructions

## Verification performed (commands + results)

- `node tests/m1.test.js` → **19 passed, 0 failed** (schema unknown-handling, no-invented-values, WAIT/INSUFFICIENT gates, price conflict/staleness flags, unavailable-provider behaviour, horizon definitions)
- `node scripts/test-engine.js` → all pass (synthetic engine untouched: accounting invariant 0.000000, kill-switch veto, determinism REPRODUCIBLE)
- Live backend roundtrips:
  - real screenshot → `/api/extract` → structured JSON: instrument `AAPL` (95%), latestPrice `183.94` (90%), timeframe `unknown` — unknowns preserved, not invented
  - `/api/analyze` with corrected instrument EURUSD → real ECB rate 1.0678 (as-of 2026-12-23), 64-observation series, deterministic features, 3 scenarios, screenshot-vs-feed conflict flagged (equity price vs FX rate), verdict BEARISH — uncalibrated lean
- Browser tests: desktop 1440px + mobile 375px (no horizontal overflow); blurry/noise image → `quality: unreadable`, instrument `unknown`, observations describe the noise honestly; backend down (static server) → explicit "Backend unavailable" state, no fabricated analysis; JARVIS replies carry the synthetic-data label; M1 records persist locally and deletion works

## Required keys / configuration

| Provider | Key needed | Config |
| --- | --- | --- |
| Vision (z-ai SDK) | none in sandbox (provisioned) | `ZAI_SDK_PATH` env override; default `/home/z/.bun/install/global/node_modules/z-ai-web-dev-sdk/dist/index.js`. Missing → vision endpoint returns `unavailable` with the exact message; the UI shows it instead of fake analysis |
| Frankfurter / exchangerate-api / GDELT | none | — |
| Backend port | — | `PORT` env, default 8824 |

## Costs / limits

- Vision: per-request multimodal model calls (sandbox-provisioned; production usage needs a real account/keys server-side)
- Frankfurter: free, unlimited in practice; ECB daily fixings only — no intraday, no bid/ask, no volume
- GDELT: free but strictly rate-limited (1 request/5s; observed 429 and network blocks in this sandbox) → provider degrades to a labelled `unavailable` state with cache/retry; analysis proceeds WITHOUT news and says so
- Image upload limit: 8 MB, PNG/JPEG/WebP/GIF/BMP

## Known limitations (labelled in the UI, not hidden)

1. FX only in M1 (directive: one asset class first). Equities/screenshots of other classes are analysed by vision but there is no feed for them — the EURUSD confirmation flow demonstrates the pipeline.
2. Daily ECB data cannot evaluate scalping/intraday horizons — the horizon selector and analysis state this explicitly.
3. Scenario direction is an uncalibrated baseline score, not a probability. No percentages are shown. Calibration is M2 after out-of-sample validation.
4. Vision can misread symbols/prices — hence mandatory user confirmation, unknown fields, and price-vs-feed conflict checks.
5. News is an index, not verified analysis; non-causal by assumption.

## How to run

```bash
node server.js                # http://localhost:8824 — full app incl. M1 real-data tab
# static-only (no backend): open index.html directly — synthetic tabs work, M1 tab shows explicit offline state
node tests/m1.test.js         # M1 test suite
node scripts/test-engine.js   # synthetic engine tests
```

## Not done (per directive §11 — later milestones)

M2 probabilistic forecasting/calibration/outcome tracking, M3 paper broker integration and execution, M4 sustained forward testing and packaging. No live trading anywhere; no broker credentials; no order routing from analysis.
