/**
 * MONEYPULATOR M5 — Demo portfolio engine (directive §3, §4).
 *
 * Fully simulated account, \$10,000 default starting capital. PERSISTENT JSON state
 * (data/portfolios/<accountId>.json) with safe restart recovery: every mutation is
 * written synchronously; a corrupted file falls back to a labelled recovery state.
 *
 * §3 features: cash balance, open/closed positions, pending simulated orders,
 * realized + unrealized P/L, equity history, position sizing (risk-% of equity),
 * spread/slippage/commission assumptions (documented, labelled), stop-loss and
 * take-profit simulation, trade history, account reset via NEW account id
 * (old history preserved).
 *
 * §4 execution honesty:
 *   - Never fills with information unavailable at decision time: a pending order
 *     created at t fills ONLY on candles with t > decision time, at the FIRST ELIGIBLE
 *     price (next candle open), NEVER the decision-time close.
 *   - Spread/slippage modelled EXPLICITLY (see COST_MODEL below) — labelled
 *     "simulated prices on an assumed cost model", never claimed executable.
 *   - Gaps: fills at the actual candle open (gap included); a stop gap-through is
 *     filled at the OPEN, not the stop price (worse than planned — conservative).
 *   - Missing/partial candles: orders stay PENDING, never filled on fabricated data.
 *   - Market closure / stale feed: guardian blocks entry (lib/paper-guardian).
 *   - Duplicate fills after retries/restarts: order ids are unique; a fill is
 *     idempotent per order id (fillOrder twice -> second call no-op).
 *   - Intrabar stop+target in the SAME candle with unknown order -> AMBIGUOUS:
 *     resolved CONSERVATIVELY to the stop (loss taken), ambiguity recorded.
 *   - Bid/ask unavailable on the keyless feed -> costs are EXPLICIT SCENARIOS:
 *     gross vs net kept separate everywhere.
 *   - Live-money execution: architecturally impossible — no broker interface exists.
 *
 * STRATEGY ISOLATION: each strategy gets its own portfolio file; no cross-contamination.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'data', 'portfolios');
if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true });

/** Documented cost model — ASSUMPTIONS, labelled, not measurements (§4/§12). */
const COST_MODEL = {
  model: 'fixed-pip scenario (no bid/ask available on keyless feed)',
  scenarios: {
    gross:       { spreadPips: 0,    slippagePips: 0,    commissionPct: 0 },
    retail:      { spreadPips: 1.0,  slippagePips: 0.5,  commissionPct: 0 },
    pessimistic: { spreadPips: 2.0,  slippagePips: 1.0,  commissionPct: 0 },
  },
  defaultScenario: 'retail',
  pip: { fx5digit: 0.0001, jpy3digit: 0.01, equity: 0.01 },
  note: 'SIMULATED prices on an ASSUMED cost model — research observation only, NOT executable profit',
};

/** Risk/limits defaults for the paper account (simulation defaults, NOT guaranteed limits). */
const ACCOUNT_DEFAULTS = {
  startingCapital: 10000,
  riskPerTradePct: 0.5,       // planned risk per trade, % of equity
  maxDailyPlannedLossPct: 2,  // planned; gaps/slippage can exceed
  maxConcurrentPositions: 3,
  maxAggregatePlannedRiskPct: 1.5,
};

function fileFor(accountId) { return path.join(DIR, `${accountId}.json`); }

/** Load or create a portfolio. Corrupted JSON -> labelled recovery (no fabrication). */
function load(accountId, opts = {}) {
  const f = fileFor(accountId);
  let recovered = false, errText = 'parse error';
  if (fs.existsSync(f)) {
    try {
      const st = JSON.parse(fs.readFileSync(f, 'utf8'));
      return { ok: true, state: hydrate(st) };
    } catch (e) { recovered = true; errText = e?.message || 'parse error'; }   // fall through to fresh + recovery note
  }
  const state = blank(accountId, opts);
  if (recovered) state.recoveryNote = `previous state file was corrupt (${errText}) — account re-initialized at starting capital; prior trades are NOT claimed`;
  save(state);
  return { ok: true, state, recovered };
}

