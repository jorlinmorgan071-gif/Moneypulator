/**
 * MONEYPULATOR M5.1 — Demo portfolio engine (accounting rewrite).
 *
 * The accounting model is specified NORMATIVELY in docs/ACCOUNTING.md; this file
 * implements those equations exactly. Summary of the model:
 *
 *   OPEN:   cash -= rawEntry * U                      (notional reserved)
 *   CLOSE:  cash += rawEntry * U + netPnlAccountCcy   (reserved released once + realized net)
 *   Equity  = cash + Σ open reserved + unrealizedPnl
 *          = startingCapital + realizedNetPnl + unrealizedPnl   (invariant, both computed)
 *
 * Costs: per-side spread(half) + slippage(full) charged at entry AND exit, embedded in
 * executed prices; trades decompose grossMarket/spread/slippage/commission/net from RAW
 * prices so nothing is double-counted (reconciliation tested to the cent).
 *
 * Quote currency: P/L components computed in quoteCcy(I) and converted via
 * quotePerAccountCcy (USD-quote instruments: factor 1; XXXJPY: 1/exitPrice; anything
 * else without a known rate: trade REFUSED — never an invented exchange rate).
 *
 * Missing marks: equity reports a valuation state ('exact' | 'partial'); aggregates
 * requiring full marks (drawdown) become null-with-reason instead of a fabricated number.
 *
 * Persistence: per-account async mutex (single writer), atomic write (tmp + rename),
 * append-only per-account events log (JSONL). Corrupt files → labelled recovery, never
 * fabricated history. Live-money execution: architecturally absent (no broker interface).
 *
 * MIGRATION of M5 state files: legacy positions/trades are hydrated with derived fields
 * (rawEntry=entry, costs recomputed as 0) and flagged legacy:true — totals remain the
 * M5 numbers; new activity follows the M5.1 model. See migrateState().
 */
'use strict';
const fs = require('fs');
const path = require('path');

/**
 * Runtime-data location is CONFIGURABLE (M5.2 §2 safeguard): tests and demos must run in
 * isolated directories and never touch production/runtime records. Default remains the
 * in-repo data dir; override via M5_PORTFOLIOS_DIR for tests/demos only.
 */
const DIR = process.env.M5_PORTFOLIOS_DIR || path.join(__dirname, '..', 'data', 'portfolios');
if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true });

const ACCOUNT_CCY = 'USD';
const EVENTS_DIR = path.join(DIR, '_events');

/** Cost scenarios — per-SIDE charging (see ACCOUNTING.md §2/§3). */
const COST_MODEL = {
  model: 'fixed-pip scenario (no bid/ask available on keyless feed); per-side charging: half-spread + full slippage at entry AND exit',
  scenarios: {
    gross:       { spreadPips: 0,    slippagePips: 0,    commissionPct: 0 },
    retail:      { spreadPips: 1.0,  slippagePips: 0.5,  commissionPct: 0 },
    pessimistic: { spreadPips: 2.0,  slippagePips: 1.0,  commissionPct: 0 },
  },
  defaultScenario: 'retail',
  note: 'SIMULATED prices on an ASSUMED cost model — research observation only, NOT executable profit',
};

/** Pip size per instrument class (ACCOUNTING.md §6). */
function pipSize(instrument) {
  const s = String(instrument || '').toUpperCase();
  if (/BTC|ETH|SOL|XRP/.test(s)) return 1;                                        // crypto: whole USD tick (must precede FX-pair match)
  if (/^(GC=F|SI=F|CL=F|BZ=F|NG=F|HG=F)$/.test(s)) return 0.1;                    // futures ticks
  if (/=F$/.test(s)) return 0.1;
  if (/^XAU|^XAG|^XPT|^XPD/.test(s) && /(USD|X)$/.test(s)) return 0.01;           // metals spot
  if (/^(\^)?(GSPC|NDX|DJI|VIX|FTSE|GDAXI|N225|IX)/.test(s) || /^SPX|^NDX|^DJI/.test(s)) return 0.1; // indices
  const core = s.replace(/=X$/, '').replace(/[^A-Z]/g, '');
  if (core.length === 6 && /^[A-Z]{3}[A-Z]{3}$/.test(core)) {
    if (/JPY$/.test(core)) return 0.01;                                          // JPY quote pairs
    return 0.0001;                                                                // other FX majors
  }
  return 0.01;                                                                    // equities / default: one cent
}

/** Quote currency of an instrument (for P/L conversion). */
function quoteCcy(instrument) {
  const s = String(instrument || '').toUpperCase().replace(/=X$/, '').replace(/[^A-Z0-9]/g, '');
  if (s.length === 6 && /(USD|EUR|GBP|JPY|CHF|AUD|NZD|CAD|SEK|NOK|DKK|MXN|ZAR|TRY|CNY|HKD|SGD|PLN|CZK|HUF|RON|BRL|INR|KRW|THB|ILS|ISK|MYR|PHP|IDR|RUB|NGN|KES)$/.test(s)) {
    const quote = s.slice(3);
    if (/^(EUR|GBP|AUD|NZD)/.test(s) && quote === 'USD') return 'USD';
    return quote;
  }
  return ACCOUNT_CCY;   // equities, indices, metals-vs-USD, futures: quoted in USD
}

