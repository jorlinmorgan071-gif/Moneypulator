/**
 * MONEYPULATOR M2 — decision & outcome ledger (directive §10).
 *
 * APPEND-ONLY: every proposal — including WAIT and Guardian-rejected ones — is stored
 * as one JSONL line in data/ledger.jsonl. New information NEVER overwrites a historical
 * proposal. Outcome evaluations are appended as separate `outcome` lines referencing
 * the original analysis id.
 *
 * LOOK-AHEAD PREVENTION: outcome evaluation only reads candles with timestamp strictly
 * AFTER the analysis timestamp, and only for candles retrieved at evaluation time.
 * Unresolved/unavailable outcomes are recorded as exactly that — never fabricated.
 *
 * The ledger is the future foundation for M3+ calibration — it is NOT used to claim
 * performance in M2.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'data');
const FILE = process.env.M2_LEDGER_FILE || path.join(DIR, 'ledger.jsonl');   // env override for tests

function ensure() { if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true }); }

/** Append one record; returns the stored line with id. */
function append(record) {
  ensure();
  const id = record.id || `M2-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
  const line = { ...record, id };
  fs.appendFileSync(FILE, JSON.stringify(line) + '\n');
  return line;
}

/** Read all records (proposals + outcomes). */
function list() {
  if (!fs.existsSync(FILE)) return [];
  return fs.readFileSync(FILE, 'utf8').split('\n').filter(Boolean).map(l => {
    try { return JSON.parse(l); } catch { return { id: 'corrupt-line', corrupt: true }; }
  });
}

/** Proposals only, newest last. */
function proposals() { return list().filter(r => r.type === 'proposal'); }
function outcomes() { return list().filter(r => r.type === 'outcome'); }

/** Latest outcome line for each proposal id. */
function outcomesByProposal() {
  const map = {};
  for (const o of outcomes()) map[o.ref] = o;   // file order -> last wins
  return map;
}

/**
 * Evaluate outcomes for proposals whose forecast horizon has passed.
 * @param {object} opts { getCandles: async (instrument, timeframe) => candles|null, now?: ms, force?: bool }
 * Look-ahead: candles filtered to t > proposal.analysisAtMs. A proposal evaluated
 * before its horizon ends is marked `early` (only with force=true, e.g. manual trigger).
 */
async function evaluateOutcomes({ getCandles, now = Date.now(), force = false }) {
  ensure();
  const results = [];
  for (const p of proposals()) {
    const horizonEndMs = p.horizonEndMs || null;
    const due = horizonEndMs != null && now >= horizonEndMs;
    if (!due && !force) continue;
    if (p.noDirection) continue;                       // e.g. INSUFFICIENT DATA proposals have no forecast to score

    // candles after the analysis time only
    let candles = null;
    try { candles = await getCandles(p.instrument, p.evaluationTimeframe || '1h'); } catch { candles = null; }
    if (!candles || !candles.length) {
      append({ type: 'outcome', ref: p.id, at: new Date(now).toISOString(), status: 'unresolved', reason: 'feed unavailable at evaluation time — outcome not fabricated' });
      results.push({ ref: p.id, status: 'unresolved', reason: 'feed unavailable' });
      continue;
    }
    const after = candles.filter(c => c.t > p.analysisAtMs);
    if (!after.length) {
      append({ type: 'outcome', ref: p.id, at: new Date(now).toISOString(), status: 'unresolved', reason: 'no candles strictly after the analysis timestamp (feed granularity/delay)' });
      results.push({ ref: p.id, status: 'unresolved', reason: 'no post-analysis candles' });
      continue;
    }
    const entry = p.quoteAtAnalysis != null ? p.quoteAtAnalysis : after[0].c;
    const highs = after.map(c => c.h), lows = after.map(c => c.l);
    const lastClose = after[after.length - 1].c;
    const retPct = 100 * (lastClose / entry - 1);
    const mfe = 100 * (Math.max(...highs) / entry - 1);
    const mae = 100 * (Math.min(...lows) / entry - 1);
    const out = {
      type: 'outcome', ref: p.id, at: new Date(now).toISOString(),
      status: 'resolved', early: !due,
      basis: `candles strictly after ${new Date(p.analysisAtMs).toISOString()} (t > analysis time — look-ahead prevented)`,
      entryRef: entry, lastClose, barsEvaluated: after.length,
      returnPct: +retPct.toFixed(4), maxFavorablePct: +mfe.toFixed(4), maxAdversePct: +mae.toFixed(4),
    };
    if (p.proposedAction === 'BUY' || p.proposedAction === 'SELL') {
      out.directionCorrect = p.proposedAction === 'BUY' ? lastClose > entry : lastClose < entry;
    }
    // stop / target verification when the proposal carried them
    if (p.entryPlan && p.entryPlan.stop != null && p.proposedAction !== 'WAIT') {
      const stopHit = p.proposedAction === 'BUY' ? lows.some(l => l <= p.entryPlan.stop) : highs.some(h => h >= p.entryPlan.stop);
      const targetHit = p.entryPlan.target != null && (p.proposedAction === 'BUY' ? highs.some(h => h >= p.entryPlan.target) : lows.some(l => l <= p.entryPlan.target));
      out.stopHit = stopHit; out.targetHit = !!targetHit;
      out.planResult = stopHit && targetHit ? 'ambiguous (both levels touched — order of touches not determined from OHLC alone)' : stopHit ? 'stop level reached' : targetHit ? 'target level reached' : 'neither level reached within the evaluated window';
    }
    append(out);
    results.push({ ref: p.id, status: out.status, returnPct: out.returnPct, directionCorrect: out.directionCorrect });
  }
  return results;
}

module.exports = { append, list, proposals, outcomes, outcomesByProposal, evaluateOutcomes, FILE };
