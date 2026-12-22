import { existsSync, lstatSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { isOwnedDesktopListener } from './desktop-owner.mjs';
import { supportedRuntime } from './launch.mjs';
import { startFirstAdminWeb } from './first-admin-web.mjs';

function openBrowser(url) {
  const options={stdio:'ignore',windowsHide:true};
  const p=process.platform === 'win32'
    ? spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command',"Start-Process '" + url + "'"],options)
    : spawn(process.platform==='darwin'?'open':'xdg-open',[url],options);
  return new Promise((accept,reject)=>{ p.once('error',reject); p.once('exit',code=>code===0?accept():reject(new Error('BROWSER_UNAVAILABLE'))); });
}
export const createStartupReservation = () => createServer(socket => socket.destroy());

export async function desktop(profile, port, { open = openBrowser } = {}) {
  if (!supportedRuntime(process.versions.node) || typeof profile!=='string' || !Number.isInteger(port) || port<1024 || port>65535) return 78;
  const db=resolve(profile,'finance.sqlite');
  if (!existsSync(db)) {
    if (!existsSync(dirname(resolve(profile)))) return 77;
    const reservation=createStartupReservation();
    try { await new Promise((ok,fail)=>{reservation.once('error',fail);reservation.listen(port,'127.0.0.1',ok);}); }
    catch { console.error('Zentra Finance: bağlantı noktası dolu. Hesap oluşturulmadı.'); return 73; }
    try {
      const gui=await startFirstAdminWeb(profile);
      try { await open(gui.url); } catch { await gui.close(); return 76; }
      if (!await gui.done) return 77;
    } finally { await new Promise(resolve=>reservation.close(resolve)); }
  }
  if (!lstatSync(db).isFile()) return 77;
  const {startLocal}=await import('../src/server.mjs');
  const started=await startLocal({dbPath:db,port,errorOutput:message=>{
    if(!message.includes('portu kullanımda'))console.error(message);
  }});
  if (!started.ok && !(started.code==='PORT_IN_USE' && await isOwnedDesktopListener(port,profile,fileURLToPath(import.meta.url)))) {
    if(started.code==='PORT_IN_USE')console.error('Zentra Finance: bağlantı noktası başka bir süreçte; tarayıcı açılmadı.');
    return started.exitCode;
  }
  if(started.ok) for(const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>started.app.close().then(()=>process.exit(0)).catch(()=>process.exit(1)));
  await open('http://127.0.0.1:'+port+'/').catch(()=>{console.log('Tarayıcıda http://127.0.0.1:'+port+'/ adresini açın.');});
  return 0;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) try {
  if(process.argv.length!==4) process.exitCode=78;
  else process.exitCode=await desktop(process.argv[2],Number(process.argv[3]));
} catch { console.error('Zentra Finance açılamadı. Mevcut profil değiştirilmedi.'); process.exitCode=74; }
