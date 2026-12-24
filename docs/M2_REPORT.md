# M2 Handoff Report — Market Intelligence Engine & Evidence-Based Trade Proposals

Milestone M2 of the Phase 2 directive. Branch: `phase2-m2` (created from `main` @ M1 completion), merged to `main` after all suites passed. This report covers: §2 validation repair, §3 provider selection, §4 multitimeframe analysis, §5 screenshot intelligence, §6 intent conversation, §7 news/economic context, §8 engine modules, §9 proposals, §10 ledger, §11 mobile/desktop, §13 acceptance mapping, §14 deliverables.

---

## 1. Validation foundation repair (§2)

**The bug.** `tests/m1.test.js` wrapped each test body in a *synchronous* `try/catch`. Any test declared `async` returned a pending promise the runner never awaited: a rejection was reported as "ok" or crashed later as an unhandled rejection. M1's last test (vision provider, `async`) never actually ran its assertions; the suite's "19 passed" included it as a false positive. The exit code also didn't reliably reflect failures.

**The fix.** Tests are now registered into a queue and executed sequentially with `await fn()`; rejected promises and failed assertions increment `failed`; the process exits nonzero when any test fails. Two permanent self-checks were added (an async test that sleeps, and a rejection-catching test).

**Verification performed (command + output):**
- Deliberately failing async test added → `FAIL DELIBERATE FAILING ASYNC TEST` / `=== RESULT: 23 passed, 1 failed ===` / **exit code 1**.
- Deliberate failure removed → `=== RESULT: 23 passed, 0 failed ===` / **exit code 0**.
- The same property is re-proven permanently in `tests/m2.test.js` ("a rejecting async test in a separate process causes FAIL + exit code 1"), which spawns a child process with a failing async fixture and asserts exit code 1.

**Audit fix (§2 second bullet).** Screenshot-versus-feed comparison now verifies **instrument identity, currency and price type BEFORE any numeric comparison** (`lib/scenarios.js`). An AAPL screenshot is now classified as an equity; when the feed instrument is EUR/USD, the comparison refuses numerics (`status: not-comparable`) instead of computing a misleading "price conflict". Same-class-different-instrument (GBPUSD chart vs EURUSD feed) is also refused. Two M1 tests were updated to the corrected semantics (documented here as an audit-driven change, not a silent rewrite).

---

## 2. Provider selection and justification (§3)

Selection was made from an **actual probe run from this deployment** (2026-12-24), not from marketing pages.

| Provider | Probe result from this deployment | Keyless? | Timeframes | Cost / limits | Verdict |
| --- | --- | --- | --- | --- | --- |
| **Yahoo chart v8** (query1.finance.yahoo.com) | **Works.** EURUSD=X 1h/5m/1d candles verified live; AAPL 1d with `instrumentType EQUITY`, exchange, timezone, quote, previousClose | yes | native 1m,2m,5m,15m,30m,60m,1d,1wk; **no native 4h** (we aggregate 60m→4h, labelled) | free; **unofficial endpoint** — no SLA, delay unverified, can be throttled | **PRIMARY** |
| Twelve Data | 404 without a valid API key; demo path not usable | no | (documented: 1min…1month incl. 4h; not probe-verified) | free tier documented ~800 credits/day | rejected for sandbox use — requires credentials |
| Alpha Vantage | demo key returns IBM only; full use requires a personal key | no | equity intraday 1–60min + daily; FX daily; FX intraday is premium | free tier documented 25 req/day (5/min) | **OPTIONAL FALLBACK** (env `ALPHAVANTAGE_API_KEY`); honest unavailable state when unset |
| Finnhub | `"Please use an API key."` | no | quote-oriented on free tier | free tier limited | rejected as market provider; used only as *optional calendar* source env |
| Frankfurter | works (301→200 with redirect follow) | yes | daily ECB FX fixings only | free, unlimited in practice | **kept as DAILY REFERENCE for FX only** (per directive: reference, never "live") |
| Stooq | connection timed out | — | — | — | unreachable from this deployment; rejected |
| GDELT DOC 2.0 | works, 5s rate spacing needed (observed 429s) | yes | n/a | free, strictly rate-limited | news index (from M1, upgraded in M2) |

