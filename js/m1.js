/**
 * MONEYPULATOR M1 frontend module — screenshot analysis workflow.
 * Flow: upload → extraction → confirm/correct fields → horizon → analysis.
 * Talks to the local backend (server.js). If the backend is down, shows an
 * explicit unavailable state — never fake analysis.
 */
'use strict';
window.MP = window.MP || {};

MP.M1 = (() => {
  const API = (location.port === '8824' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')
    ? '' : ''; // served by same origin (server.js); static file mode = backend off
  const state = {
    step: 'upload',          // upload -> extract -> confirm -> analysis
    image: null,             // {dataUrl, name, size, type}
    extraction: null,
    confirmed: { instrument: '', timeframe: '', chartTime: '', horizon: 'swing', intent: 'outlook', existingPosition: 'none', riskBudgetPct: '' },
    analysis: null,
    backendDown: false,
    instrumentAck: false,   // M3 §1: set after the mismatch-gate acknowledgement
    records: JSON.parse(localStorage.getItem('mp_m1_records') || '[]'),
  };

  const $ = s => document.querySelector(s);
  const el = id => document.getElementById(id);
  const esc0 = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------------- image intake ----------------
  const MAX_MB = 8;
  const OK_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp'];

  function handleFile(file) {
    if (!file) return;
    if (!OK_TYPES.includes(file.type)) { setUploadError(`Unsupported format "${file.type || 'unknown'}". Use PNG, JPEG, WebP, GIF or BMP.`); return; }
    if (file.size > MAX_MB * 1024 * 1024) { setUploadError(`File too large: ${(file.size / 1048576).toFixed(1)} MB (limit ${MAX_MB} MB).`); return; }
    if (file.size < 1024) { setUploadError('File looks empty or truncated — re-export the screenshot.'); return; }
    const r = new FileReader();
    r.onload = () => {
      state.image = { dataUrl: r.result, name: file.name, size: file.size, type: file.type };
      render();
    };
    r.onerror = () => setUploadError('Could not read the file — try re-saving it.');
    r.readAsDataURL(file);
  }

  function setUploadError(msg) {
    const e = el('m1UploadError');
    e.textContent = msg; e.hidden = false;
    setTimeout(() => { e.hidden = true; }, 8000);
  }

  function base64() {
    return state.image.dataUrl.split(',')[1];
  }

  // ---------------- provider calls ----------------
  async function api(path, body) {
    try {
      const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const d = await res.json();
      return d;
    } catch (e) {
      state.backendDown = true;
      return { status: 'backend-down', error: `backend unreachable at ${location.origin}: ${e.message}` };
    }
  }

  async function runExtraction() {
    state.step = 'extracting'; render();
    const d = await api('/api/extract', { imageBase64: base64() });
    state.backendDown = d.status === 'backend-down';
    if (d.status === 'ok' || d.status === 'degraded') {
      state.extraction = d.extraction;
      // prefill confirm form from extraction (unknown -> empty for user)
      const f = d.extraction.fields;
      state.confirmed.instrument = f.instrument.value !== 'unknown' ? String(f.instrument.value) : '';
      state.confirmed.timeframe = f.timeframe.value !== 'unknown' ? String(f.timeframe.value) : '';
      state.confirmed.chartTime = f.chartTime && f.chartTime.value && f.chartTime.value !== 'unknown' ? String(f.chartTime.value) : '';
      state.step = 'confirm';
    } else {
      state.providerError = (d.error || `extraction status: ${d.status}`);
      state.step = 'analysis';        // show explicit failure panel
    }
    render();
  }

  async function runAnalysis() {
    state.step = 'analyzing'; render();
    const d = await api('/api/analyze', {
      imageBase64: base64(),
      confirmed: state.confirmed,
      intent: state.confirmed.intent,
      instrumentAck: !!state.instrumentAck,   // M3 §1: explicit acknowledgement when screenshot & selection disagree
    });
    state.backendDown = d.status === 'backend-down';
    state.analysis = d;
    state.step = 'analysis';
    render();
    if (d.status === 'need-input') { /* rendered inside the confirm step below */ }
    if (d.status === 'confirm-instrument') { /* rendered as its own explicit gate panel */ }
    if (d.status === 'ok') { persistRecord(d); state.instrumentAck = false; }
  }

  function persistRecord(d) {
    const rec = {
      id: d.ledger?.id || ('A' + Date.now().toString(36)),
      at: new Date().toISOString(),
      pair: d.instrument?.display || d.pair, horizon: d.request?.horizon, intent: d.request?.intent,
      verdict: d.proposal?.action || d.scenarios?.verdict,
      asOf: d.market?.asOf, rate: d.market?.rate,
      visionModel: d.vision?.model || 'z-ai createVision',
      sources: ['yahoo-chart-v8 (primary market)', d.market?.lineage?.reference?.source, d.news?.lineage?.source].filter(Boolean),
    };
    state.records.unshift(rec);
    if (state.records.length > 50) state.records.pop();
    localStorage.setItem('mp_m1_records', JSON.stringify(state.records));
    renderRecords();
  }

  function deleteRecords() {
    state.records = [];
    localStorage.removeItem('mp_m1_records');
    renderRecords();
  }

  function renderRecords() {
    const box = el('m1Records');
    if (!box) return;
    box.innerHTML = state.records.length
      ? state.records.slice(0, 8).map(r => `<div class="m1-rec"><b>${r.pair || r.id}</b> · ${r.horizon} · <span class="m1-muted">${r.at.slice(0, 16).replace('T', ' ')}</span><br><span class="m1-muted">${r.verdict || '—'} · as-of ${r.asOf || '—'} · ${r.rate ?? '—'}</span></div>`).join('')
      : '<div class="m1-muted">No analyses recorded yet on this device.</div>';
    el('m1RecordCount').textContent = state.records.length;
  }

  // ---------------- rendering ----------------
  function render() {
    // step visibility
    ['m1StepUpload', 'm1StepExtract', 'm1StepConfirm', 'm1StepAnalysis'].forEach(id => el(id) && (el(id).hidden = true));
    const map = { upload: 'm1StepUpload', extracting: 'm1StepExtract', confirm: 'm1StepConfirm', analyzing: 'm1StepExtract', analysis: 'm1StepAnalysis' };
    el(map[state.step]).hidden = false;
    // a need-input response returns to the confirm step with the questions shown
    if (state.step === 'analysis' && state.analysis?.status === 'need-input') {
      el('m1StepAnalysis').hidden = true;
      el('m1StepConfirm').hidden = false;
      const ni = el('m1NeedInput');
      ni.hidden = false;
      ni.innerHTML = '<b>MONEYPULATOR needs a bit more before a proposal:</b><ul>' +
        (state.analysis.questions || []).map(q => `<li>${q.question}</li>`).join('') + '</ul>';
      renderConfirm();
      return;
    }

    // preview thumb
    const pv = el('m1Preview');
    if (state.image) {
      pv.innerHTML = `<img src="${state.image.dataUrl}" alt="Uploaded chart preview">
        <div class="m1-pv-meta">${state.image.name} · ${(state.image.size / 1048576).toFixed(2)} MB</div>
        <div class="m1-pv-actions"><button id="m1Replace" class="m1-btn">REPLACE IMAGE</button><button id="m1Remove" class="m1-btn m1-btn-dim">REMOVE</button></div>`;
      el('m1Replace').onclick = () => el('m1File').click();
      el('m1Remove').onclick = () => { state.image = null; state.extraction = null; state.analysis = null; state.step = 'upload'; render(); };
      el('m1AnalyzeStart').disabled = false;
    } else {
      pv.innerHTML = '<div class="m1-drop-note">No image yet — upload, drag & drop, paste (Ctrl/⌘+V) or camera-capture a chart screenshot.</div>';
      el('m1AnalyzeStart').disabled = true;
    }

    if (state.step === 'confirm') renderConfirm();
    if (state.step === 'analysis') renderAnalysis();
  }

  function confBadge(f) {
    if (!f || f.value === 'unknown') return '<span class="m1-tag m1-tag-unk">UNKNOWN</span>';
    const c = f.confidence == null ? null : Math.round(f.confidence * 100);
    return `<span class="m1-tag ${c != null && c < 60 ? 'm1-tag-low' : ''}">${f.value}${c != null ? ` · ${c}%` : ''}</span>`;
  }

  function renderConfirm() {
    const ex = state.extraction;
    const f = ex.fields;
    el('m1Extracted').innerHTML = `
      <div class="m1-row"><span>Instrument</span>${confBadge(f.instrument)}</div>
      <div class="m1-row"><span>Platform</span>${confBadge(f.platform)}</div>
      <div class="m1-row"><span>Timeframe</span>${confBadge(f.timeframe)}</div>
      <div class="m1-row"><span>Chart time</span>${confBadge(f.chartTime)}</div>
      <div class="m1-row"><span>Latest price</span>${f.latestPrice.value === 'unknown' ? '<span class="m1-tag m1-tag-unk">UNKNOWN</span>' : `<span class="m1-tag">${f.latestPrice.value} · ${Math.round((f.latestPrice.confidence || 0) * 100)}%</span>`}</div>
      <div class="m1-row"><span>Candle type</span>${confBadge(f.candleType)}</div>
      <div class="m1-row"><span>Quality</span>${confBadge(f.quality)}</div>
      ${f.indicators.value !== 'unknown' && f.indicators.value.length ? `<div class="m1-row"><span>Indicators</span><span class="m1-tag">${(f.indicators.value || []).join(', ')}</span></div>` : ''}`;
    // observations list
    el('m1Observations').innerHTML = ex.observations.length
      ? ex.observations.map(o => `<li class="${o.kind}"><span class="m1-kind">${o.kind.toUpperCase()}</span>${o.claim} <span class="m1-muted">(evidence: ${o.evidence}; conf ${(o.confidence * 100).toFixed(0)}%)</span></li>`).join('')
      : '<li class="m1-muted">No structured observations returned.</li>';
    // form values
    el('m1Inst').value = state.confirmed.instrument;
    el('m1Tf').value = state.confirmed.timeframe;
    el('m1Time').value = state.confirmed.chartTime;
    el('m1Horizon').value = state.confirmed.horizon;
    el('m1Intent').value = state.confirmed.intent;
    if (el('m1Position')) el('m1Position').value = state.confirmed.existingPosition || 'none';
    if (el('m1Risk')) el('m1Risk').value = state.confirmed.riskBudgetPct ?? '';
    if (el('m1RiskRow')) el('m1RiskRow').hidden = (state.confirmed.intent !== 'entry-sizing');
  }

  function lineageRow(l, name) {
    if (!l) return `<div class="m1-row"><span>${name}</span><span class="m1-tag m1-tag-unk">NO PROVIDER CALL</span></div>`;
    const st = l.status || 'unknown';
    const cls = st.startsWith('real') ? 'm1-tag' : 'm1-tag m1-tag-unk';
    return `<div class="m1-row"><span>${name}</span><span class="m1-tag ${cls}" title="${(l.error || '').replace(/"/g, '&quot;')}">${st.toUpperCase()}${l.fallback ? ' (fallback)' : ''}${l.cached ? ' (cached)' : ''}</span></div>
      <div class="m1-row m1-sub"><span>source</span><span>${l.source || '—'}</span></div>
      <div class="m1-row m1-sub"><span>as of / retrieved</span><span>${l.delayLabel || ''} · ${l.retrievedAt ? l.retrievedAt.slice(0, 19).replace('T', ' ') : '—'} UTC</span></div>
      <div class="m1-row m1-sub"><span>coverage</span><span>${l.coverage || '—'}</span></div>
      ${l.error ? `<div class="m1-row m1-sub"><span>error</span><span class="m1-err-text">${l.error}</span></div>` : ''}`;
  }

  function renderAnalysis() {
    const d = state.analysis;
    const box = el('m1AnalysisBody');

    if (state.backendDown || d.status === 'backend-down') {
      box.innerHTML = `<div class="m1-unavail"><b>Backend unavailable.</b> The M2 analysis backend is not running at this origin (start it with <code>node server.js</code>).
        <br>No analysis is shown rather than a fabricated one. The synthetic demo (other tabs) keeps working offline.</div>`;
      return;
    }
    if (d.status === 'vision-unavailable') {
      box.innerHTML = `<div class="m1-unavail"><b>Vision provider unavailable.</b> ${d.vision?.error || ''}<br>Extraction was NOT produced from a mock — fix provider config (see docs/M2_REPORT.md) and retry.</div>`;
      return;
    }
    if (['need-input', 'unsupported-instrument', 'insufficient-data'].includes(d.status)) {
      box.innerHTML = `<div class="m1-unavail"><b>${d.status === 'need-input' ? 'Missing information' : d.status === 'unsupported-instrument' ? 'Unsupported instrument' : 'Insufficient data'}.</b> ${esc0(d.note || d.error || '')}${d.status === 'need-input' ? '<ul>' + (d.questions || []).map(q => `<li>${q.question}</li>`).join('') + '</ul>' : ''}</div>`;
      return;
    }
    // M3 §1: instrument mismatch gate — explicit acknowledgement, never silent substitution
    if (d.status === 'confirm-instrument') {
      const findings = (d.gate && d.gate.findings) || [];
      box.innerHTML = `<div class="m1-unavail"><b>Instrument mismatch — confirmation required.</b>
        <div style="margin-top:6px">${findings.map(f => `<div>· ${esc0(f.message)}</div>`).join('')}</div>
        <div style="margin-top:8px">${esc0(d.note || '')}</div>
        <div class="m1-btn-row" style="margin-top:10px">
          <button class="cta warn-btn" id="m1AckMismatch">I REALLY WANT THIS INSTRUMENT — ANALYZE ANYWAY</button>
        </div>
        <div class="m1-muted" style="margin-top:6px">The acknowledgement is recorded with the analysis (user correction preserved, original extraction kept separate). Nothing is substituted silently.</div></div>`;
      const ack = document.getElementById('m1AckMismatch');
      if (ack) ack.addEventListener('click', () => { state.instrumentAck = true; runAnalysis(); });
      return;
    }
    if (d.status !== 'ok') {
      box.innerHTML = `<div class="m1-unavail"><b>Analysis failed.</b> ${d.error || d.status}</div>`;
      return;
    }

    // M2 response with a full proposal -> the M2 renderer owns the layout
    if (d.proposal && window.MP.M2) { MP.M2.renderAnalysis(d, box); return; }

    const checks = (d.checks || []).map(c => `<div class="m1-row"><span>${c.check}</span><span class="m1-tag ${c.status === 'ok' || c.status === 'match' ? '' : c.status === 'unknown' ? 'm1-tag-unk' : 'm1-tag-bad'}">${c.status.toUpperCase()}</span></div>
      <div class="m1-row m1-sub"><span></span><span class="m1-muted">${c.note}</span></div>`).join('');

    const scen = (d.scenarios.scenarios || []).map(s => `
      <div class="m1-scen m1-scen-${s.direction}">
        <div class="m1-scen-h"><b>${s.name}</b><span class="m1-score">${s.scoreLabel}</span></div>
        ${s.evidenceFor.length ? `<div class="m1-lab">Evidence for</div><ul>${s.evidenceFor.map(e => `<li>${e}</li>`).join('')}</ul>` : '<div class="m1-muted">No supporting evidence from the current data.</div>'}
        ${s.evidenceAgainst.length ? `<div class="m1-lab">Evidence against</div><ul>${s.evidenceAgainst.map(e => `<li>${e}</li>`).join('')}</ul>` : ''}
        <div class="m1-lab">Conditions</div><ul>${(s.conditions || []).map(c => `<li>${c}</li>`).join('')}</ul>
        <div class="m1-lab">Invalidation</div><div>${s.invalidation || '—'}</div>
        <div class="m1-lab">Horizon</div><div>${d.horizonDef || '—'}</div>
      </div>`).join('');

    const news = (d.news?.articles || []).map(a => `<li><a href="${a.url}" target="_blank" rel="noopener">${a.title}</a> <span class="m1-muted">— ${a.publisher || 'unknown source'} · ${a.publishedAt ? a.publishedAt.slice(0, 16).replace('T', ' ') : 'unknown time'} UTC (retrieved ${a.retrievedAt.slice(0, 16).replace('T', ' ')})</span></li>`).join('');

    box.innerHTML = `
      <div class="m1-verdict">${d.scenarios.verdict}<div class="m1-verdict-note">${d.scenarios.verdictReason || ''}</div></div>
      <div class="m1-sec"><div class="m1-sec-h">Data lineage</div>
        ${lineageRow(d.market?.lineage?.latest, 'Market (latest)')}
        ${lineageRow(d.market?.lineage?.series, 'Market (series)')}
        ${lineageRow(d.news?.lineage, 'News')}
        <div class="m1-row"><span>Feed rate (as-of)</span><span class="m1-tag">${d.market?.rate ?? '—'} · ${d.market?.asOf ?? '—'}</span></div>
      </div>
      <div class="m1-sec"><div class="m1-sec-h">Screenshot vs feed</div>${checks}</div>
      <div class="m1-sec"><div class="m1-sec-h">Scenarios (qualitative — no invented probabilities)</div>${scen}
        <div class="m1-limits"><b>Limitations:</b><ul>${(d.scenarios.limitations || []).map(l => `<li>${l}</li>`).join('')}</ul></div>
      </div>
      <div class="m1-sec"><div class="m1-sec-h">News (${d.news?.lineage?.status || 'unavailable'})</div>
        ${d.news?.articles?.length ? `<ul class="m1-news">${news}</ul>` : `<div class="m1-muted">No news returned${d.news?.lineage?.error ? ` — ${d.news.lineage.error}` : ''}. Analysis proceeds WITHOUT news context; this is labelled, not hidden.</div>`}
      </div>
      <div class="m1-rec-note">Recorded locally (${el('m1RecordCount').textContent} analyses) for later outcome evaluation (M2). No order routing; no live trading.</div>`;
  }

  // ---------------- init ----------------
  function init() {
    const file = el('m1File');
    file.addEventListener('change', e => handleFile(e.target.files[0]));
    // drag & drop
    const drop = el('m1Drop');
    ['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
    ['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
    drop.addEventListener('drop', e => handleFile(e.dataTransfer.files[0]));
    // paste
    document.addEventListener('paste', e => {
      const it = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith('image/'));
      if (it && el('view-m1').classList.contains('active')) { handleFile(it.getAsFile()); }
    });
    el('m1AnalyzeStart').addEventListener('click', runExtraction);
    el('m1ConfirmGo').addEventListener('click', () => {
      state.confirmed = {
        instrument: el('m1Inst').value.trim(),
        timeframe: el('m1Tf').value.trim(),
        chartTime: el('m1Time').value.trim(),
        horizon: el('m1Horizon').value,
        intent: el('m1Intent').value,
        existingPosition: el('m1Position') ? el('m1Position').value : 'none',
        riskBudgetPct: el('m1Risk') && el('m1Risk').value ? Number(el('m1Risk').value) : null,
      };
      const ni = el('m1NeedInput'); if (ni) ni.hidden = true;
      if (!state.confirmed.instrument) { el('m1ConfirmErr').textContent = 'Instrument is required — the extraction could not read it. Enter it manually (e.g. EURUSD or AAPL).'; el('m1ConfirmErr').hidden = false; return; }
      el('m1ConfirmErr').hidden = true;
      runAnalysis();
    });
    el('m1ConfirmBack').addEventListener('click', () => { state.step = 'upload'; render(); });
    const again = el('m1AgainBtn');
    if (again) again.addEventListener('click', () => { state.image = null; state.extraction = null; state.analysis = null; state.step = 'upload'; render(); });
    el('m1DeleteRecords').addEventListener('click', deleteRecords);
    render();
    renderRecords();
    // health probe (M2 providers)
    fetch('/api/health').then(r => r.json()).then(h => {
      const p = h.providers || {};
      const st = (o, ok) => `<span class="m1-tag ${ok ? '' : 'm1-tag-unk'}">${ok ? 'UP' : 'OFF'}</span>`;
      el('m1Health').innerHTML = `backend: ${st(p.vision, p.vision?.available)} · market: ${tag0(p.market?.name)} ${p.marketFallback?.available ? `· fallback: ${tag0(p.marketFallback.name)}` : '· fallback: not configured (explicit)'} · calendar: ${p.calendar?.available ? 'up' : 'unavailable (stated)'} · execution: NONE`;
      function tag0(x) { return `<span class="m1-tag">${x}</span>`; }
    }).catch(() => {
      el('m1Health').innerHTML = `backend: <span class="m1-tag m1-tag-bad">OFFLINE</span> — start with <code>node server.js</code>; analysis tab will show an explicit unavailable state`;
    });
  }

  /** used by js/m2.js (camera capture input) */
  function handleExternalFile(f) { handleFile(f); }

  return { init, state, handleExternalFile };
})();
