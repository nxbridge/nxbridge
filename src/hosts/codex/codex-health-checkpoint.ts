import type {BigIntStats} from 'node:fs';
import {createHash} from 'node:crypto';
import type {PatrolReads} from './codex-patrol-reads.js';
import {matchesRolloutPosition,parseCodexRolloutRecord,readRolloutSeam,ROLLOUT_HEADER_BYTES,rolloutHeader,rolloutPosition,
  rolloutSeamDigest,type RolloutPosition,type RolloutRead,type RolloutSeam} from './codex-rollout.js';


const keys=['model','reasoningEffort','approvalPolicy','approvalsReviewer','permissionProfile','sandbox','turn','usage','compaction'];
type Range=[number,number];
export type HealthSources=Map<string,Range>;
export const HEALTH_SCAN_BYTES=1024*1024;
export interface HealthCheckpoint {
  version:1;sessionId:string;position:RolloutPosition;mtime:string;ctime:string;records:Range[];index:string;
}
export interface HealthRead {
  load:()=>HealthCheckpoint|undefined;
  checkpoint?:HealthCheckpoint;
  patrol?:Pick<PatrolReads,'claim'>;
  budget?:'cold'|'all';
  deferred?:'cold'|'tail';
}
export function rememberSetting(sources:HealthSources,key:string,range:Range):void{
  if(keys.includes(key))sources.set(key,range);
}

const maxReplay=2*1024*1024;
const ranges=(sources:HealthSources)=>[...new Map([...sources.values()].map(range=>[range[0],range])).values()].sort((a,b)=>a[0]-b[0]);

const indexOf=(value:Omit<HealthCheckpoint,'index'>)=>createHash('sha256').update(JSON.stringify(value)).digest('base64url');

export function healthCheckpoint(sessionId:string,sources:HealthSources,stat:BigIntStats,seam:RolloutSeam):HealthCheckpoint|undefined{
  const records=ranges(sources);
  if(records.reduce((n,[start,end])=>n+end-start,0)>maxReplay)return;
  const value={version:1 as const,sessionId,position:rolloutPosition(stat,seam),mtime:String(stat.mtimeNs),ctime:String(stat.ctimeNs),records};
  return{...value,index:indexOf(value)};
}

export async function restoreHealthCheckpoint(health:HealthRead,sessionId:string,stat:BigIntStats,read:RolloutRead){
  const deferred=Symbol();
  try{
    const saved=health.load();
    if(saved?.version!==1||saved.sessionId!==sessionId)return;
    const {index,...value}=saved,{position,records}=value;
    if(!position||position.exactDev!==String(stat.dev)||position.exactIno!==String(stat.ino)||
      position.birthtimeNs!==String(stat.birthtimeNs)||!matchesRolloutPosition(position,stat)||
      Number(stat.size)===position.offset&&(String(stat.mtimeNs)!==value.mtime||String(stat.ctimeNs)!==value.ctime)||
      !Array.isArray(records)||records.length>keys.length||indexOf(value)!==index)return;

    const patrol=health.budget==='cold'&&Number(stat.size)-position.offset<=HEALTH_SCAN_BYTES?undefined:health.patrol;
    let required=0,readingHeader=true;
    const replay:RolloutRead=patrol?(start,length,scratch)=>{
      required+=length;
      const restart=readingHeader&&start?Math.min(position.offset,ROLLOUT_HEADER_BYTES+1,2*required):required;
      if(patrol.claim(length,'health-replay:'+sessionId,true,restart)!==length)throw deferred;
      return read(start,length,scratch);
    }:read;
    const header=await rolloutHeader(replay,position.offset,sessionId);
    if(!header)return;
    readingHeader=false;
    const seam=await readRolloutSeam(replay,position.offset);
    if(seam.bytes.at(-1)!==10||rolloutSeamDigest(seam)!==position.seam)return;
    const rows:{range:Range;row:Record<string,any>}[]=[];
    let floor=header.end,left=maxReplay;
    for(const range of records){
      const [start,end]=range;
      if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<floor||end<=start||end>position.offset||(left-=end-start)<0)return;
      const bytes=await replay(start-1,end-start+1);
      if(bytes.length!==end-start+1||bytes[0]!==10||bytes.indexOf(10,1)!==end-start)return;
      const row=parseCodexRolloutRecord(bytes.subarray(1,-1));
      if(!row)return;
      rows.push({range,row});floor=end;
    }
    return{header,rows,offset:position.offset};
  }catch(error){

    if(error===deferred)return null;
  }
}
