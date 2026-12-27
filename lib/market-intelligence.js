/**
 * MONEYPULATOR M6 — market-intelligence engine (directive §4).
 *
 * A REAL analysis pipeline built on the existing architecture — no new providers,
 * no new data sources, no synthetic substitution:
 *   market data : lib/market.js (Yahoo chart v8 primary; Alpha Vantage optional fallback)
 *   technicals  : lib/ta.js (point-in-time, no look-ahead, tested since M2)
 *   news        : lib/context.js -> providers/news-gdelt.js (GDELT 2.0, real timestamps)
 *   sessions    : providers/market-yahoo.js sessionStatus (weekend/stale awareness)
 *   recording   : lib/forward-engine.js recordObservation (pre-registered, append-only)
 *
 * COMPLETED-CANDLE RULE (§4): every analytical input is computed from bars whose
 * interval has CLOSED at evaluation time. The forming bar (the last bar whose end
 * is in the future) is excluded and counted — the same hygiene the M5.1 forward
 * engine applies at evaluation time, now applied at ANALYSIS time.
 *
 * DECISION RULES (documented, deterministic, frozen before any outcome is known):
 *   Signal sources, all from completed candles only:
 *     S1 structure   : ta.marketStructure — HH/HL (bullish) / LH/LL (bearish) / mixed
 *     S2 trend MA     : SMA20 vs SMA50 on the main timeframe (golden/dead alignment)
 *     S3 momentum     : RSI(14) Wilder — >55 bullish / <45 bearish / else neutral
 *     S4 breakout     : ta.breakoutStatus vs nearest S/R zone
 *     S5 htf confirm  : same S1-S3 composite on the next-higher timeframe
 *   Scoring: each source votes {bullish:+1, bearish:-1, neutral:0}; sum = net.
 *   net >= +3  -> BUY candidate ; net <= -3 -> SELL candidate ; else WAIT.
 *   GATES (any one fails -> the stated decision downgrades, reason recorded):
 *     G1 data sufficiency : >= 20 completed bars main TF, >= 2 timeframes ok (else INSUFFICIENT DATA)
 *     G2 freshness        : last completed bar ends <= 3 days old (stale -> INSUFFICIENT DATA)
 *     G3 market session   : weekend for FX -> WAIT (no direction), reason recorded
 *     G4 conflict         : bull votes and bear votes both present with |net| < 3 -> WAIT
 *     G5 invalidation     : every directional candidate must carry a pre-registered
 *                           invalidation level (nearest opposing S/R zone or 1.5*ATR)
 *   No confidence percentages anywhere: the vote count is explicitly labelled
 *   UNCALIBRATED (no calibration has passed its display gate — M3/M4 findings stand).
 *
 * Session awareness (§4): weekend closure for FX (Sat/Sun UTC), stale-quote labels
 * from dataClass, and 'INSUFFICIENT DATA' rather than a guess whenever inputs are
 * not adequate. News carries publisher + publication time + retrieval time (real
 * timestamps) and is evidence-listed but never scored (not assumed causal).
 */
'use strict';

const { resolveInstrument, getMarketData } = require('./market');
const ta = require('./ta');
const contextLib = require('./context');
const forwardEngine = require('./forward-engine');

const ENGINE_VERSION = 'm6-market-intelligence/1';

/** TF ladder for higher-timeframe confirmation. */
const HTF_BY_TF = { '5m': '15m', '15m': '1h', '1h': '4h', '4h': '1d', '1d': '1d' };

/** Bar interval length in ms (for completed-candle arithmetic). */
const TF_MS = { '1m': 60e3, '5m': 5 * 60e3, '15m': 15 * 60e3, '1h': 3600e3, '4h': 4 * 3600e3, '1d': 86400e3 };

/** Drop bars whose interval has not closed yet. The forming bar's END must be <= now. */
function completedOnly(candles, nowMs, tfMs) {
  const completed = [], forming = [];
  for (const c of candles || []) {
    const end = c.t + tfMs;
    (end <= nowMs ? completed : forming).push(c);
  }
  return { completed, formingCount: forming.length, lastCompletedEnd: completed.length ? completed[completed.length - 1].t + tfMs : null };
}

