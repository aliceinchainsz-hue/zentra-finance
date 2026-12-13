import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readProof, verifyProofStorage } from './proof-storage.mjs';
import { containsSourceSnapshotReference, parseSourceContractText } from './source-snapshot-contract.mjs';
import { documentEvidenceSchema } from './document-evidence-schema.mjs';

export const SCHEMA_VERSION = 10;
export const SUPPORTED_SCHEMA_VERSIONS = Object.freeze([1,2,3,4,5,6,7,8,9,10]);

// A single trusted definition drives both installation and catalog validation.
// Validation never recreates a missing or altered safeguard in an existing DB.
const SCHEMA_DDL_V1 = `
    CREATE TABLE tenants(id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE users(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL REFERENCES tenants(id),username TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,role TEXT NOT NULL CHECK(role IN ('admin','accountant','viewer')),password_salt TEXT NOT NULL,password_hash TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)));
    CREATE TABLE companies(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL REFERENCES tenants(id),name TEXT NOT NULL,currency TEXT NOT NULL DEFAULT 'TRY' CHECK(currency='TRY'),created_at TEXT NOT NULL);
    CREATE TABLE memberships(user_id TEXT NOT NULL REFERENCES users(id),company_id TEXT NOT NULL REFERENCES companies(id),PRIMARY KEY(user_id,company_id));
    CREATE TABLE accounts(company_id TEXT NOT NULL REFERENCES companies(id),code TEXT NOT NULL,name TEXT NOT NULL,PRIMARY KEY(company_id,code));
    CREATE TABLE periods(id TEXT PRIMARY KEY,company_id TEXT NOT NULL REFERENCES companies(id),start_date TEXT NOT NULL,end_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed')),closed_at TEXT,closed_by TEXT REFERENCES users(id),CHECK(start_date<=end_date),UNIQUE(company_id,start_date,end_date));
    CREATE TABLE parties(id TEXT PRIMARY KEY,company_id TEXT NOT NULL REFERENCES companies(id),code TEXT NOT NULL,name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('customer','supplier','both')),created_at TEXT NOT NULL,UNIQUE(company_id,code),UNIQUE(company_id,id));
    CREATE TABLE cash_accounts(id TEXT PRIMARY KEY,company_id TEXT NOT NULL REFERENCES companies(id),name TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('cash','bank')),
      currency TEXT NOT NULL DEFAULT 'TRY' CHECK(currency='TRY'),created_at TEXT NOT NULL,UNIQUE(company_id,id));
    CREATE TABLE journals(id TEXT PRIMARY KEY,company_id TEXT NOT NULL REFERENCES companies(id),number TEXT NOT NULL,date TEXT NOT NULL,description TEXT NOT NULL,
      source_type TEXT NOT NULL,source_id TEXT NOT NULL,reversal_of TEXT REFERENCES journals(id),status TEXT NOT NULL DEFAULT 'building' CHECK(status IN ('building','posted')),
      rule_version TEXT NOT NULL,created_at TEXT NOT NULL,created_by TEXT NOT NULL REFERENCES users(id),UNIQUE(company_id,number),UNIQUE(company_id,source_type,source_id),UNIQUE(reversal_of),UNIQUE(company_id,id),FOREIGN KEY(company_id,reversal_of) REFERENCES journals(company_id,id));
    CREATE TABLE journal_lines(id TEXT PRIMARY KEY,journal_id TEXT NOT NULL REFERENCES journals(id),company_id TEXT NOT NULL,
      line_no INTEGER NOT NULL,account_code TEXT NOT NULL,debit INTEGER NOT NULL CHECK(typeof(debit)='integer' AND debit>=0),credit INTEGER NOT NULL CHECK(typeof(credit)='integer' AND credit>=0),
      party_id TEXT,cash_account_id TEXT,description TEXT NOT NULL,
      CHECK((debit>0 AND credit=0) OR (credit>0 AND debit=0)),UNIQUE(journal_id,line_no),
      FOREIGN KEY(company_id,journal_id) REFERENCES journals(company_id,id),FOREIGN KEY(company_id,account_code) REFERENCES accounts(company_id,code),
      FOREIGN KEY(company_id,party_id) REFERENCES parties(company_id,id),FOREIGN KEY(company_id,cash_account_id) REFERENCES cash_accounts(company_id,id));
    CREATE TABLE documents(id TEXT PRIMARY KEY,company_id TEXT NOT NULL REFERENCES companies(id),number TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('sale','purchase')),
      party_id TEXT NOT NULL,date TEXT NOT NULL,due_date TEXT NOT NULL,net INTEGER NOT NULL CHECK(typeof(net)='integer' AND net>=0),tax INTEGER NOT NULL CHECK(typeof(tax)='integer' AND tax>=0),
      total INTEGER NOT NULL CHECK(typeof(total)='integer' AND total>0 AND total=net+tax),status TEXT NOT NULL DEFAULT 'posted' CHECK(status IN ('posted','reversed')),
      journal_id TEXT NOT NULL REFERENCES journals(id) DEFERRABLE INITIALLY DEFERRED,reversal_journal_id TEXT REFERENCES journals(id),reversal_date TEXT,reversal_reason TEXT,
      rule_version TEXT NOT NULL,created_at TEXT NOT NULL,created_by TEXT NOT NULL REFERENCES users(id),UNIQUE(company_id,number),UNIQUE(company_id,id),FOREIGN KEY(company_id,party_id) REFERENCES parties(company_id,id),
      FOREIGN KEY(company_id,journal_id) REFERENCES journals(company_id,id) DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(company_id,reversal_journal_id) REFERENCES journals(company_id,id));
    CREATE TABLE document_lines(id TEXT PRIMARY KEY,document_id TEXT NOT NULL REFERENCES documents(id),line_no INTEGER NOT NULL,description TEXT NOT NULL,
      quantity TEXT NOT NULL,unit_price TEXT NOT NULL,tax_rate TEXT NOT NULL,net INTEGER NOT NULL CHECK(typeof(net)='integer' AND net>=0),tax INTEGER NOT NULL CHECK(typeof(tax)='integer' AND tax>=0),
      total INTEGER NOT NULL CHECK(typeof(total)='integer' AND total=net+tax),UNIQUE(document_id,line_no));
    CREATE TABLE payments(id TEXT PRIMARY KEY,company_id TEXT NOT NULL REFERENCES companies(id),number TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('receipt','payment')),
      document_id TEXT NOT NULL,cash_account_id TEXT NOT NULL,date TEXT NOT NULL,amount INTEGER NOT NULL CHECK(typeof(amount)='integer' AND amount>0),
      status TEXT NOT NULL DEFAULT 'posted' CHECK(status IN ('posted','reversed')),journal_id TEXT NOT NULL REFERENCES journals(id) DEFERRABLE INITIALLY DEFERRED,
      reversal_journal_id TEXT REFERENCES journals(id),reversal_date TEXT,reversal_reason TEXT,created_at TEXT NOT NULL,created_by TEXT NOT NULL REFERENCES users(id),
      UNIQUE(company_id,number),UNIQUE(company_id,id),FOREIGN KEY(company_id,document_id) REFERENCES documents(company_id,id),FOREIGN KEY(company_id,cash_account_id) REFERENCES cash_accounts(company_id,id),
      FOREIGN KEY(company_id,journal_id) REFERENCES journals(company_id,id) DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(company_id,reversal_journal_id) REFERENCES journals(company_id,id));
    CREATE TABLE transfers(id TEXT PRIMARY KEY,company_id TEXT NOT NULL REFERENCES companies(id),from_cash_account_id TEXT NOT NULL,to_cash_account_id TEXT NOT NULL,
      date TEXT NOT NULL,amount INTEGER NOT NULL CHECK(typeof(amount)='integer' AND amount>0),reference TEXT NOT NULL,journal_id TEXT NOT NULL REFERENCES journals(id) DEFERRABLE INITIALLY DEFERRED,
      created_at TEXT NOT NULL,created_by TEXT NOT NULL REFERENCES users(id),CHECK(from_cash_account_id<>to_cash_account_id),
      FOREIGN KEY(company_id,from_cash_account_id) REFERENCES cash_accounts(company_id,id),FOREIGN KEY(company_id,to_cash_account_id) REFERENCES cash_accounts(company_id,id),FOREIGN KEY(company_id,journal_id) REFERENCES journals(company_id,id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TABLE idempotency(tenant_id TEXT NOT NULL,company_id TEXT NOT NULL,user_id TEXT NOT NULL,action TEXT NOT NULL,key TEXT NOT NULL,payload_hash TEXT NOT NULL,response TEXT NOT NULL,
      created_at TEXT NOT NULL,PRIMARY KEY(tenant_id,company_id,user_id,action,key));
    CREATE TABLE audit(id INTEGER PRIMARY KEY AUTOINCREMENT,tenant_id TEXT NOT NULL,company_id TEXT,actor_id TEXT NOT NULL,action TEXT NOT NULL,
      entity_type TEXT NOT NULL,entity_id TEXT NOT NULL,occurred_at TEXT NOT NULL,payload TEXT NOT NULL,prev_hash TEXT NOT NULL,hash TEXT NOT NULL UNIQUE);
    CREATE TABLE outbox(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,company_id TEXT NOT NULL,event_type TEXT NOT NULL,entity_id TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE INDEX journal_company_date ON journals(company_id,date);
    CREATE INDEX journal_lines_account ON journal_lines(company_id,account_code);
    CREATE INDEX journal_lines_party ON journal_lines(company_id,party_id);
    CREATE INDEX journal_lines_cash ON journal_lines(company_id,cash_account_id);
    CREATE INDEX payment_document ON payments(company_id,document_id,status);
    CREATE INDEX audit_scope ON audit(tenant_id,company_id,id);
    CREATE TRIGGER membership_same_tenant_insert BEFORE INSERT ON memberships WHEN (SELECT tenant_id FROM users WHERE id=NEW.user_id) IS NOT (SELECT tenant_id FROM companies WHERE id=NEW.company_id) BEGIN SELECT RAISE(ABORT,'TENANT_SCOPE_VIOLATION'); END;
    CREATE TRIGGER membership_same_tenant_update BEFORE UPDATE ON memberships WHEN (SELECT tenant_id FROM users WHERE id=NEW.user_id) IS NOT (SELECT tenant_id FROM companies WHERE id=NEW.company_id) BEGIN SELECT RAISE(ABORT,'TENANT_SCOPE_VIOLATION'); END;
    CREATE TRIGGER period_no_overlap BEFORE INSERT ON periods WHEN EXISTS(SELECT 1 FROM periods WHERE company_id=NEW.company_id AND NOT(NEW.end_date<start_date OR NEW.start_date>end_date)) BEGIN SELECT RAISE(ABORT,'PERIOD_OVERLAP'); END;
    CREATE TRIGGER period_closed_immutable BEFORE UPDATE ON periods WHEN OLD.status='closed' BEGIN SELECT RAISE(ABORT,'PERIOD_CLOSED'); END;
    CREATE TRIGGER period_dates_immutable BEFORE UPDATE OF company_id,start_date,end_date ON periods BEGIN SELECT RAISE(ABORT,'PERIOD_IMMUTABLE'); END;
    CREATE TRIGGER period_no_delete BEFORE DELETE ON periods BEGIN SELECT RAISE(ABORT,'PERIOD_IMMUTABLE'); END;
    CREATE TRIGGER posted_journal_immutable BEFORE UPDATE ON journals WHEN OLD.status='posted' BEGIN SELECT RAISE(ABORT,'POSTED_JOURNAL_IMMUTABLE'); END;
    CREATE TRIGGER posted_journal_no_delete BEFORE DELETE ON journals WHEN OLD.status='posted' BEGIN SELECT RAISE(ABORT,'POSTED_JOURNAL_IMMUTABLE'); END;
    CREATE TRIGGER journal_post_valid BEFORE UPDATE OF status ON journals WHEN NEW.status='posted' BEGIN
      SELECT CASE WHEN (SELECT COUNT(*) FROM journal_lines WHERE journal_id=NEW.id)<2 THEN RAISE(ABORT,'JOURNAL_NEEDS_TWO_LINES') END;
      SELECT CASE WHEN (SELECT COALESCE(SUM(debit),0)-COALESCE(SUM(credit),0) FROM journal_lines WHERE journal_id=NEW.id)<>0 THEN RAISE(ABORT,'UNBALANCED_JOURNAL') END;
      SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM periods WHERE company_id=NEW.company_id AND status='open' AND NEW.date BETWEEN start_date AND end_date) THEN RAISE(ABORT,'PERIOD_CLOSED') END;
    END;
    CREATE TRIGGER journal_no_direct_post BEFORE INSERT ON journals WHEN NEW.status='posted' BEGIN SELECT RAISE(ABORT,'JOURNAL_REQUIRES_VALIDATED_TRANSITION'); END;
    CREATE TRIGGER posted_line_no_insert BEFORE INSERT ON journal_lines WHEN (SELECT status FROM journals WHERE id=NEW.journal_id)='posted' BEGIN SELECT RAISE(ABORT,'POSTED_JOURNAL_IMMUTABLE'); END;
    CREATE TRIGGER posted_line_no_update BEFORE UPDATE ON journal_lines WHEN (SELECT status FROM journals WHERE id=OLD.journal_id)='posted' OR (SELECT status FROM journals WHERE id=NEW.journal_id)='posted' BEGIN SELECT RAISE(ABORT,'POSTED_JOURNAL_IMMUTABLE'); END;
    CREATE TRIGGER posted_line_no_delete BEFORE DELETE ON journal_lines WHEN (SELECT status FROM journals WHERE id=OLD.journal_id)='posted' BEGIN SELECT RAISE(ABORT,'POSTED_JOURNAL_IMMUTABLE'); END;
    CREATE TRIGGER document_no_delete BEFORE DELETE ON documents BEGIN SELECT RAISE(ABORT,'SOURCE_IMMUTABLE'); END;
    CREATE TRIGGER document_reversal_initial_state BEFORE INSERT ON documents WHEN NEW.status<>'posted' OR NEW.reversal_journal_id IS NOT NULL OR NEW.reversal_date IS NOT NULL OR NEW.reversal_reason IS NOT NULL BEGIN SELECT RAISE(ABORT,'INVALID_REVERSAL_STATE'); END;
    CREATE TRIGGER document_immutable BEFORE UPDATE ON documents WHEN NOT(OLD.status='posted' AND NEW.status='reversed' AND
      OLD.id IS NEW.id AND OLD.company_id IS NEW.company_id AND OLD.number IS NEW.number AND OLD.kind IS NEW.kind AND OLD.party_id IS NEW.party_id AND OLD.date IS NEW.date AND OLD.due_date IS NEW.due_date AND
      OLD.net IS NEW.net AND OLD.tax IS NEW.tax AND OLD.total IS NEW.total AND OLD.journal_id IS NEW.journal_id AND OLD.rule_version IS NEW.rule_version AND OLD.created_at IS NEW.created_at AND OLD.created_by IS NEW.created_by AND
      typeof(NEW.reversal_reason)='text' AND length(trim(NEW.reversal_reason))>0 AND NEW.reversal_date>=OLD.date AND
      NOT EXISTS(SELECT 1 FROM payments WHERE company_id=OLD.company_id AND document_id=OLD.id AND status='posted') AND
      NOT EXISTS(SELECT 1 FROM payments WHERE company_id=OLD.company_id AND document_id=OLD.id AND reversal_date>NEW.reversal_date) AND
      EXISTS(SELECT 1 FROM journals WHERE id=NEW.reversal_journal_id AND reversal_of=OLD.journal_id AND status='posted' AND company_id=OLD.company_id AND source_type='document-reversal' AND source_id=OLD.id AND date=NEW.reversal_date)) BEGIN SELECT RAISE(ABORT,'SOURCE_IMMUTABLE'); END;
    CREATE TRIGGER payment_no_delete BEFORE DELETE ON payments BEGIN SELECT RAISE(ABORT,'SOURCE_IMMUTABLE'); END;
    CREATE TRIGGER payment_reversal_initial_state BEFORE INSERT ON payments WHEN NEW.status<>'posted' OR NEW.reversal_journal_id IS NOT NULL OR NEW.reversal_date IS NOT NULL OR NEW.reversal_reason IS NOT NULL BEGIN SELECT RAISE(ABORT,'INVALID_REVERSAL_STATE'); END;
    CREATE TRIGGER payment_immutable BEFORE UPDATE ON payments WHEN NOT(OLD.status='posted' AND NEW.status='reversed' AND
      OLD.id IS NEW.id AND OLD.company_id IS NEW.company_id AND OLD.number IS NEW.number AND OLD.kind IS NEW.kind AND OLD.document_id IS NEW.document_id AND OLD.cash_account_id IS NEW.cash_account_id AND OLD.date IS NEW.date AND
      OLD.amount IS NEW.amount AND OLD.journal_id IS NEW.journal_id AND OLD.created_at IS NEW.created_at AND OLD.created_by IS NEW.created_by AND
      typeof(NEW.reversal_reason)='text' AND length(trim(NEW.reversal_reason))>0 AND NEW.reversal_date>=OLD.date AND
      EXISTS(SELECT 1 FROM journals WHERE id=NEW.reversal_journal_id AND reversal_of=OLD.journal_id AND status='posted' AND company_id=OLD.company_id AND source_type='payment-reversal' AND source_id=OLD.id AND date=NEW.reversal_date)) BEGIN SELECT RAISE(ABORT,'SOURCE_IMMUTABLE'); END;
    CREATE TRIGGER document_line_no_update BEFORE UPDATE ON document_lines BEGIN SELECT RAISE(ABORT,'SOURCE_IMMUTABLE'); END;
    CREATE TRIGGER document_line_no_delete BEFORE DELETE ON document_lines BEGIN SELECT RAISE(ABORT,'SOURCE_IMMUTABLE'); END;
    CREATE TRIGGER document_line_no_late_insert BEFORE INSERT ON document_lines WHEN (SELECT j.status FROM documents d JOIN journals j ON j.id=d.journal_id WHERE d.id=NEW.document_id)='posted' BEGIN SELECT RAISE(ABORT,'SOURCE_IMMUTABLE'); END;
    CREATE TRIGGER transfer_no_update BEFORE UPDATE ON transfers BEGIN SELECT RAISE(ABORT,'SOURCE_IMMUTABLE'); END;
    CREATE TRIGGER transfer_no_delete BEFORE DELETE ON transfers BEGIN SELECT RAISE(ABORT,'SOURCE_IMMUTABLE'); END;
    CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT,'AUDIT_APPEND_ONLY'); END;
    CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT,'AUDIT_APPEND_ONLY'); END;
    CREATE TRIGGER outbox_no_update BEFORE UPDATE ON outbox BEGIN SELECT RAISE(ABORT,'OUTBOX_APPEND_ONLY'); END;
    CREATE TRIGGER outbox_no_delete BEFORE DELETE ON outbox BEGIN SELECT RAISE(ABORT,'OUTBOX_APPEND_ONLY'); END;
    CREATE TRIGGER idempotency_no_update BEFORE UPDATE ON idempotency BEGIN SELECT RAISE(ABORT,'IDEMPOTENCY_IMMUTABLE'); END;
    CREATE TRIGGER idempotency_no_delete BEFORE DELETE ON idempotency BEGIN SELECT RAISE(ABORT,'IDEMPOTENCY_IMMUTABLE'); END;
`;

