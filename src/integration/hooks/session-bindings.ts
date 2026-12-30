import { observedJson, observedRows, statement } from '../../storage/sql-statements.js';
import path from 'node:path';
import { realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {BridgeError} from '../../shared/errors.js';
import {matchesCodexRollout} from '../../hosts/history-layout.js';
import {type Actor,type RegisterInput,type SessionBinding,type WindowIdentity} from '../../types.js';


export function normalizedHome(value: string): string {
  let result = path.resolve(value);
  try { result = realpathSync.native(result); } catch {}
  return process.platform === 'win32' ? result.toLowerCase() : result;
}

export function windowKey(identity: WindowIdentity): string {
  return JSON.stringify([identity.host, normalizedHome(identity.configHome), identity.pid, identity.procStart,...(identity.threadId?[identity.threadId]:[])]);
}


export function hookContextMatches(key:string,sessionId:string,native:{pid:number;procStart:string}):boolean{
  const prefix=native.pid+':'+native.procStart+':';if(!key.startsWith(prefix))return false;
  const transcript=key.slice(prefix.length),name=path.posix.basename(transcript.replaceAll('\\','/'));
  return transcript===sessionId||matchesCodexRollout(name,sessionId,true);
}


export function registrationWindow(input: RegisterInput): WindowIdentity | undefined {
  const e = input.endpoint;
  if (input.kind === 'subagent' || input.kind === 'unknown' || !e.pid || !e.procStart || !e.configHome) return;
  if (!e.daemon && (e.mode === 'app-server' || e.mode==='agy-acp' || e.processKind==='app-server')) return;
  return {host:input.host,configHome:path.resolve(e.configHome),pid:e.pid,procStart:e.procStart,
    ...(e.generationFormat?{generationFormat:e.generationFormat}:{}),
    ...(e.configHomeExplicit===undefined?{}:{configHomeExplicit:e.configHomeExplicit}),
    ...(e.daemon?{threadId:e.daemon.rootSessionId??input.sessionId}:{})};
}

export class SessionBindings {
  constructor(private db: DatabaseSync,private rooms=false,private onCodexChange?:(peerId:string)=>void) {}

  get(key: string): SessionBinding | undefined {
    const r = observedRows(this.db,'window:'+key,()=>statement(this.db,'SELECT data FROM window_bindings WHERE key=?').get(key));
    if(!r)return;
    const binding=observedJson<SessionBinding>(this.db,r,r.data as string);
    if(binding.host==='claude'&&binding.contextStartFloorAt===undefined){
      const boundary=binding.lifecycleBoundaryAt;

      const firstStart=binding.active&&!binding.transitioning&&boundary!==undefined&&binding.activatedAt!==undefined&&
        boundary<binding.activatedAt&&!this.priorSession(binding);
      binding.contextStartFloorAt=firstStart?0:boundary??0;
    }else if(binding.host==='claude'&&binding.active&&!binding.transitioning&&binding.contextEndAt===undefined&&binding.contextStartFloorAt!==undefined&&binding.contextStartFloorAt!==0){
      if(!this.priorSession(binding)){

        if(binding.contextStartFloorAt<=(binding.activatedAt??0))binding.contextStartFloorAt=0;
      }else if(binding.contextRecoveryStartedAt===undefined&&binding.lifecycleBoundaryAt!==undefined&&binding.lifecycleBoundaryAt>=binding.contextStartFloorAt){

        binding.contextRecoveryStartedAt=binding.lifecycleBoundaryAt;
      }
    }
    return binding;
  }
  activePeerIds(host:WindowIdentity['host']):string[]{
    return statement(this.db,'SELECT b.peer_id FROM window_bindings b JOIN peers p ON p.id=b.peer_id WHERE b.active=1 AND p.host=?')
      .all(host).map(row=>String(row.peer_id));
  }
  current(peerId: string): SessionBinding | undefined {
    const r = observedRows(this.db,'binding:'+peerId,()=>statement(this.db,'SELECT data FROM window_bindings WHERE peer_id=? AND active=1').get(peerId));
    return r ? observedJson<SessionBinding>(this.db,r,r.data as string) : undefined;
  }
  all(): SessionBinding[] { return observedRows(this.db,'bindings',()=>statement(this.db,'SELECT key,data FROM window_bindings').all()).flatMap(row=>{
    try{return[observedJson<SessionBinding>(this.db,row,String(row.data))];}
    catch{return[];}
  }); }
  save(binding: SessionBinding): void {
    statement(this.db,'INSERT INTO window_bindings(key,peer_id,active,data) VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET peer_id=excluded.peer_id,active=excluded.active,data=excluded.data').run(binding.key, binding.peerId, Number(binding.active), JSON.stringify(binding));
    if(binding.host==='codex')this.onCodexChange?.(binding.peerId);
  }

  renew(binding:SessionBinding,identity:WindowIdentity):SessionBinding{
    if(identity.generationFormat)binding.generationFormat=identity.generationFormat;
    if(identity.configHomeExplicit!==undefined){
      if(binding.configHome!==identity.configHome)
        statement(this.db,'UPDATE session_lineage SET config_home=? WHERE peer_id=? AND epoch=?').run(identity.configHome,binding.peerId,binding.epoch);
      binding.configHome=identity.configHome;
      binding.configHomeExplicit=identity.configHomeExplicit;
    }
    this.save(binding);
    return binding;
  }
  activate(identity: WindowIdentity, peerId: string, sessionId: string, reason: string, contextStartFloorAt=0,
    recovery?:{startedAt:number;endedAt?:number},codexRegistrationAt?:number): SessionBinding {
    const now=Date.now(),binding: SessionBinding = { ...identity, key: windowKey(identity), peerId, sessionId, epoch: randomUUID(), active: true, transitioning: false, observedAt:now,activatedAt:now,
      ...(identity.host==='claude'?{contextStartFloorAt}:{}),
      ...(codexRegistrationAt!==undefined?{codexRegistrationAt}:{}),
      ...(recovery?{contextFirstStartedAt:recovery.startedAt,contextRecoveryStartedAt:recovery.startedAt,contextEndAt:recovery.endedAt,lifecycleBoundaryAt:recovery.startedAt}:{}) };
    const previous = this.current(peerId);

    if(!this.get(binding.key))binding.firstInWindow=true;
    if (previous && previous.key !== binding.key) this.save({ ...previous, active: false });
    this.save(binding);
    statement(this.db,'INSERT INTO session_lineage(peer_id,host,config_home,session_id,epoch,reason,observed_at) VALUES(?,?,?,?,?,?,?)').run(peerId, identity.host, path.resolve(identity.configHome), sessionId, binding.epoch, reason, binding.observedAt);
    return binding;
  }
  known(peerId: string, sessionId: string): boolean { return !!statement(this.db,'SELECT 1 FROM session_lineage WHERE peer_id=? AND session_id=? LIMIT 1').get(peerId, sessionId); }
  private priorSession(binding:SessionBinding):boolean{
    return !!statement(this.db,'SELECT 1 FROM session_lineage WHERE peer_id=? AND session_id=? AND epoch<>? LIMIT 1').get(binding.peerId,binding.sessionId,binding.epoch);
  }
  acceptsBoundary(binding:SessionBinding,sessionId:string,startedAt:number,contextStart=false):boolean{

    if(contextStart&&binding.host==='claude'&&binding.sessionId===sessionId)return startedAt>=(binding.contextStartFloorAt??binding.lifecycleBoundaryAt??0);
    const boundary=binding.host==='claude'&&binding.sessionId===sessionId?
      binding.contextFirstStartedAt??binding.lifecycleBoundaryAt:binding.lifecycleBoundaryAt;
    if(boundary!==undefined&&startedAt<boundary)return false;
    if(binding.host==='claude'&&binding.sessionId===sessionId&&binding.contextFirstStartedAt!==undefined)return true;
    if(binding.activatedAt===undefined||startedAt>=binding.activatedAt)return true;

    return binding.sessionId===sessionId&&(binding.firstInWindow===true||!this.priorSession(binding));
  }
  lineage(peerId: string): {sessionId:string;epoch:string;reason:string;observedAt:number}[] {
    return statement(this.db,'SELECT session_id,epoch,reason,observed_at FROM session_lineage WHERE peer_id=? ORDER BY observed_at,rowid').all(peerId).map(r => ({sessionId:r.session_id as string,epoch:r.epoch as string,reason:r.reason as string,observedAt:Number(r.observed_at)}));
  }

  continuesSession(peerId:string,sessionId:string,epoch:string,current:string|null):boolean{
    return !!statement(this.db,`SELECT 1 FROM session_lineage origin
      WHERE origin.peer_id=? AND origin.session_id=? AND origin.epoch=?
        AND (? IS NULL OR EXISTS(SELECT 1 FROM session_lineage next
          WHERE next.peer_id=origin.peer_id AND next.epoch=? AND next.rowid>origin.rowid))
        AND NOT EXISTS(SELECT 1 FROM session_lineage other
          WHERE other.peer_id=origin.peer_id AND other.rowid>origin.rowid AND other.session_id<>origin.session_id)`)
      .get(peerId,sessionId,epoch,current,current);
  }
  context(peerId:string,epoch:string):{sessionId:string;configHome:string}|undefined{
    const row=statement(this.db,'SELECT session_id,config_home FROM session_lineage WHERE peer_id=? AND epoch=?').get(peerId,epoch);
    return row?{sessionId:String(row.session_id),configHome:String(row.config_home)}:undefined;
  }
  reopen(identity: WindowIdentity, sessionId: string): SessionBinding | undefined {
    const rows=this.related(identity.host,sessionId);
    return rows.length===1?rows[0]:undefined;
  }
  related(host: WindowIdentity['host'], sessionId: string, except?:string,options:{inactive?:boolean}={}):SessionBinding[]{

    const family=this.rooms?`JOIN room_members m ON m.peer_id=l.peer_id AND m.left_at IS NULL
      JOIN rooms p ON p.id=m.room_id`:'JOIN pairs p ON (p.claude=l.peer_id OR p.codex=l.peer_id)';
    const rows = statement(this.db,`SELECT DISTINCT b.data FROM session_lineage l JOIN window_bindings b ON b.peer_id=l.peer_id AND
      (b.active=1 OR (?=1 AND NOT EXISTS(SELECT 1 FROM window_bindings a WHERE a.peer_id=b.peer_id AND a.active=1)
        AND json_extract(b.data,'$.sessionId')=?))
      ${family} WHERE (p.archived=0 OR EXISTS(SELECT 1 FROM settings s WHERE s.key='pairLoss:'||l.peer_id AND s.value<>'null'))
      AND l.host=? AND l.session_id=?`).all(Number(!!options.inactive),sessionId,host,sessionId);
    const bindings=rows.map(row=>JSON.parse(row.data as string) as SessionBinding).filter(binding=>binding.peerId!==except)
      .sort((a,b)=>b.observedAt-a.observedAt);
    return bindings.filter((binding,index)=>bindings.findIndex(other=>other.peerId===binding.peerId)===index);
  }
  validate(actor: Actor): SessionBinding | undefined {
    if (!actor.binding) return undefined;
    const b = this.get(actor.binding.key);
    if (!b?.active || b.host !== actor.host || b.epoch !== actor.binding.epoch || b.sessionId !== actor.sessionId || b.transitioning) throw new BridgeError('stale_context', '原生窗口上下文已改变，请在当前对话重新发起操作。');
    return b;
  }
}

export function claudeRecoveryBoundary(binding:SessionBinding){
  const {contextStartFloorAt:floorAt,contextEndAt:endedAt}=binding;
  const startedAt=binding.contextRecoveryStartedAt??(endedAt===undefined?undefined:binding.lifecycleBoundaryAt);
  if(binding.host!=='claude'||!binding.active||binding.transitioning||floorAt===undefined||floorAt===0||startedAt===undefined||
    startedAt<floorAt||endedAt!==undefined&&startedAt<endedAt)return;
  return{floorAt,startedAt,...(endedAt===undefined?{}:{endedAt})};
}

export function claudeRecoveryWorkChanged(peer:{state:string;stateSince?:number},completedAt:number):boolean{
  return (peer.state==='busy'||peer.state==='needsHuman')&&(peer.stateSince??Infinity)>=completedAt;
}
