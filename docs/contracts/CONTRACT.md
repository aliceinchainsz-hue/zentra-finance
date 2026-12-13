# İç modül ve API sözleşmesi v1

Paketleme notu: Bu küçük teslimde çıkarılan raw/geçmiş kanıt bağlantıları kanıt arşivi indeksine yönlendirilmiştir. Özgün belge ve kanıtlar tam eski arşivde korunur; bu düzenleme yalnız staging kopyasına uygulanmıştır.

Core sahibi `src/core/**`; HTTP sahibi root `src/server.mjs`, `src/auth.mjs`, `scripts/**`; UI sahibi `public/**`; test sahibi `test/**`. Başka sahibin dosyasına değişiklik mesajla koordine edilir.

`src/core/service.mjs` exports `FinanceService`, `DomainError`. `new FinanceService(dbPath)`, `seedDemo()`, `close()`, `authenticate(username,password)`, `getUser(id)`, `companies(user)`, `createCompany(user,input,key)`, `read(user,companyId,resource,params={})`, `command(user,companyId,action,input,key)`. `db` native DatabaseSync exposed for backup/root tests only. Error fields `status`, `code`, `message`. Return JSON safe object; amounts decimal strings, IDs strings, no BigInt in JSON.

Demo accounts: `admin@demo.local`, `accountant@demo.local`, `viewer@demo.local`, `outsider@demo.local`; password `[yalnız test örneği; değer kaldırıldı]`. First three tenant demo; outsider separate tenant. First admin company ID `demo-company`, second `demo-company-2`, outsider `other-company`. Demo cash accounts and parties seeded; no real data. Users return `id,username,name,role,tenantId,companyIds`.

Reads and corresponding HTTP:

- GET `/api/companies` => array `{id,name,currency}`.
- POST `/api/companies` => `{name}`.
- GET `/api/companies/:c/overview` => summary object `{currency,asOf,ruleVersion,receivables,payables,cashBalance,netSales,expenses,trialBalanceDifference,...}` decimal strings; optional sources.
- GET `.../parties` => array `{id,code,name,kind}` where kind customer/supplier/both.
- GET `.../cash-accounts` => array `{id,name,kind,balance}` where kind cash/bank.
- GET `.../documents` => array `{id,number,kind,partyId,partyName,date,dueDate,net,tax,total,outstanding,status,journalId}` kind sale/purchase; status posted/reversed.
- GET `.../documents/:id` read resource `document`, params `{id}` => document + `lines` and `journal`.
- GET `.../payments` => array `{id,number,kind,documentId,cashAccountId,date,amount,status,journalId}`.
- GET `.../journals` => array `{id,number,date,sourceType,sourceId,reversalOf,...}`.
- GET `.../journals/:id` read `journal` => header + `lines` `{accountCode,accountName,debit,credit,partyId,cashAccountId}`.
- GET `.../trial-balance` => `{rows:[{accountCode,accountName,debit,credit,balance}],totalDebit,totalCredit,difference,currency,asOf,ruleVersion}`.
- GET `.../party-ledger?partyId=...` => `{rows:[{date,sourceType,sourceId,journalId,description,debit,credit,balance}],balance,currency,...}`.
- GET `.../cash-ledger?cashAccountId=...` analogous.
- GET `.../audit` => array events; `.../integrity` => `{ok,...}`; `.../periods` => array `{id,start,end,status}`.

Commands (POST, require `Idempotency-Key`):

- `/parties` action `party.create` body `{code,name,kind}`.
- `/cash-accounts` action `cash-account.create` body `{name,kind}`.
- `/documents` action `document.post` body `{kind,number,partyId,date,dueDate,lines:[{description,quantity,unitPrice,taxRate}]}`; all decimal inputs strings.
- `/payments` action `payment.post` body `{documentId,cashAccountId,date,amount,number}`. Direction derived document.kind; same currency, <=outstanding.
- `/documents/:id/reverse` action `document.reverse` body `{id,date,reason}`.
- `/payments/:id/reverse` action `payment.reverse` body `{id,date,reason}`.
- `/transfers` action `transfer.post` body `{fromCashAccountId,toCashAccountId,date,amount,reference}`.
- `/periods/:id/close` action `period.close` body `{id}` admin only.

Each command returns created resource or `{id,status,journalId,...}`. Reversal responses preserve `journalId` as the original journal and return `reversalJournalId` for the new linked reversal journal. Reports expose `generatedAt` separately from optional financial date `asOf`, with explicit company/currency/rule scope and source references.

Financial reads accept `?asOf=YYYY-MM-DD`, including source details and their linked journals/settlements. A source whose financial date is later than the cutoff returns `404 OUTSIDE_DATE_SCOPE`. Historical `status` is computed at the cutoff; `currentStatus` remains distinct. A reversal later than the cutoff is excluded from historical status, metadata and linked reversal journal. Document settlements are filtered by financial date before historical status mapping. `generatedAt` is response metadata; persisted journal headers/lines stay immutable.

Full installation backup is local operator CLI only: `createBackup(service,{directory})` and `restoreBackup({backupPath,manifestPath,targetPath})` from scripts/storage.mjs. Company-session POST `/api/companies/:c/backups` rejects403 OPERATOR_REQUIRED; backup downloads not exposed. GET `/api/session`, POST `/api/login` `{username,password}` return `{user,csrfToken}`; POST `/api/logout`. Cookie `finance_session`; mutations require X-CSRF-Token, login requires matching Origin. Unknown API resources =>404. UI uses decimal strings directly, never calculates accounting totals using Number.

Schema version1 is unchanged. `verifySchema(db)` returns `{ok,schemaVersion,expectedVersion,objectCount,errors}`; `assertSchema(db)` rejects `SCHEMA_INVALID` with status409. All table/index/trigger definitions, including temporary schema objects, are verified against the same trusted DDL. Missing, changed or extra objects are rejected without repair. Existing database startup validates before write-capable PRAGMAs; operator CLI preflight uses a read-only connection. `verifyAll()` includes `schema`; company integrity exposes only its generic schema failure. Read and company-list authorization runs inside the same read transaction snapshot.

UI responses are bound to the issuing session generation/user and company/date/view. Logout clears loaded financial data and details immediately; previous-session responses cannot repaint or expire a fresh session. Unresolved command metadata survives logout within the same tab and is scoped by user/company/action/payload SHA256. Different payload records coexist. Only the corresponding key is removed after a validated receipt in the issuing view; form bodies are not persisted in sessionStorage.
