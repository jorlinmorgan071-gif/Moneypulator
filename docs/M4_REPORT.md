# M4 Handoff Report — Strategy Research & Edge Validation

Milestone M4 of the Phase 2 directive. Branch: `phase2-m4` (from `main` @ M3 `9db7428`). Preserves M1–M3, the original M2 strategy (frozen as version 1) and all historical records. No live trading, broker execution, native packaging or dashboard redesign — one new module, one test suite, two scripts and this report; nothing user-facing changed except honest numbers.

---

## 1. The M3 "0.7705" result — fully explained, and it was wrong

**Root cause (a label leak).** `lib/validation-lab.js`'s `scoreBaselineSignals()` attached each baseline's own prediction to the row as `pred`, but `scoreRows()` never read it. For rows where the engine WAITed — which have no engine prediction — the score fell back to `r.dir`, **the realized outcome itself**. Every WAIT row with a non-neutral outcome became a free hit for *both* signal baselines. On the real EUR/USD test window, 28 such rows existed.

**Proof (reproducible).**
- Minimal fixture (`scripts/audit-m3-baselines.js`): rows where a baseline predicted DOWN and realized UP scored 4/4 hits = 1.000 accuracy through the M3 path; correct scoring gives 0/4. Exit 0.
- Real data (`scripts/audit-real-baselines.js`): walking the M3 lab's own grid (154 calibration / **155 test rows**, bars 9880→12341, EURUSD=X 1h, 12,350 bars 2024-12-24→2026-12-24), the M3 path reproduced inflated scores for ma-cross (0.8636) and momentum (0.7955 vs its corrected 0.4545); the published 0.7705 for both was the same leak modulo a 6-bar grid phase — the lab's first test bar is 9874, not 9880, and always-up/majority were force-scored on all rows so they were unaffected.

**Fix.** `scoreRows` now scores every predictor on its OWN prediction (`r.pred ?? force ?? committed action`), never the label. Three leak-regression tests pin this (all-wrong predictions must score 0; always-up/always-down must partition hits; WAIT rows never auto-awarded).

**Corrected matched-sample table** — every predictor on the *same* 155 test timestamps, each scored on its own prediction, neutral outcomes (94–110 of 155; the band swallows ~60–71% of 8-hour moves) reported separately:

| Predictor | hits / misses / neutral | Accuracy (non-neutral) | Notes |
|---|---|---|---|
| momentum (ROC10) | 36 / 25 / 94 | **0.5902** | best of the five, still far from the old 0.7705 claim |
| majority-class | 32 / 29 / 94 | 0.5246 | valid — constant from the calibration window (pre-test info), verified |
| always-up | 29 / 32 / 94 | 0.4754 | force-scored on all rows, unaffected by the leak |
| **m2-engine-v1 committed** | 11 / 14 / 33 neutral of 49 signals | **0.5625** | engine committed rows only; the M3-published 0.44 used a different denominator (all 58 incl. neutrals) |
| ma-cross | 27 / 34 / 94 | 0.4426 | worst of the five |

