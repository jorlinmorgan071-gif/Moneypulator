# M6 REPORT — Repository cleanup, codebase organization, stub audit & market intelligence

**Date:** 2026-12-27 · **Branch:** `main` (sole branch, per directive) · **Engine:** `m6-market-intelligence/1`

This report covers the four directive areas: branch cleanup (§1), codebase organization (§2), the stub audit (§3) and the M6 market-intelligence engine (§4-§5) with full verification evidence.

---

## 1. Branch cleanup

All seven old milestone branches were re-verified as ancestors of `main` (tips: phase2-m1 `d2bcf6a`, phase2-m2 `39bafea`, phase2-m3 `9db7428`, phase2-m4 `f9b4cb9`, phase2-m5 `01111fd`, m5.1 `8a19c35`, m5.2 `e6f5829`) — every one fully merged, no unmerged work anywhere. Deleted locally with `git branch -d` (safe delete; refuses unmerged) and remotely with `git push origin --delete` for the six that existed on the remote (`phase2-m1` was local-only). No force pushes, no resets. `main` and all commits preserved.

**Tag correction (disclosed):** while verifying the tag set I found the M1-M4 milestone tags I created during the consolidation were placed off-by-one (each on the *previous* milestone's commit — e.g. `milestone-m1` sat on the M1 plan commit `ff3a69e`, not M1-complete `d2bcf6a`). Corrected by deleting and re-creating `milestone-m1`-`m4` on the true milestone-complete commits and re-pushing. Corrected placement verified on both local and remote: m1→`d2bcf6a` (M1 complete), m2→`39bafea`, m3→`9db7428`, m4→`f9b4cb9`, m5→`01111fd`, m5.1→`8a19c35`, m5.2→`e6f5829`, `v1.0.0-base`→`6b24b8c`, `v1.5.2`→merge `1563815`.

Current branch list (local and remote): **`main` only.**

## 2. Codebase organization

Inspection result: the repository was **already organized by responsibility** — `providers/` (market/vision/news data), `lib/` (analysis, decision, risk, paper-trading, persistence modules), `server.js` (API routes + static serving), `js/`+`index.html`+`css/` (UI), `tests/`+`scripts/` (verification), `docs/`+`exports/` (reports and exported artifacts). A wholesale move would have broken `__dirname`-relative runtime-data paths and ~90 `require()` sites for no functional gain — exactly what the directive told me to avoid. Instead, surgical cleanups:

| Change | Type | Reason |
| --- | --- | --- |
| `scripts/diag.js` | **removed** | one-off ensemble-distribution diagnostic; referenced nowhere; superseded by the labs |
| `lib/quality.js` | modified | excludes `source=integration-test` ledger rows from all statistics (see §5) |
| 3 ledger rows | **tagged in place** | the known test-generated proposals (`M3-20261226132814-5sbs`, `M3-20261226135534-rk15`, `M3-20261227093921-n352`) now carry `source:"integration-test"` — preserved in the append-only ledger, excluded from genuine stats |
| `lib/market-intelligence.js` | **new** | the M6 engine (§4) |
| `tests/m6.test.js`, `tests/integration-m6.test.js` | **new** | M6 verification (§5) |
| `server.js` | modified | `POST /api/m6/intelligence` route + handler |
| `tests/m5.2.test.js` | modified | I-3 protected-fixture matrix now includes the m6 suite |
| `tests/integration-m2.test.js` | already fixed pre-M6 | ledger isolation (temp dir, INCIDIDENT 001 class) |

No file moves, no renames, no import churn; API behavior unchanged (all 17 existing routes verified post-change). Both `assets/` images were checked and are distinct real images with distinct roles (vision test input vs README style shot) — kept.

## 3. Stub & simulated-engine audit

Swept `lib/`, `providers/`, `server.js`, `js/` for TODO/FIXME, mocks, hardcoded outputs, random signals, synthetic-data-as-real. Result by location:

| Location | Finding | Class | Action |
| --- | --- | --- | --- |
| `providers/vision-zai.js` | "never a mock" — degrades to explicit `unavailable` | production path, honest | **retained as-is** |
| `lib/explain.js` | deterministic text is ground truth; LLM polish optional; falls back labelled | production path, honest | retained |
| `lib/context.js` `calendarState()` | economic calendar explicit-unavailable without FINNHUB key | production path, honest | retained |
| `js/sim.js` + command deck | synthetic market | **explicit demo mode** ("SYNTHETIC FEED" pill, nav label, boot message, JARVIS disclaimers) | retained — clearly labelled demo |
| `js/quant.js` `pUp` | sigmoid of aggregate score | demo mode, labelled uncalibrated | retained |
| ledger row `M3-20261224203654-phg2` | back-dated demo analysis | demo record, honestly labelled (`note: "demo record — real candles, back-dated analysis"`) | retained, labelled |
| 3 integration-test ledger rows | written by test runs before isolation was complete | test-generated | **tagged `source:integration-test` + excluded from stats** |
| `lib/forward-engine.js` `Math.random` id suffix | record-id entropy only, not analysis | benign | retained |
| hardcoded prices/dates on production paths | none found (grep for known figures, fabricated dates) | — | nothing to do |
| `scripts/diag.js` | dead diagnostic | dead code | **removed** |

**Conclusion: no production stub was found requiring replacement.** Every production path either works on real data or returns an explicit unavailable/insufficient-data state; simulated data exists only in the labelled synthetic demo environment and in test fixtures. No feature is claimed working without its production path having been exercised — the M6 engine itself was exercised live (§5).

## 4. The M6 market-intelligence engine (`lib/market-intelligence.js`)

**Inputs (all real, all timestamped):** multi-timeframe OHLCV candles via the existing market layer (Yahoo chart v8 primary, keyless; Alpha Vantage optional fallback) for 5m/15m/1h/4h/1d as class-appropriate; GDELT 2.0 news with publication/retrieval timestamps; quote age and session state from the provider's session heuristic.

**Completed-candle rule:** at ANALYSIS time every timeframe's candles are filtered to bars whose interval has closed (`end <= now`); the forming bar is excluded and its count recorded per timeframe (`formingExcluded`). This is the same hygiene M5.1 applied at evaluation time, now applied before analysis. The record's `dataHygiene` field carries the exclusion counts as evidence.

**Deterministic decision rules (documented, frozen before any outcome is known):**

| Signal | Rule | Vote |
| --- | --- | --- |
| S1 structure | `ta.marketStructure`: HH+HL → +1; LH+LL → −1; mixed/range → 0 | ±1/0 |
| S2 MA trend | SMA20 vs SMA50 on main TF | ±1/0 |
| S3 momentum | RSI(14) Wilder > 55 bullish, < 45 bearish | ±1/0 |
| S4 breakout | ≥2 consecutive closes through nearest S/R zone; failed breakout votes opposite | ±1/0 |
| S5 htf confirm | S1-S3 composite on the next-higher timeframe | ±1/0 |

Net ≥ +3 → **BUY** candidate; net ≤ −3 → **SELL** candidate; otherwise **WAIT**. Gates: **G1** ≥ 2 timeframes with ≥ 20 completed bars (else INSUFFICIENT DATA); **G2** last completed bar ≤ 3 days old (stale → INSUFFICIENT DATA); **G3** FX weekend → WAIT with the reason recorded (equities are not blocked — the gate is FX-specific); **G4** genuine conflict (both sides present, |net| < 3) → WAIT; **G5** every directional candidate must carry a pre-registered invalidation level (nearest opposing S/R zone edge, or 1.5×ATR fallback) or it downgrades to WAIT.

**Output structure:** decision ∈ {BUY, SELL, WAIT, INSUFFICIENT DATA} + decisionReason; `evidenceStrength` (vote counts, explicitly **UNCALIBRATED — no percentages anywhere**); `evidence` / `contradictions` lists with source-tagged facts; `freshness` (provider, quote time/age, last completed-bar end, dataClass); per-timeframe hygiene stats; `volatility` (ATR%, realized vol, Kaufman ER regime); `session` (weekend/stale awareness); `news` (items with publisher + publishedAt + retrievedAt + URL, never scored); `invalidation` (level, zone, pre-registered rule text, ATR distance); `riskContext` (volatility, session, sizing note — execution stays paper-only).

**Forward-observation connection:** each run records its decision through the existing `forward-engine.recordObservation` as strategy `m6-intel-v1` BEFORE any outcome is known — reference price = the main timeframe's last completed-bar close (deterministic, replayable, never fabricated — recording is refused rather than fabricating a price), with evidence, invalidation rules, news references and hygiene counts stored verbatim. Evaluation uses only candles with intervals inside the observation window (no look-ahead; forming bars excluded) — the engine inherits M5.1's window semantics unchanged.

**API:** `POST /api/m6/intelligence {instrument, horizon, record}` — defaults EURUSD/intraday/record=true. No UI tab was added (the milestone is analytical; the M5 tab already displays forward observations and the standing verdict).

## 5. Verification

**Data protection first:** every M6 test writes only to temp dirs (`mkdtempSync` + `M5_FORWARD_FILE`/`M2_LEDGER_FILE` overrides set before require). Runtime hashes (`data/forward-observations.jsonl`, `data/ledger.jsonl`) were taken before the whole matrix and verified **byte-identical after it** — and the M5.2 I-3 protected-fixture test (now including the m6 suite in its matrix) re-proves runtime immutability inside the suite itself.

**Deterministic matrix (exit codes captured):**

```
m1 23/23 · m2 53/53 · m3 48/48 · m4 23/23 · m5 29/29 · m5.1 24/24 ·
m5.2-accounting 12/12 · m6 17/17 (new) · m5.2 21/21 · test-engine pass · audit 0/16
```

**New M6 suite (17 tests):** completedOnly forming-bar exclusion; tfVotes deterministic mapping; BUY/SELL on strong synthetic-but-fixture trends with pre-registered invalidation; G3 weekend forces WAIT (verified against the real calendar: 2026-12-27 is Sunday); G2 stale → INSUFFICIENT DATA; G1 insufficiency → INSUFFICIENT DATA; G4 conflict → WAIT; no-look-ahead (prefix technicals replay); pre-registered observation fields (strategy, refprice, pending outcome, frozen evaluationRules, news references, hygiene); unsupported-instrument explicit state; news-failure proceeds labelled; equity weekend not FX-gated; temp-dir isolation; quality-stats exclusion of integration-test rows.

**Integration (network, no credentials): 7/7.** Real EURUSD multi-TF candles (15m 406 / 1h 508 / 4h 391 / 1d 259 bars, last ends Fri 22:00-23:00 UTC — all completed, 0 forming on a weekend); full pipeline on real data → decision WAIT (net −1: 1 bullish vs 2 bearish votes, G4 conflict gate — honest for a market closed since Friday); G3 weekend awareness confirmed live; GDELT news carried with timestamps (unavailable this run — labelled, not substituted); AAPL swing pipeline (main TF 4h, WAIT); `POST /api/m6/intelligence` through the live HTTP server (decision + paperOnly note + pre-registered observation); live runtime file untouched by the whole integration run.

**Test-row exclusion:** `/api/quality` now reports `totalForecasts` from genuine rows only, with `excludedIntegrationTestRows: 3` and an explanatory note; verified by a dedicated test in both m6 and the quality builder.

## 6. Known limitations (honest)

- **No validated edge — unchanged.** The M6 engine's vote rules are pre-registered but unproven; the M4 verdict (NO VALIDATED EDGE, zero of nine candidates passing) still stands. m6-intel-v1 forward observations start accumulating now; per the M5 acceptance criteria, nothing may be claimed before ≥ 40 committed observations with ≥ 20 non-neutral outcomes, net-positive under pessimistic costs, stability across thirds.
- Vote counts are **uncalibrated** — no calibration gate has passed; no confidence percentages are displayed anywhere.
- FX session state is a UTC-weekend heuristic plus quote age, not exchange-confirmed calendars (no keyless source).
- GDELT is a news index (~15 min delay, rate-limited, sometimes empty) — context only, never scored, never assumed causal.
- Economic calendar remains unavailable without credentials — stated, not hidden.
- Yahoo chart v8 is an unofficial endpoint with unverified delay; FX quotes are indicative spot with no bid/ask keyless.
- Execution is paper-only; no live-money order routing exists or was added.

## 7. Deliverables

- Engine: `lib/market-intelligence.js` (m6-market-intelligence/1) + `POST /api/m6/intelligence`
- Tests: `tests/m6.test.js` (17), `tests/integration-m6.test.js` (7) — both in the standing matrix
- This report: `docs/M6_REPORT.md`
