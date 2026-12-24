/**
 * MONEYPULATOR M5 — Paper-account Risk Guardian (directive §5).
 *
 * INDEPENDENT of the analysis/explanation layer — deterministic, veto-capable, and
 * UNOVERRIDABLE by any model or user explanation (the M2 guardian pattern, applied
 * to the simulated account). It reviews a DRAFT simulated order against the account
 * state and data quality; it never creates an order itself.
 *
 * Enforced limits (configurable; simulation defaults — NOT guaranteed loss limits:
 * gaps and slippage can exceed planned losses):
 *   P1  planned risk per trade <= 0.5% of equity (default)
 *   P2  planned daily loss <= 2% of equity (planned-loss bookkeeping)
 *   P3  concurrent open positions <= 3
 *   P4  aggregate planned risk <= 1.5% of equity
 *   P5  no duplicate position from a repeated signal (same instrument+side already open/pending)
 *   P6  no trading on stale or mismatched data (feed age/staleness supplied by caller)
 *   P7  no entry without a defined exit/risk plan (stop AND target)
 *   P8  emergency pause blocks all orders while active
 *   P9  max-drawdown circuit breaker blocks all orders once triggered
 *
 * Each check returns pass / veto with a traceable reason. The final decision is the
 * worst of the checks. This guardian cannot be bypassed by the explanation layer.
 */
'use strict';

const DEFAULTS = {
  riskPerTradePct: 0.5,
  maxDailyPlannedLossPct: 2,
  maxConcurrentPositions: 3,
  maxAggregatePlannedRiskPct: 1.5,
  maxQuoteAgeMinutes: 120,        // FX quote freshness for order entry
  duplicateWindowMs: 4 * 3600e3,  // same instrument+side within this window = duplicate signal
};