// The registered v1 definition above is immutable. Version two extends it;
// existing invoice lines and all posted financial/audit/idempotency rows stay.
const SCHEMA_DDL_V2 = `
  CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY CHECK(version=2),from_version INTEGER NOT NULL CHECK(from_version=1),
    applied_at TEXT NOT NULL,ddl_sha256 TEXT NOT NULL CHECK(length(ddl_sha256)=64),legacy_sha256 TEXT NOT NULL CHECK(length(legacy_sha256)=64));
  CREATE TRIGGER schema_migration_no_update BEFORE UPDATE ON schema_migrations BEGIN SELECT RAISE(ABORT,'MIGRATION_APPEND_ONLY'); END;
  CREATE TRIGGER schema_migration_no_delete BEFORE DELETE ON schema_migrations BEGIN SELECT RAISE(ABORT,'MIGRATION_APPEND_ONLY'); END;
  CREATE TABLE products(id TEXT PRIMARY KEY,company_id TEXT NOT NULL REFERENCES companies(id),code TEXT NOT NULL,name TEXT NOT NULL,unit TEXT NOT NULL,
    created_at TEXT NOT NULL,created_by TEXT NOT NULL REFERENCES users(id),UNIQUE(company_id,code),UNIQUE(company_id,id));
  CREATE TRIGGER product_no_update BEFORE UPDATE ON products BEGIN SELECT RAISE(ABORT,'PRODUCT_IMMUTABLE'); END;
  CREATE TRIGGER product_no_delete BEFORE DELETE ON products BEGIN SELECT RAISE(ABORT,'PRODUCT_IMMUTABLE'); END;
  ALTER TABLE document_lines ADD COLUMN product_id TEXT REFERENCES products(id);
  CREATE TRIGGER document_product_scope BEFORE INSERT ON document_lines WHEN NEW.product_id IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM products p JOIN documents d ON d.company_id=p.company_id WHERE p.id=NEW.product_id AND d.id=NEW.document_id)
    BEGIN SELECT RAISE(ABORT,'PRODUCT_COMPANY_SCOPE'); END;
  CREATE TABLE stock_movements(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,company_id TEXT NOT NULL REFERENCES companies(id),number TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('receipt','delivery','customer-return','reversal')),date TEXT NOT NULL,document_id TEXT NOT NULL,
    delivery_id TEXT,reversal_of TEXT UNIQUE,status TEXT NOT NULL DEFAULT 'building' CHECK(status IN ('building','posted','reversed')),
    journal_id TEXT,source_journal_id TEXT NOT NULL,cost INTEGER NOT NULL CHECK(typeof(cost)='integer' AND cost>=0),
    net_credit INTEGER NOT NULL DEFAULT 0 CHECK(typeof(net_credit)='integer'),tax_credit INTEGER NOT NULL DEFAULT 0 CHECK(typeof(tax_credit)='integer'),
    credit_total INTEGER NOT NULL DEFAULT 0 CHECK(typeof(credit_total)='integer' AND credit_total=net_credit+tax_credit),rule_version TEXT NOT NULL,reason TEXT,
    created_at TEXT NOT NULL,created_by TEXT NOT NULL REFERENCES users(id),reversal_movement_id TEXT,reversal_date TEXT,reversal_reason TEXT,
    UNIQUE(company_id,id),UNIQUE(company_id,number),
    CHECK((kind IN ('receipt','delivery') AND net_credit=0 AND tax_credit=0 AND delivery_id IS NULL AND reversal_of IS NULL) OR
      (kind='customer-return' AND net_credit>=0 AND tax_credit>=0 AND delivery_id IS NOT NULL AND reversal_of IS NULL) OR
      (kind='reversal' AND net_credit<=0 AND tax_credit<=0 AND reversal_of IS NOT NULL)),
    FOREIGN KEY(company_id,document_id) REFERENCES documents(company_id,id),
    FOREIGN KEY(company_id,delivery_id) REFERENCES stock_movements(company_id,id),FOREIGN KEY(company_id,reversal_of) REFERENCES stock_movements(company_id,id),
    FOREIGN KEY(company_id,reversal_movement_id) REFERENCES stock_movements(company_id,id),
    FOREIGN KEY(company_id,journal_id) REFERENCES journals(company_id,id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(company_id,source_journal_id) REFERENCES journals(company_id,id));
  CREATE TABLE stock_lines(id TEXT PRIMARY KEY,company_id TEXT NOT NULL REFERENCES companies(id),movement_id TEXT NOT NULL,line_no INTEGER NOT NULL CHECK(typeof(line_no)='integer' AND line_no>0),
    product_id TEXT NOT NULL,document_line_id TEXT NOT NULL REFERENCES document_lines(id),delivery_line_id TEXT,original_line_id TEXT,
    quantity_delta INTEGER NOT NULL CHECK(typeof(quantity_delta)='integer' AND quantity_delta<>0 AND quantity_delta>=-9223372036854775807),
    value_delta INTEGER NOT NULL CHECK(typeof(value_delta)='integer' AND value_delta>=-9223372036854775807),
    quantity_before INTEGER NOT NULL CHECK(typeof(quantity_before)='integer' AND quantity_before>=0),quantity_after INTEGER NOT NULL CHECK(typeof(quantity_after)='integer' AND quantity_after>=0 AND quantity_after=quantity_before+quantity_delta),
    value_before INTEGER NOT NULL CHECK(typeof(value_before)='integer' AND value_before>=0),value_after INTEGER NOT NULL CHECK(typeof(value_after)='integer' AND value_after>=0 AND value_after=value_before+value_delta),
    net_credit INTEGER NOT NULL DEFAULT 0 CHECK(typeof(net_credit)='integer'),tax_credit INTEGER NOT NULL DEFAULT 0 CHECK(typeof(tax_credit)='integer'),
    UNIQUE(company_id,id),UNIQUE(movement_id,line_no),UNIQUE(movement_id,original_line_id),
    FOREIGN KEY(company_id,movement_id) REFERENCES stock_movements(company_id,id),FOREIGN KEY(company_id,product_id) REFERENCES products(company_id,id),
    FOREIGN KEY(company_id,delivery_line_id) REFERENCES stock_lines(company_id,id),FOREIGN KEY(company_id,original_line_id) REFERENCES stock_lines(company_id,id));
  CREATE INDEX stock_company_date ON stock_movements(company_id,date,seq);
  CREATE INDEX stock_document ON stock_movements(company_id,document_id);
  CREATE INDEX stock_product_lines ON stock_lines(company_id,product_id,movement_id);
  CREATE TRIGGER stock_initial_state BEFORE INSERT ON stock_movements WHEN NEW.status<>'building' OR NEW.reversal_movement_id IS NOT NULL OR NEW.reversal_date IS NOT NULL OR NEW.reversal_reason IS NOT NULL
    BEGIN SELECT RAISE(ABORT,'STOCK_REQUIRES_VALIDATED_TRANSITION'); END;
  CREATE TRIGGER stock_source_binding BEFORE INSERT ON stock_movements WHEN NOT EXISTS(SELECT 1 FROM documents d WHERE d.company_id=NEW.company_id AND d.id=NEW.document_id AND d.status='posted' AND d.journal_id=NEW.source_journal_id AND NEW.date>=d.date AND
    ((NEW.kind='receipt' AND d.kind='purchase') OR (NEW.kind IN ('delivery','customer-return') AND d.kind='sale') OR NEW.kind='reversal')) OR
    (NEW.kind IN ('customer-return','reversal') AND (typeof(NEW.reason)<>'text' OR length(trim(NEW.reason))=0)) OR
    (NEW.kind='customer-return' AND NOT EXISTS(SELECT 1 FROM stock_movements s WHERE s.company_id=NEW.company_id AND s.id=NEW.delivery_id AND s.kind='delivery' AND s.status='posted' AND s.document_id=NEW.document_id AND NEW.date>=s.date)) OR
    (NEW.kind='reversal' AND NOT EXISTS(SELECT 1 FROM stock_movements s WHERE s.company_id=NEW.company_id AND s.id=NEW.reversal_of AND s.kind<>'reversal' AND s.status='posted' AND s.document_id=NEW.document_id AND s.source_journal_id=NEW.source_journal_id AND s.delivery_id IS NEW.delivery_id AND NEW.date>=s.date AND NEW.cost=s.cost AND NEW.net_credit=-s.net_credit AND NEW.tax_credit=-s.tax_credit))
    BEGIN SELECT RAISE(ABORT,'STOCK_SOURCE_SCOPE'); END;
  CREATE TRIGGER stock_line_binding BEFORE INSERT ON stock_lines WHEN NOT EXISTS(SELECT 1 FROM stock_movements s JOIN documents d ON d.company_id=s.company_id AND d.id=s.document_id JOIN document_lines l ON l.document_id=d.id
    WHERE s.company_id=NEW.company_id AND s.id=NEW.movement_id AND s.status='building' AND l.id=NEW.document_line_id AND l.product_id=NEW.product_id AND
    ((s.kind='receipt' AND NEW.quantity_delta>0 AND NEW.value_delta>=0 AND NEW.net_credit=0 AND NEW.tax_credit=0 AND NEW.delivery_line_id IS NULL AND NEW.original_line_id IS NULL) OR
     (s.kind='delivery' AND NEW.quantity_delta<0 AND NEW.value_delta<=0 AND NEW.net_credit=0 AND NEW.tax_credit=0 AND NEW.delivery_line_id IS NULL AND NEW.original_line_id IS NULL) OR
     (s.kind='customer-return' AND NEW.quantity_delta>0 AND NEW.value_delta>=0 AND NEW.net_credit>=0 AND NEW.tax_credit>=0 AND NEW.original_line_id IS NULL AND EXISTS(SELECT 1 FROM stock_lines dl WHERE dl.company_id=NEW.company_id AND dl.id=NEW.delivery_line_id AND dl.movement_id=s.delivery_id AND dl.product_id=NEW.product_id AND dl.document_line_id=NEW.document_line_id)) OR
     (s.kind='reversal' AND EXISTS(SELECT 1 FROM stock_lines ol WHERE ol.company_id=NEW.company_id AND ol.id=NEW.original_line_id AND ol.movement_id=s.reversal_of AND ol.product_id=NEW.product_id AND ol.document_line_id=NEW.document_line_id AND ol.delivery_line_id IS NEW.delivery_line_id AND NEW.quantity_delta=-ol.quantity_delta AND NEW.value_delta=-ol.value_delta AND NEW.net_credit=-ol.net_credit AND NEW.tax_credit=-ol.tax_credit)))) OR
    EXISTS(SELECT 1 FROM stock_movements s JOIN journals j ON j.company_id=s.company_id AND j.id=s.journal_id WHERE s.id=NEW.movement_id AND j.status='posted')
    BEGIN SELECT RAISE(ABORT,'STOCK_LINE_SCOPE_OR_IMMUTABILITY'); END;
  CREATE TRIGGER stock_line_state BEFORE INSERT ON stock_lines WHEN
    NEW.quantity_before<>COALESCE((SELECT l.quantity_after FROM stock_lines l JOIN stock_movements s ON s.company_id=l.company_id AND s.id=l.movement_id WHERE l.company_id=NEW.company_id AND l.product_id=NEW.product_id AND (s.status IN ('posted','reversed') OR s.id=NEW.movement_id) ORDER BY s.seq DESC,l.line_no DESC LIMIT 1),0) OR
    NEW.value_before<>COALESCE((SELECT l.value_after FROM stock_lines l JOIN stock_movements s ON s.company_id=l.company_id AND s.id=l.movement_id WHERE l.company_id=NEW.company_id AND l.product_id=NEW.product_id AND (s.status IN ('posted','reversed') OR s.id=NEW.movement_id) ORDER BY s.seq DESC,l.line_no DESC LIMIT 1),0) OR
    EXISTS(SELECT 1 FROM stock_lines l JOIN stock_movements s ON s.company_id=l.company_id AND s.id=l.movement_id JOIN stock_movements n ON n.id=NEW.movement_id WHERE l.company_id=NEW.company_id AND l.product_id=NEW.product_id AND s.status IN ('posted','reversed') AND s.date>n.date)
    BEGIN SELECT RAISE(ABORT,'STOCK_STATE_OR_DATE_ORDER'); END;
  CREATE TRIGGER stock_line_no_update BEFORE UPDATE ON stock_lines BEGIN SELECT RAISE(ABORT,'STOCK_IMMUTABLE'); END;
  CREATE TRIGGER stock_line_no_delete BEFORE DELETE ON stock_lines BEGIN SELECT RAISE(ABORT,'STOCK_IMMUTABLE'); END;
  CREATE TRIGGER stock_building_transition BEFORE UPDATE ON stock_movements WHEN OLD.status='building' AND NOT(NEW.status='posted' AND
    OLD.seq IS NEW.seq AND OLD.id IS NEW.id AND OLD.company_id IS NEW.company_id AND OLD.number IS NEW.number AND OLD.kind IS NEW.kind AND OLD.date IS NEW.date AND OLD.document_id IS NEW.document_id AND OLD.delivery_id IS NEW.delivery_id AND OLD.reversal_of IS NEW.reversal_of AND
    OLD.journal_id IS NEW.journal_id AND OLD.source_journal_id IS NEW.source_journal_id AND OLD.cost IS NEW.cost AND OLD.net_credit IS NEW.net_credit AND OLD.tax_credit IS NEW.tax_credit AND OLD.credit_total IS NEW.credit_total AND OLD.rule_version IS NEW.rule_version AND OLD.reason IS NEW.reason AND OLD.created_at IS NEW.created_at AND OLD.created_by IS NEW.created_by AND
    NEW.reversal_movement_id IS NULL AND NEW.reversal_date IS NULL AND NEW.reversal_reason IS NULL)
    BEGIN SELECT RAISE(ABORT,'STOCK_REQUIRES_VALIDATED_TRANSITION'); END;
  CREATE TRIGGER stock_post_valid BEFORE UPDATE OF status ON stock_movements WHEN NEW.status='posted' BEGIN
    SELECT CASE WHEN OLD.status<>'building' OR (SELECT COUNT(*) FROM stock_lines WHERE company_id=NEW.company_id AND movement_id=NEW.id)=0 THEN RAISE(ABORT,'STOCK_REQUIRES_LINES') END;
    SELECT CASE WHEN NEW.cost<>(SELECT SUM(CASE WHEN value_delta<0 THEN -value_delta ELSE value_delta END) FROM stock_lines WHERE company_id=NEW.company_id AND movement_id=NEW.id) OR
      NEW.net_credit<>(SELECT SUM(net_credit) FROM stock_lines WHERE company_id=NEW.company_id AND movement_id=NEW.id) OR NEW.tax_credit<>(SELECT SUM(tax_credit) FROM stock_lines WHERE company_id=NEW.company_id AND movement_id=NEW.id) THEN RAISE(ABORT,'STOCK_TOTAL_MISMATCH') END;
    SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM periods WHERE company_id=NEW.company_id AND status='open' AND NEW.date BETWEEN start_date AND end_date) THEN RAISE(ABORT,'PERIOD_CLOSED') END;
    SELECT CASE WHEN ((NEW.cost>0 OR NEW.credit_total<>0) AND NOT EXISTS(SELECT 1 FROM journals j WHERE j.company_id=NEW.company_id AND j.id=NEW.journal_id AND j.status='posted' AND j.source_type='stock-movement' AND j.source_id=NEW.id AND j.date=NEW.date AND
      ((NEW.kind<>'reversal' AND j.reversal_of IS NULL) OR (NEW.kind='reversal' AND j.reversal_of=(SELECT journal_id FROM stock_movements WHERE company_id=NEW.company_id AND id=NEW.reversal_of))))) OR
      (NEW.cost=0 AND NEW.credit_total=0 AND NEW.journal_id IS NOT NULL) THEN RAISE(ABORT,'STOCK_JOURNAL_BINDING') END;
    SELECT CASE WHEN NEW.kind='reversal' AND (SELECT COUNT(*) FROM stock_lines WHERE company_id=NEW.company_id AND movement_id=NEW.id)<>(SELECT COUNT(*) FROM stock_lines WHERE company_id=NEW.company_id AND movement_id=NEW.reversal_of) THEN RAISE(ABORT,'STOCK_REVERSAL_LINES') END;
  END;
  CREATE TRIGGER stock_posted_immutable BEFORE UPDATE ON stock_movements WHEN OLD.status IN ('posted','reversed') AND NOT(OLD.status='posted' AND OLD.kind<>'reversal' AND NEW.status='reversed' AND
    OLD.seq IS NEW.seq AND OLD.id IS NEW.id AND OLD.company_id IS NEW.company_id AND OLD.number IS NEW.number AND OLD.kind IS NEW.kind AND OLD.date IS NEW.date AND OLD.document_id IS NEW.document_id AND OLD.delivery_id IS NEW.delivery_id AND OLD.reversal_of IS NEW.reversal_of AND
    OLD.journal_id IS NEW.journal_id AND OLD.source_journal_id IS NEW.source_journal_id AND OLD.cost IS NEW.cost AND OLD.net_credit IS NEW.net_credit AND OLD.tax_credit IS NEW.tax_credit AND OLD.credit_total IS NEW.credit_total AND OLD.rule_version IS NEW.rule_version AND OLD.reason IS NEW.reason AND OLD.created_at IS NEW.created_at AND OLD.created_by IS NEW.created_by AND
    typeof(NEW.reversal_reason)='text' AND length(trim(NEW.reversal_reason))>0 AND EXISTS(SELECT 1 FROM stock_movements s WHERE s.company_id=OLD.company_id AND s.id=NEW.reversal_movement_id AND s.kind='reversal' AND s.status='posted' AND s.reversal_of=OLD.id AND s.date=NEW.reversal_date AND s.reason=NEW.reversal_reason))
    BEGIN SELECT RAISE(ABORT,'STOCK_IMMUTABLE'); END;
  CREATE TRIGGER stock_no_delete BEFORE DELETE ON stock_movements BEGIN SELECT RAISE(ABORT,'STOCK_IMMUTABLE'); END;
`;
const STOCK_ACCOUNTS = Object.freeze([['153','Stoklar'],['159','Teslim bekleyen stok alışları'],['621','Satılan stok maliyeti']].map(Object.freeze));
const sha = value => createHash('sha256').update(value).digest('hex');

