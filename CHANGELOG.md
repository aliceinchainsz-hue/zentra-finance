# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.15.2] - 2026-12-22

### Added
- Display the shared Zentra mark in the workspace and browser tab.
- Add a graphical first-account form for a new private Windows profile. Existing profiles and terminal setup are unchanged.

### Fixed
- Reopen only the verified, same-profile local Finance process on a repeated Windows shortcut click; refuse unrelated listeners.

### Release status
- Source candidate; no tag or downloadable release has been published for this version.

## [0.15.1] - 2026-12-22
### Added
- Reproducible authenticated browser evidence for the visual presentation and a verified backup/restore.
### Changed
- Adopt Zentra Hub glass surfaces, the shared abstract backdrop, finer visual density,
  the shared sliding navigation selector, and a reduced-motion treatment. Preserve Finance
  screens, routes, copy, data, and application behavior.
- Update README previews using synthetic data from authenticated browser runs.
### Security
- Pin GitHub CI actions to full commits, configure Dependabot for npm and GitHub Actions,
  and refresh the security and release checklist documentation.
- No schema migration, runtime dependency or network policy change.


## [0.15.0] - 2026-12-14
### Added
- Receivables/payables aging (target 0.15.0): GET /api/companies/:id/aging?asOf=&referenceDate= groups open
  documents per party into not due, 1-30, 31-60, 61-90 and 90+ days overdue (rule AGING-DUE-BUCKETS-v1). It is a
  pure projection of the settlement list (shared module public/aging.mjs; settlementSnapshotId links both) and
  its totals must equal the list totals. The payments tracking tab shows the same tables without an extra request.
- Monthly VAT summary: GET /api/companies/:id/vat-summary?[from=]&[asOf=] reads posted journal lines on 391/191
  (output vs input VAT) by month, source type and journal; reversals and commercial returns count in their own
  month. New "KDV özeti" tab on the Reports page. Strict parameter validation (unknown/duplicate -> 400).
- docs/API.md: HTTP API reference (conventions, every route, aging and VAT details).
- CSV export for aging and VAT summary: GET .../aging/export.csv and .../vat-summary/export.csv (profile FA-CSV-1,
  BOM, quoted cells, decimal comma, TAB guard against formula injection). The required snapshot parameter binds
  the file to the report on screen (409 REPORT_CHANGED when sources changed); the browser checks size and SHA-256.
  Download buttons on the payments tracking tab and the KDV özeti tab.
- VAT summary by tax rate (rule VAT-RATE-SOURCE-LINES-v1): rates[] in the report and per source, from the existing
  invoice-line and returned-stock-line data (no schema change). Only exact matches are attributed; the rest is
  listed as unattributed, so rate rows always add up to the totals. KDV özeti tab shows a rate table.
### Fixed
- README stated schema 9; the current schema is 10. docs/github/ARCHITECTURE_AND_API.md stated schema 8.
### Changed
- Browser scripts run on plain playwright-core: local expect/poll helper (test/support/browser-expect.mjs, browser-runtime.mjs),
  artifacts in a temporary folder under os.tmpdir() (removed after a successful run) instead of fixed test/artifacts folders.
  CI browser job now runs 22 of the 28 non-soak scripts (30 runs with matrix groups); 6 legacy scripts are listed with reasons in
  scripts/test-browser.mjs.
### Fixed
- Capacity bar no longer uses an inline style attribute (blocked by the CSP style-src-attr rule); width is set through CSSOM.
- Browser process observer tolerates processes that exit while /proc is read (ESRCH).
### Removed
- Unused historical browser runner copies under test/artifacts (32 files, about 0.58 MB); no test referenced them.

### Fixed (CI and robustness, since 0.14.0)
- CI: stale cached SQLite statements on Node 24.15, cleanup order of temporary profiles on Windows, and the
  browser sandbox setting for the acceptance run.
- Privacy scan: also flags legacy prefixed identifiers.

## [0.14.0] - 2026-12-14
First stable 0.14 release; includes everything from 0.14.0-rc.1 and 0.14.0-rc.2 below.
### Added
- Opt-in password-protected backups: npm run backup -- --encrypt [--password-stdin], format
  zentra-finance-encrypted-backup-v1 (AES-256-GCM, scrypt, header authenticated); clear errors for a wrong password
  (BACKUP_PASSWORD_INVALID), a tampered file (BACKUP_TAMPERED) and a malformed file; plain backups are unchanged.
  See docs/BACKUP_ENCRYPTION.md.
