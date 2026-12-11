import { randomUUID } from 'node:crypto';
import {BridgeError} from '../../shared/errors.js';
import {type Peer} from '../../types.js';




export const MOD_RELOAD_STABLE_MS=20_000;
export const MOD_RELOAD_ATTEMPT_MS=30_000;
export const MOD_STALE_NOTICE_MS=180_000;
export const MOD_RELOAD_SETTLE_MS=120_000;
export const MOD_RELOAD_UNKNOWN_LIMIT=3;

export const CLAUDE_OLD_MOD_STEP={
  zh:'想用上新版：在独立终端运行 nxbridge update 重新同步 Claude 插件。',
  en:'To load the new version, run nxbridge update in an independent terminal to sync the Claude plugin again.',
};

const RELOAD_STILL_OLD={
  zh:'插件已重载，但本窗口仍在用旧版；可能是 Claude 的插件缓存没有更新。',
  en:'The reload ran and this window still uses the old plugin. The Claude plugin cache may be out of date.',
};

interface SettingStore {setting<T>(key:string):T|undefined;setSetting(key:string,value:unknown):void}
export const RELOAD_RESULTS=['deferred','force_required','unavailable','executed','unknown','auto_refused','manual_required'] as const;
export const RELOAD_TRIGGERS=['turn','status'] as const;
export const RELOAD_BLOCKERS=['subagent','teammate','workflow','unknown'] as const;
type ReloadTrigger=typeof RELOAD_TRIGGERS[number];
type ReloadBlocker=typeof RELOAD_BLOCKERS[number];
type ReloadResultKind=typeof RELOAD_RESULTS[number];
export type ReloadUpdate={kind:'waiting'}|{kind:'reserve';completed_at:number}|{kind:'blocked';completed_at:number;blocker:ReloadBlocker}
  |{kind:ReloadResultKind;completed_at:number;text?:string;trigger?:ReloadTrigger;blocker?:ReloadBlocker};
type ReloadProgress={kind:'waiting'}|{kind:'reserved'|ReloadResultKind;completedAt:number;at:number;force?:true;text?:string;unknowns?:number;retryTrigger?:ReloadTrigger;policy?:true};
interface ReloadBlock {kind:ReloadBlocker;completedAt:number;turns:number}
interface VersionReload {targetRevision:string;attemptId:string;offeredAt:number;scope?:string;attemptedAt?:number;progress?:ReloadProgress;blocked?:ReloadBlock}
type ModReloadRecord=VersionReload;
export interface ModReloadEvidence {scope:string;since:number}
export interface ReloadAction {kind:'reload_plugins';targetRevision:string;attemptId:string;outcomes:true;completedAfter?:number;force?:true;retryTrigger?:ReloadTrigger}
export type VersionReloadOutcome={kind:'unknown'|'unavailable'|'executed'|'unconfirmed_limit';text?:string;legacy?:true;policy?:true};
interface ReloadStatus {integrationAction?:ReloadAction;integrationReloadOutcome?:(VersionReloadOutcome|{kind:'pending'})&{human_message?:string;model_message?:string}}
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
    ...(progress&&progress.kind!=='waiting'?{completedAfter:progress.completedAt,...(progress.force?{force:true}:{}),
      ...(progress.retryTrigger?{retryTrigger:progress.retryTrigger}:{})}:{})};
}

export function reloadOutcome(store:SettingStore,peerId:string,targetRevision:string,evidence?:ModReloadEvidence):VersionReloadOutcome|undefined{
  const record=store.setting<ModReloadRecord>(key(peerId));
  if(record?.targetRevision!==targetRevision||evidence&&record.scope!==evidence.scope)return;
  const progress=record.progress;
  const detail=progress&&progress.kind!=='waiting'&&progress.text?{text:progress.text}:{};
  if(progress?.kind==='unknown'&&unconfirmedLimit(progress))return{kind:'unconfirmed_limit',...detail};
  if(progress?.kind==='reserved'||progress?.kind==='unknown')return{kind:'unknown',...detail};
  if(progress?.kind==='executed'||progress?.kind==='unavailable')return{kind:progress.kind,...detail,...(progress.policy?{policy:true}:{})};
  if(record.attemptedAt!==undefined)return{kind:'unconfirmed_limit',legacy:true};
}

export function reloadOutcomeModelText(outcome:VersionReloadOutcome|undefined,owner:Peer['owner'],sessionId?:string|null):string|undefined{
  if(!outcome||outcome.kind==='unknown')return;
  if(owner==='nxbridge')return;
  const resume=sessionId&&/^[a-zA-Z0-9_-]+$/.test(sessionId)?' (claude --resume '+sessionId+')':'';
  if(outcome.kind==='executed')
    return RELOAD_STILL_OLD.en+' '+CLAUDE_OLD_MOD_STEP.en;

  if(outcome.kind==='unavailable')return outcome.policy
    ?'Claude does not allow automatic plugin reload in this session. Tell the user: type /reload-plugins when this window is idle.'
    :'This Claude session does not support automatic plugin reload; the new plugin loads when the session next starts. To use it now, tell the user: reopen the session'+resume+'.';

  return (outcome.legacy?'The plugin reload result is unconfirmed.':'The plugin reload result is unconfirmed after three attempts. Automatic retries have stopped.')+
    ' Tell the user: reopen this Claude session'+resume+' to load the new plugin.';
}