// Transform only this module's frozen registered v2 SQL. Existing databases are
// never used as a definition, and the v1/v2 registration hashes stay unchanged.
function registeredTable(name) {
  const start=SCHEMA_DDL_V2.indexOf(`CREATE TABLE ${name}(`);
  if(start<0)throw new Error('Registered migration table missing.');
  return SCHEMA_DDL_V2.slice(start,SCHEMA_DDL_V2.indexOf(';',start)+1);
}
const stockV3=registeredTable('stock_movements')
  .replace("('receipt','delivery','customer-return','reversal')","('receipt','delivery','customer-return','supplier-return','reversal')")
  .replace('delivery_id TEXT,reversal_of TEXT UNIQUE,',`delivery_id TEXT,receipt_id TEXT,reversal_of TEXT UNIQUE,
    original_receipt_cost INTEGER NOT NULL DEFAULT 0 CHECK(typeof(original_receipt_cost)='integer' AND original_receipt_cost>=0),
    valuation_variance INTEGER NOT NULL DEFAULT 0 CHECK(typeof(valuation_variance)='integer' AND valuation_variance>=-9223372036854775807),
    allocation_residual INTEGER NOT NULL DEFAULT 0 CHECK(typeof(allocation_residual)='integer' AND allocation_residual>=-9223372036854775807),`)
  .replace("kind IN ('receipt','delivery') AND net_credit=0 AND tax_credit=0 AND delivery_id IS NULL AND reversal_of IS NULL", "kind IN ('receipt','delivery') AND net_credit=0 AND tax_credit=0 AND delivery_id IS NULL AND receipt_id IS NULL AND original_receipt_cost=0 AND valuation_variance=0 AND allocation_residual=0 AND reversal_of IS NULL")
  .replace("kind='customer-return' AND net_credit>=0 AND tax_credit>=0 AND delivery_id IS NOT NULL AND reversal_of IS NULL", "kind='customer-return' AND net_credit>=0 AND tax_credit>=0 AND delivery_id IS NOT NULL AND receipt_id IS NULL AND original_receipt_cost=0 AND valuation_variance=0 AND allocation_residual=0 AND reversal_of IS NULL")
  .replace("(kind='reversal' AND", "(kind='supplier-return' AND net_credit>=0 AND tax_credit>=0 AND delivery_id IS NULL AND receipt_id IS NOT NULL AND reversal_of IS NULL AND valuation_variance=cost-original_receipt_cost AND allocation_residual=original_receipt_cost-net_credit) OR\n      (kind='reversal' AND")
  .replace('FOREIGN KEY(company_id,delivery_id)', 'FOREIGN KEY(company_id,receipt_id) REFERENCES stock_movements(company_id,id),FOREIGN KEY(company_id,delivery_id)');
const linesV3=registeredTable('stock_lines')
  .replace('delivery_line_id TEXT,original_line_id TEXT,',`delivery_line_id TEXT,receipt_line_id TEXT,original_line_id TEXT,
    original_receipt_cost INTEGER NOT NULL DEFAULT 0 CHECK(typeof(original_receipt_cost)='integer' AND original_receipt_cost>=-9223372036854775807),
    valuation_variance INTEGER NOT NULL DEFAULT 0 CHECK(typeof(valuation_variance)='integer' AND valuation_variance>=-9223372036854775807),
    allocation_residual INTEGER NOT NULL DEFAULT 0 CHECK(typeof(allocation_residual)='integer' AND allocation_residual>=-9223372036854775807),`)
  .replace('FOREIGN KEY(company_id,delivery_line_id)', 'FOREIGN KEY(company_id,receipt_line_id) REFERENCES stock_lines(company_id,id),FOREIGN KEY(company_id,delivery_line_id)');
const oldStockGuards=SCHEMA_DDL_V2.slice(SCHEMA_DDL_V2.indexOf('CREATE TRIGGER stock_initial_state'));
const stockGuardsV3=oldStockGuards
  .replace("NEW.kind='receipt' AND d.kind='purchase'", "NEW.kind IN ('receipt','supplier-return') AND d.kind='purchase'")
  .replace("NEW.kind IN ('customer-return','reversal')", "NEW.kind IN ('customer-return','supplier-return','reversal')")
  .replace("(NEW.kind='customer-return' AND NOT EXISTS", "(NEW.kind='supplier-return' AND NOT EXISTS(SELECT 1 FROM stock_movements s WHERE s.company_id=NEW.company_id AND s.id=NEW.receipt_id AND s.kind='receipt' AND s.status='posted' AND s.document_id=NEW.document_id AND NEW.date>=s.date)) OR\n    (NEW.kind='customer-return' AND NOT EXISTS")
  .replace('s.delivery_id IS NEW.delivery_id AND NEW.date>=s.date', 's.delivery_id IS NEW.delivery_id AND s.receipt_id IS NEW.receipt_id AND NEW.original_receipt_cost=s.original_receipt_cost AND NEW.valuation_variance=-s.valuation_variance AND NEW.allocation_residual=-s.allocation_residual AND NEW.date>=s.date')
  .replace('l.product_id=NEW.product_id AND\n    (', "l.product_id=NEW.product_id AND (s.kind IN ('supplier-return','reversal') OR (NEW.receipt_line_id IS NULL AND NEW.original_receipt_cost=0 AND NEW.valuation_variance=0 AND NEW.allocation_residual=0)) AND\n    (")
  .replace("(s.kind='reversal' AND EXISTS", `(s.kind='supplier-return' AND NEW.quantity_delta<0 AND NEW.value_delta<=0 AND NEW.net_credit>=0 AND NEW.tax_credit>=0 AND NEW.original_receipt_cost>=0 AND NEW.valuation_variance=(-NEW.value_delta)-NEW.original_receipt_cost AND NEW.allocation_residual=NEW.original_receipt_cost-NEW.net_credit AND NEW.delivery_line_id IS NULL AND NEW.original_line_id IS NULL AND EXISTS(SELECT 1 FROM stock_lines rl WHERE rl.company_id=NEW.company_id AND rl.id=NEW.receipt_line_id AND rl.movement_id=s.receipt_id AND rl.product_id=NEW.product_id AND rl.document_line_id=NEW.document_line_id)) OR\n     (s.kind='reversal' AND EXISTS`)
  .replace('ol.delivery_line_id IS NEW.delivery_line_id AND NEW.quantity_delta', 'ol.delivery_line_id IS NEW.delivery_line_id AND ol.receipt_line_id IS NEW.receipt_line_id AND NEW.original_receipt_cost=-ol.original_receipt_cost AND NEW.valuation_variance=-ol.valuation_variance AND NEW.allocation_residual=-ol.allocation_residual AND NEW.quantity_delta')
  .replaceAll('OLD.delivery_id IS NEW.delivery_id AND OLD.reversal_of', 'OLD.delivery_id IS NEW.delivery_id AND OLD.receipt_id IS NEW.receipt_id AND OLD.original_receipt_cost IS NEW.original_receipt_cost AND OLD.valuation_variance IS NEW.valuation_variance AND OLD.allocation_residual IS NEW.allocation_residual AND OLD.reversal_of')
  .replace('NEW.net_credit<>(SELECT SUM(net_credit)', 'NEW.original_receipt_cost<>(SELECT SUM(CASE WHEN original_receipt_cost<0 THEN -original_receipt_cost ELSE original_receipt_cost END) FROM stock_lines WHERE company_id=NEW.company_id AND movement_id=NEW.id) OR\n      NEW.valuation_variance<>(SELECT SUM(valuation_variance) FROM stock_lines WHERE company_id=NEW.company_id AND movement_id=NEW.id) OR NEW.allocation_residual<>(SELECT SUM(allocation_residual) FROM stock_lines WHERE company_id=NEW.company_id AND movement_id=NEW.id) OR\n      NEW.net_credit<>(SELECT SUM(net_credit)')
  .replace('NEW.cost>0 OR NEW.credit_total<>0', 'NEW.cost>0 OR NEW.credit_total<>0 OR NEW.valuation_variance<>0 OR NEW.allocation_residual<>0')
  .replace('NEW.cost=0 AND NEW.credit_total=0 AND NEW.journal_id', 'NEW.cost=0 AND NEW.credit_total=0 AND NEW.valuation_variance=0 AND NEW.allocation_residual=0 AND NEW.journal_id');
const SCHEMA_DDL_V3_STRUCTURE = `
  ${[...oldStockGuards.matchAll(/CREATE TRIGGER ([a-z_]+)/gu)].map(match=>`DROP TRIGGER ${match[1]};`).join('\n  ')}
  DROP TRIGGER schema_migration_no_update;DROP TRIGGER schema_migration_no_delete;
  DROP TABLE stock_lines;DROP TABLE stock_movements;DROP TABLE schema_migrations;
  ${stockV3}
  ${linesV3}
  CREATE INDEX stock_company_date ON stock_movements(company_id,date,seq);
  CREATE INDEX stock_document ON stock_movements(company_id,document_id);
  CREATE INDEX stock_product_lines ON stock_lines(company_id,product_id,movement_id);
  CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY CHECK(version IN (2,3)),from_version INTEGER NOT NULL,
    applied_at TEXT NOT NULL,ddl_sha256 TEXT NOT NULL CHECK(length(ddl_sha256)=64),legacy_sha256 TEXT NOT NULL CHECK(length(legacy_sha256)=64),
    CHECK((version=2 AND from_version=1) OR (version=3 AND from_version=2)));
  CREATE TABLE refunds(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,company_id TEXT NOT NULL REFERENCES companies(id),number TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('customer-refund','supplier-refund')),document_id TEXT NOT NULL,return_id TEXT NOT NULL,cash_account_id TEXT NOT NULL,date TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK(typeof(amount)='integer' AND amount>0),reason TEXT NOT NULL CHECK(typeof(reason)='text' AND length(trim(reason))>0),
    journal_id TEXT NOT NULL,source_journal_id TEXT NOT NULL,source_return_journal_id TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'posted' CHECK(status IN ('posted','reversed')),
    rule_version TEXT NOT NULL,created_at TEXT NOT NULL,created_by TEXT NOT NULL REFERENCES users(id),reversal_journal_id TEXT,reversal_date TEXT,reversal_reason TEXT,
    UNIQUE(company_id,id),UNIQUE(company_id,number),
    FOREIGN KEY(company_id,document_id) REFERENCES documents(company_id,id),FOREIGN KEY(company_id,return_id) REFERENCES stock_movements(company_id,id),
    FOREIGN KEY(company_id,cash_account_id) REFERENCES cash_accounts(company_id,id),FOREIGN KEY(company_id,journal_id) REFERENCES journals(company_id,id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(company_id,source_journal_id) REFERENCES journals(company_id,id),FOREIGN KEY(company_id,source_return_journal_id) REFERENCES journals(company_id,id),
    FOREIGN KEY(company_id,reversal_journal_id) REFERENCES journals(company_id,id));
  CREATE INDEX refund_document ON refunds(company_id,document_id,status,seq);
  CREATE INDEX refund_return ON refunds(company_id,return_id,status,seq);
  CREATE INDEX refund_cash ON refunds(company_id,cash_account_id,date,seq);
`;
const SCHEMA_DDL_V3_GUARDS = `
  ${stockGuardsV3}
  CREATE TRIGGER schema_migration_no_update BEFORE UPDATE ON schema_migrations BEGIN SELECT RAISE(ABORT,'MIGRATION_APPEND_ONLY'); END;
  CREATE TRIGGER schema_migration_no_delete BEFORE DELETE ON schema_migrations BEGIN SELECT RAISE(ABORT,'MIGRATION_APPEND_ONLY'); END;
  CREATE TRIGGER refund_initial_state BEFORE INSERT ON refunds WHEN NEW.status<>'posted' OR NEW.reversal_journal_id IS NOT NULL OR NEW.reversal_date IS NOT NULL OR NEW.reversal_reason IS NOT NULL
    BEGIN SELECT RAISE(ABORT,'INVALID_REVERSAL_STATE'); END;
  CREATE TRIGGER refund_source_binding BEFORE INSERT ON refunds WHEN NOT EXISTS(
    SELECT 1 FROM documents d JOIN stock_movements s ON s.company_id=d.company_id AND s.document_id=d.id WHERE d.company_id=NEW.company_id AND d.id=NEW.document_id AND d.status='posted' AND d.journal_id=NEW.source_journal_id AND
      s.id=NEW.return_id AND s.status='posted' AND s.journal_id=NEW.source_return_journal_id AND s.credit_total>0 AND NEW.date>=d.date AND NEW.date>=s.date AND
      ((NEW.kind='customer-refund' AND d.kind='sale' AND s.kind='customer-return') OR (NEW.kind='supplier-refund' AND d.kind='purchase' AND s.kind='supplier-return')))
    BEGIN SELECT RAISE(ABORT,'REFUND_SOURCE_SCOPE'); END;
  CREATE TRIGGER refund_source_budget BEFORE INSERT ON refunds WHEN
    NEW.amount>(SELECT s.credit_total-COALESCE((SELECT SUM(r.amount) FROM refunds r WHERE r.company_id=NEW.company_id AND r.return_id=NEW.return_id AND r.status='posted'),0) FROM stock_movements s WHERE s.company_id=NEW.company_id AND s.id=NEW.return_id) OR
    NEW.amount>(SELECT COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.company_id=d.company_id AND p.document_id=d.id AND p.status='posted'),0) -
      (d.total-COALESCE((SELECT SUM(s.credit_total) FROM stock_movements s WHERE s.company_id=d.company_id AND s.document_id=d.id AND s.kind IN ('customer-return','supplier-return') AND s.status='posted'),0)) -
      COALESCE((SELECT SUM(r.amount) FROM refunds r WHERE r.company_id=d.company_id AND r.document_id=d.id AND r.status='posted'),0) FROM documents d WHERE d.company_id=NEW.company_id AND d.id=NEW.document_id)
    BEGIN SELECT RAISE(ABORT,'REFUND_EXCEEDS_CREDIT'); END;
  CREATE TRIGGER refund_date_order BEFORE INSERT ON refunds WHEN
    EXISTS(SELECT 1 FROM payments p WHERE p.company_id=NEW.company_id AND p.document_id=NEW.document_id AND (p.date>NEW.date OR p.reversal_date>NEW.date)) OR
    EXISTS(SELECT 1 FROM stock_movements s WHERE s.company_id=NEW.company_id AND s.document_id=NEW.document_id AND (s.date>NEW.date OR s.reversal_date>NEW.date)) OR
    EXISTS(SELECT 1 FROM refunds r WHERE r.company_id=NEW.company_id AND (r.document_id=NEW.document_id OR r.cash_account_id=NEW.cash_account_id) AND (r.date>NEW.date OR r.reversal_date>NEW.date)) OR
    EXISTS(SELECT 1 FROM journal_lines l JOIN journals j ON j.company_id=l.company_id AND j.id=l.journal_id WHERE l.company_id=NEW.company_id AND l.cash_account_id=NEW.cash_account_id AND j.status='posted' AND j.date>NEW.date)
    BEGIN SELECT RAISE(ABORT,'REFUND_DATE_ORDER'); END;
  CREATE TRIGGER refund_no_delete BEFORE DELETE ON refunds BEGIN SELECT RAISE(ABORT,'SOURCE_IMMUTABLE'); END;
  CREATE TRIGGER refund_immutable BEFORE UPDATE ON refunds WHEN NOT(OLD.status='posted' AND NEW.status='reversed' AND
    OLD.seq IS NEW.seq AND OLD.id IS NEW.id AND OLD.company_id IS NEW.company_id AND OLD.number IS NEW.number AND OLD.kind IS NEW.kind AND OLD.document_id IS NEW.document_id AND OLD.return_id IS NEW.return_id AND OLD.cash_account_id IS NEW.cash_account_id AND OLD.date IS NEW.date AND OLD.amount IS NEW.amount AND OLD.reason IS NEW.reason AND OLD.journal_id IS NEW.journal_id AND OLD.source_journal_id IS NEW.source_journal_id AND OLD.source_return_journal_id IS NEW.source_return_journal_id AND OLD.rule_version IS NEW.rule_version AND OLD.created_at IS NEW.created_at AND OLD.created_by IS NEW.created_by AND
    typeof(NEW.reversal_reason)='text' AND length(trim(NEW.reversal_reason))>0 AND NEW.reversal_date>=OLD.date AND
    NOT EXISTS(SELECT 1 FROM refunds r WHERE r.company_id=OLD.company_id AND r.status='posted' AND r.seq>OLD.seq AND (r.document_id=OLD.document_id OR r.cash_account_id=OLD.cash_account_id)) AND
    NOT EXISTS(SELECT 1 FROM refunds r WHERE r.company_id=OLD.company_id AND (r.document_id=OLD.document_id OR r.cash_account_id=OLD.cash_account_id) AND (r.date>NEW.reversal_date OR r.reversal_date>NEW.reversal_date)) AND
    NOT EXISTS(SELECT 1 FROM payments p WHERE p.company_id=OLD.company_id AND p.document_id=OLD.document_id AND (p.date>NEW.reversal_date OR p.reversal_date>NEW.reversal_date)) AND
    NOT EXISTS(SELECT 1 FROM stock_movements s WHERE s.company_id=OLD.company_id AND s.document_id=OLD.document_id AND (s.date>NEW.reversal_date OR s.reversal_date>NEW.reversal_date)) AND
    NOT EXISTS(SELECT 1 FROM journal_lines l JOIN journals j ON j.company_id=l.company_id AND j.id=l.journal_id WHERE l.company_id=OLD.company_id AND l.cash_account_id=OLD.cash_account_id AND j.status='posted' AND j.date>NEW.reversal_date) AND
    EXISTS(SELECT 1 FROM journals j WHERE j.company_id=OLD.company_id AND j.id=NEW.reversal_journal_id AND j.status='posted' AND j.reversal_of=OLD.journal_id AND j.source_type='refund-reversal' AND j.source_id=OLD.id AND j.date=NEW.reversal_date))
    BEGIN SELECT RAISE(ABORT,'SOURCE_IMMUTABLE'); END;
  CREATE TRIGGER document_refund_dependency BEFORE UPDATE OF status ON documents WHEN NEW.status='reversed' AND EXISTS(
    SELECT 1 FROM refunds r WHERE r.company_id=OLD.company_id AND r.document_id=OLD.id AND (r.status='posted' OR r.date>NEW.reversal_date OR r.reversal_date>NEW.reversal_date))
    BEGIN SELECT RAISE(ABORT,'REFUND_DEPENDENCY'); END;
  CREATE TRIGGER stock_refund_dependency BEFORE INSERT ON stock_movements WHEN
    NEW.kind='reversal' AND EXISTS(SELECT 1 FROM refunds r WHERE r.company_id=NEW.company_id AND r.document_id=NEW.document_id AND r.status='posted')
    BEGIN SELECT RAISE(ABORT,'REFUND_DEPENDENCY'); END;
  CREATE TRIGGER stock_refund_date BEFORE INSERT ON stock_movements WHEN NEW.kind IN ('customer-return','supplier-return','reversal') AND EXISTS(
    SELECT 1 FROM refunds r WHERE r.company_id=NEW.company_id AND r.document_id=NEW.document_id AND (r.date>NEW.date OR r.reversal_date>NEW.date))
    BEGIN SELECT RAISE(ABORT,'REFUND_DATE_ORDER'); END;
  CREATE TRIGGER payment_refund_dependency BEFORE INSERT ON payments WHEN EXISTS(
    SELECT 1 FROM refunds r WHERE r.company_id=NEW.company_id AND ((r.document_id=NEW.document_id AND r.status='posted') OR ((r.document_id=NEW.document_id OR r.cash_account_id=NEW.cash_account_id) AND (r.date>NEW.date OR r.reversal_date>NEW.date))))
    BEGIN SELECT RAISE(ABORT,'REFUND_DEPENDENCY'); END;
  CREATE TRIGGER payment_refund_reversal_dependency BEFORE UPDATE OF status ON payments WHEN NEW.status='reversed' AND EXISTS(
    SELECT 1 FROM refunds r WHERE r.company_id=OLD.company_id AND ((r.document_id=OLD.document_id AND r.status='posted') OR ((r.document_id=OLD.document_id OR r.cash_account_id=OLD.cash_account_id) AND (r.date>NEW.reversal_date OR r.reversal_date>NEW.reversal_date))))
    BEGIN SELECT RAISE(ABORT,'REFUND_DEPENDENCY'); END;
  CREATE TRIGGER journal_refund_binding BEFORE UPDATE OF status ON journals WHEN NEW.status='posted' AND NEW.source_type IN ('refund','refund-reversal') AND NOT EXISTS(
    SELECT 1 FROM refunds r WHERE r.company_id=NEW.company_id AND r.id=NEW.source_id AND
      ((NEW.source_type='refund' AND r.journal_id=NEW.id AND r.date=NEW.date AND NEW.reversal_of IS NULL) OR
       (NEW.source_type='refund-reversal' AND r.status='posted' AND NEW.reversal_of=r.journal_id AND NEW.date>=r.date)))
    BEGIN SELECT RAISE(ABORT,'REFUND_JOURNAL_BINDING'); END;
  CREATE TRIGGER transfer_refund_date BEFORE INSERT ON transfers WHEN EXISTS(
    SELECT 1 FROM refunds r WHERE r.company_id=NEW.company_id AND r.cash_account_id IN (NEW.from_cash_account_id,NEW.to_cash_account_id) AND (r.date>NEW.date OR r.reversal_date>NEW.date))
    BEGIN SELECT RAISE(ABORT,'REFUND_DATE_ORDER'); END;
`;
const SCHEMA_DDL_V3=SCHEMA_DDL_V3_STRUCTURE+SCHEMA_DDL_V3_GUARDS;
const RETURN_ACCOUNTS=Object.freeze([['689','Stok iade değerleme farkları']].map(Object.freeze));

