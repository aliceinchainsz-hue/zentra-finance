# Write performance and capacity (FIN-002)

## Why every write is O(profile size)

After a new financial command stages its rows (journal, audit, outbox, idempotency receipt), the same
transaction re-measures the **whole profile** against the backup-verification budget
(`_cashflowVerificationBudget`): schema catalog check, physical row/byte aggregate (<= 100 000 rows,
<= 16 MiB raw), the lossless SQL envelope v2 (<= 16 MiB normalized JSON, text dictionary, exact UTF-8 and
REAL checks) and the proof work budget. This guarantees that any committed profile can still be backed up
and verified. The cost therefore grows linearly with the profile.

## Measured scaling curve (0.14.0-rc.1, `npm run bench:scale`, in-memory, shared CPU)

| Sale documents | p50 write (ms) | p95 (ms) | Registered rows | Raw bytes | Normalized envelope bytes |
|---:|---:|---:|---:|---:|---:|
| 110 | 35.0 | 38.8 | 1 072 | 482 652 | 407 740 |
| 510 | 137.4 | 141.9 | 4 672 | 2 215 852 | 1 865 209 |
| 1 010 | 277.3 | 287.9 | 9 172 | 4 382 463 | 3 689 714 |

Roughly **0.27 ms per existing document per write**, and about **3.65 KB of normalized envelope per simple
sale document**. The 16 MiB envelope limit is therefore reached at about **4 500 simple sale documents**;
beyond that every write is refused with `413 FINANCIAL_CAPACITY_EXCEEDED` (by design, nothing is
persisted). A 5 000-document profile cannot exist under the current limits, so "5 000 records" could not be
benchmarked; the curve above is extrapolated (≈1.2 s per write at 4 500 documents).

## Why the incremental counter was not shipped in this round

An incremental counter must give **exactly** the same accept/reject decision and error code as the full scan.
That is not possible safely without a schema change:

1. **Non-additive size.** The normalized envelope uses a global text dictionary (a string is pooled only if it
   occurs often enough to save bytes). Adding one row can change the encoding of rows elsewhere, so the size is
   not a sum of per-row sizes. Only an upper bound is additive.
2. **Row-content integrity checks.** The full scan rejects invalid stored UTF-8 and REAL values that cannot be
   round-tripped (`INTEGRITY_FAILED`). A counter cannot see a row tampered outside the application.
3. **No delta source without schema objects.** Counters need triggers (or a parsed SQLite session changeset).
   Triggers are schema objects; `verifySchema` compares the catalog with the hash-registered DDL, so this
   needs a registered **schema v10 migration**, its own backup/restore compatibility tests and a migration of
   existing v9 profiles. Temporary triggers are refused by design (`Unexpected temporary schema object`).

## Planned design (schema v10)

- Table `capacity_counters(table_name PRIMARY KEY, rows, raw_bytes, unpooled_envelope_bytes)` maintained by
  AFTER INSERT/UPDATE/DELETE triggers in the same transaction; registered in the v10 DDL and migration hash.
- Write path: if `rows <= 100 000`, `raw <= 16 MiB` and the **upper bound** (unpooled envelope, which is
  always >= the pooled size) is <= 16 MiB, accept without the full scan; otherwise run the exact full scan, so
  limits and error codes stay identical.
- Safety net: the full scan still runs at startup, before every backup and every N writes / T minutes; if the
  counters differ from the scan, the counters are rebuilt, the next writes use the full scan and an audit event
  `capacity.counter-mismatch` is appended.
- Property tests: random insert/reverse sequences comparing counters with the full scan after every step.

## Optimizations shipped

| Round | Change | Effect (`npm run bench:write`, p50 ms, 3 reps) |
|---|---|---|
| 1 | statement cache, single-encode dictionary sort, reuse serialized envelope, shared UTF-8 decoder, SQL normalization memo | 0 PDF 23.5/21.7/21.8 → 12.6/13.2/12.3; 1 MiB PDF 60.0/59.6/60.7 → 40.9/40.4/39.8 |
| 2 | prepare once per measurement in `measureProofWorkBudget` | 0 PDF 12.4/12.3/11.6 → 11.5/14.6/12.0; 1 MiB 37.1/39.2/38.9 → 36.8/39.0/37.6 (within noise) |

## Status after round 3 (not implemented, deliberately)

Schema v10 counters were evaluated again and **not merged, not even behind a flag**, because a flag still needs
the v10 migration in the registered catalog and every profile would be migrated:

