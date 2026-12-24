/**
 * MONEYPULATOR M2 — market intelligence engine (directive §8/§9).
 *
 * Six modular components, each returning structured, traceable evidence:
 *   A. technical analyst   — lib/ta.js per-timeframe (structure, momentum, levels, indicators)
 *   B. market context      — lib/context.js (news, calendar state)
 *   C. volatility analyst  — below (ATR/realized vol per tf, liquidity notes)
 *   D. scenario engine     — below (bullish/bearish/neutral from A+C, WAIT first-class)
 *   E. risk guardian       — lib/risk-guardian.js (independent, veto-capable)
 *   F. explanation engine  — lib/explain.js (deterministic + optional bounded LLM)
 *
 * These are deterministic modules with ONE bounded LLM explanation call — not six
 * autonomous agents. The screenshot is an INPUT to analysis; market truth comes from
 * the retrieved candles. No probability percentages (M3 calibration is not built);
 * evidence strength is an explicitly uncalibrated score.
 */
'use strict';

const { resolveInstrument, getMarketData } = require('./market');
const ta = require('./ta');
const intentLib = require('./intent');
const contextLib = require('./context');
const guardian = require('./risk-guardian');
const { explain } = require('./explain');
const { compareScreenshotVsFeed } = require('./scenarios');
const frankfurter = require('../providers/market-frankfurter');

// dependency injection for deterministic tests (tests/m2.test.js passes fixture providers)
const defaultDeps = { getMarketData, getContext: contextLib.marketContext, getReference: frankfurter.latestRate };

const TF_ORDER = ['1m', '5m', '15m', '1h', '4h', '1d'];
const TF_BY_HORIZON = { scalping: '5m', intraday: '15m', swing: '4h', custom: '1h' };
const HORIZON_END_MS = { scalping: 60 * 60e3, intraday: 8 * 3600e3, swing: 14 * 86400e3, custom: 24 * 3600e3 };
const HORIZON_SUGGESTION = {
  scalping: 'next 15–60 minutes, subject to reassessment',
  intraday: 'next 2–6 hours, subject to reassessment',
  swing: 'several days to two weeks, subject to reassessment',
  custom: 'user-defined horizon — reassess at the stated horizon',
};

/** Map a chart timeframe label (M5, H1, D1, 15m, 1H, 60…) to an M2 timeframe key. */
function mapChartTimeframe(label) {
  if (!label || typeof label !== 'string') return null;
  const m = label.toUpperCase().replace(/\s/g, '');
  let mm = m.match(/^(\d+)(M|H|D|W)?$/);          // 5M / 15 / 60 / 1D style
  if (mm) {
    const n = parseInt(mm[1], 10);
    const unit = mm[2] || 'M';
    if (unit === 'M') return n === 1 ? '1m' : n === 5 ? '5m' : n === 15 ? '15m' : null;
    if (unit === 'H') return n === 1 ? '1h' : n === 4 ? '4h' : null;
    if (unit === 'D') return '1d';
    return null;
  }
  mm = m.match(/^(M|H|D|W)(\d+)$/);               // M5 / H1 / D1 style
  if (mm) {
    const n = parseInt(mm[2], 10);
    if (mm[1] === 'M') return n === 1 ? '1m' : n === 5 ? '5m' : n === 15 ? '15m' : null;
    if (mm[1] === 'H') return n === 1 ? '1h' : n === 4 ? '4h' : null;
    if (mm[1] === 'D') return '1d';
    return null;
  }
  if (m === '1D' || m === 'DAILY') return '1d';
  if (m === '1H' || m === 'HOURLY') return '1h';
  return null;
}