/** S1+S2+S3 composite on one timeframe's completed candles. Deterministic. */
function tfVotes(technicals) {
  const votes = [];
  const push = (source, side, fact) => votes.push({ source, side, fact });
  // S1 structure (ta.js labels: 'uptrend (HH + HL)', 'downtrend (LH + LL)', mixed/range/unknown)
  const struct = technicals.structure?.label;
  if (struct === 'uptrend (HH + HL)') push('S1 structure', 'bullish', `${struct} (confirmed swings)`);
  else if (struct === 'downtrend (LH + LL)') push('S1 structure', 'bearish', `${struct} (confirmed swings)`);
  else if (struct && struct.startsWith('mixed — partial uptrend')) push('S1 structure', 'neutral', `structure ${struct} — partial confirmation only, no directional vote`);
  else if (struct && struct.startsWith('mixed — partial downtrend')) push('S1 structure', 'neutral', `structure ${struct} — partial confirmation only, no directional vote`);
  else push('S1 structure', 'neutral', `structure ${struct || 'unknown'} — no directional vote`);
  // S2 MA trend
  const { sma20, sma50 } = technicals.ma || {};
  if (sma20 != null && sma50 != null) {
    if (sma20 > sma50) push('S2 MA trend', 'bullish', `SMA20 ${sma20} > SMA50 ${sma50} (main TF, completed bars)`);
    else if (sma20 < sma50) push('S2 MA trend', 'bearish', `SMA20 ${sma20} < SMA50 ${sma50} (main TF, completed bars)`);
    else push('S2 MA trend', 'neutral', 'SMA20 == SMA50');
  }
  // S3 momentum
  const rsi = technicals.rsi14;
  if (rsi != null) {
    if (rsi > 55) push('S3 momentum', 'bullish', `RSI(14) ${rsi} > 55`);
    else if (rsi < 45) push('S3 momentum', 'bearish', `RSI(14) ${rsi} < 45`);
    else push('S3 momentum', 'neutral', `RSI(14) ${rsi} in 45-55 neutral band`);
  }
  return votes;
}

/**
 * Run the M6 market-intelligence pipeline for one instrument.
 * @param {object} opts { instrument, horizon?: 'scalping'|'intraday'|'swing', record?: bool, deps?: {getMarketData, getContext} }
 * @returns structured decision with evidence, contradictions, freshness, invalidation, risk context.
 */
