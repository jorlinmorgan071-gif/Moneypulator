# MONEYPULATOR

**Advanced Trading Intelligence — research & paper-trading platform with a JARVIS voice interface, plus a real-data screenshot analysis pipeline (M1).**

Two distinct modes, labelled everywhere in the UI:

- **SCREENSHOT ANALYSIS (M1)** — *real providers*: real vision extraction, real ECB FX rates, real news index (when available). Run `node server.js` and open `http://localhost:8824`.
- **COMMAND DECK (SYNTHETIC)** — the original offline demo: generated market, paper account, risk guardian, validation lab. Figures there are synthetic test results, **not real performance**.

Open `index.html` in any browser for the synthetic demo (no build, no server, no keys). For M1 real-data analysis, start the backend: `node server.js` (needs the z-ai SDK path; see `docs/M1_REPORT.md`).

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

## M1 — real-data screenshot analysis

Run the backend and use the first tab:

```bash
node server.js            # http://localhost:8824 — serves the frontend + provider APIs
```

Flow: upload/paste a chart screenshot → real vision extraction (structured, with `unknown` fields where illegible — nothing invented) → confirm/correct instrument, timeframe, chart time, horizon → analysis with **real ECB FX rates** (Frankfurter; daily fixings — no bid/ask, no intraday candles) and **GDELT news** (when available; explicitly labelled unavailable otherwise) → screenshot-vs-feed staleness checks → qualitative bullish/bearish/neutral scenarios with evidence for and against, conditions, invalidation, and limitations. Scenario scores are explicitly labelled **uncalibrated scores, not probabilities**. Provider details and known limitations: `docs/M1_REPORT.md`.

## Development

```bash
node scripts/test-engine.js    # synthetic engine test suite (Node, no DOM needed)
node tests/m1.test.js           # M1 unit tests: schema, scenarios, staleness, provider failures
```

Engine tests verify: market generation, point-in-time features, ensemble output, fills/rejections/abstentions, accounting invariants (equity = cash + Σ qty·mark), kill-switch veto, walk-forward stats, calibration, and deterministic replay.

## License

MIT — see [LICENSE](LICENSE).

## Disclaimer

Research and education only. Not financial advice. No guarantee of profitability. Synthetic data, no live trading.