// Version four changes no registered financial/business table. The migration
// manifest is rebuilt solely to extend its version CHECK; its original rows,
// fingerprints and append-only controls remain exact. The four new tables form
// an immutable source graph, including reservation events without journals.
const SCHEMA_DDL_V4 = `
  DROP TRIGGER schema_migration_no_update;DROP TRIGGER schema_migration_no_delete;
  DROP TABLE schema_migrations;
  CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY CHECK(version IN (2,3,4)),from_version INTEGER NOT NULL,
    applied_at TEXT NOT NULL,ddl_sha256 TEXT NOT NULL CHECK(length(ddl_sha256)=64),legacy_sha256 TEXT NOT NULL CHECK(length(legacy_sha256)=64),
    CHECK((version=2 AND from_version=1) OR (version=3 AND from_version=2) OR (version=4 AND from_version=3)));
  CREATE TRIGGER schema_migration_no_update BEFORE UPDATE ON schema_migrations BEGIN SELECT RAISE(ABORT,'MIGRATION_APPEND_ONLY'); END;
  CREATE TRIGGER schema_migration_no_delete BEFORE DELETE ON schema_migrations BEGIN SELECT RAISE(ABORT,'MIGRATION_APPEND_ONLY'); END;
  CREATE TABLE orders(id TEXT PRIMARY KEY,company_id TEXT NOT NULL REFERENCES companies(id),number TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('sale','purchase')),party_id TEXT NOT NULL,date TEXT NOT NULL,expected_date TEXT NOT NULL CHECK(expected_date>=date),
    planned_net INTEGER NOT NULL CHECK(typeof(planned_net)='integer' AND planned_net>=0),
    planned_tax INTEGER NOT NULL CHECK(typeof(planned_tax)='integer' AND planned_tax>=0),
    planned_total INTEGER NOT NULL CHECK(typeof(planned_total)='integer' AND planned_total>0 AND planned_total=planned_net+planned_tax),
    rule_version TEXT NOT NULL,created_at TEXT NOT NULL,created_by TEXT NOT NULL REFERENCES users(id),
    UNIQUE(company_id,id),UNIQUE(company_id,number),FOREIGN KEY(company_id,party_id) REFERENCES parties(company_id,id));
  CREATE TABLE order_lines(id TEXT PRIMARY KEY,company_id TEXT NOT NULL REFERENCES companies(id),order_id TEXT NOT NULL,
    line_no INTEGER NOT NULL CHECK(typeof(line_no)='integer' AND line_no BETWEEN 1 AND 100),product_id TEXT NOT NULL,
    description TEXT NOT NULL CHECK(typeof(description)='text' AND length(trim(description)) BETWEEN 1 AND 200),
    quantity INTEGER NOT NULL CHECK(typeof(quantity)='integer' AND quantity>0),unit_price TEXT NOT NULL,tax_rate TEXT NOT NULL,
    planned_net INTEGER NOT NULL CHECK(typeof(planned_net)='integer' AND planned_net>=0),
    planned_tax INTEGER NOT NULL CHECK(typeof(planned_tax)='integer' AND planned_tax>=0),
    planned_total INTEGER NOT NULL CHECK(typeof(planned_total)='integer' AND planned_total=planned_net+planned_tax),
    UNIQUE(company_id,id),UNIQUE(company_id,order_id,id),UNIQUE(order_id,line_no),UNIQUE(order_id,product_id),
    FOREIGN KEY(company_id,order_id) REFERENCES orders(company_id,id),FOREIGN KEY(company_id,product_id) REFERENCES products(company_id,id));
  CREATE TABLE order_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,company_id TEXT NOT NULL REFERENCES companies(id),order_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('reserve','release','fulfill','fulfill-reversal','cancel')),date TEXT NOT NULL,reason TEXT,
    document_id TEXT,stock_movement_id TEXT,reversal_of TEXT UNIQUE,created_at TEXT NOT NULL,created_by TEXT NOT NULL REFERENCES users(id),
    UNIQUE(company_id,id),UNIQUE(company_id,order_id,id),UNIQUE(company_id,stock_movement_id),
    CHECK((kind IN ('reserve','release','cancel') AND document_id IS NULL AND stock_movement_id IS NULL AND reversal_of IS NULL AND typeof(reason)='text' AND length(trim(reason)) BETWEEN 1 AND 240) OR
      (kind='fulfill' AND document_id IS NOT NULL AND stock_movement_id IS NOT NULL AND reversal_of IS NULL) OR
      (kind='fulfill-reversal' AND document_id IS NOT NULL AND stock_movement_id IS NOT NULL AND reversal_of IS NOT NULL AND typeof(reason)='text' AND length(trim(reason)) BETWEEN 1 AND 240)),
    FOREIGN KEY(company_id,order_id) REFERENCES orders(company_id,id),FOREIGN KEY(company_id,document_id) REFERENCES documents(company_id,id),
    FOREIGN KEY(company_id,stock_movement_id) REFERENCES stock_movements(company_id,id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(company_id,order_id,reversal_of) REFERENCES order_events(company_id,order_id,id));
  CREATE TABLE order_event_lines(id TEXT PRIMARY KEY,company_id TEXT NOT NULL REFERENCES companies(id),event_id TEXT NOT NULL,order_line_id TEXT NOT NULL,
    line_no INTEGER NOT NULL CHECK(typeof(line_no)='integer' AND line_no BETWEEN 1 AND 100),
    quantity_delta INTEGER NOT NULL CHECK(typeof(quantity_delta)='integer' AND quantity_delta>=-9223372036854775807),
    reservation_delta INTEGER NOT NULL CHECK(typeof(reservation_delta)='integer' AND reservation_delta>=-9223372036854775807),
    document_id TEXT,document_line_id TEXT REFERENCES document_lines(id),stock_movement_id TEXT,stock_line_id TEXT,
    UNIQUE(company_id,id),UNIQUE(event_id,line_no),UNIQUE(event_id,order_line_id),UNIQUE(event_id,document_line_id),UNIQUE(event_id,stock_line_id),
    CHECK((document_id IS NULL AND document_line_id IS NULL AND stock_movement_id IS NULL AND stock_line_id IS NULL) OR
      (document_id IS NOT NULL AND document_line_id IS NOT NULL AND stock_movement_id IS NOT NULL AND stock_line_id IS NOT NULL)),
    FOREIGN KEY(company_id,event_id) REFERENCES order_events(company_id,id),FOREIGN KEY(company_id,order_line_id) REFERENCES order_lines(company_id,id),
    FOREIGN KEY(company_id,document_id) REFERENCES documents(company_id,id),
    FOREIGN KEY(company_id,stock_movement_id) REFERENCES stock_movements(company_id,id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(company_id,stock_line_id) REFERENCES stock_lines(company_id,id) DEFERRABLE INITIALLY DEFERRED);
  CREATE INDEX order_company_date ON orders(company_id,date);
  CREATE INDEX order_party ON orders(company_id,party_id);
  CREATE INDEX order_line_product ON order_lines(company_id,product_id,order_id);
  CREATE INDEX order_event_order ON order_events(company_id,order_id,date,seq);
  CREATE UNIQUE INDEX order_fulfill_document ON order_events(company_id,document_id) WHERE kind='fulfill';
  CREATE UNIQUE INDEX order_single_cancel ON order_events(company_id,order_id) WHERE kind='cancel';
  CREATE INDEX order_event_line_source ON order_event_lines(company_id,order_line_id,event_id);
  CREATE TRIGGER order_no_update BEFORE UPDATE ON orders BEGIN SELECT RAISE(ABORT,'ORDER_IMMUTABLE'); END;
  CREATE TRIGGER order_no_delete BEFORE DELETE ON orders BEGIN SELECT RAISE(ABORT,'ORDER_IMMUTABLE'); END;
  CREATE TRIGGER order_line_no_update BEFORE UPDATE ON order_lines BEGIN SELECT RAISE(ABORT,'ORDER_IMMUTABLE'); END;
  CREATE TRIGGER order_line_no_delete BEFORE DELETE ON order_lines BEGIN SELECT RAISE(ABORT,'ORDER_IMMUTABLE'); END;
  CREATE TRIGGER order_event_no_update BEFORE UPDATE ON order_events BEGIN SELECT RAISE(ABORT,'ORDER_IMMUTABLE'); END;
  CREATE TRIGGER order_event_no_delete BEFORE DELETE ON order_events BEGIN SELECT RAISE(ABORT,'ORDER_IMMUTABLE'); END;
  CREATE TRIGGER order_event_line_no_update BEFORE UPDATE ON order_event_lines BEGIN SELECT RAISE(ABORT,'ORDER_IMMUTABLE'); END;
  CREATE TRIGGER order_event_line_no_delete BEFORE DELETE ON order_event_lines BEGIN SELECT RAISE(ABORT,'ORDER_IMMUTABLE'); END;
  CREATE TRIGGER order_line_no_late_insert BEFORE INSERT ON order_lines WHEN EXISTS(
    SELECT 1 FROM audit a WHERE a.company_id=NEW.company_id AND a.entity_type='order' AND a.entity_id=NEW.order_id)
    BEGIN SELECT RAISE(ABORT,'ORDER_IMMUTABLE'); END;
  CREATE TRIGGER order_event_line_no_late_insert BEFORE INSERT ON order_event_lines WHEN EXISTS(
    SELECT 1 FROM audit a WHERE a.company_id=NEW.company_id AND a.entity_type='order-event' AND a.entity_id=NEW.event_id)
    BEGIN SELECT RAISE(ABORT,'ORDER_IMMUTABLE'); END;
  CREATE TRIGGER order_source_scope BEFORE INSERT ON orders WHEN NOT EXISTS(
    SELECT 1 FROM parties p WHERE p.company_id=NEW.company_id AND p.id=NEW.party_id AND
      ((NEW.kind='sale' AND p.kind IN ('customer','both')) OR (NEW.kind='purchase' AND p.kind IN ('supplier','both'))))
    BEGIN SELECT RAISE(ABORT,'ORDER_SOURCE_SCOPE'); END;
  CREATE TRIGGER order_period_guard BEFORE INSERT ON orders WHEN NOT EXISTS(
    SELECT 1 FROM periods p WHERE p.company_id=NEW.company_id AND p.status='open' AND NEW.date BETWEEN p.start_date AND p.end_date)
    BEGIN SELECT RAISE(ABORT,'PERIOD_CLOSED'); END;
  CREATE TRIGGER order_event_period_guard BEFORE INSERT ON order_events WHEN NOT EXISTS(
    SELECT 1 FROM periods p WHERE p.company_id=NEW.company_id AND p.status='open' AND NEW.date BETWEEN p.start_date AND p.end_date)
    BEGIN SELECT RAISE(ABORT,'PERIOD_CLOSED'); END;
  CREATE TRIGGER order_event_date_order BEFORE INSERT ON order_events WHEN NEW.date<(SELECT o.date FROM orders o WHERE o.company_id=NEW.company_id AND o.id=NEW.order_id) OR EXISTS(
    SELECT 1 FROM order_events e WHERE e.company_id=NEW.company_id AND e.order_id=NEW.order_id AND e.date>NEW.date)
    BEGIN SELECT RAISE(ABORT,'ORDER_DATE_ORDER'); END;
  CREATE TRIGGER order_event_open BEFORE INSERT ON order_events WHEN NEW.kind<>'fulfill-reversal' AND EXISTS(
    SELECT 1 FROM order_events e WHERE e.company_id=NEW.company_id AND e.order_id=NEW.order_id AND e.kind='cancel')
    BEGIN SELECT RAISE(ABORT,'ORDER_CLOSED'); END;
  CREATE TRIGGER order_event_kind BEFORE INSERT ON order_events WHEN NEW.kind IN ('reserve','release') AND (SELECT o.kind FROM orders o WHERE o.company_id=NEW.company_id AND o.id=NEW.order_id)<>'sale'
    BEGIN SELECT RAISE(ABORT,'ORDER_KIND'); END;
  CREATE TRIGGER order_event_source BEFORE INSERT ON order_events WHEN
    (NEW.kind='fulfill' AND NOT EXISTS(SELECT 1 FROM orders o JOIN documents d ON d.company_id=o.company_id AND d.kind=o.kind AND d.party_id=o.party_id AND d.date=NEW.date AND d.status='posted' WHERE o.company_id=NEW.company_id AND o.id=NEW.order_id AND d.id=NEW.document_id)) OR
    (NEW.kind='fulfill' AND EXISTS(SELECT 1 FROM stock_movements s WHERE s.id=NEW.stock_movement_id AND NOT(s.company_id=NEW.company_id AND s.document_id=NEW.document_id AND s.date=NEW.date AND s.status='posted' AND s.kind=(SELECT CASE kind WHEN 'sale' THEN 'delivery' ELSE 'receipt' END FROM orders WHERE company_id=NEW.company_id AND id=NEW.order_id)))) OR
    (NEW.kind='fulfill-reversal' AND NOT EXISTS(SELECT 1 FROM order_events e JOIN documents d ON d.company_id=e.company_id AND d.id=e.document_id JOIN stock_movements s ON s.company_id=e.company_id AND s.reversal_of=e.stock_movement_id WHERE e.company_id=NEW.company_id AND e.order_id=NEW.order_id AND e.id=NEW.reversal_of AND e.kind='fulfill' AND e.document_id=NEW.document_id AND NEW.date>=e.date AND d.status='reversed' AND d.reversal_date=NEW.date AND s.id=NEW.stock_movement_id AND s.kind='reversal' AND s.status='posted' AND s.date=NEW.date))
    BEGIN SELECT RAISE(ABORT,'ORDER_SOURCE_SCOPE'); END;
  CREATE TRIGGER order_fulfillment_latest BEFORE INSERT ON order_events WHEN NEW.kind='fulfill-reversal' AND EXISTS(
    SELECT 1 FROM order_events e WHERE e.company_id=NEW.company_id AND e.order_id=NEW.order_id AND e.kind='fulfill' AND e.seq>(SELECT seq FROM order_events WHERE company_id=NEW.company_id AND id=NEW.reversal_of) AND NOT EXISTS(SELECT 1 FROM order_events r WHERE r.company_id=e.company_id AND r.reversal_of=e.id))
    BEGIN SELECT RAISE(ABORT,'ORDER_FULFILLMENT_NOT_LATEST'); END;
  CREATE TRIGGER order_event_line_scope BEFORE INSERT ON order_event_lines WHEN NOT EXISTS(
    SELECT 1 FROM order_events e JOIN order_lines l ON l.company_id=e.company_id AND l.order_id=e.order_id WHERE e.company_id=NEW.company_id AND e.id=NEW.event_id AND l.id=NEW.order_line_id AND
      ((e.kind='reserve' AND NEW.quantity_delta=0 AND NEW.reservation_delta>0 AND NEW.document_id IS NULL) OR
       (e.kind IN ('release','cancel') AND NEW.quantity_delta=0 AND NEW.reservation_delta<0 AND NEW.document_id IS NULL) OR
       (e.kind='fulfill' AND NEW.quantity_delta>0 AND NEW.reservation_delta<=0 AND NEW.reservation_delta>=-NEW.quantity_delta AND NEW.document_id=e.document_id AND NEW.stock_movement_id=e.stock_movement_id) OR
       (e.kind='fulfill-reversal' AND NEW.quantity_delta<0 AND NEW.reservation_delta=0 AND NEW.document_id=e.document_id AND NEW.stock_movement_id=e.stock_movement_id AND EXISTS(SELECT 1 FROM order_event_lines ol WHERE ol.company_id=e.company_id AND ol.event_id=e.reversal_of AND ol.order_line_id=l.id AND ol.quantity_delta=-NEW.quantity_delta AND ol.document_line_id=NEW.document_line_id))))
    BEGIN SELECT RAISE(ABORT,'ORDER_SOURCE_SCOPE'); END;
  CREATE TRIGGER order_event_line_document BEFORE INSERT ON order_event_lines WHEN NEW.document_id IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM document_lines d JOIN order_lines l ON l.company_id=NEW.company_id AND l.id=NEW.order_line_id WHERE d.id=NEW.document_line_id AND d.document_id=NEW.document_id AND d.product_id=l.product_id AND d.description=l.description AND d.unit_price=l.unit_price AND d.tax_rate=l.tax_rate AND
      CAST(replace(d.quantity,'.','') AS INTEGER)=CASE WHEN NEW.quantity_delta<0 THEN -NEW.quantity_delta ELSE NEW.quantity_delta END)
    BEGIN SELECT RAISE(ABORT,'ORDER_LINE_SOURCE_SCOPE'); END;
  CREATE TRIGGER order_event_line_stock BEFORE INSERT ON order_event_lines WHEN NEW.stock_line_id IS NOT NULL AND EXISTS(
    SELECT 1 FROM stock_lines s WHERE s.id=NEW.stock_line_id AND NOT(s.company_id=NEW.company_id AND s.movement_id=NEW.stock_movement_id AND s.document_line_id=NEW.document_line_id AND s.product_id=(SELECT product_id FROM order_lines WHERE company_id=NEW.company_id AND id=NEW.order_line_id) AND
      s.quantity_delta=CASE WHEN (SELECT kind FROM orders WHERE company_id=NEW.company_id AND id=(SELECT order_id FROM order_events WHERE company_id=NEW.company_id AND id=NEW.event_id))='sale' THEN -NEW.quantity_delta ELSE NEW.quantity_delta END))
    BEGIN SELECT RAISE(ABORT,'ORDER_LINE_SOURCE_SCOPE'); END;
  CREATE TRIGGER order_event_line_budget BEFORE INSERT ON order_event_lines WHEN
    NEW.quantity_delta+COALESCE((SELECT SUM(quantity_delta) FROM order_event_lines WHERE company_id=NEW.company_id AND order_line_id=NEW.order_line_id),0)>(SELECT quantity FROM order_lines WHERE company_id=NEW.company_id AND id=NEW.order_line_id) OR
    NEW.quantity_delta+COALESCE((SELECT SUM(quantity_delta) FROM order_event_lines WHERE company_id=NEW.company_id AND order_line_id=NEW.order_line_id),0)<0 OR
    NEW.reservation_delta+COALESCE((SELECT SUM(reservation_delta) FROM order_event_lines WHERE company_id=NEW.company_id AND order_line_id=NEW.order_line_id),0)<0 OR
    NEW.reservation_delta+COALESCE((SELECT SUM(reservation_delta) FROM order_event_lines WHERE company_id=NEW.company_id AND order_line_id=NEW.order_line_id),0)>(SELECT quantity FROM order_lines WHERE company_id=NEW.company_id AND id=NEW.order_line_id)-NEW.quantity_delta-COALESCE((SELECT SUM(quantity_delta) FROM order_event_lines WHERE company_id=NEW.company_id AND order_line_id=NEW.order_line_id),0)
    BEGIN SELECT RAISE(ABORT,'ORDER_QUANTITY_EXCEEDED'); END;
  CREATE TRIGGER order_reservation_available BEFORE INSERT ON order_event_lines WHEN NEW.reservation_delta>0 AND
    NEW.reservation_delta+COALESCE((SELECT SUM(el.reservation_delta) FROM order_event_lines el JOIN order_lines ol ON ol.company_id=el.company_id AND ol.id=el.order_line_id WHERE el.company_id=NEW.company_id AND ol.product_id=(SELECT product_id FROM order_lines WHERE company_id=NEW.company_id AND id=NEW.order_line_id)),0)>
    COALESCE((SELECT sl.quantity_after FROM stock_lines sl JOIN stock_movements s ON s.company_id=sl.company_id AND s.id=sl.movement_id WHERE sl.company_id=NEW.company_id AND sl.product_id=(SELECT product_id FROM order_lines WHERE company_id=NEW.company_id AND id=NEW.order_line_id) ORDER BY s.seq DESC LIMIT 1),0)
    BEGIN SELECT RAISE(ABORT,'INSUFFICIENT_AVAILABLE_STOCK'); END;
  CREATE TRIGGER order_event_line_product_date BEFORE INSERT ON order_event_lines WHEN EXISTS(
    SELECT 1 FROM stock_lines sl JOIN stock_movements s ON s.company_id=sl.company_id AND s.id=sl.movement_id WHERE sl.company_id=NEW.company_id AND sl.product_id=(SELECT product_id FROM order_lines WHERE company_id=NEW.company_id AND id=NEW.order_line_id) AND s.date>(SELECT date FROM order_events WHERE company_id=NEW.company_id AND id=NEW.event_id)) OR EXISTS(
    SELECT 1 FROM order_event_lines el JOIN order_lines ol ON ol.company_id=el.company_id AND ol.id=el.order_line_id JOIN order_events e ON e.company_id=el.company_id AND e.id=el.event_id WHERE el.company_id=NEW.company_id AND ol.product_id=(SELECT product_id FROM order_lines WHERE company_id=NEW.company_id AND id=NEW.order_line_id) AND e.date>(SELECT date FROM order_events WHERE company_id=NEW.company_id AND id=NEW.event_id))
    BEGIN SELECT RAISE(ABORT,'ORDER_DATE_ORDER'); END;
  CREATE TRIGGER stock_order_reservation_floor BEFORE INSERT ON stock_lines WHEN NEW.quantity_after<COALESCE((
    SELECT SUM(el.reservation_delta) FROM order_event_lines el JOIN order_lines ol ON ol.company_id=el.company_id AND ol.id=el.order_line_id WHERE el.company_id=NEW.company_id AND ol.product_id=NEW.product_id),0)
    BEGIN SELECT RAISE(ABORT,'INSUFFICIENT_AVAILABLE_STOCK'); END;
  CREATE TRIGGER stock_order_event_date BEFORE INSERT ON stock_lines WHEN EXISTS(
    SELECT 1 FROM order_event_lines el JOIN order_lines ol ON ol.company_id=el.company_id AND ol.id=el.order_line_id JOIN order_events e ON e.company_id=el.company_id AND e.id=el.event_id WHERE el.company_id=NEW.company_id AND ol.product_id=NEW.product_id AND e.date>(SELECT date FROM stock_movements WHERE company_id=NEW.company_id AND id=NEW.movement_id))
    BEGIN SELECT RAISE(ABORT,'ORDER_DATE_ORDER'); END;
  CREATE TRIGGER stock_order_line_source BEFORE INSERT ON stock_lines WHEN EXISTS(
    SELECT 1 FROM order_event_lines el JOIN order_lines ol ON ol.company_id=el.company_id AND ol.id=el.order_line_id JOIN order_events e ON e.company_id=el.company_id AND e.id=el.event_id JOIN orders o ON o.company_id=e.company_id AND o.id=e.order_id WHERE el.stock_line_id=NEW.id AND NOT(el.company_id=NEW.company_id AND el.stock_movement_id=NEW.movement_id AND el.document_line_id=NEW.document_line_id AND ol.product_id=NEW.product_id AND e.kind='fulfill' AND e.date=(SELECT date FROM stock_movements WHERE company_id=NEW.company_id AND id=NEW.movement_id) AND NEW.quantity_delta=CASE o.kind WHEN 'sale' THEN -el.quantity_delta ELSE el.quantity_delta END))
    BEGIN SELECT RAISE(ABORT,'ORDER_LINE_SOURCE_SCOPE'); END;
`;

