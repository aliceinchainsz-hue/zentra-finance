// Versions 1-8 stay byte-identical. Version 9 replaces only the document-number
// uniqueness rule and adds append-only, local invoice evidence tables.
export function documentEvidenceSchema({v1,v3,v8}) {
  const start=v1.indexOf('CREATE TABLE documents('),end=v1.indexOf('CREATE TABLE document_lines(',start);
  const original=v1.slice(start,end);
  if(start<0||end<0||!original.includes('UNIQUE(company_id,number),'))throw new Error('Trusted document definition missing');
  const document=original.replace('UNIQUE(company_id,number),','');
  const manifest=v8.slice(0,v8.indexOf('  CREATE TRIGGER source_snapshot_recipe_format'))
    .replace('version IN (2,3,4,5,6,7,8)','version IN (2,3,4,5,6,7,8,9)')
    .replace('(version=8 AND from_version=7)))','(version=8 AND from_version=7) OR (version=9 AND from_version=8)))');
  if(!manifest.includes('version=9 AND from_version=8'))throw new Error('Trusted migration definition missing');
  const trigger=(source,name)=>{const a=source.indexOf('CREATE TRIGGER '+name+' '),b=source.indexOf(' END;',a);if(a<0||b<0)throw new Error('Trusted document guard missing');return source.slice(a,b+5);};
  const structure=manifest+`\nDROP TABLE documents;\n`+document+`
    CREATE UNIQUE INDEX document_sale_number ON documents(company_id,number) WHERE kind='sale';
    CREATE UNIQUE INDEX document_purchase_supplier_number ON documents(company_id,party_id,number) WHERE kind='purchase';
    CREATE TABLE document_invoice_refs(
      company_id TEXT NOT NULL,document_id TEXT NOT NULL,invoice_uuid TEXT NOT NULL,
      created_at TEXT NOT NULL,created_by TEXT NOT NULL REFERENCES users(id),
      PRIMARY KEY(company_id,document_id),UNIQUE(company_id,invoice_uuid),
      CHECK(length(invoice_uuid)=36 AND invoice_uuid=upper(invoice_uuid)
        AND substr(invoice_uuid,9,1)='-' AND substr(invoice_uuid,14,1)='-' AND substr(invoice_uuid,19,1)='-' AND substr(invoice_uuid,24,1)='-'
        AND length(replace(invoice_uuid,'-',''))=32 AND replace(invoice_uuid,'-','') NOT GLOB '*[^0-9A-F]*'),
      FOREIGN KEY(company_id,document_id) REFERENCES documents(company_id,id));
    CREATE TABLE document_files(
      id TEXT PRIMARY KEY,company_id TEXT NOT NULL,document_id TEXT NOT NULL,file_name TEXT NOT NULL,
      mime_type TEXT NOT NULL CHECK(mime_type='application/pdf'),byte_count INTEGER NOT NULL,
      sha256 TEXT NOT NULL CHECK(length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'),content BLOB NOT NULL,
      created_at TEXT NOT NULL,created_by TEXT NOT NULL REFERENCES users(id),
      CHECK(typeof(content)='blob' AND typeof(byte_count)='integer' AND byte_count BETWEEN 1 AND 8388608 AND length(content)=byte_count),
      UNIQUE(company_id,sha256),UNIQUE(company_id,id),
      FOREIGN KEY(company_id,document_id) REFERENCES documents(company_id,id));
    CREATE INDEX document_file_scope ON document_files(company_id,document_id,id);
  `;
  const guards=[trigger(v1,'document_no_delete'),trigger(v1,'document_reversal_initial_state'),trigger(v1,'document_immutable'),trigger(v3,'document_refund_dependency')].join('\n')+`
    CREATE TRIGGER document_invoice_ref_no_update BEFORE UPDATE ON document_invoice_refs BEGIN SELECT RAISE(ABORT,'DOCUMENT_EVIDENCE_IMMUTABLE'); END;
    CREATE TRIGGER document_invoice_ref_no_delete BEFORE DELETE ON document_invoice_refs BEGIN SELECT RAISE(ABORT,'DOCUMENT_EVIDENCE_IMMUTABLE'); END;
    CREATE TRIGGER document_file_no_update BEFORE UPDATE ON document_files BEGIN SELECT RAISE(ABORT,'DOCUMENT_EVIDENCE_IMMUTABLE'); END;
    CREATE TRIGGER document_file_no_delete BEFORE DELETE ON document_files BEGIN SELECT RAISE(ABORT,'DOCUMENT_EVIDENCE_IMMUTABLE'); END;
    CREATE TRIGGER document_invoice_ref_actor_scope BEFORE INSERT ON document_invoice_refs
      WHEN (SELECT tenant_id FROM users WHERE id=NEW.created_by) IS NOT (SELECT tenant_id FROM companies WHERE id=NEW.company_id)
      BEGIN SELECT RAISE(ABORT,'DOCUMENT_EVIDENCE_SCOPE'); END;
    CREATE TRIGGER document_file_actor_scope BEFORE INSERT ON document_files
      WHEN (SELECT tenant_id FROM users WHERE id=NEW.created_by) IS NOT (SELECT tenant_id FROM companies WHERE id=NEW.company_id)
      BEGIN SELECT RAISE(ABORT,'DOCUMENT_EVIDENCE_SCOPE'); END;
  `;
  return Object.freeze({structure,guards,ddl:structure+guards});
}