function blank(accountId, opts = {}) {
  return {
    accountId,
    createdAt: new Date().toISOString(),
    strategyId: opts.strategyId || 'manual',
    startingCapital: opts.startingCapital ?? ACCOUNT_DEFAULTS.startingCapital,
    cash: opts.startingCapital ?? ACCOUNT_DEFAULTS.startingCapital,
    positions: [],          // open positions
    pendingOrders: [],      // orders awaiting a fill (simulated)
    trades: [],              // closed trade history
    equityHistory: [],      // [{ at, equity }] snapshots
    dailyPlannedLoss: {},   // UTC date -> planned loss pct realized that day
    circuitBreaker: { triggered: false, reason: null, at: null },
    emergencyPause: { active: false, reason: null, at: null },
    versions: { portfolio: 'm5-portfolio/1' },
    costModel: COST_MODEL,
  };
}

function save(state) {
  fs.writeFileSync(fileFor(state.accountId), JSON.stringify(state));
  return state;
}

function hydrate(st) {
  // restart recovery: structural defaults for older/partial files
  st.positions = st.positions || [];
  st.pendingOrders = st.pendingOrders || [];
  st.trades = st.trades || [];
  st.equityHistory = st.equityHistory || [];
  st.dailyPlannedLoss = st.dailyPlannedLoss || {};
  st.circuitBreaker = st.circuitBreaker || { triggered: false, reason: null, at: null };
  st.emergencyPause = st.emergencyPause || { active: false, reason: null, at: null };
  return st;
}

function pipSize(instrument) {
  if (/JPY/i.test(instrument)) return COST_MODEL.pip.jpy3digit;
  if (/(XAU|GOLD|WTI|OIL|BRENT|SILVER|GOLD)/i.test(instrument)) return 0.1;
  if (/(SPX|NDX|DJI|(^|[^A-Z])IX)/i.test(instrument)) return 0.1;
  return COST_MODEL.pip.fx5digit;
}

/** Position sizing (§3): units = riskAmount / stopDistance — the risk-based classic. */
function sizePosition({ equity, riskPct, entry, stop, instrument }) {
  if (!(equity > 0)) return { ok: false, error: 'equity must be > 0' };
  if (!(riskPct > 0)) return { ok: false, error: 'riskPct must be > 0' };
  if (!(entry > 0) || !(stop > 0)) return { ok: false, error: 'entry and stop required for risk-based sizing' };
  const dist = Math.abs(entry - stop);
  if (!(dist > 0)) return { ok: false, error: 'stop must differ from entry' };
  const riskAmount = equity * riskPct / 100;
  const units = riskAmount / dist;
  return { ok: true, units: +units.toFixed(6), riskAmount: +riskAmount.toFixed(2), stopDistance: +dist.toFixed(6), pipSize: pipSize(instrument || '') };
}

/** Simulated fill price for a given direction: apply spread+slippage per scenario. */
function simFillPrice(side, price, scenario, pip) {
  const s = COST_MODEL.scenarios[scenario] || COST_MODEL.scenarios.retail;
  const cost = (s.spreadPips / 2 + s.slippagePips) * pip;   // half-spread each side + slippage
  // long pays up, short sells down (conservative both ways)
  return +(side === 'long' ? price + cost : price - cost).toFixed(6);
}

/**
 * Submit a simulated order (§3). The order is PENDING — never filled at the decision
 * price. It fills on the first candle with t > decisionMs (the next eligible price),
 * at that candle's OPEN +/- simulated costs. Requires a stop AND target (exit plan —
 * guardian enforces; double-checked here).
 */
