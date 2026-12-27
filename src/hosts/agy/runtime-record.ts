import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {lstatSync,mkdirSync,realpathSync,statSync} from 'node:fs';
import path from 'node:path';
import {atomicJson, readJson, sameDirectory} from '../../shared/files.js';
import type {Endpoint,Peer} from '../../types.js';
import {pinAgyTranscriptRoot,samePinnedDirectory} from './hook-bundle.js';
import {BridgeError} from '../../shared/errors.js';
import type {OwnedIdentity} from '../../process/process-stop.js';
import {compareWindowScope,currentWindowScope,type WindowScope} from '../../process/window-scope.js';
import {readLinuxBootMs} from '../../process/process-wall-time.js';
import type {AgyClosedRoute,AgyMemberScope,AgyOpenInput,AgyTranscriptRoot} from './contracts.js';


type RuntimePhase = 'starting' | 'retrying' | 'opening' | 'ready' | 'active' | 'held' | 'closed';

export interface StoredAgyTranscriptRoot {
  rawRoot: string;
  realRoot: string;
  dev?: string;
  ino?: string;
  birthtimeNs?: string;
  boot?: WindowScope;
}

export function encodeTranscriptRoot(root: AgyTranscriptRoot): StoredAgyTranscriptRoot {
  const boot=root.birthtimeNs!==undefined&&currentWindowScope();
  return {
    rawRoot: root.rawRoot,
    realRoot: root.realRoot,
    ...(root.dev !== undefined ? {dev: root.dev.toString()} : {}),
    ...(root.ino !== undefined ? {ino: root.ino.toString()} : {}),
    ...(root.birthtimeNs!==undefined?{birthtimeNs:String(root.birthtimeNs)}:{}),
    ...(boot?{boot}:{}),
  };
}

export function decodeTranscriptRoot(raw: unknown): AgyTranscriptRoot | undefined {
  if (!raw || typeof raw !== 'object') return;
  const {rawRoot, realRoot, dev, ino, birthtimeNs} = raw as Record<string, unknown>;
  if (typeof rawRoot !== 'string' || !rawRoot || typeof realRoot !== 'string' || !realRoot) return;
  if (dev !== undefined && (typeof dev !== 'string' || !/^\d+$/.test(dev))) return;
  if (ino !== undefined && (typeof ino !== 'string' || !/^\d+$/.test(ino))) return;
  if (birthtimeNs!==undefined&&(typeof birthtimeNs!=='string'||!/^\d+$/.test(birthtimeNs)))return;
  return {
    rawRoot,
    realRoot,
    ...(dev !== undefined ? {dev: BigInt(dev)} : {}),
    ...(ino !== undefined ? {ino: BigInt(ino)} : {}),
    ...(birthtimeNs!==undefined?{birthtimeNs:BigInt(birthtimeNs)}:{}),
  };
}

export interface AgyRuntimeRecord {
  version: 1;

  ownerMode?: 'acp' | 'foreground';
  scope: AgyMemberScope;
  generation: string;

  bindingEpoch?: string;
  cwd: string;
  executable: string;

  launchKey?:string;
  phase: RuntimePhase;

  startFence?:{generation:string;boot?:WindowScope;process?:OwnedIdentity;holder?:true};
  retryDue?:true;

  closeUnverified?:true;
  sessionId?: string;
  process?: OwnedIdentity;

  emptyRetryUsed?: true;

  recreated?:true;
  recoveryUsed?: true;

  extraRecoveryUsed?: true;
  needsContextRecovery?: true;
  transcriptRoot?: StoredAgyTranscriptRoot;
}

export const scopeKey = (scope: AgyMemberScope): string => JSON.stringify([scope.roomId, scope.memberId, scope.membershipId]);


