# Zentra interop format v1 (`zentra-interop`)

A small, versioned, documented exchange format for **products** and **posted sales documents**, so
that Zentra Finance can exchange data with other local tools (for example *Zentra Inventory*) without
sharing a database or code. Coupling is only through this contract.

- Implementation: [`src/core/interop.mjs`](../src/core/interop.mjs) (pure functions, no writes)
- Example: [`docs/examples/interop-v1.json`](examples/interop-v1.json)
- Tests: [`test/interop.test.mjs`](../test/interop.test.mjs)

## Versioning

| Field | Rule |
|---|---|
| `format` | Always `"zentra-interop"`. |
| `version` | Integer. This document is version **1**. A reader MUST reject versions it does not know. |
| Compatibility | Adding a field or changing a meaning requires a new `version`. Unknown fields are rejected in v1 (strict), so a producer must not add private fields. |

## JSON bundle

```json
{
  "format": "zentra-interop",
  "version": 1,
  "generatedAt": "2026-12-01T09:00:00.000Z",
  "source": "zentra-finance",
  "products": [ { "code": "PRD-001", "name": "Ürün A", "unit": "adet" } ],
  "salesDocuments": [ {
    "number": "SAT-0001", "date": "2026-12-01", "partyCode": "C001", "currency": "TRY",
    "lines": [ { "lineNo": 1, "productCode": "PRD-001", "description": "Ürün A",
                 "quantity": "2.000", "unitPrice": "150.0000", "taxRate": "20.00",
                 "net": "300.00", "tax": "60.00", "total": "360.00" } ],
    "net": "300.00", "tax": "60.00", "total": "360.00" } ]
}
```

`generatedAt` and `source` are optional; everything else is required.

### Field rules

| Field | Type / rule |
|---|---|
| `code`, `number`, `partyCode`, `productCode` | 1-64 chars, `[A-Za-z0-9][A-Za-z0-9._-/]*`. Product codes and document numbers are unique within a bundle. |
| `name`, `description`, `unit` | Trimmed text, no control characters, must not start with `=`, `+` or `@` (spreadsheet formula injection guard). |
| `date` | Real calendar date `YYYY-MM-DD`. |
| `currency` | `"TRY"` only in v1. |
| `quantity` | Decimal **string**, > 0, max 3 decimals (normalized to 3). |
| `unitPrice` | Decimal string, >= 0, max 4 decimals (normalized to 4). |
| `taxRate` | Decimal string percentage 0-100, max 2 decimals. |
| `net`, `tax`, `total` | Decimal strings with max 2 decimals. Per line `total = net + tax` exactly; per document each of `net`/`tax`/`total` is the exact sum of its lines; document `total` > 0. |
| `lineNo` | 1-based and consecutive. |
| `productCode` on a line | Optional; if present it must exist in `products`. Lines without it are service lines. |
| Limits | <= 10 000 products, <= 10 000 documents, <= 200 lines per document. |

Money is never a JSON number. Readers must use exact decimal arithmetic (Zentra uses scaled `BigInt`).
The producer is responsible for rounding; the reader only verifies exact sums, it never re-rounds.

## CSV form

Two UTF-8 files (optional BOM), RFC 4180 quoting, comma separator, CRLF, header row required and exact.

**products.csv** — `code,name,unit`

**sales.csv** — one row per line:
`documentNumber,date,partyCode,currency,lineNo,productCode,description,quantity,unitPrice,taxRate,net,tax,total`

Rows of one document must repeat the same `date`, `partyCode`, `currency`. Document totals are computed
as the exact sum of line amounts, then the whole bundle is validated with the JSON rules above.

## API (Finance side)

| Function | Purpose |
|---|---|
| `validateInteropBundle(bundle)` | Strict validation; returns a normalized copy or throws `INTEROP_INVALID` with a JSON path. |
| `exportInteropBundle(service, user, companyId)` | Read-only export of a company's products and **posted** sale documents (reversed ones excluded). Requires company access. |
| `productsToCsv(bundle)`, `salesToCsv(bundle)`, `bundleFromCsv({productsCsv, salesCsv})` | CSV conversion. |

## Import into Finance (dry-run, then confirm)

| Step | HTTP | Function |
|---|---|---|
| Export | GET /api/companies/:companyId/interop/export (any role with company access) | exportInteropBundle |
| Preview (writes nothing) | POST /api/companies/:companyId/interop/preview body {"bundle": ...} (admin/accountant) | previewInteropImport |
| Apply | POST /api/companies/:companyId/interop/apply body {"bundle": ..., "expectedPreviewDigest": "<previewDigest>"} | applyInteropImport |

All POSTs use the normal session cookie, X-CSRF-Token and Idempotency-Key headers; body limit 4 MiB.
The browser screen is /interop.html.

- **Products:** matched by barcode first (schema v10 stores an optional per-company unique barcode), then code (SKU),
  then by name (case/space-insensitive, Turkish locale). A name matching several products marks the preview
  **ambiguous** and apply is refused (INTEROP_AMBIGUOUS). Unmatched products are created via product.create.
- **Documents:** skip if the number already exists; reject if the party code is unknown or a supplier, or if
  the bundle amounts differ from Zentra's own exact line calculation; otherwise post via document.post.
- **Confirmation:** apply recomputes the preview and requires the same previewDigest; if data or bundle changed
  it returns 409 PREVIEW_STALE and writes nothing.
- **Idempotency:** each command key is derived from the bundle digest (interop-<digest>-p-<code> / -d-<number>),
  so retrying the same bundle never duplicates records. Each document is its own transaction; a failed document
  (e.g. insufficient stock) is reported as failed and the others continue.


## Optional fields (backward compatible additions to v1)

Bundles without these fields remain valid; readers that predate them reject them (strict v1), so producers
should only send them to Finance 0.14.0-rc.1 or newer.

| Field | Rule |
|---|---|
| products[].barcode | Optional GTIN-8/12/13/14 digit string with a valid GS1 mod-10 check digit, unique within the bundle. |
| salesDocuments[].partyName | Optional customer name (1-160 chars) used only when a missing party is created with explicit consent. |
| products.csv barcode column | Optional 4th column: header code,name,unit,barcode. |

Product matching order on import (Finance 0.14.0-rc.2, schema v10): **barcode** > **code** (SKU) > **name**.
A bundle barcode that belongs to a product with another code, or a code whose Finance product has a different
barcode, is a conflict: the preview shows action "conflict" (rule barcode/code), summary.productsConflict counts it,
and apply is refused with INTEROP_BARCODE_CONFLICT (409). Ambiguous names stop the import. New products keep the
bundle barcode. Exporters must compute the GS1 check digit; a well-formed but wrong digit is rejected (INTEROP_INVALID).

### Import options (POST body "options", bound into previewDigest)

| Option | Default | Effect |
|---|---|---|
| createMissingParties | false | Unknown partyCode creates a customer party (name = partyName or the code) instead of rejecting the document. |
| requireStock | false | Finance posts sale invoices without consuming stock (delivery is a separate movement), so a shortfall is shown as a warning in preview.stock. With true, documents with a shortfall are rejected. |

## Contract for other tools (e.g. Zentra Inventory)

1. Produce exactly this shape; do not add fields.
2. Use stable `code`/`number` values; a consumer may use them as idempotency keys.
3. Validate with the same rules before sending; a consumer rejects the whole bundle on the first error.
