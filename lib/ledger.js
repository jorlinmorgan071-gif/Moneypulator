/**
 * MONEYPULATOR M2→M3 decision & outcome ledger (directive §10 / M3 §3).
 *
 * APPEND-ONLY: every proposal — including WAIT and Guardian-rejected ones — is stored
 * as one JSONL line in data/ledger.jsonl. New information NEVER overwrites a historical
 * proposal. Outcome evaluations are appended as separate `outcome` lines referencing
 * the original analysis id. A proposal line records its PRE-REGISTERED forecast spec
 * (M3 §2) so later evaluation cannot re-define the event.
 *
 * IDEMPOTENT EVALUATION (M3 §3): a proposal that already has a TERMINAL outcome line
 * (resolved / expired / unavailable / invalidated / never-triggered / ambiguous) is
 * never re-evaluated and never appended again. `unavailable` is retried (data may
 * appear later). Historical lines are never rewritten — verified by test.
 *
 * LOOK-AHEAD PREVENTION: outcome evaluation only reads candles with timestamp strictly
 * AFTER the analysis timestamp. Unresolved/unavailable outcomes are recorded as exactly
 * that — never fabricated.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const { evaluateOne, TERMINAL_STATES, RETRYABLE_STATES } = require('./outcomes');

const DIR = path.join(__dirname, '..', 'data');
const FILE = process.env.M2_LEDGER_FILE || path.join(DIR, 'ledger.jsonl');   // env override for tests

function ensure() { if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true }); }

/** Append one record; returns the stored line with id. */
function append(record) {
  ensure();
  const id = record.id || `M3-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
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
 * M3: evaluate outcomes for proposals whose forecast horizon has passed.
 * IDEMPOTENT: proposals with a terminal outcome line are skipped entirely.
 * Legacy M2 proposals (no forecastSpec) are evaluated under the same pre-registered
 * default band rules via lib/outcomes.legacySpec — labelled as such in the outcome line.
 *
 * @param {object} opts { getCandles, now?: ms, force?: bool }
 */
async function evaluateOutcomes({ getCandles, now = Date.now(), force = false }) {
  ensure();
  const existing = outcomesByProposal();
  const results = [];
  for (const p of proposals()) {
    // IDEMPOTENCE: terminal state already recorded -> never touched again
    const prior = existing[p.id];
    if (prior && TERMINAL_STATES.includes(prior.state ?? prior.status)) continue;
    if (prior && (prior.state ?? prior.status) === 'pending') continue;  // marked pending explicitly — stays pending
    const horizonEndMs = p.horizonEndMs || (p.forecastSpec ? Date.parse(p.forecastSpec.expiry) : null);
    const due = horizonEndMs != null && now >= horizonEndMs;
    if (!due && !force) continue;

    let line = null;
    try { line = await evaluateOne(p, { getCandles, now }); }
    catch (e) { line = { type: 'outcome', ref: p.id, at: new Date(now).toISOString(), state: 'unavailable', reason: `evaluation error (recorded, not fabricated): ${e.message}` }; }
    if (!line) continue;                 // not due / no reference -> stays pending, nothing appended
    if (RETRYABLE_STATES.includes(line.state)) {
      // data may appear later: append ONE unavailable line, then retry silently (no duplicate lines)
      const priorUnavailable = outcomes().some(o => o.ref === p.id && (o.state ?? o.status) === 'unavailable');
      if (priorUnavailable) continue;    // already recorded unavailable once — keep retrying until data exists
    }
    append(line);
    results.push({ ref: p.id, state: line.state, status: line.state, direction: line.direction ?? null, returnPct: line.returnPct ?? null, directionCorrect: line.directionCorrect ?? null, reason: line.reason ?? null });
  }
  return results;
}

module.exports = { append, list, proposals, outcomes, outcomesByProposal, evaluateOutcomes, FILE, TERMINAL_STATES };
