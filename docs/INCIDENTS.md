# MONEYPULATOR — Runtime-Data Incident Record

Append-only record of incidents affecting runtime (git-ignored) data. Git-ignored data is
NOT disposable data; every incident is documented with cause, blast radius, recovery
attempt, and the safeguard that prevents recurrence.

---

## INCIDENT 001 — Accidental deletion of live forward observations

- **Date:** 2026-12-24 21:22 UTC (records created) / 2026-12-26 ~13:05 UTC (deletion occurred, during M5.1 development)
- **What was deleted:**
  1. `data/forward-observations.jsonl` — the **4 real live forward observations** recorded on 2026-12-24 21:22 UTC against live EURUSD quotes (m2-engine WAIT, momentum BUY, ma-cross BUY, majority BUY, reference 1.0708, horizons expiring 2026-12-25 ~05:22 UTC, provider yahoo-chart-v8).
  2. All M5-era portfolio state files in `data/portfolios/` (demo accounts created during M5 testing; no live-money content, but historical simulated-trade evidence).
  3. One test pause-event line for the `manual-demo` account event log (a UI pause test).
- **Exact deleting commands** (from the M5.1 development session):
  - `rm -f data/forward-observations.jsonl` — issued before re-recording observations during post-fix verification, with the intent of clearing fixture pollution from the demo script run (the demo script appends 4 deterministic fixture rows to the same file).
  - `rm -rf data/portfolios` — issued to reset demo accounts before re-running the M5 demo lifecycle. It also removed all prior portfolio files.
- **Why tests had access to real runtime data:**
  - The demo script and the audit/test tooling of that era read and wrote the production runtime paths (`data/portfolios`, `data/forward-observations.jsonl`) directly; there was no configurable data directory and no isolation barrier. Tests "owned" the same namespace as runtime records.
- **Blast radius (verified 2026-12-26 13:4x UTC):**
  - Lost and unrecoverable: the 4 live observation rows (no verifiable export exists for them; see below).
  - Lost: M5-era demo portfolio files and their event logs (simulated-only, reproducible from the deterministic demo, no unique evidence).
  - Intact: `data/ledger.jsonl` — all 12 M2 proposal/outcome rows (2026-12-24) verified present.
  - Surviving in a verifiable export: the **4 deterministic fixture rows** from the same session are preserved byte-for-byte in the git-committed `exports/m5-demo-records.json` at commit `01111fd` (capturedAt 2026-12-24T21:21:59.912Z).
- **Authenticity analysis of surviving records:**
  - The committed export rows (ids `M5-20261224212159-*`, reference 1.0800, horizon 2026-12-20T18:00Z, no provider field) are provably the deterministic FIXTURE rows recorded by the demo script — the demo creates fixture observations with t0 = 2026-12-20 and reference exactly 1.08. The LIVE rows (reference 1.0708, provider `yahoo-chart-v8`, quote time 2026-12-24 21:2x) appear in no export, backup or commit.
  - Conclusion: the live rows cannot be verified as authentic anywhere; they are NOT restored, NOT recreated from memory, and are permanently **excluded from validated forward-performance statistics**. The M5 report's claim of "4 real forward observations recorded live" remains accurate as history but that evidence base is lost.
- **Remedy taken:**
  - 4 fresh live observations recorded 2026-12-26 13:42 UTC (see report §5 for their actual stored values) so the append-only ledger continues from real data. No backfilling of the lost rows.
- **Safeguards implemented (M5.2):**
  1. `M5_PORTFOLIOS_DIR` / `M5_DATA_DIR` / `M5_FORWARD_FILE` environment configuration for portfolio and observation storage; tests and demos run in isolated temporary directories (`fs.mkdtempSync`).
  2. `scripts/run-m5-demo.js` defaults to an isolated temp directory (pass `--use-runtime` for a deliberate write to the real runtime paths).
  3. No test or script contains a delete/reset of the runtime data directory anymore; destructive cleanup is restricted to explicitly created test directories (enforced by the runtime-isolation test, which proves the complete test matrix leaves a protected runtime fixture byte-identical).
  4. `scripts/backup-restore.js` — hash-manifest backup, verification (including vs-runtime drift) and out-of-place restoration; the original data is never modified by backup/restore.
  5. Corrupt account files are quarantined and the account is trading-BLOCKED (not silently re-initialized as a fresh tradable $10,000 account).

---

*Append future incidents below; never rewrite history above.*
