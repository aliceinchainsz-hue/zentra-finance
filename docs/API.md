# HTTP API reference

Zentra Finance serves a local JSON API on 127.0.0.1 (see [SECURITY.md](../SECURITY.md)). The route table in
src/server.mjs is authoritative; this page is a reviewer-friendly index. Field-level contracts live in
[docs/contracts](contracts/).

## Conventions
- Sessions: POST /api/login returns a session cookie and a csrfToken. Every non-GET request needs the
  X-CSRF-Token header, a same-origin Origin header and an Idempotency-Key (1-128 of A-Z a-z 0-9 : . _ -).
- Money is an exact decimal string with two decimals ("1250.00"); never a floating-point number.
- Dates are YYYY-MM-DD. asOf limits a report to financial dates up to and including that day.
- Errors: {"error":{"code":"VALIDATION","message":"...","requestId":"..."}} with a 4xx/5xx status.
- Reports carry snapshotId, the SHA-256 of the canonical report without generatedAt.

## Session and accounts
| Method | Path | Purpose |
|---|---|---|
| GET | /health | Liveness and version |
| POST | /api/login, /api/logout | Start / end a session |
| GET | /api/session | Current user and CSRF token |
| GET | /api/account, /api/access | Own account; user roster (admin) |
| POST | /api/account/password, /api/account/sessions | Change own password; revoke own sessions |
| POST | /api/access/users[/:id[/membership, password or sessions]] | User administration (admin) |
| GET, POST | /api/companies | List / create companies |

## Company resources (/api/companies/:companyId/...)
| Method | Resource | Purpose |
|---|---|---|
| GET | overview, trial-balance, journals[/:id], audit, integrity | Dashboard, trial balance, journals, audit chain, integrity check |
| GET | party-ledger?partyId=, cash-ledger?cashAccountId=, stock-ledger?productId= | Ledgers; trial-balance and ledgers also have /export.csv |
| GET | parties, cash-accounts, products, documents[/:id], payments[/:id], transfers[/:id] | Master data and posted records |
| GET | stock-movements[/:id], inventory-overview, orders[/:id], order-availability, refunds[/:id] | Stock, orders and refunds |
| GET | settlement-list?asOf=&referenceDate= | Open receivables/payables per source document |
| GET | **aging?asOf=&referenceDate=** | Receivables/payables aging per party: not due, 1-30, 31-60, 61-90, 90+ days |
| GET | cash-flow?asOf=&referenceDate=&horizonEnd=, cash-comparison | Due-date cash plan; plan vs actual |
| GET | **vat-summary?from=&asOf=** (both optional) | Output VAT (391) vs input VAT (191) by month, source type and journal |
| GET | periods, period-activity, reconciliations[/:id], correction-requests[/:id] | Periods, reconciliation, review requests |
| GET | capacity, interop/export | Profile capacity; Zentra interop bundle |
| POST | parties, cash-accounts, products, documents, payments, transfers | Create / post records |
| POST | stock-receipts, stock-deliveries, stock-returns, supplier-returns, refunds | Stock and refund postings |
| POST | orders, orders/:id/reserve, release, fulfill, cancel | Order lifecycle |
| POST | documents, payments, stock-movements, refunds, order-events: /:id/reverse | Reasoned reversal |
| POST | periods, periods/:id/close, periods/:id/review-close, reconciliations, reconciliations/:id/confirm or void | Period closing and reconciliation |
| POST | interop/preview, interop/apply | Interop import |

### Aging
GET /api/companies/:id/aging?asOf=2026-10-31&referenceDate=2026-11-15 (YYYY-MM-DD, referenceDate >= asOf,
defaults to asOf). Built from the same rows as settlement-list (settlementSnapshotId links them): only
open documents are aged, overdue days are counted at referenceDate, credit balances are reported as
customerCredits / supplierCredits. receivables.totals.total always equals settlement-list totals.receivables.
Rule: AGING-DUE-BUCKETS-v1. The payments page (Vadeli işlem takibi) shows the same tables.

### VAT summary
GET /api/companies/:id/vat-summary?from=2026-10-01&asOf=2026-10-31. Reads posted journal lines on 391
(output VAT, credit - debit) and 191 (input VAT, debit - credit), so document reversals and commercial
returns count in the month of their own journal. netVat = outputVat - inputVat; position is payable,
carry-forward or zero. Rule: VAT-JOURNAL-191-391-v1. The Reports page has a "KDV özeti" tab.
This is a bookkeeping aid, not a tax filing.
