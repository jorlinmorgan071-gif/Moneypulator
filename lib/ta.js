/**
 * MONEYPULATOR M2 — technical-analysis library (directive §4).
 * Pure, deterministic functions over OHLCV candle arrays.
 *
 * LOOK-AHEAD RULES (enforced and tested):
 *   - Every series value at index i is computed ONLY from bars [0..i] (backward-looking).
 *   - Swing points are fractal extremes confirmed k bars later; each swing records
 *     `confirmIndex` = the bar at which it BECAME identifiable. A swing is only
 *     "visible" at query time T if confirmIndex <= T. Nothing peeks at future bars.
 *   - All indicators are series (aligned arrays) so callers can evaluate at any
 *     historical index; prefix-consistency is unit-tested in tests/m2.test.js.
 *
 * Candle: { t: msEpoch, o, h, l, c, v: number|null }
 */
'use strict';

const MIN_BARS_FULL = 60;   // below this the analysis is degraded (fewer features)
const MIN_BARS_ANY = 20;    // below this: insufficient

// ------------------------------------------------------------------ primitives
/** Simple moving average. Returns array aligned to input; null until index period-1. */
function sma(values, period) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

/** EMA. Seed = SMA of the first `period` values (standard Wilder convention); null before seed. */
function ema(values, period) {
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  let seed = 0;
  for (let i = 0; i < period; i++) seed += values[i];
  seed /= period;
  out[period - 1] = seed;
  const a = 2 / (period + 1);
  for (let i = period; i < values.length; i++) out[i] = out[i - 1] + a * (values[i] - out[i - 1]);
  return out;
}

/**
 * RSI(14), Wilder smoothing.
 * First avg = mean of the first 14 deltas (gains / losses separately) at index 14;
 * then avg = (prev*(p-1) + current)/p. RSI = 100 - 100/(1+RS); RS = avgGain/avgLoss
 * (avgLoss = 0 -> RSI 100 by convention).
 */
function rsiWilder(closes, period = 14) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  let avgGain = gain / period, avgLoss = loss / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + (d > 0 ? d : 0)) / period;
    avgLoss = (avgLoss * (period - 1) + (d < 0 ? -d : 0)) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

/**
 * ATR(14), Wilder. TR[i] = max(h-l, |h - c[i-1]|, |l - c[i-1]|);
 * first ATR at index 14 = mean(TR[1..14]); then ATR = (prev*13 + TR)/14.
 */
function atrWilder(candles, period = 14) {
  const out = new Array(candles.length).fill(null);
  if (candles.length <= period) return out;
  let sum = 0;
  const tr = i => Math.max(candles[i].h - candles[i].l, Math.abs(candles[i].h - candles[i - 1].c), Math.abs(candles[i].l - candles[i - 1].c));
  for (let i = 1; i <= period; i++) sum += tr(i);
  let atr = sum / period;
  out[period] = atr;
  for (let i = period + 1; i < candles.length; i++) { atr = (atr * (period - 1) + tr(i)) / period; out[i] = atr; }
  return out;
}

