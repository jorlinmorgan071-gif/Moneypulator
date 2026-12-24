# M5 Handoff Report — Forward Intelligence & Demo Portfolio

Milestone M5 of the Phase 2 directive. Branch `phase2-m5` (from `main` @ M4 `f9b4cb9`). Preserves M1–M4 functionality, frozen strategies, experiment history and the **NO VALIDATED EDGE** verdict. An experimental paper-trading system — not a profitable autonomous trader. No live money, no broker orders, no paid APIs, no native packaging.

## Architecture summary (directive §10 preserved)

Engine/interface separation unchanged. New server-side modules, no new runtime deps:

| Module | Role |
|---|---|
| `lib/forward-engine.js` | Append-only pre-registered forward observations + idempotent outcome evaluation |
| `lib/portfolio.js` | Simulated accounts (cash, positions, pending orders, P/L, equity history, sizing, costs, stops/targets, reset, restart recovery) |
| `lib/paper-guardian.js` | Independent paper-account limits — P0–P9, veto-capable, un-overridable |
| `server.js` | 8 new endpoints under `/api/m5/*` |
| `js/m5.js` + `view-m5` | Mobile-responsive M5 tab (forward observations + demo portfolio) |
| `tests/m5.test.js` | 29 deterministic tests |
| `scripts/run-m5-demo.js` | Reproducible demo (lifecycle + rejection + ambiguity + forward records) |

## §1 Research foundation preserved

M1–M4 suites all pass unchanged (23/53/48/23). M2 strategies remain frozen (`m2-engine-v1`, `v1-frozen`). Probability percentages remain disabled (M3 calibration gate unmet — regression-tested). Live-money execution remains architecturally impossible — a test greps `lib/` for broker/order-routing integrations and finds none. The M4 verdict `NO VALIDATED EDGE` is preserved in README/report and shown in the M5 UI until forward criteria are met. No optimization against previously viewed periods (no thresholds were touched this milestone).

## §2 Forward observation engine

Every observation (JSONL, `data/forward-observations.jsonl`, append-only — historical lines verified byte-stable by test) records: unique ID, strategy version, instrument + provider, UTC creation time, reference price + quote type, horizon, market-data freshness (quote time, age, stale flag), point-in-time technical features + market regime, action (BUY/SELL/WAIT/INSUFFICIENT DATA), supporting + contradictory evidence, entry conditions + invalidation rules, news references available at the time, outcome status. Records refusing incomplete input. Evaluation rules are **pre-registered and frozen per record** (band ±0.15% intraday / ±3% swing, expiry, look-ahead rule) — identical constants to M3; outcomes append as separate lines (idempotent; terminal states never re-evaluated; `unavailable` retried once then silently). Experimental strategies running in parallel: `m2-engine-v1`, `momentum-v1`, `ma-cross-v1`, `majority-v1` — **no winner declared**.

## §3/§4 Demo portfolio & realistic execution

Simulated account, default $10,000, per-strategy portfolio files in `data/portfolios/<id>.json`. Position sizing: risk-% / stop-distance (0.5% default → 50 USD at 10k). Cash accounting: notional debited at entry, released + net P/L at exit — the invariant `equity = startingCapital + Σ netPnl` holds after every trade (tested long AND short). Execution honesty, all regression-tested:

- **Fill = first candle OPEN strictly after the decision** — a candle at decision time never fills; the decision-time close is never a fill price.
- **Costs are explicit scenarios** — gross / retail (1.0 pip round-trip + 0.5 slippage) / pessimistic (2.0 + 1.0), applied as half-spread + slippage per side; every fill/trade labels itself "simulated price on an assumed cost model — NOT executable". Gross and net kept separate.
- **Gaps** — a candle opening beyond the stop fills at the open (worse than planned), labelled.
- **Missing/partial data** — order stays pending; 48h without an eligible candle → expired (never filled on fabricated data).
- **Duplicate fills impossible** — idempotent per order id (retry/restart safe, tested).
- **Ambiguous stop+target in one candle** → conservative stop resolution, ambiguity recorded (never auto-award the target).
- Restart recovery: mid-flight state reloads from disk (cash/positions/orders verified); corrupted file → labelled fresh start, never fabricated history.
- Reset = new account id, old file untouched.

## §5 Independent paper Risk Guardian

P0 equity sanity · P1 risk/trade ≤ 0.5% · P2 daily planned loss < 2% · P3 ≤ 3 concurrent · P4 aggregate planned risk ≤ 1.5% · P5 duplicate-signal veto · P6 stale/mismatched/unknown-age data veto · P7 exit-plan (stop AND target) required · P8 emergency pause · P9 drawdown circuit breaker (equity < 80% of start). Configurable, deterministic, veto-final — **the AI explanation layer cannot override it** (stated in the module and enforced by tests). Limits are simulation defaults, not guaranteed loss limits (gaps/slippage can exceed).

## §6/§7 Screenshot workflow & research intelligence

The M1→M4 screenshot pipeline (upload → vision extraction → confirm uncertain fields → intent/holding-duration → matching market data → news → reconciliation → conditional scenarios) is untouched and green (integration-m2 11/11, including the acknowledged-mismatch path). Screenshot-derived observations remain explicitly distinguished from feed-derived calculations; vision confidence is never used as a market-direction probability; news interpretation stays separate from verified facts with publication/retrieval timestamps (unchanged M2 behavior). No autonomous browsing agents were added.

## §8/§9 Dashboard & forward evaluation

