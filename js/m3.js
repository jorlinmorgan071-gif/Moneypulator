/**
 * MONEYPULATOR M3 frontend module — decision-quality dashboard (directive §8).
 * Restricted, restrained evaluation view: totals, directional accuracy, baselines,
 * calibration status, per-instrument/horizon/regime breakdowns, WAIT frequency,
 * missing/ambiguous outcomes, strategy version, evaluation period.
 * STRICTLY SEPARATED: live forward observations vs historical backtest vs synthetic tests.
 */
'use strict';
window.MP = window.MP || {};

MP.M3 = (() => {
  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtT = iso => iso ? iso.slice(0, 19).replace('T', ' ') + ' UTC' : '—';
  const pct = x => x == null ? '—' : x.toFixed(2) + '%';

  function row(k, v, cls) { return `<div class="m1-row"><span>${esc(k)}</span><span class="${cls || ''}">${v}</span></div>`; }

  function renderGroup(cells, label) {
    if (!cells || !cells.length) return '';
    return `<div class="m1-lab">${esc(label)}</div><div class="m1-rows">${cells.map(c => `
      <div class="m1-row"><span>${esc(c.group)}</span><span>n=${c.n}${c.directionalN ? ` · acc ${c.accuracy != null ? (100 * c.accuracy).toFixed(0) + '%' : '—'} (${c.directionalN} dir)` : ''} · WAIT ${c.waitCount}</span></div>
      ${c.smallSample ? `<div class="m1-row m1-sub"><span></span><span class="m1-err-text">${esc(c.smallSample)}</span></div>` : ''}`).join('')}</div>`;
  }

  async function refreshQuality() {
    const box = $('m3QualityBody');
    if (!box) return;
    box.innerHTML = '<div class="m1-muted">Loading decision-quality report…</div>';
    try {
      const r = await fetch('/api/quality');
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const d = await r.json();
      if (d.status !== 'ok') throw new Error(d.error || d.status);
      const q = d.report;
      const t = q.totals, dir = q.directional, tr = q.tradeOutcomes;

      box.innerHTML = `
        <div class="m1-sec"><div class="m1-sec-h">Evaluation period &amp; strategy version</div>
          ${row('period', fmtT(q.evaluationPeriod.from) + ' → ' + fmtT(q.evaluationPeriod.to))}
          ${row('forward observations (this ledger)', t.totalForecasts + ' — separate from backtests and synthetic tests')}
          ${(q.strategyVersion || []).map(v => row('strategy version ' + v.version, v.n + ' proposal(s)')).join('')}
        </div>
        <div class="m1-sec"><div class="m1-sec-h">Forecast totals</div>
          ${row('total forecasts', t.totalForecasts)}
          ${row('resolved', t.resolved)}
          ${row('pending (horizon not reached)', t.pending)}
          ${row('expired / unavailable outcomes', t.expired + ' / ' + t.unavailable)}
          ${row('invalidated setups', t.invalidated)}
          ${row('never-triggered entries', t.neverTriggered)}
          ${row('ambiguous trade outcomes', t.ambiguous)}
          ${row('WAIT frequency', t.waitCount + ' (' + pct(t.waitFrequency) + ')')}
        </div>
        <div class="m1-sec"><div class="m1-sec-h">Directional accuracy (forward observations)</div>
          ${row('BUY/SELL resolved', dir.n)}
          ${row('hits / misses', dir.hits + ' / ' + dir.misses)}
          ${row('accuracy', dir.accuracy != null ? (100 * dir.accuracy).toFixed(1) + '%' : '— (no resolved directional forecasts yet)', dir.n >= 20 ? '' : 'm1-err-text')}
          ${row('neutral-zone outcomes', dir.neutralOutcomes)}
          <div class="m1-muted">${esc(dir.note)}</div>
          ${(q.warnings || []).map(w => `<div class="m1-err-text">· ${esc(w)}</div>`).join('')}
        </div>
        <div class="m1-sec"><div class="m1-sec-h">Trade outcomes (level-touch facts only — no execution simulation)</div>
          ${row('proposals with entry plans', tr.tracked)}
          ${row('stop hit / target hit', tr.stopHit + ' / ' + tr.targetHit)}
          ${row('never-triggered', tr.neverTriggered)}
          ${row('ambiguous (same-candle)', tr.ambiguous)}
          <div class="m1-muted">${esc(tr.note)}</div>
        </div>
        ${renderGroup(q.perInstrument, 'Performance by instrument')}
        ${renderGroup(q.perHorizon, 'Performance by horizon')}
        ${renderGroup(q.perRegime, 'Performance by market regime (point-in-time)')}
        ${renderGroup(q.perVol, 'Performance by volatility tercile')}
        ${q.deterioration ? `<div class="m1-sec"><div class="m1-sec-h">Recent-performance check</div>
          ${row('recent third accuracy', pct(q.deterioration.recentAccuracy) + ` (n=${q.deterioration.nRecent})`)}
          ${row('earlier accuracy', pct(q.deterioration.earlierAccuracy) + ` (n=${q.deterioration.nEarlier})`)}
          ${row('deterioration flag', q.deterioration.flagged ? 'FLAGGED — reported only' : 'not flagged', q.deterioration.flagged ? 'm1-err-text' : '')}
          <div class="m1-muted">${esc(q.deterioration.note)}</div></div>` : ''}
        <div class="m3-sep-note">These are <b>live forward observations</b> from real screenshot analyses. The <b>historical backtest</b> (separate button below) is a different evaluation class and is never merged with these numbers. The synthetic command-deck lab is a third, separate environment.</div>`;
    } catch (e) {
      box.innerHTML = `<div class="m1-unavail"><b>Backend unavailable.</b> The quality dashboard needs the backend (node server.js). ${esc(e.message)}</div>`;
    }
  }

  async function runBacktest() {
    const box = $('m3LabBody');
    if (!box) return;
    const instrument = ($('m3LabInstrument') && $('m3LabInstrument').value.trim()) || 'EURUSD';
    const horizon = $('m3LabHorizon') ? $('m3LabHorizon').value : 'intraday';
    const timeframe = horizon === 'swing' ? '1d' : '1h';
    box.innerHTML = '<div class="m1-muted">Running the historical validation laboratory on real Yahoo history (chronological split, purge gap, baselines, calibration)…</div>';
    try {
      const r = await fetch('/api/quality/lab', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ instrument, horizon, timeframe }) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const d = await r.json();
      if (d.status === 'insufficient-history') {
        box.innerHTML = `<div class="m1-unavail"><b>Insufficient history.</b> ${esc(d.error || d.note || '')} The lab reports the provider limitation instead of manufacturing data.</div>`;
        return;
      }
      if (d.status !== 'ok') throw new Error(d.error || d.status);
      const lab = d.lab, cal = d.calibration;
      const b = lab.baselines;
      const bl = (name, cell) => cell == null ? row(name, 'unavailable — not enough samples') : row(name, cell.kind === 'probability' ? `constant p(up)=${cell.constant} · Brier ${cell.brier}` : `acc ${(cell.accuracyNonNeutral * 100).toFixed(1)}% (n=${cell.n}${cell.neutralOutcomes ? `, ${cell.neutralOutcomes} neutral` : ''})`);
      box.innerHTML = `
        <div class="m3-sep-note">HISTORICAL BACKTEST — ${esc(d.instrument)} · ${esc(d.horizon)} · ${esc(d.timeframe)} candles (${esc(d.dataLineage.coverage)}). Separate evaluation class; never merged with forward observations.</div>
        <div class="m1-sec"><div class="m1-sec-h">Coverage &amp; split</div>
          ${row('bars', lab.coverage.bars)}
          ${row('window', fmtT(lab.coverage.firstT) + ' → ' + fmtT(lab.coverage.lastT))}
          ${row('split (dev/cal/test)', lab.rules.splitFractions)}
          ${row('purge gap', lab.rules.purgeGapBars + ' bars')}
          ${row('overlap control', lab.rules.overlap)}
          ${row('forecast samples (cal/test)', lab.coverage.calibrationSamples + ' / ' + lab.coverage.testSamples)}
        </div>
        <div class="m1-sec"><div class="m1-sec-h">Strategy vs baselines (test window, directional)</div>
          ${row('MONEYPULATOR (committed BUY/SELL)', lab.directionalCommitted.accuracyNonNeutral != null ? (100 * lab.directionalCommitted.accuracyNonNeutral).toFixed(1) + '% (n=' + lab.directionalCommitted.n + ')' : 'no committed forecasts')}
          ${row('MONEYPULATOR (incl. conditional)', lab.directional.accuracyNonNeutral != null ? (100 * lab.directional.accuracyNonNeutral).toFixed(1) + '% (n=' + lab.directional.n + ')' : '—')}
          ${bl('baseline: always-up', b['always-up'])}
          ${bl('baseline: majority-class', b['majority-class'])}
          ${bl('baseline: MA-cross', b['ma-cross'])}
          ${bl('baseline: momentum', b['momentum'])}
          ${bl('baseline: base-rate p(up)', b['base-rate'])}
        </div>
        <div class="m1-sec"><div class="m1-sec-h">Calibration (Brier / log-loss on the test window)</div>
          ${row('event', esc(cal.event))}
          ${Object.entries(cal.models).map(([k, m]) => row(k, m.refused ? 'REFUSED — ' + esc(m.reason || m.note) : `Brier ${m.brier} · logloss ${m.logLoss} · bands ${m.reliability.length}`)).join('')}
          ${row('display gate', cal.gate.passed ? 'PASSED — calibrated P(up) may be displayed for this instrument+horizon' : 'NOT PASSED — uncalibrated evidence score retained', cal.gate.passed ? '' : 'm1-err-text')}
          <div class="m1-muted">${esc((cal.warnings || []).join(' · '))}</div>
        </div>
        <div class="m1-sec"><div class="m1-sec-h">Known limitations (recorded)</div>
          <ul>${(lab.limitations || []).map(l => `<li>${esc(l)}</li>`).join('')}</ul>
        </div>`;
    } catch (e) {
      box.innerHTML = `<div class="m1-unavail"><b>Backtest failed.</b> ${esc(e.message)}</div>`;
    }
  }

  function init() {
    const rf = $('m3QualityRefresh'); if (rf) rf.addEventListener('click', refreshQuality);
    const run = $('m3LabRun'); if (run) run.addEventListener('click', runBacktest);
    refreshQuality();
  }

  return { init, refreshQuality, runBacktest };
})();
