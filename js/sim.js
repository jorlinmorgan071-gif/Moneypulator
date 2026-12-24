/**
 * MONEYPULATOR — Market Simulation Core
 * Point-in-time synthetic market with regimes, quality gates and a data ledger.
 * Every price the engine ever sees is generated forward — no look-ahead.
 */
'use strict';

window.MP = window.MP || {};

MP.Sim = (() => {
  // ---- seeded RNG (mulberry32): reproducible market histories ----
  let _s = 42;
  const rand = () => {
    _s |= 0; _s = (_s + 0x6D2B79F5) | 0;
    let t = Math.imul(_s ^ (_s >>> 15), 1 | _s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const gauss = () => {
    let u = 0, v = 0;
    while (u === 0) u = rand();
    while (v === 0) v = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  const state = {
    seed: 42,
    reseed(n) { _s = (n | 0) || 42; this.seed = n; },
  };

  // ---- market regimes (Table: trend / vol / crash / recovery weighting) ----
  const REGIMES = {
    quiet:    { mu: 0.0002, vol: 0.008,  jump: 0.0005, label: 'Low-vol drift' },
    trend:    { mu: 0.0012, vol: 0.012,  jump: 0.0008, label: 'Sustained uptrend' },
    volatile: { mu: 0.0000, vol: 0.026,  jump: 0.004,  label: 'High turbulence' },
    bear:     { mu: -0.0022, vol: 0.032, jump: 0.010,  label: 'Drawdown regime' },
    recovery: { mu: 0.0018, vol: 0.018,  jump: 0.002,  label: 'Post-stress rebound' },
  };
  const REGIME_SEQ = ['quiet', 'trend', 'volatile', 'quiet', 'bear', 'recovery', 'trend', 'volatile', 'quiet', 'recovery'];

  // ---- asset universe ----
  const ASSETS = [
    { sym: 'AAPL', name: 'Apple Inc.',       sector: 'Technology',  px: 178, beta: 1.15, shares: 15_400, div: 0.0044 },
    { sym: 'MSFT', name: 'Microsoft Corp.',  sector: 'Technology',  px: 372, beta: 1.08, shares: 7_450,  div: 0.0072 },
    { sym: 'NVDA', name: 'NVIDIA Corp.',    sector: 'Technology',  px: 478, beta: 1.72, shares: 2_470,  div: 0.0003 },
    { sym: 'JPM',  name: 'JPMorgan Chase',   sector: 'Financials',  px: 186, beta: 1.05, shares: 2_882,  div: 0.0248 },
    { sym: 'XOM',  name: 'Exxon Mobil',      sector: 'Energy',       px: 103, beta: 0.86, shares: 3_968,  div: 0.0334 },
    { sym: 'JNJ',  name: 'Johnson & Johnson',sector: 'Healthcare',   px: 152, beta: 0.62, shares: 2_407,  div: 0.0313 },
    { sym: 'SPY',  name: 'S&P 500 ETF',      sector: 'Index',        px: 502, beta: 1.00, shares: 7_400,  div: 0.0130 },
    { sym: 'TLT',  name: '20Y Treasury ETF', sector: 'Bonds',        px:  98, beta: -0.18, shares: 5_120,  div: 0.0326 },
  ];

  // history: array of sessions per asset {t, o,h,l,c,v, regime}
  const history = {};          // sym -> [{o,h,l,c,v,regime}]
  const regimeTimeline = [];   // per-day regime label
  const EVENTS = [];           // news/event ledger entries
  let sessions = 0;

  const CALENDAR_DAYS = {  // simplified trading-day month lengths
    months: 12, perMonth: 21,
  };

  /**
   * Generate the forward history day by day.
   * Market regime drives every asset; idiosyncratic noise per asset.
   */
  function generate(days = 252 * 2) {
    ASSETS.forEach(a => { history[a.sym] = []; });
    EVENTS.length = 0; regimeTimeline.length = 0; sessions = 0;
    let regimeIdx = 0, regimeDay = 0;
    let regimeDays = Math.floor(days / 10);
    for (let d = 0; d < days; d++) {
      // advance regime every days/10 sessions
      if (regimeDay >= regimeDays) { regimeDay = 0; regimeIdx = (regimeIdx + 1) % REGIME_SEQ.length; }
      const regime = REGIMES[REGIME_SEQ[regimeIdx]];
      regimeTimeline.push({ day: d, regime: REGIME_SEQ[regimeIdx], label: regime.label });
      const mktShock = gauss() * regime.vol * 0.85;             // common factor
      for (const a of ASSETS) {
        const idio = gauss() * regime.vol * 0.55;                // idiosyncratic
        const drift = regime.mu + a.div / 252 * 0.35;
        const jump = rand() < regime.jump ? gauss() * regime.vol * 2.6 : 0;
        const ret = drift + a.beta * mktShock + idio + jump;
        const prev = history[a.sym].length ? history[a.sym][history[a.sym].length - 1].c : a.px;
        const c = Math.max(0.5, prev * (1 + ret));
        const o = prev * (1 + gauss() * regime.vol * 0.28);
        const hi = Math.max(o, c) * (1 + rand() * regime.vol * 0.9);
        const lo = Math.min(o, c) * (1 - rand() * regime.vol * 0.9);
        const v = Math.round(a.shares * (0.55 + rand() * 0.9) * (1 + Math.abs(ret) * 18));
        history[a.sym].push({ o, h: hi, l: lo, c, v, regime: REGIME_SEQ[regimeIdx], t: d });
      }
      // occasional scheduled/unscheduled event affecting one asset
      if (rand() < 0.055) {
        const a = ASSETS[Math.floor(rand() * ASSETS.length)];
        const templates = [
          { k: 'earn_beat',   txt: `${a.name} beats quarterly estimates; guidance raised`, impact: +1 },
          { k: 'earn_miss',   txt: `${a.name} misses on revenue; guidance trimmed`,        impact: -1 },
          { k: 'analyst',     txt: `Major broker upgrades ${a.sym} to overweight`,         impact: +1 },
          { k: 'downgrade',   txt: `Analyst downgrade: ${a.sym} cut to neutral`,           impact: -1 },
          { k: 'sector',      txt: `${a.sector} sector rotation detected in flows`,       impact: rand() < 0.5 ? 1 : -1 },
          { k: 'macro',       txt: `Inflation print surprises to the upside`,            impact: -1 },
        ];
        const ev = templates[Math.floor(rand() * templates.length)];
        // event already partially reflected in price — apply forward from NEXT session
        EVENTS.push({ day: d, sym: a.sym, kind: ev.k, text: ev.txt, impact: ev.impact,
                      sentiment: ev.impact > 0 ? 'positive' : 'negative' });
      }
      regimeDay++; sessions++;
    }
    return { days, sessions };
  }

  /** Data quality gates (3.4): validate a day's bar before it may be used. */
  function validateBar(sym, i) {
    const b = history[sym][i];
    const issues = [];
    if (!b || !isFinite(b.c) || b.c <= 0) issues.push('malformed-close');
    if (b && b.h < Math.max(b.o, b.c)) issues.push('high-below-body');
    if (b && b.l > Math.min(b.o, b.c)) issues.push('low-above-body');
    if (b && b.v < 0) issues.push('negative-volume');
    if (i > 0) {
      const gap = Math.abs(b.c - history[sym][i - 1].c) / history[sym][i - 1].c;
      if (gap > 0.28) issues.push('implausible-gap');
    }
    return { ok: issues.length === 0, issues };
  }

  /** Read-only accessors. No setter for history — immutable past. */
  const api = {
    ASSETS, REGIMES, generate, validateBar, state, rand, gauss,
    get sessions() { return sessions; },
    bar(sym, i) { return history[sym][i]; },
    series(sym) { return history[sym]; },
    closeSeries(sym, upto) { return history[sym].slice(0, upto + 1).map(b => b.c); },
    regimeAt(day) { return regimeTimeline[day] ? regimeTimeline[day].regime : 'quiet'; },
    regimeLabel(day) { return regimeTimeline[day] ? regimeTimeline[day].label : ''; },
    regimeTimeline,
    eventsFrom(day) { return EVENTS.filter(e => e.day >= day); },
    eventsFor(sym, day) { return EVENTS.filter(e => e.sym === sym && e.day <= day && e.day >= day - 5); },
    allEvents() { return EVENTS.slice(); },
    asset(sym) { return ASSETS.find(a => a.sym === sym); },
  };
  return api;
})();
