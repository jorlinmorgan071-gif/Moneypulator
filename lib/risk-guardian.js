/**
 * MONEYPULATOR M2 — Risk Guardian (directive §8 module E).
 *
 * INDEPENDENT, DETERMINISTIC, VETO-CAPABLE. It reviews a draft proposal against the
 * data states and can force WAIT or INSUFFICIENT DATA. No model or scenario score can
 * bypass it. It never *creates* action; it can only clear, downgrade or veto.
 *
 * Checks (each returns pass / wait / veto with a traceable reason):
 *   G1  no live-money order execution (hard architectural guard)
 *   G2  sufficient market data for the instrument
 *   G3  horizon supported by the data resolution actually retrieved
 *   G4  screenshot-vs-feed reconciliation (identity/currency/price)
 *   G5  quote freshness vs the requested horizon
 *   G6  conflicting evidence forces WAIT
 *   G7  entry plan sanity: data-supported levels, sane stop distance, R:R only if complete
 *   G8  risk budget valid when sizing was requested
 *   G9  market session sane for very short horizons
 */
'use strict';

const HORIZON_MAX_QUOTE_AGE_MIN = { scalping: 15, intraday: 120, swing: 1440, custom: 1440 };

function review(draft) {
  const {
    action,            // draft BUY / SELL / WAIT / INSUFFICIENT DATA
    horizon,           // scalping | intraday | swing | custom
    instrument,        // { class, normalized, display } | null
    dataStatus,        // market layer status: ok | unavailable
    okTimeframes,      // ['5m','15m',...]
    horizonSupport,    // { supported, limitation }
    reconciliation,    // checks[] from compareScreenshotVsFeed
    quote,             // { price, quoteTime, dataClass... } | null
    quoteAgeMinutes,   // number | null
    evidence,          // { bullCount, bearCount, conflict }
    entryPlan,         // { entry, stop, target, rr } | null
    riskBudgetPct,     // number | null (when sizing requested)
    sizingRequested,   // bool
    session,           // { market } | null
  } = draft;

  const checks = [];
  const add = (id, name, result, reason) => checks.push({ id, name, result, reason });
  let worst = 'pass';                                 // pass < wait < veto
  const bump = r => { if (r === 'veto' || (r === 'wait' && worst !== 'veto')) worst = r; };
  const rank = { pass: 0, wait: 1, veto: 2 };

  // G1 — hard guard: this system routes NO orders anywhere, ever.
  add('G1', 'no live order execution', 'pass', 'MONEYPULATOR M2 is analysis-only: no broker credentials, no order API, no execution path. Proposals are research output; nothing is routed.');

  // G2 — sufficient data
  if (dataStatus !== 'ok' || !instrument) {
    add('G2', 'sufficient market data', 'veto', 'no timeframe returned candles for the resolved instrument — proposal cannot be directional');
    bump('veto');
  } else if (okTimeframes.length === 0) {
    add('G2', 'sufficient market data', 'veto', 'market layer reachable but zero usable timeframes');
    bump('veto');
  } else {
    add('G2', 'sufficient market data', 'pass', `timeframes with data: ${okTimeframes.join(', ')}`);
  }

  // G3 — horizon supported by data resolution
  if (horizonSupport && !horizonSupport.supported) {
    add('G3', 'horizon supported by data resolution', 'wait', `horizon ${horizon} not resolvable with the retrieved data — ${horizonSupport.limitation}`);
    bump('wait');
  } else {
    add('G3', 'horizon supported by data resolution', 'pass', `horizon ${horizon} supported by ${horizonSupport ? horizonSupport.need.join('/') : 'data'}`);
  }

  // G4 — reconciliation
  const badRec = (reconciliation || []).filter(c => ['not-comparable', 'conflict', 'stale'].includes(c.status));
  if (badRec.length) {
    add('G4', 'screenshot-vs-feed reconciliation', 'wait', `unreconciled: ${badRec.map(c => `${c.check}=${c.status}`).join('; ')} — user must confirm instrument/price before a directional proposal`);
    bump('wait');
  } else {
    add('G4', 'screenshot-vs-feed reconciliation', 'pass', 'identity, currency and price reconciled (or explicitly unknown-but-confirmed)');
  }

  // G5 — quote freshness vs horizon
  const maxAge = HORIZON_MAX_QUOTE_AGE_MIN[horizon] || 1440;
  if (quoteAgeMinutes == null) {
    add('G5', 'quote freshness vs horizon', 'wait', 'no quote timestamp available — cannot verify freshness');
    bump('wait');
  } else if (quoteAgeMinutes > maxAge) {
    add('G5', 'quote freshness vs horizon', 'wait', `quote is ${quoteAgeMinutes} min old; horizon ${horizon} requires <= ${maxAge} min`);
    bump('wait');
  } else {
    add('G5', 'quote freshness vs horizon', 'pass', `quote age ${quoteAgeMinutes} min <= ${maxAge} min for ${horizon}`);
  }

  // G6 — conflicting evidence
  if (evidence && evidence.conflict) {
    add('G6', 'conflicting evidence', 'wait', `supporting (${evidence.bullCount}) vs opposing (${evidence.bearCount}) evidence in balance — WAIT rather than pick a side`);
    bump('wait');
  } else {
    add('G6', 'conflicting evidence', 'pass', `evidence net-aligned: supporting ${evidence ? evidence.bullCount : '?'} vs opposing ${evidence ? evidence.bearCount : '?'}`);
  }

  // G7 — entry plan sanity (only if one was drafted)
  if (action === 'BUY' || action === 'SELL') {
    if (!entryPlan) {
      add('G7', 'entry plan sanity', 'wait', 'no data-supported levels for an entry/stop plan — proposal downgraded to WAIT for confirmation');
      bump('wait');
    } else {
      const sane = entryPlan.stop > 0 && entryPlan.stopDistanceAtr != null
        && entryPlan.stopDistanceAtr >= 0.25 && entryPlan.stopDistanceAtr <= 8;
      if (!sane) {
        add('G7', 'entry plan sanity', 'wait', `stop distance ${entryPlan.stopDistanceAtr} ATR outside sane bounds [0.25, 8]`);
        bump('wait');
      } else if (entryPlan.rr != null && entryPlan.rr <= 0) {
        add('G7', 'entry plan sanity', 'veto', `reward-to-risk ${entryPlan.rr} non-positive — plan malformed, vetoed`);
        bump('veto');
      } else {
        add('G7', 'entry plan sanity', 'pass', `entry ${entryPlan.entry} / stop ${entryPlan.stop} (${entryPlan.stopDistanceAtr} ATR)${entryPlan.rr != null ? ` / R:R ${entryPlan.rr}` : ' / target unavailable from data'}`);
      }
    }
  } else {
    add('G7', 'entry plan sanity', 'pass', 'not applicable — no directional entry drafted');
  }

  // G8 — risk budget
  if (sizingRequested) {
    if (riskBudgetPct == null || !(riskBudgetPct > 0) || riskBudgetPct > 100) {
      add('G8', 'risk budget', 'veto', 'sizing requested but risk budget missing or invalid — sizing withheld');
      bump('veto');
    } else {
      add('G8', 'risk budget', 'pass', `risk budget ${riskBudgetPct}% of account (paper sizing only; no orders)`);
    }
  } else {
    add('G8', 'risk budget', 'pass', 'sizing not requested');
  }

  // G9 — session sanity for very short horizons
  if ((horizon === 'scalping' || horizon === 'intraday') && session && /closed|weekend/i.test(session.market || '')) {
    add('G9', 'session state vs horizon', 'wait', `session reported: ${session.market} — very-short-horizon setup not actionable now`);
    bump('wait');
  } else {
    add('G9', 'session state vs horizon', 'pass', session ? `session: ${session.market}` : 'session state unknown (labelled)');
  }

  // decision: worst of the checks, applied to the draft action
  let finalAction = action;
  let forcedReason = null;
  if (worst === 'veto') {
    finalAction = dataStatus !== 'ok' || !instrument ? 'INSUFFICIENT DATA' : 'WAIT';
    forcedReason = `Risk Guardian veto: ${checks.filter(c => c.result === 'veto').map(c => `${c.id} ${c.name}`).join('; ')}`;
  } else if (worst === 'wait' && (action === 'BUY' || action === 'SELL')) {
    finalAction = 'WAIT';
    forcedReason = `Risk Guardian downgrade: ${checks.filter(c => c.result === 'wait').map(c => `${c.id} ${c.name}`).join('; ')}`;
  }
  return { checks, worst, decision: worst === 'pass' ? 'allow' : worst, finalAction, forcedReason };
}

module.exports = { review };
