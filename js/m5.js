/**
 * MONEYPULATOR M5 frontend module — forward intelligence & demo portfolio (directive §2/§3/§8).
 * Two panels: (1) pre-registered forward observations (append-only, per-strategy,
 * no winner declared); (2) simulated demo portfolios with manual sim-order entry.
 * The performance view keeps the four data classes strictly separate and shows
 * the standing M4 verdict: NO VALIDATED EDGE.
 */
'use strict';
window.MP = window.MP || {};

MP.M5 = (() => {
  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtT = iso => iso ? iso.slice(0, 19).replace('T', ' ') + ' UTC' : '—';
  const pct = x => x == null ? '—' : (100 * x).toFixed(2) + '%';
  const money = x => x == null ? '—' : '$' + Number(x).toLocaleString('en-US', { maximumFractionDigits: 2 });

  function row(k, v, cls) { return `<div class="m1-row"><span>${esc(k)}</span><span class="${cls || ''}">${v}</span></div>`; }

  async function api(path, body) {
    const r = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }

  // ---------------- forward observations ----------------
  async function refreshForward(msg) {
    const box = $('m5FwdBody');
    if (!box) return;
    if (msg) box.innerHTML = `<div class="m1-muted">${esc(msg)}</div>` + box.innerHTML;
    try {
      const d = await api('/api/m5/forward');
      if (d.status !== 'ok') throw new Error(d.error || d.status);
      const s = d.summary, dir = s.directional;
      const stratRows = Object.entries(s.byStrategy || {}).map(([k, v]) => row(k, `${v.observations} obs · ${v.committed} committed · ${v.wait} WAIT · resolved ${v.resolved} (hits ${v.hits}/misses ${v.misses}) · acc ${v.accuracy != null ? (100 * v.accuracy).toFixed(0) + '%' : '—'}`)).join('') || row('no strategies yet', 'record the first observation');
      box.innerHTML = `
        <div class="m1-sec"><div class="m1-sec-h">Totals (forward observations only)</div>
          ${row('total observations', s.total)}
          ${row('pending / resolved', s.pending + ' / ' + s.resolved)}
          ${row('WAIT frequency', s.total ? pct(s.waitCount / s.total) : '—' + ' (' + s.waitCount + ')')}
          ${row('directional (BUY/SELL resolved)', dir.n + ' — hits ' + dir.hits + ' / misses ' + dir.misses + ' / neutral ' + dir.neutral)}
          ${row('accuracy', dir.accuracy != null ? (100 * dir.accuracy).toFixed(1) + '%' : '— (insufficient sample — never a claim)', dir.n >= 20 ? '' : 'm1-err-text')}
          ${row('expired / unavailable / never-triggered / ambiguous', s.expired + ' / ' + s.unavailable + ' / ' + s.neverTriggered + ' / ' + s.ambiguous)}
        </div>
        <div class="m1-sec"><div class="m1-sec-h">Per strategy (experimental — no winner declared)</div>${stratRows}</div>
        <div class="m1-sec"><div class="m1-sec-h">Recent observations (append-only)</div>
          ${(d.observations || []).length ? '<div class="table-scroll"><table><thead><tr><th>at</th><th>strategy</th><th>action</th><th>ref price</th><th>expires</th><th>outcome</th></tr></thead><tbody>' +
            d.observations.map(o => `<tr><td>${esc(fmtT(o.at))}</td><td>${esc(o.strategyId)}</td><td>${esc(o.action)}</td><td>${o.referencePrice}</td><td>${esc(fmtT(o.expires))}</td><td>${esc(o.outcome)}</td></tr>`).join('') +
            '</tbody></table></div>' : '<div class="m1-muted">none recorded yet</div>'}
        </div>
        <div class="m1-muted">${esc(d.note || '')}</div>`;
    } catch (e) { box.innerHTML = `<div class="m1-err-text">forward data unavailable: ${esc(e.message)}</div>`; }
  }

  async function observe() {
    const box = $('m5FwdBody');
    const strategyId = $('m5Strategy')?.value;
    try {
      const d = await api('/api/m5/observe', { strategyId, instrument: 'EURUSD' });
      if (d.status === 'ok') refreshForward(`observation ${d.observation.id} recorded: ${d.observation.action} @ ${d.observation.referencePrice}, expires ${d.observation.expires} (pre-registered, append-only)`);
      else refreshForward(`NOT recorded: ${d.error || d.status}`);
    } catch (e) { if (box) box.insertAdjacentHTML('afterbegin', `<div class="m1-err-text">observe failed: ${esc(e.message)}</div>`); }
  }

  async function evaluateDue() {
    try {
      const d = await api('/api/m5/forward/evaluate', {});
      refreshForward(`evaluation run: ${d.evaluated} due observation(s) processed (idempotent — terminal states are never re-evaluated)`);
    } catch (e) { refreshForward(`evaluation failed: ${e.message}`); }
  }

  // ---------------- demo portfolios ----------------
  async function refreshPortfolios(msg) {
    const box = $('m5PortBody');
    if (!box) return;
    try {
      const d = await api('/api/m5/portfolios');
      if (d.status !== 'ok') throw new Error(d.error || d.status);
      const rows = Object.entries(d.portfolios || {}).map(([id, p]) => {
        const pf = p.performance || {};
        const equityStr = money(p.equity) + (p.equityValuation === 'partial' ? ` (partial — ${p.unmarkedPositions} unmarked)` : ' (exact)');
        return `<div class="m1-sec"><div class="m1-sec-h">${esc(id)} — simulated trades only</div>
          ${row('starting capital / equity', money(p.startingCapital) + ' / ' + equityStr)}
          ${row('cash / open / pending', money(p.cash) + ' / ' + p.openPositions + ' / ' + p.pendingOrders)}
          ${row('committed risk (open + pending)', money(p.committedRiskMoney))}
          ${row('daily realized loss', p.dailyLoss ? (p.dailyLoss.realizedLossPct + '% = ' + money(p.dailyLoss.realizedLossMoney) + ' (SOD ' + money(p.dailyLoss.sodEquity) + '; unrealized ' + money(p.dailyLoss.unrealizedLossMoney) + ' tracked separately)') : '—')}
          ${row('trades (W/L)', pf.trades + (pf.trades ? ` (${pf.wins}/${pf.losses})` : ''))}
          ${row('net return', pf.trades ? pct(pf.netReturnPct) + ' (' + money(pf.netPnl) + ')' : '— no closed trades, nothing claimed')}
          ${row('win rate / expectancy / profit factor', pf.trades ? [pct(pf.winRate), money(pf.expectancy) + '/trade', pf.profitFactor ?? '—'].join(' / ') : '—')}
          ${row('costs (spread/slip/comm)', pf.trades ? money(pf.costs ? pf.costs.total : 0) + ' (' + (pf.costs ? money(pf.costs.spread) + ' spread, ' + money(pf.costs.slippage) + ' slip, ' + money(pf.costs.commission) + ' comm' : '') + ')' : '—')}
          ${row('max drawdown (marked history)', p.drawdown && p.drawdown.maxDrawdown != null ? money(p.drawdown.maxDrawdown) : '— (no marked snapshots)')}
          ${row('circuit breaker / emergency pause', (p.circuitBreaker ? 'TRIGGERED' : 'clear') + ' / ' + (p.emergencyPause ? 'ACTIVE' : 'clear'))}
          ${p.recoveryNote ? row('recovery', esc(p.recoveryNote), 'm1-err-text') : ''}
        </div>`;
      }).join('');
      box.innerHTML = (msg ? `<div class="m1-muted">${esc(msg)}</div>` : '') + rows + `<div class="m1-muted">${esc(d.costModel?.note || '')}</div>`;
    } catch (e) { box.innerHTML = `<div class="m1-err-text">portfolio data unavailable: ${esc(e.message)}</div>`; }
  }

  async function submitOrder() {
    const accountId = $('m5AccountId')?.value?.trim();
    const side = $('m5Side')?.value;
    const stop = Number($('m5Stop')?.value);
    const target = Number($('m5Target')?.value);
    if (!accountId || !(stop > 0) || !(target > 0)) { refreshPortfolios('order form incomplete — account id, stop AND target required (no entry without an exit plan)'); return; }
    try {
      const instrument = $('m5Instrument')?.value || 'EURUSD';
      const d = await api('/api/m5/order', { accountId, instrument, side, stop, target });
      if (d.status === 'submitted') refreshPortfolios(`sim order ${d.order.id} PENDING: ${side} ${instrument}, ${d.sizing.units} units (risk ${money(d.sizing.riskAmount)}${d.sizing.capped ? ', capped to buying power' : ''}), fill-time revalidation applies — guardian cleared`);
      else if (d.status === 'rejected') refreshPortfolios(`ORDER REJECTED — ${(d.guardian ? d.guardian.forcedReason : d.error || '').slice(0, 160)} — nothing was submitted (vetoes are final)`);
      else refreshPortfolios(`order not submitted: ${d.error || d.status}`);
    } catch (e) { refreshPortfolios('order failed: ' + e.message); }
  }

  async function processFills() {
    const accountId = $('m5AccountId')?.value?.trim();
    try {
      const d = await api('/api/m5/fill', { accountId });
      if (d.status !== 'ok') throw new Error(d.error || d.status);
      const f = d.fills.filled.length, c = d.fills.expired.length, closed = (d.fills.closes?.closed || d.closes?.closed || []).length;
      refreshPortfolios(`fills processed: ${f} filled · ${closed} closed · ${c} expired · equity ${money(d.equity)} (${d.equityValuation}) (per-instrument data; fill-time revalidation; ambiguous candles -> conservative stop)`);
    } catch (e) { refreshPortfolios('fill processing failed: ' + e.message); }
  }

  async function togglePause() {
    const accountId = $('m5AccountId')?.value?.trim();
    if (!accountId) { refreshPortfolios('account id required for pause'); return; }
    try {
      // read current state first so the toggle flips it
      const cur = await api('/api/m5/portfolios?ids=' + encodeURIComponent(accountId));
      const activeNow = cur.portfolios?.[accountId]?.emergencyPause;
      const d = await api('/api/m5/pause', { accountId, active: !activeNow, reason: !activeNow ? 'manual emergency pause (UI)' : null });
      if (d.status === 'ok') refreshPortfolios(`emergency pause ${d.emergencyPause.active ? 'ACTIVE — all simulated orders blocked (persisted across restarts)' : 'cleared'}`);
      else refreshPortfolios('pause failed: ' + (d.error || d.status));
    } catch (e) { refreshPortfolios('pause failed: ' + e.message); }
  }

  async function resetAccount() {
    const accountId = $('m5AccountId')?.value?.trim();
    if (!accountId) { refreshPortfolios('account id required for reset'); return; }
    try {
      const d = await api('/api/m5/reset', { accountId });
      if (d.status === 'ok') { $('m5AccountId').value = d.newAccountId; refreshPortfolios(`account reset via NEW id ${d.newAccountId} — old ${accountId} history preserved untouched`); }
      else refreshPortfolios('reset failed: ' + (d.error || d.status));
    } catch (e) { refreshPortfolios('reset failed: ' + e.message); }
  }

  function init() {
    const b1 = $('m5ObserveBtn'); if (b1) b1.addEventListener('click', observe);
    const b2 = $('m5EvalBtn'); if (b2) b2.addEventListener('click', evaluateDue);
    const b3 = $('m5FwdRefresh'); if (b3) b3.addEventListener('click', () => refreshForward());
    const b4 = $('m5OrderBtn'); if (b4) b4.addEventListener('click', submitOrder);
    const b5 = $('m5FillBtn'); if (b5) b5.addEventListener('click', processFills);
    const b6 = $('m5ResetBtn'); if (b6) b6.addEventListener('click', resetAccount);
    const b7 = $('m5PauseBtn'); if (b7) b7.addEventListener('click', togglePause);
    refreshForward();
    refreshPortfolios();
  }

  return { init, refreshForward, refreshPortfolios, observe, evaluateDue, submitOrder, processFills, resetAccount, togglePause };
})();
