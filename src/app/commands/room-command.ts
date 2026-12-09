import {createInterface} from 'node:readline/promises';
import {stdin,stdout} from 'node:process';
import {brokerCall} from '../../ipc/ipc.js';
import {BridgeError} from '../../shared/errors.js';
import {externalTerminalOrigin,type TerminalOrigin} from '../../hosts/user-origin.js';
import {HOST_METADATA,HOSTS} from '../../shared/host-metadata.js';
import type {Actor,Host} from '../../types.js';
import type {Room} from '../../shared/room-model.js';
import type {RoomFormationPlan,RoomFormationProfiles} from '../../shared/room-formation.js';
import {blockedFormation,blockedFormationText,formationQuestions,formationReceiptText,formationStateText,priorFormationPrompt} from '../../integration/room-formation-view.js';
import {confirmFormation,type FormationDisplay,type FormationOutcome} from '../../integration/room-formation-confirm.js';

const usage=[
  'nxbridge room form|grow --member <成员 ID> [--plan <计划 ID>] [--model <宿主>=<模型>] [--effort <宿主>=<推理强度>] [--service-tier <Codex 档位>]',
  'nxbridge room create --member <成员 ID> --member <成员 ID> [--member <成员 ID> …]',
  'nxbridge room join|leave --room <房间 ID> --member <成员 ID> [--revision <版本>]',
  'nxbridge room pause|resume|archive --room <房间 ID> [--revision <版本>]',
  '请在独立的交互终端中运行。成员和房间 ID 可通过 nxbridge status --json 查看。',
].join('\n');
const invalid=()=>new BridgeError('invalid_arguments',usage);
interface RoomCommandArgs {mode:'form'|'grow';memberId:string;planId?:string;profiles:RoomFormationProfiles}
const adminActions={
  create:{room:false,members:'multiple',result:'房间已创建'},
  join:{room:true,members:'one',result:'成员已加入房间'},
  leave:{room:true,members:'one',result:'成员已退出房间'},
  pause:{room:true,members:'none',result:'房间已暂停'},
  resume:{room:true,members:'none',result:'房间已继续'},
  archive:{room:true,members:'none',result:'房间已归档'},
} as const;
type AdminAction=keyof typeof adminActions;
type RoomAdminArgs={action:'create';peerIds:string[]}|{action:Exclude<AdminAction,'create'>;roomId:string;peerId?:string;revision?:number};
const isAdminAction=(value:string|undefined):value is AdminAction=>value!==undefined&&Object.hasOwn(adminActions,value);

export function roomCommandArgs(args:string[]):RoomCommandArgs{
  const [mode,...flags]=args;
  if(mode!=='form'&&mode!=='grow')throw invalid();
  let memberId:string|undefined,planId:string|undefined;
  const profiles:RoomFormationProfiles={};
  for(let index=0;index<flags.length;index+=2){
    const [flag,value]=[flags[index],flags[index+1]];
    if(!value||value.startsWith('--'))throw invalid();
    if(flag==='--member'&&!memberId){memberId=value;continue;}
    if(flag==='--plan'&&!planId){planId=value;continue;}
    if(flag==='--service-tier'){
      const codex=profiles.codex??={};
      if(codex.serviceTier!==undefined)throw invalid();
      codex.serviceTier=value;
      continue;
    }
    if(flag!=='--model'&&flag!=='--effort')throw invalid();
    const separator=value.indexOf('='),host=value.slice(0,separator) as Host,setting=value.slice(separator+1).trim();
    if(separator<1||!HOSTS.includes(host)||!setting)throw invalid();
    const profile=profiles[host]??={},field=flag==='--model'?'model':'effort';
    if(profile[field]!==undefined)throw invalid();
    profile[field]=setting;
  }
  if(!memberId)throw invalid();
  return{mode,memberId,planId,profiles};
}

export function roomAdminArgs(args:string[]):RoomAdminArgs{
  const [action,...flags]=args;
  if(!isAdminAction(action))throw invalid();
  const spec=adminActions[action],members:string[]=[];
  let roomId:string|undefined,revision:number|undefined;
  for(let index=0;index<flags.length;index+=2){
    const [flag,value]=[flags[index],flags[index+1]];
    if(!value||value.startsWith('--'))throw invalid();
    if(flag==='--member'&&spec.members!=='none'){members.push(value);continue;}
    if(flag==='--room'&&spec.room&&!roomId){roomId=value;continue;}
    if(flag==='--revision'&&spec.room&&revision===undefined&&/^[1-9]\d*$/.test(value)&&Number.isSafeInteger(Number(value))){
      revision=Number(value);continue;
    }
    throw invalid();
  }
  if(action==='create'){
    if(members.length<2||new Set(members).size!==members.length)throw invalid();
    return{action,peerIds:members};
  }
  if(!roomId||spec.members==='one'&&members.length!==1)throw invalid();
  return{action,roomId,peerId:members[0],revision};
}

