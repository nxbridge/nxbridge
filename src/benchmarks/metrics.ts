import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import type {Profiler} from 'node:inspector';
import path from 'node:path';
import {createHistogram,performance,PerformanceObserver,type PerformanceEntry} from 'node:perf_hooks';
import {setImmediate} from 'node:timers/promises';
import {windowsPowerShell} from '../shared/windows-tools.js';
import {fileGroup,installProbes} from './probes.js';


export function percentiles(values:number[]){
  const sorted=values.toSorted((a,b)=>a-b),count=sorted.length;
  const at=(p:number)=>sorted[Math.ceil(p*count)-1]??null;
  return {count,p50:at(.50),p95:at(.95),p99:at(.99),max:at(1)};
}


function disk(home:string){
  const groups:Record<string,{files:number;bytes:number}>={};
  let files=0,bytes=0;
  function visit(directory:string){
    for(const entry of fs.readdirSync(directory,{withFileTypes:true})){
      const file=path.join(directory,entry.name);
      if(entry.isDirectory())visit(file);
      else if(entry.isFile()){
        const stat=fs.lstatSync(file,{throwIfNoEntry:false});
        if(!stat?.isFile())continue;
        const stats=groups[fileGroup(file)]??={files:0,bytes:0};
        stats.files++;stats.bytes+=stat.size;
        files++;bytes+=stat.size;
      }
    }
  }
  visit(home);
  return {files,bytes,groups};
}


const readProcFile=fs.readFileSync;
function procIo(){
  if(process.platform!=='linux')return;
  try{
    const text=readProcFile('/proc/self/io','utf8');
    const values=Object.fromEntries([...text.matchAll(/^(\w+): (\d+)$/gm)].map(([,name,value])=>[name,Number(value)]));
    return {values,probeBytes:Buffer.byteLength(text)};
  }catch{return;}
}

function ioDelta(before:ReturnType<typeof procIo>,after:ReturnType<typeof procIo>,usage:NodeJS.ResourceUsage){
  const now=process.resourceUsage();
  const blocks=process.platform==='win32'?null:{fsRead:now.fsRead-usage.fsRead,fsWrite:now.fsWrite-usage.fsWrite};
  if(!before||!after)return {blocks,procSelfIo:null};
  const procSelfIo=Object.fromEntries(Object.keys(before.values).map(key=>[key,after.values[key]!-before.values[key]!]));

  return {blocks,procSelfIo,probeReadBytes:before.probeBytes};
}


function windowsReadBytes(){
  const command=`$ErrorActionPreference='Stop';(Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId=${process.pid}' -Property ReadTransferCount).ReadTransferCount`;
  const value=execFileSync(windowsPowerShell(),['-NoProfile','-NonInteractive','-Command',command],
    {encoding:'utf8',windowsHide:true,timeout:10000}).trim();
  if(!/^\d+$/.test(value))throw Error('读取本进程 ReadTransferCount 失败。');
  return Number(value);
}

function samples(profile:Profiler.Profile){
  const hits=new Map<string,number>();
  for(const {callFrame,hitCount} of profile.nodes){
    if(!hitCount)continue;
    const label=[path.basename(callFrame.url),callFrame.lineNumber+1,callFrame.functionName].join(':');
    hits.set(label,(hits.get(label)??0)+hitCount);
  }
  return {intervalUs:2000,count:profile.samples?.length??0,
    topSelfHits:Object.fromEntries([...hits].sort((a,b)=>b[1]-a[1]).slice(0,24))};
}

