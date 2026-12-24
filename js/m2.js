/**
 * MONEYPULATOR M2 frontend module — market-intelligence rendering.
 * Renders the M2 proposal (§9 format), the multi-timeframe evidence panel, the
 * Risk Guardian result, the news/context panel and the server decision ledger (§10).
 * Talks only to the local backend (same origin). Backend down -> explicit states.
 * The m1.js module delegates M2 responses here (d.proposal present).
 */
'use strict';
window.MP = window.MP || {};

MP.M2 = (() => {
  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------- intent form: show risk-budget row only when sizing is requested ----
  function wireIntentForm() {
    const intent = $('m1Intent');
    if (!intent) return;
    const sync = () => { $('m1RiskRow').hidden = intent.value !== 'entry-sizing'; };
    intent.addEventListener('change', sync);
    sync();
  }

  // ---------- status helpers ----------
  const tag = (txt, cls) => `<span class="m1-tag ${cls || ''}">${esc(txt)}</span>`;
  const classTag = st => tag(st.toUpperCase(), st === 'ok' || st === 'match' ? '' : st === 'unknown' ? 'm1-tag-unk' : ['not-comparable', 'conflict', 'stale', 'unavailable', 'empty'].includes(st) ? 'm1-tag-bad' : 'm1-tag-unk');
  const fmtT = iso => iso ? iso.slice(0, 19).replace('T', ' ') + ' UTC' : '—';

  // ---------- main analysis rendering (§9 proposal + evidence panels) ----------
  function renderAnalysis(d, box) {
    const p = d.proposal;
    const a = p.action === 'BUY' ? 'buy' : p.action === 'SELL' ? 'sell' : 'wait';
    const checks = (d.checks || []).map(c => `<div class="m1-row"><span>${esc(c.check)}</span>${classTag(c.status)}</div>
      <div class="m1-row m1-sub"><span></span><span class="m1-muted">${esc(c.note)}</span></div>`).join('');

    // guardian checks
    const gchecks = (p.riskGuardian.checks || []).map(c => `<div class="m1-row"><span>${c.id} ${esc(c.name)}</span>${tag(c.result.toUpperCase(), c.result === 'pass' ? '' : c.result === 'wait' ? 'm1-tag-bad' : 'm1-tag-bad')}</div>`).join('');

    // MTF table
    const tfs = Object.entries(d.mtf.timeframes || {}).map(([tf, r]) => {
      const t = r.technicals;
      const cells = t && t.ok
        ? [t.structure.label, t.regime.label, t.rsi14 != null ? t.rsi14 : '—', t.atrPct != null ? t.atrPct + '%' : '—', t.momentumRoc10 != null ? (t.momentumRoc10 > 0 ? '+' : '') + t.momentumRoc10 + '%' : '—']
        : ['—', '—', '—', '—', '—'];
      return `<tr class="${r.status === 'ok' ? '' : 'm2-tf-bad'}"><td>${tf}${tf === d.mtf.mainTimeframe ? ' <b>main</b>' : ''}</td><td>${classTag(r.status)}</td><td>${r.via || '—'}</td><td>${r.bars || 0}</td><td>${r.dataClass ? esc(r.dataClass.dataClass) : '—'}</td><td>${cells[0]}</td><td>${cells[1]}</td><td>${cells[2]}</td><td>${cells[3]}</td><td>${cells[4]}</td></tr>`;
    }).join('');

    // evidence lists
    const evlist = (arr, lab) => arr && arr.length
      ? `<div class="m1-lab">${lab}</div><ul>${arr.map(e => `<li>${esc(e)}</li>`).join('')}</ul>`
      : `<div class="m1-lab">${lab}</div><div class="m1-muted">none from the current data</div>`;

    // news
    const news = (d.news?.articles || []).map(x => `<li><a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.title)}</a> <span class="m1-muted">— ${esc(x.publisher || 'unknown source')} · ${fmtT(x.publishedAt)} (retrieved ${fmtT(x.retrievedAt)})${x.syndicated > 1 ? ` · syndicated x${x.syndicated}` : ''}</span></li>`).join('');

    // entry plan
    const ep = p.entryPlan ? `
      <div class="m1-lab">Candidate levels (data-supported only — ${esc(p.entryPlan.note || '')})</div>
      <div class="m1-rows">
        <div class="m1-row"><span>Entry zone</span><span class="m1-tag">${p.entryPlan.entryZone.lo} – ${p.entryPlan.entryZone.hi} <span class="m1-muted">(${esc(p.entryPlan.entryZone.basis)})</span></span></div>
        <div class="m1-row"><span>Stop</span><span class="m1-tag">${p.entryPlan.stop} <span class="m1-muted">(${p.entryPlan.stopDistanceAtr} ATR)</span></span></div>
        <div class="m1-row"><span>Target</span><span class="m1-tag">${p.entryPlan.target != null ? p.entryPlan.target : 'not supported by current data'}</span></div>
        <div class="m1-row"><span>R:R</span><span class="m1-tag">${p.entryPlan.rr != null ? p.entryPlan.rr : '— (target unavailable; ratio withheld)'}</span></div>
      </div>` : '<div class="m1-muted">No candidate entry/stop/target: the data does not support levels right now (§9 — only shown when supported).</div>';

    box.innerHTML = `
      <div class="m2-proposal m2-${a}">
        <div class="m2-prop-h">
          <div class="m2-prop-title">${esc(p.instrument)} — ${esc(p.horizonLabel)} ${p.conditional ? '· conditional' : ''}</div>
          <div class="m2-action m2-action-${a}">${esc(p.action)}</div>
        </div>
        <div class="m2-prop-meta">
          ${tag('analysis ' + fmtT(p.analysisTimestamp))}
          ${tag('data: ' + (p.dataFreshness.dataClass || 'unavailable'))}
          ${tag('quote ' + fmtT(p.dataFreshness.quoteTime))}
          ${tag('regime: ' + esc(p.marketRegime.structure) + ' / ' + esc(p.marketRegime.regime))}
          ${tag('volatility: ' + esc(d.volatility.label))}
        </div>
        ${evlist(p.supportingEvidence, 'Why — supporting evidence')}
        ${evlist(p.opposingEvidence, 'Evidence against')}
        <div class="m1-grid2">
          <div>${evlist(p.confirmConditions, 'Conditions that would confirm')}
            <div class="m1-lab">Invalidation</div><ul>${(p.invalidateConditions || []).map(c => `<li>${esc(c)}</li>`).join('')}</ul>
          </div>
          <div>
            <div class="m1-lab">Alternative scenario</div><div>${esc(p.alternativeScenario)}</div>
            <div class="m1-lab">Upcoming events</div><div class="m1-muted">${p.upcomingEvents && p.upcomingEvents.available === false ? esc(p.upcomingEvents.reason) : (p.upcomingEvents && p.upcomingEvents.provider) || 'no calendar source'}</div>
            <div class="m1-lab">Suggested observation horizon</div><div>${esc(p.suggestedObservation)}</div>
          </div>
        </div>
        ${ep}
        <div class="m2-strength">${esc(p.evidenceStrength.label)}</div>
        <div class="m1-lab">Risk warnings</div>
        <ul>${(p.riskWarnings || []).map(w => `<li>${esc(w)}</li>`).join('')}</ul>
      </div>

      <div class="m2-explain"><div class="m1-sec-h">Plain-language summary (${esc(p.explanation.layer)})</div>
        <div class="m2-explain-text">${esc(p.explanation.text).replace(/\\n/g, '<br>')}</div></div>

      <div class="m1-sec"><div class="m1-sec-h">Risk Guardian — independent review (${esc(p.riskGuardian.decision)})</div>
        ${gchecks}
        ${p.riskGuardian.forcedReason ? `<div class="m1-row m1-sub"><span>forced</span><span class="m1-err-text">${esc(p.riskGuardian.forcedReason)}</span></div>` : ''}
      </div>

      <div class="m1-sec"><div class="m1-sec-h">Multi-timeframe market understanding (computed from actual candles)</div>
        <div class="m2-tf-scroll"><table class="m2-tf">
          <thead><tr><th>tf</th><th>status</th><th>via</th><th>bars</th><th>data class</th><th>structure</th><th>regime</th><th>RSI</th><th>ATR%</th><th>mom-10</th></tr></thead>
          <tbody>${tfs}</tbody>
        </table></div>
        <div class="m1-muted">${(d.mtf.notes || []).map(n => `· ${esc(n)}`).join(' ')}</div>
      </div>

      <div class="m1-sec"><div class="m1-sec-h">Screenshot vs feed — identity, currency & price type verified BEFORE numeric comparison</div>${checks}</div>

      <div class="m1-sec"><div class="m1-sec-h">Market context — news (deduplicated) & calendar</div>
        ${news ? `<ul class="m1-news">${news}</ul>` : `<div class="m1-muted">No news returned${d.news?.lineage?.error ? ` — ${esc(d.news.lineage.error)}` : ''}. Analysis proceeds WITHOUT news context; labelled, not hidden.</div>`}
        <div class="m1-muted">calendar: ${d.news?.calendar?.available === false ? esc(d.news.calendar.reason) : (d.news?.calendar?.provider || '—')}</div>
      </div>

      <div class="m2-ledger-note">Saved to the decision ledger: <b>${esc(d.ledger?.id || '—')}</b> (append-only; outcome evaluation will use only candles after ${fmtT(d.asOf)}). ${esc(d.scenarios?.scoreLabel || '')}</div>`;
  }

  // ---------- server decision ledger (§10) ----------
  async function refreshLedger() {
    const box = $('m2Ledger');
    if (!box) return;
    try {
      const r = await fetch('/api/ledger');
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const d = await r.json();
      if (!d.records || !d.records.length) { box.innerHTML = '<div class="m1-muted">No proposals yet — run an analysis.</div>'; return; }
      box.innerHTML = d.records.slice(0, 10).map(x => {
        const o = x.outcome || {};
        const oc = o.status === 'resolved' ? `<span class="m1-tag">resolved: ${o.returnPct != null ? (o.returnPct > 0 ? '+' : '') + o.returnPct + '%' : ''}${o.directionCorrect != null ? (o.directionCorrect ? ' · direction correct' : ' · direction wrong') : ''}${o.stopHit ? ' · stop hit' : ''}${o.targetHit ? ' · target hit' : ''}</span>`
          : `<span class="m1-tag m1-tag-unk">${esc(o.status || 'pending')}</span>`;
        return `<div class="m1-rec"><b>${esc(x.instrument)}</b> · ${esc(x.horizon)} · <span class="m2-action-${x.action === 'BUY' ? 'buy' : x.action === 'SELL' ? 'sell' : 'wait'}">${esc(x.action)}</span> · guardian ${esc(x.guardian)}<br>
          <span class="m1-muted">${esc(x.id)} · ${fmtT(x.analysisAt)} · quote ${x.quoteAtAnalysis ?? '—'} · guardian-forced WAIT/veto recorded</span><br>${oc}</div>`;
      }).join('');
    } catch (e) {
      box.innerHTML = `<div class="m1-unavail"><b>Backend unavailable.</b> Ledger needs the backend (node server.js). ${esc(e.message)}</div>`;
    }
  }

  async function evaluateOutcomes() {
    const box = $('m2Ledger');
    if (!box) return;
    box.innerHTML = '<div class="m1-muted">Evaluating outcomes (only candles AFTER each analysis timestamp are used)…</div>';
    try {
      const r = await fetch('/api/ledger/evaluate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const d = await r.json();
      const msgs = (d.results || []).map(x => `${x.ref}: ${x.status}${x.returnPct != null ? ' ' + (x.returnPct > 0 ? '+' : '') + x.returnPct + '%' : ''}${x.reason ? ' (' + x.reason + ')' : ''}`);
      await refreshLedger();
      box.insertAdjacentHTML('afterbegin', `<div class="m1-muted">evaluated ${d.evaluated ?? 0}${msgs.length ? ': ' + msgs.join('; ') : ' — no proposals whose horizon has passed (unresolved stays labelled; nothing is fabricated)'}</div>`);
    } catch (e) {
      box.innerHTML = `<div class="m1-unavail"><b>Backend unavailable.</b> ${esc(e.message)}</div>`;
    }
  }

  function init() {
    wireIntentForm();
    const cam = $('m1CameraBtn');
    if (cam) cam.addEventListener('click', () => $('m1Camera').click());
    const camInput = $('m1Camera');
    if (camInput) camInput.addEventListener('change', e => {
      const f = e.target.files[0];
      if (f && window.MP.M1) MP.M1.handleExternalFile(f);
    });
    const ev = $('m2LedgerEval');
    if (ev) ev.addEventListener('click', evaluateOutcomes);
    const rf = $('m2LedgerRefresh');
    if (rf) rf.addEventListener('click', refreshLedger);
    refreshLedger();
  }

  return { init, renderAnalysis, refreshLedger, evaluateOutcomes };
})();
