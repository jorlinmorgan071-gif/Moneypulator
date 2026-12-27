/**
 * MONEYPULATOR M5.2 — backup & restoration for runtime data (§2/§7).
 *
 * Covers: forward observations, portfolio account files (+ event logs) and their
 * risk-relevant state (breaker/pause/dailyLoss travel INSIDE the account JSON — nothing
 * extra to capture). Hash manifest (sha256) makes every backup independently verifiable
 * and every restoration checkable against the bytes that were backed up.
 *
 * Modes:
 *   create  <destDir>            -> copy runtime files + write manifest.json (sha256 per file)
 *   verify  <backupDir>          -> re-hash the backup and compare to its manifest (no writes)
 *   verify  <backupDir> --vs-runtime -> ALSO compare against current runtime (detect drift)
 *   restore <backupDir> <targetDir>  -> restore INTO A SEPARATE TARGET DIR (never in place);
 *                                        the original runtime data is not modified at all.
 *
 * Restoration is deliberately copy-out-into-a-fresh-directory: the "verify restoration
 * without modifying the original data" requirement. To actually resume operations from
 * a restored copy, point M5_DATA_DIR/M5_PORTFOLIOS_DIR at it — an explicit operator action.
 *
 * Usage: node scripts/backup-restore.js create|verify|restore ...
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const RUNTIME = {
  observations: () => process.env.M5_DATA_DIR || path.join(ROOT, 'data'),
  portfolios: () => process.env.M5_PORTFOLIOS_DIR || path.join(ROOT, 'data', 'portfolios'),
};
const ID = new Date().toISOString().replace(/[:.]/g, '-');

function sha256(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }

function listFiles(dir, base) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return listFiles(p, base);
    return [{ rel: path.relative(base, p), abs: p }];
  });
}

function collectSources() {
  const obsDir = RUNTIME.observations();
  const pfDir = RUNTIME.portfolios();
  const files = [];
  const obs = path.join(obsDir, 'forward-observations.jsonl');
  if (fs.existsSync(obs)) files.push({ rel: 'forward-observations.jsonl', abs: obs });
  for (const f of listFiles(pfDir, pfDir)) files.push({ rel: path.join('portfolios', f.rel), abs: f.abs });
  return files;
}

function cmdCreate(destDir) {
  const files = collectSources();
  if (!files.length) { console.error('NO runtime files found to back up — aborting rather than writing an empty manifest'); process.exit(1); }
  fs.mkdirSync(destDir, { recursive: true });
  const manifest = { createdAt: new Date().toISOString(), mode: 'M5.2 backup', files: [] };
  for (const f of files) {
    const dest = path.join(destDir, f.rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(f.abs, dest);   // copy, never move: originals untouched
    manifest.files.push({ rel: f.rel, sha256: sha256(dest), bytes: fs.statSync(dest).size, sourceSha256: sha256(f.abs) });
  }
  fs.writeFileSync(path.join(destDir, 'manifest.json'), JSON.stringify(manifest, null, 1));
  const okSame = manifest.files.every(f => f.sha256 === f.sourceSha256);
  console.log(`backup created: ${destDir} — ${manifest.files.length} files; copy integrity ${okSame ? 'VERIFIED (copy hashes == source hashes)' : 'MISMATCH'}`);
  return okSame ? 0 : 1;
}

function loadManifest(backupDir) {
  const m = JSON.parse(fs.readFileSync(path.join(backupDir, 'manifest.json'), 'utf8'));
  if (!Array.isArray(m.files) || !m.files.length) throw new Error('manifest lists no files');
  return m;
}

function cmdVerify(backupDir, vsRuntime) {
  const m = loadManifest(backupDir);
  let bad = 0;
  for (const f of m.files) {
    const p = path.join(backupDir, f.rel);
    if (!fs.existsSync(p)) { console.log(`MISSING in backup: ${f.rel}`); bad++; continue; }
    const h = sha256(p);
    if (h !== f.sha256) { console.log(`HASH MISMATCH (backup corrupted?): ${f.rel}`); bad++; }
  }
  let drift = 0;
  if (vsRuntime) {
    for (const f of m.files) {
      const src = f.rel === 'forward-observations.jsonl'
        ? path.join(RUNTIME.observations(), f.rel)
        : path.join(RUNTIME.portfolios(), f.rel.replace(/^portfolios[\\/]/, ''));
      if (!fs.existsSync(src)) { console.log(`runtime file no longer exists: ${f.rel}`); drift++; continue; }
      if (sha256(src) !== f.sha256) { console.log(`RUNTIME DRIFT since backup (expected — runtime is live): ${f.rel}`); drift++; }
    }
  }
  console.log(`verify: ${m.files.length} files checked, ${bad} corrupt/missing; ${vsRuntime ? drift + ' runtime drift (informational)' : 'runtime not compared'}`);
  return bad === 0 ? 0 : 1;
}

function cmdRestore(backupDir, targetDir) {
  if (fs.existsSync(targetDir) && fs.readdirSync(targetDir).length) {
    console.error(`restore target ${targetDir} is not empty — refusing to overwrite anything`);
    return 1;
  }
  const m = loadManifest(backupDir);
  let bad = 0;
  for (const f of m.files) {
    const src = path.join(backupDir, f.rel);
    const h = sha256(src);
    if (h !== f.sha256) { console.log(`BACKUP FILE CORRUPT — skipping ${f.rel}`); bad++; continue; }
    const dest = path.join(targetDir, f.rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
  // post-restore verification: re-hash everything in the target
  let restored = 0;
  for (const f of m.files) {
    const dest = path.join(targetDir, f.rel);
    if (fs.existsSync(dest) && sha256(dest) === f.sha256) restored++;
  }
  console.log(`restore: ${restored}/${m.files.length} files restored into ${targetDir} (original runtime data NOT modified); ${bad} corrupt backup files skipped`);
  return (restored === m.files.length && bad === 0) ? 0 : 1;
}

const [mode, a, b] = process.argv.slice(2);
if (mode === 'create' && a) process.exit(cmdCreate(a));
if (mode === 'verify' && a) process.exit(cmdVerify(a, b === '--vs-runtime'));
if (mode === 'restore' && a && b) process.exit(cmdRestore(a, b));
console.error('usage: node scripts/backup-restore.js create <destDir> | verify <backupDir> [--vs-runtime] | restore <backupDir> <emptyTargetDir>');
process.exit(2);
