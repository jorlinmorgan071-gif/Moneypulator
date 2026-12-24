/** Diagnose ensemble aggregate distribution (one-off). */
'use strict';
const fs = require('fs'), vm = require('vm');
const ctx = { window: {}, console, Math, Date, JSON, Object, Array, Number, String, Boolean, RegExp, Error, isFinite, parseInt, parseFloat, setTimeout: f => f() };
vm.createContext(ctx);
vm.runInContext('var MP; window.MP = MP = {};', ctx);
const load = f => vm.runInContext(fs.readFileSync(f, 'utf8'), ctx, { filename: f });
load('js/sim.js'); load('js/quant.js');
const MP = ctx.window.MP;
MP.Sim.generate(504);

let agg = [], abs = 0, n = 0;
for (let d = 60; d < 500; d++) {
  for (const a of MP.Sim.ASSETS) {
    const f = MP.Quant.ensemble(a.sym, d);
    agg.push(f.aggregate); n++; if (f.abstain) abs++;
  }
}
agg.sort((x, y) => x - y);
const q = p => (agg[Math.min(Math.floor(p * agg.length), agg.length - 1)] || 0).toFixed(3);
console.log('n', n, 'abstain%', (abs / n * 100).toFixed(1), 'min', q(0), 'p10', q(.1), 'med', q(.5), 'p90', q(.9), 'max', q(1));

// how often is |aggregate| >= 0.08?
const edge = agg.filter(x => Math.abs(x) >= 0.08).length;
console.log('above edge threshold:', (edge / n * 100).toFixed(1) + '%');

// per-model signal strengths
const f = MP.Quant.ensemble('AAPL', 200);
console.log('components AAPL@200:', f.components.map(c => `${c.id}:${c.s.toFixed(3)}`).join(' '));