const blockerText:Record<ReloadBlocker,{zh:string;en:string}>={subagent:{zh:'后台子代理',en:'subagent'},teammate:{zh:'后台队友',en:'teammate'},workflow:{zh:'后台工作流',en:'workflow'},unknown:{zh:'后台任务',en:'task'}};
export const reloadBlockerLabel=(blocker:ReloadBlocker,language:'zh'|'en'='zh')=>blockerText[blocker][language];
function reloadOutcomeHumanText(outcome:VersionReloadOutcome|undefined,peer:Pick<Peer,'owner'|'sessionId'>,blocked?:ReloadBlock):string|undefined{
  if(blocked&&(!outcome||outcome.kind==='unknown'))
    return 'nxbridge 已更新，新版插件要等'+reloadBlockerLabel(blocked.kind)+'结束后才能加载。'+
      (peer.owner==='user'&&blocked.turns>=3?'也可以在空闲时输入 /reload-plugins 立即加载。':'');
  if(!outcome)return 'nxbridge 已更新，新版插件会在 Claude 正常结束一轮且窗口空闲后自动加载。';
  const {kind}=outcome;
  if(kind==='unknown')return '新版插件尚未确认加载，Claude 正常结束一轮且窗口空闲后会自动重试。';

  if(peer.owner==='nxbridge')return;
  if(kind==='executed')return RELOAD_STILL_OLD.zh+CLAUDE_OLD_MOD_STEP.zh;
  const resume=peer.sessionId&&/^[a-zA-Z0-9_-]+$/.test(peer.sessionId)?'（终端里可运行 claude --resume '+peer.sessionId+'）':'';
  if(kind==='unavailable')return outcome.policy
    ?'Claude 不允许插件在这个会话里自动重载，请在空闲时输入 /reload-plugins 加载新版插件。'
    :'这个 Claude 会话不支持插件自动重载，新版插件会在会话下次启动时加载；想马上用新版，请重开这个会话'+resume+'。';
  return (outcome.legacy?'插件是否已重载尚未确认':'连续 3 次没能确认插件已重载，不再自动重试')+'；请重开这个会话'+resume+'，新版插件会随之加载。';
}

export function reloadStatusView(store:SettingStore,peer:Pick<Peer,'id'|'owner'|'sessionId'>,evidence:ModReloadEvidence|undefined,targetRevision:string,offer:boolean):ReloadStatus{
  if(!evidence)return{};
  const action=offer?reloadAction(store,peer.id,evidence,targetRevision):undefined;
  const outcome=reloadOutcome(store,peer.id,targetRevision,evidence);
  const record=store.setting<ModReloadRecord>(key(peer.id)),blocked=record?.targetRevision===targetRevision&&record.scope===evidence.scope?record.blocked:undefined;
  const humanMessage=reloadOutcomeHumanText(outcome,peer,blocked),modelMessage=reloadOutcomeModelText(outcome,peer.owner,peer.sessionId);
  return{...(action?{integrationAction:action}:{}),integrationReloadOutcome:{
    ...(outcome??{kind:'pending' as const}),...(humanMessage?{human_message:humanMessage}:{}),...(modelMessage?{model_message:modelMessage}:{}),
  }};
}

function reloadBlock(previous:ReloadBlock|undefined,kind:ReloadBlocker,completedAt:number):ReloadBlock{
  if(previous&&completedAt<=previous.completedAt)return previous;
  return{kind,completedAt,turns:(previous?.turns??0)+1};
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
  }else if(update.kind==='blocked'){
    if(terminal(previous)||previous&&previous.kind!=='waiting'&&update.completed_at<previous.completedAt)throw stale();
    const blocked=reloadBlock(record.blocked,update.blocker,update.completed_at);
    if(blocked!==record.blocked)store.setSetting(key(peerId),{...record,progress:previous??{kind:'waiting'},blocked});
  }else{
    const completedAt=update.completed_at,phase=previous&&previous.kind!=='waiting'?previous:undefined;
    if(update.kind==='reserve'){
      if(terminal(phase)||phase&&completedAt<=phase.completedAt)throw stale();
      if(phase?.kind==='reserved'&&(phase.unknowns??0)>=MOD_RELOAD_UNKNOWN_LIMIT){

        store.setSetting(key(peerId),{...record,progress:{...phase,kind:'unknown',at:now}});
        return{recorded:false};
      }

      store.setSetting(key(peerId),{...record,progress:{kind:'reserved',completedAt,at:now,
        ...(phase?.force?{force:true}:{}),...(phase?.retryTrigger?{retryTrigger:phase.retryTrigger}:{}),unknowns:(phase?.unknowns??0)+1}});
    }else{
      if(!phase||phase.completedAt!==completedAt||update.kind==='auto_refused'&&!update.trigger)throw stale();
      if(phase.kind===update.kind)return{recorded:true};
      const policy=update.kind==='manual_required'||update.kind==='auto_refused'&&!!phase?.retryTrigger;
      const kind=policy?'unavailable':update.kind;
      if(phase.kind!=='reserved'&&phase.kind!==kind)throw stale();
      if(phase.kind==='reserved'){
        const unknowns=kind==='unknown'?phase.unknowns:undefined;
        const retryTrigger=update.kind==='auto_refused'&&update.trigger&&!policy?(update.trigger==='turn'?'status':'turn'):phase.retryTrigger;
        const blocked=kind==='deferred'&&update.blocker?reloadBlock(record.blocked,update.blocker,completedAt):undefined;
        store.setSetting(key(peerId),{...record,blocked,progress:{kind,completedAt,at:now,
          ...(phase.force||update.kind==='force_required'?{force:true}:{}),...(update.text?{text:update.text}:{}),
          ...(policy?{policy:true}:{}),...(retryTrigger?{retryTrigger}:{}),...(unknowns?{unknowns}:{})}});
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
