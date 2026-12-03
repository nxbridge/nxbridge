import {execFile} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {promisify} from 'node:util';

type LinuxClock={bootMs:number;ticksPerSecond:number};

                                    
export function processStartTimeUpperBound(procStart:string,platform:NodeJS.Platform,linux?:LinuxClock):number|undefined{
  if(platform==='darwin'){
    const start=Date.parse(procStart+' UTC');
    return Number.isFinite(start)?start+1000:undefined;
  }
  if(!/^\d{1,20}$/.test(procStart))return;
  if(platform==='win32'){
    const time=BigInt(procStart),ms=Number(time/10000n-11644473600000n);
                                                  
    return ms>=0&&ms<=Date.now()?ms+1:undefined;
  }
  if(platform==='linux'&&linux)return linux.bootMs+1000+(Number(procStart)+1)*1000/linux.ticksPerSecond;
}

let linuxClock:Promise<LinuxClock|undefined>|undefined;

                                                              
export async function processStartWallClock():Promise<(procStart:string)=>number|undefined>{
  const platform=process.platform;
  if(platform!=='linux')return procStart=>processStartTimeUpperBound(procStart,platform);
  linuxClock??=(async()=>{
    try{
      const boot=Number(/^btime (\d+)$/m.exec(readFileSync('/proc/stat','utf8'))?.[1]);
      const {stdout}=await promisify(execFile)('getconf',['CLK_TCK'],{timeout:1500});
      const ticksPerSecond=Number(stdout.trim());
      if(boot>0&&Number.isSafeInteger(ticksPerSecond)&&ticksPerSecond>0)return{bootMs:boot*1000,ticksPerSecond};
    }catch{                               }
  })();
  const clock=await linuxClock;
  if(!clock)linuxClock=undefined;
  return procStart=>processStartTimeUpperBound(procStart,platform,clock);
}