- SCHEMA_VERSION / SUPPORTED_SCHEMA_VERSIONS are asserted by 21 test files (migration chains, backup/restore of
  frozen v1-v9 fixtures in test/artifacts, catalog hash checks).
- The counter table itself becomes part of the lossless verification envelope, so normalized byte counts that
  capacity tests assert exactly would change; each expectation must be re-derived and reviewed.
- Backup/restore must accept v9 backups into a v10 target and verify counters after restore.
- The safety-net audit event (capacity.counter-mismatch) must be appended without breaking the hash chain inside
  a failed write transaction (it has to be written in a separate transaction after rollback).

Required work for the next round, in order: (1) v10 DDL + migration hash + catalog update; (2) counter triggers
for every registered table with unpooled-envelope bytes computed in SQL; (3) write-path fast path only when
rows/raw/upper-bound are each <= 90 % of their limit, otherwise the existing full scan (identical codes);
(4) full scan at startup, before backup and every 500 writes, rebuild + audit on mismatch; (5) randomized
equality tests (counters vs full scan after every insert/reverse/import step); (6) re-derive capacity test
expectations; (7) bench:scale curve 110/510/1010/3000.

The 3 000-document point was not measured: with the current O(n) write path, building the profile alone costs
about 0.27 ms x n per write (roughly 20 minutes of CPU up to 3 000 documents on the shared box).


## Round 4: what the limit protects, and the shipped fast path (flag, default off)

**What the limit protects.** The 100 000-row / 16 MiB raw / 16 MiB normalized limits and the 16 MiB proof
work budget bound the **memory and time of the complete integrity verification** that backup verification,
`verifyAll` and the source-backed reports perform: the lossless envelope v2 is built in memory as
one JSON value, decoded again and compared byte for byte, and pooled proofs are decompressed. It is not a
backup file-size limit and not a per-period limit. The limit value is unchanged (product decision).

**Choice: option (a), incremental counting that keeps today's limit.** Option (b) (sealed period summaries,
only the open period scanned) would change what a backup verifies and needs a sealed-summary format with its
own proofs; that is a product and audit decision and was not started. Option (a) makes writes cheap but does
**not** raise the ceiling (about 4 500 simple sale documents).

**Design (src/core/capacity-fast-path.mjs).** No schema change was needed, so there is no v10 migration in
this round: an SQLite session (`db.createSession()`) records the primary keys of every row changed on the
service connection; per-row metrics (exact lossless row-vector bytes, raw bytes, proof logical bytes) are
kept in memory and only changed rows are re-read. The fast path may only **accept**:

- the inline (dictionary-free) envelope size is an upper bound of the real envelope, because a dictionary
  entry is only used when it makes the envelope smaller; rows and raw bytes are exact;
- it accepts only when rows, raw bytes, the envelope upper bound and proof logical bytes are each <= 90 % of
  their limit; otherwise the existing full scan runs, so accept/reject decisions and error codes are identical;
- it declines (full scan) when another connection committed (`PRAGMA data_version`), the schema changed
  (`PRAGMA schema_version`), a pooled proof object or proof reference changed, a row has a NULL key,
  a REAL/UTF-8 value is not exact, or schema verification fails;
- startup: the first command after start runs the full scan; then a rebuild runs after commit and every 500
  committed commands; the rebuild compares the incremental counters with a fresh full count. A mismatch
  disables the fast path for the process (fail closed, full scans only) and is reported in
  `service._capacityFast.stats.mismatches`. Backup keeps its own full verification.

Enable with `ZENTRA_CAPACITY_FAST_PATH=1` (or `new FinanceService(path, {capacityFastPath: true})`).

**Before/after (`npm run bench:scale`, in-memory, shared CPU):**

| Sale documents | before p50 / p95 ms | after p50 / p95 ms | Normalized bytes |
|---:|---:|---:|---:|
| 110 | 33.8 / 35.9 | 3.0 / 3.5 | 407 850 |
| 1 010 | 280.4 / 329.1 | 3.5 / 504.1 (rebuild write) | 3 689 369 |
| 3 010 | 859.9 / 897.8 | 952.3 / 2 303.0 (declined) | 11 118 025 |
| 10 000 | not reachable: ceiling ~4 500 | not reachable: ceiling ~4 500 | - |

Up to about 2 900 documents writes are constant (~3 ms). Beyond that the conservative dictionary-free upper
bound passes 90 % of 16 MiB and every write falls back to the full scan (slightly slower than before because
of the extra rebuild). **Remaining risk / next step:** a tighter, still provable bound (last full-scan
envelope + inline bytes of changed rows + worst-case dictionary reference growth), the audit event for a
counter mismatch (written in a separate transaction after rollback), and option (b) to make the ceiling
yearly. Until then the flag stays **off by default**.



