import { mkdirSync, existsSync, lstatSync, readFileSync, writeFileSync, copyFileSync, unlinkSync, realpathSync, mkdtempSync, rmSync, openSync, closeSync, linkSync, constants } from 'node:fs';
import { resolve, dirname, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { FinanceService } from '../src/core/service.mjs';
import { assertSchema, SCHEMA_VERSION, SUPPORTED_SCHEMA_VERSIONS, schemaTooNewError } from '../src/core/schema.mjs';
import { DatabaseSync } from 'node:sqlite';
import { encryptBackup, decryptBackup, isEncryptedBackup, assertBackupPassword, ENCRYPTED_BACKUP_EXTENSION } from './backup-crypto.mjs';

const hashFile = path=>createHash('sha256').update(readFileSync(path)).digest('hex');
function addCleanupErrors(primaryError,errors) {
  if(!errors.length)return;
  if(Array.isArray(primaryError.cleanupErrors))primaryError.cleanupErrors.push(...errors);
  else Object.defineProperty(primaryError,'cleanupErrors',{value:errors,configurable:true});
}
export function assertExistingSchema(path,{version,allowLegacy=false}={}) {
  const probe = new DatabaseSync(path,{readOnly:true});
  let primaryError;
  try {
    const actualVersion=Number(probe.prepare('PRAGMA main.user_version').get().user_version);
    if(actualVersion>SCHEMA_VERSION)throw schemaTooNewError(actualVersion);
    const expected=version??(allowLegacy?actualVersion:SCHEMA_VERSION);
    if(!SUPPORTED_SCHEMA_VERSIONS.includes(expected) || (!allowLegacy && expected!==SCHEMA_VERSION)) throw new Error('Kaynak desteklenen kayıtlı finans şemasını taşımıyor.');
    return assertSchema(probe,{version:expected});
  } catch(error) {primaryError=error;throw error;}
  finally {try{probe.close();}catch(error){if(primaryError)addCleanupErrors(primaryError,[error]);else throw error;}}
}
function verify(service) {
  const checks = service.db.prepare('PRAGMA integrity_check').all();
  if (checks.some(row=>Object.values(row)[0]!=='ok')) throw new Error('SQLite bütünlük denetimi başarısız.');
  if (service.db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('İlişki bütünlüğü başarısız.');
  const result=service.verifyAll();
  if (!result.ok) throw new Error('Mali bütünlük veya audit denetimi başarısız.');
  return result;
}

function verifySnapshot(backupPath,sourceSchemaVersion) {
  // A v1/v2 backup retains its version. Only an owned verification clone upgrades
  // current complete financial verifier can inspect its preserved old records.
  assertExistingSchema(backupPath,{version:sourceSchemaVersion,allowLegacy:true});
  const verificationDirectory=mkdtempSync(resolve(tmpdir(),'finance-backup-verify-'));
  const verificationPath=resolve(verificationDirectory,'verify.sqlite');
  let checked,primaryError;
  try {
    copyFileSync(backupPath,verificationPath,constants.COPYFILE_EXCL);
    checked=new FinanceService(verificationPath);
    return verify(checked);
  } catch(error) {
    primaryError=error;throw error;
  } finally {
    const cleanupErrors=[];
    if(checked)try{checked.close();}catch(error){cleanupErrors.push(error);}
    try {
      if(dirname(resolve(verificationDirectory))!==resolve(tmpdir()) || !basename(verificationDirectory).startsWith('finance-backup-verify-')) throw new Error('Yedek doğrulama dizini sınır denetimi başarısız.');
      rmSync(verificationDirectory,{recursive:true,force:true});
    }catch(error){cleanupErrors.push(error);}
    if(cleanupErrors.length){
      if(primaryError)addCleanupErrors(primaryError,cleanupErrors);
      else {const error=cleanupErrors.shift();addCleanupErrors(error,cleanupErrors);throw error;}
    }
  }
}

function snapshotBackup(db,{directory,password}={}) {
  if(password!==undefined)return encryptedSnapshot(db,{directory,password});
  if(!directory) throw new Error('Yerel yedek dizini gereklidir.');
  const schemaVersion=Number(db.prepare('PRAGMA main.user_version').get().user_version);
  assertSchema(db,{version:schemaVersion});
  directory=resolve(directory); mkdirSync(directory,{recursive:true});
  const id=randomUUID(); const createdAt=new Date().toISOString();
  const backupPath=resolve(directory,`finance-${createdAt.replace(/[:.]/g,'-')}-${id}.sqlite`);
  const manifestPath=backupPath+'.manifest.json';
  let backupOwned=false,manifestOwned=false,manifestDescriptor=null,backupDescriptor=null;
  try {
    // VACUUM INTO permits an existing empty file. Reserve this exact path
    // exclusively first, so a caught native failure cannot orphan our partial
    // output or transfer ownership of a colliding foreign file.
    backupDescriptor=openSync(backupPath,'wx',0o600);backupOwned=true;
    closeSync(backupDescriptor);backupDescriptor=null;
    db.prepare('VACUUM INTO ?').run(backupPath);
    const integrity=verifySnapshot(backupPath,schemaVersion);
    const manifest={format:'finance-workbench-backup-v1',id,createdAt,sha256:hashFile(backupPath),schemaVersion,
      verificationSchemaVersion:SCHEMA_VERSION,migratedForVerification:schemaVersion<SCHEMA_VERSION,
      file:basename(backupPath),scope:'entire-local-installation',integrity};
    // Record ownership before writing so a partial write can be removed safely.
    // An EEXIST collision never transfers ownership of another file.
    manifestDescriptor=openSync(manifestPath,'wx',0o600);manifestOwned=true;
    writeFileSync(manifestDescriptor,JSON.stringify(manifest,null,2)+'\n',{encoding:'utf8'});
    closeSync(manifestDescriptor);manifestDescriptor=null;
    return {...manifest,backupPath,manifestPath};
  } catch(error) {
    const cleanupErrors=[];
    if(backupDescriptor!==null)try{closeSync(backupDescriptor);}catch(cleanupError){cleanupErrors.push(cleanupError);}
    if(manifestDescriptor!==null)try{closeSync(manifestDescriptor);}catch(cleanupError){cleanupErrors.push(cleanupError);}
    for(const [owned,file]of [[manifestOwned,manifestPath],[backupOwned,backupPath]]) {
      if(owned)try{if(existsSync(file))unlinkSync(file);}catch(cleanupError){cleanupErrors.push(cleanupError);}
    }
    addCleanupErrors(error,cleanupErrors);
    throw error;
  }
}

/** Opt-in: verified plain snapshot in a private 0700 stage directory, encrypted to one *.sqlite.zfenc file, stage removed. */
function encryptedSnapshot(db,{directory,password}) {
  assertBackupPassword(password);
  if(!directory) throw new Error('Yerel yedek dizini gereklidir.');
  directory=resolve(directory); mkdirSync(directory,{recursive:true});
  const stage=mkdtempSync(resolve(directory,'.encrypt-stage-'));
  let outputPath=null,owned=false;
  try {
    const plain=snapshotBackup(db,{directory:stage});
    const manifest={...plain}; delete manifest.backupPath; delete manifest.manifestPath;
    const sealed=encryptBackup(readFileSync(plain.backupPath),manifest,password);
    outputPath=resolve(directory,manifest.file+ENCRYPTED_BACKUP_EXTENSION);
    const descriptor=openSync(outputPath,'wx',0o600);owned=true;
    try{writeFileSync(descriptor,sealed);}finally{closeSync(descriptor);}
    return {...manifest,encrypted:{format:'zentra-finance-encrypted-backup-v1',cipher:'aes-256-gcm',kdf:'scrypt'},backupPath:outputPath,manifestPath:null};
  } catch(error) {
    if(owned)try{unlinkSync(outputPath);}catch(cleanupError){addCleanupErrors(error,[cleanupError]);}
    throw error;
  } finally { rmSync(stage,{recursive:true,force:true}); }
}

/** Restore an encrypted backup: authenticate and decrypt into a private stage, then run the normal verified restore. */
function restoreEncryptedBackup({backupPath,password,targetPath}) {
  const bytes=readFileSync(realpathSync(backupPath));
  const {manifest,plain}=decryptBackup(bytes,password);
  targetPath=resolve(targetPath); assertVacantRestoreTarget(targetPath); mkdirSync(dirname(targetPath),{recursive:true});
  if(typeof manifest.file!=='string'||basename(manifest.file)!==manifest.file||!manifest.file.endsWith('.sqlite')) throw new Error('Desteklenmeyen veya eşleşmeyen yedek manifesti.');
  const stage=mkdtempSync(resolve(dirname(targetPath),'finance-decrypt-stage-'));
  try {
    const plainPath=resolve(stage,manifest.file),manifestPath=plainPath+'.manifest.json';
    writeFileSync(plainPath,plain,{mode:0o600,flag:'wx'}); writeFileSync(manifestPath,JSON.stringify(manifest),{mode:0o600,flag:'wx'});
    return {...restoreBackup({backupPath:plainPath,manifestPath,targetPath}),encrypted:true};
  } finally { plain.fill(0); rmSync(stage,{recursive:true,force:true}); }
}

export function createBackup(service,options) { verify(service);return snapshotBackup(service.db,options); }

/** CLI snapshot operation: never upgrade or rewrite the operator's source. */
export function createBackupFromPath(sourcePath,options) {
  assertExistingSchema(sourcePath,{allowLegacy:true});
  const source=new DatabaseSync(sourcePath,{readOnly:true});
  let primaryError,snapshot;
  try {snapshot=snapshotBackup(source,options);return snapshot;}
  catch(error){primaryError=error;throw error;}
  finally {
    try {source.close();}
    catch(error){
      if(primaryError)addCleanupErrors(primaryError,[error]);
      else if(snapshot)snapshot.sourceCleanup={ok:false,warnings:[{code:typeof error.code==='string'?error.code:'BACKUP_SOURCE_CLOSE_FAILED',
        message:'Doğrulanmış yedek ve manifest oluşturuldu; sahip olunan salt okunur kaynak bağlantısının kapanışı hata bildirdi.'}]};
      else throw error;
    }
  }
}

function assertVacantRestoreTarget(targetPath) {
  // A rollback journal can replay into a newly published SQLite database.
  // lstat also treats dangling links as occupied; never follow or remove them.
  for(const suffix of ['', '-wal', '-shm', '-journal']) {
    let occupied=false;
    try { lstatSync(targetPath+suffix);occupied=true; }
    catch(error) { if(error.code!=='ENOENT')throw error; }
    if(occupied)throw new Error('Hedef veya SQLite yan dosyası zaten var; geri yükleme yalnız yeni izole dosyaya yapılır.');
  }
}

export function restoreBackup({backupPath,manifestPath,targetPath,password}) {
  if(backupPath && !manifestPath && existsSync(backupPath) && isEncryptedBackup(readFileSync(backupPath).subarray(0,8))) return restoreEncryptedBackup({backupPath,password,targetPath});
  if(!backupPath || !manifestPath || !targetPath) throw new Error('Yedek, manifest ve yeni hedef gereklidir.');
  backupPath=realpathSync(backupPath); manifestPath=realpathSync(manifestPath); targetPath=resolve(targetPath);
  assertVacantRestoreTarget(targetPath);
  const manifest=JSON.parse(readFileSync(manifestPath,'utf8'));
  if(manifest.format==='finance-workbench-backup-v1' && Number.isInteger(manifest.schemaVersion) && manifest.schemaVersion>SCHEMA_VERSION) { const error=schemaTooNewError(manifest.schemaVersion);error.message='Desteklenmeyen yedek manifesti: '+error.message;throw error; }
  if(manifest.format!=='finance-workbench-backup-v1' || !SUPPORTED_SCHEMA_VERSIONS.includes(manifest.schemaVersion) || manifest.file!==basename(backupPath)) throw new Error('Desteklenmeyen veya eşleşmeyen yedek manifesti.');
  if(hashFile(backupPath)!==manifest.sha256) throw new Error('Yedek SHA256 doğrulaması başarısız.');
  assertExistingSchema(backupPath,{version:manifest.schemaVersion,allowLegacy:true});
  mkdirSync(dirname(targetPath),{recursive:true});
  // Stage on the same filesystem as the requested target. Publish only a
  // verified, closed database with an atomic create-new link; never overwrite.
  const stageDirectory=mkdtempSync(resolve(dirname(targetPath),'finance-restore-stage-'));
  const stagePath=resolve(stageDirectory,'restore.sqlite');
  let checked,primaryError,publishedResult;
  try {
    copyFileSync(backupPath,stagePath,constants.COPYFILE_EXCL);
    if (hashFile(stagePath)!==manifest.sha256) throw new Error('Kopyalanan yedek SHA256 doğrulaması başarısız.');
    assertExistingSchema(stagePath,{version:manifest.schemaVersion,allowLegacy:true});
    checked=new FinanceService(stagePath);
    const integrity=verify(checked);
    checked.close(); checked=null;
    assertVacantRestoreTarget(targetPath);
    linkSync(stagePath,targetPath);
    // Publication is the restore effect. Failure to remove an owned staging
    // directory afterwards must not report that this verified target failed.
    publishedResult={ok:true,published:true,targetPath,sourceId:manifest.id,sourceSchemaVersion:manifest.schemaVersion,restoredSchemaVersion:SCHEMA_VERSION,
      migrated:manifest.schemaVersion<SCHEMA_VERSION,integrity,cleanup:{ok:true}};
    return publishedResult;
  } catch(error) {
    primaryError=error;
    throw error;
  } finally {
    const cleanupErrors=[];
    if(checked)try{checked.close();}catch(error){cleanupErrors.push(error);}
    try {
      if(dirname(resolve(stageDirectory))!==dirname(targetPath) || !basename(stageDirectory).startsWith('finance-restore-stage-')) throw new Error('Geri yükleme özel dizin sınır denetimi başarısız.');
      rmSync(stageDirectory,{recursive:true,force:true});
    } catch(error){cleanupErrors.push(error);}
    if(cleanupErrors.length) {
      if(primaryError)addCleanupErrors(primaryError,cleanupErrors);
      else if(publishedResult)publishedResult.cleanup={ok:false,ownedStageDirectory:stageDirectory,
        warnings:cleanupErrors.map(error=>({code:typeof error.code==='string'?error.code:'RESTORE_CLEANUP_FAILED',
          message:'Doğrulanmış hedef yayımlandı; özel geçici klasör temizlenemedi. Mevcut hedefi yeniden oluşturmayın.'}))};
      else throw cleanupErrors[0];
    }
  }
}