type RoomStatusRow={id:string;revision?:number};
export async function runRoomAdmin(args:RoomAdminArgs,terminal_origin:TerminalOrigin,call:typeof brokerCall):Promise<string>{
  let result:Room;
  if(args.action==='create')result=await call<Room>('room.create',{peer_ids:args.peerIds,terminal_origin},{mutation:true,timeout:45000});
  else{
    const status=await call<{rooms?:RoomStatusRow[];pairs?:RoomStatusRow[];pair?:RoomStatusRow|null}>('status');
    const room=status.rooms?.find(value=>value.id===args.roomId);
    const legacy=(status.pairs??(status.pair?[status.pair]:[])).find(value=>value.id===args.roomId);
    const current=room??legacy;
    if(!current)throw new BridgeError('room_missing','找不到当前房间。请用 nxbridge status --json 查看房间 ID。');
    if(!room&&legacy&&(args.action==='leave'||args.action==='archive'))
      throw new BridgeError('legacy_pair',`此房间仍使用旧版配对。请运行 nxbridge unpair --pair ${legacy.id} 解除配对。`);
    if(args.revision!==undefined&&current.revision!==undefined&&args.revision!==current.revision)
      throw new BridgeError('room_membership_changed','房间版本已经改变，请查看当前成员后重新执行命令。');
    const revision=args.revision??current.revision;
    if(revision===undefined)throw new BridgeError('room_revision_required','当前协调器未提供房间版本。请更新协调器，或用 --revision 指定已核验的版本。');
    result=await call<Room>('room.'+args.action,{room_id:current.id,revision,terminal_origin,
      ...(args.peerId?{peer_id:args.peerId}:{})},{mutation:true,timeout:45000});
  }
  return adminActions[args.action].result+`，房间 ${result.id}（版本 ${result.revision}）。\n`;
}

interface TerminalForm {
  write(value:string):void;
  read(prompt:string,signal:AbortSignal):Promise<string>;
}

export function terminalFormationForm(terminal:TerminalForm):FormationDisplay{
  return async(plan,expiresAt,retryNotice)=>{
    const questions=formationQuestions(plan);
    const timeLeft=expiresAt-Date.now();
    if(timeLeft<=0)return{action:'dismiss'};
    const signal=AbortSignal.timeout(timeLeft);
    const state=formationStateText(plan,'zh');
    if(state){
      terminal.write(state+' 输入 q 取消计划，输入 r 重新核对成员，按回车保留计划。\n');
      try{
        const action=(await terminal.read('选择：',signal)).trim().toLowerCase();
        if(signal.aborted)return{action:'dismiss'};
        if(action==='q')return{action:'decline'};
        if(action==='r')return{action:'repick'};
      }catch(error){if(!signal.aborted&&(error as {name?:string}).name!=='AbortError')throw error;}
      return{action:'dismiss'};
    }
    if(retryNotice)terminal.write(retryNotice.replace(/[\u0000-\u001f\u007f-\u009f]/g,' ')+'\n');
    terminal.write('给每个成员选一项，按顺序输入编号（如 1,3），回车确认。输入 q 明确取消，按 Ctrl+C 关闭表单。\n');
    for(const {host,options} of questions){
      terminal.write(host+'：\n');
      options.forEach((option,index)=>terminal.write(`  ${index+1}) ${option.label}${option.description?' · '+option.description:''}\n`));
    }
    while(!signal.aborted){
      let line:string;
      try{line=(await terminal.read('选择：',signal)).trim();}
      catch(error){if(signal.aborted||(error as {name?:string}).name==='AbortError')return{action:'dismiss'};throw error;}
      if(signal.aborted)return{action:'dismiss'};
      if(/^q$/i.test(line))return{action:'decline'};
      const input=line.split(/[\s,，]+/);
      const picks=questions.map(({options},index)=>/^\d+$/.test(input[index]??'')?options[Number(input[index])-1]?.key:undefined);
      if(input.length===questions.length&&picks.every(Boolean))return{action:'accept',
        content:Object.fromEntries(questions.map(({slot},index)=>[slot.slot_id,picks[index]]))};
      terminal.write(`请输入 ${questions.length} 个有效编号，各选一项，或输入 q 取消。\n`);
    }
    return{action:'dismiss'};
  };
}

