# MONEYPULATOR

**Advanced Trading Intelligence — research & paper-trading platform with a JARVIS voice interface, a real-data market-intelligence engine (M2), forecast validation & calibration (M3) strategy research with edge validation (M4) and a forward-observation + demo-portfolio paper-trading layer (M5) on top of the M1 screenshot-analysis pipeline.**

Two distinct modes, labelled everywhere in the UI:

- **SCREENSHOT ANALYSIS (M2 · MARKET INTELLIGENCE)** — *real providers*: vision extraction + actual multi-timeframe OHLCV candles (Yahoo chart v8, keyless) + ECB daily reference + GDELT news (when available) + evidence-based trade proposals with an independent Risk Guardian and an append-only decision ledger. Run `node server.js` and open `http://localhost:8824`.
- **COMMAND DECK (SYNTHETIC)** — the original offline demo: generated market, paper account, risk guardian, validation lab. Figures there are synthetic test results, **not real performance**.

Open `index.html` in any browser for the synthetic demo (no build, no server, no keys). For real-data analysis, start the backend: `node server.js` (needs the z-ai SDK path; see `docs/M2_REPORT.md`).

![UI style: HUD command deck](assets/screenshot.png)

---

## What it is

MONEYPULATOR is a quantitative research & paper-trading platform that follows a strict doctrine:

> **Evidence before confidence. Forecasts are distributions, not promises. Risk controls veto everything. The system must be allowed to say: no trade.**

The synthetic mode simulates a regime-switching market (8 instruments × 504 sessions), computes point-in-time features, runs a 4-model ensemble with uncertainty and abstention, sizes positions from risk budgets, executes paper orders with realistic costs, and evaluates everything through a walk-forward validation lab with calibration tracking and promotion gates. A JARVIS assistant (text + voice) reports engine state — clear, direct, and grounded in the data; it can never place orders.

## Architecture

| Layer | File | What it does |
| --- | --- | --- |
| Market simulation | `js/sim.js` | Regime-switching synthetic feed (quiet / trend / volatile / bear / recovery), event ledger, data-quality gates |
| Features & models | `js/quant.js` | 13 point-in-time features; trend, mean-reversion, event, logistic models; EWMA vol forecaster; weighted ensemble with abstention |
| Portfolio & risk | `js/trade.js` | Vol-scaled position sizing; deterministic **Risk Guardian** (10 checks, absolute veto); paper account with fills, fees, slippage; append-only decision ledger |
| Validation lab | `js/lab.js` | Walk-forward backtests, net-of-cost metrics (Sharpe, max DD, Brier), reliability curves, promotion gates |
| JARVIS assistant | `js/jarvis.js` | Grounded intent engine — answers from live account/ledger/forecast state, never speculates, never trades |
| Voice layer | `js/voice.js` | Web Speech recognition + synthesis (Chrome/Edge full duplex; other browsers synthesis-only) |
| HUD interface | `index.html` + `css/hud.css` | Command deck, research console, risk console, JARVIS console, system view; particle field, ticker, boot sequence |
| FX | `js/fx.js` | Canvas particle constellation, boot sequence, number tickers |

Vendored libraries (offline, MIT): Chart.js 4.4.4, anime.js 3.2.2, Howler 2.2.4 in `libs/`.

## The command deck

- **NEXT SESSION** — advances one market session; the strategy engine routes every signal through the Risk Guardian.
- **RUN VALIDATION LAB** — executes a full walk-forward backtest, updates metrics, calibration chart, and promotion gates.
- **KILL SWITCH** — halts all order routing instantly (also engageable by voice: "engage kill switch").
- **AUTO-RUN** — advances sessions continuously.
- **JARVIS** — chat or tap the mic and speak: *"status"*, *"top forecasts"*, *"risk report"*, *"performance"*, *"calibration"*, *"market regime"*, *"any news"*, *"help"*.

## Safety design (by doctrine, not disclaimer)

- Paper trading only; no live-money access, no broker credentials, no order API.
- JARVIS is **read-only**: it can report and arm the kill switch, but cannot place, resize, or approve orders.
- The Risk Guardian is deterministic and independent — no model output can bypass it, and exits are never blocked by model disagreement (stops must always be executable).
- Every decision (fill, rejection, abstention) is recorded in an append-only ledger with forecast, guardian reasons, and regime.

## Honest performance (SYNTHETIC — not real performance)