/** Module C — volatility & liquidity summary from the per-tf technicals. */
function volatilityAnalyst(mtf, mainTf, session) {
  const t = mtf.timeframes[mainTf]?.technicals;
  const vol = { timeframe: mainTf, atrPct: t?.atrPct ?? null, realizedVolPct: t?.realizedVolPct ?? null, session };
  const atr5m = mtf.timeframes['5m']?.technicals?.atrPct ?? mtf.timeframes['15m']?.technicals?.atrPct ?? null;
  vol.intradayVolPct = atr5m;
  vol.label = t == null ? 'unknown'
    : (t.atrPct ?? 0) > 1.5 ? 'elevated volatility (ATR > 1.5% of price — size accordingly)'
      : (t.atrPct ?? 0) < 0.25 ? 'low volatility (compressed ranges — breakout risk)'
        : 'normal volatility';
  vol.liquidity = 'bid/ask spread NOT available from the keyless feed — slippage/liquidity cannot be judged; stated, not invented';
  if (t?.volume?.present) vol.liquidity = `volume present on the feed (${t.volume.trend}); bid/ask spread still unavailable`;
  return vol;
}

/** Module D — scenario engine: deterministic evidence from technicals + vision facts. */
function buildEvidence({ mtf, mainTf, extraction, regime }) {
  const ev = [];   // { side: 'bullish'|'bearish'|'neutral', weight, fact, source }
  const add = (side, weight, fact, source) => ev.push({ side, weight, fact, source });
  const t = mtf.timeframes[mainTf]?.technicals;

  // higher-timeframe structure (1h/4h/1d)
  for (const tf of ['1d', '4h', '1h']) {
    const x = mtf.timeframes[tf]?.technicals;
    if (!x?.ok) continue;
    const lab = x.structure.label;
    if (lab.includes('uptrend')) add('bullish', 1.5, `${tf} structure: ${lab} — ${x.structure.evidence.join('; ')}`, `technical/${tf}`);
    else if (lab.includes('downtrend')) add('bearish', 1.5, `${tf} structure: ${lab} — ${x.structure.evidence.join('; ')}`, `technical/${tf}`);
    else add('neutral', 0.4, `${tf} structure: ${lab}`, `technical/${tf}`);
  }
  // main timeframe structure
  if (t?.ok) {
    const lab = t.structure.label;
    if (lab.includes('uptrend')) add('bullish', 1, `${mainTf} structure: ${lab}`, `technical/${mainTf}`);
    else if (lab.includes('downtrend')) add('bearish', 1, `${mainTf} structure: ${lab}`, `technical/${mainTf}`);
    if (t.ma.sma20 != null && t.ma.sma50 != null) {
      const above = t.ma.sma20 > t.ma.sma50;
      add(above ? 'bullish' : 'bearish', 0.5, `${mainTf} SMA20 ${t.ma.sma20} ${above ? '>' : '<'} SMA50 ${t.ma.sma50} (MA alignment)`, `technical/${mainTf}`);
    }
    if (t.rsi14 != null) {
      if (t.rsi14 >= 70) add('bearish', 0.5, `${mainTf} RSI ${t.rsi14} — stretched (overbought zone); pullback risk for longs`, `technical/${mainTf}`);
      else if (t.rsi14 <= 30) add('bullish', 0.5, `${mainTf} RSI ${t.rsi14} — washed out (oversold zone)`, `technical/${mainTf}`);
      else add('neutral', 0.2, `${mainTf} RSI ${t.rsi14} — mid-range`, `technical/${mainTf}`);
    }
    if (t.momentumRoc10 != null) add(t.momentumRoc10 > 0 ? 'bullish' : 'bearish', 0.5, `${mainTf} momentum: ${t.momentumRoc10 > 0 ? '+' : ''}${t.momentumRoc10}% over 10 bars`, `technical/${mainTf}`);
    // distance to levels
    const d = t.distToNearest;
    if (d?.support && d.support.atrUnits != null && d.support.atrUnits <= 1) add('bullish', 1, `price ${d.support.atrUnits} ATR above nearest support zone ${t.nearestSupport.mid} (pullback-to-support context)`, `technical/${mainTf}`);
    if (d?.resistance && d.resistance.atrUnits != null && d.resistance.atrUnits <= 1) add('bearish', 1, `price ${d.resistance.atrUnits} ATR below nearest resistance zone ${t.nearestResistance.mid} — room is limited`, `technical/${mainTf}`);
    // breakout state
    if (t.breakout?.status === 'breakout') add(t.breakout.zone === 'resistance' ? 'bullish' : 'bearish', 1, `${mainTf} breakout: ${t.breakout.detail}`, `technical/${mainTf}`);
    if (t.breakout?.status === 'failed-breakout') add(t.breakout.zone === 'resistance' ? 'bearish' : 'bullish', 1, `${mainTf} failed breakout: ${t.breakout.detail}`, `technical/${mainTf}`);
    // regime
    if (t.regime.label === 'ranging') add('neutral', 0.6, `${mainTf} condition: ranging (${t.regime.basis}) — directional follow-through is weak`, `technical/${mainTf}`);
    if (t.regime.label === 'trending') add('neutral', 0.1, `${mainTf} condition: trending (${t.regime.basis})`, `technical/${mainTf}`);
    // volume confirmation
    if (t.volume?.present && t.volume.trend.includes('above-average') && t.regime.label === 'trending') {
      add('neutral', 0.1, `volume above-average in a trending market (confirmation, not direction)`, `technical/${mainTf}`);
    }
  }
  // vision facts as weak corroborating evidence, always labelled
  for (const o of (extraction?.observations || [])) {
    if (o.kind !== 'fact') continue;
    const claim = `${o.claim} [vision fact, conf ${(o.confidence * 100).toFixed(0)}% — corroborating only, never sole evidence]`;
    if (/up|higher|support|rise|bull/i.test(o.claim)) add('bullish', 0.25, claim, 'vision');
    else if (/down|lower|resistance|fall|bear/i.test(o.claim)) add('bearish', 0.25, claim, 'vision');
  }
  return ev;
}

