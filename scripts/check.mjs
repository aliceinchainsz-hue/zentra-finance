import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { moneyLintViolations } from './money-lint.mjs';

// Dependency-free static checks: syntax of every JS module, JSON validity and zero runtime dependencies.
function files(dir) { return readdirSync(dir,{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?(dir==='test'&&entry.name==='artifacts'?[]:files(join(dir,entry.name))):[join(dir,entry.name)]); }
const all=['src','scripts','public','test','tools'].flatMap(files);
const scripts=all.filter(path=>/\.(mjs|js)$/.test(path));
const problems=[];
for(const path of scripts) { const result=spawnSync(process.execPath,['--check',path],{encoding:'utf8',windowsHide:true}); if(result.status!==0) { process.stderr.write(result.stderr); problems.push(path); } }
const jsonFiles=['package.json',...files('docs').filter(path=>path.endsWith('.json'))];
for(const path of jsonFiles) { try { JSON.parse(readFileSync(path,'utf8')); } catch(error) { problems.push(path); process.stderr.write(`Geçersiz JSON / invalid JSON: ${path}: ${error.message}\n`); } }
const pkg=JSON.parse(readFileSync('package.json','utf8'));
for(const field of ['dependencies','optionalDependencies','peerDependencies']) if(pkg[field]&&Object.keys(pkg[field]).length) { problems.push('package.json'); process.stderr.write(`package.json "${field}" boş olmalı (sıfır bağımlılık ilkesi).\n`); }
for(const path of all.filter(path=>/^(src|public)[\\/].*\.(mjs|js)$/u.test(path))) for(const location of moneyLintViolations(readFileSync(path,'utf8'),path.replaceAll('\\','/'))) { problems.push(location); process.stderr.write('Para alanında Number/parseFloat/parseInt (kesin ondalık/BigInt kullanın): '+location+'\n'); }
if(problems.length) { process.stderr.write(`${problems.length} kontrol başarısız / checks failed.\n`); process.exitCode=1; }
else console.log(`${scripts.length} JavaScript dosyası sözdizimi kontrolünden, ${jsonFiles.length} JSON dosyası doğrulamadan geçti; para lint temiz; çalışma zamanı bağımlılığı yok.`);