The built-in demo runs on a **generated synthetic market**. Within it, the equal-weight benchmark returns **+13%** while the strategy (risk-limited, long-only, cost-aware) returns **+3.98%** with max drawdown **−23.7%** — and the promotion gates correctly return **HOLD — GATES NOT MET**. These numbers demonstrate engine behaviour on test data only; they are **not** evidence of real-market profitability. Additionally, the strategy's walk-forward currently uses fixed model scores (no periodic retraining), and the ensemble's `pUp` is a sigmoid of the aggregate score — labelled as an uncalibrated score, not a validated probability. Calibration measurement exists in the lab; calibrated forecasting is deferred to M2 per the Phase 2 directive.

## M2 — market intelligence & evidence-based proposals

Run the backend and use the first tab:

```bash
node server.js            # http://localhost:8824 — serves the frontend + provider APIs + ledger
```

Flow: upload/paste/**camera-capture** a chart screenshot → real vision extraction (unknowns preserved, never invented) → confirm/correct instrument, timeframe + **trading intent** (holding horizon, outlook vs entry proposal, existing position, risk budget only when sizing) → analysis. What the engine does with REAL data:

- **Multi-timeframe market truth** (Yahoo chart v8, keyless — unofficial, delay unverified, labelled): 5m/15m/1h/1d native candles, **4h aggregated from 60m and labelled**; quotes with exchange/timezone; explicit live/delayed/reference/synthetic classification; missing data never fabricated.
- **Technical analysis from actual candles** (`lib/ta.js`, point-in-time, no look-ahead): swings with confirmation indices, HH/HL–LH/LL structure, support/resistance zones, breakouts & failed breakouts, MA/RSI/ATR/momentum, trending-vs-ranging (Kaufman ER), volume confirmation where reported, distances to levels in ATR units.
- **Screenshot-vs-feed reconciliation**: instrument identity, currency and price type verified **BEFORE** any numeric comparison — an AAPL chart is never numerically compared with an FX rate.
- **Market context**: GDELT headlines deduplicated, each with publisher/publication/retrieval times; economic-calendar unavailability stated explicitly (no keyless source).
- **Evidence-based proposal**: BUY/SELL/**WAIT**/INSUFFICIENT DATA with supporting & opposing evidence, confirmation and invalidation conditions, candidate entry/stop/target **only when data-supported**, uncalibrated evidence-strength score (explicitly NOT a probability — no percentages anywhere).
- **Independent Risk Guardian** (9 deterministic checks) can force WAIT or veto (staleness, conflicting evidence, unsupported horizon, entry sanity, risk budget).
- **Append-only decision ledger** (`data/ledger.jsonl`): every proposal — including WAIT and vetoed ones — stored with its original inputs; outcome evaluation uses only candles strictly after the analysis timestamp; unresolved outcomes stay labelled.

Provider selection, probe evidence, env vars, test results, demo records and known limitations: `docs/M2_REPORT.md`.

## M3 — forecast validation, outcome tracking & calibration

Run the backend and use the **DECISION QUALITY** tab:

```bash
node server.js            # http://localhost:8824 — then open the "DECISION QUALITY (M3)" tab
```

What M3 added (full detail in `docs/M3_REPORT.md`):

- **Instrument-mismatch gate**: when the screenshot's read instrument disagrees with the selected instrument, analysis **refuses to run** until an explicit acknowledgement — the original vision extraction and the user correction are preserved separately on the record; nothing is ever silently substituted.
- **Pre-registered forecasts**: every proposal is stored with its measurable event defined *before* the result is known — reference price + type, horizon expiry, fixed neutral band per horizon, provider, versions, evidence score.
- **Outcome evaluation engine** (`lib/outcomes.js`): pending / resolved / expired / unavailable / invalidated / never-triggered / ambiguous states; the **same-candle ambiguity rule** (stop and target in one candle is never auto-awarded to the target); idempotent, append-only evaluation with look-ahead prevention.
- **Historical validation laboratory** (`lib/validation-lab.js`): chronological dev/cal/test splits with purge gaps, point-in-time features, non-overlapping forecast windows, and four baseline families (always-up, majority-class, MA-cross, momentum) plus a base-rate probability baseline — on **real Yahoo history** (~2 years of 1h candles for EUR/USD).
- **Probability calibration** (`lib/calibrate.js`): sigmoid and isotonic (sample-gated) mappings from evidence score to P(close above reference at expiry); Brier/log-loss/reliability bands; a documented out-of-sample display gate with a minimum Brier margin so a noise-level "pass" cannot enable percentages.
- **Decision-quality dashboard** (`/api/quality`, the M3 tab): forward observations strictly separated from backtests and synthetic tests; regime/volatility/instrument/horizon breakdowns with small-sample warnings; WAIT frequency; missing and ambiguous outcomes; deterioration flag reported without auto-retraining.