**Why Yahoo-primary is the honest choice here:** it is the only provider that returns genuine multi-timeframe OHLCV candles + quotes without credentials from this deployment, which the directive's acceptance criteria demand ("at least one real instrument analyzed using actual historical market candles"). Its weaknesses are labelled everywhere in the product, never hidden: unofficial endpoint (no SLA), delay unverified, FX quotes indicative with no bid/ask/spread, no native 4h (locally aggregated and labelled as such).

**Provider-independent layer** (`lib/market.js`): the UI/backend never talk to a provider directly. `resolveInstrument` (class + symbol mapping) → `getMarketData` routes PRIMARY → optional fallback → explicit `unavailable`. Every timeframe result carries `dataClass` ∈ {live, delayed, reference, synthetic} with an honest qualifier (e.g. "live (unofficial endpoint — delay unverified; FX indicative spot)"), provider, retrieval timestamp, session status (derived, labelled "estimated, not exchange-confirmed"), volume where reported, and spread explicitly `null` ("never invented"). Missing candles are never fabricated; a failed timeframe is labelled and analysis proceeds with the timeframes that did return data.

---

## 3. What was built (files)

**New**
- `lib/symbols.js` — instrument classification (fx/metal/crypto/index/equity/unknown; 6-letter strings are FX **only when both halves are ISO currency codes**) + Yahoo symbol mapping.
- `lib/market.js` — provider-independent market-data layer (routing, classification, session, notes).
- `lib/ta.js` — technical analysis from actual candles: SMA/EMA(+slopes), RSI(14) Wilder, ATR(14) Wilder, realized vol, ROC momentum, k=2 fractal swings **with `confirmIndex` (when a swing became identifiable)**, HH/HL/LH/LL structure, S/R zones (0.25×ATR clustering with touch counts), breakout & failed-breakout detection, Kaufman ER trending/ranging, volume confirmation, distances to levels in % and ATR units. **No look-ahead: prefix-consistency is unit-tested.** Formulas documented in code.
- `lib/intent.js` — §6 intent conversation: asks only for missing fields (never re-asks), risk budget only when sizing is requested, horizon-support rules.
- `lib/context.js` — §7 market-context research: instrument-aware GDELT queries, **syndicated-headline dedupe** (exact + Jaccard≥0.8), explicit economic-calendar unavailability statement (keyless), untrusted-data rule.
- `lib/risk-guardian.js` — **independent, deterministic, veto-capable** Risk Guardian: G1 no-live-execution hard guard, G2 sufficient data, G3 horizon resolution, G4 reconciliation, G5 quote freshness vs horizon, G6 conflicting evidence, G7 entry-plan sanity, G8 risk budget, G9 session sanity.
- `lib/engine.js` — §8 orchestrator: modules A–F (technical, context, volatility, scenario, guardian, explanation), §9 proposal assembly (entry/stop/target only from data-supported zones + 1.0 ATR offset; R:R only when complete), M1-compatible response superset.
- `lib/explain.js` — §8 module F: deterministic template (ground truth) + ONE bounded LLM call (z-ai SDK; strict no-new-facts / untrusted-data / no-probability rules; falls back to deterministic on any failure).
- `lib/ledger.js` — §10 append-only JSONL ledger + look-ahead-free outcome evaluation (candles strictly after the analysis timestamp; unresolved recorded as unresolved).
- `providers/market-yahoo.js` — primary provider adapter (caching, politeness spacing, 4h aggregation, quote from meta, derived session, honest classification).
- `providers/market-alphavantage.js` — optional fallback (env key; FX intraday premium and 4h refused honestly).
- `js/m2.js` — M2 frontend (proposal card, MTF evidence table, guardian panel, news panel, server ledger panel + evaluate button, camera capture wiring).
- `tests/m2.test.js` — 53 deterministic tests (fixtures, no network).
- `tests/integration-m2.test.js` — 11 integration tests (live network + full real-screenshot pipeline; skips are labelled).
- `docs/M2_REPORT.md` (this file), `docs/ledger-demo-records.json` (two full saved decision records).