// Version five extends only the manifest and adds private access sources.
// The registered v1-v4 definitions above remain byte-for-byte unchanged.
const SCHEMA_DDL_V5 = `
  DROP TRIGGER schema_migration_no_update;DROP TRIGGER schema_migration_no_delete;
  DROP TABLE schema_migrations;
  CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY CHECK(version IN (2,3,4,5)),from_version INTEGER NOT NULL,
    applied_at TEXT NOT NULL,ddl_sha256 TEXT NOT NULL CHECK(length(ddl_sha256)=64),legacy_sha256 TEXT NOT NULL CHECK(length(legacy_sha256)=64),
    CHECK((version=2 AND from_version=1) OR (version=3 AND from_version=2) OR (version=4 AND from_version=3) OR (version=5 AND from_version=4)));
  CREATE TRIGGER schema_migration_no_update BEFORE UPDATE ON schema_migrations BEGIN SELECT RAISE(ABORT,'MIGRATION_APPEND_ONLY'); END;
  CREATE TRIGGER schema_migration_no_delete BEFORE DELETE ON schema_migrations BEGIN SELECT RAISE(ABORT,'MIGRATION_APPEND_ONLY'); END;
  CREATE TABLE access_security(user_id TEXT PRIMARY KEY REFERENCES users(id),
    auth_version INTEGER NOT NULL CHECK(typeof(auth_version)='integer' AND auth_version>=0),
    credential_digest TEXT NOT NULL CHECK(typeof(credential_digest)='text' AND length(credential_digest)=64 AND credential_digest NOT GLOB '*[^a-f0-9]*'));
  CREATE TABLE access_baselines(tenant_id TEXT PRIMARY KEY REFERENCES tenants(id),
    audit_anchor_id INTEGER NOT NULL CHECK(typeof(audit_anchor_id)='integer' AND audit_anchor_id>=0),
    snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),created_at TEXT NOT NULL);
  CREATE TABLE access_events(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL REFERENCES tenants(id),
    actor_id TEXT NOT NULL REFERENCES users(id),target_user_id TEXT NOT NULL REFERENCES users(id),company_id TEXT REFERENCES companies(id),
    action TEXT NOT NULL CHECK(action IN ('user.create','user.update','membership.set','user.password.reset','user.sessions.revoke','account.password.change','account.sessions.revoke')),
    reason TEXT NOT NULL CHECK(typeof(reason)='text' AND length(trim(reason)) BETWEEN 1 AND 200),
    previous_revision INTEGER NOT NULL CHECK(typeof(previous_revision)='integer' AND previous_revision>=-1),
    next_revision INTEGER NOT NULL CHECK(typeof(next_revision)='integer' AND next_revision>=0 AND next_revision=previous_revision+1),
    before_state TEXT CHECK(before_state IS NULL OR json_valid(before_state)),after_state TEXT NOT NULL CHECK(json_valid(after_state)),
    credential_digest TEXT NOT NULL CHECK(typeof(credential_digest)='text' AND length(credential_digest)=64 AND credential_digest NOT GLOB '*[^a-f0-9]*'),
    occurred_at TEXT NOT NULL,
    CHECK((action='user.create' AND previous_revision=-1 AND before_state IS NULL) OR (action<>'user.create' AND previous_revision>=0 AND before_state IS NOT NULL)),
    CHECK((action='membership.set' AND company_id IS NOT NULL) OR (action<>'membership.set' AND company_id IS NULL)));
  CREATE TABLE access_receipts(tenant_id TEXT NOT NULL REFERENCES tenants(id),user_id TEXT NOT NULL REFERENCES users(id),
    action TEXT NOT NULL CHECK(action IN ('user.create','user.password.reset','account.password.change')),key TEXT NOT NULL,
    target_user_id TEXT NOT NULL REFERENCES users(id),
    payload_hash TEXT NOT NULL CHECK(typeof(payload_hash)='text' AND length(payload_hash)=64 AND payload_hash NOT GLOB '*[^a-f0-9]*'),
    public_input TEXT NOT NULL CHECK(json_valid(public_input)),response TEXT NOT NULL CHECK(json_valid(response)),created_at TEXT NOT NULL,
    PRIMARY KEY(tenant_id,user_id,action,key));
  CREATE INDEX access_event_tenant ON access_events(tenant_id,occurred_at,id);
  CREATE UNIQUE INDEX access_event_target ON access_events(tenant_id,target_user_id,next_revision);
  CREATE TRIGGER access_user_identity_immutable BEFORE UPDATE OF id,tenant_id,username ON users
    WHEN OLD.id IS NOT NEW.id OR OLD.tenant_id IS NOT NEW.tenant_id OR OLD.username IS NOT NEW.username
    BEGIN SELECT RAISE(ABORT,'USER_IDENTITY_IMMUTABLE'); END;
  CREATE TRIGGER access_user_no_delete BEFORE DELETE ON users BEGIN SELECT RAISE(ABORT,'USER_IDENTITY_IMMUTABLE'); END;
  CREATE TRIGGER access_security_identity_immutable BEFORE UPDATE OF user_id ON access_security
    WHEN OLD.user_id IS NOT NEW.user_id BEGIN SELECT RAISE(ABORT,'ACCESS_SECURITY_IDENTITY_IMMUTABLE'); END;
  CREATE TRIGGER access_security_epoch_transition BEFORE UPDATE ON access_security
    WHEN NEW.auth_version<>OLD.auth_version+1 BEGIN SELECT RAISE(ABORT,'ACCESS_EPOCH_TRANSITION'); END;
  CREATE TRIGGER access_security_no_delete BEFORE DELETE ON access_security BEGIN SELECT RAISE(ABORT,'ACCESS_SECURITY_IDENTITY_IMMUTABLE'); END;
  CREATE TRIGGER access_baseline_no_update BEFORE UPDATE ON access_baselines BEGIN SELECT RAISE(ABORT,'ACCESS_SOURCE_IMMUTABLE'); END;
  CREATE TRIGGER access_baseline_no_delete BEFORE DELETE ON access_baselines BEGIN SELECT RAISE(ABORT,'ACCESS_SOURCE_IMMUTABLE'); END;
  CREATE TRIGGER access_event_scope BEFORE INSERT ON access_events
    WHEN (SELECT tenant_id FROM users WHERE id=NEW.actor_id) IS NOT NEW.tenant_id OR
      (SELECT tenant_id FROM users WHERE id=NEW.target_user_id) IS NOT NEW.tenant_id OR
      (NEW.company_id IS NOT NULL AND (SELECT tenant_id FROM companies WHERE id=NEW.company_id) IS NOT NEW.tenant_id)
    BEGIN SELECT RAISE(ABORT,'ACCESS_TENANT_SCOPE'); END;
  CREATE TRIGGER access_event_no_update BEFORE UPDATE ON access_events BEGIN SELECT RAISE(ABORT,'ACCESS_SOURCE_IMMUTABLE'); END;
  CREATE TRIGGER access_event_no_delete BEFORE DELETE ON access_events BEGIN SELECT RAISE(ABORT,'ACCESS_SOURCE_IMMUTABLE'); END;
  CREATE TRIGGER access_receipt_scope BEFORE INSERT ON access_receipts
    WHEN (SELECT tenant_id FROM users WHERE id=NEW.user_id) IS NOT NEW.tenant_id OR
      (SELECT tenant_id FROM users WHERE id=NEW.target_user_id) IS NOT NEW.tenant_id
    BEGIN SELECT RAISE(ABORT,'ACCESS_TENANT_SCOPE'); END;
  CREATE TRIGGER access_receipt_no_update BEFORE UPDATE ON access_receipts BEGIN SELECT RAISE(ABORT,'ACCESS_RECEIPT_IMMUTABLE'); END;
  CREATE TRIGGER access_receipt_no_delete BEFORE DELETE ON access_receipts BEGIN SELECT RAISE(ABORT,'ACCESS_RECEIPT_IMMUTABLE'); END;
`;

// Version six adds immutable reconciliation and closing sources. All registered
// v1-v5 DDL and their original migration hashes remain unchanged.
const fixedBalanceCheck = column => `typeof(${column})='text' AND length(${column})>=4 AND
    ${column} NOT GLOB '*[^0-9.-]*' AND substr(${column},-3,1)='.' AND
    length(${column})-length(replace(${column},'.',''))=1 AND instr(substr(${column},2),'-')=0 AND
    ((substr(${column},1,1)='0' AND substr(${column},2,1)='.') OR
     (substr(${column},1,1) BETWEEN '1' AND '9') OR
     (substr(${column},1,2)='-0' AND substr(${column},3,1)='.' AND ${column}<>'-0.00') OR
     (substr(${column},1,1)='-' AND substr(${column},2,1) BETWEEN '1' AND '9'))`;
