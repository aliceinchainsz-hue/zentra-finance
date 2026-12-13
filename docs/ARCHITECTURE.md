# Architecture

Zentra Finance is a single-process, single-machine Node.js 24 application with **zero npm dependencies**.

```mermaid
flowchart LR
  Browser["Browser UI<br/>public/ (plain ES modules)"] -- "same-origin HTTP<br/>cookie + CSRF + Idempotency-Key" --> Server
  subgraph Node["Node.js 24 process (127.0.0.1 only)"]
    Server["src/server.mjs<br/>routes, Host check, sessions"] --> Service["src/core/service.mjs<br/>FinanceService: roles, commands, reads"]
    Service --> Domain["domain modules<br/>orders, inventory, refunds,<br/>reconciliation, cashflow, csv, interop"]
    Service --> Guards["integrity guards<br/>money.mjs (BigInt), audit hash chain,<br/>idempotency, capacity budget"]
    Service --> Schema["schema.mjs<br/>DDL + registered migrations"]
  end
  Schema --> DB[("SQLite file<br/>node:sqlite")]
  Scripts["scripts/<br/>launch, setup, demo,<br/>backup, restore"] --> Service
  DB -. "verified copy" .-> Backups[("backups/")]
```

## Write path

```mermaid
sequenceDiagram
  participant UI
  participant S as server.mjs
  participant F as FinanceService
  participant DB as SQLite
  UI->>S: POST /api/companies/:id/... (Idempotency-Key)
  S->>F: command(user, company, action, input, key)
  F->>DB: BEGIN IMMEDIATE
  F->>F: authorize + idempotency lookup
  F->>DB: journal + document rows, audit (hash chain), outbox, receipt
  F->>F: capacity budget (same envelope as backup verification)
  alt within budget and proofs valid
    F->>DB: COMMIT
  else overflow / integrity failure
    F->>DB: ROLLBACK (nothing persisted)
  end
  F-->>UI: receipt (replayed verbatim for the same key)
```

## Invariants

- Money: exact scaled `BigInt`; inputs and outputs are decimal strings.
- Posted records are append-only; corrections are reasoned reversals.
- Every command is idempotent per (tenant, company, user, action, key) and audited in a SHA-256 chain.
- Every write re-checks the full-profile capacity budget, so a profile can always be backed up and verified.
- The schema is verified against the registered DDL catalog; migrations are hash-registered.

More detail: [docs/github/ARCHITECTURE_AND_API.md](github/ARCHITECTURE_AND_API.md), [docs/CONTRACT.md](contracts/CONTRACT.md),
[docs/INTEROP_FORMAT.md](INTEROP_FORMAT.md).


## Schema forward compatibility (v9 -> v10)
- From schema v10 a profile or backup with a newer schema is refused with SCHEMA_TOO_NEW (409) and left untouched.
- The 0.14.0-rc.1 (v9) reader predates that check. Tested behaviour (test/schema-v10.test.mjs): restoring a v10
  backup is refused with "Desteklenmeyen veya eşleşmeyen yedek manifesti" and no target file is created; opening a
  v10 profile is refused with the less clear "Only a new empty database may receive the initial schema" and nothing
  is written. Do not downgrade; keep the pre-upgrade copy (backups/pre-upgrade-v9-to-v10-*.sqlite) if a rollback to
  v9 is ever needed.
- Optional real-browser check of the capacity indicator, barcode field and interop page:
  PLAYWRIGHT_CORE_PATH=<playwright-core> [PLAYWRIGHT_EXECUTABLE_PATH=<chromium>] node test/capacity-interop-browser.mjs
