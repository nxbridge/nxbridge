import type {CooperationMembership} from './room-model.js';

export interface RecoveryExit {
  kind:CooperationMembership['kind'];
  command:string;
}


export function recoveryExit(scope:CooperationMembership,memberId:string):RecoveryExit{
  return {kind:scope.kind,command:scope.kind==='room'?
    `nxbridge room leave --room ${scope.id} --member ${memberId}`:`nxbridge unpair --member ${memberId}`};
}

export function exitWaitingStep({kind,command}:RecoveryExit,human=true):string{

  if(kind==='room')return human?
    `在独立终端运行 ${command}，让这个成员离开房间：房间、其他成员和原会话历史都保留；还没投递给它的消息不再投给它（记录保留），正在投递的标成待核对；它的后台进程确认可以安全结束时才会结束，确认不了的会保留。`:
    `user runs ${command} in an independent terminal: only that member leaves; room, other members and session history stay; unattempted deliveries to it are cancelled (records kept), in-flight sends marked unknown; verified owned background may be retired if safe, unverified processes stay`;
  return human?
    `运行 ${command} 解除这个配对、不再等它：原会话和历史都保留；还没发出的消息会作废（记录保留），发送结果不明的标成待核对；可安全回收的自有后台可能被结束，无法核实的进程会保留。之后可以再选新的搭档。`:
    `user runs ${command} (unpairs; original session/history kept; unsent msgs expire, uncertain stay unknown; verified owned background may be retired if safe, unverified processes stay; a new partner can be chosen afterwards)`;
}
