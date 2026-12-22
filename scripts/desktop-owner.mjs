import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';

const execute=promisify(execFile);
const inspect=String.raw`$ErrorActionPreference='Stop'
$listener=@(Get-NetTCPConnection -State Listen -LocalAddress '127.0.0.1' -LocalPort ([int]$env:ZENTRA_INSPECT_PORT))
if($listener.Count -ne 1){exit 1}
$owning=[int]$listener[0].OwningProcess
$p=Get-CimInstance Win32_Process -Filter "ProcessId=$owning"
if(!$p -or !$p.ExecutablePath -or !$p.CommandLine){exit 1}
@{executable=$p.ExecutablePath; command=$p.CommandLine}|ConvertTo-Json -Compress`;
function normalize(path) {
  try {return realpathSync(path).toLowerCase();}catch{return null;}
}
// These launch arguments are paths and a decimal port. Only the unambiguous
// basic Windows quoting subset is accepted; exotic or suspicious input fails closed.
export function matchesDesktopOwner(result, executable, launcher, profile, port) {
  if(!result || typeof result.command!=='string' || typeof result.executable!=='string')return false;
  const pieces=result.command.trim().match(/"[^"\r\n]*"|[^\s"\r\n]+/g);
  if(pieces?.length!==4 || pieces.join(' ')!==result.command.trim().replace(/(".*?"|[^\s"]+)\s+/g,'$1 '))return false;
  const unquote=s=>s.startsWith('"')?s.slice(1,-1):s;
  const [argv0,entry,argument,listen]=pieces.map(unquote);
  const target=normalize(executable), script=normalize(launcher), location=normalize(profile);
  return Boolean(target&&script&&location&&normalize(result.executable)===target&&
    (normalize(argv0)===target||argv0.toLowerCase()==='node'||argv0.toLowerCase()==='node.exe')&&
    normalize(entry)===script&&normalize(argument)===location&&listen===String(port));
}
export async function isOwnedDesktopListener(port, profile, launcher, executable=process.execPath) {
  if(process.platform!=='win32') return false;
  try {
    const exe=resolve(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    const {stdout}=await execute(exe,['-NoProfile','-NonInteractive','-Command',inspect],{
      env:{...process.env,ZENTRA_INSPECT_PORT:String(port)},windowsHide:true,encoding:'utf8',timeout:5000,maxBuffer:65536
    });
    return matchesDesktopOwner(JSON.parse(stdout.replace(/^\uFEFF/,'')),executable,launcher,profile,port);
  }catch{return false;}
}
