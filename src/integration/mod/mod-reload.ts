import { randomUUID } from 'node:crypto';
import {BridgeError} from '../../shared/errors.js';
import {type Peer} from '../../types.js';




export const MOD_RELOAD_STABLE_MS=20_000;
export const MOD_RELOAD_ATTEMPT_MS=30_000;
export const MOD_STALE_NOTICE_MS=180_000;
export const MOD_RELOAD_SETTLE_MS=120_000;
export const MOD_RELOAD_UNKNOWN_LIMIT=3;

interface SettingStore {setting<T>(key:string):T|undefined;setSetting(key:string,value:unknown):void}
export const RELOAD_RESULTS=['deferred','force_required','unavailable','executed','unknown'] as const;
type ReloadResultKind=typeof RELOAD_RESULTS[number];
export type ReloadUpdate={kind:'waiting'}|{kind:'reserve';completed_at:number}|{kind:ReloadResultKind;completed_at:number;text?:string};
type ReloadProgress={kind:'waiting'}|{kind:'reserved'|ReloadResultKind;completedAt:number;at:number;force?:true;text?:string;unknowns?:number};
interface VersionReload {targetRevision:string;attemptId:string;offeredAt:number;scope?:string;attemptedAt?:number;progress?:ReloadProgress}
type ModReloadRecord=VersionReload;
export interface ModReloadEvidence {scope:string;since:number}
export interface ReloadAction {kind:'reload_plugins';targetRevision:string;attemptId:string;outcomes:true;completedAfter?:number;force?:true}
export type VersionReloadOutcome={kind:'unknown'|'unavailable'|'executed'|'unconfirmed_limit';text?:string;legacy?:true};
const key=(peerId:string)=>'modReload:'+peerId;
const unconfirmedLimit=(progress:ReloadProgress|undefined)=>progress?.kind==='unknown'&&(progress.unknowns??0)>=MOD_RELOAD_UNKNOWN_LIMIT;
const terminal=(progress:ReloadProgress|undefined)=>progress?.kind==='executed'||progress?.kind==='unavailable'||unconfirmedLimit(progress);


export function reloadAction(store:SettingStore,peerId:string,evidence:ModReloadEvidence|undefined,targetRevision:string,now=Date.now()):ReloadAction|undefined{
  if(!evidence||now-evidence.since<MOD_RELOAD_STABLE_MS)return;
  let record=store.setting<ModReloadRecord>(key(peerId));
  if(record?.targetRevision===targetRevision&&(record.attemptedAt!==undefined||record.scope===evidence.scope&&terminal(record.progress)))return;
  if(!record?.attemptId||record.targetRevision!==targetRevision||record.scope!==evidence.scope){
    record={targetRevision,attemptId:randomUUID(),offeredAt:now,scope:evidence.scope};
    store.setSetting(key(peerId),record);
  }
  const progress=record.progress;
  return{kind:'reload_plugins',targetRevision,attemptId:record.attemptId!,outcomes:true,
    ...(progress&&progress.kind!=='waiting'?{completedAfter:progress.completedAt,...(progress.force?{force:true}:{})}:{})};
}

export function reloadOutcome(store:SettingStore,peerId:string,targetRevision:string,evidence?:ModReloadEvidence):VersionReloadOutcome|undefined{
  const record=store.setting<ModReloadRecord>(key(peerId));
  if(record?.targetRevision!==targetRevision||evidence&&record.scope!==evidence.scope)return;
  const progress=record.progress;
  if(progress?.kind==='unknown'&&unconfirmedLimit(progress))return{kind:'unconfirmed_limit',text:progress.text};
  if(progress?.kind==='reserved'||progress?.kind==='unknown')return{kind:'unknown' as const,text:progress.text};
  if(progress?.kind==='executed'||progress?.kind==='unavailable')return{kind:progress.kind,text:progress.text};
  if(record.attemptedAt!==undefined)return{kind:'unconfirmed_limit',legacy:true};
}

