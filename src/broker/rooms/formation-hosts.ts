import {accessSync,constants,statSync} from 'node:fs';
import type {Store} from '../../storage/store.js';
import type {BridgeConfig,Host,Peer} from '../../types.js';
import type {RoomFormationReceipt} from '../../shared/room-formation.js';
import type {AgyHostOps,AgyMemberScope} from '../../hosts/agy/contracts.js';
import {AgyRuntimeRecords,scopeKey,type AgyRuntimeRecord} from '../../hosts/agy/runtime-record.js';
import {selectHostLaunch,assertLaunchPreconditions} from '../../hosts/host-launch.js';
import {authorizeRoomDaemonWake} from '../../hosts/codex/daemon-wake.js';
import {probeProcesses} from '../../process/process.js';
import {BridgeError} from '../../shared/errors.js';
import {sameDirectory} from '../../shared/files.js';
import {memberEnabled} from '../member-control.js';
import {ownedPartnerRestoreState} from '../pairing/pair-restore.js';
import {hasProfile,type PartnerProfiles} from '../profiles/partner-profile.js';
import {resolveProfileDefaults} from '../profiles/frozen-profile.js';
import {agyExecutable} from './agy-runtime.js';
import {currentMemberEndpoint} from './member-facts.js';
import {hostEnabled} from '../../config/host-enabled.js';
import {finishDetachedFormationLaunch,formationActivation,nextFormationRetry,recordFormationFailure,reserveFormationActivation,scopedDetachedFormationLaunches}
  from './formation-activation.js';
import type {RoomFormationActivationRecord,RoomFormationHostPolicy,RoomFormationInventory,RoomFormationInventoryRequest,
  RoomFormationObservedCandidate,RoomFormationPreviousMember,RoomFormationResumeOwnership} from './formation.js';

interface HostPorts {
  store:Store;
  config:BridgeConfig;
  home:string;
  profiles:PartnerProfiles;
  agy:Pick<AgyHostOps,'previousProcessState'>;
  prepareMember(peer:Peer):Promise<void>;
  activateAgy(peer:Peer):void;
  wake():void;
  hostEnabled?(host:Host):boolean;
}

const hosts:readonly Host[]=['claude','codex','agy'];
const errorCode=(error:unknown)=>String((error as {code?:unknown})?.code??'formation_launch_failed');
const absent=(error:unknown)=>['ENOENT','ENOTDIR','cli_missing','launch_command_missing','agy_unavailable'].includes(errorCode(error));
type SettledAgyRecord=(scope:AgyMemberScope)=>Promise<AgyRuntimeRecord|'unverified'|undefined>;

function checkProgram(filename:string,script=false):void{
  if(!statSync(filename).isFile())throw new BridgeError('formation_program_unverified','宿主启动入口不是可用的程序文件。');
  accessSync(filename,script||process.platform==='win32'?constants.R_OK:constants.X_OK);
}


export class RoomFormationHosts {
  private readonly records:AgyRuntimeRecords;
  private readonly starting=new Map<string,Promise<boolean>>();

  constructor(private readonly ports:HostPorts){this.records=new AgyRuntimeRecords(ports.home);}
  get pending():boolean{return this.starting.size>0;}
  async drain():Promise<void>{await Promise.allSettled(this.starting.values());}

  policies(peer:Peer):RoomFormationHostPolicy[]{
    return hosts.map(host=>{
      const enabled=this.ports.hostEnabled?.(host)!==false&&hostEnabled(this.ports.config,host);
      let installed=false,canCreate=false,creationReasonCode:string|undefined,defaultProfile:RoomFormationHostPolicy['defaultProfile'];
      if(enabled)try{
        const {config,home}=this.ports;
        if(host==='agy')checkProgram(agyExecutable(config));
        else{
          const launch=selectHostLaunch(host,config,{home,cwd:peer.cwd});
          checkProgram(launch.executable.command);
          const script=launch.executable.command===process.execPath&&launch.executable.prefix[0];
          if(script&&/\.(?:c?js|mjs)$/i.test(script))checkProgram(script,true);
          installed=true;
          assertLaunchPreconditions(launch);
        }
        installed=true;
        defaultProfile=resolveProfileDefaults(home,config,host).profile;
        canCreate=true;
      }catch(error){
        if(!absent(error))installed=true;
        if(installed)creationReasonCode=errorCode(error);
      }
      return{host,installed,enabled,canAttach:host!=='agy',canCreate,canAutoCreate:this.ports.config.implicit!=='never',
        defaultProfile,creationReasonCode,
        requiresResumeOwnership:host==='agy'};
    });
  }

  private async settledAgyRecord(scope:AgyMemberScope):Promise<AgyRuntimeRecord|'unverified'|undefined>{
    try{
      const record=this.records.get(scope);
      if(!record||record.phase==='closed')return record;
      if(await this.ports.agy.previousProcessState(scope)!=='dead')return'unverified';
      const current=this.records.get(scope);
      if(!current||current.generation!==record.generation||current.phase!==record.phase||current.sessionId!==record.sessionId||
        current.process?.pid!==record.process?.pid||current.process?.startedAt!==record.process?.startedAt)return'unverified';
      return current;
    }catch(error){if(error instanceof BridgeError||absent(error))return'unverified';throw error;}
  }