/** Module D continued — entry plan from data-supported zones only (directive §9). */
function buildEntryPlan({ t, direction, atr, lastPrice }) {
  if (!t?.ok || !atr || !t.nearestSupport || !t.nearestResistance) return null;
  if (direction === 'bullish') {
    const zone = t.nearestSupport;
    const entry = zone.mid;
    const stop = zone.lo - 1.0 * atr;
    const stopDistanceAtr = +((entry - stop) / atr).toFixed(2);
    const targetZone = t.nearestResistance;
    const target = targetZone && targetZone.mid > entry + 0.5 * atr ? targetZone.mid : null;
    const rr = target ? +((target - entry) / Math.max(1e-9, entry - stop)).toFixed(2) : null;
    return { direction, entryZone: { lo: +(zone.lo).toFixed(6), hi: +(zone.hi).toFixed(6), basis: `support zone (${zone.touches} touches, last ${zone.lastTouchT})` }, entry: +entry.toFixed(6), stop: +stop.toFixed(6), stopDistanceAtr, target: target != null ? +target.toFixed(6) : null, rr, note: 'candidate levels ONLY — derived from swing-zone data + 1.0 ATR stop offset; not a guaranteed exit; paper research only' };
  }
  if (direction === 'bearish') {
    const zone = t.nearestResistance;
    const entry = zone.mid;
    const stop = zone.hi + 1.0 * atr;
    const stopDistanceAtr = +((stop - entry) / atr).toFixed(2);
    const targetZone = t.nearestSupport;
    const target = targetZone && targetZone.mid < entry - 0.5 * atr ? targetZone.mid : null;
    const rr = target ? +((entry - target) / Math.max(1e-9, stop - entry)).toFixed(2) : null;
    return { direction, entryZone: { lo: +(zone.lo).toFixed(6), hi: +(zone.hi).toFixed(6), basis: `resistance zone (${zone.touches} touches, last ${zone.lastTouchT})` }, entry: +entry.toFixed(6), stop: +stop.toFixed(6), stopDistanceAtr, target: target != null ? +target.toFixed(6) : null, rr, note: 'candidate levels ONLY — derived from swing-zone data + 1.0 ATR stop offset; not a guaranteed exit; paper research only' };
  }
  return null;
}

/**
 * Full M2 analysis run.
 * @param {object} input { imageless analysis inputs:
 *   extraction (validated vision extraction | null),
 *   confirmed { instrument, timeframe (chart tf label), chartTime, horizon, intent, existingPosition, riskBudgetPct },
 *   now? }
 */