## Round 5: measured capacity decision, tighter bound, fast path on by default

**Measurement (`npm run bench:verify`, fresh child process per profile, this shared box).**

| Normalized envelope | Documents | Rows | DB file | open | verifyAll | createBackup | restoreBackup | Peak RSS |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 15.65 MiB (16 MiB limit) | 4 431 | 39 961 | 27.8 MiB | 7.1 s | 3.4 s | 13.2 s | 9.9 s | 811 MiB |
| 31.65 MiB (32 MiB limit) | 8 946 | 80 596 | 55.5 MiB | 14.0 s | 7.1 s | 28.1 s | 21.6 s | 1 437 MiB |
| 63.63 MiB (64 MiB limit) | 17 947 | 161 605 | 110.7 MiB | 30.5 s | 15.5 s | 60.8 s | 45.8 s | 2 209 MiB |

Cost grows linearly (about 0.22 s verifyAll and 45 MiB peak RSS per MiB of envelope). **Decision:** the
target (full verification <= 3 s and peak RSS <= 768 MiB) is already slightly exceeded at 16 MiB on this
shared CPU, so no larger value qualifies. Lowering the default below 16 MiB would make existing profiles
unwritable, so **the default stays 16 MiB (100 000 rows)**. Advanced users can raise it with
`ZENTRA_CAPACITY_MIB` (integer, 16-128; rows scale at 6 250 per MiB); the table above is the cost they
accept. Error codes and accept/reject logic are unchanged; only thresholds follow the setting
(`src/core/capacity-limits.mjs`). The per-object proof limit stays 16 MiB.

**Tighter, provable bound.** After each full rebuild the fast path keeps N0 (actual envelope), the dictionary
references (count R0 and summed bytes S0) and D2 (distinct TEXT values occurring at least twice); the
dictionary is recomputed with the encoder's own selection (`selectPool`) and cross-checked against the full
scan. Bound = N0 + (R0 x widest possible reference - S0) + changed/new rows dictionary-free + one separator
per such row, where the widest reference uses at most D2 + (new TEXT cells) dictionary entries. Per TEXT
value the encoder takes the cheaper of inline and pooled, and every reference is at most the widest one, so
the real envelope never exceeds this bound. The smaller of this and the dictionary-free bound is used.

**Mismatch:** a rebuild whose fresh full count differs from the incremental counters disables the fast path
for the process and writes a `capacity.counter-mismatch` audit event in its own transaction after the read
pass (hash chain intact, verified by test).

**Default on:** the 220-step randomized test, the large-profile test (1 200+ documents, bound checked after
every step), the external-connection and mismatch tests pass, so the fast path is now on by default;
`ZENTRA_CAPACITY_FAST_PATH=0` turns it off.

**Capacity indicator:** `GET /api/companies/:id/capacity` returns the used percentage (largest of rows, raw,
envelope, proof work); the sidebar shows it and, from 80 %, a warning with what to do.

## Roadmap after v1.0

- Option (b) period sealing (closed periods verified by sealed summaries, only the open period fully
  scanned). Deferred: it changes audit semantics and what a backup verifies.
- Streaming full verification to lower peak RSS, which would allow a larger default capacity.


**Write latency before/after (`npm run bench:scale`, fast path on by default with the tighter bound):**

| Sale documents | round 3 (full scan) p50 / p95 ms | round 4 (dictionary-free bound) | round 5 (tighter bound) |
|---:|---:|---:|---:|
| 110 | 33.8 / 35.9 | 3.0 / 3.5 | 2.7 / 3.2 |
| 1 010 | 280.4 / 329.1 | 3.5 / 504.1 | 3.0 / 549.8 |
| 3 010 | 859.9 / 897.8 | 952.3 / 2 303.0 | 3.9 / 1 565.6 |
| 10 010 (ZENTRA_CAPACITY_MIB=48) | not reachable | not reachable | 7.3 / 5 781.2 |

p95 is the one write in ten that runs the periodic rebuild (full scan every 500 commands); the default 16 MiB
profile does not reach 10 000 documents.


## Rebuild-write p95 (0.14.0-rc.2 decision)
The capacity fast path accepts provably safe writes in O(changed rows); declined writes still run the full
in-transaction verification. Moving that verification after commit (idle) or making it incremental without a proof
would let an over-capacity or corrupt state commit before it is checked, which weakens the guarantee, so it was not
done. The p95 for declined writes is unchanged in 0.14.0-rc.2 (see the bench tables above).