Full per-forecast rows: **`exports/m4-forecasts-eurusd-1h.json`** (155 rows: atBar, timestamp, engine action/net, each baseline's own prediction, realized dir, ref/close prices, band rules). The result is exactly reproducible from this file.

**Verified along the way:** timestamps align (single grid), features are point-in-time (prefix-vs-full-array equality, engine and all 5 ablations), labels use close at b+8 vs the ±0.15% band, no array reuse across predictors, majority-class derived only from calibration-window outcomes. The 0.7705 was never treated as correct.

## 2. Strategy research lab (directive §2)

`lib/strategy-lab.js` — **9 predeclared candidates**, rules documented in code before evaluation, no tuning, no LLM agents:

| Key | Rules (frozen) |
|---|---|
| `m2-engine-v1` | The existing M2 strategy, **frozen as version 1**: net evidence score (structure 1.5, MA 0.5, RSI-extreme 0.5, zone/breakout 1.0, momentum 0.5); commit BUY/SELL at \|net\| ≥ 2 |
| `ma-cross` | SMA20 vs SMA50 sign |
| `momentum` | ROC10 sign |
| `trend-vol` | MA-cross **and** ATR% > its 60-bar median, else stand aside |
| `m2-minus-{structure,ma,rsi-extreme,zones-breakout,momentum}` | V1 ablations: one evidence group removed each |

## 3. Execution simulator (directive §4)

- **Entry: the OPEN of bar b+1** — the first price observable after the signal; never the signal bar's close. Tested (including a mutated-signal-bar-close test).
- **Exit: time-boxed** at the close of entry+H−1 (H=8 bars); truncation flagged, never guessed. No stop/target invented for candidates that define none. The live-ledger same-candle ambiguity rule remains in `lib/outcomes.js` (unchanged, still tested).
- **Cost scenarios — documented assumptions, labelled, not executable-profit claims:**
  - `gross`: zero costs (upper bound)
  - `retail`: 1.0 pip round-trip + 0.5 pip slippage (typical retail FX)
  - `pessimistic`: 2.0 pips + 1.0 pip
  - pip = 0.0001; no bid/ask data exists on the keyless feed, so these are scenarios, not measurements.
- Metrics per candidate: directional accuracy + coverage (signals / abstentions / neutral), trades, gross & net per scenario, max drawdown (cumulative per-trade equity), average win/loss, expectancy, profit factor (or "inf (no losing trades)" / null when undefined), win rate, per-time-third expectancy, per-regime availability via point-in-time labels.
- Every candidate runs on the **same grid and identical labels** — matched-sample comparison, tested.

## 4. Results (real data)

**Validation window** = the M3 test window (EUR/USD 1h, grid 154 forecasts, bars 9880+): **previously viewed in M3 — labelled as validation, not a fresh holdout.** Buy & hold over the same window: **−7.42%**. Majority class: down. 110/154 outcomes neutral.

| Candidate | Signals/154 | Acc (non-neutral) | Net retail | Net pessimistic | PF | MaxDD | Thirds (expectancy) |
|---|---|---|---|---|---|---|---|
| m2-engine-v1 (V1) | 49 | 0.5625 | +0.63% | −0.02% | 1.225 | 0.65% | [−0.03, +0.02, +0.05] |
| ma-cross | 154 | 0.5 | −1.48% | −3.54% | 0.853 | 2.59% | [−0.02, −0.01, +0.00] |
| momentum | 154 | 0.4545 | −3.33% | −5.38% | 0.7 | 4.16% | [−0.01, −0.03, −0.03] |
| trend-vol | 58 | 0.5556 | +0.59% | −0.19% | 1.168 | 0.89% | [+0.00, +0.01, +0.02] |
| V1 − structure | 31 | 0.5556 | +0.13% | −0.28% | 1.075 | 0.76% | [+0.04, +0.02, −0.06] |
| V1 − ma | 66 | 0.6 | +0.41% | −0.47% | 1.112 | 0.90% | [−0.02, −0.01, +0.05] |
| V1 − rsi-extreme | 49 | 0.5625 | +0.63% | −0.02% | 1.225 | 0.65% | [−0.03, +0.02, +0.05] |
| V1 − zones-breakout | 51 | 0.5 | −0.79% | −1.47% | 0.79 | 0.96% | [−0.04, +0.03, −0.03] |
| V1 − momentum | 60 | 0.5238 | +0.38% | −0.41% | 1.099 | 1.25% | [−0.05, +0.03, +0.04] |

**Untouched-data check (genuinely never inspected before this run):** GBPUSD=X and JPY=X 1h, same grid construction, evaluated once. **0 of 9 candidates passed the gates on either symbol.** (Best accidental nets: JPY momentum +3.65% retail / V1 +1.71% — but accuracies cluster at 0.42–0.54, thirds unstable, G1 samples tiny.) Full numbers in `exports/m4-strategy-lab-results.json` with a complete experiment log including every failure.

### Acceptance gates (predeclared before the final run — §6)

G1 sample (≥40 committed & ≥20 non-neutral) · G2 net>0 retail · G3 maxDD<10 · G4 beat always-up + majority + buy&hold (directional and net) · G5 positive expectancy in each time-third · G6 net>0 pessimistic.

**Result: NO VALIDATED EDGE.** No candidate passed all gates on the validation window; none passed on either untouched symbol. No forced winner; the probability-display gate remains closed (its separate M3 requirements are unmet).

### What the research actually showed (honestly)

- The vol filter (V4) improves MA-cross from −1.48% to +0.59% retail, but still fails cost-robustness (G6).
- Removing the zones/breakout group hurts V1 the most (+0.63% → −0.79%): S/R proximity + breakout state are currently the most valuable evidence group. Removing RSI-extremes changes nothing (never fires on this sample). Removing MA or momentum slightly *improves* accuracy (0.6) — those groups add signals, not edge.
- Under pessimistic costs, every candidate is net-negative or ~zero. At ~1.5 pips per 8-hour round trip on a pair that moves ~0.4%, costs eat 20–40% of gross edge candidates — this is exactly the honest conclusion the directive asked for.

## 5. Mission preservation (directive §5)

Screenshot extraction, explicit instrument confirmation (the M3 mismatch gate), news context and Risk Guardian are unchanged and green (integration-m2 11/11 exercises the full real-screenshot pipeline; one test now also exercises the acknowledged-mismatch path). **What the historical lab actually tested: technical candle features only.** Vision extraction, news context, reconciliation and guardian vetoes have never been validated historically — no historical news tape or screenshot archive exists — and the lab reports say so on every run. Today's news was never used to explain past forecasts (no news is used at all).

## 6. Tests & reproducibility (directive §7)

```
node tests/m1.test.js              23 passed   exit 0
node tests/m2.test.js              53 passed   exit 0
node tests/m3.test.js              48 passed   exit 0
node tests/m4.test.js              23 passed   exit 0   (NEW: leak regressions, matched
                                                  timestamps, label construction, no look-
                                                  ahead incl. mutated-bar, execution timing,
                                                  cost accounting, reproducibility byte-equal,
                                                  ablation bookkeeping, gates, export shape)
node tests/integration-m2.test.js  11 passed   exit 0   (network; gate-aware screenshot test)
node tests/integration-m3.test.js  10 passed   exit 0   (network)
node scripts/test-engine.js       all pass     exit 0   (determinism REPRODUCIBLE)
```

Exit codes captured with `node X > out; echo $?` — genuinely nonzero on failure (verified during development: three real failures were caught and fixed this milestone; the M4 suite's earlier run exited 1 until the float-tolerance and export fixes).

**Reproducible exports:**
- `exports/m4-forecasts-eurusd-1h.json` — 155 per-forecast rows, all predictors, labels, prices (the §1 audit).
- `exports/m4-strategy-lab-results.json` — all 9 candidates × 3 cost scenarios, gates, thirds, baselines, untouched-symbol checks, experiment log, limitations.
- `exports/m4-strategy-lab-rows.json` — per-forecast rows for every candidate.
- Regeneration: `node scripts/audit-real-baselines.js`, `node scripts/run-m4-lab.js` (network, no credentials).

## 7. Dataset & untouched-data status

- EURUSD=X 1h: 12,350 bars, 2024-12-24 → 2026-12-24 (Yahoo chart v8, keyless, unofficial, delay unverified). The final 20% (bars 9880+, ~1 Aug 2026 → today) is the M3 test window — **previously viewed**, used here as *validation only*, labelled as such everywhere.
- Genuinely untouched: GBPUSD=X (12,3xx bars) and JPY=X (1h) — never inspected in any prior milestone; each evaluated exactly once, after the gates were frozen.
- No fresh untouched EUR/USD window remains. **Forward paper observation is the only fresh-data path left for this symbol** (below).

## 8. Forward-testing plan (evidence insufficient)

Since no candidate showed a credible edge:

1. **Forward paper observation begins now**: the M3 forward ledger keeps recording every live proposal (pre-registered specs, idempotent evaluation). Re-evaluate on the existing `/api/quality` flow monthly; G1 requires ≥40 committed forecasts — at current usage that is months away, honestly stated.
2. **Momentum (0.5902 corrected) is the only candidate above majority-class** on the validation window; it is *not* promoted (failed every net-of-cost gate; the corrected number is itself a small sample, 61 non-neutral outcomes). It is recorded as the leading candidate for a *future* directive-approved re-test with fresh data.
3. **The 0.15% intraday band swallows 60–71% of outcomes** — future work should report neutral-rate prominently and consider band vs. cost-size interaction before any horizon redesign.
4. No threshold tuning, no probability display, no strategy promotion without a new directive.

## 9. Changed files

New: `lib/strategy-lab.js`, `tests/m4.test.js`, `scripts/audit-m3-baselines.js`, `scripts/audit-real-baselines.js`, `scripts/run-m4-lab.js`, `exports/m4-forecasts-eurusd-1h.json`, `exports/m4-strategy-lab-results.json`, `exports/m4-strategy-lab-rows.json`, `docs/M4_REPORT.md`. Changed: `lib/validation-lab.js` (leak fix + `scoreRows` export), `tests/integration-m2.test.js` (gate-aware screenshot path), `README.md` (corrects the M3 baseline claim).

**Not done (per directive):** broker integration, native packaging, probability display, further candidate tuning. Stopping after M4.