**Honest M3 findings (real data, recorded not hidden; CORRECTED IN M4):** the M3 baseline comparison contained a scoring bug — on rows where the engine WAITed, signal baselines were accidentally credited with the **realized outcome itself** (a label leak), inflating ma-cross/momentum to a claimed 0.7705. The M4 audit proved the leak on a minimal fixture and real data, fixed it, and produced the corrected matched-sample table: **momentum 0.5902, majority-class 0.5246, always-up 0.4754, M2 engine committed 0.5625, ma-cross 0.4426** (155 test rows, own predictions, neutral reported separately — see `docs/M4_REPORT.md` and `exports/m4-forecasts-eurusd-1h.json`). The engine still does not beat the best baseline. Calibration gates **did not pass** the display margin (sigmoid Brier 0.2506 vs base-rate 0.2508 — noise-level), so **no calibrated percentages are displayed** and the evidence score remains explicitly uncalibrated. These are research findings, not performance claims.

## M4 — strategy research & edge validation

`lib/strategy-lab.js` + `scripts/run-m4-lab.js`: **9 predeclared candidates** (the M2 strategy frozen as V1, MA-cross, momentum, MA-cross + ATR% volatility filter, and five V1 ablations removing one evidence group each), all rules documented before evaluation. Execution model: **entry at the NEXT bar's open** after the signal, time-boxed 8-bar exit, three documented cost scenarios (gross / retail 1.0 pip + 0.5 slippage / pessimistic 2.0 + 1.0 — assumptions, not executable-profit claims). Predeclared acceptance gates (sample ≥40 committed, net>0 retail AND pessimistic, maxDD<10, beat all baselines + buy&hold, positive expectancy in each time-third).

**Result: NO VALIDATED EDGE.** Zero of nine candidates passed the gates on the validation window (the previously-viewed M3 test window, labelled as such), and **zero of nine on the genuinely untouched GBPUSD=X and JPY=X checks** (evaluated once, after gates were frozen). Best corrected direction (momentum 0.5902) is net-negative after realistic costs; the volatility filter helps MA-cross (−1.48% → +0.59% retail) but fails cost-robustness; S/R zones + breakout are the most valuable evidence group (removing them hurts V1 most). Forward paper observation continues via the M3 ledger; final validation is pending fresh data. Full results, experiment log and per-forecast exports: `docs/M4_REPORT.md`, `exports/m4-strategy-lab-results.json`, `exports/m4-strategy-lab-rows.json`.

## M6 — repository consolidation, market intelligence & honest verification

Branch cleanup: the seven milestone branches were verified fully merged into `main` and deleted (local + remote); all milestone tags preserved (and corrected onto their true milestone-complete commits — disclosed in `docs/M6_REPORT.md`). `main` is the sole branch. Codebase kept its responsibility-separated layout (`providers/` data, `lib/` engines, `server.js` API, `js/` UI, `tests/`); dead `scripts/diag.js` removed; the three known test-generated ledger rows are tagged `source=integration-test` and **excluded from every `/api/quality` statistic** while remaining preserved in the append-only ledger. Stub audit: no production stubs found — every production path either works on real data or returns an explicit unavailable state; synthetic data lives only in the labelled demo deck and test fixtures.

`lib/market-intelligence.js` (M6 engine, `POST /api/m6/intelligence`): a real analysis pipeline on the existing architecture — multi-timeframe completed candles (forming bars excluded and counted at analysis time), five deterministic documented signals (structure / MA trend / RSI momentum / breakout / higher-timeframe confirmation, net vote ≥ ±3 for BUY/SELL), five gates (data sufficiency, freshness ≤ 3 days, FX-weekend session, evidence conflict, mandatory pre-registered invalidation level), real GDELT news with publication timestamps and attribution (context only, never scored), structured decision with evidence, contradictions, freshness, invalidation and risk context. Vote counts are explicitly **uncalibrated — no percentages anywhere**. Each decision is recorded as a pre-registered forward observation (`m6-intel-v1`) BEFORE any outcome is known; evaluation is market-aware and look-ahead-free. Tests: `tests/m6.test.js` (17 deterministic) + `tests/integration-m6.test.js` (7 live: real EURUSD/AAPL candles, live server, runtime data untouched). The M5.2 protected-fixture matrix now includes the m6 suite. Report: `docs/M6_REPORT.md`.