async function analyze({ instrument, horizon = 'intraday', record = true, deps = {} }, { now = Date.now() } = {}) {
  const getMD = deps.getMarketData || getMarketData;
  const getCtx = deps.getContext || contextLib.marketContext;

  const inst = resolveInstrument(instrument);
  if (!inst.ok) {
    return { status: 'unsupported-instrument', error: inst.error, note: 'explicit unavailable — instrument could not be resolved; nothing fabricated' };
  }

  // ---- market data (existing architecture, real providers) ------------------
  const mtf = await getMD(inst.normalized);

  // ---- completed-candle hygiene on every timeframe ----------------------------
  const tfInfo = {};
  let okTfs = 0;
  for (const [tf, r] of Object.entries(mtf.timeframes || {})) {
    const tfMs = TF_MS[tf];
    const { completed, formingCount, lastCompletedEnd } = completedOnly(r.candles || [], now, tfMs);
    const technicals = completed.length >= ta.MIN_BARS_ANY ? ta.analyzeCandles(completed) : { ok: false, reason: `only ${completed.length} completed bars` };
    const stale = lastCompletedEnd != null && (now - lastCompletedEnd) > 3 * 86400e3;
    tfInfo[tf] = {
      status: r.status, barsTotal: (r.candles || []).length, completedBars: completed.length,
      formingExcluded: formingCount, lastCompletedEnd: lastCompletedEnd ? new Date(lastCompletedEnd).toISOString() : null,
      stale3d: stale, technicals: technicals.ok ? technicals : null,
      technicalsReason: technicals.ok ? null : (technicals.reason || 'insufficient completed bars'),
      dataClass: r.dataClass ?? null, via: r.via ?? null,
    };
    if (r.status === 'ok' && technicals.ok) okTfs++;
  }

  // ---- choose the main timeframe (horizon-appropriate, must have completed technicals)
  const TF_BY_HORIZON = { scalping: '5m', intraday: '15m', swing: '4h' };
  const candidates = [TF_BY_HORIZON[horizon] || '15m', '1h', '5m', '4h', '1d'];
  let mainTf = candidates.find(tf => tfInfo[tf] && tfInfo[tf].technicals) || null;

  const freshness = {
    asOfAnalysis: new Date(now).toISOString(),
    quoteTime: mtf.quote?.quoteTime ?? null,
    quoteAgeMinutes: mtf.quote?.dataClass?.quoteAgeMinutes ?? null,
    dataClass: mtf.quote?.dataClass?.dataClass ?? null,
    lastCompletedEnd: mainTf ? tfInfo[mainTf].lastCompletedEnd : null,
    provider: mtf.quote ? 'yahoo-chart-v8 (unofficial keyless; delay unverified)' : 'unavailable',
  };

  // G1 data sufficiency
  if (!mainTf || okTfs < 2) {
    const out = {
      status: 'ok', engine: ENGINE_VERSION, instrument: inst, horizon,
      decision: 'INSUFFICIENT DATA',
      decisionReason: `G1 data sufficiency failed: completed-candle technicals available on ${okTfs} timeframe(s) (need >= 2 incl. main TF${mainTf ? '' : ' — no main TF had >= 20 completed bars'}) — a directional decision is not fabricated from inadequate inputs`,
      freshness, timeframes: tfInfo,
      evidence: [], contradictions: [], riskContext: null, invalidation: null,
      note: 'every figure above comes from real completed candles of the live provider; nothing synthetic',
    };
    if (record) out.observation = recordForwardObservation(out, { instrument: inst, horizon });
    return out;
  }
  const main = tfInfo[mainTf];
  const mainT = main.technicals;

  // G2 freshness (stale data)
  if (main.stale3d) {
    const out = {
      status: 'ok', engine: ENGINE_VERSION, instrument: inst, horizon,
      decision: 'INSUFFICIENT DATA',
      decisionReason: `G2 freshness failed: last completed ${mainTf} bar ended ${main.lastCompletedEnd} (> 3 days old at ${freshness.asOfAnalysis}) — stale inputs, no directional guess`,
      freshness, timeframes: tfInfo,
      evidence: [], contradictions: [], riskContext: null, invalidation: null,
      note: 'explicit insufficient-data state rather than an analysis on stale candles',
    };
    if (record) out.observation = recordForwardObservation(out, { instrument: inst, horizon });
    return out;
  }

  // ---- votes from the main timeframe + higher-timeframe confirmation ----------
  const votes = tfVotes(mainT);

  // S4 breakout (main TF) — ta.js breakoutStatus: {zone, status: breakout|failed-breakout|none, detail}
  const brk = mainT.breakout;
  if (brk && brk.status === 'breakout') {
    const side = brk.zone === 'resistance' ? 'bullish' : 'bearish';
    votes.push({ source: 'S4 breakout', side, fact: `${brk.detail} (completed bars)` });
  } else if (brk && brk.status === 'failed-breakout') {
    // a failed upward breakout is bearish; a failed downward breakout is bullish
    const side = brk.zone === 'resistance' ? 'bearish' : 'bullish';
    votes.push({ source: 'S4 breakout', side, fact: `${brk.detail} (completed bars)` });
  }

  // S5 higher-timeframe confirmation
  const htf = HTF_BY_TF[mainTf];
  let htfVotes = [];
  if (tfInfo[htf] && tfInfo[htf].technicals) {
    htfVotes = tfVotes(tfInfo[htf].technicals);
    const hNet = htfVotes.reduce((s, v) => s + (v.side === 'bullish' ? 1 : v.side === 'bearish' ? -1 : 0), 0);
    votes.push({
      source: 'S5 htf confirm', side: hNet > 0 ? 'bullish' : hNet < 0 ? 'bearish' : 'neutral',
      fact: `${htf} composite: ${htfVotes.filter(v => v.side !== 'neutral').map(v => `${v.source.split(' ')[0]} ${v.side}`).join(', ') || 'all neutral'} (net ${hNet > 0 ? '+' : ''}${hNet})`,
    });
  } else {
    votes.push({ source: 'S5 htf confirm', side: 'neutral', fact: `${htf} unavailable or insufficient completed bars — no confirmation vote (labelled, not guessed)` });
  }

  const bullVotes = votes.filter(v => v.side === 'bullish');
  const bearVotes = votes.filter(v => v.side === 'bearish');
  const net = bullVotes.length - bearVotes.length;

  // ---- volatility & session context ------------------------------------------
  const volatility = {
    timeframe: mainTf, atrPct: mainT.atrPct, realizedVolPct: mainT.realizedVolPct,
    regime: mainT.regime?.label ?? null, regimeBasis: mainT.regime?.basis ?? null,
    note: 'ATR% / realized vol / Kaufman ER regime from completed bars only',
  };
  const session = mtf.session || null;
  const weekendFx = inst.class === 'fx' && ([0, 6].includes(new Date(now).getUTCDay()));
  const sessionInfo = {
    raw: session,
    weekendFx,
    note: weekendFx ? 'FX weekend closure (Sat/Sun UTC) — a directional decision cannot be acted on or evaluated until the market reopens; recorded as WAIT with this reason' : (session?.market || 'session state unknown'),
  };

  // ---- deterministic decision -------------------------------------------------
  let decision, reason;
  if (net >= 3) decision = 'BUY';
  else if (net <= -3) decision = 'SELL';
  else decision = 'WAIT';

  const conflict = bullVotes.length > 0 && bearVotes.length > 0 && Math.abs(net) < 3;

  // G3 session gate: FX weekend -> WAIT (never a fresh directional signal)
  if (weekendFx && decision !== 'WAIT') { decision = 'WAIT'; reason = `G3 session gate: FX weekend (${sessionInfo.note}) — the ${net >= 3 ? 'bullish' : 'bearish'} vote pattern is recorded but no actionable direction is proposed while the market is closed`; }
  // G4 conflict gate
  else if (conflict) { reason = `G4 conflict gate: ${bullVotes.length} bullish vs ${bearVotes.length} bearish vote(s), net ${net >= 0 ? '+' : ''}${net} — WAIT rather than pick a side`; }
  else if (decision === 'WAIT') { reason = `net vote ${net >= 0 ? '+' : ''}${net} below the |3| directional threshold — WAIT (evidence not strong enough; uncalibrated vote counts, never a probability)`; }
  // a WAIT decided on a weekend still carries the weekend caveat in its reason
  if (weekendFx && decision === 'WAIT' && reason && !reason.startsWith('G3')) {
    reason += ` — G3 session note: FX weekend (${sessionInfo.note})`;
  }

  // G5 invalidation level (required for directional candidates)
  let invalidation = null;
  if (decision === 'BUY' || decision === 'SELL') {
    const zone = decision === 'BUY' ? mainT.nearestSupport : mainT.nearestResistance;
    const atr = mainT.atr14 ?? null;
    const price = mainT.lastPrice;
    if (zone) {
      invalidation = {
        level: decision === 'BUY' ? zone.lo : zone.hi,
        kind: `${decision === 'BUY' ? 'support' : 'resistance'} zone edge`,
        zone: { lo: zone.lo, hi: zone.hi },
        rule: `a completed-bar close beyond ${decision === 'BUY' ? zone.lo : zone.hi} invalidates the ${decision} case (pre-registered now, before any outcome is known)`,
        atrDistance: atr && price ? +(Math.abs((decision === 'BUY' ? zone.lo : zone.hi) - price) / atr).toFixed(2) : null,
      };
    } else {
      // no zone available: ATR-based fallback level, still pre-registered
      const lvl = atr && price ? (decision === 'BUY' ? price - 1.5 * atr : price + 1.5 * atr) : null;
      invalidation = {
        level: lvl != null ? +lvl.toFixed(6) : null, kind: '1.5*ATR fallback (no confirmed S/R zone)',
        rule: lvl != null ? `a completed-bar close beyond ${lvl.toFixed(4)} invalidates the ${decision} case` : 'no level available — decision downgraded',
        atrDistance: 1.5,
      };
      if (lvl == null) { decision = 'WAIT'; reason = 'G5 invalidation gate: no data-supported invalidation level — directional candidate downgraded to WAIT'; }
    }
  }

  // ---- news (real source, timestamps, attribution; never scored) -------------
  let news = null;
  try {
    const ctx = await getCtx(inst);
    news = {
      available: (ctx.articles || []).length > 0,
      count: (ctx.articles || []).length,
      lineage: ctx.lineage,
      items: (ctx.articles || []).slice(0, 5).map(a => ({
        title: a.title, publisher: a.publisher, publishedAt: a.publishedAt, retrievedAt: a.retrievedAt, url: a.url,
      })),
      note: 'GDELT indexed headlines — unverified facts with real publication timestamps; listed as context, NEVER scored as direction (not assumed causal)',
    };
  } catch (e) {
    news = { available: false, count: 0, items: [], error: `news provider failed: ${e.message}`, note: 'news unavailable — analysis proceeds WITHOUT news context; this is labelled, not substituted' };
  }

  // ---- risk context (paper-trading architecture, no execution) ------------------
  const riskContext = {
    volatility,
    session: sessionInfo,
    sizingNote: 'any order remains entirely yours: this system has NO live-money execution (paper portfolios only — M5 architecture)',
    atrStopReference: invalidation ? invalidation.level : null,
    atrPct: mainT.atrPct,
    staleWarning: freshness.dataClass === 'delayed' && (freshness.quoteAgeMinutes ?? 0) > 60 ? `quote age ${freshness.quoteAgeMinutes} min — delayed feed` : null,
  };

  const evidence = votes.filter(v => v.side === (decision === 'SELL' ? 'bearish' : 'bullish')).map(v => `${v.source}: ${v.fact}`);
  const contradictions = votes.filter(v => v.side === (decision === 'SELL' ? 'bullish' : 'bearish')).map(v => `${v.source}: ${v.fact}`);

  const out = {
    status: 'ok', engine: ENGINE_VERSION, asOf: new Date(now).toISOString(),
    instrument: { display: inst.display, normalized: inst.normalized, class: inst.class },
    horizon, mainTimeframe: mainTf,
    decision, decisionReason: reason,
    evidenceStrength: {
      net, bullVotes: bullVotes.length, bearVotes: bearVotes.length,
      label: 'UNCALIBRATED vote count — no calibration has passed its display gate; NOT a probability; no percentages are displayed',
    },
    evidence, contradictions,
    freshness, timeframes: tfInfo,
    volatility, session: sessionInfo, news,
    invalidation, riskContext,
    rules: 'S1 structure | S2 MA trend | S3 RSI momentum | S4 breakout | S5 htf composite; net >= +3 BUY, <= -3 SELL, else WAIT; gates G1 sufficiency, G2 freshness, G3 FX-weekend, G4 conflict, G5 invalidation level',
    note: 'inputs: real completed candles + real news timestamps; forming bars excluded and counted; no synthetic substitution anywhere',
  };

  // ---- forward-observation recording (§4: recorded BEFORE outcomes are known) --
  if (record) out.observation = recordForwardObservation(out, { instrument: inst, horizon });

  return out;
}

