import type {RoomFormationCommit,RoomFormationForm,RoomFormationPlan,RoomFormationReceipt} from '../shared/room-formation.js';
import {blockedFormation,formationQuestions} from './room-formation-view.js';

export type FormationRpc=<T>(method:string,params:Record<string,unknown>)=>Promise<T>;
export interface FormationCurrent {status:'formation_current';room_id:string;members:{name:string;host:string}[]}
interface PriorFormation {pending_plan?:boolean;pending_draft?:boolean}
export interface FormationRequired extends PriorFormation {status:'formation_required';plan:RoomFormationPlan;reason_code?:string}
export type FormationOutcome=FormationCurrent|FormationRequired|(RoomFormationPlan&PriorFormation);
export type FormationAnswer={action:'accept';content:Record<string,unknown>}|{action:'decline'}|{action:'dismiss'}|{action:'repick'};
export type FormationDisplay=(plan:RoomFormationPlan,expiresAt:number,retryNotice?:string)=>Promise<FormationAnswer>;
export type FormationResult={plan:RoomFormationPlan;reason?:'blocked'|'held'|'changed'|'dismissed'|'unavailable'|'candidate_not_ready';
  userText?:string;receipt?:RoomFormationReceipt};

export const formationCode=(error:unknown)=>(error as {code?:string}|undefined)?.code;
const retryable=(error:unknown)=>['formation_changed','formation_expired'].includes(formationCode(error)??'');
const unavailable=['formation_human_required','user_terminal_required'];

export async function confirmFormation(initial:RoomFormationPlan,rpc:FormationRpc,source:'mcp'|'terminal',display?:FormationDisplay,manage=true):Promise<FormationResult>{
  let plan=initial,retryNotice:string|undefined;
  for(let attempt=0;attempt<2;attempt++){
    const queued=plan.status==='queued'||plan.status==='blocked';
    if(plan.status!=='pending'&&(!queued||!manage||!display))return{plan,receipt:plan.receipt};
    if(!queued&&blockedFormation(plan))return{plan,reason:'blocked'};
    if(!display)return{plan,reason:'unavailable'};
    if(!queued&&!formationQuestions(plan).length)return{plan};
    let lease:RoomFormationForm|undefined;
    const ref={plan_id:plan.plan_id,version:plan.version},sourceRef={...ref,source};
    const leased=()=>({plan_id:ref.plan_id,lease_id:lease!.lease_id,source});
    const latest=()=>rpc<RoomFormationPlan>('room.formation.get',{plan_id:ref.plan_id}).catch(()=>undefined);
    const release=()=>lease?rpc<RoomFormationPlan>('room.formation.release',leased()).catch(()=>undefined):undefined;
    try{
      lease=await rpc<RoomFormationForm>('room.formation.form',sourceRef);
      const answer=await display(lease.plan,lease.expires_at,retryNotice);
      if(answer.action==='decline'){
        plan=await rpc<RoomFormationPlan>('room.formation.cancel',leased());
        return{plan,receipt:plan.receipt};
      }
      if(answer.action==='dismiss'||queued&&answer.action==='accept'){
        const released=await release();
        if(queued){plan=released??await latest()??plan;return{plan,receipt:plan.receipt};}
        return{plan,reason:'dismissed'};
      }
      if(answer.action==='repick'){
        plan=await rpc<RoomFormationPlan>('room.formation.cancel',{...leased(),reopen:true});
        if(plan.status!=='pending')return{plan,receipt:plan.receipt};
        plan=await rpc<RoomFormationPlan>('room.formation.refresh',{plan_id:plan.plan_id,version:plan.version});
        manage=false;continue;
      }
      const slots=formationQuestions(lease.plan),content=answer.content;
      const selections=Object.fromEntries(slots.flatMap(({slot,options})=>{
        const key=content[slot.slot_id];
        return typeof key==='string'&&options.some(option=>option.key===key)?[[slot.slot_id,key]]:[];
      }));
      if(Object.keys(selections).length!==slots.length||Object.keys(content).length!==slots.length){
        await release();return{plan,reason:'dismissed'};
      }

      const result=await rpc<RoomFormationCommit>('room.formation.commit',{...sourceRef,lease_id:lease.lease_id,selections});
      return 'members' in result?{plan:{...plan,status:'committed',receipt:result},receipt:result}:{plan:result};
    }catch(error){
      const released=await release();
      if(queued){
        const current=released??await latest();
        if(current?.status==='committed'||current?.status==='cancelled')return{plan:current,receipt:current.receipt};
      }
      const code=formationCode(error);
      if(code==='formation_form_claimed')return{plan,reason:'held'};
      if(code==='formation_lease_changed'){
        const latest=await rpc<RoomFormationPlan>('room.formation.get',{plan_id:ref.plan_id}).catch(()=>undefined);
        return latest&&latest.status!=='pending'?{plan:latest,receipt:latest.receipt}:{plan:latest??plan,reason:'held'};
      }
      if(unavailable.includes(code??''))return{plan,reason:'unavailable'};
      const candidateNotReady=code==='formation_candidate_not_ready';
      if(!candidateNotReady&&!retryable(error))throw error;
      if(candidateNotReady){
        retryNotice=(error as {user_text?:string}).user_text??'所选窗口还没换上新规则。';
        if(attempt)return{plan,reason:'candidate_not_ready',userText:retryNotice};
      }else if(attempt)return{plan,reason:'changed'};
      try{
        plan=await rpc<RoomFormationPlan>('room.formation.get',{plan_id:ref.plan_id});

        if(plan.status==='pending'&&plan.version===ref.version)
          plan=await rpc<RoomFormationPlan>('room.formation.refresh',{plan_id:plan.plan_id,version:plan.version});
      }catch(refreshError){
        if(!retryable(refreshError))throw refreshError;
        return{plan,reason:'changed'};
      }
    }
  }
  return{plan};
}