The M5 tab shows per-strategy forward totals (pending/resolved, WAIT frequency, hits/misses/neutral, never-triggered/ambiguous), simulated-trade portfolios (equity, net return, win rate, expectancy, profit factor, max drawdown, breaker/pause state) and the four **never-merged data classes**: historical backtests, forward observations, simulated trades, synthetic tests. **NO VALIDATED EDGE** is displayed as the standing verdict. Predeclared forward acceptance criteria (≥40 committed forward observations per strategy with ≥20 non-neutral, net>0 under pessimistic costs, stability across thirds) — until met, no promotion, no probabilities, no winner.

## §11 Tests — full matrix, true exit codes

```
node tests/m1.test.js               23 passed, 0 failed   exit 0
node tests/m2.test.js               53 passed, 0 failed   exit 0
node tests/m3.test.js               48 passed, 0 failed   exit 0
node tests/m4.test.js               23 passed, 0 failed   exit 0
node tests/m5.test.js (NEW)         29 passed, 0 failed   exit 0
node tests/integration-m2.test.js   11 passed, 0 failed   exit 0   (network)
node tests/integration-m3.test.js   10 passed, 0 failed   exit 0   (network)
node scripts/test-engine.js         all pass              exit 0
```

Exit codes captured with `node X > out; echo $?`; failures observed nonzero during development (4 real M5 failures caught and fixed: undefined error variable, idempotence count confound, neutral-zone semantics, an over-broad live-execution grep). One integration-m3 assertion was updated for the M5 health banner (M3→`/^M\d$/`), not skipped.

M5 coverage: accounting (fresh/equity invariant), sizing (FX + JPY pips, degenerate stop), long & short lifecycle P/L, fees/slippage monotonicity (gross/retail/pessimistic), all 10 guardian veto paths, stale/unknown-age data, duplicate-fill prevention, restart recovery + corrupt-file labelling, missing data + 48h expiry, gap-through-stop, ambiguous-candle conservative resolution, append-only observations (byte-stable prefix), idempotent evaluation, strategy isolation, no future-data leakage (pre-creation candle ignored), never-triggered entries, live-execution-disabled grep, one full reproducible lifecycle + one rejected trade.

## §12 Deliverables (demo run: `node scripts/run-m5-demo.js`)

- **Demo account example** — `manual-demo` @ $10,000: 0.5% risk = $50, EURUSD long, stop 1.075 / target 1.09.
- **Full simulated trade lifecycle** — guardian `allow` → order PENDING → filled at the next candle open `1.0803` (decision price 1.08 never used) → target touched → close **+$96**, equity 10,096, accounting invariant `true`; performance object fully populated.
- **Risk rejection example** — requested 2% planned risk, 40,000 units: vetoed `P1 planned risk per trade; P4 max aggregate planned risk` BEFORE any order existed; nothing submitted; the explanation layer cannot override.
- **Ambiguity example** — stop and target touched in one candle → conservative stop resolution (−$54), ambiguity recorded.
- **Forward observation records** — 4 deterministic fixture rows + **4 real live rows** recorded against live EURUSD quotes on 2026-12-24 21:22 UTC (m2-engine WAIT, momentum BUY, ma-cross BUY, majority BUY, ref 1.0708, expiring 2026-12-25 05:22 UTC) — the honest beginning of forward evidence collection. Export: `exports/m5-demo-records.json`.
- **Cost assumptions** — retail 1.0 pip round-trip + 0.5 slippage; pessimistic 2.0 + 1.0; pip 0.0001 (FX 5-digit) / 0.01 (JPY); commission 0. Documented assumptions on a keyless feed without bid/ask — research observation, not executable-profit claims.

## Known limitations

1. The keyless Yahoo feed carries **no bid/ask** — spread/slippage are labelled assumptions; fills are simulated next-candle opens, not executable prices.
2. Yahoo data is unofficial with unverified delay; quote freshness limits (120 min) can miss brief outages; market-closure handling is limited to the 48h expiry rule.
3. The demo accounts begin empty; forward evidence collection started only now (4 real observations pending expiry) — **no predictive accuracy or profitability is claimed from any demonstration**.
4. Only EURUSD live-wired for sim orders (`/api/m5/fill` fetches EURUSD candles; other instruments observe but do not auto-fill).
5. The automated paper mode is intentionally NOT enabled by default (manual demo mode is); scheduling remains the EVAL_INTERVAL pattern from M3.

## Data-provider requirements

Yahoo chart v8 (keyless, unofficial — EURUSD 1h candles, indicative quotes without bid/ask). Optional Alpha Vantage (fallback, needs key server-side, unconfigured by default). GDELT news (available at analysis time only). z-ai SDK for vision/explanations. No paid subscriptions were added.

## Starting / restarting the system

```bash
node server.js            # http://localhost:8824 — M5 tab: FORWARD & PORTFOLIO
# restart: state is JSON/JSONL on disk; rerunning node server.js recovers portfolios,
# forward observations and the M2/M3 ledger automatically (verified by test).
# demo:      node scripts/run-m5-demo.js        (deterministic, exports results)
# record:    POST /api/m5/observe {"strategyId":"momentum-v1"}
# evaluate:  POST /api/m5/forward/evaluate
# order:     POST /api/m5/order {"accountId":"manual-demo","side":"long","stop":...,"target":...}
# fills:     POST /api/m5/fill {"accountId":"manual-demo"}
# reset:     POST /api/m5/reset {"accountId":"manual-demo"}  (new id; history preserved)
```

## Stopping point

M5 only — no real-money trading, no paid APIs, no interface redesign, no native packaging. Stopped here for independent review.
