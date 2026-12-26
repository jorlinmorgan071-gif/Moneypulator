# MONEYPULATOR M5.1 — Account Accounting Model (normative equations)

This document is the single source of truth for the simulated-account accounting model
introduced in M5.1. Every number the engine displays is derived from these equations
and is reproducible from the stored trade records alone.

## 1. Currencies

- `ACCOUNT_CCY` = USD (constant; the only account currency in M5.1).
- `quoteCcy(I)` = quote currency of instrument `I` (EURUSD → USD, USDJPY → JPY, XAUUSD → USD, AAPL → USD, GC=F → USD).
- Pip sizes are defined per class with a rationale (see §6); no heuristic string matching.

## 2. Cost model (per side, charged once — never twice)

For scenario `s` with `spreadPips(s)` and `slippagePips(s)`:

```
entryPrice(long)  = open  + (spread/2 + slip) * pip      # long buys at the ask-equivalent
entryPrice(short) = open  - (spread/2 + slip) * pip      # short sells at the bid-equivalent
exitPrice(long-close)  = exitRaw - (spread/2 + slip) * pip
exitPrice(short-close) = exitRaw + (spread/2 + slip) * pip
```

Charging convention: spread (half per side) and slippage (full per side) are charged
**at each fill (entry AND exit)**, exactly once per side. Commission = `commissionPct * notional`
per side (0 in the current scenarios). Because costs are embedded in the executed prices,
`grossMarketPnl` below is defined from **raw prices** and costs are decomposed explicitly —
no double counting.

## 3. Trade decomposition (per trade, quote currency)

For a trade with raw entry `E`, raw exit `X`, units `U`, side σ ∈ {+1 (long), −1 (short)}:

```
grossMarketPnl = σ * (X − E) * U                      # market movement only, raw prices
spreadCost     = spreadPips(s) * pip * U               # ROUND TRIP: half at entry + half at exit
slippageCost   = 2 * slippagePips(s) * pip * U         # ROUND TRIP: full at entry + full at exit
commission     = 2 * commissionPct(s) * notionalRaw     # ROUND TRIP (both sides)
netPnl         = grossMarketPnl − spreadCost − slippageCost − commission
```

Reconciliation property (tested): `netPnl` computed by the equations equals
`σ * (executedExit − executedEntry) * U` to the cent. Executed prices already include
the per-side costs; the decomposition never deducts them a second time.

Quote currency: all four components are computed in `quoteCcy(I)` and then converted
to `ACCOUNT_CCY` (§4). If `quoteCcy(I) = ACCOUNT_CCY` the conversion factor is 1.

## 4. Quote-currency → account-currency conversion

```
pnlAccountCcy = pnlQuoteCcy * f(I)
```

- If `quoteCcy(I) = USD` (account currency): `f = 1` exactly.
- If `quoteCcy(I) ≠ USD` (e.g. USDJPY → JPY): `f = 1 / quotePerUsd(I)` requires the
  instrument's own current price (for JPY-quoted pairs, 1 USD = rate JPY, so
  `f = 1 / rate`). The rate is taken from the SAME fill/executed price at close time
  (a rate observed at the exit event, never invented).
- Otherwise (rate unknown): the trade is **not closed in account currency** — the engine
  rejects the instrument for simulated trading (`unsupported-conversion`), never invents
  an exchange rate.

FX pairs of the form XXXJPY close with `f = 1 / exitPrice` (the exit price IS yen per
XXX-unit; for USDJPY it is yen per USD). XXXUSD-style pairs, metals vs USD, equities,
and indices need no conversion.

## 5. Account state and equity

Position record stores: instrument, side, units, executedEntry, rawEntry, stop, target,
scenario, `reserved` (= rawEntry * U, the reserved notional), planned risk (money + pct
at approval). Account state:

```
cash            = startingCapital + Σ closedPositions (reserved released) − Σ open reserved − Σ netPnl(account ccy) ...
```

Precisely, cash evolves only through these events:

```
OPEN:   cash  −= rawEntry * U                       # notional reserved out of buying power
CLOSE:  cash  += rawEntry * U + netPnlAccountCcy   # reserved released once + realized net P/L
```

Reserved capital is returned exactly once (idempotent per position; restart-safe).

```
realizedNetPnl = Σ trades netPnlAccountCcy
unrealizedPnl = Σ open positions σ * (mark − executedEntry) * U * f(I)     # marks available
Equity(cash-form)   = cash + Σ open reserved + unrealizedPnl
Equity(invariant)  = startingCapital + realizedNetPnl + unrealizedPnl
```

The two forms are equal by the cash equations above (each OPEN subtracts reserved and each
CLOSE adds it back with net P/L; telescoping proves the identity). Both are computed and the
engine asserts the invariant at every mutation (testing hooks check it independently).