/** conversion factor quoteCcy -> ACCOUNT_CCY given the instrument's own price. */
function quotePerAccountCcy(instrument, price) {
  const q = quoteCcy(instrument);
  if (q === ACCOUNT_CCY) return 1;
  // JPY-quoted pair: price is quote-per-base; 1 base unit costs `price` JPY.
  // For a XXXJPY trade with account USD: pnlUSD = pnlJPY / priceAtExit.
  if (q === 'JPY' && price > 0) return 1 / price;
  return null;   // unknown conversion — callers MUST refuse, never invent
}

const ACCOUNT_DEFAULTS = {
  startingCapital: 10000,
  riskPerTradePct: 0.5,
  maxDailyPlannedLossPct: 2,
  maxConcurrentPositions: 3,
  maxAggregatePlannedRiskPct: 1.5,
};

// -------------------------------------------------------------- persistence
function fileFor(accountId) { return path.join(DIR, `${accountId}.json`); }
function eventsFileFor(accountId) { return path.join(EVENTS_DIR, `${accountId}.jsonl`); }
if (!fs.existsSync(EVENTS_DIR)) fs.mkdirSync(EVENTS_DIR, { recursive: true });

function logEvent(accountId, type, data = {}) {
  try {
    fs.appendFileSync(eventsFileFor(accountId), JSON.stringify({ at: new Date().toISOString(), type, accountId, ...data }) + '\n');
  } catch { /* events are best-effort; state file remains the ledger of record */ }
}