- npm run test:browser and a separate CI browser job (Ubuntu, Node 24.15.0, Chromium via playwright-core).
- README screenshot from the synthetic demo (docs/assets, tools/readme-screenshot.mjs) and a one-command start.
- Privacy gate skips the project's own public repository reference (github.com/<owner>/zentra-finance, .git, sub paths,
  users.noreply.github.com) for any owner; no publish-time environment variable is needed.
### Changed
- Inventory cross-test bundle regenerated with the current Inventory exporter (GS1 check digit); the broken check digit
  is now a synthetic case.
- playwright-core is a devDependency (exact version); runtime dependencies stay zero (scripts/check.mjs).

## [0.14.0-rc.2] - 2026-12-13
### Added
- Schema v10: optional product barcode (GTIN-8/12/13/14 with GS1 check digit), unique per company, set at creation
  (products stay immutable); "Barkod (isteğe bağlı)" field in the product form; barcode listed by the products API.
- Automatic v9 -> v10 upgrade: a verified pre-upgrade copy (backups/pre-upgrade-v9-to-v10-*.sqlite, VACUUM INTO,
  integrity_check) is written first, then all steps run in one transaction; any failure rolls back to the intact v9 file.
- SCHEMA_TOO_NEW (409): profiles and backups from a newer schema are refused with an understandable message and the
  file is left untouched (forward-compatibility check from v10 on).
- Interop import matches barcode first, then code, then name; a barcode that belongs to another product or a code
  whose product carries a different barcode stops the import (INTEROP_BARCODE_CONFLICT, preview action "conflict",
  summary.productsConflict). Bundle barcodes must pass the GS1 check digit.
- Tests: schema-v10 (upgrade, rollback, v9 backup restore, v9 reader against v10, Inventory barcode bundle cross-test),
  capacity endpoint HTTP test and indicator render test, optional real-browser run test/capacity-interop-browser.mjs.
### Changed
- Migration chains in tests come from test/support/schema-version.mjs (MIGRATION_CHAIN/PAIRS/VERSIONS).
- Rebuild-write p95 unchanged on purpose (see docs/PERFORMANCE.md).
- Profile capacity is configurable with ZENTRA_CAPACITY_MIB (16-128 MiB, default 16 MiB, measured with npm run bench:verify); rows scale proportionally.
- Capacity fast path: provable tighter bound, capacity.counter-mismatch audit event, on by default (ZENTRA_CAPACITY_FAST_PATH=0 disables).
- Capacity indicator in the sidebar and GET /api/companies/:id/capacity (warning and guidance from 80 %).
- Tests pin the current schema version in one place (test/support/schema-version.mjs).
- FINANCIAL_CAPACITY_EXCEEDED message now tells the user what to do (backup, export, new profile for a new fiscal year).

### Added
- Privacy gate npm run privacy (scripts/privacy-scan.mjs): developer work-folder paths, personal home folders,
  Turkish mobile numbers, personal e-mail domains, hard-coded seller/brand ids and hashed legacy names; allowlist
  in scripts/privacy-allowlist.json; runs in CI.
- Interop v1 optional fields products[].barcode and salesDocuments[].partyName (backward compatible); optional
  barcode column in products.csv; import matching code > barcode > name.
- Import options createMissingParties (explicit consent) and requireStock; preview reports stock shortfalls.
- Main menu link to the import/export screen.
- Money lint also refuses Math.round and toFixed.

### Changed
- CI: windows.yml merged into ci.yml (Ubuntu + Windows, Node 24.15.0 and 24).

### Removed
- Internal development process notes (dated delivery/research documents) and developer paths from docs and test artifacts.

## [0.14.0-rc.1] - 2026-12-13

### Added
- Interop import: dry-run preview (create / match / skip / reject per product and document) and apply confirmed
  by the preview digest; every write goes through idempotent product.create / document.post commands with keys
  derived from the bundle digest. Product matching: code > barcode > name, ambiguous names stop the import.
