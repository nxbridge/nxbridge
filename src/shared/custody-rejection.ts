import {BridgeError} from './errors.js';

const prefix='旧版后台服务拒绝了交接：';

const legacyUpdaterUnknown='旧版后台服务没能及时确认发起更新的程序（可能当时正忙）';

const reasons={
  invalid_request:'交接请求的内容不对',
  old_generation_changed:'准备期间正在运行的后台服务已经换了一代',
  installation_disabled:'nxbridge 安装当前处于停用状态（例如正在卸载）',
  candidate_pointer_changed:'准备期间已安装的版本又被改动了（可能同时在运行另一次更新）',
  candidate_ownership_unverified:'没法确认新版文件属于这次安装',
  candidate_unsupported:'新版不支持和正在运行的后台服务交接',
  updater_dead:'发起更新的程序在交接前已经退出',
  updater_unknown:legacyUpdaterUnknown,
  holder_closed:'旧版后台服务正在关闭，已不再接受交接'
};
type CustodyPrepareReason=keyof typeof reasons;
const messages=Object.fromEntries(Object.entries(reasons).map(([reason,message])=>[reason,prefix+message])) as Record<CustodyPrepareReason,string>;
const safeMessages=new Set(Object.values(messages));
export const custodyPrepareRejected=(reason:CustodyPrepareReason)=>Object.assign(new BridgeError('handoff_rejected',messages[reason]),{handoffReason:reason});
export const parseCustodyPrepareReason=(reason:unknown):CustodyPrepareReason|undefined=>typeof reason==='string'&&Object.hasOwn(reasons,reason)?reason as CustodyPrepareReason:undefined;

type PrepareFailure={code?:unknown;message?:unknown;handoffReason?:unknown;uncertain?:boolean};
export function custodyRejectionMessage(error:unknown):string|undefined{
  const failure=error as PrepareFailure;
  if(Object.hasOwn(failure,'handoffReason')){
    const reason=parseCustodyPrepareReason(failure.handoffReason);
    return reason?messages[reason]:undefined;
  }
  return typeof failure.message==='string'&&safeMessages.has(failure.message)?failure.message:undefined;
}


export function custodyUpdaterUnconfirmed(error:unknown):boolean{
  const failure=error as PrepareFailure|null;
  if(failure?.code!=='handoff_rejected'||failure.uncertain===true)return false;

  return Object.hasOwn(failure,'handoffReason')?failure.handoffReason==='updater_unknown':failure.message===prefix+legacyUpdaterUnknown;
}
