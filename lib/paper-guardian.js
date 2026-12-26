/**
 * MONEYPULATOR M5.1 — Paper-account Risk Guardian (hardened rewrite).
 *
 * INDEPENDENT, deterministic, veto-capable, UNOVERRIDABLE by the explanation layer.
 * M5.1 changes (directive §4): risk is computed from ACTUAL account state, not
 * optional caller-supplied fields:
 *   - P1 recomputes actualRiskPct = riskMoney / equity from the order's own
 *     |entry - stop| * units (+ conversion factor when the quote ccy differs);
 *     a caller-supplied plannedRiskPct is advisory only and NEVER the basis of the check.
 *   - P4 aggregates committed risk from OPEN POSITIONS and PENDING ORDERS (money and
 *     pct, both maintained by the portfolio engine), using the CURRENT equity as the
 *     percentage denominator — never silently defaulted to zero.
 *   - New BP: buying-power check (no leverage model; see docs/ACCOUNTING.md §7).
 *   - Missing or non-finite mandatory numbers -> veto (never guessed).
 * Limits are UNCHANGED from M5 (0.5% / 2% / 3 positions / 1.5%): they are enforced
 * correctly now, not relaxed.
 *
 * Two entry modes:
 *   review(draft)            — order SUBMISSION review (entryRef = decision-time price)
 *   reviewFill(draft)        — FILL-TIME revalidation (executedEntry = actual fill price);
 *                              an order approved at submission may be unsafe at fill.
 */
'use strict';

const DEFAULTS = {
  riskPerTradePct: 0.5,
  maxDailyPlannedLossPct: 2,
  maxConcurrentPositions: 3,
  maxAggregatePlannedRiskPct: 1.5,
  maxQuoteAgeMinutes: 120,
  duplicateWindowMs: 4 * 3600e3,
};

const finite = x => typeof x === 'number' && Number.isFinite(x) && x > 0;