**Changed**
- `server.js` — `/api/analyze` now runs the full M2 pipeline (vision → intent gate → market MTF → technicals → context → reconciliation → scenarios → proposal → guardian → explanation → **ledger append**); new `GET /api/ledger`, `POST /api/ledger/evaluate`; `/api/health` reports all M2 provider states incl. honest fallback/calendar states; optional scheduled evaluation via `EVAL_INTERVAL_MIN` (≥5 min, default off).
- `lib/scenarios.js` — §2 audit fix (identity/currency/price-type gates before numerics).
- `lib/schema.js` — added `latestCandleForming` to the extraction schema.
- `providers/vision-zai.js` — M2 prompt: broker/exchange emphasis (FxPro/TradingView/MetaTrader), forming-candle field.
- `tests/m1.test.js` — runner repair + audit-corrected expectations (see §1).
- `index.html` — §6 confirm form (horizon, what-do-you-want, existing position, risk budget shown only when sizing), camera capture button, server decision-ledger panel, M2 labels/honesty notes.
- `js/m1.js` — new intent fields; `need-input` handling; delegation to the M2 renderer for M2 responses; camera hook.
- `js/main.js` — `MP.M2.init()` wiring.
- `css/hud.css` — restrained M2 styles (proposal card, MTF table, ledger).
- `.gitignore` — `data/` (runtime ledger is deployment-local, not source).
- `README.md` — M2 section.

**Untouched (M1 preserved):** `js/sim.js`, `js/quant.js`, `js/trade.js`, `js/lab.js`, `js/jarvis.js`, `js/voice.js`, `js/fx.js`, `scripts/test-engine.js` — synthetic engine, Risk Guardian (synthetic deck), JARVIS voice, all still operational (verified: `node scripts/test-engine.js` all pass; deck view exercised in-browser without console errors).

---

## 4. Environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `PORT` | no (default 8824) | backend port |
| `ZAI_SDK_PATH` | no (provisioned default) | z-ai SDK path (vision + explanation LLM) |
| `ALPHAVANTAGE_API_KEY` | no | optional market-data fallback; **server-side only, never in frontend** |
| `FINNHUB_API_KEY` | no | optional economic calendar source |
| `EVAL_INTERVAL_MIN` | no (off) | scheduled outcome evaluation (min 5 min) |
| `M2_DISABLE_LLM_EXPLAIN=1` | no | force deterministic explanation text |
| `M2_LEDGER_FILE` | no | ledger path override (used by tests) |

No API key is ever exposed to the frontend; all provider calls are server-side.

---

## 5. Test commands and results (run 2026-12-24)

```bash
node tests/m1.test.js             # 23 passed, 0 failed  (exit 0) — runner fixed + audit-corrected
node tests/m2.test.js              # 53 passed, 0 failed  (exit 0) — deterministic, no network
node tests/integration-m2.test.js # 11 passed, 0 failed, 0 skipped — NETWORK + full real pipeline
node scripts/test-engine.js        # all pass, determinism REPRODUCIBLE (synthetic engine untouched)
```

Deliberate-failure verification for §2: adding a failing `async` test produced `FAIL` + **exit 1**; after removal, **exit 0**. Which tests require what: `tests/m2.test.js` needs nothing (fixtures); `tests/integration-m2.test.js` needs network (Yahoo/Frankfurter/GDELT) and the z-ai SDK for the real-screenshot pipeline test (skips with an explicit label if absent); no test requires any API key.

---

## 6. Real screenshot-to-analysis demonstration (§14)

