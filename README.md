# MONEYPULATOR

**Advanced Trading Intelligence — research & paper-trading platform with a JARVIS voice interface, a real-data market-intelligence engine (M2) on top of the M1 screenshot-analysis pipeline.**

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
node tests/integration-m2.test.js # M2 integration: live providers + full real-screenshot pipeline (network required)
```

M2 (2026-12-24): `tests/m1.test.js` **23/23**, `tests/m2.test.js` **53/53**, `tests/integration-m2.test.js` **11/11**, `scripts/test-engine.js` all pass (determinism REPRODUCIBLE). The async test runner is genuinely awaited — verified with a deliberately failing async test (nonzero exit) before shipping.

Engine tests verify: market generation, point-in-time features, ensemble output, fills/rejections/abstentions, accounting invariants (equity = cash + Σ qty·mark), kill-switch veto, walk-forward stats, calibration, and deterministic replay.

## License

MIT — see [LICENSE](LICENSE).

## Disclaimer

Research and education only. Not financial advice. No guarantee of profitability. Synthetic data, no live trading.
