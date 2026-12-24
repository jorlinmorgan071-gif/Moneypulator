# M3 Handoff Report — Forecast Validation, Outcome Tracking & Probability Calibration

Milestone M3 of the Phase 2 directive. Branch: `phase2-m3` (from `main` @ M2 `39bafea`). Builds the evaluation & learning infrastructure that determines whether MONEYPULATOR's proposals have measurable predictive value — with pre-registered rules, leakage prevention, baseline comparison and calibration gates. M1/M2 functionality preserved; the interface was not redesigned (one restrained new tab was added).

---

## 1. M2 audit findings (directive §1) — reported honestly, including the failure

**The AAPL screenshot → EUR/USD sequence.** The saved M2 demo record (`docs/ledger-demo-records.json`, `M2-20261224123205-i6fn`) shows the vision extraction returned `instrument: "unknown", confidence: 0` — the uploaded screenshot was a **UI dashboard screenshot, not a price chart** (the model's own observation: "UI is a dashboard panel, not a price chart; no candlesticks visible"). The vision layer honestly refused to read an instrument. The EUR/USD "selection" was then typed into the confirm form. **Verdict: not a recognition failure of the vision layer, but an unguarded user correction.** The M2 report's phrase "vision extraction: EUR/USD · 90% confidence" described a *different, earlier* run (the M1 asset screenshot) — the ledger record for the EUR/USD SELL proposal itself carries `instrument: unknown`. The mismatch never *fired* numerically only because "unknown" cannot disagree. **No gate existed**: any typed instrument was accepted silently.

**Ledger immutability audit.** Proposals were append-only (verified byte-identical across evaluations — now a permanent test). But M2's `evaluateOutcomes` was **not idempotent** (a new outcome line appended on every run) and had no pre-registered neutral band or outcome states beyond resolved/unresolved.

**Fixes shipped in M3:**
- `lib/forecast.js` — `mismatchGate()`: screenshot-vs-selection disagreement (instrument or asset class) **blocks** analysis until an explicit `instrumentAck`; the original extraction and the user correction are preserved **separately** on the ledger record (`instrumentProvenance`); timeframe mismatches are recorded as non-blocking notes. Unknown-vs-selection passes (nothing to disagree with) but provenance records `extractedInstrument: null`. Regression tests cover instrument, class, timeframe and timestamp paths (timestamp/currency/price checks remain in the M2 reconciliation layer, tested there).
- `lib/ledger.js` — idempotent evaluation (terminal states never re-appended; `unavailable` retried, deduplicated), proposal lines never modified.

## 2. Exactly what MONEYPULATOR predicts (directive §2)

Every proposal now carries a **pre-registered forecast spec** (`lib/forecast.js`, `forecast-spec/1`) created at analysis time, before any outcome is known:

| Field | Value recorded |
|---|---|
| Event | "close at expiry ABOVE upper band / BELOW lower band / INSIDE neutral band, relative to reference price" |
| Reference price & type | quote at analysis, type `last` (indicative; the keyless feed has no bid/ask) |
| Neutral band | **fixed per horizon**: scalping ±0.05%, intraday ±0.15%, swing ±1.5%, custom ±0.15% |
| Expiry | analysis timestamp + horizon end (scalping 1h, intraday 8h, swing 14d, custom 24h) |
| Provider, creation timestamp, strategy/model versions, evidence score, proposed action, data freshness | all recorded |
| Confirmation/invalidation conditions | carried from the proposal |

**Two evaluation types are kept separate**: *directional forecast* (band event above) and *trade outcome* (entry/stop/target level-touch, only when a data-supported plan existed). A correct direction is never treated as proof of a profitable trade; execution profitability is **not** estimated from closes (no cost/slippage/bid-ask data — stated). If a target or entry was withheld at analysis time, none is invented retrospectively (the `never-triggered` path evaluates the recorded zone only).

**Rules fixed in advance** (documented in code and printed with every lab run): price source = evaluation-timeframe closes; outcome = last close at-or-before expiry vs the pre-registered band; no candle after expiry counts (late data is labelled); neutral outcomes are their own state, never a hit or miss.

## 3. Outcome evaluation engine (directive §3)

`lib/outcomes.js` implements the states: **pending, resolved, expired, unavailable, invalidated, never-triggered, ambiguous**.

- **Same-candle ambiguity rule**: if stop and target are both touched inside one candle, the result is `ambiguous` — **the target is never automatically awarded**. Levels touched in *different* candles resolve to the earlier candle under a documented conservative assumption.
- **Never-triggered**: an entry plan that never filled (price never reached the recorded entry zone before expiry) is recorded as "no trade occurred; nothing is awarded".
- **Invalidated**: the mechanical invalidation proxy (close back through the entry-zone side) is recorded with the evidence bar; the original invalidation *text* is preserved verbatim.
- **Idempotent**: terminal outcome lines are never re-appended (permanent test, also verified byte-level on live data). `unavailable` (feed failure at evaluation time) is recorded once and retried later — resolution then appends once.
- **Append-only**: evaluation events are separate `outcome` lines referencing the proposal id; proposal lines stay byte-identical (tested).
- Legacy M2 proposals (no forecastSpec) are evaluated under the same default-band rules via `legacySpec()`, labelled `legacy-default` in the outcome line.

## 4. Historical validation laboratory (directive §4)

`lib/validation-lab.js` — deterministic, run on **real Yahoo history** via `POST /api/quality/lab`.

- **Chronological split** 60/20/20 dev/cal/test with **purge gaps of horizon bars between all adjacent splits**, so a forecast's outcome window never crosses a boundary.
- **Walk-forward, point-in-time**: at each forecast bar `b` the evidence score is computed from candles `[0..b]` only (verified by a prefix-consistency test: score at `b` identical whether computed from the prefix or the full array).
- **Overlap control**: forecast windows `[b, b+h]` are non-overlapping — samples spaced `2h` bars (tested: consecutive starts ≥ step).
- **Unconfirmed swings excluded**: `lib/ta.js` confirms swings k=2 bars later; features at `b` only use swings already confirmed (M2 tests).
- **No news tape** exists historically — stated as a limitation, never substituted.
- **No retro rule changes**: thresholds (±2 strong / ±1 conditional) and the band are the live-engine constants, frozen in code.
- **Honest insufficient-history reporting** below 220 bars — "instead of manufacturing examples" (tested).

## 5. Baselines (directive §5)

Same instruments, horizons and periods. Always-up, majority-class (calibration-window majority), MA-cross (SMA20/SMA50 sign), momentum (ROC10 sign), and the base-rate constant-probability model (Brier-compared). **A more complex model is not assumed better** — the report compares, and on the real data the comparison is negative (below).

## 6. Probability calibration (directive §6)

`lib/calibrate.js` maps the evidence score (≈ [-6,+6]) to **P(close at horizon end ABOVE the reference price)** — a directional event, explicitly NOT a probability of profitable trade.

- **Uncalibrated** baseline: raw score through a fixed sigmoid — labelled unfitted, never displayed as calibrated.
- **Sigmoid**: 1-D logistic `a·score+b` fitted on the calibration window only (deterministic GD).
- **Isotonic**: PAV monotone mapping, **refused below 50 samples** with an explicit reason.
- Metrics per model/horizon: Brier, log-loss, 10-band reliability table (counts, predicted vs observed), base-rate comparison, small-sample warnings. Neutral outcomes are excluded from the up/down event (tracked separately in the quality report).
- **Out-of-sample display gate** (documented, enforced in UI and API): calibrated percentages display **only** when test n ≥ 20 AND sigmoid Brier beats **both** the base-rate and the uncalibrated baseline **by at least 0.005** (a margin requirement added after observing a real noise-level near-pass — see findings). Otherwise the score stays "uncalibrated evidence score". A lower Brier alone is explicitly noted as not proving calibration; reliability bands are reported alongside.

## 7. Market regime evaluation (directive §7)

`lib/quality.js` splits performance by **trending/ranging/transitional** (Kaufman ER at forecast time, point-in-time), **ATR% terciles** (thresholds from candles before the forecast), **instrument** and **horizon**. Every cell carries n; slices with n < 30 carry "sample too small to claim the strategy works in this slice — direction reported, claim withheld". **Deterioration** (last-third vs earlier) is flagged and reported only — no auto-retraining or live-strategy change.

## 8. Decision-quality dashboard (directive §8)

New restrained **DECISION QUALITY tab** (`js/m3.js`, `/api/quality`): totals (resolved/pending/expired/unavailable/invalidated/never-triggered/ambiguous), WAIT frequency, directional accuracy (forward observations only), trade-outcome facts, per-instrument/horizon/regime/vol breakdowns, strategy versions, evaluation period, deterioration check. **Backtests, forward observations and synthetic tests are three separated classes, never merged into one accuracy figure** — the lab endpoint returns its own class with an explicit note. Losing forecasts, WAIT and rejected proposals are all included.

## 9. Provider limitations (directive §9)

Unchanged provider abstraction. Yahoo chart v8 remains research-grade (unofficial, delay unverified, no bid/ask). Documented per run: retrieval timestamps, history depth (1h ≈ 2 years for EUR/USD — recorded from the actual response: 12,350 bars from 2024-12-24 to 2026-12-24; 15m shallower; 1d ≈ 5 years), missing spread, and whether each evaluation is possible with available data. Execution profitability is not estimated from closes without stated assumptions — it is simply not estimated. No new paid APIs.

## 10. Testing (directive §10)

```
node tests/m1.test.js               23 passed, 0 failed   exit 0  (fixtures, no network)
node tests/m2.test.js               53 passed, 0 failed   exit 0  (fixtures, no network)
node tests/m3.test.js               48 passed, 0 failed   exit 0  (fixtures, no network)
node tests/integration-m2.test.js   11 passed, 0 failed   exit 0  (network, no credentials)
node tests/integration-m3.test.js   10 passed, 0 failed   exit 0  (network, no credentials)
node scripts/test-engine.js         all pass, determinism REPRODUCIBLE
```

M3 deterministic coverage: forecast expiry, no future-data leakage (prefix-consistency + post-horizon-move tests), chronological splitting with purge gaps between all splits, overlapping-window control, missing candles, same-candle stop/target ambiguity, instrument mismatch, calibration with insufficient samples, probability bounds, append-only evaluation history, idempotent evaluation (incl. live-data), baseline comparisons, provider failures. Three M2 ledger tests were updated to the M3 state contract (same intent: look-ahead prevention, honest unavailable). Credentials: **none required anywhere** — all keyless or honestly unconfigured.

## 11. Security & execution boundaries (directive §11)

No live-money execution; no broker credentials; no automatic orders. The LLM cannot modify historical results (deterministic evaluation only), cannot fabricate probabilities (gates + labels), and cannot override the Risk Guardian (deterministic module, unchanged).

## 12. Deliverables (directive §12)

**Changed/new files.** New: `lib/forecast.js`, `lib/outcomes.js`, `lib/validation-lab.js`, `lib/calibrate.js`, `lib/quality.js`, `tests/m3.test.js`, `tests/integration-m3.test.js`, `js/m3.js`, `docs/M3_REPORT.md`, `docs/m3-demo-records.json`, `docs/m3-real-lab-findings.json`. Changed: `lib/ledger.js` (idempotent engine), `server.js` (gate + spec + `/api/quality` + `/api/quality/lab`), `providers/market-yahoo.js` (`_rawChart` export for lab history), `js/m1.js` (mismatch-acknowledgement flow), `js/main.js`, `index.html` (M3 tab), `README.md`, three M2 ledger tests.

**Dataset coverage & limitations.** EUR/USD 1h: 12,350 bars (2024-12-24 → 2026-12-24). The 1h depth boundary was probed directly (2024 requests return zero bars — the provider simply has no older 1h data; recorded, not worked around). 15m shallower; 1d ≈ 1,300 bars. AAPL 60m ≈ 6 months. This bounds every lab run — one instrument/timeframe per run with coverage printed.

**Real-lab results (EUR/USD 1h, intraday 8-bar horizon, 60/20/20 split, purge 8 bars, non-overlapping samples; n=154 cal / 155 test):**

| Model | Accuracy (non-neutral) | n |
|---|---|---|
| **MONEYPULATOR committed (BUY/SELL)** | **0.44** | 58 |
| always-up | 0.4754 | 155 |
| majority-class | 0.5246 | 155 |
| **MA-cross** | **0.7705** | 155 |
| **momentum (ROC10)** | **0.7705** | 155 |

**Honest conclusion: the M2 evidence strategy does NOT beat simple baselines on this real sample — MA-cross and momentum outperform it substantially.** This is a genuine negative result, recorded in `docs/m3-real-lab-findings.json` and surfaced in the README and UI. It is evidence for revisiting the evidence weights in a future milestone (with approval), not for hiding.

**Calibration result:** sigmoid Brier 0.2506 vs base-rate 0.2508 vs uncalibrated 0.3067. The raw gate initially "passed" by a 0.0002 margin — noise. The gate was hardened with a 0.005 minimum margin, and now **correctly fails**: `display.allowed = false`. **No calibrated percentages are shown anywhere; the score remains "uncalibrated evidence score"** — the insufficient-margin status is stated with the numbers.

**Example records** (`docs/m3-demo-records.json`):
- **Resolved**: `M3-20261224203654-phg2` — EUR/USD SELL (swing, back-dated demo, evaluated against real 1d candles): direction **neutral** (close inside the pre-registered band → `directionCorrect: null`, no forced hit/miss), entry occurred, **stop hit**, target not; invalidation recorded with its evidence bar; full spec + provenance preserved.
- **Unresolved (pending)**: `M3-20261224203635-k171` — the live real-screenshot BUY proposal (EUR/USD intraday, band 1.06909–1.07231, expiry 2026-12-25T04:35:55Z) — pending until expiry; evaluation will use only post-analysis candles.

**Env vars:** unchanged set (`PORT`, `ZAI_SDK_PATH`, `ALPHAVANTAGE_API_KEY`, `FINNHUB_API_KEY`, `EVAL_INTERVAL_MIN`, `M2_DISABLE_LLM_EXPLAIN`, `M2_LEDGER_FILE`) plus optional `M3_LAB_INSTRUMENT`, `YAHOO_CHART_BASE`.

## Known weaknesses & remaining blockers

1. **The strategy underperforms simple baselines on the one real sample tested** (EUR/USD 1h). The evidence weights/thresholds are the live-engine constants; changing them requires a directive (no retro tuning against the test window).
2. **Calibration is effectively unproven on real data** — the gate fails on margin; sample sizes are small (155 test rows). The infrastructure is complete; the data to justify display is not there yet.
3. Forward-observation ledger is small (6 live records + demos); regime/vol cells are mostly small-sample. Per-instrument coverage beyond EUR/USD + AAPL is untested.
4. Historical news is unavailable keyless — the lab's strategy replay excludes news context entirely (stated per run).
5. Yahoo 1h depth (~2 years) limits the swing-horizon lab; 15m depth limits scalping-horizon work.
6. Legacy M2 outcome lines (from the pre-M3 engine) remain in the ledger under the M2 contract; they are evaluated under legacy rules and labelled.

**Not done (per directive):** paper-broker execution, native packaging, additional autonomous agents, probability display for unproven models. Stopping after M3 for independent review.