const SCHEMA_DDL_V6 = `
  DROP TRIGGER schema_migration_no_update;DROP TRIGGER schema_migration_no_delete;
  DROP TABLE schema_migrations;
  CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY CHECK(version IN (2,3,4,5,6)),from_version INTEGER NOT NULL,
    applied_at TEXT NOT NULL,ddl_sha256 TEXT NOT NULL CHECK(length(ddl_sha256)=64),legacy_sha256 TEXT NOT NULL CHECK(length(legacy_sha256)=64),
    CHECK((version=2 AND from_version=1) OR (version=3 AND from_version=2) OR (version=4 AND from_version=3) OR (version=5 AND from_version=4) OR (version=6 AND from_version=5)));
  CREATE TRIGGER schema_migration_no_update BEFORE UPDATE ON schema_migrations BEGIN SELECT RAISE(ABORT,'MIGRATION_APPEND_ONLY'); END;
  CREATE TRIGGER schema_migration_no_delete BEFORE DELETE ON schema_migrations BEGIN SELECT RAISE(ABORT,'MIGRATION_APPEND_ONLY'); END;
  CREATE TABLE reconciliation_baselines(company_id TEXT PRIMARY KEY REFERENCES companies(id),
    audit_anchor_id INTEGER NOT NULL CHECK(typeof(audit_anchor_id)='integer' AND audit_anchor_id>=0),
    snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),created_at TEXT NOT NULL);
  CREATE TABLE reconciliations(id TEXT PRIMARY KEY,company_id TEXT NOT NULL REFERENCES companies(id),
    kind TEXT NOT NULL CHECK(kind IN ('party','cash')),party_id TEXT,cash_account_id TEXT,as_of TEXT NOT NULL,
    declared_balance TEXT NOT NULL CHECK(${fixedBalanceCheck('declared_balance')}),
    ledger_balance TEXT NOT NULL CHECK(${fixedBalanceCheck('ledger_balance')}),
    difference TEXT NOT NULL CHECK(${fixedBalanceCheck('difference')}),
    source_snapshot TEXT NOT NULL CHECK(json_valid(source_snapshot)),
    source_digest TEXT NOT NULL CHECK(typeof(source_digest)='text' AND length(source_digest)=64 AND source_digest NOT GLOB '*[^a-f0-9]*'),
    audit_anchor_id INTEGER NOT NULL CHECK(typeof(audit_anchor_id)='integer' AND audit_anchor_id>=0),
    reason TEXT NOT NULL CHECK(typeof(reason)='text' AND length(trim(reason)) BETWEEN 1 AND 200),
    created_at TEXT NOT NULL,created_by TEXT NOT NULL REFERENCES users(id),UNIQUE(company_id,id),
    CHECK((kind='party' AND party_id IS NOT NULL AND cash_account_id IS NULL) OR
      (kind='cash' AND party_id IS NULL AND cash_account_id IS NOT NULL)),
    FOREIGN KEY(company_id,party_id) REFERENCES parties(company_id,id),
    FOREIGN KEY(company_id,cash_account_id) REFERENCES cash_accounts(company_id,id));
  CREATE TABLE reconciliation_events(id TEXT PRIMARY KEY,company_id TEXT NOT NULL REFERENCES companies(id),reconciliation_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('confirm','void')),
    reason TEXT NOT NULL CHECK(typeof(reason)='text' AND length(trim(reason)) BETWEEN 1 AND 200),
    source_digest TEXT NOT NULL CHECK(typeof(source_digest)='text' AND length(source_digest)=64 AND source_digest NOT GLOB '*[^a-f0-9]*'),
    audit_anchor_id INTEGER NOT NULL CHECK(typeof(audit_anchor_id)='integer' AND audit_anchor_id>=0),
    created_at TEXT NOT NULL,created_by TEXT NOT NULL REFERENCES users(id),UNIQUE(company_id,id),UNIQUE(reconciliation_id,kind),
    FOREIGN KEY(company_id,reconciliation_id) REFERENCES reconciliations(company_id,id));
  CREATE TABLE period_close_reviews(id TEXT PRIMARY KEY,company_id TEXT NOT NULL REFERENCES companies(id),period_id TEXT NOT NULL UNIQUE REFERENCES periods(id),
    reason TEXT NOT NULL CHECK(typeof(reason)='text' AND length(trim(reason)) BETWEEN 1 AND 200),
    readiness_snapshot TEXT NOT NULL CHECK(json_valid(readiness_snapshot)),
    readiness_digest TEXT NOT NULL CHECK(typeof(readiness_digest)='text' AND length(readiness_digest)=64 AND readiness_digest NOT GLOB '*[^a-f0-9]*'),
    audit_anchor_id INTEGER NOT NULL CHECK(typeof(audit_anchor_id)='integer' AND audit_anchor_id>=0),
    created_at TEXT NOT NULL,created_by TEXT NOT NULL REFERENCES users(id),UNIQUE(company_id,id));
  CREATE INDEX reconciliation_company_date ON reconciliations(company_id,as_of,id);
  CREATE INDEX reconciliation_party ON reconciliations(company_id,party_id,as_of);
  CREATE INDEX reconciliation_cash ON reconciliations(company_id,cash_account_id,as_of);
  CREATE INDEX reconciliation_event_source ON reconciliation_events(company_id,reconciliation_id,audit_anchor_id,id);
  CREATE INDEX period_review_company ON period_close_reviews(company_id,period_id);
  CREATE TRIGGER reconciliation_baseline_no_update BEFORE UPDATE ON reconciliation_baselines BEGIN SELECT RAISE(ABORT,'RECONCILIATION_SOURCE_IMMUTABLE'); END;
  CREATE TRIGGER reconciliation_baseline_no_delete BEFORE DELETE ON reconciliation_baselines BEGIN SELECT RAISE(ABORT,'RECONCILIATION_SOURCE_IMMUTABLE'); END;
  CREATE TRIGGER reconciliation_no_update BEFORE UPDATE ON reconciliations BEGIN SELECT RAISE(ABORT,'RECONCILIATION_SOURCE_IMMUTABLE'); END;
  CREATE TRIGGER reconciliation_no_delete BEFORE DELETE ON reconciliations BEGIN SELECT RAISE(ABORT,'RECONCILIATION_SOURCE_IMMUTABLE'); END;
  CREATE TRIGGER reconciliation_event_no_update BEFORE UPDATE ON reconciliation_events BEGIN SELECT RAISE(ABORT,'RECONCILIATION_SOURCE_IMMUTABLE'); END;
  CREATE TRIGGER reconciliation_event_no_delete BEFORE DELETE ON reconciliation_events BEGIN SELECT RAISE(ABORT,'RECONCILIATION_SOURCE_IMMUTABLE'); END;
  CREATE TRIGGER period_review_no_update BEFORE UPDATE ON period_close_reviews BEGIN SELECT RAISE(ABORT,'PERIOD_REVIEW_IMMUTABLE'); END;
  CREATE TRIGGER period_review_no_delete BEFORE DELETE ON period_close_reviews BEGIN SELECT RAISE(ABORT,'PERIOD_REVIEW_IMMUTABLE'); END;
  CREATE TRIGGER reconciliation_baseline_anchor BEFORE INSERT ON reconciliation_baselines
    WHEN NEW.audit_anchor_id<>COALESCE((SELECT MAX(id) FROM audit),0)
    BEGIN SELECT RAISE(ABORT,'RECONCILIATION_AUDIT_ANCHOR'); END;
  CREATE TRIGGER reconciliation_anchor BEFORE INSERT ON reconciliations
    WHEN NEW.audit_anchor_id<>COALESCE((SELECT MAX(id) FROM audit),0)
    BEGIN SELECT RAISE(ABORT,'RECONCILIATION_AUDIT_ANCHOR'); END;
  CREATE TRIGGER reconciliation_event_anchor BEFORE INSERT ON reconciliation_events
    WHEN NEW.audit_anchor_id<>COALESCE((SELECT MAX(id) FROM audit),0)
    BEGIN SELECT RAISE(ABORT,'RECONCILIATION_AUDIT_ANCHOR'); END;
  CREATE TRIGGER period_review_anchor BEFORE INSERT ON period_close_reviews
    WHEN NEW.audit_anchor_id<>COALESCE((SELECT MAX(id) FROM audit),0)
    BEGIN SELECT RAISE(ABORT,'RECONCILIATION_AUDIT_ANCHOR'); END;
  CREATE TRIGGER reconciliation_actor_scope BEFORE INSERT ON reconciliations WHEN NOT EXISTS(
    SELECT 1 FROM users u JOIN companies c ON c.tenant_id=u.tenant_id JOIN memberships m ON m.user_id=u.id AND m.company_id=c.id
    WHERE u.id=NEW.created_by AND c.id=NEW.company_id AND u.active=1 AND u.role IN ('admin','accountant'))
    BEGIN SELECT RAISE(ABORT,'RECONCILIATION_ACTOR_SCOPE'); END;
  CREATE TRIGGER reconciliation_event_actor_scope BEFORE INSERT ON reconciliation_events WHEN NOT EXISTS(
    SELECT 1 FROM users u JOIN companies c ON c.tenant_id=u.tenant_id JOIN memberships m ON m.user_id=u.id AND m.company_id=c.id
    WHERE u.id=NEW.created_by AND c.id=NEW.company_id AND u.active=1 AND u.role IN ('admin','accountant'))
    BEGIN SELECT RAISE(ABORT,'RECONCILIATION_ACTOR_SCOPE'); END;
  CREATE TRIGGER period_review_actor_scope BEFORE INSERT ON period_close_reviews WHEN NOT EXISTS(
    SELECT 1 FROM users u JOIN companies c ON c.tenant_id=u.tenant_id JOIN memberships m ON m.user_id=u.id AND m.company_id=c.id
    WHERE u.id=NEW.created_by AND c.id=NEW.company_id AND u.active=1 AND u.role='admin')
    BEGIN SELECT RAISE(ABORT,'PERIOD_REVIEW_ACTOR_SCOPE'); END;
  CREATE TRIGGER period_review_company_scope BEFORE INSERT ON period_close_reviews WHEN NOT EXISTS(
    SELECT 1 FROM periods p WHERE p.id=NEW.period_id AND p.company_id=NEW.company_id AND p.status='open')
    BEGIN SELECT RAISE(ABORT,'PERIOD_REVIEW_COMPANY_SCOPE'); END;
  CREATE TRIGGER reconciliation_period_guard BEFORE INSERT ON reconciliations WHEN NOT EXISTS(
    SELECT 1 FROM periods p WHERE p.company_id=NEW.company_id AND p.status='open' AND NEW.as_of BETWEEN p.start_date AND p.end_date)
    BEGIN SELECT RAISE(ABORT,'PERIOD_CLOSED'); END;
  CREATE TRIGGER reconciliation_event_period_guard BEFORE INSERT ON reconciliation_events WHEN NOT EXISTS(
    SELECT 1 FROM reconciliations r JOIN periods p ON p.company_id=r.company_id AND r.as_of BETWEEN p.start_date AND p.end_date
    WHERE r.company_id=NEW.company_id AND r.id=NEW.reconciliation_id AND p.status='open')
    BEGIN SELECT RAISE(ABORT,'PERIOD_CLOSED'); END;
  CREATE TRIGGER reconciliation_single_active BEFORE INSERT ON reconciliations WHEN EXISTS(
    SELECT 1 FROM reconciliations r WHERE r.company_id=NEW.company_id AND r.kind=NEW.kind AND r.party_id IS NEW.party_id AND r.cash_account_id IS NEW.cash_account_id AND r.as_of=NEW.as_of AND
      NOT EXISTS(SELECT 1 FROM reconciliation_events e WHERE e.company_id=r.company_id AND e.reconciliation_id=r.id AND e.kind='void'))
    BEGIN SELECT RAISE(ABORT,'RECONCILIATION_ACTIVE_DUPLICATE'); END;
  CREATE TRIGGER reconciliation_event_digest BEFORE INSERT ON reconciliation_events
    WHEN NEW.source_digest IS NOT (SELECT source_digest FROM reconciliations WHERE company_id=NEW.company_id AND id=NEW.reconciliation_id)
    BEGIN SELECT RAISE(ABORT,'RECONCILIATION_SOURCE_DIGEST'); END;
  CREATE TRIGGER reconciliation_event_transition BEFORE INSERT ON reconciliation_events
    WHEN NEW.kind='confirm' AND (EXISTS(SELECT 1 FROM reconciliation_events e WHERE e.company_id=NEW.company_id AND e.reconciliation_id=NEW.reconciliation_id AND e.kind='void') OR
      (SELECT difference FROM reconciliations WHERE company_id=NEW.company_id AND id=NEW.reconciliation_id)<>'0.00')
    BEGIN SELECT RAISE(ABORT,'RECONCILIATION_CONFIRMATION_INVALID'); END;
  CREATE TRIGGER period_initial_review_state BEFORE INSERT ON periods
    WHEN NEW.status<>'open' OR NEW.closed_at IS NOT NULL OR NEW.closed_by IS NOT NULL
    BEGIN SELECT RAISE(ABORT,'PERIOD_REVIEW_REQUIRED'); END;
  CREATE TRIGGER period_reviewed_close BEFORE UPDATE OF status,closed_at,closed_by ON periods
    WHEN OLD.status='open' AND (OLD.status IS NOT NEW.status OR OLD.closed_at IS NOT NEW.closed_at OR OLD.closed_by IS NOT NEW.closed_by) AND
      NOT(NEW.status='closed' AND EXISTS(SELECT 1 FROM period_close_reviews r WHERE r.company_id=NEW.company_id AND r.period_id=NEW.id AND r.created_at=NEW.closed_at AND r.created_by=NEW.closed_by))
    BEGIN SELECT RAISE(ABORT,'PERIOD_REVIEW_REQUIRED'); END;
`;

const SCHEMA_DDL_V7 = `
  DROP TRIGGER schema_migration_no_update;DROP TRIGGER schema_migration_no_delete;
  DROP TABLE schema_migrations;
  CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY CHECK(version IN (2,3,4,5,6,7)),from_version INTEGER NOT NULL,
    applied_at TEXT NOT NULL,ddl_sha256 TEXT NOT NULL CHECK(length(ddl_sha256)=64),legacy_sha256 TEXT NOT NULL CHECK(length(legacy_sha256)=64),
    CHECK((version=2 AND from_version=1) OR (version=3 AND from_version=2) OR (version=4 AND from_version=3) OR (version=5 AND from_version=4) OR (version=6 AND from_version=5) OR (version=7 AND from_version=6)));
  CREATE TRIGGER schema_migration_no_update BEFORE UPDATE ON schema_migrations BEGIN SELECT RAISE(ABORT,'MIGRATION_APPEND_ONLY'); END;
  CREATE TRIGGER schema_migration_no_delete BEFORE DELETE ON schema_migrations BEGIN SELECT RAISE(ABORT,'MIGRATION_APPEND_ONLY'); END;
  CREATE TABLE proof_objects(tenant_id TEXT NOT NULL REFERENCES tenants(id),company_id TEXT REFERENCES companies(id),scope_id TEXT NOT NULL,
    sha256 TEXT NOT NULL CHECK(typeof(sha256)='text' AND length(sha256)=64 AND sha256 NOT GLOB '*[^a-f0-9]*'),
    raw_bytes INTEGER NOT NULL CHECK(typeof(raw_bytes)='integer' AND raw_bytes BETWEEN 0 AND 16777216),
    encoding TEXT NOT NULL CHECK(encoding='deflate-raw-base64-v1'),encoded TEXT NOT NULL CHECK(typeof(encoded)='text' AND length(encoded)>0),
    encoded_bytes INTEGER NOT NULL CHECK(typeof(encoded_bytes)='integer' AND encoded_bytes=length(CAST(encoded AS BLOB)) AND encoded_bytes BETWEEN 1 AND 16777216),
    CHECK((company_id IS NULL AND scope_id='tenant') OR (company_id IS NOT NULL AND scope_id='company:'||company_id)),
    PRIMARY KEY(tenant_id,scope_id,sha256));
  CREATE TRIGGER proof_object_scope BEFORE INSERT ON proof_objects
    WHEN NEW.company_id IS NOT NULL AND (SELECT tenant_id FROM companies WHERE id=NEW.company_id) IS NOT NEW.tenant_id
    BEGIN SELECT RAISE(ABORT,'PROOF_TENANT_SCOPE'); END;
  CREATE TRIGGER proof_object_no_update BEFORE UPDATE ON proof_objects BEGIN SELECT RAISE(ABORT,'PROOF_OBJECT_IMMUTABLE'); END;
  CREATE TRIGGER proof_object_no_delete BEFORE DELETE ON proof_objects BEGIN SELECT RAISE(ABORT,'PROOF_OBJECT_IMMUTABLE'); END;
`;

const SCHEMA_DDL_V8 = `
  DROP TRIGGER schema_migration_no_update;DROP TRIGGER schema_migration_no_delete;
  DROP TABLE schema_migrations;
  CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY CHECK(version IN (2,3,4,5,6,7,8)),from_version INTEGER NOT NULL,
    applied_at TEXT NOT NULL,ddl_sha256 TEXT NOT NULL CHECK(length(ddl_sha256)=64),legacy_sha256 TEXT NOT NULL CHECK(length(legacy_sha256)=64),
    CHECK((version=2 AND from_version=1) OR (version=3 AND from_version=2) OR (version=4 AND from_version=3) OR (version=5 AND from_version=4) OR (version=6 AND from_version=5) OR (version=7 AND from_version=6) OR (version=8 AND from_version=7)));
  CREATE TRIGGER schema_migration_no_update BEFORE UPDATE ON schema_migrations BEGIN SELECT RAISE(ABORT,'MIGRATION_APPEND_ONLY'); END;
  CREATE TRIGGER schema_migration_no_delete BEFORE DELETE ON schema_migrations BEGIN SELECT RAISE(ABORT,'MIGRATION_APPEND_ONLY'); END;
  CREATE TRIGGER source_snapshot_recipe_format BEFORE INSERT ON reconciliations
    WHEN json_valid(NEW.source_snapshot) AND json_type(NEW.source_snapshot,'$."$financeSourceSnapshot"') IS NOT NULL
      AND (json_extract(NEW.source_snapshot,'$."$financeSourceSnapshot"') IS NOT 1
        OR json_extract(NEW.source_snapshot,'$.companyId') IS NOT NEW.company_id
        OR json_extract(NEW.source_snapshot,'$.tenantId') IS NOT (SELECT tenant_id FROM companies WHERE id=NEW.company_id)
        OR json_extract(NEW.source_snapshot,'$.kind') IS NOT NEW.kind
        OR json_extract(NEW.source_snapshot,'$.targetId') IS NOT COALESCE(NEW.party_id,NEW.cash_account_id)
        OR json_extract(NEW.source_snapshot,'$.asOf') IS NOT NEW.as_of
        OR json_extract(NEW.source_snapshot,'$.anchorId') IS NOT CAST(NEW.audit_anchor_id AS TEXT)
        OR json_extract(NEW.source_snapshot,'$.order') IS NOT 'canonical-v1'
        OR json_extract(NEW.source_snapshot,'$.ruleVersion') IS NOT 'RECONCILIATION-LEDGER-PREFIX-v1')
    BEGIN SELECT RAISE(ABORT,'SOURCE_RECIPE_FORMAT'); END;
  CREATE TRIGGER source_readiness_recipe_format BEFORE INSERT ON period_close_reviews
    WHEN json_valid(NEW.readiness_snapshot) AND json_type(NEW.readiness_snapshot,'$.sourceSnapshot."$financeSourceSnapshot"') IS NOT NULL
      AND (json_extract(NEW.readiness_snapshot,'$.sourceSnapshot."$financeSourceSnapshot"') IS NOT 1
        OR json_extract(NEW.readiness_snapshot,'$.sourceSnapshot.companyId') IS NOT NEW.company_id
        OR json_extract(NEW.readiness_snapshot,'$.sourceSnapshot.tenantId') IS NOT (SELECT tenant_id FROM companies WHERE id=NEW.company_id)
        OR json_extract(NEW.readiness_snapshot,'$.sourceSnapshot.kind') IS NOT 'company'
        OR json_extract(NEW.readiness_snapshot,'$.sourceSnapshot.targetId') IS NOT NEW.company_id
        OR json_extract(NEW.readiness_snapshot,'$.sourceSnapshot.anchorId') IS NOT CAST(NEW.audit_anchor_id AS TEXT)
        OR json_extract(NEW.readiness_snapshot,'$.sourceSnapshot.order') IS NOT 'ledger-v1'
        OR json_extract(NEW.readiness_snapshot,'$.sourceSnapshot.ruleVersion') IS NOT 'RECONCILIATION-LEDGER-PREFIX-v1')
    BEGIN SELECT RAISE(ABORT,'SOURCE_RECIPE_FORMAT'); END;
`;