## M5.1 — accounting, risk & analytical integrity hardening

Correction pass over the M5 core, audit-first (every defect reproduced numerically BEFORE fixes: `scripts/audit-m5.1.js`, 16/16 confirmed pre-fix, 0/16 post-fix — `exports/m5.1-audit-findings-{before,after}.json`). Normative accounting model with documented equations (`docs/ACCOUNTING.md`): reserved-notional equity with the tested invariant `Equity = Cash + Reserved + Unrealized = Initial + RealizedNet + Unrealized`; per-side cost charging with full decomposition (gross market / spread / slippage / commission / net, reconciliation to the cent); quote-currency conversion (JPY pairs at the exit price; unsupported conversions refused, never invented); no-leverage buying-power limits (pending committed notional counted); SOD-based daily realized/unrealized loss separation; partial/exact equity valuation states; drawdown from marked equity history only. Guardian computes risk from actual account state (positions + pending, money & recomputed percentages, current equity denominator — caller pct advisory), aggregates committed risk, revalidates at fill time (gap → fill rejection), and its limits are unchanged. Execution: per-instrument candle maps, opening-candle stop/target with whole-bar gap semantics, risk-overrun recording, idempotent and restart-safe fills. Reliability: atomic writes, per-account single-writer mutex, append-only structured event logs. 24 new directive-case tests (all 20 from §10 plus extras). Report: `docs/M5.1_REPORT.md`.

## M5.2 — independent verification, data durability & analytical readiness

Verification pass (no M6, nothing merged): the M5.1 accounting was re-verified with **independent literal-arithmetic expected values** (`tests/m5.2-accounting.test.js`, 12 cases: long/short, costs, USD+JPY conversion, manual/auto closes, partial valuations, restart, SOD daily loss, marked-history drawdown, lifecycle invariant); risk enforcement was stress-tested (concurrency, gaps, restarts mid-flight, pause/breaker, veto finality, check→mutation atomicity) and persistence hardened — **corrupt files are now quarantined with trading BLOCKED instead of silently re-initializing a tradable account**, and duplicate order ids are refused. The observation-loss incident is fully documented (`docs/INCIDENTS.md`) with safeguards: configurable runtime paths (`M5_PORTFOLIOS_DIR`/`M5_DATA_DIR`), demo isolation by default, hash-manifest backup/restore that never modifies originals (`scripts/backup-restore.js`), and a test proving the full matrix leaves runtime data byte-identical. The corrected audit probes were re-run against the preserved M5 baseline: **16/16 defects still detected** (detection power proven) vs 0/16 on the current tree — full probe history in `docs/M5.2_AUDIT_PROBE_HISTORY.md`. Mutex scope documented: single-process only. Fresh live observations (4, 2026-12-26 13:42 UTC) inspected and left pending until due; stored features reproduced independently from raw candles. Report: `docs/M5.2_REPORT.md`.

## M5 — forward intelligence & demo portfolio

`lib/forward-engine.js` + `lib/portfolio.js` + `lib/paper-guardian.js`: pre-registered, append-only forward observations for four experimental strategies (m2-engine-v1 frozen, momentum-v1, ma-cross-v1, majority-v1 — no winner declared), fully simulated $10,000 demo accounts (per-strategy portfolios, risk-based sizing, next-candle-open fills, documented cost scenarios, stop/target simulation with conservative ambiguity rules, restart recovery, reset-preserving-history) and an independent paper Risk Guardian (0.5% risk/trade, 2% daily planned loss, 3 positions, 1.5% aggregate, duplicate/stale-data/exit-plan vetoes, emergency pause, drawdown circuit breaker — veto-final, not overridable by the explanation layer). The M5 tab keeps the four data classes (backtest / forward / simulated / synthetic) strictly separate and shows the standing **NO VALIDATED EDGE** verdict. Simulated execution only — no broker orders, no real money, no credentials. Details: `docs/M5_REPORT.md`.

## M1 — real-data screenshot analysis (superseded by M2 pipeline, preserved)

Run the backend and use the first tab:

```bash
node server.js            # http://localhost:8824 — serves the frontend + provider APIs
```

