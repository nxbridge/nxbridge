import {embeddedSource} from "../shared/embedded-source.js";
import { createRequire } from 'node:module';
import {displayTimestamp} from '../shared/time.js';
import {probeBrokerOwner} from '../ipc/broker-owner.js';
import {startupReservationNoticeObserver} from './broker-startup.js';
import { existsSync,statSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { probeProcesses } from '../process/process.js';
import type { Host } from '../types.js';
import type {RuntimeNotice} from './health/contracts.js';

function outageAction(home:string):string{
  try{
    if(startupReservationNoticeObserver(home)())return 'Startup or update reserved. Messages are kept. No action now.';
    const lock=probeBrokerOwner(home);
    if(lock.state!=='held')return 'No active coordinator lock. Run nxbridge bootstrap once (proof-first restart). If it fails, tell the user its one-line result.';
    return 'Coordinator lock still held'+(lock.owner?' (recorded PID '+lock.owner.pid+')':'')+'. nxbridge will recheck. Do not start a second coordinator.';
  }catch{return 'Coordinator ownership could not be verified. nxbridge will recheck. Do not start a second coordinator.';}
}

export const BROKER_OUTAGE_DELAY_MS=120000;
export const BROKER_OUTAGE_STABLE_MS=120000;
export const BROKER_OUTAGE_GAP_MS=60000;
export const BROKER_OUTAGE_COOLDOWN_MS=3600000;
export const BROKER_OUTAGE_RESERVATION_MS=60000;
export const BROKER_OUTAGE_ENQUEUED_MS=120000;
const clockSkewMs=5000;
const claimantBackoffMs=60000;

export interface OutageClaimant {host:Host;peerId:string;sessionId:string;pid:number;procStart:string;generationFormat?:import('../process/process.js').GenerationFormat;roomScope?:string}
interface Claim extends OutageClaimant {state:'reserved'|'enqueued'|'admitted';at:number;attemptId?:string}
interface Outage {
  epoch:string;since:number;lastAt:number;qualified?:boolean;closedAt?:number;healthySince?:number;healthyAt?:number;
  interruptedHeartbeatAt?:number;
  lastWakeAt?:number;claim?:Claim;excluded?:Record<string,number|boolean>;passive?:Record<string,boolean>;
  roomPassive?:Record<string,string>;recoveryAdmitted?:boolean;recovery?:Record<string,boolean>;
}
const file=(home:string)=>path.join(home,'run','broker-outage.db');

const scope=(value:OutageClaimant)=>JSON.stringify([value.host,value.peerId,value.sessionId,value.pid,value.procStart]);
const sameWindow=(a:OutageClaimant|undefined,b:OutageClaimant)=>!!a&&a.host===b.host&&a.peerId===b.peerId&&a.sessionId===b.sessionId&&a.pid===b.pid&&a.procStart===b.procStart;
const same=(a:OutageClaimant|undefined,b:OutageClaimant)=>sameWindow(a,b)&&a?.roomScope===b.roomScope;
const failures=new Map<string,string>();
const recoveryLifetimeMs=300000;
const closedLedgers=new Map<string,{version:string;closedAt:number;hasRecovery:boolean}>();
const hasRecovery=(value:Outage)=>!value.recoveryAdmitted&&
  (!!value.claim&&(value.claim.roomScope===undefined||value.claim.state==='admitted')||
    Object.values(value.passive??{}).some(Boolean)||Object.values(value.roomPassive??{}).some(Boolean));
function receivedOutage(value:Outage,actor:OutageClaimant):boolean{

  if(actor.roomScope===undefined&&value.claim?.roomScope===undefined&&!value.roomPassive)return true;
  if(value.claim?.state==='admitted'&&same(value.claim,actor))return true;
  return actor.roomScope===undefined?!!value.passive?.[scope(actor)]:value.roomPassive?.[scope(actor)]===actor.roomScope;
}
function closedLedger(home:string,now:number){
  const cached=closedLedgers.get(home);
  if(cached&&cached.closedAt<=now+clockSkewMs&&!failures.has(home)&&cached.version===ledgerVersion(home))return cached;
}
function ledgerVersion(home:string):string|undefined{

  try{const stat=statSync(file(home),{bigint:true});return [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');}
  catch{return;}
}
export function brokerOutageDiagnostic(home:string):string|undefined{return failures.get(home);}

export interface OutageLedgerIssue {kind:'busy'|'access'|'invalid'|'unreadable';file:string;code?:string}
function ledgerIssue(home:string,error:unknown):OutageLedgerIssue{
  const {code,errcode}=error as {errcode?:number;code?:string};
  const sqliteCode=typeof errcode==='number'?errcode&255:undefined;
  const kind=sqliteCode===5||sqliteCode===6?'busy':
    code==='EACCES'||code==='EPERM'?'access':
      sqliteCode===11||sqliteCode===26||error instanceof SyntaxError?'invalid':'unreadable';
  return{kind,file:file(home),...(code?{code}:{})};
}
export function outageLedgerDiagnosticText(issue:OutageLedgerIssue):string{
  return issue.kind==='busy'?'broker outage ledger busy; automatic recovery claim unknown':
    'broker outage ledger unavailable; automatic recovery claim unknown'+(issue.code?': '+issue.code:'');
}
function outageRow(data:unknown):Outage {
  const value=JSON.parse(String(data)) as Outage|null;
  if(typeof value?.epoch!=='string'||!Number.isFinite(value.since)||!Number.isFinite(value.lastAt))
    throw new SyntaxError('invalid outage record');
  const claim=value.claim;

  if(claim!==undefined&&(!claim||!['reserved','enqueued','admitted'].includes(claim.state)||
    !['claude','codex','agy'].includes(claim.host)||![claim.peerId,claim.sessionId,claim.procStart].every(field=>typeof field==='string'&&field.length>0)||
    !Number.isSafeInteger(claim.pid)||claim.pid<=0||!Number.isFinite(claim.at)||
    claim.roomScope!==undefined&&(!claim.roomScope||typeof claim.roomScope!=='string'||!claim.attemptId||typeof claim.attemptId!=='string')))
    throw new SyntaxError('invalid outage claim');
  return value;
}


export function inspectBrokerOutageLedger(home:string):OutageLedgerIssue|undefined{
  let db:DatabaseSync|undefined;
  try{
    if(!statSync(file(home)).isFile())return{kind:'unreadable',file:file(home)};
    const {DatabaseSync:Database}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    db=new Database(file(home),{readOnly:true,timeout:0});
    const row=db.prepare(                          embeddedSource("sql", `SELECT data FROM outage WHERE slot=1`)).get();
    if(row)outageRow(row.data);
  }catch(error){
    if((error as NodeJS.ErrnoException).code!=='ENOENT')return ledgerIssue(home,error);
  }finally{db?.close();}
}


function transaction<T>(home:string,work:(value:Outage|undefined)=>{value?:Outage;result:T}):T|undefined{
  if(!existsSync(path.join(home,'run')))return;
  let db:DatabaseSync|undefined;
  try{
    const {DatabaseSync:Database}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    db=new Database(file(home),{timeout:0});
    db.exec(                          embeddedSource("sql", `CREATE TABLE IF NOT EXISTS outage(slot INTEGER PRIMARY KEY CHECK(slot=1),data TEXT NOT NULL); BEGIN IMMEDIATE`));
    const row=db.prepare(                          embeddedSource("sql", `SELECT data FROM outage WHERE slot=1`)).get();
    const original=row?outageRow(row.data):undefined;
    if(original?.claim?.state==='admitted'&&original.lastWakeAt===undefined)original.lastWakeAt=original.claim.at;
    const before=row?String(row.data):undefined,{value,result}=work(original);
    const after=value?JSON.stringify(value):undefined;
    if(after&&after!==before){db.prepare(                          embeddedSource("sql", `INSERT OR REPLACE INTO outage VALUES(1,?)`)).run(after);db.exec(                          embeddedSource("sql", `COMMIT`));}
    else{

      if(value?.closedAt!==undefined){
        const version=ledgerVersion(home);
        if(version)closedLedgers.set(home,{version,closedAt:value.closedAt,hasRecovery:hasRecovery(value)});
      }
      db.exec(                          embeddedSource("sql", `ROLLBACK`));
    }
    if(after!==before)closedLedgers.delete(home);
    failures.delete(home);return result;
  }catch(error){
    const issue=ledgerIssue(home,error),detail=outageLedgerDiagnosticText(issue);
    if(issue.kind==='busy'){failures.set(home,detail);return;}
    if(failures.get(home)!==detail){failures.set(home,detail);try{process.stderr.write(detail+'\n');}catch{                 }}
    return;
  }finally{
    try{if(db?.isTransaction)db.exec(                          embeddedSource("sql", `ROLLBACK`));}catch{             }
    try{db?.close();}catch{             }
  }
}
export function brokerOutageState(home:string):Outage|undefined{
  if(!existsSync(file(home)))return;
  return transaction(home,value=>({result:value}));
}
function normalizeClock(value:Outage,now:number):void{
  if(value.lastAt>now+clockSkewMs||value.since>now+clockSkewMs){value.since=now;value.lastAt=now;value.qualified=false;}
  if(value.lastWakeAt!==undefined&&value.lastWakeAt>now+clockSkewMs)value.lastWakeAt=now;
  if(value.closedAt!==undefined&&value.closedAt>now+clockSkewMs)value.closedAt=now;
  if(value.healthyAt!==undefined&&value.healthyAt>now+clockSkewMs){delete value.healthySince;delete value.healthyAt;}
  if(value.interruptedHeartbeatAt!==undefined&&value.interruptedHeartbeatAt>now+clockSkewMs)delete value.interruptedHeartbeatAt;
  if(value.claim&&value.claim.at>now+60000)value.claim.at=value.claim.state==='admitted'?now:now-(value.claim.state==='reserved'?BROKER_OUTAGE_RESERVATION_MS:BROKER_OUTAGE_ENQUEUED_MS)-1;
  for(const [key,until] of Object.entries(value.excluded??{}))if(typeof until==='number'){
    if(until<=now)delete value.excluded![key];
    else if(until>now+claimantBackoffMs)value.excluded![key]=now+claimantBackoffMs;
  }
}

function interruptRecovery(value:Outage):void{
  if(value.healthyAt!==undefined)value.interruptedHeartbeatAt=value.healthyAt;
  delete value.healthySince;delete value.healthyAt;
}
function reachable(value:Outage,now:number,healthy=true):void{
  normalizeClock(value,now);
  if(value.closedAt!==undefined)return;
  if(!healthy){interruptRecovery(value);return;}

  const latest=value.healthyAt??value.interruptedHeartbeatAt;
  if(latest!==undefined&&now<=latest)return;
  if(value.healthyAt===undefined||now-value.healthyAt>BROKER_OUTAGE_GAP_MS)value.healthySince=now;
  value.healthyAt=now;
  delete value.interruptedHeartbeatAt;
  if(now-(value.healthySince??now)>=BROKER_OUTAGE_STABLE_MS)value.closedAt??=now;
}

export function observeBrokerReachable(home:string,now=Date.now(),healthy=true):void{
  if(closedLedger(home,now)||!existsSync(file(home)))return;
  transaction(home,value=>{if(value)reachable(value,now,healthy);return{value,result:undefined};});
}
function release(value:Outage,now:number,exclude=true):void{
  if(!value.claim)return;
  value.qualified??=true;
  if(exclude)(value.excluded??={})[scope(value.claim)]=now+claimantBackoffMs;
  delete value.claim;
}
const expired=(claim:Claim,now:number)=>claim.state!=='admitted'&&
  (now-claim.at>(claim.state==='reserved'?BROKER_OUTAGE_RESERVATION_MS:BROKER_OUTAGE_ENQUEUED_MS)||
   claim.roomScope!==undefined&&claim.at>now+clockSkewMs);
const outagePrefix='broker-outage:';
const outageId=(value:Outage)=>outagePrefix+value.epoch;
const claimId=(value:Outage)=>outageId(value)+(value.claim?.roomScope===undefined?'':':'+value.claim.attemptId);
const cooling=(value:Outage,now:number)=>value.lastWakeAt!==undefined&&now-value.lastWakeAt<BROKER_OUTAGE_COOLDOWN_MS;

function pendingClaim(value:Outage,actor:OutageClaimant,id:string,now:number,denied=false):Claim|undefined{
  const claim=value.claim;
  if(!claim||claim.state==='admitted'||value.closedAt!==undefined||id!==claimId(value)||!same(claim,actor))return;
  if(actor.roomScope!==undefined&&(!denied&&value.healthySince!==undefined||expired(claim,now)))return;
  return claim;
}
export function releaseBrokerOutageClaim(home:string,actor:OutageClaimant,id:string,expected?:'reserved'|'enqueued',now?:number):void{
  transaction(home,value=>{

    const at=now??Date.now(),claim=value&&pendingClaim(value,actor,id,at,true);
    if(!value||!claim||expected&&claim.state!==expected)return{result:undefined};
    release(value,at);return{value,result:undefined};
  });
}
function outageNotice(home:string,value:Outage,actor:OutageClaimant,now:number,wake:boolean,admit:boolean):RuntimeNotice|undefined{
  const room=actor.roomScope!==undefined,key=scope(actor),claim=value.claim;
  if(!wake&&(value.roomPassive?.[key]||value.passive?.[key]))return;
  const id=wake?claimId(value):outageId(value)+(room?':passive':'');

  const privateClaim=room||claim?.roomScope!==undefined;
  const assignment=claim?(privateClaim?'assigned to another window':'assigned to '+claim.host+' session '+claim.sessionId):
    cooling(value,now)?'automatic wake cooling down':'awaits an eligible root window';
  const message=room&&!admit?'':'nxbridge coordinator unreachable since '+displayTimestamp(value.since)+
    (wake?'. You own this outage recovery task. '+outageAction(home)+' Do not edit the database, kill processes, replay messages, or retry in a loop.':
      '. Outage recovery '+assignment+'. This window has no additional recovery task.');
  if(admit){
    if(wake){claim!.state='admitted';value.lastWakeAt=now;}
    else if(actor.roomScope!==undefined)(value.roomPassive??={})[key]=actor.roomScope;
    else (value.passive??={})[key]=true;
  }
  return{id,epoch:value.epoch,since:value.since,...(claim&&!privateClaim?{claimedBy:claim}:{}),
    incidentId:value.epoch,message,state:'pending',source:'broker_outage',kind:'broker_outage',wake};
}
export async function brokerOutageNotice(home:string,actor:OutageClaimant,options:{reachable?:boolean;healthy?:boolean;suppressed?:boolean;eligible?:boolean;admit?:boolean;noticeId?:string;now?:number;observedAt?:number}={},probe=probeProcesses,
  authorize?:(commit:()=>RuntimeNotice|undefined)=>RuntimeNotice|undefined):Promise<RuntimeNotice|undefined>{
  if(options.reachable)return brokerRecoveryNotice(home,actor,options);
  const room=actor.roomScope!==undefined,admit=options.admit!==false,requested=options.noticeId;

  if(!room&&requested?.startsWith(outagePrefix)&&requested.includes(':',outagePrefix.length))return;
  if(room&&(!actor.roomScope||actor.host==='agy'||options.eligible===false))return;
  if(room&&requested!==undefined){
    if(!admit||options.suppressed||!existsSync(file(home)))return;
    const prepare=()=>transaction<RuntimeNotice|undefined>(home,value=>{

      if(!value?.qualified)return{result:undefined};
      const now=options.now??Date.now(),passive=requested===outageId(value)+':passive';
      if(passive){
        if(value.closedAt!==undefined||value.healthySince!==undefined||sameWindow(value.claim,actor))return{result:undefined};
      }else if(pendingClaim(value,actor,requested,now)?.state!=='enqueued')return{result:undefined};
      return{value,result:outageNotice(home,value,actor,now,!passive,true)};
    });
    return authorize?authorize(prepare):prepare();
  }

  if(room&&admit!==(actor.host==='codex'))return;
  const observedAt=options.observedAt??options.now??Date.now(),observed=brokerOutageState(home);
  const probed=!options.suppressed&&observed?.claim&&observed.claim.state!=='admitted'&&!sameWindow(observed.claim,actor)
    ?observed.claim:undefined;
  let dead=false;
  if(probed){
    try{dead=(await probe([probed]))[0]==='dead';}catch{                }
  }
  const commit=()=>transaction<RuntimeNotice|undefined>(home,current=>{

    const now=options.now??Date.now();

    if(room&&observed&&current?.epoch!==observed.epoch)return{result:undefined};
    if(current){
      const healthyAt=current.closedAt??current.healthyAt??(room?current.interruptedHeartbeatAt:undefined);
      if(healthyAt!==undefined&&healthyAt>=observedAt&&healthyAt<=now+clockSkewMs||
        room&&current.since>observedAt&&current.since<=now+clockSkewMs)return{result:undefined};
    }
    if(current)normalizeClock(current,now);
    const value:Outage=!current||current.closedAt!==undefined?{epoch:randomUUID(),since:now,lastAt:now,...(current?.lastWakeAt===undefined?{}:{lastWakeAt:current.lastWakeAt})}:current;

    const qualified=value.qualified??!!value.claim;
    if(!qualified&&!value.claim&&actor.host!=='codex'&&now-value.lastAt>BROKER_OUTAGE_GAP_MS)value.since=now;
    value.lastAt=now;interruptRecovery(value);
    if(options.suppressed){if(!qualified&&!value.claim)value.since=now;return{value,result:undefined};}
    if(!qualified&&now-value.since<BROKER_OUTAGE_DELAY_MS)return{value,result:undefined};
    if(requested&&requested!==outageId(value))return{value,result:undefined};

    const original=probed&&value.claim?.state!=='admitted'&&(room&&probed.roomScope!==undefined?
      same(value.claim,probed)&&value.claim?.attemptId===probed.attemptId:JSON.stringify(value.claim)===JSON.stringify(probed));
    if(room&&probed&&!original){

      if(!value.claim||sameWindow(value.claim,actor))return{result:undefined};
      return{value,result:outageNotice(home,value,actor,now,false,admit)};
    }
    if(dead&&original)release(value,now);
    if(value.claim&&expired(value.claim,now))release(value,now,false);
    const excluded=value.excluded?.[scope(actor)];if(excluded===true)value.excluded![scope(actor)]=now+claimantBackoffMs;
    if(!value.claim&&!cooling(value,now)&&options.eligible!==false&&!(excluded===true||typeof excluded==='number'&&excluded>now)){
      value.claim={...actor,state:'reserved',at:now,...(room?{attemptId:randomUUID()}:{})};
    }
    if(value.claim||room)value.qualified=true;
    const wake=same(value.claim,actor)&&value.claim!.state!=='admitted'&&(admit||value.claim!.state==='reserved');
    if(!wake&&sameWindow(value.claim,actor))return{value,result:undefined};
    return{value,result:outageNotice(home,value,actor,now,wake,admit)};
  });

  return authorize?authorize(commit):commit();
}

export function brokerRecoveryNotice(home:string,actor:OutageClaimant,options:{admit?:boolean;noticeId?:string;now?:number;healthy?:boolean}={}):RuntimeNotice|undefined{
  const now=options.now??Date.now();
  if(!mayHaveBrokerRecovery(home,now))return;
  return transaction(home,current=>{
    if(!current)return{result:undefined};
    const id='broker-recovered:'+current.epoch;
    if(actor.roomScope!==undefined&&options.noticeId!==undefined&&(options.noticeId!==id||current.closedAt===undefined))return{result:undefined};
    reachable(current,now,options.healthy);
    if(current.closedAt===undefined||!hasRecovery(current)||!receivedOutage(current,actor)||current.recovery?.[scope(actor)]||
      now-current.closedAt>recoveryLifetimeMs||options.noticeId&&options.noticeId!==id)return{value:current,result:undefined};
    const notice:RuntimeNotice={id,epoch:current.epoch,since:current.since,message:'nxbridge coordinator is stably reachable again; outage '+current.epoch+' closed.',
      state:'pending',source:'broker_outage',kind:'broker_outage',phase:'recovery',wake:false,...(actor.roomScope!==undefined?{tier:3 as const}:{})};
    if(options.admit!==false)(current.recovery??={})[scope(actor)]=true;
    return{value:current,result:notice};
  });
}
export function mayHaveBrokerRecovery(home:string,now=Date.now()):boolean{
  const closed=closedLedger(home,now);
  return closed?closed.hasRecovery&&now-closed.closedAt<=recoveryLifetimeMs:existsSync(file(home));
}

export function claimBrokerOutageEnqueue(home:string,actor:OutageClaimant,id:string,now?:number):boolean{
  return transaction(home,value=>{
    const at=now??Date.now(),claim=value&&pendingClaim(value,actor,id,at);
    if(claim?.state!=='reserved')return{result:false};
    claim.state='enqueued';claim.at=at;return{value,result:true};
  })===true;
}
export function isBrokerOutageNotice(id:string):boolean{return id.startsWith(outagePrefix);}