**Missing marks:** if any open position has no current mark, `equity` is reported as
`{ value: <cash+reserved+Σ marked unrealized>, valuation: 'partial' }` and any aggregate
that requires full marks (e.g. drawdown) is reported `null` with the reason — never a
number that pretends the unmarked positions have exactly zero unrealized P/L. With no
positions open the valuation is `'exact'`.

## 6. Pip sizes (per class, with rationale)

```
FX 5-decimal (EURUSD, GBPUSD, …) : 0.0001   (one pip = 4th decimal)
FX 3-decimal JPY quote           : 0.01     (one pip = 2nd decimal)
Metals vs USD (XAUUSD spot)      : 0.01     (typical gold tick/pip = 0.01 USD/oz)
Indices (^GSPC, ^NDX)            : 0.1      (index point tick)
Equities (AAPL, SPY)             : 0.01     (one US cent)
Futures (GC=F)                   : 0.1      (gold futures tick 0.1 USD/oz)
Crypto (BTC-USD)                 : 1        (whole USD tick on a 5-digit price)
```

These are labelled ASSUMPTIONS (no bid/ask exists on the keyless feed); they are
explicit, documented, and identical in code and UI.

## 7. Buying power and leverage

No leverage model is defined in M5.1 (none claimed). Therefore:

```
buyingPower = max(cash, 0) − Σ pendingOrders (entryRef * U)   # committed capital
an order requires:  rawEntry * U <= buyingPower at SUBMISSION and at FILL (revalidated)
```

Open positions' reserved notional is already reflected in cash (reserved at fill).
PENDING orders' committed notional is subtracted explicitly — a pending order is
committed capital until it expires or fills, so simultaneous submissions cannot
stack exposure beyond capital (tested with concurrent submissions). Orders that
exceed available buying power are rejected at submission AND at fill-time
revalidation (a gap can consume buying power between submission and fill). Cash can
never go negative; negative-cash outcomes are impossible by construction and asserted
in tests.

## 8. Daily loss (UTC day boundary)

```
sodEquity(YYYY-MM-DD)  = equity at 00:00:00 UTC of that day (persisted on first touch of the day)
dailyRealizedLossPct   = max(0, (sodEquity − (cash + reserved + Σ marked unrealized)) / sodEquity * 100)   # both marked states
dailyRealizedLossMoney = max(0, sodEquity − currentEquity)
```

Realized-loss bookkeeping is updated on every closure (automatic, stop, gap, ambiguous,
manual and force-close alike — all flow through the single `closePositionInternal` path).
Unrealized loss is reported separately (`unrealizedLossMoney`) and does NOT consume the
realized daily cap, but is shown next to it. Peak-to-trough drawdown is computed from the
persisted equity history (marked snapshots only):

```
maxDrawdownMoney = max over history of (peak − subsequent equity),   peak starts at startingCapital
```

## 9. Limits enforced (unchanged from M5 — NOT relaxed)

- Risk per trade ≤ 0.5% of equity — computed by the guardian from `|entry − stop| * U * f / equity`, never trusted from the caller (§10).
- Daily planned loss ≤ 2%; concurrent positions ≤ 3; aggregate planned risk ≤ 1.5%.
- Circuit breaker: equity < 80% of starting capital — state persisted; a restart does not clear it.
- These are simulation defaults, not guaranteed loss limits (gaps/slippage can exceed).

## 10. Guardian input contract

The guardian computes risk itself from mandatory numeric fields (`units`, `entry/stop`,
`equity`, open positions and pending orders each carrying `plannedRiskMoney` and
`plannedRiskPct`). Missing or non-finite numbers → veto (never silently defaulted).
`plannedRiskPct` supplied by a caller is advisory only; the guardian recomputes
`actualRiskPct = plannedRiskMoney / equity * 100` and enforces the recomputed value.

## 11. Events log

Every state mutation appends a structured event (JSONL, append-only, per account):
`{ at, type: order-submitted|fill|close|reject|expire|pause|breaker|reset|recovery,
   orderId, accountId, reason, numbers... }`. Events are the audit trail for order
decisions, fills, rejections and errors; no secrets are ever logged.

## 12. Persistence

Per-account single-writer discipline: an in-process async mutex serializes all mutations
of one account; writes are atomic (`tmp file + rename`). **Corrupted/truncated files are
quarantined (`.corrupt-<ts>` copy preserves the bytes) and the account is loaded in a
trading-BLOCKED state** — never a silently fresh tradable account — until restored from
backup (`scripts/backup-restore.js`) or explicitly acknowledged. Concurrency safety of
interleaved HTTP requests is enforced by routing every account mutation through the mutex
(tested with concurrent submissions).

M5.2: runtime storage paths are CONFIGURABLE (`M5_PORTFOLIOS_DIR` for portfolios; the
forward ledger honours `M5_DATA_DIR`/`M5_FORWARD_FILE`) so tests and demos run in
isolation and never touch runtime records; the mutex protects ONE Node process — the
server is the sole writer process (cross-process safety is not claimed).