export function reloadOutcomeModelText(outcome:VersionReloadOutcome|undefined,owner:Peer['owner']):string|undefined{
  if(!outcome||outcome.kind==='unknown')return;
  const detail=outcome.text?' (Claude said: '+outcome.text+')':'';
  if(outcome.kind==='executed')
    return 'Claude ran the reload'+detail+', but this window still has the old plugin. Ask the user to run nxbridge doctor to see the cause and recovery steps.';
  const remote=outcome.text==="/reload-plugins isn't available over a remote connection in this session."||outcome.text==='/reload-plugins runs in the attached session';
  if(owner==='nxbridge'&&!outcome.legacy)return (outcome.kind==='unavailable'
    ?"Claude can't reload plugins in this "+(remote?'remote ':'')+'session'+detail+'.'
    :'Claude plugin reload is still unconfirmed'+detail+'.')+' nxbridge will restart its Claude background session at a safe idle boundary.';
  if(outcome.kind==='unavailable')return "Claude can't reload plugins in this "+(remote?'remote ':'')+'session'+detail+
    '; the new plugin loads when this session next starts. Tell the user: restart this session to apply it now.';
  return 'Claude plugin reload remains unconfirmed'+(outcome.legacy?'':' after three attempts')+detail+
    '. Tell the user: exit and run claude --resume to reopen the session and load the new plugin. nxbridge doctor can show the reason.';
}


export function recordReloadAttempt(store:SettingStore,peerId:string,attemptId:string,targetRevision:string,evidence:ModReloadEvidence|undefined,now=Date.now(),update?:ReloadUpdate):{recorded:boolean}{
  const record=store.setting<ModReloadRecord>(key(peerId));
  const stale=()=>new BridgeError('reload_attempt_stale','自动重新加载的记录已过期。');
  if(!evidence||!record||record.attemptId!==attemptId||record.targetRevision!==targetRevision||record.scope!==evidence.scope||record.attemptedAt!==undefined)
    throw stale();
  const previous=record.progress;
  if(!update){
    if(previous)throw stale();

    store.setSetting(key(peerId),{...record,attemptedAt:now});
  }else if(update.kind==='waiting'){
    if(!previous)store.setSetting(key(peerId),{...record,progress:{kind:'waiting'}});
  }else{
    const completedAt=update.completed_at,phase=previous&&previous.kind!=='waiting'?previous:undefined;
    if(update.kind==='reserve'){
      if(terminal(phase)||phase&&completedAt<=phase.completedAt)throw stale();
      if(phase?.kind==='reserved'&&(phase.unknowns??0)>=MOD_RELOAD_UNKNOWN_LIMIT){

        store.setSetting(key(peerId),{...record,progress:{...phase,kind:'unknown',at:now}});
        return{recorded:false};
      }

      store.setSetting(key(peerId),{...record,progress:{kind:'reserved',completedAt,at:now,
        ...(phase?.force?{force:true}:{}),unknowns:(phase?.unknowns??0)+1}});
    }else{
      if(!phase||phase.completedAt!==completedAt||phase.kind!=='reserved'&&phase.kind!==update.kind)throw stale();
      if(phase.kind!==update.kind){
        const unknowns=(phase.unknowns??1)-(update.kind==='unknown'?0:1);
        store.setSetting(key(peerId),{...record,progress:{kind:update.kind,completedAt,at:now,
          ...(phase.force||update.kind==='force_required'?{force:true}:{}),...(update.text?{text:update.text}:{}),...(unknowns?{unknowns}:{})}});
      }
    }
  }
  return{recorded:true};
}







export function modStaleNotice(store:SettingStore,peer:Pick<Peer,'id'|'state'>,staleSince:number,targetRevision:string|undefined,now=Date.now()):{tier:3|4}|undefined{
  const record=store.setting<ModReloadRecord>(key(peer.id)),current=record&&record.targetRevision===targetRevision?record:undefined;
  if(current?.offeredAt===undefined)return now-staleSince>=MOD_STALE_NOTICE_MS?{tier:4}:undefined;
  const progress=current.progress;
  if(progress?.kind==='unavailable'||unconfirmedLimit(progress))return{tier:3};
  const settled=progress?.kind==='executed'?progress.at:current.attemptedAt;
  if(settled!==undefined)return peer.state!=='busy'&&now-settled>=MOD_RELOAD_SETTLE_MS?{tier:3}:undefined;
  if(!progress&&now-current.offeredAt>=MOD_RELOAD_ATTEMPT_MS)return{tier:4};
}
