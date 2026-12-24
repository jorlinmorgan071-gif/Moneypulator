/**
 * M4 §1 AUDIT — reproduce and explain the M3 baseline anomaly (ma-cross = momentum = 0.7705).
 *
 * Suspicion: scoreBaselineSignals() computes a `pred` per row but scoreRows() ignores it
 * for WAIT rows, falling back to r.dir — the realized outcome itself (label leakage).
 * This script PROVES the leak on deterministic fixtures before touching real data.
 */
'use strict';
const assert = require('assert');

// --- copy of the M3 code path under test ---
function scoreRows(rows, { action = 'all', force = null } = {}) {
  const usable = force ? rows : rows.filter(r => action === 'all' ? true : r.action !== 'WAIT');
  if (!usable.length) return { n: 0, note: 'no samples' };
  let hits = 0, neutral = 0, nonNeutral = 0;
  for (const r of usable) {
    const pred = force || (r.action === 'BUY' ? 'up' : r.action === 'SELL' ? 'down' : r.dir);
    if (r.dir === 'neutral') { neutral++; continue; }
    nonNeutral++;
    if (pred === r.dir) hits++;
  }
  const n = usable.length;
  return { n, hits, misses: nonNeutral - hits, neutralOutcomes: neutral,
    accuracyNonNeutral: nonNeutral ? +(hits / nonNeutral).toFixed(4) : null,
    accuracyAll: +(hits / n).toFixed(4) };
}

// rows where the strategy WAITed and the realized dir is known — the leak case
const rows = [
  { action: 'WAIT', dir: 'up', pred: 'down' },     // baseline predicted DOWN — should be a MISS
  { action: 'WAIT', dir: 'up', pred: 'down' },     // another predicted-down row
  { action: 'WAIT', dir: 'down', pred: 'up' },     // baseline predicted UP — should be a MISS
  { action: 'BUY', dir: 'up' },                    // engine row, no pred
];

// what M3's scoreBaselineSignals -> scoreRows actually computes (force=null, action='all')
const m3 = scoreRows(rows, { force: null, action: 'all' });
console.log('M3 path result:', JSON.stringify(m3));
// the WAIT rows fall through to `pred = r.dir` (the LABEL), so every WAIT row counts as a hit
assert.strictEqual(m3.hits, 4, 'M3 path awards hits on WAIT rows using the realized label');
assert.strictEqual(m3.accuracyNonNeutral, 1.0, 'leak makes the baseline PERFECT on WAIT rows');

// what it SHOULD be: use the baseline's own pred
let hits = 0, nonNeutral = 0;
for (const r of rows) {
  if (r.dir === 'neutral') continue;
  nonNeutral++;
  if (r.pred === r.dir) hits++;
}
const correct = +(hits / nonNeutral).toFixed(4);
console.log('Correct baseline accuracy on the same rows:', correct);
assert.strictEqual(correct, 0.0, 'the baseline actually predicted the OPPOSITE — 0 hits');

console.log('\nCONCLUSION: scoreRows never reads r.pred; for action=WAIT rows it uses r.dir (the realized outcome) as the prediction. Any row where the engine WAITed is auto-scored as a hit for EVERY signal baseline. ma-cross and momentum score identically (0.7705) because on the WAIT rows both receive the same free hits; their genuine signal differences only show on the committed rows.');
console.log('ALSO: "majority-class" used calUpRate (calibration-window outcomes) — pre-test info, but on overlapping 1h windows with stepBars=16 vs horizonBars=8; the label window [b, b+8] never crosses into the test cut (cal test cut purged), so that part is sound. The 0.7705 number itself is INVALID for both signal baselines.');