const EVIDENCE_SCHEMA_V9=documentEvidenceSchema({v1:SCHEMA_DDL_V1,v3:SCHEMA_DDL_V3_GUARDS,v8:SCHEMA_DDL_V8});
const SCHEMA_DDL_V9=EVIDENCE_SCHEMA_V9.ddl;
// v10: optional product barcode (GTIN-8/12/13/14 digits), unique per company. Products stay immutable;
// a barcode is set when the product is created. Older rows keep NULL.
const SCHEMA_DDL_V10 = `
  DROP TRIGGER schema_migration_no_update;DROP TRIGGER schema_migration_no_delete;
  DROP TABLE schema_migrations;
  CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY CHECK(version IN (2,3,4,5,6,7,8,9,10)),from_version INTEGER NOT NULL,
    applied_at TEXT NOT NULL,ddl_sha256 TEXT NOT NULL CHECK(length(ddl_sha256)=64),legacy_sha256 TEXT NOT NULL CHECK(length(legacy_sha256)=64),
    CHECK((version=2 AND from_version=1) OR (version=3 AND from_version=2) OR (version=4 AND from_version=3) OR (version=5 AND from_version=4) OR (version=6 AND from_version=5) OR (version=7 AND from_version=6) OR (version=8 AND from_version=7) OR (version=9 AND from_version=8) OR (version=10 AND from_version=9)));
  CREATE TRIGGER schema_migration_no_update BEFORE UPDATE ON schema_migrations BEGIN SELECT RAISE(ABORT,'MIGRATION_APPEND_ONLY'); END;
  CREATE TRIGGER schema_migration_no_delete BEFORE DELETE ON schema_migrations BEGIN SELECT RAISE(ABORT,'MIGRATION_APPEND_ONLY'); END;
  ALTER TABLE products ADD COLUMN barcode TEXT CHECK(barcode IS NULL OR (typeof(barcode)='text' AND length(barcode) IN (8,12,13,14) AND barcode NOT GLOB '*[^0-9]*'));
  CREATE UNIQUE INDEX products_company_barcode ON products(company_id,barcode) WHERE barcode IS NOT NULL;
`;

export function schemaDefinition(version=SCHEMA_VERSION) {
  if(!SUPPORTED_SCHEMA_VERSIONS.includes(version)) throw new Error('Unsupported registered schema version.');
  const ddl=SCHEMA_DDL_V1+(version>=2?SCHEMA_DDL_V2:'')+(version>=3?SCHEMA_DDL_V3:'')+(version>=4?SCHEMA_DDL_V4:'')+(version>=5?SCHEMA_DDL_V5:'')+(version>=6?SCHEMA_DDL_V6:'')+(version>=7?SCHEMA_DDL_V7:'')+(version>=8?SCHEMA_DDL_V8:'');
  const complete=ddl+(version>=9?SCHEMA_DDL_V9:'')+(version>=10?SCHEMA_DDL_V10:'');
  return Object.freeze({version,ddl:complete,sha256:sha(complete)});
}

/** Normalize only whitespace between SQL tokens, retaining quoted text verbatim. */
const normalizedSqlCache=new Map();
function normalizeSql(sql) {
  if(sql===null) return null;
  // Pure function of its input: memoize exact SQL text (bounded).
  const cached=normalizedSqlCache.get(sql);if(cached!==undefined)return cached;
  const result=normalizeSqlUncached(sql);
  if(normalizedSqlCache.size>=2048)normalizedSqlCache.clear();
  normalizedSqlCache.set(sql,result);return result;
}
function normalizeSqlUncached(sql) {
  const tokens=[];
  for(let position=0;position<sql.length;) {
    const ch=sql[position];
    if(/[ \t\r\n\f\v]/u.test(ch)) { position++; continue; }
    if(ch==="'"||ch==='"'||ch==='`'||ch==='[') {
      const start=position++,closing=ch==='['?']':ch;
      let closed=false;
      while(position<sql.length) {
        if(sql[position++]!==closing) continue;
        if(closing!==']'&&sql[position]===closing) { position++; continue; }
        closed=true;break;
      }
      if(!closed) throw new Error('Unterminated quoted SQL token.');
      tokens.push(sql.slice(start,position));continue;
    }
    const rest=sql.slice(position);
    const token=/^[A-Za-z_][A-Za-z0-9_$]*/u.exec(rest)?.[0]
      ?? /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/u.exec(rest)?.[0]
      ?? /^(?:->>|\|\||>=|<=|<>|!=|==|->)/u.exec(rest)?.[0]
      ?? ch;
    tokens.push(token);position+=token.length;
  }
  return tokens.join(' ');
}

function catalog(db,schema='main') {
  // schema is selected by this module, never interpolated from caller input.
  return db.prepare(`SELECT type,name,tbl_name,sql FROM ${schema}.sqlite_schema ORDER BY type,name`)
    .all().map(row=>({type:row.type,name:row.name,table:row.tbl_name,sql:normalizeSql(row.sql)}));
}

const trustedCatalogs=new Map();
const legacyColumns=new Map();
const stockColumns=new Map();
const returnsColumns=new Map();
const ordersColumns=new Map();
const accessColumns=new Map();
const reconciliationColumns=new Map();
const proofColumns=new Map();
const sourceContractColumns=new Map();
const evidenceColumns=new Map();
function expectedCatalog(version=SCHEMA_VERSION) {
  if(!trustedCatalogs.has(version)) {
    const reference=new DatabaseSync(':memory:');
    try {
      reference.exec(schemaDefinition(version).ddl);
      trustedCatalogs.set(version,Object.freeze(catalog(reference).map(Object.freeze)));
      if(version===1) for(const row of catalog(reference).filter(row=>row.type==='table')) {
        legacyColumns.set(row.name,reference.prepare(`PRAGMA main.table_info("${row.name}")`).all().map(column=>column.name));
      }
      if(version===2) for(const row of catalog(reference).filter(row=>row.type==='table')) {
        stockColumns.set(row.name,reference.prepare(`PRAGMA main.table_info("${row.name}")`).all().map(column=>column.name));
      }
      if(version===3) for(const row of catalog(reference).filter(row=>row.type==='table')) {
        returnsColumns.set(row.name,reference.prepare(`PRAGMA main.table_info("${row.name}")`).all().map(column=>column.name));
      }
      if(version===4) for(const row of catalog(reference).filter(row=>row.type==='table')) {
        ordersColumns.set(row.name,reference.prepare(`PRAGMA main.table_info("${row.name}")`).all().map(column=>column.name));
      }
      if(version===5) for(const row of catalog(reference).filter(row=>row.type==='table')) {
        accessColumns.set(row.name,reference.prepare(`PRAGMA main.table_info("${row.name}")`).all().map(column=>column.name));
      }
      if(version===6) for(const row of catalog(reference).filter(row=>row.type==='table')) {
        reconciliationColumns.set(row.name,reference.prepare(`PRAGMA main.table_info("${row.name}")`).all().map(column=>column.name));
      }
      if(version===7) for(const row of catalog(reference).filter(row=>row.type==='table')) {
        proofColumns.set(row.name,reference.prepare(`PRAGMA main.table_info("${row.name}")`).all().map(column=>column.name));
      }
      if(version===8) for(const row of catalog(reference).filter(row=>row.type==='table')) {
        sourceContractColumns.set(row.name,reference.prepare(`PRAGMA main.table_info("${row.name}")`).all().map(column=>column.name));
      }
      if(version===9) for(const row of catalog(reference).filter(row=>row.type==='table')) {
        evidenceColumns.set(row.name,reference.prepare(`PRAGMA main.table_info("${row.name}")`).all().map(column=>column.name));
      }
    }
    finally { reference.close(); }
  }
  return trustedCatalogs.get(version);
}

/** Read-only verification suitable for a read-only DatabaseSync preflight. */
export function verifySchema(db,{version=SCHEMA_VERSION}={}) {
  let schemaVersion=null,objectCount=0;
  const errors=[];
  try {
    schemaVersion=Number(db.prepare('PRAGMA main.user_version').get().user_version);
    if(!SUPPORTED_SCHEMA_VERSIONS.includes(version)) throw new Error('Unsupported registered schema.');
    if(schemaVersion!==version) errors.push(`Unsupported schema version ${schemaVersion}; expected ${version}.`);
    const actual=catalog(db),expected=expectedCatalog(version);
    objectCount=actual.length;
    const expectedByName=new Map(expected.map(row=>[`${row.type}:${row.name}`,row]));
    for(const row of actual) {
      const key=`${row.type}:${row.name}`,trusted=expectedByName.get(key);
      if(!trusted) { errors.push(`Unexpected schema object ${key}.`); continue; }
      if(row.table!==trusted.table||row.sql!==trusted.sql) errors.push(`Schema definition mismatch ${key}.`);
      expectedByName.delete(key);
    }
    for(const key of expectedByName.keys()) errors.push(`Missing schema object ${key}.`);
    for(const row of catalog(db,'temp')) errors.push(`Unexpected temporary schema object ${row.type}:${row.name}.`);
    if(version>=2 && schemaVersion===version && !errors.length) {
      const migrations=db.prepare('SELECT * FROM main.schema_migrations ORDER BY version').all();
      const expectedVersions=Array.from({length:version-1},(_item,index)=>index+2);
      if(migrations.length!==expectedVersions.length || migrations.some((row,index)=>row.version!==expectedVersions[index] || row.from_version!==row.version-1 ||
        row.ddl_sha256!==({2:migrationHash,3:migrationHash3,4:migrationHash4,5:migrationHash5,6:migrationHash6,7:migrationHash7,8:migrationHash8,9:migrationHash9,10:migrationHash10})[row.version] || !/^[a-f0-9]{64}$/u.test(row.legacy_sha256) || !Number.isFinite(Date.parse(row.applied_at)))) errors.push('Invalid registered migration manifest.');
    }
  } catch { errors.push('Schema catalog cannot be verified.'); }
  return {ok:errors.length===0,schemaVersion,expectedVersion:version,objectCount,errors};
}

export function assertSchema(db,options) {
  const result=verifySchema(db,options);
  if(!result.ok) {
    const error=new Error(`Database schema validation failed: ${result.errors.join(' ')}`);
    error.code='SCHEMA_INVALID';error.status=409;error.schema=result;
    throw error;
  }
  return result;
}

const migrationHash=sha(SCHEMA_DDL_V2+JSON.stringify(STOCK_ACCOUNTS));
const migrationHash3=sha(SCHEMA_DDL_V3+JSON.stringify(RETURN_ACCOUNTS));
const migrationHash4=sha(SCHEMA_DDL_V4);
const migrationHash5=sha(SCHEMA_DDL_V5);
const migrationHash6=sha(SCHEMA_DDL_V6);
const migrationHash7=sha(SCHEMA_DDL_V7);
const migrationHash8=sha(SCHEMA_DDL_V8);
const migrationHash9=sha(SCHEMA_DDL_V9);
const migrationHash10=sha(SCHEMA_DDL_V10);
function legacyFingerprint(db) {
  expectedCatalog(1);
  const hash=createHash('sha256');
  for(const [table,columns] of legacyColumns) {
    // New stock chart rows are an explicit extension; all old business rows and
    // invoice-line fields are fingerprinted without the new nullable product FK.
    if(table==='accounts'||table==='sqlite_sequence') continue;
    hash.update(table+'\n');
    const statement=db.prepare(`SELECT ${columns.map(column=>`"${column}"`).join(',')} FROM main."${table}" ORDER BY rowid`);
    statement.setReadBigInts(true);
    for(const row of statement.iterate()) hash.update(JSON.stringify(row,(_key,value)=>typeof value==='bigint'?{integer:value.toString()}:value)+'\n');
  }
  return hash.digest('hex');
}

function stockFingerprint(db) {
  expectedCatalog(2);
  const hash=createHash('sha256');
  for(const [table,columns] of stockColumns) {
    // Only the registered account extension, manifest append and new refund
    // sequence are excluded; every field of every old v2 business row remains.
    const where=table==='accounts'?" WHERE code<>'689'":table==='schema_migrations'?' WHERE version<=2':table==='sqlite_sequence'?" WHERE name IN ('audit','stock_movements')":'';
    hash.update(table+'\n');
    const order=table==='sqlite_sequence'?'name':'rowid';
    const statement=db.prepare(`SELECT ${columns.map(column=>`"${column}"`).join(',')} FROM main."${table}"${where} ORDER BY ${order}`);
    statement.setReadBigInts(true);
    for(const row of statement.iterate())hash.update(JSON.stringify(row,(_key,value)=>typeof value==='bigint'?{integer:value.toString()}:value)+'\n');
  }
  return hash.digest('hex');
}

function extendStockSchema(db) {
  const fingerprint=stockFingerprint(db);
  db.exec(`PRAGMA defer_foreign_keys=ON;
    CREATE TEMP TABLE migration_stock_headers AS SELECT * FROM main.stock_movements ORDER BY seq;
    CREATE TEMP TABLE migration_stock_lines AS SELECT * FROM main.stock_lines ORDER BY rowid;
    CREATE TEMP TABLE migration_manifest AS SELECT * FROM main.schema_migrations ORDER BY version;
    CREATE TEMP TABLE migration_sequences AS SELECT * FROM main.sqlite_sequence;`);
  db.exec(SCHEMA_DDL_V3_STRUCTURE);
  for(const [target,source] of [['stock_movements','migration_stock_headers'],['stock_lines','migration_stock_lines'],['schema_migrations','migration_manifest']]) {
    const columns=stockColumns.get(target).map(column=>`"${column}"`).join(',');
    db.exec(`INSERT INTO main."${target}"(${columns}) SELECT ${columns} FROM temp."${source}" ORDER BY rowid;`);
  }
  db.exec(`DELETE FROM main.sqlite_sequence WHERE name='stock_movements';
    INSERT INTO main.sqlite_sequence(name,seq) SELECT name,seq FROM temp.migration_sequences WHERE name='stock_movements';
    DROP TABLE temp.migration_stock_headers;DROP TABLE temp.migration_stock_lines;DROP TABLE temp.migration_manifest;DROP TABLE temp.migration_sequences;`);
  db.exec(SCHEMA_DDL_V3_GUARDS);
  for(const [code,name] of RETURN_ACCOUNTS)db.prepare('INSERT INTO accounts(company_id,code,name) SELECT id,?,? FROM companies').run(code,name);
  db.prepare('INSERT INTO schema_migrations(version,from_version,applied_at,ddl_sha256,legacy_sha256) VALUES(3,2,?,?,?)').run(new Date().toISOString(),migrationHash3,fingerprint);
  if(stockFingerprint(db)!==fingerprint)throw new Error('Version two rows changed during registered migration.');
  db.exec('PRAGMA user_version=3;');
  assertSchema(db,{version:3});assertMigrationData(db);
}

function returnsFingerprint(db) {
  expectedCatalog(3);
  const hash=createHash('sha256');
  for(const [table,columns] of returnsColumns) {
    // No financial row/account/sequence is added or excluded. Only the one
    // registered manifest extension is outside the preserved v3 projection.
    const where=table==='schema_migrations'?' WHERE version<=3':'';
    const order=table==='sqlite_sequence'?'name':'rowid';
    hash.update(table+'\n');
    const statement=db.prepare(`SELECT ${columns.map(column=>`"${column}"`).join(',')} FROM main."${table}"${where} ORDER BY ${order}`);
    statement.setReadBigInts(true);
    for(const row of statement.iterate())hash.update(JSON.stringify(row,(_key,value)=>typeof value==='bigint'?{integer:value.toString()}:value)+'\n');
  }
  return hash.digest('hex');
}

function extendOrdersSchema(db) {
  assertSchema(db,{version:3});assertMigrationData(db);
  const fingerprint=returnsFingerprint(db);
  db.exec('CREATE TEMP TABLE migration_order_manifest AS SELECT * FROM main.schema_migrations ORDER BY version;');
  db.exec(SCHEMA_DDL_V4);
  db.exec('INSERT INTO main.schema_migrations SELECT * FROM temp.migration_order_manifest ORDER BY version;DROP TABLE temp.migration_order_manifest;');
  db.prepare('INSERT INTO schema_migrations(version,from_version,applied_at,ddl_sha256,legacy_sha256) VALUES(4,3,?,?,?)').run(new Date().toISOString(),migrationHash4,fingerprint);
  if(returnsFingerprint(db)!==fingerprint)throw new Error('Version three rows changed during registered migration.');
  db.exec('PRAGMA user_version=4;');
  assertSchema(db,{version:4});assertMigrationData(db);
}

function ordersFingerprint(db) {
  expectedCatalog(4);
  const hash=createHash('sha256');
  for(const [table,columns] of ordersColumns) {
    // Every original v4 field, actor, sequence and receipt remains identical.
    // Only the registered fifth manifest row is outside the old projection.
    const where=table==='schema_migrations'?' WHERE version<=4':'';
    const order=table==='sqlite_sequence'?'name':'rowid';
    hash.update(table+'\n');
    const statement=db.prepare(`SELECT ${columns.map(column=>`"${column}"`).join(',')} FROM main."${table}"${where} ORDER BY ${order}`);
    statement.setReadBigInts(true);
    for(const row of statement.iterate())hash.update(JSON.stringify(row,(_key,value)=>typeof value==='bigint'?{integer:value.toString()}:value)+'\n');
  }
  return hash.digest('hex');
}

function accessCanonical(value) {
  if(value===null||typeof value!=='object')return JSON.stringify(value);
  if(Array.isArray(value))return '['+value.map(accessCanonical).join(',')+']';
  return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+accessCanonical(value[key])).join(',')+'}';
}

function extendAccessSchema(db) {
  assertSchema(db,{version:4});assertMigrationData(db);
  const fingerprint=ordersFingerprint(db);
  db.exec('CREATE TEMP TABLE migration_access_manifest AS SELECT * FROM main.schema_migrations ORDER BY version;');
  db.exec(SCHEMA_DDL_V5);
  db.exec('INSERT INTO main.schema_migrations SELECT * FROM temp.migration_access_manifest ORDER BY version;DROP TABLE temp.migration_access_manifest;');
  const createdAt=new Date().toISOString(),anchor=db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM audit').get().id;
  const users=db.prepare('SELECT * FROM users WHERE tenant_id=? ORDER BY id');
  const memberships=db.prepare('SELECT company_id FROM memberships WHERE user_id=? ORDER BY company_id');
  const addSecurity=db.prepare('INSERT INTO access_security(user_id,auth_version,credential_digest) VALUES(?,0,?)');
  const addBaseline=db.prepare('INSERT INTO access_baselines(tenant_id,audit_anchor_id,snapshot,created_at) VALUES(?,?,?,?)');
  for(const tenant of db.prepare('SELECT id FROM tenants ORDER BY id').all()) {
    const snapshotUsers=users.all(tenant.id).map(row=>{
      const credentialDigest=sha(accessCanonical({passwordSalt:row.password_salt,passwordHash:row.password_hash}));
      addSecurity.run(row.id,credentialDigest);
      return {id:row.id,tenantId:row.tenant_id,username:row.username,name:row.name,role:row.role,active:row.active===1,
        companyIds:memberships.all(row.id).map(membership=>membership.company_id),revision:'0',credentialDigest};
    });
    const companyIds=db.prepare('SELECT id FROM companies WHERE tenant_id=? ORDER BY id').all(tenant.id).map(company=>company.id);
    addBaseline.run(tenant.id,anchor,accessCanonical({tenantId:tenant.id,companyIds,users:snapshotUsers}),createdAt);
  }
  db.prepare('INSERT INTO schema_migrations(version,from_version,applied_at,ddl_sha256,legacy_sha256) VALUES(5,4,?,?,?)').run(createdAt,migrationHash5,fingerprint);
  if(ordersFingerprint(db)!==fingerprint)throw new Error('Version four rows changed during registered migration.');
  db.exec('PRAGMA user_version=5;');
  assertSchema(db,{version:5});assertMigrationData(db);
}

