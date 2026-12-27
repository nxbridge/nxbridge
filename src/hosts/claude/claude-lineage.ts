import path from 'node:path';
import {open,realpath} from 'node:fs/promises';
import {matchesProcess,processArguments,processIdentity} from '../../process/process.js';
import {normalizedHome} from '../../integration/hooks/session-bindings.js';
import type {RegisterInput} from '../../types.js';

const sessionId=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const argument=(args:readonly string[],name:string)=>{
  const index=args.findIndex(value=>value===name||value.startsWith(name+'='));
  if(index<0)return;
  const value=args[index]!;
  return value===name?args[index+1]:value.slice(name.length+1);
};


function claudeForkArgument(args:readonly string[],current:string):{id:string;file?:string}|undefined{
  const end=args.indexOf('--'),options=end<0?args:args.slice(0,end);
  if(!options.includes('--fork-session')&&!options.includes('--fork-session=true'))return;

  if(argument(options,'--session-id')!==current)return;
  const resume=argument(options,'--resume')??argument(options,'-r');if(!resume||resume.startsWith('-'))return;
  const parent=path.posix.basename(resume.replaceAll('\\','/')).replace(/\.jsonl$/i,'');
  if(!sessionId.test(parent)||parent===current)return;
  return{ id:parent,...(resume===parent?{}:{file:resume})};
}

export function claudeForkParent(args:readonly string[],current:string):string|undefined{
  return claudeForkArgument(args,current)?.id;
}

interface TranscriptScan {
  identity:string;offset:number;pending:Buffer;discarding:boolean;targets:Set<string>;size:number;mtimeMs:number;
}
export interface ClaudeLineageSource {sessionId:string;transcripts:string[]}
export interface ClaudeLineageObservation {parents:string[];pending?:true;pathUnverified?:true}


export class ClaudeLineage {
  private arguments=new Map<string,Promise<readonly string[]|undefined>>();
  private scans=new Map<string,TranscriptScan>();
  private reading=new Map<string,Promise<TranscriptScan>>();
  constructor(private readArguments=async(input:RegisterInput)=>{
    const native=input.endpoint.native??input.endpoint;
    if(!native.pid||!native.procStart)return;
    const identity=await processIdentity(native.pid);
    if(identity.startedAt!==native.procStart&&!matchesProcess({procStart:native.procStart},identity))return;
    return processArguments(identity,1500);
  }){}

  private continued(file:string,deadline:number):Promise<TranscriptScan>{
    const previous=this.reading.get(file);if(previous)return previous;
    const next=this.scan(file,deadline).finally(()=>this.reading.delete(file));
    this.reading.set(file,next);return next;
  }
  private async scan(file:string,deadline:number):Promise<TranscriptScan>{
    const handle=await open(file,'r');
    try{
      const stat=await handle.stat(),identity=[stat.dev,stat.ino,stat.birthtimeMs].join(':');
      if(!stat.isFile())throw new Error('原生日志不是普通文件');
      let scan=this.scans.get(file);
      if(!scan||scan.identity!==identity||stat.size<scan.offset||stat.size===scan.size&&stat.mtimeMs!==scan.mtimeMs)
        scan={identity,offset:0,pending:Buffer.alloc(0),discarding:false,targets:new Set(),size:stat.size,mtimeMs:stat.mtimeMs};
      this.scans.delete(file);this.scans.set(file,scan);
      const buffer=Buffer.allocUnsafe(Math.min(256*1024,stat.size-scan.offset));
      while(scan.offset<stat.size&&performance.now()<deadline){
        const {bytesRead}=await handle.read(buffer,0,Math.min(buffer.length,stat.size-scan.offset),scan.offset);
        if(!bytesRead)break;
        scan.offset+=bytesRead;let start=0;
        const chunk=buffer.subarray(0,bytesRead);
        for(let index=chunk.indexOf(10);index>=0;index=chunk.indexOf(10,start)){
          const part=chunk.subarray(start,index);
          const line=scan.discarding||scan.pending.length+part.length>64*1024?undefined:scan.pending.length?Buffer.concat([scan.pending,part]):part;
          if(line?.includes('continued-in'))try{
            const record=JSON.parse(line.toString('utf8'));
            if(record?.type==='continued-in'&&typeof record.continuedInSessionId==='string'&&sessionId.test(record.continuedInSessionId))scan.targets.add(record.continuedInSessionId);
          }catch{}
          scan.pending=Buffer.alloc(0);scan.discarding=false;start=index+1;
        }
        const tail=chunk.subarray(start);
        if(!scan.discarding&&tail.length){
          if(scan.pending.length+tail.length>64*1024){scan.pending=Buffer.alloc(0);scan.discarding=true;}
          else scan.pending=Buffer.concat([scan.pending,tail]);
        }
      }

      scan.size=stat.size;scan.mtimeMs=stat.mtimeMs;
      return scan;
    }finally{await handle.close();}
  }