function submitOrder(state, order, { now = Date.now() } = {}) {
  if (!state) throw new Error('state required');
  if (order.side !== 'long' && order.side !== 'short') return { ok: false, error: 'side must be long|short' };
  if (!(order.units > 0)) return { ok: false, error: 'units must be > 0' };
  if (!(order.stop > 0) || !(order.target > 0)) return { ok: false, error: 'stop AND target required — no entry without a defined exit plan' };
  if (order.side === 'long' && !(order.stop < order.entryRef && order.target > order.entryRef)) return { ok: false, error: 'long needs stop < entry < target' };
  if (order.side === 'short' && !(order.stop > order.entryRef && order.target < order.entryRef)) return { ok: false, error: 'short needs target < entry < stop' };
  if (state.emergencyPause?.active) return { ok: false, error: 'emergency pause active — orders blocked' };
  if (state.circuitBreaker?.triggered) return { ok: false, error: 'max-drawdown circuit breaker triggered — orders blocked' };

  const id = order.id || `ORD-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
  const rec = {
    id, submittedAt: new Date(now).toISOString(), submittedMs: now,
    strategyId: state.strategyId, instrument: order.instrument, side: order.side,
    units: order.units, entryRef: order.entryRef,        // decision-time reference price (NOT a fill)
    stop: order.stop, target: order.target,
    scenario: order.scenario || COST_MODEL.defaultScenario,
    status: 'pending',                                     // pending -> filled | rejected | expired
    plannedRisk: order.plannedRisk || null,
  };
  state.pendingOrders.push(rec);
  save(state);
  return { ok: true, order: rec };
}

/**
 * Fill pending orders against new candles (§4). IDEMPOTENT per order id: a filled or
 * rejected order is never re-filled (duplicate retries/restarts are no-ops).
 * Fill rule: first candle with t > submittedMs; price = that candle's OPEN + costs.
 * Orders older than 48h without an eligible candle -> expired (recorded, not filled).
 */
function fillOrders(state, candles, { now = Date.now() } = {}) {
  const filled = [], rejected = [], expired = [];
  for (const o of state.pendingOrders) {
    if (o.status !== 'pending') continue;                     // idempotence guard
    const eligible = (candles || []).filter(c => c.t > o.submittedMs);
    if (!eligible.length) {
      if (now - o.submittedMs > 48 * 3600e3) {
        o.status = 'expired';
        o.note = 'no eligible candle within 48h (closure/missing data) — order expired, never filled on fabricated data';
        expired.push({ id: o.id });
      }
      continue;                                               // stays pending — missing data is NOT a fill
    }
    const c = eligible[0];                                    // next eligible price: first candle open
    const pip = pipSize(o.instrument);
    const fillPrice = simFillPrice(o.side, c.o, o.scenario, pip);
    const position = {
      orderId: o.id, openedAt: new Date(c.t).toISOString(), openedMs: c.t,
      instrument: o.instrument, side: o.side, units: o.units,
      entry: fillPrice, stop: o.stop, target: o.target, scenario: o.scenario,
      entryNote: `simulated fill at next-candle open ${c.o} +/- assumed costs (${o.scenario}) — NOT an executable price`,
      notional: +(fillPrice * o.units).toFixed(2),
    };
    state.cash = +(state.cash - position.notional).toFixed(2);   // notional debited at entry (FX-style unit accounting)
    state.positions.push(position);
    o.status = 'filled'; o.filledAt = position.openedAt; o.fillPrice = fillPrice;
    filled.push({ id: o.id, fillPrice, candleT: c.t });
  }
  save(state);
  return { filled, rejected, expired };
}

/**
 * Check open positions against candles for stop/target (§4). AMBIGUOUS candles
 * (stop and target both touched inside ONE candle, order unknowable) resolve
 * CONSERVATIVELY to the STOP; the ambiguity is recorded on the trade.
 * Gap-through: if the candle OPEN is already beyond the stop, filled at the open.
 */
function checkPositions(state, candles, { now = Date.now() } = {}) {
  const closed = [];
  for (const p of [...state.positions]) {
    const after = (candles || []).filter(c => c.t > p.openedMs);
    if (!after.length) continue;
    const pip = pipSize(p.instrument);
    const sc = COST_MODEL.scenarios[p.scenario] || COST_MODEL.scenarios.retail;
    const exitCostPips = sc.spreadPips / 2 + sc.slippagePips;

    let exit = null, note = null, ambiguous = false;
    for (const c of after) {
      const stopHit = p.side === 'long' ? c.l <= p.stop : c.h >= p.stop;
      const targetHit = p.side === 'long' ? c.h >= p.target : c.l <= p.target;
      const openBeyondStop = p.side === 'long' ? c.o <= p.stop : c.o >= p.stop;
      if (openBeyondStop) { exit = simFillPrice(p.side === 'long' ? 'short' : 'long', c.o, p.scenario, pip); note = 'gap through stop — filled at the candle open (worse than planned), conservatively'; break; }
      if (stopHit && targetHit) {
        exit = p.side === 'long' ? p.stop - exitCostPips * pip : p.stop + exitCostPips * pip;
        ambiguous = true; note = 'AMBIGUOUS candle: stop and target both touched intrabar, order unknowable — CONSERVATIVE stop resolution'; break;
      }
      if (stopHit) { exit = p.side === 'long' ? p.stop - exitCostPips * pip : p.stop + exitCostPips * pip; note = 'stop touched — simulated exit at stop (net of assumed costs)'; break; }
      if (targetHit) { exit = p.side === 'long' ? p.target - exitCostPips * pip : p.target + exitCostPips * pip; note = 'target touched — simulated exit at target (net of assumed costs)'; break; }
    }
    if (exit == null) {
      // manual close path (closePosition) handles open positions; here: nothing yet
      if (now - p.openedMs > 30 * 86400e3) { exit = simFillPrice(p.side === 'long' ? 'short' : 'long', after[after.length - 1].c, p.scenario, pip); note = 'position open >30 days — force-closed at last close (labelled)'; }
      else continue;
    }

    const gross = p.side === 'long' ? (exit - p.entry) * p.units : (p.entry - exit) * p.units;
    const commission = 0;   // scenarios carry commissionPct=0 — costs via spread+slippage only
    const net = gross;
    state.cash = +(state.cash + p.notional + net).toFixed(2);   // notional released + net P/L
    // planned daily loss accounting (simulation bookkeeping)
    const day = new Date(now).toISOString().slice(0, 10);
    if (net < 0) state.dailyPlannedLoss[day] = +((state.dailyPlannedLoss[day] || 0) + (-net / state.equity || 0)).toFixed(4);

    const trade = {
      orderId: p.orderId, instrument: p.instrument, side: p.side, units: p.units,
      entry: p.entry, exit: +exit.toFixed(6), grossPnl: +gross.toFixed(2), netPnl: +net.toFixed(2), commission,
      openedAt: p.openedAt, closedAt: new Date(now).toISOString(), scenario: p.scenario, note, ambiguous: !!ambiguous,
      costBasis: p.entryNote,
    };
    state.trades.push(trade);
    state.positions = state.positions.filter(x => x.orderId !== p.orderId);
    closed.push(trade);
  }
  // drawdown circuit breaker (simulation): equity below 80% of starting capital
  const eq = equity(state);
  if (!state.circuitBreaker.triggered && eq < state.startingCapital * 0.8) {
    state.circuitBreaker = { triggered: true, reason: `equity ${eq.toFixed(2)} < 80% of starting capital — max-drawdown circuit breaker (simulation guard; planned-loss caps are NOT guarantees)`, at: new Date(now).toISOString() };
  }
  snapshotEquity(state, now);
  save(state);
  return { closed, equity: eq };
}

/** Manual close at the last known close (simulated) — used by demo-trading mode. */
function closePosition(state, orderId, closePrice, { now = Date.now() } = {}) {
  const p = state.positions.find(x => x.orderId === orderId);
  if (!p) return { ok: false, error: 'no such open position' };
  const pip = pipSize(p.instrument);
  const exit = simFillPrice(p.side === 'long' ? 'short' : 'long', closePrice, p.scenario, pip);
  const gross = p.side === 'long' ? (exit - p.entry) * p.units : (p.entry - exit) * p.units;
  state.cash = +(state.cash + p.notional + gross).toFixed(2);   // notional released + P/L
  const trade = {
    orderId, instrument: p.instrument, side: p.side, units: p.units,
    entry: p.entry, exit: +exit.toFixed(6), grossPnl: +gross.toFixed(2), netPnl: +gross.toFixed(2), commission: 0,
    openedAt: p.openedAt, closedAt: new Date(now).toISOString(), scenario: p.scenario,
    note: 'manual simulated close at provided close price +/- assumed costs', ambiguous: false, costBasis: p.entryNote,
  };
  state.trades.push(trade);
  state.positions = state.positions.filter(x => x.orderId !== orderId);
  snapshotEquity(state, now);
  save(state);
  return { ok: true, trade };
}

function markToMarket(state, priceByInstrument) {
  let unrealized = 0;
  for (const p of state.positions) {
    const px = priceByInstrument[p.instrument];
    if (px == null) continue;   // missing quote -> position simply not marked (never fabricated)
    unrealized += p.side === 'long' ? (px - p.entry) * p.units : (p.entry - px) * p.units;
  }
  return +unrealized.toFixed(2);
}

function equity(state) { return +(state.cash + markToMarket(state, {})).toFixed(2); }   // realized-only equity (unrealized needs live marks)
function equityWith(state, priceByInstrument) { return +(state.cash + markToMarket(state, priceByInstrument)).toFixed(2); }

function snapshotEquity(state, now = Date.now()) {
  state.equityHistory.push({ at: new Date(now).toISOString(), equity: equity(state) });
  if (state.equityHistory.length > 5000) state.equityHistory = state.equityHistory.slice(-5000);
}

/** Performance summary (§8) — simulated trades only, never merged with other classes. */
function performance(state) {
  const t = state.trades;
  const eq = equity(state);
  if (!t.length) return { trades: 0, note: 'no closed trades yet — nothing claimed' };
  const wins = t.filter(x => x.netPnl > 0), losses = t.filter(x => x.netPnl <= 0);
  const net = +t.reduce((s, x) => s + x.netPnl, 0).toFixed(2);
  const grossSum = +t.reduce((s, x) => s + x.grossPnl, 0).toFixed(2);
  let peak = 0, cum = 0, mdd = 0;
  for (const x of t) { cum += x.netPnl; peak = Math.max(peak, cum); mdd = Math.max(mdd, peak - cum); }
  const gp = wins.reduce((s, x) => s + x.netPnl, 0);
  const gl = -losses.reduce((s, x) => s + x.netPnl, 0);
  return {
    trades: t.length, wins: wins.length, losses: losses.length,
    startingCapital: state.startingCapital, equity: eq, netReturnPct: +(net / state.startingCapital * 100).toFixed(4),
    netPnl: net, grossPnl: grossSum, costsPct: null,
    winRate: +(wins.length / t.length).toFixed(4),
    avgWin: wins.length ? +(gp / wins.length).toFixed(2) : null,
    avgLoss: losses.length ? +(-gl / losses.length).toFixed(2) : null,
    expectancy: +(net / t.length).toFixed(2),
    profitFactor: gl > 0 ? +(gp / gl).toFixed(3) : gp > 0 ? 'inf' : null,
    maxDrawdown: +mdd.toFixed(2),
    ambiguousClosures: t.filter(x => x.ambiguous).length,
    costScenario: COST_MODEL.defaultScenario,
    note: 'SIMULATED TRADES ONLY — separate from forward observations, backtests and synthetic tests; costs are assumed scenarios, not measurements',
  };
}

/** Account reset (§3): returns a NEW account id; old file/history untouched. */
function resetAccount(oldState, opts = {}) {
  const newId = `${(opts.prefix || oldState.strategyId)}-${Date.now().toString(36)}`;
  const fresh = blank(newId, { ...opts, startingCapital: opts.startingCapital ?? oldState.startingCapital });
  fresh.resetFrom = { accountId: oldState.accountId, trades: oldState.trades.length, preserved: true };
  save(fresh);
  return fresh;
}

module.exports = { load, save, submitOrder, fillOrders, checkPositions, closePosition, markToMarket, equity, equityWith, sizePosition, simFillPrice, performance, resetAccount, snapshotEquity, pipSize, COST_MODEL, ACCOUNT_DEFAULTS, fileFor };