/** Realized volatility: stdev of the last n log-returns, expressed in % per bar. */
function realizedVolPct(closes, n = 20) {
  if (closes.length < n + 1) return null;
  const rets = [];
  for (let i = closes.length - n; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const m = rets.reduce((s, x) => s + x, 0) / rets.length;
  const v = rets.reduce((s, x) => s + (x - m) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(v) * 100;
}

/** Rate of change over n bars (momentum): c[i]/c[i-n] - 1. */
function roc(closes, n = 10) {
  if (closes.length <= n) return null;
  return closes[closes.length - 1] / closes[closes.length - 1 - n] - 1;
}

// ------------------------------------------------------------------ swings & structure
/**
 * Fractal swing points (k=2 default): bar i is a swing-high extreme if h[i] is strictly
 * greater than the k highs on each side. The swing is only CONFIRMED at bar i+k (when the
 * k following bars have printed) — `confirmIndex` records when it became identifiable.
 */
function findSwings(candles, k = 2) {
  const swings = [];
  const n = candles.length;
  for (let i = k; i < n - k; i++) {
    let isHigh = true, isLow = true;
    for (let j = i - k; j <= i + k; j++) {
      if (j === i) continue;
      if (candles[j].h >= candles[i].h) isHigh = false;
      if (candles[j].l <= candles[i].l) isLow = false;
    }
    if (isHigh) swings.push({ type: 'high', index: i, confirmIndex: i + k, price: candles[i].h, t: candles[i].t });
    if (isLow) swings.push({ type: 'low', index: i, confirmIndex: i + k, price: candles[i].l, t: candles[i].t });
  }
  return swings.sort((a, b) => a.index - b.index);
}

/**
 * Market structure from CONFIRMED swings (§4: HH/HL, LH/LL, swing highs/lows).
 * Compares the most recent swing highs pair and swing lows pair.
 */
function marketStructure(swings) {
  const highs = swings.filter(s => s.type === 'high');
  const lows = swings.filter(s => s.type === 'low');
  const out = { label: 'unknown', hh: false, hl: false, lh: false, ll: false, evidence: [] };
  if (highs.length >= 2) {
    out.hh = highs[highs.length - 1].price > highs[highs.length - 2].price;
    out.lh = !out.hh;
    out.evidence.push(`last two swing highs: ${out.hh ? 'higher high' : 'lower high'} (${highs[highs.length - 2].price} -> ${highs[highs.length - 1].price})`);
  }
  if (lows.length >= 2) {
    out.hl = lows[lows.length - 1].price > lows[lows.length - 2].price;
    out.ll = !out.hl;
    out.evidence.push(`last two swing lows: ${out.hl ? 'higher low' : 'lower low'} (${lows[lows.length - 2].price} -> ${lows[lows.length - 1].price})`);
  }
  if (out.hh && out.hl) out.label = 'uptrend (HH + HL)';
  else if (out.lh && out.ll) out.label = 'downtrend (LH + LL)';
  else if (out.hh || out.hl) out.label = 'mixed — partial uptrend structure';
  else if (out.lh || out.ll) out.label = 'mixed — partial downtrend structure';
  else if (highs.length && lows.length) out.label = 'range';
  return out;
}

/**
 * Support/resistance zones: cluster swing prices within tolerance = 0.25 * ATR.
 * A zone's side is relative to the CURRENT price (above -> resistance, below -> support).
 * touches = number of swing points in the cluster; lastTouchIndex = most recent swing in it.
 */
function supportResistanceZones(candles, swings, atr, currentPrice) {
  if (!atr || !swings.length) return [];
  const tol = 0.25 * atr;
  const clusters = [];
  for (const s of swings) {
    const hit = clusters.find(c => Math.abs(c.mid - s.price) <= tol);
    if (hit) {
      hit.points.push(s);
      hit.mid = hit.points.reduce((x, p) => x + p.price, 0) / hit.points.length;
      hit.lo = Math.min(hit.lo, s.price); hit.hi = Math.max(hit.hi, s.price);
    } else {
      clusters.push({ points: [s], mid: s.price, lo: s.price, hi: s.price });
    }
  }
  return clusters.map(c => {
    const lastPoint = c.points.reduce((a, b) => (a.index > b.index ? a : b));
    return {
      side: c.mid > currentPrice ? 'resistance' : 'support',
      lo: +c.lo.toFixed(6), hi: +c.hi.toFixed(6), mid: +c.mid.toFixed(6),
      touches: c.points.length,
      lastTouchIndex: lastPoint.index,
      lastTouchT: new Date(lastPoint.t).toISOString(),
      formedBy: c.points.map(p => p.type).join('/'),
    };
  }).sort((a, b) => b.touches - a.touches);
}

/**
 * Breakout state vs a zone (§4: breakouts AND failed breakouts).
 * Examines the last `lookback` closes: consecutive closes beyond the zone boundary
 * => breakout in progress; a close beyond followed by a close back inside => failed.
 */
function breakoutStatus(candles, zone, lookback = 6) {
  const n = candles.length;
  const from = Math.max(0, n - lookback);
  const closes = candles.slice(from).map(c => c.c);
  if (zone.side === 'resistance') {
    let above = 0;
    for (let i = closes.length - 1; i >= 0 && closes[i] > zone.hi; i--) above++;
    const anyAbove = closes.some(c => c > zone.hi);
    if (above >= 2) return { zone: 'resistance', status: 'breakout', detail: `${above} consecutive closes above resistance ${zone.hi}` };
    if (anyAbove && closes[closes.length - 1] <= zone.hi) return { zone: 'resistance', status: 'failed-breakout', detail: `closed above resistance ${zone.hi} but the last close is back inside (${closes[closes.length - 1]})` };
    return { zone: 'resistance', status: 'none', detail: `no closes above resistance ${zone.hi} in the last ${lookback} bars` };
  }
  let below = 0;
  for (let i = closes.length - 1; i >= 0 && closes[i] < zone.lo; i--) below++;
  const anyBelow = closes.some(c => c < zone.lo);
  if (below >= 2) return { zone: 'support', status: 'breakout', detail: `${below} consecutive closes below support ${zone.lo}` };
  if (anyBelow && closes[closes.length - 1] >= zone.lo) return { zone: 'support', status: 'failed-breakout', detail: `closed below support ${zone.lo} but the last close is back above (${closes[closes.length - 1]})` };
  return { zone: 'support', status: 'none', detail: `no closes below support ${zone.lo} in the last ${lookback} bars` };
}

/**
 * Trending vs ranging (§4). Kaufman Efficiency Ratio over 20 bars:
 *   ER = |close[-1] - close[-21]| / sum(|close[i]-close[i-1]|) over the window.
 *   ER > 0.35 trending; ER < 0.15 ranging; else transitional.
 * Plus SMA20 slope agreement (slope over 5 bars, ATR-normalized).
 */
function trendingVsRanging(candles, atr) {
  const closes = candles.map(c => c.c);
  const n = 20;
  if (closes.length < n + 1) return { label: 'unknown', er: null, slope: null };
  let absSum = 0;
  for (let i = closes.length - n; i < closes.length; i++) absSum += Math.abs(closes[i] - closes[i - 1]);
  const er = absSum ? Math.abs(closes[closes.length - 1] - closes[closes.length - 1 - n]) / absSum : 0;
  const s = sma(closes, 20);
  const i2 = closes.length - 1, i1 = closes.length - 6;
  const slope = (s[i2] != null && s[i1] != null && atr) ? (s[i2] - s[i1]) / (5 * atr) : null;
  let label;
  if (er > 0.35) label = 'trending';
  else if (er < 0.15) label = 'ranging';
  else label = 'transitional';
  return { label, er: +er.toFixed(3), sma20SlopeAtr: slope != null ? +slope.toFixed(4) : null, basis: `Kaufman ER(20)=${er.toFixed(3)} (trending >0.35, ranging <0.15)${slope != null ? `; SMA20 slope ${slope >= 0 ? '+' : ''}${slope.toFixed(3)} ATR/bar` : ''}` };
}

// ------------------------------------------------------------------ per-timeframe summary
/**
 * Full per-timeframe analysis of a candle array (module A "technical analyst" input).
 * All values computed from candles only — never from the image or an LLM (directive §4).
 */
function analyzeCandles(candles) {
  if (!candles || candles.length < MIN_BARS_ANY) {
    return { ok: false, reason: `only ${candles ? candles.length : 0} bars (need >= ${MIN_BARS_ANY})`, bars: candles ? candles.length : 0 };
  }
  const closes = candles.map(c => c.c);
  const last = candles[candles.length - 1];
  const lastPrice = last.c;
  const atrArr = atrWilder(candles, 14);
  const atr = atrArr[atrArr.length - 1];
  const s20 = sma(closes, 20), s50 = sma(closes, 50), e20 = ema(closes, 20);
  const rsiArr = rsiWilder(closes, 14);
  const swings = findSwings(candles, 2);
  const structure = marketStructure(swings);
  const zones = supportResistanceZones(candles, swings, atr, lastPrice);
  // nearest zones to current price
  const supports = zones.filter(z => z.side === 'support');
  const resistances = zones.filter(z => z.side === 'resistance');
  const nearestSupport = supports.length ? supports.reduce((a, b) => Math.abs(a.mid - lastPrice) < Math.abs(b.mid - lastPrice) ? a : b) : null;
  const nearestResistance = resistances.length ? resistances.reduce((a, b) => Math.abs(a.mid - lastPrice) < Math.abs(b.mid - lastPrice) ? a : b) : null;
  const breakout = zones.length ? breakoutStatus(candles, nearestResistance || zones[0]) : null;
  const regime = trendingVsRanging(candles, atr);
  // volume confirmation (only when the venue reports volume)
  let volume = null;
  if (candles.some(c => c.v != null)) {
    const vols = candles.map(c => c.v ?? 0);
    const avg5 = vols.slice(-5).reduce((s, x) => s + x, 0) / 5;
    const avg20 = vols.slice(-20).reduce((s, x) => s + x, 0) / Math.min(20, vols.length);
    volume = { present: true, avg5: +avg5.toFixed(0), avg20: +avg20.toFixed(0), trend: avg20 ? (avg5 > avg20 * 1.2 ? 'above-average (recent 5-bar volume >1.2x the 20-bar mean — confirmation)' : avg5 < avg20 * 0.8 ? 'below-average (thinning)' : 'average') : 'unknown' };
  }
  const round = (x, d = 6) => (x == null ? null : +(+(x).toFixed(d)));
  return {
    ok: true, bars: candles.length,
    degraded: candles.length < MIN_BARS_FULL,
    firstT: new Date(candles[0].t).toISOString(), lastT: new Date(last.t).toISOString(),
    lastPrice,
    ma: { sma20: round(s20[s20.length - 1]), sma50: round(s50[s50.length - 1]), ema20: round(e20[e20.length - 1]), sma20SlopeAtr: regime.sma20SlopeAtr,
      note: 'SMA20/SMA50/EMA20; slope = SMA20 change over 5 bars normalized by ATR' },
    rsi14: rsiArr[rsiArr.length - 1] != null ? +rsiArr[rsiArr.length - 1].toFixed(1) : null,
    rsiNote: 'RSI(14), Wilder — point-in-time at the last bar',
    atr14: round(atr), atrPct: atr ? +(100 * atr / lastPrice).toFixed(3) : null,
    realizedVolPct: round(realizedVolPct(closes, 20), 4),
    momentumRoc10: roc(closes, 10) != null ? +(100 * roc(closes, 10)).toFixed(2) : null,
    swings: swings.slice(-8).map(s => ({ type: s.type, price: round(s.price), index: s.index, confirmIndex: s.confirmIndex, confirmT: new Date(candles[s.confirmIndex].t).toISOString() })),
    swingsCount: swings.length,
    structure,
    zones: zones.slice(0, 6),
    nearestSupport, nearestResistance,
    distToNearest: nearestSupport || nearestResistance ? {
      support: nearestSupport ? { price: nearestSupport.mid, pct: +(100 * (lastPrice - nearestSupport.mid) / lastPrice).toFixed(2), atrUnits: atr ? +((lastPrice - nearestSupport.mid) / atr).toFixed(2) : null } : null,
      resistance: nearestResistance ? { price: nearestResistance.mid, pct: +(100 * (nearestResistance.mid - lastPrice) / lastPrice).toFixed(2), atrUnits: atr ? +((nearestResistance.mid - lastPrice) / atr).toFixed(2) : null } : null,
    } : null,
    breakout,
    regime,
    volume,
    formulas: 'RSI/ATR Wilder; SMA/EMA standard; swings k=2 fractal with confirmIndex; zones clustered at 0.25*ATR; ER(20)',
  };
}

module.exports = {
  sma, ema, rsiWilder, atrWilder, realizedVolPct, roc,
  findSwings, marketStructure, supportResistanceZones, breakoutStatus, trendingVsRanging,
  analyzeCandles, MIN_BARS_ANY, MIN_BARS_FULL,
};
