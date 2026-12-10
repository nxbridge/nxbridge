import type {CooperationMembership} from '../../shared/room-model.js';
import type {Endpoint,ModelProfile,Peer} from '../../types.js';
import {MOD_REVISION} from '../../mod-revision.js';
import {approvalDuration,claudePermissionClass} from '../../hosts/claude/claude-inbound.js';

type SourceGeneration=Pick<Endpoint,'epoch'|'bindingEpoch'>&{pid:number;procStart:string};
interface RefreshPermissions {
  mode?:string;
  permission:Exclude<Peer['permission'],'unknown'>;
  bash?:NonNullable<Endpoint['nativeDecision']>['bash'];
  rule?:string;
  inbound:Exclude<NonNullable<Endpoint['nativeInbound']>['policy'],'unknown'>;
  approvalMs?:number|null;
}
export interface OwnedModRefresh {
  targetRevision:string;
  sessionId:string;
  roomId:string;
  membershipId:CooperationMembership['membershipId'];
  scope:string;
  source:SourceGeneration;
  affinity?:{configHome:string;executable?:string;profileId?:string;modelProfile?:ModelProfile};
  nativeLaunchId?:string;
  permissions?:RefreshPermissions;
  phase:'waiting'|'stopping'|'stopped'|'launching'|'verifying'|'ready'|'failed';
  committed?:true;
  at:number;
  code?:string;
  reason?:string;
}
interface SettingStore {setting<T>(key:string):T|undefined;setSetting(key:string,value:unknown):void}
const key=(id:string)=>'modReloadRestart:'+id;

export function ownedModRefresh(store:SettingStore,peer:Peer,membership:CooperationMembership|undefined):OwnedModRefresh|undefined{
  if(peer.host!=='claude'||peer.owner!=='nxbridge'||!membership)return;
  const value=store.setting<OwnedModRefresh>(key(peer.id));
  if(value&&(value.targetRevision===MOD_REVISION||value.committed&&value.phase!=='ready')&&
    value.sessionId===peer.sessionId&&value.roomId===membership.id&&value.membershipId===membership.membershipId)return value;
}

export function writeOwnedModRefresh(store:SettingStore,id:string,value:OwnedModRefresh|null):void{store.setSetting(key(id),value);}
export function matchesModSource(source:SourceGeneration,endpoint:Endpoint|undefined):boolean{
  return !!endpoint&&endpoint.epoch===source.epoch&&endpoint.bindingEpoch===source.bindingEpoch&&endpoint.pid===source.pid&&endpoint.procStart===source.procStart;
}

export function modRefreshPermissions(endpoint:Endpoint):RefreshPermissions|undefined{
  const mode=endpoint.nativePermission?.mode,kind=claudePermissionClass(mode),decision=endpoint.nativeDecision,inbound=endpoint.nativeInbound;
  if(!inbound||inbound.policy==='unknown')return;

  const permission=kind!=='unknown'?kind:decision?.bash==='allow'&&decision.rule===undefined?'bypass':undefined;
  if(!permission)return;
  const duration=inbound.policy==='default'?approvalDuration(inbound.dialogExpiry,inbound.dialogTimeoutMs):undefined;
  if(duration&&!duration.verified)return;
  return{...(kind!=='unknown'?{mode}:{}),permission,inbound:inbound.policy,
    ...(decision?{bash:decision.bash,rule:decision.rule}:{}),...(duration?{approvalMs:duration.ms??null}:{})};
}

export function matchModRefreshPermissions(expected:RefreshPermissions|undefined,current:RefreshPermissions|undefined):'same'|'changed'|'pending'{
  if(!expected?.permission||!expected.inbound||!current)return'pending';
  if(expected.inbound!==current.inbound||expected.permission!==current.permission||expected.approvalMs!==current.approvalMs)return'changed';
  if(expected.mode&&current.mode&&expected.mode!==current.mode)return'changed';

  if(expected.mode&&!current.mode&&expected.mode!=='bypassPermissions'&&expected.mode!=='bypass')return'pending';
  if(!expected.mode&&current.mode&&current.mode!=='bypassPermissions'&&current.mode!=='bypass')return'changed';
  if(expected.bash&&!current.bash)return'pending';
  if(expected.bash&&(expected.bash!==current.bash||expected.rule!==current.rule))return'changed';
  return'same';
}

export function modRefreshText(value:OwnedModRefresh):{zh:string;en:string}|undefined{
  switch(value.phase){
    case'waiting':return{zh:'后台 Claude 的插件有新版本，等它空闲后会自动重启并接续原会话。',en:'background Claude: plugin update pending; nxbridge restarts it in the same session at a verified idle point. No action needed.'};
    case'stopping':case'stopped':case'launching':
      return{zh:'后台 Claude 正在重启以加载新版插件，重启后接续原会话。',en:'background Claude: restarting in the same session to load the updated plugin. No action needed.'};
    case'verifying':
      return{zh:'后台 Claude 已重启，正在确认新版插件已加载。',en:'background Claude: restarted; verifying the updated plugin loaded. No action needed.'};
    case'failed':{
      const reason=value.reason?.trim().replace(/[。.!?]+$/,'');
      return{zh:`后台 Claude 的插件自动更新没有完成：${reason||'原生后台状态尚未核验'}。运行 nxbridge doctor 查看详情。`,
        en:`background Claude: automatic plugin update did not finish: ${reason||'native background state is unconfirmed'}. Run nxbridge doctor for details.`};
    }
  }
}