**Input:** `assets/m1-screenshot.png` — a real chart screenshot. Run through the UI (same result via `/api/analyze` and in the integration suite):

1. **Vision extraction** (real z-ai `createVision` call): instrument **EUR/USD · 90% confidence**, platform/quality/candle-type fields extracted; unreadable fields stay `unknown`.
2. **User confirmation** (§6): instrument EURUSD, chart timeframe H1, horizon **intraday**, intent **entry proposal**, no existing position.
3. **Real market data** (Yahoo chart v8): 5m/15m/1h/4h(aggregated, labelled)/1d — 1d: 260 bars; 1h: 526; quote 1.0696 (indicative, class `live (unofficial endpoint — delay unverified; FX indicative spot)`); session open; Frankfurter ECB daily reference cross-checked (1.0678, labelled reference, not live).
4. **Technical evidence from actual candles**: 1d/4h/1h structure **downtrend (LH+LL)** each (e.g. 1d swing highs 1.0990→1.0894, 4h 1.0722→1.0697); SMA20<SMA50; momentum negative; price within 1 ATR of nearest support zone 1.0694; regime trending (ER 0.96 on 15m — wait, per-timeframe values in the response).
5. **Context**: GDELT returned 0 items at that moment → analysis delivered **without news, labelled**; economic-calendar unavailability stated explicitly.
6. **Proposal**: **EUR/USD — Intraday → SELL** (uncalibrated evidence strength: bull 1.5 / bear 7.0, net −5.5 of ±6 — explicitly labelled "NOT a probability"). Candidate levels from data: entry zone 1.0689–1.0698 (resistance zone, 2 touches), stop 1.0706 (zone + 1.0 ATR), target withheld (no data-supported opposing level beyond 0.5 ATR — R:R withheld rather than invented). Invalidation: recovery through nearest resistance. Observation horizon: next 2–6 hours, subject to reassessment.
7. **Risk Guardian**: `allow` — all nine checks passed with traceable reasons.
8. **Ledger**: record `M2-20261224123205-i6fn` appended with the full inputs (screenshot extraction, per-timeframe market snapshot incl. last-60 closes per tf, technicals summary, news references, engine versions, evidence, invalidation, guardian result). `docs/ledger-demo-records.json` contains the complete record.

## 7. Honest WAIT example (§14)

`M2-20261224122144-vykm` (AAPL, intraday, entry intent): the **evidence leaned bullish** (6 supporting vs 3 opposing items, net +3.25 — would have proposed BUY) but the **Risk Guardian independently downgraded the proposal to WAIT** via **G5 quote-freshness**: the last equity quote was ~15 hours old while an intraday horizon requires ≤120 minutes ("stale quote vs horizon"). The proposal says WAIT *with that reason*, the ledger records `guardian: wait`, and the candidate levels remain visible as data-supported references only. This is exactly the directive's "conflicting/insufficient conditions can produce WAIT" — here caused by staleness, in the fixture suite also by balanced bull/bear evidence (see `tests/m2.test.js`, guardian G6 + engine conflict tests).

## 8. Decision record (§14)

Full JSON records (one SELL, one forced-WAIT) are committed at `docs/ledger-demo-records.json`. Every record carries, per §10: unique analysis ID, instrument + timestamps, screenshot extraction, market snapshot + provider per timeframe (incl. compact closes), technical features, news references, engine/module versions, proposed action + horizon + horizonEnd, supporting & opposing evidence, invalidation conditions, Risk Guardian result, and `outcome: pending`. Outcomes are appended as separate lines (proposals are never overwritten); evaluation uses only candles strictly after the analysis timestamp and records `unresolved` when feeds fail — demonstrated in `tests/m2.test.js` (look-ahead test: a pre-analysis candle at 50 is ignored; returnPct computed from post-analysis bars only).

## 9. Acceptance criteria mapping (§13)

