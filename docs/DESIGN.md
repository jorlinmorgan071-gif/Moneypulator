# MONEYPULATOR — System Design Notes

This document maps the implementation to the research doctrine the platform follows
(distilled from the MONEYPULATOR Advanced Trading Intelligence Blueprint).

## 1. Doctrine → implementation map

| Doctrine | Where it lives in code |
| --- | --- |
| Evidence before confidence | Decision ledger (`js/trade.js`) records forecast, model version, guardian reasons per order |
| Forecast distributions, not point promises | Ensemble emits `pUp`, q10/q90 band, confidence, dissent (`js/quant.js`) |
| No leakage | Features use only bars `<= i`; events apply from the session *after* publication (`js/sim.js`, `js/quant.js`) |
| Risk controls are deterministic and independent | `RiskGuardian.evaluate()` — 10 checks, no model input into its config (`js/trade.js`) |
| The system must be allowed to say "no trade" | Ensemble `abstain` (disagreement/low edge) → `NO-TRADE` ledger entries |
| Data quality gates | `Sim.validateBar()` — malformed closes, impossible gaps, negative volume |
| Calibration tracked, not assumed | `Lab.calibration()` — Brier score + reliability buckets (`js/lab.js`) |
| No promotion on one backtest | `Lab.promotionGates()` — five gates, HOLD verdict is a legitimate outcome |

## 2. Risk Guardian checks (in order)

1. Data quality (bar validation)
2. Ensemble abstention — **entries only**
3. Expected edge threshold — **entries only**
4. Per-position cap (existing + new notional → resize or reject)
5. Gross exposure cap (resize to headroom or reject)
6. Available cash (no leverage in paper phase)
7. Sector concentration — **entries only**
8. Rolling drawdown circuit breaker + daily loss limit — **entries only**
9. Kill switch
10. Order validity (price sanity, integer quantity)

**Exits are exempt from checks 2–8.** A stop-loss must always be executable even while
models disagree or the account is in breaker state; blocking risk-reducing orders is how
small drawdowns become large ones.

## 3. Ensemble contract

```
ensemble(sym, day) -> {
  aggregate      weighted signal in [-1, +1]
  pUp           P(next-session return > 0), logistic of aggregate
  q10 / q90     ±1.15σ next-session band (σ from vol model)
  confidence    1 - model spread - high-vol penalty
  dissent       weighted fraction of models opposing the aggregate
  abstain       dissent > 0.55 or |aggregate| < 0.08
  vol           EWMA realized vol × regime multiplier
  regime        current market regime label
}
```

## 4. Position sizing

`qty = (equity × riskPerTrade) / stopDistance`, then volatility scaling
(`/(1+2σ)`), then liquidity cap (1% of trailing dollar volume), then guardian
resizes (position cap, gross cap, cash).

## 5. Execution simulation

Market-on-close fills with 8 bps effective slippage + $1 commission; order states
`FILLED / REJECTED / NO-TRADE`; accounting invariant `equity = cash + Σ qty×mark`
is enforced exactly (verified in test suite).

## 6. JARVIS authority model

JARVIS reads account, ledger, forecasts, calibration, regime, and the event feed —
and answers only from that state. Two controls are exposed (kill switch engage/
release); everything else is reporting. It cannot submit, resize, or approve orders.
Unknown queries get an explicit "no grounded answer" refusal rather than improvised text.

## 7. Verification

`node scripts/test-engine.js` covers: generation determinism (same seed → identical
bars), point-in-time feature movement, ensemble output shape, filled/rejected/abstained
counts, accounting invariant to 1e-6, kill-switch veto, walk-forward stats, calibration
rows, and promotion gate evaluation.