export function agyCommandKey(input:Pick<AgyOpenInput,'executable'|'prefix'|'args'|'expectedNativeImage'>,optionsKey?:string):string{
  const parts:unknown[]=[input.executable,input.prefix??[]];
  if(input.expectedNativeImage&&input.expectedNativeImage!==input.executable)parts.push({image:input.expectedNativeImage});
  if(optionsKey)parts.push({options:optionsKey});
  else if(input.args?.length)parts.push({args:input.args});
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function closedAgyRoute(record:AgyRuntimeRecord):AgyClosedRoute|undefined{
  const {scope,phase,sessionId,generation,ownerMode,process,bindingEpoch}=record;
  if(phase==='closed'&&!record.startFence&&sessionId)return{...scope,sessionId,generation,ownerMode,process,bindingEpoch};
}

export function sameAgyHolder(record:AgyRuntimeRecord,current:AgyRuntimeRecord|undefined):current is AgyRuntimeRecord{
  return !!current&&current.generation===record.generation&&current.ownerMode===record.ownerMode&&
    current.bindingEpoch===record.bindingEpoch&&
    current.cwd===record.cwd&&current.transcriptRoot?.realRoot===record.transcriptRoot?.realRoot&&
    current.sessionId===record.sessionId&&current.process?.pid===record.process?.pid&&
    current.process?.startedAt===record.process?.startedAt&&current.process?.generationFormat===record.process?.generationFormat;
}

export class AgyRuntimeRecords {
  private readonly dir: string;

  constructor(home: string) {
    this.dir = path.join(home, 'run', 'agy-members');
  }

  private file(scope: AgyMemberScope): string {
    return path.join(this.dir, createHash('sha256').update(scopeKey(scope)).digest('hex') + '.json');
  }


  matchTranscriptRoot(record:AgyRuntimeRecord,pin:AgyTranscriptRoot):'same'|'remounted'|undefined{
    const saved=record.transcriptRoot;
    if(!saved)return 'same';
    const prior=decodeTranscriptRoot(saved);
    if(!prior||!path.isAbsolute(prior.realRoot)||path.relative(prior.realRoot,pin.realRoot))return;
    if(samePinnedDirectory(prior,pin))return 'same';
    if(process.platform!=='linux'||prior.dev===undefined||prior.dev===pin.dev||pin.dev===undefined||
      !prior.ino||prior.ino!==pin.ino||!pin.birthtimeNs||!record.sessionId)return;
    const verified=saved.boot||prior.birthtimeNs!==undefined?
      prior.birthtimeNs===pin.birthtimeNs&&compareWindowScope(saved.boot,currentWindowScope())==='reboot':
      this.legacyWslRoot(record,pin);
    if(verified)return 'remounted';
  }



  private legacyWslRoot(record:AgyRuntimeRecord,pin:AgyTranscriptRoot):boolean{
    const sid=record.sessionId!,root=pin.realRoot;
    if(currentWindowScope()?.domain!=='wsl2'||record.ownerMode!=='acp'||!record.process?.startedAt||
      !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(sid))return false;
    try{
      const boot=readLinuxBootMs(),owner=lstatSync(this.file(record.scope),{bigint:true});
      if(!boot||!owner.isFile()||owner.uid!==BigInt(process.geteuid!())||owner.dev!==pin.dev||
        owner.dev!==statSync('/',{bigint:true}).dev||owner.ctimeMs>=boot)return false;
      const db=path.join(root,'conversations',sid+'.db');
      for(const file of [root,path.join(root,'brain',sid),db]){
        const info=lstatSync(file,{bigint:true});
        if(!(file===db?info.isFile():info.isDirectory())||info.dev!==owner.dev||info.uid!==owner.uid||
          info.birthtimeNs<=0n||info.birthtimeNs>owner.ctimeNs||realpathSync.native(file)!==file)return false;
      }
      return true;
    }catch{return false;}
  }


  stamp(scope:AgyMemberScope):string|undefined{
    const info=statSync(this.file(scope),{bigint:true,throwIfNoEntry:false});
    if(info)return [info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':');
  }

  get(scope: AgyMemberScope): AgyRuntimeRecord | undefined {
    let record: AgyRuntimeRecord;
    try { record = readJson<AgyRuntimeRecord>(this.file(scope)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new BridgeError('agy_record_unverified', '无法读取 AGY 托管会话的持久归属。');
    }
    if (!record || record.version !== 1 || !record.scope || scopeKey(record.scope) !== scopeKey(scope) ||
      typeof record.generation!=='string'||!record.generation||typeof record.cwd!=='string'||typeof record.executable!=='string'||
      record.sessionId!==undefined&&(typeof record.sessionId!=='string'||!record.sessionId)||
      record.bindingEpoch!==undefined&&(record.ownerMode!=='foreground'||typeof record.bindingEpoch!=='string'||!record.bindingEpoch)||
      record.emptyRetryUsed!==undefined&&record.emptyRetryUsed!==true||
      record.recreated!==undefined&&record.recreated!==true||
      record.startFence!==undefined&&(!record.startFence?.generation||typeof record.startFence.generation!=='string')||
      record.retryDue!==undefined&&record.retryDue!==true||record.closeUnverified!==undefined&&record.closeUnverified!==true||
      record.ownerMode!==undefined&&record.ownerMode!=='acp'&&record.ownerMode!=='foreground'||
      record.ownerMode==='foreground'&&(!record.sessionId||!record.process?.pid||!record.process.startedAt||!decodeTranscriptRoot(record.transcriptRoot))) {
      throw new BridgeError('agy_record_unverified', 'AGY 托管会话的持久归属无法核验。');
    }

    const {command,...current}=record as AgyRuntimeRecord&{command?:string[]};
    if(!current.launchKey&&Array.isArray(command))current.launchKey=agyCommandKey({executable:record.executable,prefix:command.slice(1)});

    if(current.ownerMode!=='foreground'&&!current.process?.startedAt&&
      (current.phase==='starting'||current.phase==='retrying')){
      if(current.phase==='retrying')current.retryDue=true;
      current.startFence??={generation:current.generation};
      current.phase='closed';
    }
    return current;
  }


  current(record:AgyRuntimeRecord):boolean{
    const latest=this.get(record.scope);
    return sameAgyHolder(record,latest)&&latest.launchKey===record.launchKey&&latest.executable===record.executable&&
      isDeepStrictEqual(latest.transcriptRoot,record.transcriptRoot)&&
      latest.phase===record.phase&&latest.emptyRetryUsed===record.emptyRetryUsed&&
      latest.recreated===record.recreated&&latest.startFence?.generation===record.startFence?.generation&&
      latest.startFence?.holder===record.startFence?.holder&&
      isDeepStrictEqual(latest.startFence?.boot,record.startFence?.boot)&&
      latest.startFence?.process?.pid===record.startFence?.process?.pid&&
      latest.startFence?.process?.startedAt===record.startFence?.process?.startedAt&&
      latest.startFence?.process?.generationFormat===record.startFence?.process?.generationFormat&&
      latest.recoveryUsed===record.recoveryUsed&&latest.extraRecoveryUsed===record.extraRecoveryUsed&&
      latest.closeUnverified===record.closeUnverified&&latest.retryDue===record.retryDue;
  }


  foreground(scope:AgyMemberScope,peer:Peer,endpoint:Endpoint,transcriptRoot?:AgyTranscriptRoot,
    replay?:(route:AgyClosedRoute)=>void):AgyRuntimeRecord{
    if(peer.host!=='agy'||peer.id!==scope.memberId||!peer.sessionId||endpoint.peerId!==peer.id||
      endpoint.mode!=='agy-foreground'||!endpoint.pid||!endpoint.procStart||!endpoint.epoch||!endpoint.configHome)
      throw new BridgeError('agy_record_unverified','无法核验 Gemini 前台窗口与房间成员的归属。');
    const previous=this.get(scope);
    if(previous?.startFence||previous&&previous.ownerMode!=='foreground'&&previous.phase!=='closed')
      throw new BridgeError('agy_previous_unresolved','原 Gemini 后台尚未核验退出，未登记另一窗口。');
    const root=transcriptRoot??pinAgyTranscriptRoot(endpoint.configHome);
    const match=previous?this.matchTranscriptRoot(previous,root):'same';
    if(!sameDirectory(root.rawRoot,endpoint.configHome)||!match||match==='remounted'&&previous?.sessionId!==peer.sessionId)
      throw new BridgeError('agy_record_unverified','Gemini 的会话目录已改变。');
    const record:AgyRuntimeRecord={
      ...(previous?.sessionId===peer.sessionId?previous:undefined),
      version:1,ownerMode:'foreground',scope,generation:endpoint.epoch,cwd:peer.cwd,
      executable:(previous?.sessionId===peer.sessionId&&previous.executable)||endpoint.nativeSession?.agyImage||'',
      phase:'active',sessionId:peer.sessionId,bindingEpoch:endpoint.bindingEpoch,transcriptRoot:encodeTranscriptRoot(root),
      process:{pid:endpoint.pid,startedAt:endpoint.procStart,generationFormat:endpoint.generationFormat},
    };
    if(previous?.phase==='active'&&previous.executable===record.executable&&sameAgyHolder(record,previous)&&
      isDeepStrictEqual(previous.transcriptRoot,record.transcriptRoot))return previous;
    const closed=previous&&closedAgyRoute(previous);
    if(closed)replay?.(closed);
    this.set(record);
    return record;
  }


  saveWithRootEvidence(record:AgyRuntimeRecord):void{
    const saved=record.transcriptRoot;
    if(saved?.dev&&!saved.birthtimeNs&&record.sessionId&&record.ownerMode==='acp'&&currentWindowScope()?.domain==='wsl2'){
      const pin=pinAgyTranscriptRoot(saved.rawRoot);
      if(this.matchTranscriptRoot(record,pin)==='remounted')record.transcriptRoot=encodeTranscriptRoot(pin);
    }
    this.set(record);
  }

  set(record: AgyRuntimeRecord): void {
    mkdirSync(this.dir, {recursive: true});
    atomicJson(this.file(record.scope), record);
  }
}
