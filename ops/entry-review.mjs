import {readFileSync,lstatSync,statfsSync,existsSync} from 'node:fs';
import {arch,availableParallelism,totalmem} from 'node:os';

// Read only fixed service capability fields. No hostnames, process lists,
// environment secrets, device identifiers, screen text or account details.
export function modelHost(){
  const mib=n=>Math.floor(n/1048576);
  try {
    const available=Number(/^MemAvailable:\s+(\d+)/m.exec(readFileSync('/proc/meminfo','utf8'))?.[1]);
    const names=readFileSync('/proc/cpuinfo','utf8').match(/^flags\s*:(.+)$/m)?.[1]?.trim().split(/\s+/)??[];
    const fs=statfsSync('observer');
    const tools=['python3','curl','tar','gzip','xz','unzip','cmake','g++','llama-cli'];
    return {arch:arch(),cpus:availableParallelism(),totalMiB:mib(totalmem()),
      freeMiB:Number.isSafeInteger(available)?Math.floor(available/1024):null,diskMiB:mib(fs.bavail*fs.bsize),
      avx2:names.includes('avx2'),cuda:existsSync('/dev/nvidia0'),
      glibc:process.report?.getReport().header.glibcVersionRuntime,
      available:tools.filter(t=>existsSync('/usr/bin/'+t)||existsSync('/usr/local/bin/'+t))};
  } catch {return {unavailable:true};}
}
export function consentStatus() {
  const rows=[];
  for(const game of ['foodstars','gossip','tasty']){
    const exists=key=>lstatSync('observer/entry-'+game+'-terms.'+key,{throwIfNoEntry:false})?.isFile();
    if (exists('reserved')) rows.push({game,terms:exists('sent')?'submitted':'unconfirmed'});
  }
  return rows;
}
