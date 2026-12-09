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

let linuxTicksPerSecond:Promise<number|undefined>|undefined;

export function readLinuxBootMs(readStat:()=>string=()=>readFileSync('/proc/stat','utf8')):number|undefined{
  try{
    const boot=Number(/^btime (\d+)$/m.exec(readStat())?.[1]);
    return boot>0?boot*1000:undefined;
  }catch{return undefined;}
}


export async function processStartWallClock(
  options:{readStat?:()=>string;ticksPerSecond?:number;platform?:NodeJS.Platform}={},
):Promise<(procStart:string)=>number|undefined>{
  const platform=options.platform??process.platform;
  if(platform!=='linux')return procStart=>processStartTimeUpperBound(procStart,platform);
  const bootMs=readLinuxBootMs(options.readStat);
  if(bootMs===undefined)return()=>undefined;
  let ticksPerSecond=options.ticksPerSecond;
  if(ticksPerSecond===undefined){
    linuxTicksPerSecond??=(async()=>{
      try{
        const {stdout}=await promisify(execFile)('getconf',['CLK_TCK'],{timeout:1500});
        const parsed=Number(stdout.trim());
        if(Number.isSafeInteger(parsed)&&parsed>0)return parsed;
      }catch{                        }
    })();
    ticksPerSecond=await linuxTicksPerSecond;
    if(ticksPerSecond===undefined)linuxTicksPerSecond=undefined;
  }
  if(ticksPerSecond===undefined||!Number.isSafeInteger(ticksPerSecond)||ticksPerSecond<=0)return()=>undefined;
  const clock:LinuxClock={bootMs,ticksPerSecond};
  return procStart=>processStartTimeUpperBound(procStart,platform,clock);
}