function review(draft, limits = {}) {
  const L = { ...DEFAULTS, ...limits };
  const {
    side, instrument,
    units, stop, target,
    entry,                    // decision-time reference price (submission) or executed fill price (fill-time)
    equity,                    // CURRENT account equity (number, mandatory)
    openPositions = [],        // portfolio positions: carry plannedRiskMoney/plannedRiskPct
    pendingOrders = [],        // portfolio pending orders: carry plannedRiskMoney/plannedRiskPct
    dailyLoss = null,           // state.dailyLoss map (UTC day -> realizedLossPct) or {realizedLossPct}
    quoteAgeMinutes,
    dataMismatch = false,
    emergencyPause, circuitBreaker,
    now = Date.now(),
    conversionFactor = 1,       // quoteCcy -> ACCOUNT_CCY (portfolio-supplied; 1 for USD quotes)
    stage = 'submit',           // 'submit' | 'fill' — labelling for the reason strings
  } = draft || {};

  const checks = [];
  const add = (id, name, result, reason) => checks.push({ id, name, result, reason });
  let worst = 'pass';
  const veto = (id, name, reason) => { add(id, name, 'veto', reason); worst = 'veto'; };

  // ---- mandatory numeric fields: never guessed, never defaulted (§4) ----
  for (const [field, val] of [['side', side], ['instrument', instrument], ['units', units], ['entry', entry], ['stop', stop], ['target', target], ['equity', equity]]) {
    if (field === 'side' || field === 'instrument') {
      if (!val) return { checks: [{ id: 'P0c', name: 'mandatory fields', result: 'veto', reason: `${field} missing — guardian refuses to guess` }], worst: 'veto', decision: 'veto', vetoed: true, forcedReason: 'Paper Risk Guardian veto: mandatory field missing' };
      continue;
    }
    if (!finite(val)) return { checks: [{ id: 'P0c', name: 'mandatory fields', result: 'veto', reason: `${field} must be a positive finite number (got ${val}) — guardian refuses to guess` }], worst: 'veto', decision: 'veto', vetoed: true, forcedReason: 'Paper Risk Guardian veto: mandatory numeric field missing/non-finite' };
  }

  // ---- P7 exit plan ----
  const sanePlan = side === 'long' ? (stop < entry && target > entry) : (target < entry && stop > entry);
  if (!sanePlan) veto('P7', 'exit plan defined', `stop ${stop} / target ${target} inconsistent with a ${side} entry at ${entry} — refused`);

  // ---- P8 emergency pause / P9 circuit breaker (persisted; restart keeps them) ----
  if (emergencyPause?.active) veto('P8', 'emergency pause', `emergency pause active since ${emergencyPause.at || 'unknown'} — all simulated orders blocked`);
  else add('P8', 'emergency pause', 'pass', 'no pause active');
  if (circuitBreaker?.triggered) veto('P9', 'max-drawdown circuit breaker', circuitBreaker.reason || 'circuit breaker triggered — all simulated orders blocked');
  else add('P9', 'max-drawdown circuit breaker', 'pass', 'breaker not triggered');

  // ---- P6 data quality ----
  if (dataMismatch) veto('P6', 'data quality (stale/mismatch)', 'instrument/price mismatch between request and feed — no trading on mismatched data');
  else if (quoteAgeMinutes == null) veto('P6', 'data quality (stale/mismatch)', 'quote age unknown — cannot verify freshness, entry refused');
  else if (quoteAgeMinutes > L.maxQuoteAgeMinutes) veto('P6', 'data quality (stale/mismatch)', `quote is ${quoteAgeMinutes} min old (limit ${L.maxQuoteAgeMinutes} min) — stale feed, entry refused`);
  else add('P6', 'data quality (stale/mismatch)', 'pass', `quote age ${quoteAgeMinutes} min <= ${L.maxQuoteAgeMinutes} min, no mismatch`);

  // ---- P0 equity sanity (also the percentage denominator) ----
  if (!(equity > 0)) veto('P0', 'equity sanity', `equity ${equity} <= 0 — invalid denominator, orders blocked`);
  else add('P0', 'equity sanity', 'pass', `equity ${equity} (percentage-risk denominator)`);

  // ---- P1 actual planned risk per trade, RECOMPUTED (never trusted from the caller) ----
  const riskMoney = +Math.abs(entry - stop) * units * (finite(conversionFactor) ? conversionFactor : 1);
  const actualRiskPct = equity > 0 ? riskMoney / equity * 100 : Infinity;
  if (actualRiskPct > L.riskPerTradePct) veto('P1', 'planned risk per trade (recomputed)',
    `actual risk ${riskMoney.toFixed(2)} (${actualRiskPct.toFixed(3)}% of equity ${equity.toFixed(2)}) > limit ${L.riskPerTradePct}% — computed from |entry-stop|*units, NOT the caller's claim`);
  else add('P1', 'planned risk per trade (recomputed)', 'pass', `actual risk ${riskMoney.toFixed(2)} = ${actualRiskPct.toFixed(3)}% of equity <= ${L.riskPerTradePct}% (${stage}-stage recomputation)`);

  // ---- P2 daily planned loss (from the persisted dailyLoss bookkeeping) ----
  const day = new Date(now).toISOString().slice(0, 10);
  const dayRec = dailyLoss ? (dailyLoss[day] ?? dailyLoss) : null;
  const realizedLossPct = (dayRec && typeof dayRec.realizedLossPct === 'number') ? dayRec.realizedLossPct : 0;
  if (realizedLossPct >= L.maxDailyPlannedLossPct) veto('P2', 'max daily planned loss', `daily realized loss ${realizedLossPct}% already at/over the ${L.maxDailyPlannedLossPct}% limit — no further trades today (UTC day ${day})`);
  else add('P2', 'max daily planned loss', 'pass', `daily realized loss ${realizedLossPct}% < ${L.maxDailyPlannedLossPct}% (SOD-equity basis; gaps/slippage can still exceed — NOT a guaranteed limit)`);

  // ---- P3 concurrency: open positions + OTHER pending orders ----
  const otherPending = pendingOrders.filter(o => (o.status || 'pending') === 'pending');
  const openCount = openPositions.length + otherPending.length;
  if (openCount >= L.maxConcurrentPositions) veto('P3', 'max concurrent positions', `${openCount} open/pending already at the limit of ${L.maxConcurrentPositions}`);
  else add('P3', 'max concurrent positions', 'pass', `${openCount} open/pending < ${L.maxConcurrentPositions}`);

  // ---- P4 aggregate committed risk: open positions + pending orders + this order ----
  // (money and pct both; pct uses the CURRENT equity; missing fields are a defect, not zero)
  let aggMoney = riskMoney, missingRiskFields = 0;
  for (const p of openPositions) {
    if (!finite(p.plannedRiskMoney)) { missingRiskFields++; continue; }
    aggMoney += p.plannedRiskMoney;
  }
  for (const o of otherPending) {
    if (!finite(o.plannedRiskMoney)) { missingRiskFields++; continue; }
    aggMoney += o.plannedRiskMoney;
  }
  const aggPct = equity > 0 ? aggMoney / equity * 100 : Infinity;
  const p4pass = aggPct <= L.maxAggregatePlannedRiskPct && missingRiskFields === 0;
  if (!p4pass) veto('P4', 'max aggregate planned risk (positions + pending)',
    missingRiskFields > 0
      ? `aggregate risk incomputable: ${missingRiskFields} committed position(s)/order(s) lack plannedRiskMoney — guardian refuses to assume zero; aggregate so far ${aggMoney.toFixed(2)} (${aggPct.toFixed(3)}%)`
      : `aggregate committed risk ${aggMoney.toFixed(2)} = ${aggPct.toFixed(3)}% of equity ${equity.toFixed(2)} > limit ${L.maxAggregatePlannedRiskPct}% (open positions + pending orders + this order)`);
  else add('P4', 'max aggregate planned risk (positions + pending)', 'pass', `aggregate ${aggMoney.toFixed(2)} = ${aggPct.toFixed(3)}% <= ${L.maxAggregatePlannedRiskPct}% (positions + pending + this order)`);

  // ---- P5 duplicate signal ----
  const dup = openPositions.some(p => p.instrument === instrument && p.side === side)
    || otherPending.some(o => o.instrument === instrument && o.side === side)
    || pendingOrders.some(o => o.instrument === instrument && o.side === side && now - (o.submittedMs || 0) < L.duplicateWindowMs);
  if (dup) veto('P5', 'duplicate signals', `a ${side} ${instrument} position/order already exists (or was submitted within ${L.duplicateWindowMs / 3600e3}h) — repeated signal does not stack`);
  else add('P5', 'duplicate signals', 'pass', `no open/pending ${side} ${instrument} position`);

  // ---- BP buying power (no leverage model — ACCOUNTING.md §7) ----
  const notional = entry * units * (finite(conversionFactor) ? conversionFactor : 1);
  const buyingPower = finite(draft.buyingPower) ? draft.buyingPower : null;
  if (buyingPower == null) veto('BP', 'buying power known', 'buying power not supplied — cannot verify the order fits available capital, entry refused');
  else if (notional > buyingPower + 1e-9) veto('BP', 'buying power', `order notional ${notional.toFixed(2)} > buying power ${buyingPower.toFixed(2)} — no leverage model, order refused`);
  else add('BP', 'buying power', 'pass', `notional ${notional.toFixed(2)} <= buying power ${buyingPower.toFixed(2)} (no-leverage model)`);

  const forcedReason = worst === 'veto' ? `Paper Risk Guardian veto (${stage}): ${checks.filter(c => c.result === 'veto').map(c => `${c.id} ${c.name}`).join('; ')}` : null;
  return {
    checks, worst, decision: worst === 'pass' ? 'allow' : 'veto', vetoed: worst === 'veto',
    computedRisk: { riskMoney: +riskMoney.toFixed(2), actualRiskPct: +actualRiskPct.toFixed(4), aggregateRiskMoney: +aggMoney.toFixed(2), aggregateRiskPct: +aggPct.toFixed(4), missingRiskFields },
    forcedReason,
    note: 'simulation limits, NOT guaranteed loss limits — gaps and slippage can exceed planned losses; risk is recomputed from actual account state',
    unoverridable: 'the explanation layer cannot override this guardian — vetoes are final for simulated orders',
  };
}

/** Fill-time revalidation wrapper — same rules, executed-entry basis, fill-stage labels. */
function reviewFill(draft, limits = {}) {
  return review({ ...draft, stage: 'fill' }, limits);
}

module.exports = { review, reviewFill, DEFAULTS };