async function runAnalysis(input, { useLLM = true, deps = defaultDeps } = {}) {
  const now = input.now || Date.now();
  const confirmed = input.confirmed || {};
  const extraction = input.extraction;

  // ---- §6 intent: ask only for what is missing -------------------------------
  const answered = { horizon: confirmed.horizon, intent: confirmed.intent, existingPosition: confirmed.existingPosition, riskBudgetPct: confirmed.riskBudgetPct };
  const missing = intentLib.missingIntents(answered);
  if (missing.length) {
    return { status: 'need-input', questions: missing, note: 'MONEYPULATOR needs these before generating a proposal (asked only because they are missing):' };
  }
  const horizon = confirmed.horizon;
  const horizonLabel = intentLib.HORIZONS.find(h => h.key === horizon)?.label || horizon;

  // ---- instrument resolution --------------------------------------------------
  const inst = resolveInstrument(confirmed.instrument);
  if (!inst.ok) {
    return { status: 'unsupported-instrument', error: inst.error, note: 'Explicit unavailable state — no analysis is fabricated for an unresolvable instrument.' };
  }

  // ---- market data (module A input) -------------------------------------------
  const mtf = await deps.getMarketData(confirmed.instrument);   // class-appropriate timeframes
  const tfStatus = {};
  for (const tf of Object.keys(mtf.timeframes)) tfStatus[tf] = mtf.timeframes[tf].status;
  const horizonSup = intentLib.horizonSupport(horizon, tfStatus);
  if (mtf.status !== 'ok') {
    return {
      status: 'insufficient-data', instrument: inst, horizon, horizonSupport: horizonSup,
      note: 'No timeframe returned candles — INSUFFICIENT DATA (not a directional guess).',
      timeframesStatus: tfStatus,
    };
  }

  // main timeframe: chart timeframe if mappable, else by horizon
  const chartTf = mapChartTimeframe(confirmed.timeframe || extraction?.fields?.timeframe?.value);
  const mainTf = (chartTf && tfStatus[chartTf] === 'ok') ? chartTf : (tfStatus[TF_BY_HORIZON[horizon]] === 'ok' ? TF_BY_HORIZON[horizon] : Object.keys(mtf.timeframes).find(tf => mtf.timeframes[tf].status === 'ok'));
  const t = mtf.timeframes[mainTf];

  // per-timeframe technicals (module A)
  for (const tf of Object.keys(mtf.timeframes)) {
    const r = mtf.timeframes[tf];
    if (r.status === 'ok' && r.candles) r.technicals = ta.analyzeCandles(r.candles);
  }

  // ---- module C: volatility analyst -------------------------------------------
  const volatility = volatilityAnalyst(mtf, mainTf, mtf.session);

  // ---- module B: market context (news + calendar) ----------------------------
  const news = await deps.getContext(inst);

  // ---- reconciliation (§5: screenshot observations vs the actual feed) ----------
  const quote = mtf.quote;
  const meta = {
    instrument: confirmed.instrument,
    feedInstrument: inst.display,
    feedClass: inst.class,
    feedCurrency: quote?.currency || (inst.class === 'fx' ? inst.normalized.slice(3) : null),
    feedPriceType: 'indicative last price (unofficial keyless endpoint; delay unverified)',
  };
  const checks = compareScreenshotVsFeed(extraction, { rate: quote?.price ?? null }, meta);

  // reference cross-check for FX (Frankfurter daily — kept from M1, now as reference)
  let reference = null;
  if (inst.class === 'fx') {
    const ref = await deps.getReference(inst.normalized.slice(0, 3), inst.normalized.slice(3));
    if (ref.rate != null) {
      reference = { provider: 'frankfurter', rate: ref.rate, asOf: ref.asOf, lineage: ref.lineage, role: 'daily reference (ECB fixing — NOT live)' };
      const diff = quote?.price != null ? Math.abs(quote.price - ref.rate) / ref.rate : null;
      if (diff != null) checks.push({ check: 'live vs daily reference', status: diff < 0.01 ? 'ok' : 'note', note: `current feed ${quote.price.toFixed(4)} vs ECB daily reference ${ref.rate} (${(diff * 100).toFixed(2)}% apart${diff < 0.01 ? ' — consistent' : ' — intraday drift expected; large gaps deserve a re-check'})` });
    } else {
      reference = { provider: 'frankfurter', rate: null, asOf: null, lineage: ref.lineage, role: 'daily reference — unavailable, labelled' };
    }
  }

  // ---- module D: scenario engine ----------------------------------------------
  const evidence = buildEvidence({ mtf, mainTf, extraction });
  const bullScore = evidence.filter(e => e.side === 'bullish').reduce((s, e) => s + e.weight, 0);
  const bearScore = evidence.filter(e => e.side === 'bearish').reduce((s, e) => s + e.weight, 0);
  const net = +(bullScore - bearScore).toFixed(2);
  const conflict = bullScore > 0 && bearScore > 0 && Math.abs(net) < 1.5;

  let direction, action, conditional = false, actionReason;
  if (net >= 2) { direction = 'bullish'; action = 'BUY'; }
  else if (net <= -2) { direction = 'bearish'; action = 'SELL'; }
  else if (net >= 1) { direction = 'bullish'; action = 'WAIT'; conditional = true; actionReason = 'bullish lean but evidence strength is conditional (score 1–2): WAIT for confirmation'; }
  else if (net <= -1) { direction = 'bearish'; action = 'WAIT'; conditional = true; actionReason = 'bearish lean but evidence strength is conditional (score 1–2): WAIT for confirmation'; }
  else { direction = 'neutral'; action = 'WAIT'; actionReason = `evidence in balance (net ${net}) — WAIT`; }
  if (conflict) { action = 'WAIT'; actionReason = `conflicting evidence (supporting ${bullScore.toFixed(1)} vs opposing ${bearScore.toFixed(1)}) — WAIT rather than pick a side`; }

  // entry plan only for clear directional cases with data-supported zones
  const atr = t?.technicals?.atr14;
  const lastPrice = t?.technicals?.lastPrice;
  const entryPlan = (action === 'BUY' || action === 'SELL') && t?.technicals?.ok
    ? buildEntryPlan({ t: t.technicals, direction, atr, lastPrice })
    : null;
  if ((action === 'BUY' || action === 'SELL') && !entryPlan) {
    actionReason = 'no data-supported entry/stop levels available — WAIT for confirmation rather than an unsupported entry';
    action = 'WAIT'; conditional = true;
  }

  // ---- module E: risk guardian (independent) ----------------------------------
  const g = guardian.review({
    action, horizon, instrument: inst,
    dataStatus: mtf.status, okTimeframes: Object.keys(mtf.timeframes).filter(tf => mtf.timeframes[tf].status === 'ok'),
    horizonSupport: horizonSup, reconciliation: checks,
    quote, quoteAgeMinutes: quote ? quote.dataClass?.quoteAgeMinutes ?? (mtf.timeframes[mainTf]?.dataClass?.quoteAgeMinutes ?? null) : null,
    evidence: { bullCount: +bullScore.toFixed(1), bearCount: +bearScore.toFixed(1), conflict },
    entryPlan, riskBudgetPct: confirmed.riskBudgetPct != null ? Number(confirmed.riskBudgetPct) : null,
    sizingRequested: confirmed.intent === 'entry-sizing',
    session: mtf.session,
  });
  if (g.finalAction !== action) { action = g.finalAction; if (!actionReason && g.forcedReason) actionReason = g.forcedReason; }

  // ---- scenarios in M1-compatible shape (frontend compat) ----------------------
  const mkScen = (name, dir) => ({
    name, direction: dir,
    scoreLabel: 'uncalibrated evidence strength (NOT a probability; calibration is deferred to M3 after out-of-sample validation)',
    evidenceFor: evidence.filter(e => e.side === dir).map(e => `${e.fact} [${e.source}]`),
    evidenceAgainst: evidence.filter(e => e.side !== dir && e.side !== 'neutral').map(e => `${e.fact} [${e.source}]`),
    conditions: [], invalidation: null, horizon: HORIZON_SUGGESTION[horizon],
  });
  const bull = mkScen('Bullish scenario', 'bullish');
  bull.conditions = [`${mainTf} structure holds higher lows`, 'price reclaims/confirms above the nearest resistance zone on closes'];
  bull.invalidation = `a confirmed close through the nearest support zone${t?.technicals?.nearestSupport ? ` (${t.technicals.nearestSupport.lo}–${t.technicals.nearestSupport.hi})` : ''} would invalidate the bullish setup`;
  const bear = mkScen('Bearish scenario', 'bearish');
  bear.conditions = [`${mainTf} structure rolls into lower highs`, 'price loses the nearest support zone on closes'];
  bear.invalidation = `recovery back through the nearest resistance zone would invalidate the bearish setup`;
  const neutral = mkScen('Neutral / range scenario', 'neutral');
  neutral.conditions = ['price continues oscillating inside the identified zones without a confirmed breakout'];
  neutral.invalidation = 'two consecutive closes outside the swing-zone range';

  const verdict = action === 'WAIT' ? 'WAIT' : action === 'BUY' ? 'BULLISH — uncalibrated lean' : action === 'SELL' ? 'BEARISH — uncalibrated lean' : 'INSUFFICIENT DATA';
  const scenarios = {
    asOf: new Date(now).toISOString(),
    horizonNote: `${horizonLabel} horizon; data resolution: ${Object.keys(mtf.timeframes).filter(tf => mtf.timeframes[tf].status === 'ok').join(', ')}`,
    scenarios: [bull, bear, neutral],
    verdict, verdictReason: actionReason || g.forcedReason || `evidence-strength score ${net} (uncalibrated)`,
    scoreLabel: bull.scoreLabel,
    limitations: [],
  };
  if (!horizonSup.supported) scenarios.limitations.push(`horizon limitation: ${horizonSup.limitation}`);
  scenarios.limitations.push('score is an uncalibrated evidence-strength sum, NOT a probability of profit; no percentages are displayed');
  if (volatility.liquidity.includes('NOT available')) scenarios.limitations.push('spread/bid-ask unavailable on the keyless feed — execution quality cannot be assessed');
  if (news.calendar && !news.calendar.available) scenarios.limitations.push('economic calendar unavailable without credentials — upcoming high-impact events are NOT systematically covered');

  // ---- §9 proposal --------------------------------------------------------------
  const supporting = evidence.filter(e => e.side === (direction === 'bullish' ? 'bullish' : direction === 'bearish' ? 'bearish' : 'neutral')).map(e => e.fact);
  const opposing = evidence.filter(e => e.side !== 'neutral' && e.side !== (direction === 'bullish' ? 'bullish' : 'bearish')).map(e => e.fact);
  const proposal = {
    instrument: inst.display || inst.normalized,
    analysisTimestamp: new Date(now).toISOString(),
    horizon: horizon,
    horizonLabel,
    dataFreshness: {
      provider: quote ? `${quote.timeframe ? mtf.timeframes[quote.timeframe]?.via || 'yahoo' : 'yahoo'} (unofficial keyless endpoint)` : 'unavailable',
      quoteTime: quote?.quoteTime ?? null,
      dataClass: quote?.dataClass?.dataClassLabel ?? null,
      asOfCandles: t?.lastT ?? null,
    },
    marketRegime: null, // filled below from the main-timeframe technicals
    action,
    conditional,
    evidenceStrength: { net, bullScore: +bullScore.toFixed(2), bearScore: +bearScore.toFixed(2), label: `uncalibrated evidence-strength score ${net} of ±6 (NOT a probability; M3 calibration pending)` },
    supportingEvidence: supporting.slice(0, 8),
    opposingEvidence: opposing.slice(0, 8),
    alternativeScenario: action === 'BUY' ? bear.name : action === 'SELL' ? bull.name : `bull ${bullScore.toFixed(1)} / bear ${bearScore.toFixed(1)} balance`,
    confirmConditions: (action === 'BUY' ? bull : action === 'SELL' ? bear : neutral).conditions,
    invalidateConditions: [(action === 'BUY' ? bull : action === 'SELL' ? bear : neutral).invalidation],
    upcomingEvents: news.calendar,
    riskWarnings: [
      'Uncalibrated evidence — not a probability of profit; no percentages displayed.',
      'Feed is an unofficial keyless endpoint (delay unverified); broker prices may differ.',
      'No live-money execution exists in this system; any order remains entirely yours.',
      ...(entryPlan ? [entryPlan.note] : []),
      ...(news.calendar && !news.calendar.available ? ['Scheduled-event risk not covered (no calendar source) — verify events manually.'] : []),
    ],
    entryPlan,
    riskGuardian: { decision: g.decision, forcedReason: g.forcedReason, checks: g.checks },
    suggestedObservation: HORIZON_SUGGESTION[horizon],
  };
  proposal.marketRegime = {
    mainTimeframe: mainTf, structure: t?.technicals?.structure?.label ?? 'unknown',
    regime: t?.technicals?.regime?.label ?? 'unknown', volatility: volatility.label, basis: t?.technicals?.regime?.basis || null,
  };

  // ---- module F: explanation ------------------------------------------------------
  const explainInput = {
    instrument: proposal.instrument, horizon, horizonLabel: `${horizonLabel} (chart tf ${confirmed.timeframe || 'unknown'})`,
    action, actionReason: actionReason || g.forcedReason || null,
    why: evidence.filter(e => e.side !== 'neutral').slice(0, 6).map(e => ({ fact: e.fact })),
    alternative: proposal.alternativeScenario,
    confirmConditions: proposal.confirmConditions, invalidateConditions: proposal.invalidateConditions,
    evidenceStrengthLabel: proposal.evidenceStrength.label,
    horizonSuggestion: proposal.suggestedObservation, riskWarnings: proposal.riskWarnings,
    news: (news.articles || []).slice(0, 3).map(a => ({ title: a.title, publisher: a.publisher, publishedAt: a.publishedAt })),
  };
  const explanation = await explain(explainInput, { useLLM });

  // ---- M1-compat market block (frontend) ------------------------------------------
  const market = {
    rate: quote?.price ?? reference?.rate ?? null,
    asOf: quote?.quoteTime ?? reference?.asOf ?? null,
    dataClass: quote?.dataClass ?? null,
    session: mtf.session,
    lineage: { latest: mtf.timeframes[quote?.timeframe || mainTf]?.lineage || null, series: null, reference: reference?.lineage || null },
    features: null,   // legacy daily features; M2 features live in mtf/technicals
    reference,
  };

  return {
    status: 'ok',
    asOf: new Date(now).toISOString(),
    request: { ...confirmed, answeredIntents: { horizon: true, intent: true, existingPosition: true, riskBudgetPct: answered.riskBudgetPct ?? null } },
    instrument: inst,
    market,
    mtf: {
      mainTimeframe: mainTf, chartTimeframe: confirmed.timeframe || null, mappedChartTimeframe: chartTf,
      timeframes: Object.fromEntries(Object.entries(mtf.timeframes).map(([tf, r]) => [tf, {
        status: r.status, via: r.via, bars: r.count ?? (r.candles ? r.candles.length : 0),
        firstT: r.firstT, lastT: r.lastT, dataClass: r.dataClass ?? null, lineage: r.lineage,
        technicals: r.status === 'ok' ? r.technicals : null,
        closes: r.status === 'ok' && r.candles ? r.candles.slice(-60).map(c => c.c) : null, // compact snapshot for the ledger (§10)
      }])),
      notes: mtf.notes,
    },
    volatility,
    news,
    checks,
    scenarios,
    proposal: { ...proposal, explanation: { text: explanation.text, layer: explanation.layer } },
    horizonSupport: horizonSup,
    engineVersions: { engine: 'm2/1', ta: 'ta/1', guardian: 'guardian/1', explain: 'explain/1', scenario: 'scenario-m2/1' },
  };
}

module.exports = { runAnalysis, buildEvidence, buildEntryPlan, volatilityAnalyst, mapChartTimeframe, HORIZON_SUGGESTION, HORIZON_END_MS };