  async observe(input:RegisterInput,sources:readonly ClaudeLineageSource[]):Promise<ClaudeLineageObservation>{
    if(!sessionId.test(input.sessionId)||!input.endpoint.configHome)return{parents:[]};
    const native=input.endpoint.native??input.endpoint,key=JSON.stringify([native.pid,native.procStart]);
    let reading=this.arguments.get(key);
    if(!reading){
      reading=this.readArguments(input).catch(()=>undefined);this.arguments.set(key,reading);
      if(this.arguments.size>128)this.arguments.delete(this.arguments.keys().next().value!);
    }
    const args=await reading,fork=args&&claudeForkArgument(args,input.sessionId),parents=new Set<string>();
    if(fork&&!fork.file)parents.add(fork.id);
    if(!args)this.arguments.delete(key);
    const home=await realpath(path.join(input.endpoint.configHome,'projects')).then(normalizedHome,()=>undefined);
    if(!home)return{parents:[...parents],...(fork?.file?{pathUnverified:true}:{})};
    const requested=fork?.file?await realpath(path.resolve(input.cwd,fork.file)).then(normalizedHome,()=>undefined):undefined;
    const deadline=performance.now()+75;
    let pending=false;
    const files=new Set<string>();
    for(const source of sources){
      if(source.sessionId===input.sessionId||!sessionId.test(source.sessionId))continue;
      for(const file of source.transcripts)try{
        if(!path.isAbsolute(file)||path.basename(file).toLowerCase()!==source.sessionId.toLowerCase()+'.jsonl')continue;
        const resolved=normalizedHome(await realpath(file)),relative=path.relative(home,resolved),parts=relative.split(path.sep);
        if(parts.length!==2||relative.startsWith('..'+path.sep)||path.isAbsolute(relative)||files.has(resolved)||
          path.basename(resolved).toLowerCase()!==source.sessionId.toLowerCase()+'.jsonl')continue;
        files.add(resolved);
        if(fork?.id===source.sessionId&&resolved===requested)parents.add(fork.id);

        const parent=parents.size===1&&fork&&parents.has(fork.id);
        const known=this.scans.get(resolved);
        const scan=parent&&!known?await this.continued(resolved,Math.min(deadline,performance.now()+10)):await this.continued(resolved,deadline);
        if(scan.targets.has(input.sessionId))parents.add(source.sessionId);
        if(!parent&&scan.offset<scan.size)pending=true;
      }catch(error){if(!parents.size&&(error as NodeJS.ErrnoException).code!=='ENOENT')pending=true;}
    }

    if(this.scans.size>256)for(const [file,scan] of this.scans)if(!files.has(file)&&!this.reading.has(file)&&scan.offset===scan.size)this.scans.delete(file);
    return{parents:[...parents],...(pending&&!parents.size?{pending:true}:{}),...(fork?.file&&!parents.has(fork.id)?{pathUnverified:true}:{})};
  }
}
