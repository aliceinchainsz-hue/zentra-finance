import {resolve,dirname} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

export function supportedRuntime(version) {
  const match=/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(String(version));
  return Boolean(match && Number(match[1])===24 && Number(match[2])>=15);
}

export async function launch({version=process.versions.node,errorOutput=console.error}={}) {
  if(!supportedRuntime(version)) {
    errorOutput(`Zentra Finance: Node.js 24.15.0 veya daha yeni 24.x gerekir. Bulunan sürüm: ${version}. Veri dosyası açılmadı.`);
    process.exitCode=78;return {ok:false,exitCode:78,code:'NODE_VERSION_UNSUPPORTED'};
  }
  try {await import('node:sqlite');}
  catch {errorOutput('Zentra Finance: Node.js SQLite bileşeni yüklenemedi. Node.js 24.15.0 veya daha yeni 24.x kurulumunu kontrol edin. Veri dosyası açılmadı.');process.exitCode=78;return {ok:false,exitCode:78,code:'SQLITE_DEPENDENCY_UNAVAILABLE'};}
  try {
    const {runLocalCli}=await import('../src/server.mjs');
    return await runLocalCli();
  } catch(error) {
    errorOutput(`Zentra Finance: uygulama dosyaları yüklenemedi (${error.code || 'APPLICATION_UNAVAILABLE'}). Paketi rehberdeki ayrı klasöre çıkarın.`);
    process.exitCode=72;return {ok:false,exitCode:72,code:'APPLICATION_UNAVAILABLE'};
  }
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href)await launch();