function review(draft, limits = {}) {
  const L = { ...DEFAULTS, ...limits };
  const {
    side,                 // 'long' | 'short'
    instrument,           // string
    units,                // number > 0
    stop, target,         // required exit plan
    plannedRiskPct,       // planned risk per trade, % of equity (or computed from sizing)
    equity,               // current equity
    openPositions,        // [{ instrument, side, plannedRisk }]
    pendingOrders,        // [{ instrument, side, submittedMs }]
    dailyPlannedLossPct,  // planned loss already realized today, % (or null)
    quoteAgeMinutes,      // data freshness (null = unknown -> P6 veto)
    dataMismatch,         // bool: instrument/price mismatch found upstream
    emergencyPause,       // { active } account state
    circuitBreaker,       // { triggered } account state
    now = Date.now(),
  } = draft || {};

  const checks = [];
  const add = (id, name, result, reason) => checks.push({ id, name, result, reason });
  let worst = 'pass';
  const bump = r => { if (r === 'veto') worst = 'veto'; };

  // P7 — exit plan required BEFORE any order exists
  if (!(stop > 0) || !(target > 0)) {
    add('P7', 'exit plan defined', 'veto', 'no stop AND target — entry without a defined exit/risk plan is refused');
    bump('veto');
  } else {
    const sane = side === 'long' ? stop < target : stop > target;
    add('P7', 'exit plan defined', sane ? 'pass' : 'veto', sane
      ? `stop ${stop} / target ${target} present and ordered for a ${side} entry`
      : `stop ${stop} / target ${target} inconsistent with a ${side} entry — refused`);
    if (!sane) bump('veto');
  }

  // P8 — emergency pause
  if (emergencyPause?.active) {
    add('P8', 'emergency pause', 'veto', `emergency pause active since ${emergencyPause.at || 'unknown'} — all simulated orders blocked`);
    bump('veto');
  } else add('P8', 'emergency pause', 'pass', 'no pause active');

  // P9 — drawdown circuit breaker
  if (circuitBreaker?.triggered) {
    add('P9', 'max-drawdown circuit breaker', 'veto', circuitBreaker.reason || 'circuit breaker triggered — all simulated orders blocked');
    bump('veto');
  } else add('P9', 'max-drawdown circuit breaker', 'pass', 'breaker not triggered');

  // P6 — data freshness & match (stale/mismatched data blocks entry)
  if (dataMismatch) {
    add('P6', 'data quality (stale/mismatch)', 'veto', 'instrument/price mismatch between request and feed — no trading on mismatched data');
    bump('veto');
  } else if (quoteAgeMinutes == null) {
    add('P6', 'data quality (stale/mismatch)', 'veto', 'quote age unknown — cannot verify freshness, entry refused (never trade on unverifiable data)');
    bump('veto');
  } else if (quoteAgeMinutes > L.maxQuoteAgeMinutes) {
    add('P6', 'data quality (stale/mismatch)', 'veto', `quote is ${quoteAgeMinutes} min old (limit ${L.maxQuoteAgeMinutes} min) — stale feed, entry refused`);
    bump('veto');
  } else add('P6', 'data quality (stale/mismatch)', 'pass', `quote age ${quoteAgeMinutes} min <= ${L.maxQuoteAgeMinutes} min, no mismatch reported`);

  // P1 — planned risk per trade
  if (plannedRiskPct == null) {
    add('P1', 'planned risk per trade', 'veto', 'planned risk not computed — sizing refused rather than guessed');
    bump('veto');
  } else if (plannedRiskPct > L.riskPerTradePct) {
    add('P1', 'planned risk per trade', 'veto', `planned risk ${plannedRiskPct}% > limit ${L.riskPerTradePct}% of equity`);
    bump('veto');
  } else add('P1', 'planned risk per trade', 'pass', `planned risk ${plannedRiskPct}% <= ${L.riskPerTradePct}% of equity (paper sizing)`);

  // P2 — daily planned loss
  if (dailyPlannedLossPct != null && dailyPlannedLossPct >= L.maxDailyPlannedLossPct) {
    add('P2', 'max daily planned loss', 'veto', `daily planned loss ${dailyPlannedLossPct}% already at/over the ${L.maxDailyPlannedLossPct}% limit — no further trades today`);
    bump('veto');
  } else add('P2', 'max daily planned loss', 'pass', `daily planned loss ${dailyPlannedLossPct ?? 0}% < ${L.maxDailyPlannedLossPct}% (planned-loss bookkeeping; gaps/slippage can still exceed — NOT a guaranteed limit)`);

  // P3 — concurrent positions
  const openCount = (openPositions || []).length + (pendingOrders || []).filter(o => o.status === 'pending').length;
  if (openCount >= L.maxConcurrentPositions) {
    add('P3', 'max concurrent positions', 'veto', `${openCount} open/pending positions already at the limit of ${L.maxConcurrentPositions}`);
    bump('veto');
  } else add('P3', 'max concurrent positions', 'pass', `${openCount} open/pending < ${L.maxConcurrentPositions}`);

  // P4 — aggregate planned risk
  const aggregatePct = (openPositions || []).reduce((s, p) => s + (p.plannedRiskPct || 0), 0) + (plannedRiskPct || 0);
  if (aggregatePct > L.maxAggregatePlannedRiskPct) {
    add('P4', 'max aggregate planned risk', 'veto', `aggregate planned risk ${aggregatePct.toFixed(2)}% > limit ${L.maxAggregatePlannedRiskPct}%`);
    bump('veto');
  } else add('P4', 'max aggregate planned risk', 'pass', `aggregate planned risk ${aggregatePct.toFixed(2)}% <= ${L.maxAggregatePlannedRiskPct}%`);

  // P5 — duplicate signal (same instrument+side open/pending, or recently submitted)
  const dup = (openPositions || []).some(p => p.instrument === instrument && p.side === side)
    || (pendingOrders || []).some(o => o.status === 'pending' && o.instrument === instrument && o.side === side)
    || (pendingOrders || []).some(o => o.instrument === instrument && o.side === side && now - (o.submittedMs || 0) < L.duplicateWindowMs);
  if (dup) {
    add('P5', 'duplicate signals', 'veto', `a ${side} ${instrument} position/order already exists (or was submitted within ${L.duplicateWindowMs / 3600e3}h) — repeated signal does not stack a second position`);
    bump('veto');
  } else add('P5', 'duplicate signals', 'pass', `no open/pending ${side} ${instrument} position`);

  if (!(equity > 0)) {
    add('P0', 'equity sanity', 'veto', 'equity <= 0 — account state invalid, orders blocked');
    bump('veto');
  } else add('P0', 'equity sanity', 'pass', `equity ${equity}`);

  if (!(units > 0)) {
    add('P0b', 'order sanity', 'veto', 'units must be > 0');
    bump('veto');
  }

  const decision = worst === 'pass' ? 'allow' : 'veto';
  const vetoed = worst === 'veto';
  const forcedReason = vetoed ? `Paper Risk Guardian veto: ${checks.filter(c => c.result === 'veto').map(c => `${c.id} ${c.name}`).join('; ')}` : null;
  return { checks, worst, decision, vetoed, forcedReason,
    note: 'simulation limits, NOT guaranteed loss limits — gaps and slippage can exceed planned losses',
    unoverridable: 'the explanation/LLM layer cannot override this guardian — vetoes are final for simulated orders' };
}

module.exports = { review, DEFAULTS };
