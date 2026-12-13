import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

export const SCHEMA_VERSION = 2;
export const SUPPORTED_SCHEMA_VERSIONS = Object.freeze([1,2]);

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

export function schemaDefinition(version=SCHEMA_VERSION) {
  if(!SUPPORTED_SCHEMA_VERSIONS.includes(version)) throw new Error('Unsupported registered schema version.');
  const ddl=version===1?SCHEMA_DDL_V1:SCHEMA_DDL_V1+SCHEMA_DDL_V2;
  return Object.freeze({version,ddl,sha256:sha(ddl)});
}

/** Normalize only whitespace between SQL tokens, retaining quoted text verbatim. */
function normalizeSql(sql) {
  if(sql===null) return null;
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
function expectedCatalog(version=SCHEMA_VERSION) {
  if(!trustedCatalogs.has(version)) {
    const reference=new DatabaseSync(':memory:');
    try {
      reference.exec(schemaDefinition(version).ddl);
      trustedCatalogs.set(version,Object.freeze(catalog(reference).map(Object.freeze)));
      if(version===1) for(const row of catalog(reference).filter(row=>row.type==='table')) {
        legacyColumns.set(row.name,reference.prepare(`PRAGMA main.table_info("${row.name}")`).all().map(column=>column.name));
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
    if(version===2 && schemaVersion===2 && !errors.length) {
      const migrations=db.prepare('SELECT * FROM main.schema_migrations ORDER BY version').all();
      if(migrations.length!==1 || migrations[0].version!==2 || migrations[0].from_version!==1 || migrations[0].ddl_sha256!==migrationHash ||
        !/^[a-f0-9]{64}$/u.test(migrations[0].legacy_sha256) || !Number.isFinite(Date.parse(migrations[0].applied_at))) errors.push('Invalid registered migration manifest.');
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

function assertMigrationData(db) {
  if(db.prepare('PRAGMA integrity_check').all().some(row=>row.integrity_check!=='ok') || db.prepare('PRAGMA foreign_key_check').all().length) {
    const error=new Error('Legacy database integrity validation failed.');error.code='MIGRATION_DATA_INVALID';throw error;
  }
  let previous='0'.repeat(64);
  for(const row of db.prepare('SELECT * FROM main.audit ORDER BY id').iterate()) {
    const event={tenantId:row.tenant_id,companyId:row.company_id,actorId:row.actor_id,action:row.action,entityType:row.entity_type,entityId:row.entity_id,occurredAt:row.occurred_at,payload:row.payload,prevHash:row.prev_hash};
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

export function migrate(db,{validateLegacy}={}) {
  // Existing files are checked before journal-mode PRAGMA or any other write.
  const version=Number(db.prepare('PRAGMA main.user_version').get().user_version);
  if(SUPPORTED_SCHEMA_VERSIONS.includes(version)) {
    assertSchema(db,{version});
    if(version===1) {assertMigrationData(db);if(validateLegacy)validateLegacy();}
  }
  else if(version!==0||catalog(db).length!==0||catalog(db,'temp').length!==0) {
    const error=new Error('Only a new empty database may receive the initial schema.');
    error.code='SCHEMA_INVALID';error.status=409;throw error;
  }
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
  if(version===SCHEMA_VERSION) return;
  try {
    db.exec('BEGIN IMMEDIATE');
    // Recheck under the writer lock: preflight alone cannot authorize a schema
    // another process changed between the read and transaction boundary.
    const lockedVersion=Number(db.prepare('PRAGMA main.user_version').get().user_version);
    if(lockedVersion!==version) throw new Error('Database schema changed during migration preflight.');
    if(version===0) db.exec(SCHEMA_DDL_V1+'PRAGMA user_version=1;');
    assertSchema(db,{version:1});assertMigrationData(db);if(version===1 && validateLegacy)validateLegacy();
    const fingerprint=legacyFingerprint(db);
    db.exec(SCHEMA_DDL_V2);
    for(const [code,name] of STOCK_ACCOUNTS) db.prepare('INSERT INTO accounts(company_id,code,name) SELECT id,?,? FROM companies').run(code,name);
    db.prepare('INSERT INTO schema_migrations(version,from_version,applied_at,ddl_sha256,legacy_sha256) VALUES(2,1,?,?,?)').run(new Date().toISOString(),migrationHash,fingerprint);
    if(legacyFingerprint(db)!==fingerprint) throw new Error('Legacy rows changed during registered migration.');
    db.exec('PRAGMA user_version=2;');
    assertSchema(db);assertMigrationData(db);
    db.exec('COMMIT');
  } catch(error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
}