/** Atomic write: temp file + rename (crash-safe: readers see old or new, never partial). */
function save(state) {
  const f = fileFor(state.accountId);
  const tmp = `${f}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, f);
  return state;
}

/** Per-account async mutex — single-writer discipline for all mutations. */
const mutexes = {};
async function withAccount(accountId, opts, fn) {
  if (!mutexes[accountId]) mutexes[accountId] = Promise.resolve();
  const prev = mutexes[accountId];
  let release;
  mutexes[accountId] = new Promise(r => { release = r; });
  await prev;
  const { state, recovered } = load(accountId, opts);
  let out;
  try { out = await fn(state); } finally { release(); }
  return out ?? { state, recovered };
}

function load(accountId, opts = {}) {
  const f = fileFor(accountId);
  if (fs.existsSync(f)) {
    try {
      const st = JSON.parse(fs.readFileSync(f, 'utf8'));
      return { ok: true, state: hydrate(st) };
    } catch (e) {
      // M5.2 §7: a CORRUPT account file must NOT silently become a fresh tradable account
      // (that would erase evidence of losses and reset risk restrictions). Instead:
      // quarantine the corrupt file, load a FAILED state (trading blocked) that preserves the
      // incident, and record the event. A human operator restores from backup (scripts/backup-restore.js)
      // or acknowledges the loss explicitly.
      const errText = e?.message || 'parse error';
      const quarantine = `${f}.corrupt-${Date.now()}`;
      try { fs.renameSync(f, quarantine); } catch { /* keep going even if quarantine fails */ }
      const state = blank(accountId, opts);
      state.tradingBlocked = {
        reason: `account state file was corrupt (${errText}) — file quarantined at ${path.basename(quarantine)}; trading BLOCKED until restored from backup or explicitly acknowledged`,
        incident: 'corrupt-state-file',
        quarantinedFile: path.basename(quarantine),
      };
      state.recoveryNote = `previous state file was corrupt (${errText}) — quarantined, NOT re-initialized as a fresh tradable account; restore from backup or set tradingBlocked.acknowledged=true after review`;
      logEvent(accountId, 'recovery', { errText, quarantined: path.basename(quarantine), tradingBlocked: true });
      save(state);
      return { ok: true, state, recovered: true };
    }
  }
  const state = blank(accountId, opts);
  save(state);
  return { ok: true, state, recovered: false };
}

function blank(accountId, opts = {}) {
  return {
    accountId,
    createdAt: new Date().toISOString(),
    strategyId: opts.strategyId || 'manual',
    startingCapital: opts.startingCapital ?? ACCOUNT_DEFAULTS.startingCapital,
    cash: opts.startingCapital ?? ACCOUNT_DEFAULTS.startingCapital,
    accountCcy: ACCOUNT_CCY,
    positions: [], pendingOrders: [], trades: [], equityHistory: [],
    realizedNetPnl: 0,                 // Σ closed netPnl (account ccy) — maintained incrementally
    dailyLoss: {},                     // UTC date -> { sodEquity, realizedLossMoney, realizedLossPct }
    circuitBreaker: { triggered: false, reason: null, at: null },
    emergencyPause: { active: false, reason: null, at: null },
    tradingBlocked: null,               // M5.2: corrupt-recovery lock — present only after quarantine
    versions: { portfolio: 'm5.2-portfolio/1' },
    costModel: COST_MODEL,
  };
}

/** Hydrate: structural backfill for M5-era files (migration, labelled). */
function hydrate(st) {
  st.positions = st.positions || [];
  st.pendingOrders = st.pendingOrders || [];
  st.trades = st.trades || [];
  st.equityHistory = st.equityHistory || [];
  st.circuitBreaker = st.circuitBreaker || { triggered: false, reason: null, at: null };
  st.emergencyPause = st.emergencyPause || { active: false, reason: null, at: null };
  st.accountCcy = st.accountCcy || ACCOUNT_CCY;
  st.dailyLoss = st.dailyLoss || {};
  st.realizedNetPnl = typeof st.realizedNetPnl === 'number' ? st.realizedNetPnl
    : +(st.trades || []).reduce((s, t) => s + (t.netPnl || 0), 0).toFixed(2);
  // migrate M5 records to the M5.1 field set (legacy flagged; totals preserved)
  for (const p of st.positions) if (p.rawEntry == null) migratePosition(p);
  for (const t of st.trades) if (t.rawEntry == null) migrateTrade(t);
  return st;
}
function migratePosition(p) {
  // M5 positions stored executed entry only; rawEntry = executed (costs unknown -> 0)
  p.rawEntry = p.rawEntry ?? p.entry;
  p.executedEntry = p.entry;
  p.reserved = p.reserved ?? p.notional ?? +(p.rawEntry * p.units).toFixed(2);
  p.plannedRiskMoney = p.plannedRiskMoney ?? p.plannedRisk ?? null;
  p.plannedRiskPct = p.plannedRiskPct ?? null;
  p.legacy = true;
}
function migrateTrade(t) {
  t.rawEntry = t.rawEntry ?? t.entry;
  t.rawExit = t.rawExit ?? t.exit;
  t.legacy = true;   // cost decomposition unavailable for legacy rows
}

// -------------------------------------------------------------- valuation
/** Executed price with per-side costs (ACCOUNTING.md §2). */
function execPrice(side, rawPrice, scenario, pip) {
  const s = COST_MODEL.scenarios[scenario] || COST_MODEL.scenarios[COST_MODEL.defaultScenario];
  const cost = (s.spreadPips / 2 + s.slippagePips) * pip;
  return +(side === 'long' ? rawPrice + cost : rawPrice - cost).toFixed(6);
}

/** Marked valuation: { unrealizedPnlAccountCcy, valuation: 'exact'|'partial', unmarked: n }. */
function valuation(state, priceByInstrument, nowMs) {
  let unreal = 0, unmarked = 0;
  for (const p of state.positions) {
    const mark = priceByInstrument ? priceByInstrument[p.instrument] : undefined;
    if (!(mark > 0)) { unmarked++; continue; }        // missing mark: NOT zero — uncounted
    const q = quoteCcy(p.instrument);
    let f = 1;
    if (q !== ACCOUNT_CCY) {
      const conv = quotePerAccountCcy(p.instrument, mark);
      if (conv == null) { unmarked++; continue; }     // unknown conversion — not markable
      f = conv;
    }
    // closing a LONG is a SELL (short side) at the bid-equivalent and vice versa
    const exitSide = p.side === 'long' ? 'short' : 'long';
    const execMark = execPrice(exitSide, mark, p.scenario, pipSize(p.instrument));   // exit-side costs on marked close
    unreal += (p.side === 'long' ? execMark - p.executedEntry : p.executedEntry - execMark) * p.units * f;
  }
  const reserved = +state.positions.reduce((s, p) => s + (p.reserved || 0), 0).toFixed(2);
  const markedUnreal = +unreal.toFixed(2);
  return {
    unrealizedPnl: markedUnreal,
    valuation: state.positions.length === 0 ? 'exact' : (unmarked === 0 ? 'exact' : 'partial'),
    unmarked, reserved,
  };
}

/** Equity: { value, valuation } — value = cash + reserved + Σ marked unrealized. */
function equity(state, priceByInstrument = {}) {
  const v = valuation(state, priceByInstrument);
  return {
    value: +(state.cash + v.reserved + v.unrealizedPnl).toFixed(2),
    valuation: v.valuation, unmarked: v.unmarked,
    unrealizedPnl: v.unrealizedPnl, reserved: v.reserved,
  };
}

/** Invariant check (ACCOUNTING.md §5): cash-form == invariant-form. Both computed. */
function invariant(state, priceByInstrument = {}) {
  const v = valuation(state, priceByInstrument);
  const cashForm = +(state.cash + v.reserved + v.unrealizedPnl).toFixed(2);
  const invariantForm = +(state.startingCapital + state.realizedNetPnl + v.unrealizedPnl).toFixed(2);
  return { ok: Math.abs(cashForm - invariantForm) <= 0.01, cashForm, invariantForm, valuation: v.valuation };
}

// -------------------------------------------------------------- sizing
function sizePosition({ equity: eq, riskPct, entry, stop, instrument }) {
  if (!(eq > 0)) return { ok: false, error: 'equity must be > 0' };
  if (!(riskPct > 0)) return { ok: false, error: 'riskPct must be > 0' };
  if (!(entry > 0) || !(stop > 0)) return { ok: false, error: 'entry and stop required for risk-based sizing' };
  const dist = Math.abs(entry - stop);
  if (!(dist > 0)) return { ok: false, error: 'stop must differ from entry' };
  const riskAmount = eq * riskPct / 100;
  const units = riskAmount / dist;
  return { ok: true, units: +units.toFixed(4), riskAmount: +riskAmount.toFixed(2), stopDistance: +dist.toFixed(6), pipSize: pipSize(instrument || '') };
}

/** Actual planned-risk money for a (filled) position, in ACCOUNT ccy. */
function plannedRiskMoneyFor(p) {
  const q = quoteCcy(p.instrument);
  const dist = Math.abs(p.stop - p.executedEntry) * p.units;
  if (q === ACCOUNT_CCY) return +dist.toFixed(2);
  const f = quotePerAccountCcy(p.instrument, p.executedEntry);
  if (f == null) return null;
  return +(dist * f).toFixed(2);
}

// -------------------------------------------------------------- orders
function submitOrder(state, order, { now = Date.now() } = {}) {
  if (order.side !== 'long' && order.side !== 'short') return { ok: false, error: 'side must be long|short' };
  if (!(order.units > 0)) return { ok: false, error: 'units must be > 0' };
  if (!(order.stop > 0) || !(order.target > 0)) return { ok: false, error: 'stop AND target required — no entry without a defined exit plan' };
  if (order.side === 'long' && !(order.stop < order.entryRef && order.target > order.entryRef)) return { ok: false, error: 'long needs stop < entry < target' };
  if (order.side === 'short' && !(order.stop > order.entryRef && order.target < order.entryRef)) return { ok: false, error: 'short needs target < entry < stop' };
  if (state.emergencyPause?.active) return { ok: false, error: 'emergency pause active — orders blocked' };
  if (state.tradingBlocked && !state.tradingBlocked.acknowledged) return { ok: false, error: state.tradingBlocked.reason };
  if (state.circuitBreaker?.triggered) return { ok: false, error: 'max-drawdown circuit breaker triggered — orders blocked' };
  // Buying power counts OTHER PENDING ORDERS' committed notional (exposure limit, §2 of the
  // directive): a pending order is committed capital until it expires/fills; its notional is
  // entryRef * units. Open positions' reserved notional is already reflected in cash.
  const pendingNotional = state.pendingOrders.filter(o => (o.status || 'pending') === 'pending')
    .reduce((s, o) => s + o.entryRef * o.units, 0);
  const notional = order.entryRef * order.units;
  const buyingPower = Math.max(state.cash, 0) - pendingNotional;
  if (notional > buyingPower + 1e-9) {
    logEvent(state.accountId, 'reject', { stage: 'submit', orderId: order.id, reason: 'buying power', notional: +notional.toFixed(2), buyingPower: +buyingPower.toFixed(2), pendingNotional: +pendingNotional.toFixed(2) });
    return { ok: false, error: `order notional ${notional.toFixed(2)} exceeds buying power ${buyingPower.toFixed(2)} (cash ${state.cash.toFixed(2)} minus pending committed ${pendingNotional.toFixed(2)}; no leverage model — docs/ACCOUNTING.md §7)` };
  }

  const id = order.id || `ORD-${new Date(now).toISOString().replace(/\D/g, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
  // M5.2 §4: idempotent submission — a retry carrying the SAME order id must never
  // create a second order (duplicate-request protection at the engine boundary).
  if (state.pendingOrders.some(o => o.id === id) || state.trades.some(t => t.orderId === id)) {
    logEvent(state.accountId, 'reject', { stage: 'submit', orderId: id, reason: 'duplicate order id (idempotent retry — no second order created)' });
    return { ok: false, error: `order id ${id} already exists — duplicate request refused, no second order created (idempotent)` };
  }
  const rec = {
    id, submittedAt: new Date(now).toISOString(), submittedMs: now,
    strategyId: state.strategyId, instrument: order.instrument, side: order.side,
    units: order.units, entryRef: order.entryRef,
    stop: order.stop, target: order.target,
    scenario: order.scenario || COST_MODEL.defaultScenario,
    status: 'pending',
    plannedRiskMoney: order.plannedRiskMoney ?? null,   // planned $ risk at approval (account ccy)
    plannedRiskPct: order.plannedRiskPct ?? null,      // planned % risk at approval
  };
  state.pendingOrders.push(rec);
  logEvent(state.accountId, 'order-submitted', { orderId: id, instrument: order.instrument, side: order.side, units: order.units, entryRef: order.entryRef, stop: order.stop, target: order.target, plannedRiskMoney: rec.plannedRiskMoney });
  save(state);
  return { ok: true, order: rec };
}

/** normalized, de-duplicated, time-sorted candles for one instrument. */
function normalizeCandles(candles) {
  const seen = new Map();
  for (const c of candles || []) {
    if (!(c.t > 0) || !(c.o > 0) || !(c.h >= 0) || !(c.l >= 0) || !(c.c > 0)) continue;  // malformed bar dropped
    if (seen.has(c.t)) continue;           // duplicate timestamp: first wins (deterministic)
    seen.set(c.t, c);
  }
  return [...seen.values()].sort((a, b) => a.t - b.t);
}

/**
 * Fill pending orders (§4/§5): per-instrument candle map; fills at the first candle
 * OPEN strictly after submission, with per-side costs. Fill-time revalidation:
 * buying power AND actual risk recomputed at the FILL PRICE; unsafe fills are
 * REJECTED (recorded, nothing filled). Ambiguity/stop handling in checkPositions.
 */
function fillOrders(state, candlesByInstrument, { now = Date.now(), guardian = null } = {}) {
  const filled = [], rejected = [], expired = [];
  // M5.2: a quarantined (corrupt-recovered) account is trading-BLOCKED — no fills either
  if (state.tradingBlocked && !state.tradingBlocked.acknowledged) {
    return { filled, expired, rejected: [{ reason: state.tradingBlocked.reason }], tradingBlocked: true };
  }
  for (const o of state.pendingOrders) {
    if (o.status !== 'pending') continue;
    const candles = normalizeCandles(candlesByInstrument?.[o.instrument]);
    if (!candles.length || candles[0].t == null) { /* no data for THIS instrument -> stays pending */ }
    const eligible = candles.filter(c => c.t > o.submittedMs);
    if (!eligible.length) {
      if (now - o.submittedMs > 48 * 3600e3) {
        o.status = 'expired';
        o.note = 'no eligible candle within 48h (closure/missing data) — order expired, never filled on fabricated data';
        expired.push({ id: o.id });
        logEvent(state.accountId, 'expire', { orderId: o.id, reason: '48h without eligible candle' });
      }
      continue;
    }
    const c = eligible[0];
    const pip = pipSize(o.instrument);
    const raw = c.o;
    const executedEntry = execPrice(o.side, raw, o.scenario, pip);
    const q = quoteCcy(o.instrument);
    let f = 1;
    if (q !== ACCOUNT_CCY) {
      const conv = quotePerAccountCcy(o.instrument, executedEntry);
      if (conv == null) {
        o.status = 'rejected'; o.note = `unsupported quote-currency conversion (${q} -> ${ACCOUNT_CCY}) — trade refused, rate NOT invented`;
        rejected.push({ id: o.id, reason: o.note });
        logEvent(state.accountId, 'reject', { stage: 'fill', orderId: o.id, reason: 'unsupported-conversion', quoteCcy: q });
        continue;
      }
      f = conv;
    }
    const notional = +(raw * o.units).toFixed(2);
    // FILL-TIME REVALIDATION 1: buying power at fill price
    if (notional > Math.max(state.cash, 0) + 1e-9) {
      o.status = 'rejected'; o.note = `fill rejected — notional ${notional} exceeds buying power ${Math.max(state.cash, 0).toFixed(2)} at the fill price (gap)`;
      rejected.push({ id: o.id, reason: o.note });
      logEvent(state.accountId, 'reject', { stage: 'fill', orderId: o.id, reason: 'buying power', notional });
      continue;
    }
    // FILL-TIME REVALIDATION 2: actual risk at fill price (never the submitted estimate)
    const actualRiskMoney = +Math.abs(executedEntry - o.stop) * o.units * f > 0 ? +(Math.abs(executedEntry - o.stop) * o.units * f).toFixed(2) : 0;
    const equityNow = equity(state).value;
    const actualRiskPct = equityNow > 0 ? +(actualRiskMoney / equityNow * 100).toFixed(4) : null;
    if (guardian) {
      const g = guardian({
        stage: 'fill', side: o.side, instrument: o.instrument, units: o.units,
        entry: executedEntry, stop: o.stop, target: o.target,
        actualRiskMoney, actualRiskPct, equity: equityNow,
        openPositions: state.positions, pendingOrders: state.pendingOrders.filter(x => x.status === 'pending' && x.id !== o.id),
        dailyLoss: state.dailyLoss, nowMs: now, state,
      });
      if (g && g.vetoed) {
        o.status = 'rejected'; o.note = `fill rejected at revalidation — ${g.forcedReason}`;
        rejected.push({ id: o.id, reason: o.note, actualRiskMoney, actualRiskPct });
        logEvent(state.accountId, 'reject', { stage: 'fill-revalidation', orderId: o.id, reason: g.forcedReason, actualRiskMoney, actualRiskPct });
        continue;
      }
    }
    const position = {
      orderId: o.id, openedAt: new Date(c.t).toISOString(), openedMs: c.t,
      instrument: o.instrument, side: o.side, units: o.units,
      rawEntry: raw, executedEntry, stop: o.stop, target: o.target, scenario: o.scenario,
      entryNote: `simulated fill at next-candle open ${raw} + per-side costs (${o.scenario}) — NOT an executable price`,
      reserved: +(raw * o.units).toFixed(2),                     // reserved on RAW notional
      plannedRiskMoney: actualRiskMoney, plannedRiskPct: actualRiskPct,
      quoteCcy: q,
    };
    state.cash = +(state.cash - position.reserved).toFixed(2);
    state.positions.push(position);
    o.status = 'filled'; o.filledAt = position.openedAt; o.fillPrice = executedEntry; o.rawFillPrice = raw;
    filled.push({ id: o.id, rawFillPrice: raw, fillPrice: executedEntry, candleT: c.t, actualRiskMoney, actualRiskPct });
    logEvent(state.accountId, 'fill', { orderId: o.id, instrument: o.instrument, rawFillPrice: raw, fillPrice: executedEntry, units: o.units, actualRiskMoney, actualRiskPct, candleT: c.t });
  }
  save(state);
  return { filled, rejected, expired };
}

/** Close one position — the SINGLE accounting path for every close kind. */
function closePositionInternal(state, p, rawExit, note, { now = Date.now(), ambiguous = false, manual = false } = {}) {
  const pip = pipSize(p.instrument);
  const sc = COST_MODEL.scenarios[p.scenario] || COST_MODEL.scenarios[COST_MODEL.defaultScenario];
  const q = quoteCcy(p.instrument);
  let f = 1;
  if (q !== ACCOUNT_CCY) {
    const conv = quotePerAccountCcy(p.instrument, rawExit);   // conversion at the EXIT price
    if (conv == null) return { ok: false, error: `unsupported quote-currency conversion (${q} -> ${ACCOUNT_CCY}) — close refused, rate NOT invented` };
    f = conv;
  }
  // executed exit pays per-side costs (short closes by buying back at the ask-equivalent)
  const executedExit = execPrice(p.side === 'long' ? 'short' : 'long', rawExit, p.scenario, pip);
  const sigma = p.side === 'long' ? 1 : -1;
  // ACCOUNTING.md §3 — decompose from RAW prices; costs exactly once
  const grossMarketPnl = +(sigma * (rawExit - p.rawEntry) * p.units).toFixed(2);
  const spreadCost = +(sc.spreadPips * pip * p.units).toFixed(4);
  const slippageCost = +(2 * sc.slippagePips * pip * p.units).toFixed(4);
  const commission = +(2 * sc.commissionPct * (p.rawEntry * p.units)).toFixed(4);
  const netPnlQuote = +(grossMarketPnl - spreadCost - slippageCost - commission).toFixed(2);
  const netPnlAccount = +(netPnlQuote * f).toFixed(2);
  // reconciliation: net must equal σ*(executedExit - executedEntry)*U in quote ccy
  const direct = +(sigma * (executedExit - p.executedEntry) * p.units).toFixed(2);

  // realized daily-loss bookkeeping (ACCOUNTING.md §8): SOD equity persisted per UTC day
  const day = new Date(now).toISOString().slice(0, 10);
  if (!state.dailyLoss[day]) {
    const sodEq = equity(state).value;          // first touch of the UTC day fixes the reference
    state.dailyLoss[day] = { sodEquity: sodEq, realizedLossMoney: 0, realizedLossPct: 0 };
  }
  if (netPnlAccount < 0) {
    state.dailyLoss[day].realizedLossMoney = +(state.dailyLoss[day].realizedLossMoney + (-netPnlAccount)).toFixed(2);
    state.dailyLoss[day].realizedLossPct = +(state.dailyLoss[day].realizedLossMoney / state.dailyLoss[day].sodEquity * 100).toFixed(4);
  }

  state.cash = +(state.cash + p.reserved + netPnlAccount).toFixed(2);
  state.realizedNetPnl = +(state.realizedNetPnl + netPnlAccount).toFixed(2);
  const trade = {
    orderId: p.orderId, instrument: p.instrument, side: p.side, units: p.units,
    rawEntry: p.rawEntry, executedEntry: p.executedEntry,
    rawExit: +rawExit.toFixed(6), executedExit: +executedExit.toFixed(6),
    grossMarketPnl, spreadCost, slippageCost, commission,
    netPnlQuote: q === ACCOUNT_CCY ? netPnlAccount : netPnlQuote, quoteCcy: q,
    netPnl: netPnlAccount, accountCcy: ACCOUNT_CCY, conversionFactor: +f.toFixed(6),
    plannedRiskMoney: p.plannedRiskMoney ?? null, plannedRiskPct: p.plannedRiskPct ?? null,
    remainingRisk: null,   // filled by callers (stop) with residual risk after close
    openedAt: p.openedAt, closedAt: new Date(now).toISOString(), scenario: p.scenario,
    note, ambiguous: !!ambiguous, manual: !!manual,
    costBasis: p.entryNote,
    reconciliationDelta: +(Math.abs(netPnlQuote - direct) * f).toFixed(4),   // must be ~0 (tested)
  };
  state.trades.push(trade);
  state.positions = state.positions.filter(x => x.orderId !== p.orderId);
  logEvent(state.accountId, 'close', { orderId: p.orderId, kind: ambiguous ? 'ambiguous' : manual ? 'manual' : 'auto', rawExit: +rawExit.toFixed(6), executedExit: trade.executedExit, netPnl: netPnlAccount, grossMarketPnl, spreadCost, slippageCost, commission, day });
  return { ok: true, trade };
}

/**
 * Check open positions against per-instrument candles (§4/§5).
 * - opening candle itself is checked (stop/target on the fill bar),
 * - gap-through-stop fills at the open (worse), labelled, and the risk OVERRUN recorded,
 * - stop+target both touched in one candle -> CONSERVATIVE stop, ambiguity recorded.
 */
function checkPositions(state, candlesByInstrument, { now = Date.now() } = {}) {
  const closed = [], deferred = [];
  for (const p of [...state.positions]) {
    const candles = normalizeCandles(candlesByInstrument?.[p.instrument]).filter(c => c.t >= p.openedMs);   // INCLUDES the opening candle
    if (!candles.length) continue;
    const pip = pipSize(p.instrument);

    let exit = null, note = null, ambiguous = false;
    for (const c of candles) {
      const isFillBar = c.t === p.openedMs;
      // opening-candle semantics: the fill happened AT the open of this bar; stop/target
      // events WITHIN the same bar are genuine (price traded through them after the fill).
      // Bar-range semantics: if the ENTIRE bar range is beyond the stop, the position never
      // traded at the stop — the exit is the OPEN (worse than the stop price, conservative).
      const stopHit = p.side === 'long' ? c.l <= p.stop : c.h >= p.stop;
      const targetHit = p.side === 'long' ? c.h >= p.target : c.l <= p.target;
      const wholeBarBeyondStop = p.side === 'long' ? (c.h <= p.stop) : (c.l >= p.stop);
      const openBeyondStop = p.side === 'long' ? c.o <= p.stop : c.o >= p.stop;
      if (wholeBarBeyondStop) {
        exit = c.o; note = 'gap through stop — entire bar beyond the stop, filled at the candle open (worse than planned), conservatively'; break;
      }
      if (openBeyondStop && !(isFillBar && c.o === p.rawEntry)) {
        exit = c.o; note = 'gap through stop — filled at the candle open (worse than planned), conservatively'; break;
      }
      if (stopHit && targetHit) {
        exit = p.stop; ambiguous = true;
        note = 'AMBIGUOUS candle: stop and target both touched intrabar, order unknowable — CONSERVATIVE stop resolution'; break;
      }
      if (stopHit) { exit = p.stop; note = isFillBar ? 'stop touched INSIDE the opening candle — closed on the fill bar' : 'stop touched — simulated exit at stop'; break; }
      if (targetHit) { exit = p.target; note = isFillBar ? 'target touched INSIDE the opening candle — closed on the fill bar' : 'target touched — simulated exit at target'; break; }
    }
    if (exit == null) {
      if (now - p.openedMs > 30 * 86400e3) { exit = candles[candles.length - 1].c; note = 'position open >30 days — force-closed at last close (labelled)'; }
      else continue;
    }
    const res = closePositionInternal(state, p, exit, note, { now, ambiguous });
    if (!res.ok) { deferred.push({ orderId: p.orderId, reason: res.error }); continue; }
    // gap risk-overrun: actual loss exceeded planned risk -> recorded on the trade
    if (/gap/.test(note) && p.plannedRiskMoney != null) {
      const actualLoss = -res.trade.netPnl;
      if (actualLoss > p.plannedRiskMoney) {
        res.trade.remainingRisk = +(actualLoss - p.plannedRiskMoney).toFixed(2);
        res.trade.note += ` — RISK OVERRUN: loss ${actualLoss.toFixed(2)} exceeded planned ${p.plannedRiskMoney.toFixed(2)} by ${res.trade.remainingRisk}`;
        logEvent(state.accountId, 'risk-overrun', { orderId: p.orderId, planned: p.plannedRiskMoney, actual: +actualLoss.toFixed(2), overrun: res.trade.remainingRisk });
      }
    }
    closed.push(res.trade);
  }

  // circuit breaker on marked equity if marks provided; else realized-only check
  const eq = equity(state, marksFromCandles(candlesByInstrument)).value;
  if (!state.circuitBreaker.triggered && eq < state.startingCapital * 0.8) {
    state.circuitBreaker = { triggered: true, reason: `equity ${eq.toFixed(2)} < 80% of starting capital — max-drawdown circuit breaker (persisted; restart does NOT clear it)`, at: new Date(now).toISOString() };
    logEvent(state.accountId, 'breaker', { equity: eq, threshold: +(state.startingCapital * 0.8).toFixed(2) });
  }
  snapshotEquity(state, candlesByInstrument, now);
  save(state);
  return { closed, deferred, equity: eq };
}

/** last close per instrument as marks (a candle's close is a legitimately observed price). */
function marksFromCandles(candlesByInstrument) {
  const marks = {};
  for (const [inst, cs] of Object.entries(candlesByInstrument || {})) {
    const norm = normalizeCandles(cs);
    if (norm.length) marks[inst] = norm[norm.length - 1].c;
  }
  return marks;
}

/** Manual close at a provided price (simulated). */
function closePosition(state, orderId, closePrice, { now = Date.now() } = {}) {
  const p = state.positions.find(x => x.orderId === orderId);
  if (!p) return { ok: false, error: 'no such open position' };
  if (!(closePrice > 0)) return { ok: false, error: 'close price required (never fabricated)' };
  const res = closePositionInternal(state, p, closePrice, 'manual simulated close at provided price (per-side costs applied)', { now, manual: true });
  if (res.ok) snapshotEquity(state, {}, now), save(state);
  return res;
}

function snapshotEquity(state, priceByInstrument = {}, now = Date.now()) {
  const e = equity(state, priceByInstrument);
  state.equityHistory.push({ at: new Date(now).toISOString(), equity: e.value, valuation: e.valuation });
  if (state.equityHistory.length > 5000) state.equityHistory = state.equityHistory.slice(-5000);
}

/** Peak-to-trough drawdown from persisted equity history (marked snapshots only). */
function drawdown(state) {
  const snaps = state.equityHistory.filter(h => h.valuation !== 'partial');
  if (!snaps.length) return { maxDrawdown: null, peak: null, trough: null, reason: 'no marked snapshots yet' };
  let peak = state.startingCapital, mdd = 0, trough = null;
  for (const h of snaps) {
    peak = Math.max(peak, h.equity);
    if (peak - h.equity > mdd) { mdd = peak - h.equity; trough = h.equity; }
  }
  return { maxDrawdown: +mdd.toFixed(2), peak: +peak.toFixed(2), trough };
}

/** Daily loss summary (ACCOUNTING.md §8): realized + unrealized separated. */
function dailyLossSummary(state, priceByInstrument = {}, now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  const rec = state.dailyLoss[day] || null;
  const eq = equity(state, priceByInstrument);
  const unrealizedLoss = eq.unrealizedPnl < 0 ? -eq.unrealizedPnl : 0;
  return {
    day, sodEquity: rec?.sodEquity ?? null,
    realizedLossMoney: rec?.realizedLossMoney ?? 0,
    realizedLossPct: rec?.realizedLossPct ?? 0,
    unrealizedLossMoney: +unrealizedLoss.toFixed(2),
    totalEquity: eq.value, valuation: eq.valuation,
    note: 'realized and unrealized losses are tracked separately; unrealized does NOT consume the realized daily cap but is displayed beside it',
  };
}

/** Performance summary (§8) — simulated trades only; costs decomposed. */
function performance(state, priceByInstrument = {}) {
  const t = state.trades;
  const eq = equity(state, priceByInstrument);
  if (!t.length) return { trades: 0, equity: eq.value, valuation: eq.valuation, note: 'no closed trades yet — nothing claimed' };
  const wins = t.filter(x => x.netPnl > 0), losses = t.filter(x => x.netPnl <= 0);
  const net = +t.reduce((s, x) => s + x.netPnl, 0).toFixed(2);
  const grossSum = +t.reduce((s, x) => s + x.grossMarketPnl, 0).toFixed(2);
  const spreadSum = +t.reduce((s, x) => s + (x.spreadCost || 0), 0).toFixed(4);
  const slipSum = +t.reduce((s, x) => s + (x.slippageCost || 0), 0).toFixed(4);
  const commSum = +t.reduce((s, x) => s + (x.commission || 0), 0).toFixed(4);
  const dd = drawdown(state);
  const gp = wins.reduce((s, x) => s + x.netPnl, 0);
  const gl = -losses.reduce((s, x) => s + x.netPnl, 0);
  return {
    trades: t.length, wins: wins.length, losses: losses.length,
    startingCapital: state.startingCapital, equity: eq.value, valuation: eq.valuation,
    netReturnPct: +(net / state.startingCapital * 100).toFixed(4),
    netPnl: net, grossMarketPnl: grossSum,
    costs: { spread: spreadSum, slippage: slipSum, commission: commSum, total: +(spreadSum + slipSum + commSum).toFixed(4) },
    winRate: +(wins.length / t.length).toFixed(4),
    avgWin: wins.length ? +(gp / wins.length).toFixed(2) : null,
    avgLoss: losses.length ? +(-gl / losses.length).toFixed(2) : null,
    expectancy: +(net / t.length).toFixed(2),
    profitFactor: gl > 0 ? +(gp / gl).toFixed(3) : gp > 0 ? 'inf' : null,
    maxDrawdown: dd.maxDrawdown,
    ambiguousClosures: t.filter(x => x.ambiguous).length,
    costScenario: COST_MODEL.defaultScenario,
    legacyTrades: t.filter(x => x.legacy).length,
    note: 'SIMULATED TRADES ONLY — separate from forward observations, backtests and synthetic tests; costs are assumed scenarios, not measurements',
  };
}

/** Account reset: NEW account id; old file untouched (§3). */
function resetAccount(oldState, opts = {}) {
  const newId = `${(opts.prefix || oldState.strategyId)}-${Date.now().toString(36)}`;
  const fresh = blank(newId, { ...opts, startingCapital: opts.startingCapital ?? oldState.startingCapital });
  fresh.resetFrom = { accountId: oldState.accountId, trades: oldState.trades.length, preserved: true };
  logEvent(oldState.accountId, 'reset', { newAccountId: newId, tradesPreserved: oldState.trades.length });
  save(fresh);
  return fresh;
}

/** Emergency pause setter — persisted; restart keeps it (§3). */
function setPause(state, { active, reason }, now = Date.now()) {
  state.emergencyPause = { active: !!active, reason: reason || null, at: new Date(now).toISOString() };
  logEvent(state.accountId, 'pause', { active: !!active, reason: reason || null });
  save(state);
  return state.emergencyPause;
}

/** Read a raw account state WITHOUT the mutex (read-only viewers). */
function loadReadOnly(accountId, opts = {}) { return load(accountId, opts); }

module.exports = {
  load, save, submitOrder, fillOrders, checkPositions, closePosition,
  equity, valuation, invariant, sizePosition, execPrice, pipSize, quoteCcy, quotePerAccountCcy,
  plannedRiskMoneyFor, performance, resetAccount, snapshotEquity, drawdown, dailyLossSummary,
  setPause, withAccount, normalizeCandles, marksFromCandles, loadReadOnly,
  COST_MODEL, ACCOUNT_DEFAULTS, ACCOUNT_CCY, fileFor,
};