  private async agyOwnership(previous:RoomFormationPreviousMember,settled:SettledAgyRecord):Promise<RoomFormationResumeOwnership|'unverified'|'formation_launch_pending'|undefined>{
    const {peer,membership}=previous,scope={roomId:membership.roomId,membershipId:membership.id,memberId:peer.id};
    const record=await settled(scope);
    if(!peer.sessionId)return record==='unverified'?'formation_launch_pending':undefined;
    if(!record||record==='unverified'||record.sessionId!==peer.sessionId||
      !sameDirectory(record.cwd,peer.cwd)||!sameDirectory(record.executable,agyExecutable(this.ports.config)))return'unverified';
    return{...scope,generation:record.generation,sessionId:record.sessionId,sourceState:record.phase==='closed'?'closed':'dead'};
  }

  private async observeAgy(input:RoomFormationInventoryRequest){
    const {store}=this.ports;
    const checks=new Map<string,ReturnType<SettledAgyRecord>>();
    const settled:SettledAgyRecord=scope=>{
      const key=scopeKey(scope),existing=checks.get(key);if(existing)return existing;
      const check=this.settledAgyRecord(scope);checks.set(key,check);return check;
    };
    const [ownership]=await Promise.all([Promise.all(input.previous.map(value=>this.agyOwnership(value,settled))),
      ...scopedDetachedFormationLaunches(store,input.peer.id,'agy',input.room?.id).map(async({peer,entry})=>{
      const record=await settled({roomId:entry.roomId,membershipId:entry.membershipId,memberId:peer.id});
      if(record&&record!=='unverified')finishDetachedFormationLaunch(store,peer.id,entry);
    })]);
    return ownership;
  }

  async observe(input:RoomFormationInventoryRequest):Promise<RoomFormationInventory>{
    const {store}=this.ports,{policy}=input,candidates:RoomFormationObservedCandidate[]=[];
    let complete=true;
    const checks=input.attachable.map(peer=>{
      const endpoint=currentMemberEndpoint(store,peer),process=endpoint?.native??endpoint;
      return{peer,...(process?.pid&&process.procStart?{identity:{pid:process.pid,procStart:process.procStart}}:{})};
    });
    if(checks.some(value=>!value.identity))complete=false;
    const identified=checks.flatMap(({peer,identity})=>identity?[{peer,identity}]:[]);
    const waiting=new Set<Promise<void>>();
    const previous=policy.host==='agy'?[]:input.previous.map(({peer,membership})=>({
      peer,membership,state:ownedPartnerRestoreState(store,peer,undefined,true,waiting)
    }));
    const [states,agy]=await Promise.all([
      probeProcesses(identified.map(value=>value.identity)),
      policy.host==='agy'?this.observeAgy(input):[],
      Promise.all(waiting),
    ]);
    for(const [index,{peer}] of identified.entries()){
      if(states[index]==='alive')candidates.push({kind:'attach',peerId:peer.id});
      if(states[index]==='unknown')complete=false;
    }
    for(const {peer,membership,state:before} of previous){
      const state=before==='unverified'&&waiting.size?ownedPartnerRestoreState(store,peer):before;
      if(state==='resumable')candidates.push({kind:'restore',peerId:peer.id,membershipId:membership.id});
      if(state==='unverified')complete=false;
    }
    if(agy.some(ownership=>ownership==='formation_launch_pending'))return{complete:false,candidates:[],reasonCode:'formation_launch_pending'};
    for(const [index,ownership] of agy.entries()){
      if(ownership==='unverified')complete=false;
      else if(ownership&&ownership!=='formation_launch_pending')candidates.push({kind:'restore',peerId:input.previous[index]!.peer.id,
        membershipId:ownership.membershipId,ownership});
    }
    return{complete,candidates,...(!complete?{reasonCode:'inventory_unverified'}:{})};
  }

  reserve(record:RoomFormationActivationRecord):void{
    const {store,profiles}=this.ports;
    if(record.kind==='attach'){authorizeRoomDaemonWake(store,record.peer);return;}
    reserveFormationActivation(store,record);
    if(record.kind==='new'){
      const explicit=record.requestedProfile;
      if(explicit&&hasProfile(explicit))profiles.set(record.peer,explicit);
      else profiles.initialize(record.peer);
    }
  }

  committed(_receipt:RoomFormationReceipt,_activations:RoomFormationActivationRecord[]):void{this.ports.wake();}

  poll():void{
    const {store,prepareMember,activateAgy,wake}=this.ports;
    for(const room of store.rooms.activeGroups()){
      if(room.paused)continue;
      for(const member of store.rooms.members(room.id)){
        const peer=store.getPeer(member.peerId);
        if(!peer||!memberEnabled(store,peer)||['paused','needsHuman'].includes(peer.state)||
          !hostEnabled(this.ports.config,peer.host)||this.ports.hostEnabled?.(peer.host)===false||this.starting.has(peer.id))continue;
        const activation=formationActivation(store,peer.id);
        if(!activation||activation.state==='blocked'||activation.nextAt&&activation.nextAt>Date.now())continue;
        if(peer.host==='agy'){activateAgy(peer);continue;}
        const start=Promise.resolve().then(()=>store.faults.run('room_formation_activation:'+peer.id,async()=>{
          try{await prepareMember(peer);}catch(error){
            const current=formationActivation(store,peer.id),fresh=store.getPeer(peer.id);
            if(!current||current.planId!==activation.planId||current.membershipId!==activation.membershipId||!fresh||
              !memberEnabled(store,fresh)||['paused','needsHuman'].includes(fresh.state)||store.cooperationFor(peer.id)?.paused)return;
            recordFormationFailure(store,fresh,current,error,nextFormationRetry(current));
          }
        })).finally(()=>{this.starting.delete(peer.id);wake();});
        this.starting.set(peer.id,start);
      }
    }
  }
}