Flow: upload/paste a chart screenshot → real vision extraction (structured, with `unknown` fields where illegible — nothing invented) → confirm/correct instrument, timeframe, chart time, horizon → analysis with **real ECB FX rates** (Frankfurter; daily fixings — no bid/ask, no intraday candles) and **GDELT news** (when available; explicitly labelled unavailable otherwise) → screenshot-vs-feed staleness checks → qualitative bullish/bearish/neutral scenarios with evidence for and against, conditions, invalidation, and limitations. Scenario scores are explicitly labelled **uncalibrated scores, not probabilities**. Provider details and known limitations: `docs/M1_REPORT.md`.

## Development

```bash
node scripts/test-engine.js    # synthetic engine test suite (Node, no DOM needed)
node tests/m1.test.js           # M1 unit tests: schema, scenarios, reconciliation, provider failures
node tests/m2.test.js           # M2 deterministic suite: TA no-look-ahead, guardian vetoes, ledger, engine (fixtures, no network)
node tests/m3.test.js           # M3 deterministic suite: forecast specs, outcome states, idempotence, splits, baselines, calibration (fixtures, no network)
node tests/m4.test.js           # M4 deterministic suite: baseline-leak regressions, matched timestamps, execution timing, costs, gates (fixtures, no network)
node tests/m5.test.js           # M5 deterministic suite: portfolio accounting, fills/fees, guardian vetoes, restart recovery, ambiguity, append-only forward records (fixtures, no network)
node tests/m5.1.test.js        # M5.1 directive cases: equity invariants, cost reconciliation, quote-ccy conversion, buying power, fill-time revalidation, concurrency, look-ahead-free forward evaluation (fixtures, no network)
node tests/m5.2-accounting.test.js  # M5.2 INDEPENDENT accounting verification — literal-arithmetic expected values (long/short, costs, JPY conversion, partial valuation, restart, SOD/drawdown, lifecycle invariant)
node tests/m5.2.test.js            # M5.2 stress/persistence/isolation: concurrency, gaps, restarts mid-flight, atomicity, truncated-file quarantine, backup/restore, protected runtime fixture (fixtures, no network)
node tests/m6.test.js              # M6 deterministic suite: completed-candle hygiene, vote rules, G1-G5 gates, pre-registered observations, test-row stat exclusion (fixtures, no network)
node tests/integration-m6.test.js  # M6 integration: real multi-TF candles, live pipeline + /api/m6/intelligence, weekend awareness, runtime untouched (network required)
node tests/integration-m2.test.js # M2 integration: live providers + full real-screenshot pipeline (network required)
node tests/integration-m3.test.js # M3 integration: real Yahoo history, live lab + calibration, server endpoints, live ledger evaluation (network required)
node scripts/run-m4-lab.js      # M4 strategy research lab on real history (network; writes exports/)
```

Latest results (2026-12-27, M6): `tests/m1.test.js` **23/23**, `tests/m2.test.js` **53/53**, `tests/m3.test.js` **48/48**, `tests/m4.test.js` **23/23**, `tests/m5.test.js` **29/29**, `tests/m5.1.test.js` **24/24**, `tests/m5.2-accounting.test.js` **12/12**, `tests/m6.test.js` **17/17**, `tests/m5.2.test.js` **21/21**, `tests/integration-m2.test.js` **11/11**, `tests/integration-m3.test.js` **10/10**, `tests/integration-m6.test.js` **7/7**, `scripts/test-engine.js` all pass, defect audit **0/16 current tree** and **16/16 against the preserved M5 baseline** (detection power), runtime fixture byte-identical across the whole matrix including the m6 suite (determinism REPRODUCIBLE). Exit codes captured with `node X > out; echo $?` — genuinely nonzero on failure. Fixture tests need no network; integration tests need network (no credentials — all providers keyless or honestly unconfigured).

M2 (2026-12-24): all suites passed 23/23, 53/53, 11/11 (superseded by the M3 line above). The async test runner is genuinely awaited — verified with a deliberately failing async test (nonzero exit) before shipping.

Engine tests verify: market generation, point-in-time features, ensemble output, fills/rejections/abstentions, accounting invariants (equity = cash + Σ qty·mark), kill-switch veto, walk-forward stats, calibration, and deterministic replay.

## License

MIT — see [LICENSE](LICENSE).

## Disclaimer

Research and education only. Not financial advice. No guarantee of profitability. Synthetic data, no live trading.