- HTTP: GET /api/companies/:id/interop/export, POST .../interop/preview, POST .../interop/apply (session, CSRF,
  roles as for other commands); standalone screen /interop.html.
- Automated tests for npm run demo, npm run setup without a terminal, interop import (service + HTTP) and release notes.
- Money lint in npm run check: Number()/parseFloat()/parseInt() on money-named values is refused (allow comment required).
- scripts/release-notes.mjs, scripts/bench-scale.mjs (npm run bench:scale), docs/PERFORMANCE.md, docs/PUBLISHING.md, docs/README.md.

### Changed
- CI runs check, the full test suite and the startup smoke test on Ubuntu and Windows (Windows includes the CMD launcher tests).
- Startup smoke test now prepares a single-user profile and checks the temp path portably.
- Documentation: dated notes moved to docs/history/, domain contracts to docs/contracts/; README trimmed.
- Proof work budget prepares each statement once per measurement.

### Known limitations
- Each write re-measures the whole profile (about 0.27 ms per existing document); the 16 MiB verification
  envelope limits a profile to roughly 4 500 simple sale documents. See docs/PERFORMANCE.md.

## [0.13.2-dev] - 2026-12-13

_Round 1 open-source hardening, released as part of 0.14.0-rc.1._

### Added
- `npm run demo`: starts the app on a throw-away synthetic profile in the OS temp folder (port 4327).
- `npm run setup` alias for `setup:first-admin`; `npm run lint` alias for `check`.
- Interop format v1 (`zentra-interop`) for products and sales documents: `docs/INTEROP_FORMAT.md`,
  `src/core/interop.mjs`, example and tests.
- Community files: issue/PR templates, Code of Conduct, this changelog, `docs/ARCHITECTURE.md`.
- `npm run check` now also covers `tools/`, validates JSON files and enforces zero runtime dependencies; CI runs it.

### Changed
- Write latency (FIN-002): prepared-statement cache, single-encode sort keys and reuse of the serialized
  verification envelope; capacity checks are unchanged. Roughly 2x faster per write on the benchmark.
- First-start message for an empty profile now explains `npm run setup` and `npm run demo`.

### Removed
- Stale 0.12.3/0.12.4 `transfer/` hand-over manifests and `tools/verify-transfer.mjs`
  (see `docs/history/TRANSFER_MANIFESTS.md`).

## [0.13.1-rc.1] - 2026-11-17

### Added
- Document evidence (schema 8 -> 9): invoice UUID and original PDF stored as audited SHA-256 evidence and
  included in backups.
- Capacity guard: every new financial command is checked against the backup verification budget;
  overflow rolls back everything (`413 FINANCIAL_CAPACITY_EXCEEDED` / `DOCUMENT_EVIDENCE_CAPACITY_EXCEEDED`).
- Dedicated interactive `first-admin` CLI; open-source files (MIT license, README, CONTRIBUTING, SECURITY, CI).

### Changed
- Single-user operation: no demo accounts at normal startup; profiles with several active accounts are refused.
- Backups are written next to the data file; restore refuses targets with leftover WAL/SHM/journal files.
- UI: draft protection, late-response ownership for dialogs, locked fields during submission, CSV abort fixes.
- Source snapshot contract test updated to the two-stage capacity check (production code unchanged).

### Fixed
- Windows first-admin ACL check no longer depends on the `Get-Acl` module.

## [0.12.3] - 2026-10-05

- Last private release before open-sourcing. Historical notes: `docs/README_HISTORY_TR.md`.

[Unreleased]: https://github.com/aliceinchainsz-hue/zentra-finance/compare/v0.14.0...HEAD
[0.14.0]: https://github.com/aliceinchainsz-hue/zentra-finance/compare/v0.14.0-rc.2...v0.14.0
[0.14.0-rc.2]: https://github.com/aliceinchainsz-hue/zentra-finance/compare/v0.14.0-rc.1...v0.14.0-rc.2
[0.14.0-rc.1]: https://github.com/aliceinchainsz-hue/zentra-finance/compare/v0.13.1-rc.1...v0.14.0-rc.1
[0.13.1-rc.1]: https://github.com/aliceinchainsz-hue/zentra-finance/releases/tag/v0.13.1-rc.1
