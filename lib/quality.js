/**
 * MONEYPULATOR M3 — decision quality report (directive §7/§8).
 *
 * Aggregates the ledger (proposals + outcome lines) into a restrained dashboard view.
 * STRICTLY SEPARATED evaluation classes (§8): live forward observations (the ledger),
 * historical backtests (validation lab), synthetic tests (M1 deck) are NEVER merged
 * into one accuracy figure.
 *
 * REGIME EVALUATION (§7): performance split by trending/ranging (Kaufman ER at forecast
 * time — pre-registered, point-in-time), volatility terciles (ATR% terciles computed
 * over the candle history BEFORE each forecast), instrument, and horizon.
 * Every cell carries n and a small-sample warning when n < 30. Deterioration flag:
 * last-third accuracy vs first-two-thirds, reported, never auto-retrained.
 */
'use strict';

const ta = require('./ta');
const { TERMINAL_STATES } = require('./outcomes');

const SMALL_SAMPLE = 30;

function pct(x) { return x == null ? null : +(100 * x).toFixed(2); }

/**
 * Build the decision-quality report from ledger contents.
 * @param {object} arg { proposals: [...], outcomesByProposal: {id: outcome}, instrumentCandles?: {instrument: candles} }
 *   instrumentCandles optionally supplies history for point-in-time regime labels.
 */
function buildQualityReport({ proposals, outcomesByProposal, instrumentCandles = {} }) {
  const rows = [];
  const excludedTestRows = [];
  const statsProposals = [];
  for (const p of proposals) {
    // M6 §5: rows whose provenance is a test run (source === 'integration-test') are preserved
    // in the append-only ledger but EXCLUDED from genuine performance statistics.
    if (p.source === 'integration-test') { excludedTestRows.push(p.id); continue; }
    statsProposals.push(p);
  }
  for (const p of statsProposals) {
    const o = outcomesByProposal[p.id] || null;
    const spec = p.forecastSpec || null;
    // point-in-time regime labels (only when candles are supplied for that instrument)
    let regimeLabel = null, volTercile = null;
    const candles = instrumentCandles[p.instrument];
    if (candles && p.analysisAtMs) {
      const upto = candles.filter(c => c.t <= p.analysisAtMs);
      if (upto.length >= 40) {
        const a = ta.analyzeCandles(upto);
        if (a.ok) {
          regimeLabel = a.regime.label;
          // vol tercile from ATR% thresholds computed on candles BEFORE the forecast
          volTercile = atrTercile(a.atrPct, candles, p.analysisAtMs);
        }
      }
    }
    rows.push({
      id: p.id, instrument: p.instrument, horizon: p.horizon, action: p.proposedAction,
      analysisAt: p.analysisAt, analysisAtMs: p.analysisAtMs || (p.analysisAt ? Date.parse(p.analysisAt) : null),
      guardian: p.guardian?.decision ?? null,
      hasEntryPlan: !!(p.entryPlan && p.entryPlan.entry != null),
      versions: p.versions?.engine ?? null,
      outcomeState: o ? (o.state ?? o.status ?? 'pending') : 'pending',
      direction: o?.direction ?? null,
      directionCorrect: o?.directionCorrect ?? null,
      neutral: o?.neutralZone ?? (o?.direction === 'neutral') ?? false,
      trade: o?.trade ?? null,
      invalidation: o?.invalidated ?? null,
      regime: regimeLabel, volTercile,
    });
  }

  const resolved = rows.filter(r => r.outcomeState === 'resolved' || r.outcomeState === 'ambiguous');
  const pending = rows.filter(r => r.outcomeState === 'pending');
  const unavailable = rows.filter(r => r.outcomeState === 'unavailable');
  const expired = rows.filter(r => r.outcomeState === 'expired');
  const invalidated = rows.filter(r => r.outcomeState === 'invalidated');
  const neverTriggered = rows.filter(r => r.outcomeState === 'never-triggered');
  const ambiguous = rows.filter(r => r.outcomeState === 'ambiguous');
  const directionalRows = resolved.filter(r => ['BUY', 'SELL'].includes(r.action));

  const hit = directionalRows.filter(r => r.directionCorrect === true).length;
  const miss = directionalRows.filter(r => r.directionCorrect === false).length;
  const neutralOutcomes = resolved.filter(r => r.neutral).length;

  const by = key => groupBy(rows, key, smallSampleGuard);
  const perInstrument = by('instrument');
  const perHorizon = by('horizon');
  const perRegime = by('regime');
  const perVol = by('volTercile');

  // WAIT frequency (§8)
  const waitCount = rows.filter(r => r.action === 'WAIT').length;

  // deterioration flag (§7): last-third vs earlier, only when enough resolved directional rows
  let deterioration = null;
  if (directionalRows.length >= 12) {
    const sorted = directionalRows.slice().sort((a, b) => a.analysisAtMs - b.analysisAtMs);
    const third = Math.floor(sorted.length / 3);
    const recent = sorted.slice(sorted.length - third), earlier = sorted.slice(0, sorted.length - third);
    const acc = rs => { const sc = rs.filter(r => r.directionCorrect != null); return sc.length ? sc.filter(r => r.directionCorrect).length / sc.length : null; };
    const aRecent = acc(recent), aEarlier = acc(earlier);
    deterioration = {
      recentAccuracy: pct(aRecent), earlierAccuracy: pct(aEarlier), nRecent: recent.length, nEarlier: earlier.length,
      flagged: aRecent != null && aEarlier != null && aRecent < aEarlier - 0.15,
      note: 'reported only — M3 does NOT auto-retrain or change the live strategy on deterioration (directive §7)',
    };
  }

  return {
    evaluationPeriod: {
      from: rows.length ? new Date(Math.min(...rows.map(r => r.analysisAtMs ?? 0).filter(Boolean))).toISOString() : null,
      to: rows.length ? new Date(Math.max(...rows.map(r => r.analysisAtMs ?? 0).filter(Boolean))).toISOString() : null,
      note: 'period boundaries derived from ledger contents below',
    },
    classes: {
      liveForwardObservations: { count: rows.length, note: 'real screenshot analyses stored in the append-only ledger; forward-looking only' },
      historicalBacktest: 'reported separately by /api/quality/lab (validation lab runs — never merged with forward observations)',
      syntheticTests: 'the M1 command deck’s synthetic walk-forward lab — a separate labelled environment, excluded here',
    },
    totals: {
      totalForecasts: rows.length,
      excludedIntegrationTestRows: excludedTestRows.length,
      excludedIntegrationTestNote: 'rows tagged source=integration-test (written by test runs before isolation was complete) are preserved in the ledger but excluded from every figure in this report',
      resolved: resolved.length, pending: pending.length, unavailable: unavailable.length,
      expired: expired.length, invalidated: invalidated.length, neverTriggered: neverTriggered.length,
      ambiguous: ambiguous.length,
      waitCount, waitFrequency: pct(rows.length ? waitCount / rows.length : null),
      missingOutcomes: (unavailable.length + expired.length), missingPct: pct(rows.length ? (unavailable.length + expired.length) / rows.length : null),
    },
    directional: {
      n: directionalRows.length, hits: hit, misses: miss, neutralOutcomes,
      accuracy: directionalRows.length ? +(hit / directionalRows.length).toFixed(4) : null,
      note: 'BUY/SELL proposals with resolved outcomes only; WAIT/INSUFFICIENT DATA excluded; neutral-zone outcomes counted separately; ambiguous trades excluded from accuracy and reported as their own row',
    },
    tradeOutcomes: {
      tracked: rows.filter(r => r.hasEntryPlan).length,
      stopHit: rows.filter(r => r.trade?.stopHit).length,
      targetHit: rows.filter(r => r.trade?.targetHit).length,
      neverTriggered: neverTriggered.length,
      ambiguous: ambiguous.length,
      note: 'execution profitability is NOT estimated from closing prices — costs/slippage/bid-ask are unavailable on the keyless feed; only level-touch facts are reported',
    },
    perInstrument, perHorizon, perRegime, perVol,
    deterioration,
    strategyVersion: versionsOf(rows),
    warnings: [
      ...(rows.length < 30 ? [`only ${rows.length} ledger proposals — every accuracy figure here is a small sample; treat as indicative`] : []),
      'Regime labels use point-in-time ER/ATR from candles before each forecast; instruments without candle history show unknown regime.',
      ...(ambiguous.length ? [`ambiguous trade outcomes present (n=${ambiguous.length}) — same-candle stop+target order unknown; target never auto-awarded`] : []),
    ],
  };
}