/** Record the decision as a pre-registered forward observation (existing M5 engine). */
function recordForwardObservation(out, { instrument, horizon }) {
  // referencePrice: the main-TF last COMPLETED-bar close — deterministic, replayable
  // from the same candles, and never fabricated. Required before recording (refused otherwise).
  const mainTf = out.mainTimeframe || (out.timeframes && Object.keys(out.timeframes).find(tf => out.timeframes[tf].technicals));
  const t = mainTf ? out.timeframes[mainTf] : null;
  const referencePrice = t && t.technicals ? t.technicals.lastPrice : null;
  const common = {
    strategyId: 'm6-intel-v1',
    strategyVersion: ENGINE_VERSION,
    instrument: instrument.normalized,
    instrumentClass: instrument.class,
    provider: 'yahoo-chart-v8',
    referencePrice,
    quoteType: 'main-timeframe last completed-bar close',
    horizon,
    action: out.decision,
    dataFreshness: {
      quoteTime: out.freshness?.quoteTime ?? null,
      ageMinutes: out.freshness?.quoteAgeMinutes ?? null,
      stale: !!(out.timeframes && Object.values(out.timeframes).some(tf => tf.stale3d)),
    },
    technicalFeatures: {
      mainTimeframe: out.mainTimeframe || null,
      atrPct: out.volatility?.atrPct ?? null, realizedVolPct: out.volatility?.realizedVolPct ?? null,
      regime: out.volatility?.regime ?? null, netVotes: out.evidenceStrength?.net ?? null,
    },
    marketRegime: out.volatility?.regime ?? null,
    supportingEvidence: (out.evidence || []).slice(0, 8),
    contradictoryEvidence: (out.contradictions || []).slice(0, 8),
    invalidationRules: out.invalidation ? [out.invalidation.rule] : ['none pre-registered for WAIT/INSUFFICIENT DATA'],
    newsReferences: (out.news?.items || []).slice(0, 3).map(n => ({ title: n.title, publisher: n.publisher, publishedAt: n.publishedAt, url: n.url })),
    dataHygiene: {
      rule: 'analysis uses only bars whose interval has closed; forming bars excluded and counted per timeframe',
      formingExcludedByTf: Object.fromEntries(Object.entries(out.timeframes || {}).map(([tf, tfInfo]) => [tf, tfInfo.formingExcluded])),
    },
  };
  if (!(referencePrice > 0)) {
    return { ok: false, error: 'observation refused: referencePrice unavailable (no completed-bar close — no fabricated price recorded)' };
  }
  common.referencePrice = +referencePrice.toFixed(6);   // deterministic, replayable
  return forwardEngine.recordObservation(common);
}

module.exports = { analyze, completedOnly, tfVotes, TF_MS, ENGINE_VERSION };
