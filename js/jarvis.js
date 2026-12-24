/**
 * MONEYPULATOR — JARVIS Assistant
 * Voice-driven, grounded in live engine state. Rule-based deterministic core with a
 * structured NL query layer: it reads the actual account, ledger, forecasts and stats
 * and answers in clear, direct JARVIS style. It can NEVER place orders by itself.
 */
'use strict';
window.MP = window.MP || {};

MP.Jarvis = (() => {
  const S = () => MP.Sim;
  const fmt$ = v => (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 2 });
  const fmtPct = v => (v * 100).toFixed(2) + '%';
  const history = [];   // conversation memory {role, text}

  function push(role, text) { history.push({ role, text }); if (history.length > 60) history.shift(); return text; }

  const SPEAK_PREFIX = ['At once', 'Right away', 'Certainly', 'On it', 'As you wish', 'Done'];

  // ---------- intent engine: deterministic, data-grounded ----------
  const APP = () => MP.app;   // live app state (set from main.js)

  function currentSnapshot() {
    const app = APP();
    const prices = app.prices;
    const snap = app.acct.snapshot(prices);
    return { app, prices, snap };
  }

  const INTENTS = [
    {
      re: /\b(status|situation|report|overview|summary|how are we|state)\b/i,
      fn() {
        const { app, snap } = currentSnapshot();
        const pos = snap.positions.length ? snap.positions.map(p => `${p.sym} ${p.qty} @ $${p.avg.toFixed(2)} (${p.pnl >= 0 ? '+' : ''}${fmt$(p.pnl)})`).join('; ') : 'no open positions';
        return `Synthetic test environment — figures below are from the generated demo market, NOT real prices. Equity ${fmt$(snap.equity)}, cash ${fmt$(snap.cash)}, gross exposure ${fmt$(snap.gross)}. Open book: ${pos}. Session day ${app.day} of ${S().sessions}. Risk guardian online, ${app.guardianVetoes} lifetime vetoes. Use the SCREENSHOT ANALYSIS tab for real-data analysis.`;
      },
    },
    {
      re: /\b(risk|exposure|drawdown|limit)\b/i,
      fn() {
        const { app } = currentSnapshot();
        const dd = app.drawdownPct;
        const cfg = app.acct.cfg;
        return `Risk report: gross cap ${fmtPct(cfg.maxGrossPct)}, sector cap ${fmtPct(cfg.maxSectorPct)}, daily loss limit ${fmtPct(cfg.maxDailyLossPct)}, drawdown limit ${fmtPct(cfg.maxDrawdownPct)}. Current drawdown ${fmtPct(dd)}. Position sizing is volatility-scaled at ${fmtPct(cfg.riskPerTrade)} risk budget per trade. Guardian veto authority: absolute.`;
      },
    },
    {
      re: /\b(pnl|p&l|profit|loss|performance|returns?)\b/i,
      fn() {
        const { app } = currentSnapshot();
        const r = app.lastStats;
        if (!r) return `Performance: session P&L ${fmt$(app.equity - MP.Trade.START_CASH)} since inception (${fmtPct(app.equity / MP.Trade.START_CASH - 1)}). The validation lab has not been run yet — use RUN VALIDATION LAB on the research console for walk-forward statistics.`;
        return `Performance: session P&L ${fmt$(app.equity - MP.Trade.START_CASH)} since inception (${fmtPct(app.equity / MP.Trade.START_CASH - 1)}). Validation lab: net ${fmtPct(r.netReturn)} vs benchmark ${fmtPct(r.benchmark)}, Sharpe ${r.sharpe.toFixed(2)}, max drawdown ${fmtPct(r.maxDD)}, ${r.nTrades} orders, fees ${fmt$(r.fees)}.`;
      },
    },
    {
      re: /\b(forecasts?|predict|outlook|signals?|edge)\b/i,
      fn() {
        const { app } = currentSnapshot();
        const ranked = app.lastRanking.slice(0, 3);
        if (!ranked.length) return 'Forecast layer warming up. No ensemble output yet — run the validation lab or advance a session.';
        const lines = ranked.map(f => `${f.sym}: ${(f.pUp * 100).toFixed(0)}% probability up, confidence ${(f.confidence * 100).toFixed(0)}%${f.abstain ? ', ABSTAIN — models disagree' : ''}`);
        return `Top ensemble forecasts for the next session: ${lines.join('. ')}. Probabilities are calibrated estimates, not certainties.`;
      },
    },
    {
      re: /\b(calibration|brier|accuracy|reliab)\b/i,
      fn() {
        const { app } = currentSnapshot();
        const cal = app.lastCal;
        if (!cal || !cal.rows.length || cal.brier === null || cal.brier === undefined) return 'No calibration data yet. Run the validation lab first.';
        const rows = cal.rows.map(r => `predicted ${r.bucket} saw ${(r.freq * 100).toFixed(0)}% (${r.n} obs)`);
        return `Calibration report — Brier score ${cal.brier.toFixed(3)} over ${cal.n} forecasts. Reliability: ${rows.join('; ')}. A model that says 60% should hit about 60% of the time; that is what we measure.`;
      },
    },
    {
      re: /\b(buy|sell|trade|order|position|execute)\b/i,
      fn() {
        return 'Direct order placement by chat is disabled by design. The strategy engine proposes, the Risk Guardian disposes. I can advance the session with the NEXT SESSION control on the command deck, and the engine will route every signal through the deterministic risk layer — I hold no override authority.';
      },
    },
    {
      re: /\b(backtest|walk[- ]?forward|validation|lab)\b/i,
      fn() {
        const { app } = currentSnapshot();
        const r = app.lastStats;
        return `Walk-forward lab: ${r ? `net ${fmtPct(r.netReturn)} versus benchmark ${fmtPct(r.benchmark)}, Sharpe ${r.sharpe.toFixed(2)}, ${r.nTrades} orders.` : 'not yet run.'} Use RUN VALIDATION LAB on the research console to re-execute. Costs modeled: commissions and slippage included.`;
      },
    },
    {
      re: /\b(regime|market state|turbul)\b/i,
      fn() {
        const { app } = currentSnapshot();
        return `Current regime: ${S().regimeLabel(app.day) || 'quiet'} (${app.regime}). The ensemble re-weights volatility conditioning per regime; in bear and high-turbulence states it abstains more often. Capital preservation outranks opportunity.`;
      },
    },
    {
      re: /\b(engage|arm)\b.*\bkill\b/i,
      fn() {
        const app = APP();
        if (app && app.setKillSwitch) { app.setKillSwitch(true); return 'Kill switch ENGAGED. Order routing halted across all strategies. This state change is logged in the decision ledger.'; }
        return 'Kill switch control is on the risk console.';
      },
    },
    {
      re: /\b(disengage|disarm|release)\b.*\bkill\b/i,
      fn() {
        const app = APP();
        if (app && app.setKillSwitch) { app.setKillSwitch(false); return 'Kill switch released. Order routing restored. The guardian resumes normal vetoes.'; }
        return 'Kill switch control is on the risk console.';
      },
    },
    {
      re: /\b(kill switch|halt|stop trading|emergency)\b/i,
      fn() {
        const { app } = currentSnapshot();
        return app.killSwitch ? 'Kill switch is ENGAGED. All order routing halted. Disengage it from the risk console when you are ready.' : 'Kill switch disarmed. Say "engage kill switch" or use the risk console to arm it — one command, no model involvement.';
      },
    },
    {
      re: /\b(news|events?|headlines?)\b/i,
      fn() {
        const evs = S().allEvents().slice(-5).reverse();
        if (!evs.length) return 'No events in the feed.';
        return 'Latest items from the event ledger: ' + evs.map(e => `${e.text} (${e.sentiment})`).join(' | ') + '. Every item is timestamped and hashed; nothing unverified reaches the models.';
      },
    },
    {
      re: /\b(who are you|what are you|your name|jarvis)\b/i,
      fn() {
        return 'I am JARVIS, the command interface of MONEYPULATOR — a quantitative research and paper-trading intelligence. This console runs on the synthetic test market; real-data screenshot analysis lives on its own tab. I read the ledger, the forecasts and the risk engine, and I answer with what the data actually says. I do not place orders, and I do not speculate beyond the evidence.';
      },
    },
    {
      re: /\b(hello|hi|hey|good (morning|evening|afternoon)|wake up)\b/i,
      fn() {
        return 'Good to have you back. All systems nominal: synthetic market loaded, ensemble computing, guardian armed. Note: this console runs on generated data — the screenshot analysis tab uses real providers. What shall we look at?';
      },
    },
    {
      re: /\b(help|commands|what can you do)\b/i,
      fn() {
        return 'I can brief you on: status, risk, performance, forecasts, calibration, the validation lab, the market regime, the event feed, or the kill switch. Try "status", "show me risk", "top forecasts", or "how is calibration". I speak what the engine knows — nothing more.';
      },
    },
  ];

  /** Main entry: text -> grounded JARVIS reply. */
  function respond(text) {
    const q = (text || '').trim();
    if (!q) return 'Standing by.';
    for (const it of INTENTS) {
      if (it.re.test(q)) return push('assistant', it.fn());
    }
    // fallback: still useful, still honest
    return push('assistant', 'I have no grounded answer for that, and I will not improvise one. Ask me about status, risk, performance, forecasts, calibration, the validation lab, the regime, or the event feed.');
  }

  /** Turn engine reply into short spoken form (for TTS). */
  function spoken(text) {
    let t = text.replace(/\$|%/g, m => m === '%' ? ' percent' : '');
    t = t.replace(/[;•]/g, '.');
    const sents = t.match(/[^.!?]+[.!?]+/g) || [t];
    return (SPEAK_PREFIX[Math.floor(Math.random() * SPEAK_PREFIX.length)] + '. ' + sents.slice(0, 2).join(' ')).slice(0, 300);
  }

  return { respond, spoken, history, INTENTS };
})();