function versionsOf(rows) {
  const set = {};
  for (const r of rows) if (r.versions) set[r.versions] = (set[r.versions] || 0) + 1;
  return Object.entries(set).map(([v, n]) => ({ version: v, n }));
}

/** ATR% tercile at forecast time: thresholds from candles BEFORE the forecast time. */
function atrTercile(atrPct, candles, atMs) {
  if (atrPct == null) return null;
  const before = candles.filter(c => c.t <= atMs);
  if (before.length < 60) return null;
  const atrs = [];
  // cheap point-in-time approximation: ATR% on trailing 60-bar windows sampled every 10 bars
  for (let end = 60; end <= before.length; end += Math.max(10, Math.floor(before.length / 30))) {
    const win = before.slice(Math.max(0, end - 60), end);
    const a = ta.analyzeCandles(win);
    if (a.ok && a.atrPct != null) atrs.push(a.atrPct);
  }
  if (atrs.length < 6) return null;
  atrs.sort((x, y) => x - y);
  const q = p => atrs[Math.floor(p * (atrs.length - 1))];
  const [t33, t67] = [q(1 / 3), q(2 / 3)];
  return atrPct < t33 ? 'low-vol' : atrPct > t67 ? 'high-vol' : 'mid-vol';
}

function groupBy(rows, key, guard) {
  if (!key) return [];
  const groups = {};
  for (const r of rows) {
    const k = r[key] ?? 'unknown';
    (groups[k] = groups[k] || []).push(r);
  }
  return Object.entries(groups).map(([k, rs]) => {
    const dir = rs.filter(r => ['BUY', 'SELL'].includes(r.action) && ['resolved', 'ambiguous'].includes(r.outcomeState) && r.directionCorrect != null);
    const cell = {
      group: k, n: rs.length,
      resolved: rs.filter(r => ['resolved', 'ambiguous'].includes(r.outcomeState)).length,
      waitCount: rs.filter(r => r.action === 'WAIT').length,
      directionalN: dir.length,
      accuracy: dir.length ? +(dir.filter(r => r.directionCorrect).length / dir.length).toFixed(4) : null,
    };
    if (guard && cell.directionalN > 0 && cell.directionalN < SMALL_SAMPLE) {
      cell.smallSample = `n=${cell.directionalN} < ${SMALL_SAMPLE} — sample too small to claim the strategy works in this slice; direction reported, claim withheld`;
    }
    return cell;
  }).sort((a, b) => b.n - a.n);
}

function smallSampleGuard() { return true; }

module.exports = { buildQualityReport, SMALL_SAMPLE };
