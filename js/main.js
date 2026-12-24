/**
 * MONEYPULATOR — Main Controller
 * Wires the engine, the JARVIS console, charts and the command deck together.
 */
'use strict';
window.MP = window.MP || {};

(function () {
  const $ = (s, p) => (p || document).querySelector(s);
  const $$ = (s, p) => Array.from((p || document).querySelectorAll(s));
  const fmt$ = v => (v < 0 ? '-' : '') + '$' + Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 2 });
  const pct = v => (v * 100).toFixed(2) + '%';
  const el = id => document.getElementById(id);

  const app = {
    day: 0,
    acct: null,
    prices: {},
    equity: MP.Trade.START_CASH,
    killSwitch: false,
    guardianVetoes: 0,
    regime: 'quiet',
    lastStats: null, lastCal: null, lastRanking: [],
    charts: {},
    setKillSwitch(v) { app.killSwitch = v; app.acct.killSwitch = v; el('killSwitchBtn').classList.toggle('armed', v); el('killSwitchBtn').textContent = v ? 'KILL SWITCH: ENGAGED' : 'KILL SWITCH: ARMED'; addLog(v ? 'KILL SWITCH ENGAGED — routing halted' : 'Kill switch released', v ? 'alert' : 'ok'); updateDeck(); },
    autoRun: null,
  };
  window.MP.app = app;

  // ---------------- console log ----------------
  function addLog(text, cls = 'info', extra = '') {
    const box = el('logBox');
    if (!box) return;
    const d = document.createElement('div');
    d.className = 'log-line ' + cls;
    const ts = new Date().toLocaleTimeString('en-GB', { hour12: false });
    d.innerHTML = `<span class="ts">${ts}</span><span class="src">${extra || 'SYS'}</span>${text}`;
    box.prepend(d);
    while (box.children.length > 120) box.lastChild.remove();
  }

  // ---------------- deck update ----------------
  function updateDeck() {
    const snap = app.acct.snapshot(app.prices);
    app.equity = snap.equity;
    MP.FX.tickNumber(el('eqVal'), snap.equity, { prefix: '' });
    el('cashVal').textContent = fmt$(snap.cash);
    el('grossVal').textContent = fmt$(snap.gross);
    const dd = (snap.equity - app.acct.peak) / app.acct.peak;
    el('ddVal').textContent = pct(Math.min(0, dd));
    app.drawdownPct = Math.min(0, dd);
    el('posCount').textContent = snap.positions.length;
    el('regimeTag').textContent = MP.Sim.regimeLabel(app.day) || 'Quiet drift';
    el('dayTag').textContent = `SESSION ${app.day} / ${MP.Sim.sessions - 1}`;
    const pnl = snap.equity - MP.Trade.START_CASH;
    el('pnlVal').textContent = (pnl >= 0 ? '+' : '') + fmt$(pnl);
    el('pnlVal').className = pnl >= 0 ? 'val up' : 'val down';
    el('ksStateRow').textContent = app.killSwitch ? 'ENGAGED' : 'ARMED';
    el('ksStateRow').className = app.killSwitch ? 'down' : 'up';
    el('killSwitchBtn2').textContent = app.killSwitch ? 'RELEASE KILL SWITCH' : 'ENGAGE KILL SWITCH';
    // positions table
    const tb = el('posBody'); tb.innerHTML = '';
    snap.positions.forEach(p => {
      tb.insertAdjacentHTML('beforeend', `<tr>
        <td>${p.sym}</td><td>${p.qty}</td><td>${fmt$(p.avg)}</td><td>${fmt$(p.px)}</td>
        <td class="${p.pnl >= 0 ? 'up' : 'down'}">${(p.pnl >= 0 ? '+' : '') + fmt$(p.pnl)} (${(p.pct * 100).toFixed(1)}%)</td></tr>`);
    });
    if (!snap.positions.length) tb.innerHTML = '<tr><td colspan="5" class="muted">Flat — no open positions</td></tr>';
    // ticker
    quotesTick();
  }

  function quotesTick() {
    const q = MP.Sim.ASSETS.map(a => {
      const s = MP.Sim.series(a.sym);
      const px = s[app.day].c, prev = s[Math.max(0, app.day - 1)].c;
      return { sym: a.sym, px, chg: (px / prev - 1) };
    });
    if (app.tickerRef) app.tickerRef.refresh();
    app.prices = Object.fromEntries(q.map(x => [x.sym, x.px]));
  }

  // ---------------- charts ----------------
  function initCharts() {
    const common = {
      responsive: true, maintainAspectRatio: false,
      animation: { duration: 400 },
      plugins: { legend: { display: false }, tooltip: { backgroundColor: 'rgba(2,12,20,.92)', borderColor: '#0ee5ff', borderWidth: 1, titleColor: '#8ff', bodyColor: '#cfe' } },
      scales: {
        x: { grid: { color: 'rgba(0,229,255,.06)' }, ticks: { color: '#5a8', maxTicksLimit: 8, font: { size: 10 } } },
        y: { grid: { color: 'rgba(0,229,255,.08)' }, ticks: { color: '#5a8', font: { size: 10 } } },
      },
    };
    app.charts.equity = new Chart(el('equityChart').getContext('2d'), {
      type: 'line',
      data: { labels: [], datasets: [{ data: [], borderColor: '#00e5ff', borderWidth: 2, pointRadius: 0, tension: .25, fill: true, backgroundColor: (ctx) => { const g = ctx.chart.ctx.createLinearGradient(0, 0, 0, 260); g.addColorStop(0, 'rgba(0,229,255,.25)'); g.addColorStop(1, 'rgba(0,229,255,0)'); return g; } }] },
      options: { ...common, interaction: { mode: 'index', intersect: false } },
    });
    app.charts.price = new Chart(el('priceChart').getContext('2d'), {
      type: 'line',
      data: { labels: [], datasets: [{ data: [], borderColor: '#0f8', borderWidth: 1.6, pointRadius: 0, tension: .2 }] },
      options: { ...common, interaction: { mode: 'index', intersect: false } },
    });
    app.charts.cal = new Chart(el('calChart').getContext('2d'), {
      type: 'bar',
      data: { labels: [], datasets: [{ data: [], backgroundColor: '#00e5ffcc', borderRadius: 4 }] },
      options: { ...common, scales: { ...common.scales, y: { ...common.scales.y, max: 1, min: 0, ticks: { color: '#5a8', font: { size: 10 }, callback: v => (v * 100) + '%' } } } },
    });
  }

  function refreshEquityChart() {
    const c = app.charts.equity, curve = app.acct.equityCurve;
    c.data.labels = curve.map(e => e.day);
    c.data.datasets[0].data = curve.map(e => e.equity);
    c.update('none');
  }

  function refreshPriceChart(sym) {
    const c = app.charts.price, s = MP.Sim.series(sym).slice(0, app.day + 1);
    const view = s.slice(-90);
    c.data.labels = view.map((_, i) => i);
    c.data.datasets[0].data = view.map(b => b.c);
    c.update('none');
    // OHLC readout
    const last = s[s.length - 1];
    el('ohlc').innerHTML = `<b>${sym}</b> O ${last.o.toFixed(2)} H ${last.h.toFixed(2)} L ${last.l.toFixed(2)} C <span class="${last.c >= last.o ? 'up' : 'down'}">${last.c.toFixed(2)}</span> V ${(last.v / 1e6).toFixed(2)}M`;
  }

  function refreshCalChart(cal) {
    const c = app.charts.cal;
    if (!cal || !cal.rows.length) { c.data.labels = ['0-20%', '20-40%', '40-60%', '60-80%', '80-100%']; c.data.datasets[0].data = []; c.update(); return; }
    c.data.labels = cal.rows.map(r => r.bucket);
    c.data.datasets[0].data = cal.rows.map(r => r.freq);
    // overlay of predicted as second dataset
    if (c.data.datasets.length < 2) {
      c.data.datasets.push({ data: [], borderColor: '#ff0', borderWidth: 2, type: 'line', pointRadius: 3, backgroundColor: 'transparent' });
    }
    c.data.datasets[1].data = cal.rows.map(r => r.avgP);
    c.update('none');
  }

  // ---------------- forecast board ----------------
  function refreshForecasts() {
    const wrap = el('forecastGrid');
    const list = MP.Sim.ASSETS.map(a => MP.Quant.ensemble(a.sym, app.day));
    app.lastRanking = list.slice().sort((x, y) => y.aggregate - x.aggregate);
    wrap.innerHTML = '';
    list.forEach(f => {
      const dir = f.abstain ? 'ABSTAIN' : f.aggregate > 0 ? 'LONG BIAS' : 'FLAT/EXIT';
      const cls = f.abstain ? 'abstain' : f.aggregate > 0 ? 'long' : 'short';
      wrap.insertAdjacentHTML('beforeend', `<div class="fc-card ${cls}">
        <div class="fc-sym">${f.sym}</div>
        <div class="fc-prob">${(f.pUp * 100).toFixed(0)}%<span> up</span></div>
        <div class="fc-dir">${dir}</div>
        <div class="fc-meta">conf ${(f.confidence * 100).toFixed(0)}% · vol ${(f.vol * 100).toFixed(1)}% · ${(f.regimeLabel || f.regime)}</div>
        <div class="fc-band">90% band next session: ${(f.q10 * 100).toFixed(1)}% … ${(f.q90 * 100).toFixed(1)}%</div>
      </div>`);
    });
  }

  // ---------------- session flow ----------------
  function nextSession() {
    if (app.day >= MP.Sim.sessions - 2) { addLog('End of dataset reached.', 'warn'); return; }
    app.day++;
    quotesTick();
    const strat = app.strat;
    const before = app.acct.ledger.length;
    const decs = strat.onDay(app.day);
    app.acct.step(app.day);
    // count vetoes
    const newRecs = app.acct.ledger.slice(before);
    const rej = newRecs.filter(r => r.state === 'REJECTED' && r.guardian.reasons.some(x => x !== 'ensemble-abstain'));
    app.guardianVetoes += rej.length;
    decs.forEach(r => {
      if (r.state === 'FILLED') addLog(`${r.id} ${r.side} ${r.qty} ${r.sym} @ ${fmt$(r.fill.px)} · fee ${fmt$(r.fill.fee)} · p(up) ${(r.forecast.pUp * 100).toFixed(0)}%`, 'ok', 'EXE');
      else if (r.state === 'REJECTED') addLog(`${r.id} ${r.side} ${r.qty} ${r.sym} REJECTED — ${r.guardian.reasons.join(', ')}`, 'warn', 'RISK');
    });
    // risk-console veto feed
    const vetoBox = el('logBox2');
    if (vetoBox && newRecs.some(r => r.state !== 'FILLED')) {
      newRecs.filter(r => r.state !== 'FILLED').forEach(r => {
        const d = document.createElement('div');
        d.className = 'log-line ' + (r.state === 'NO-TRADE' ? 'muted' : 'warn');
        d.innerHTML = `<span class="src">${r.state === 'NO-TRADE' ? 'AI' : 'RISK'}</span>${r.sym} ${r.side} — ${r.guardian.reasons.slice(0, 2).join(', ')}`;
        vetoBox.prepend(d);
        while (vetoBox.children.length > 60) vetoBox.lastChild.remove();
      });
    }
    const abstains = newRecs.filter(r => r.state === 'NO-TRADE').length;
    if (abstains) addLog(`${abstains} symbols abstained (no edge / disagreement)`, 'muted', 'AI');
    updateDeck(); refreshEquityChart(); refreshForecasts();
    refreshPriceChart(el('symSelect').value);
    addLog(`Session ${app.day} closed — equity ${fmt$(app.acct.snapshot(app.prices).equity)}`, 'info');
    pulse('deck');
  }

  function pulse(what) {
    if (what === 'deck') anime({ targets: '#topGrid .stat', scale: [{ value: 1.04, duration: 140 }, { value: 1, duration: 320, easing: 'easeOutElastic(1,.6)' }], delay: anime.stagger(40) });
  }

  // ---------------- validation lab run ----------------
  function runLab() {
    addLog('Walk-forward validation running…', 'info', 'LAB');
    const btn = el('runLabBtn'); btn.disabled = true; btn.textContent = 'RUNNING…';
    setTimeout(() => {
      const res = MP.Lab.walkForward({ startDay: 40, stride: 5, progress: null });
      app.lastStats = res.stats; app.lastCal = res.calibration;
      const gates = MP.Lab.promotionGates(res.stats, res.calibration);
      // metrics
      el('mNet').textContent = pct(res.stats.netReturn);
      el('mBench').textContent = pct(res.stats.benchmark);
      el('mSharpe').textContent = res.stats.sharpe.toFixed(2);
      el('mDD').textContent = pct(res.stats.maxDD);
      el('mTrades').textContent = res.stats.nTrades;
      el('mFees').textContent = fmt$(res.stats.fees);
      el('mBrier').textContent = res.calibration.brier !== null ? res.calibration.brier.toFixed(3) : '—';
      refreshCalChart(res.calibration);
      // gates
      const gl = el('gateList'); gl.innerHTML = '';
      gates.gates.forEach(g => {
        gl.insertAdjacentHTML('beforeend', `<li class="${g.pass ? 'pass' : 'fail'}"><b>${g.pass ? '✓' : '✗'} ${g.name}</b><span>${g.note}</span></li>`);
      });
      el('gateVerdict').textContent = gates.passed ? 'ELIGIBLE FOR PAPER PROMOTION' : 'HOLD — GATES NOT MET';
      el('gateVerdict').className = gates.passed ? 'verdict pass' : 'verdict fail';
      btn.disabled = false; btn.textContent = 'RUN VALIDATION LAB';
      addLog(`Lab complete — net ${pct(res.stats.netReturn)} vs bench ${pct(res.stats.benchmark)}, Sharpe ${res.stats.sharpe.toFixed(2)}`, 'ok', 'LAB');
      pulse('deck');
    }, 30);
  }

  // ---------------- JARVIS console ----------------
  function initJarvis() {
    const input = el('chatInput'), feed = el('chatFeed'), send = el('chatSend'), mic = el('micBtn');
    function append(role, text) {
      const d = document.createElement('div');
      d.className = 'msg ' + role;
      d.innerHTML = `<span class="who">${role === 'user' ? 'YOU' : 'JARVIS'}</span>${text}`;
      feed.appendChild(d);
      feed.scrollTop = feed.scrollHeight;
      anime({ targets: d, opacity: [0, 1], translateY: [8, 0], duration: 320, easing: 'easeOutQuad' });
    }
    function handle(q) {
      append('user', q);
      const reply = MP.Jarvis.respond(q);
      setTimeout(() => {
        append('assistant', reply);
        const spoken = MP.Jarvis.spoken(reply);
        MP.Voice.beep('ack');
        if (MP.Voice.speakState) MP.Voice.speakState('SPEAKING');
        MP.Voice.speak(spoken, { onEnd: () => { if (MP.Voice.speakState) MP.Voice.speakState('STANDBY'); } });
      }, 220);
    }
    send.addEventListener('click', () => { const v = input.value.trim(); if (v) { handle(v); input.value = ''; } });
    input.addEventListener('keydown', e => { if (e.key === 'Enter') send.click(); });
    // quick chips
    $$('.chip[data-q]').forEach(c => c.addEventListener('click', () => handle(c.dataset.q)));
    // mic
    mic.addEventListener('click', () => {
      if (!MP.Voice.supported()) { append('assistant', 'Voice input is not supported by this browser. I remain fully operational via text.'); return; }
      MP.Voice.listen(
        final => { input.value = final; handle(final); input.value = ''; },
        interim => { input.value = interim; }
      );
    });
    MP.Voice.onStateChange(st => {
      mic.classList.toggle('live', st === 'listening');
      if (st === 'listening') input.placeholder = 'Listening…';
      else input.placeholder = 'Ask JARVIS — "status", "top forecasts", "risk report"…';
    });
  }

  // ---------------- boot ----------------
  function boot() {
    // view switching
    $$('nav button[data-view]').forEach(b => b.addEventListener('click', () => {
      $$('nav button[data-view]').forEach(x => x.classList.toggle('active', x === b));
      $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + b.dataset.view));
    }));
    // fx layers
    MP.FX.particles(el('bgParticles'));
    const bootEl = el('bootLog');
    MP.FX.boot([
      'MONEYPULATOR kernel v1.1.0 — cold start',
      'SYNTHETIC market feed (test environment): 8 instruments, 2 years, regimes armed',
      'Data quality gates … 6/6 ACTIVE',
      'Feature pipeline: 13 features per instrument — point-in-time OK',
      'Ensemble: trend / mean-reversion / event / statistical — loaded',
      'Volatility forecaster: EWMA + regime blend — calibrated',
      'Risk Guardian v1: caps, drawdown & loss limits — ABSOLUTE VETO',
      'Execution simulator: fills, fees, slippage, latency OK',
      'Decision ledger: append-only, immutability OK',
      'JARVIS voice interface … ONLINE',
    ], bootEl, () => {
      el('bootScreen').classList.add('done');
      setTimeout(() => el('bootScreen').remove(), 700);
      MP.Voice.speak('Moneypulator online in synthetic test mode. Real-market analysis is on the screenshot analysis tab.');
      addLog('Boot complete — synthetic test environment (NOT live data)', 'ok');
    });

    // engine init
    MP.Sim.generate(504);
    app.acct = new MP.Trade.PaperAccount();
    app.strat = new MP.Trade.Strategy(app.acct);
    app.day = 40;
    quotesTick();
    app.acct.startDay(40);

    // sym select
    const sel = el('symSelect');
    MP.Sim.ASSETS.forEach(a => sel.insertAdjacentHTML('beforeend', `<option value="${a.sym}">${a.sym} — ${a.name}</option>`));
    sel.addEventListener('change', () => refreshPriceChart(sel.value));

    // charts
    initCharts();
    app.tickerRef = MP.FX.ticker(el('ticker'), () => MP.Sim.ASSETS.map(a => {
      const s = MP.Sim.series(a.sym); const px = s[app.day].c, prev = s[Math.max(0, app.day - 1)].c;
      return { sym: a.sym, px, chg: px / prev - 1 };
    }));

    updateDeck(); refreshEquityChart(); refreshForecasts(); refreshPriceChart('AAPL');

    // controls
    el('nextBtn').addEventListener('click', nextSession);
    el('runLabBtn').addEventListener('click', runLab);
    el('killSwitchBtn').addEventListener('click', () => app.setKillSwitch(!app.killSwitch));
    el('killSwitchBtn2').addEventListener('click', () => app.setKillSwitch(!app.killSwitch));
    // voice panel controls
    el('stopSpeakBtn').addEventListener('click', () => MP.Voice.stopSpeaking());
    el('testVoiceBtn').addEventListener('click', () => MP.Voice.speak('Voice systems online. I am monitoring the market.', {}));
    MP.Voice.onStateChange(st => {
      el('vStIn').textContent = st === 'listening' ? 'LISTENING' : st.startsWith('error') ? 'ERROR' : 'STANDBY';
    });
    MP.Voice.speakState = state => { el('vStOut').textContent = state; };
    el('autoChk').addEventListener('change', e => {
      if (e.target.checked) {
        app.autoRun = setInterval(() => { if (app.day >= MP.Sim.sessions - 2) { e.target.checked = false; clearInterval(app.autoRun); return; } nextSession(); }, 1400);
        addLog('Auto-run engaged — one session per 1.4s', 'info');
      } else { clearInterval(app.autoRun); }
    });
    el('muteChk').addEventListener('change', e => { app.muted = e.target.checked; if (e.target.checked) MP.Voice.stopSpeaking(); });

    initJarvis();
    if (MP.M2 && MP.M2.init) MP.M2.init();   // M2: ledger panel, intent form, camera capture
    if (MP.M1 && MP.M1.init) MP.M1.init();   // M1 screenshot-analysis pipeline (M2 renderer takes over for M2 responses)
    if (MP.M3 && MP.M3.init) MP.M3.init();   // M3: decision-quality dashboard + validation lab view
    if (MP.M5 && MP.M5.init) MP.M5.init();   // M5: forward intelligence + demo portfolio view
    addLog('Command deck live (synthetic mode). Ask JARVIS or advance the session.', 'info');
  }

  document.addEventListener('DOMContentLoaded', boot);
})();