function observe(){
  const start=performance.now();
  let end=Infinity;
  const gc={count:0,totalMs:0,maxMs:0};
  function add(entries:PerformanceEntry[]){
    for(const entry of entries)if(entry.startTime>=start&&entry.startTime<end){
      gc.count++;gc.totalMs+=entry.duration;gc.maxMs=Math.max(gc.maxMs,entry.duration);
    }
  }
  const observer=new PerformanceObserver(list=>add(list.getEntries()));
  observer.observe({entryTypes:['gc']});


  const resolutionMs=10,lag=createHistogram(),peak=process.memoryUsage();
  let previous=start,lastMemory=start,memorySamples=1;
  function tick(now:number){
    const delay=Math.max(0,now-previous-resolutionMs);
    lag.record(1+Math.round(delay*1000));
    previous=now;
    if(now-lastMemory>=100){
      const usage=process.memoryUsage();
      for(const key of Object.keys(peak) as (keyof NodeJS.MemoryUsage)[])peak[key]=Math.max(peak[key],usage[key]);
      lastMemory=now;memorySamples++;
    }
  }
  const timer=setInterval(()=>tick(performance.now()),resolutionMs);
  return {
    stop(){
      clearInterval(timer);
      end=performance.now();
      if(end-previous>=resolutionMs)tick(end);
    },
    disconnect(){observer.disconnect();},
    result(){
      add(observer.takeRecords());
      const ms=(us:number)=>lag.count?(us-1)/1000:null;
      const loopDelayMs={resolutionMs,count:lag.count,p50:ms(lag.percentile(50)),p95:ms(lag.percentile(95)),p99:ms(lag.percentile(99)),max:ms(lag.max)};
      return {gc,loopDelayMs,periodicMemory:{samples:memorySamples,peak}};
    },
  };
}

async function profileRun<T extends object>(run:()=>Promise<T>){
  const {Session}=await import('node:inspector/promises');
  const session=new Session();
  session.connect();
  try{
    await session.post('Profiler.enable');
    await session.post('Profiler.setSamplingInterval',{interval:2000});
    const {stop,...counters}=await installProbes();
    try{
      await session.post('Profiler.start');
      const observer=observe();
      try{
        let metrics;
        try{metrics=await run();}finally{observer.stop();}
        const {profile}=await session.post('Profiler.stop');

        await setImmediate();
        return {...metrics,profile:{...counters,...observer.result(),cpuSamples:samples(profile)}};
      }finally{observer.disconnect();}
    }finally{stop();}
  }finally{session.disconnect();}
}

let active=false;


export async function measure(home:string,instrumented:boolean,run:()=>Promise<void>,reportReads=false){
  if(active)throw new Error('同一进程不能并行测量多个阶段。');
  active=true;
  try{
    const initial=disk(home);
    async function window(){

      const windows=reportReads&&process.platform==='win32'?windowsReadBytes():undefined;
      const before=process.memoryUsage(),usage=process.resourceUsage(),io=procIo();
      const cpu=process.cpuUsage(),start=performance.now();
      await run();
      const wallMs=performance.now()-start,{user,system}=process.cpuUsage(cpu);
      const counters=ioDelta(io,procIo(),usage);
      function readRate(){
        const bytes=windows!==undefined?windowsReadBytes()-windows:
          (counters.procSelfIo?.rchar??NaN)-(counters.probeReadBytes??0);
        if(!Number.isSafeInteger(bytes)||bytes<0)throw Error('当前平台无法取得可靠的进程读取计数。');

        return{source:windows!==undefined?'ReadTransferCount':'/proc/self/io:rchar',bytes,MBps:bytes/1000/wallMs};
      }
      return {wallMs,io:{...counters,...(reportReads?{read:readRate()}:{})},cpu:{userMs:user/1000,systemMs:system/1000,corePercent:wallMs?(user+system)/10/wallMs:null},
        memory:{before,after:process.memoryUsage(),processPeakRssBytes:process.resourceUsage().maxRSS*1024}};
    }
    const measurements=instrumented?await profileRun(window):await window();
    const final=disk(home);
    return {instrumented,...measurements,disk:{before:initial,after:final,deltaBytes:final.bytes-initial.bytes,deltaFiles:final.files-initial.files}};
  }finally{active=false;}
}