function accessFingerprint(db) {
  expectedCatalog(5);
  const hash=createHash('sha256');
  for(const [table,columns] of accessColumns) {
    // All old financial, access, receipt, actor and sequence rows survive. Only
    // the new manifest row lies outside the frozen version-five projection.
    const where=table==='schema_migrations'?' WHERE version<=5':'';
    const order=table==='sqlite_sequence'?'name':'rowid';
    hash.update(table+'\n');
    const statement=db.prepare(`SELECT ${columns.map(column=>`"${column}"`).join(',')} FROM main."${table}"${where} ORDER BY ${order}`);
    statement.setReadBigInts(true);
    for(const row of statement.iterate())hash.update(JSON.stringify(row,(_key,value)=>typeof value==='bigint'?{integer:value.toString()}:value)+'\n');
  }
  return hash.digest('hex');
}

function extendReconciliationSchema(db) {
  assertSchema(db,{version:5});assertMigrationData(db);
  const fingerprint=accessFingerprint(db);
  db.exec('CREATE TEMP TABLE migration_reconciliation_manifest AS SELECT * FROM main.schema_migrations ORDER BY version;');
  db.exec(SCHEMA_DDL_V6);
  db.exec('INSERT INTO main.schema_migrations SELECT * FROM temp.migration_reconciliation_manifest ORDER BY version;DROP TABLE temp.migration_reconciliation_manifest;');
  const createdAt=new Date().toISOString();
  const auditAnchor=db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM audit');auditAnchor.setReadBigInts(true);
  const anchor=auditAnchor.get().id;
  const journalIds=db.prepare('SELECT id FROM journals WHERE company_id=? ORDER BY id');
  const partyIds=db.prepare('SELECT id FROM parties WHERE company_id=? ORDER BY id');
  const cashIds=db.prepare('SELECT id FROM cash_accounts WHERE company_id=? ORDER BY id');
  const closedPeriods=db.prepare("SELECT id,start_date,end_date,closed_at,closed_by FROM periods WHERE company_id=? AND status='closed' ORDER BY id");
  const addBaseline=db.prepare('INSERT INTO reconciliation_baselines(company_id,audit_anchor_id,snapshot,created_at) VALUES(?,?,?,?)');
  for(const company of db.prepare('SELECT id FROM companies ORDER BY id').all()) {
    const snapshot={companyId:company.id,journalIds:journalIds.all(company.id).map(row=>row.id),
      partyIds:partyIds.all(company.id).map(row=>row.id),cashAccountIds:cashIds.all(company.id).map(row=>row.id),
      closedPeriods:closedPeriods.all(company.id).map(row=>({id:row.id,start:row.start_date,end:row.end_date,closedAt:row.closed_at,closedBy:row.closed_by}))};
    addBaseline.run(company.id,anchor,accessCanonical(snapshot),createdAt);
  }
  db.prepare('INSERT INTO schema_migrations(version,from_version,applied_at,ddl_sha256,legacy_sha256) VALUES(6,5,?,?,?)').run(createdAt,migrationHash6,fingerprint);
  if(accessFingerprint(db)!==fingerprint)throw new Error('Version five rows changed during registered migration.');
  db.exec('PRAGMA user_version=6;');
  assertSchema(db,{version:6});assertMigrationData(db);
}

function reconciliationFingerprint(db) {
  expectedCatalog(6);
  const hash=createHash('sha256');
  for(const [table,columns] of reconciliationColumns) {
    const where=table==='schema_migrations'?' WHERE version<=6':'',order=table==='sqlite_sequence'?'name':'rowid';
    hash.update(table+'\n');
    const statement=db.prepare(`SELECT ${columns.map(column=>`"${column}"`).join(',')} FROM main."${table}"${where} ORDER BY ${order}`);statement.setReadBigInts(true);
    for(const row of statement.iterate())hash.update(JSON.stringify(row,(_key,value)=>typeof value==='bigint'?{integer:value.toString()}:value)+'\n');
  }
  return hash.digest('hex');
}
function extendProofSchema(db) {
  assertSchema(db,{version:6});assertMigrationData(db);
  const fingerprint=reconciliationFingerprint(db);
  db.exec('CREATE TEMP TABLE migration_proof_manifest AS SELECT * FROM main.schema_migrations ORDER BY version;');
  db.exec(SCHEMA_DDL_V7);
  db.exec('INSERT INTO main.schema_migrations SELECT * FROM temp.migration_proof_manifest ORDER BY version;DROP TABLE temp.migration_proof_manifest;');
  db.prepare('INSERT INTO schema_migrations(version,from_version,applied_at,ddl_sha256,legacy_sha256) VALUES(7,6,?,?,?)').run(new Date().toISOString(),migrationHash7,fingerprint);
  if(reconciliationFingerprint(db)!==fingerprint)throw new Error('Version six rows changed during registered proof migration.');
  db.exec('PRAGMA user_version=7;');assertSchema(db,{version:7});assertMigrationData(db);
}

function proofFingerprint(db) {
  expectedCatalog(7);const digest=createHash('sha256');
  for(const [table,columns] of proofColumns) {
    const where=table==='schema_migrations'?' WHERE version<=7':'',order=table==='sqlite_sequence'?'name':'rowid';digest.update(table+'\n');
    const statement=db.prepare(`SELECT ${columns.map(column=>`"${column}"`).join(',')} FROM main."${table}"${where} ORDER BY ${order}`);statement.setReadBigInts(true);
    for(const row of statement.iterate())digest.update(JSON.stringify(row,(_key,value)=>typeof value==='bigint'?{integer:value.toString()}:value)+'\n');
  }
  return digest.digest('hex');
}
function extendSourceContractSchema(db) {
  assertSchema(db,{version:7});assertMigrationData(db);const fingerprint=proofFingerprint(db);
  db.exec('CREATE TEMP TABLE migration_source_manifest AS SELECT * FROM main.schema_migrations ORDER BY version;');db.exec(SCHEMA_DDL_V8);
  db.exec('INSERT INTO main.schema_migrations SELECT * FROM temp.migration_source_manifest ORDER BY version;DROP TABLE temp.migration_source_manifest;');
  db.prepare('INSERT INTO schema_migrations(version,from_version,applied_at,ddl_sha256,legacy_sha256) VALUES(8,7,?,?,?)').run(new Date().toISOString(),migrationHash8,fingerprint);
  if(proofFingerprint(db)!==fingerprint)throw new Error('Version seven rows changed during registered source-contract migration.');
  db.exec('PRAGMA user_version=8;');assertSchema(db,{version:8});assertMigrationData(db);
}

function sourceContractFingerprint(db) {
  expectedCatalog(8);
  const digest=createHash('sha256');
  for(const [table,columns] of sourceContractColumns) {
    const where=table==='schema_migrations'?' WHERE version<=8':'',order=table==='sqlite_sequence'?'name':'rowid';
    const statement=db.prepare(`SELECT ${columns.map(name=>'"'+name+'"').join(',')} FROM main."${table}"${where} ORDER BY ${order}`);
    statement.setReadBigInts(true);digest.update(table+'\n');
    for(const row of statement.iterate())digest.update(JSON.stringify(row,(_key,value)=>typeof value==='bigint'?{integer:value.toString()}:value)+'\n');
  }
  return digest.digest('hex');
}

function extendDocumentEvidenceSchema(db) {
  assertSchema(db,{version:8});assertMigrationData(db);
  const fingerprint=sourceContractFingerprint(db),columns=sourceContractColumns.get('documents');
  // Defer, never disable, FK checking inside this owned migration. All child
  // references must resolve again before commit; no financial row is edited.
  db.exec('PRAGMA defer_foreign_keys=ON;CREATE TEMP TABLE migration_evidence_documents AS SELECT rowid AS migration_rowid,* FROM main.documents;CREATE TEMP TABLE migration_evidence_manifest AS SELECT * FROM main.schema_migrations ORDER BY version;');
  db.exec(EVIDENCE_SCHEMA_V9.structure);
  const names=columns.map(name=>'"'+name+'"').join(',');
  db.exec(`INSERT INTO main.documents(rowid,${names}) SELECT migration_rowid,${names} FROM temp.migration_evidence_documents ORDER BY migration_rowid;`);
  db.exec('INSERT INTO main.schema_migrations SELECT * FROM temp.migration_evidence_manifest ORDER BY version;DROP TABLE temp.migration_evidence_documents;DROP TABLE temp.migration_evidence_manifest;');
  db.exec(EVIDENCE_SCHEMA_V9.guards);
  db.prepare('INSERT INTO schema_migrations(version,from_version,applied_at,ddl_sha256,legacy_sha256) VALUES(9,8,?,?,?)').run(new Date().toISOString(),migrationHash9,fingerprint);
  if(sourceContractFingerprint(db)!==fingerprint)throw new Error('Version eight rows changed during document evidence migration.');
  if(db.prepare('PRAGMA foreign_key_check').all().length)throw new Error('Document evidence migration left unresolved foreign keys.');
  db.exec('PRAGMA user_version=9;');assertSchema(db,{version:9});assertMigrationData(db);
}

function evidenceFingerprint(db) {
  expectedCatalog(9);
  const digest=createHash('sha256');
  for(const [table,columns] of evidenceColumns) {
    const where=table==='schema_migrations'?' WHERE version<=9':'',order=table==='sqlite_sequence'?'name':'rowid';
    const statement=db.prepare(`SELECT ${columns.map(name=>'"'+name+'"').join(',')} FROM main."${table}"${where} ORDER BY ${order}`);
    statement.setReadBigInts(true);digest.update(table+'\n');
    for(const row of statement.iterate())digest.update(JSON.stringify(row,(_key,value)=>typeof value==='bigint'?{integer:value.toString()}:value)+'\n');
  }
  return digest.digest('hex');
}

function extendBarcodeSchema(db) {
  assertSchema(db,{version:9});assertMigrationData(db);
  const fingerprint=evidenceFingerprint(db);
  db.exec('CREATE TEMP TABLE migration_barcode_manifest AS SELECT * FROM main.schema_migrations ORDER BY version;');
  db.exec(SCHEMA_DDL_V10);
  db.exec('INSERT INTO main.schema_migrations SELECT * FROM temp.migration_barcode_manifest ORDER BY version;DROP TABLE temp.migration_barcode_manifest;');
  db.prepare('INSERT INTO schema_migrations(version,from_version,applied_at,ddl_sha256,legacy_sha256) VALUES(10,9,?,?,?)').run(new Date().toISOString(),migrationHash10,fingerprint);
  if(evidenceFingerprint(db)!==fingerprint)throw new Error('Version nine rows changed during product barcode migration.');
  db.exec('PRAGMA user_version=10;');assertSchema(db,{version:10});assertMigrationData(db);
}

/** A profile written by a newer Zentra release: refuse clearly, never treat it as empty or legacy. */
export function schemaTooNewError(version) {
  const error=new Error(`Bu profil daha yeni bir Zentra Finance sürümüyle oluşturulmuş (şema v${version}); bu sürüm en fazla şema v${SCHEMA_VERSION} açabilir. Uygulamayı güncelleyin; dosya değiştirilmedi.`);
  error.code='SCHEMA_TOO_NEW';error.status=409;error.schemaVersion=version;error.supportedVersion=SCHEMA_VERSION;return error;
}

function assertMigrationData(db,options={}) {
  const check=()=>assertMigrationDataPass(db,options);
  return typeof options.withSourceProofReadPass==='function'?options.withSourceProofReadPass(check,Number(db.prepare('PRAGMA user_version').get().user_version)):check();
}
function assertMigrationDataPass(db,{materializeSourceProof}={}) {
  if(db.prepare('PRAGMA integrity_check').all().some(row=>row.integrity_check!=='ok') || db.prepare('PRAGMA foreign_key_check').all().length) {
    const error=new Error('Legacy database integrity validation failed.');error.code='MIGRATION_DATA_INVALID';throw error;
  }
  // Credential decoding is a trust boundary even for tenants without company
  // financial sources. Do not repair malformed salts/hashes during migration.
  for(const user of db.prepare('SELECT password_salt,password_hash FROM users').iterate()) {
    if(!/^[a-f0-9]{32}$/u.test(user.password_salt)||!/^[a-f0-9]{128}$/u.test(user.password_hash)) {
      const error=new Error('Legacy user credential format validation failed.');error.code='INTEGRITY_FAILED';error.status=409;throw error;
    }
  }
  if(db.prepare('SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id JOIN companies c ON c.id=m.company_id WHERE u.tenant_id<>c.tenant_id LIMIT 1').get()) {
    const error=new Error('Legacy membership tenant validation failed.');error.code='INTEGRITY_FAILED';error.status=409;throw error;
  }
  const proofStorage=verifyProofStorage(db);
  if(!proofStorage.ok) {const error=new Error('Stored proof integrity validation failed: '+proofStorage.errors.join('; '));error.code='INTEGRITY_FAILED';error.status=409;throw error;}
  let previous='0'.repeat(64);
  for(const row of db.prepare('SELECT * FROM main.audit ORDER BY id').iterate()) {
    let payload=readProof(db,row.payload,{tenantId:row.tenant_id,companyId:row.company_id});
    if(containsSourceSnapshotReference(parseSourceContractText(payload))) {
      if(typeof materializeSourceProof!=='function') {const error=new Error('Typed source proofs require the registered exact historical materializer.');error.code='INTEGRITY_FAILED';error.status=409;throw error;}
      payload=materializeSourceProof(payload,{tenantId:row.tenant_id,companyId:row.company_id,action:row.action,entityType:row.entity_type,entityId:row.entity_id});
    }
    const event={tenantId:row.tenant_id,companyId:row.company_id,actorId:row.actor_id,action:row.action,entityType:row.entity_type,entityId:row.entity_id,occurredAt:row.occurred_at,payload,prevHash:row.prev_hash};
    const canonical='{'+Object.keys(event).sort().map(key=>JSON.stringify(key)+':'+JSON.stringify(event[key])).join(',')+'}';
    if(row.prev_hash!==previous || sha(canonical)!==row.hash) {const error=new Error('Legacy audit hash validation failed.');error.code='MIGRATION_DATA_INVALID';throw error;}
    previous=row.hash;
  }
  const journals=db.prepare('SELECT j.id,j.status,l.debit,l.credit FROM main.journals j LEFT JOIN main.journal_lines l ON l.journal_id=j.id ORDER BY j.id,l.line_no');
  journals.setReadBigInts(true);
  let current=null,debit=0n,credit=0n,count=0,status;
  const check=()=>{if(current!==null && (status!=='posted'||count<2||debit<=0n||debit!==credit)) {const error=new Error('Legacy posted journal validation failed.');error.code='MIGRATION_DATA_INVALID';throw error;}};
  for(const row of journals.iterate()) {
    if(row.id!==current) {check();current=row.id;debit=0n;credit=0n;count=0;status=row.status;}
    if(row.debit!==null) {debit+=row.debit;credit+=row.credit;count++;}
  }
  check();
}

export function migrate(db,{validateLegacy,materializeSourceProof,withSourceProofReadPass,beforeUpgrade}={}) {
  // Existing files are checked before journal-mode PRAGMA or any other write.
  const version=Number(db.prepare('PRAGMA main.user_version').get().user_version);
  if(Number.isInteger(version)&&version>SCHEMA_VERSION)throw schemaTooNewError(version);
  if(SUPPORTED_SCHEMA_VERSIONS.includes(version)) {
    assertSchema(db,{version});
    // Catalog, audit, balanced journals and all registered source rules are
    // checked read-only for every known version, including the current one.
    assertMigrationData(db,{materializeSourceProof,withSourceProofReadPass});if(validateLegacy)validateLegacy(version);
  }
  else if(version!==0||catalog(db).length!==0||catalog(db,'temp').length!==0) {
    const error=new Error('Only a new empty database may receive the initial schema.');
    error.code='SCHEMA_INVALID';error.status=409;throw error;
  }
  // Upgrades take a verified copy first (before any write, outside the migration transaction).
  if(version>0&&version<SCHEMA_VERSION&&typeof beforeUpgrade==='function')beforeUpgrade(version,SCHEMA_VERSION);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
  try {
    db.exec('BEGIN IMMEDIATE');
    // Recheck under the writer lock: preflight alone cannot authorize a schema
    // another process changed between the read and transaction boundary.
    const lockedVersion=Number(db.prepare('PRAGMA main.user_version').get().user_version);
    if(lockedVersion!==version) throw new Error('Database schema changed during migration preflight.');
    if(version>0) {assertSchema(db,{version});assertMigrationData(db,{materializeSourceProof,withSourceProofReadPass});if(validateLegacy)validateLegacy(version);}
    if(version===0)db.exec(SCHEMA_DDL_V1+'PRAGMA user_version=1;');
    if(version<2) {
      assertSchema(db,{version:1});assertMigrationData(db);
      const fingerprint=legacyFingerprint(db);
      db.exec(SCHEMA_DDL_V2);
      for(const [code,name] of STOCK_ACCOUNTS)db.prepare('INSERT INTO accounts(company_id,code,name) SELECT id,?,? FROM companies').run(code,name);
      db.prepare('INSERT INTO schema_migrations(version,from_version,applied_at,ddl_sha256,legacy_sha256) VALUES(2,1,?,?,?)').run(new Date().toISOString(),migrationHash,fingerprint);
      if(legacyFingerprint(db)!==fingerprint)throw new Error('Legacy rows changed during registered migration.');
      db.exec('PRAGMA user_version=2;');
      assertSchema(db,{version:2});assertMigrationData(db);
    }
    if(version<3)extendStockSchema(db);
    if(version<4)extendOrdersSchema(db);
    if(version<5)extendAccessSchema(db);
    if(version<6)extendReconciliationSchema(db);
    if(version<7)extendProofSchema(db);
    if(version<8)extendSourceContractSchema(db);
    if(version<9)extendDocumentEvidenceSchema(db);
    if(version<10)extendBarcodeSchema(db);
    // Newly migrated sources also pass the complete current verifier under the
    // same lock; a failure rolls back every DDL/manifest/source change.
    if(version<SCHEMA_VERSION&&validateLegacy)validateLegacy(SCHEMA_VERSION);
    db.exec('COMMIT');
  } catch(error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
}