interface RoomCommandIo {
  origin():Promise<TerminalOrigin|undefined>;
  call:typeof brokerCall;
  terminal:TerminalForm;
}

export async function runRoomCommand(args:RoomCommandArgs,{origin,call,terminal}:RoomCommandIo):Promise<void>{
  const terminal_origin=await origin();
  if(!terminal_origin)throw new BridgeError('user_terminal_required','请在独立的交互终端中运行 nxbridge room。');
  const currentActor=await call<Actor>('room.formation.origin',{member_id:args.memberId,terminal_origin});
  const {capabilities}=await call<{capabilities?:{formation_queue?:true}}>('ping');
  const actor:Actor=capabilities?.formation_queue?{...currentActor,formationCapability:2}:currentActor;
  const rpc=<T>(method:string,params:Record<string,unknown>)=>call<T>(method,{actor,...params,
    ...(['room.formation.form','room.formation.commit','room.formation.cancel'].includes(method)?{terminal_origin}:{})},
    {mutation:method!=='room.formation.get',timeout:45000});
  const requested_profiles=Object.keys(args.profiles).length?args.profiles:undefined;
  let initial:FormationOutcome;
  if(args.planId){
    initial=await rpc<RoomFormationPlan>('room.formation.get',{plan_id:args.planId});
    if(initial.status==='pending'&&(requested_profiles||blockedFormation(initial)))initial=await rpc<RoomFormationPlan>('room.formation.refresh',
      {plan_id:initial.plan_id,version:initial.version,...(requested_profiles?{requested_profiles}:{})});
  }else initial=await rpc<FormationOutcome>('room.formation.prepare',{mode:args.mode,...(requested_profiles?{requested_profiles}:{})});
  if(initial.status==='formation_current'){
    terminal.write('已在房间里：'+initial.members.map(member=>member.name.replace(/[\u0000-\u001f\u007f-\u009f]/g,' ')).join('、')+'。\n');
    return;
  }
  if(initial.pending_plan||initial.pending_draft)terminal.write(priorFormationPrompt(initial.pending_draft===true)+'\n');
  const {plan,receipt,reason,userText}=await confirmFormation(initial.status==='formation_required'?initial.plan:initial,rpc,'terminal',
    terminalFormationForm(terminal),initial.status==='queued'&&initial.pending_plan===true||initial.status==='blocked'||!!args.planId);
  if(receipt){terminal.write(formationReceiptText(receipt)+'\n');return;}
  const state=formationStateText(plan,'zh');
  if(state){terminal.write(state+'\n');return;}
  if(plan.status==='cancelled'){terminal.write('已取消组房间。\n');return;}
  if(plan.status==='expired'){terminal.write('组房间计划已过期。\n');return;}
  const blocked=plan.slots.filter(slot=>slot.mode==='unavailable').map(slot=>HOST_METADATA[slot.host].label+'（'+(slot.reason_code??'状态未知')+'）');
  const detail=reason==='held'?'当前表单已由另一个窗口接手。':reason==='blocked'?
    blocked.length?'组房间条件尚未满足，暂不可用：'+blocked.join('、')+'。':blockedFormationText(plan):
    reason==='candidate_not_ready'?(userText??'所选窗口还没换上新规则。').replace(/[\u0000-\u001f\u007f-\u009f]/g,' '):
    reason==='changed'?'成员情况发生变化，请重新查看并确认。':'本次未确认选择。';
  terminal.write(detail+(reason==='blocked'?'':` 计划保留，可运行 nxbridge room ${args.mode} --member ${args.memberId} --plan ${plan.plan_id} 继续。`)+'\n');
}

export async function roomCommand(args:string[]):Promise<void>{
  if(!args.length||args.length===1&&args[0]==='--help'){stdout.write(usage+'\n');return;}
  const parsed=isAdminAction(args[0])?roomAdminArgs(args):roomCommandArgs(args);
  const terminal_origin=await externalTerminalOrigin();
  if(!terminal_origin)throw new BridgeError('user_terminal_required','请在独立的交互终端中运行 nxbridge room。');
  if('action' in parsed){stdout.write(await runRoomAdmin(parsed,terminal_origin,brokerCall));return;}
  const input=createInterface({input:stdin,output:stdout}),closed=new AbortController();
  input.once('SIGINT',()=>input.close());
  input.once('close',()=>closed.abort());
  try{
    await runRoomCommand(parsed,{origin:async()=>terminal_origin,call:brokerCall,
      terminal:{write:value=>stdout.write(value),read:(prompt,signal)=>{
        const current=AbortSignal.any([signal,closed.signal]);
        current.throwIfAborted();
        return input.question(prompt,{signal:current});
      }}});
  }finally{input.close();}
}