1. **Sync + async tests genuinely awaited and passing** — §1 verification + all four suites green. ✅
2. **At least one real instrument analyzed with actual historical candles** — EUR/USD and AAPL via Yahoo (integration suite + UI demo). ✅
3. **Screenshot extraction and market-data reconciliation work together** — real-screenshot pipeline test + identity/currency/price-type gates (integration + 5 reconciliation tests). ✅
4. **Multiple timeframe calculations verified against known fixtures** — 13 §4 tests (RSI/ATR/SMA/EMA vs hand-computed references, swings+confirmIndex, structure HH/HL, zones, breakouts, ER, no-look-ahead prefix equality, 4h aggregation). ✅
5. **Stale, delayed, missing data correctly identified** — classifyData tests; guardian G5; per-timeframe unavailable labels; `unknown-symbol` explicit state. ✅
6. **News sources and timestamps visible** — every article carries publisher/publishedAt/retrievedAt + link; GDELT lineage; calendar state explicit. ✅
7. **Unsupported instruments produce an explicit unavailable state** — engine `unsupported-instrument`; provider `unknown-symbol` test. ✅
8. **Conflicting evidence can produce WAIT** — guardian G6 test + engine conflict fixture → WAIT with reason. ✅
9. **Every proposal saved with original inputs and timestamp** — append-only ledger; demo records; overwrite prevention test. ✅
10. **No live-money order execution** — G1 hard guard; no order code, no broker credentials, anywhere. ✅
11. **Existing M1 functionality remains operational** — M1 suite 23/23 (runner honestly fixed; audit-corrected expectations documented), synthetic engine suite all pass, deck view verified in-browser. ✅
12. **Mobile layout usable without overflow** — verified at 375px: `scrollWidth == innerWidth`, no horizontal overflow; MTF table scrolls inside its own container; camera capture input present. ✅

## 10. Known limitations (labelled in the UI, not hidden)

1. Primary feed is an **unofficial** endpoint: no SLA, delay unverified, may be throttled; equity data is consolidated-tape (typically delayed); FX is indicative spot — **no bid/ask/spread keyless**, so execution quality cannot be assessed.
2. **No native 4h candles** from the primary provider — 4h is locally aggregated from 60m (UTC buckets) and labelled as aggregated.
3. **Economic calendar is unavailable without credentials** — upcoming high-impact events are NOT systematically covered; the UI and proposals state this explicitly. Optional `FINNHUB_API_KEY` enables a calendar attempt with honest degradation.
4. GDELT is an English-language news **index**, not verified analysis; it is rate-limited (observed 429s) and sometimes returns zero items — the analysis then proceeds *without news* and says so. News is not assumed causal or directional.
5. Evidence strength is an **uncalibrated score**, not a probability; no percentages are displayed anywhere. Calibration is deferred to M3 after out-of-sample validation (per directive).
6. Session status is **derived** (quote-age + market conventions), not exchange-confirmed.
7. Vision can misread symbols/prices — hence mandatory confirmation, `unknown` fields, and identity-before-numerics reconciliation; screenshots are inputs, never the market truth.
8. The LLM explanation layer rephrases structured evidence only; it adds no facts (rule-enforced + deterministic fallback), but it is still a generative component — treated as presentation, not analysis.
9. Outcome evaluation marks records `unresolved` when the feed is unavailable at evaluation time — never fabricated.

## 11. Not done (per directive §14 — later milestones)

Probability calibration and outcome-based performance measurement (M3+), broker/paper-broker execution, native packaging (PWA/desktop/mobile), labelled chart test-set evaluation, image-vs-data model comparison. No claims of production-grade predictive accuracy are made anywhere in this milestone.

## 12. How to run

```bash
node server.js                      # http://localhost:8824 — full app incl. M2 pipeline
node tests/m1.test.js               # 23 tests
node tests/m2.test.js               # 53 deterministic tests
node tests/integration-m2.test.js   # 11 network/live tests (incl. real-screenshot pipeline)
node scripts/test-engine.js         # synthetic engine (M1, untouched)
```
