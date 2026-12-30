import {randomBytes} from 'node:crypto';
import {chmodSync} from 'node:fs';
import type {Socket} from 'node:net';
import {z} from 'zod';
import {activeRuntime,ownsRuntime,runtimeManifest} from '../install/runtime-install.js';
import {socketDirectory} from '../ipc/home.js';
import {installationEnabled,localRpcServer} from '../ipc/ipc.js';
import {nativeProcessProbe,probeProcesses} from '../process/process.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import {delay} from '../shared/time.js';
import {remainingTime} from '../shared/time-budget.js';
import type {CustodySeal,ParkedCustody} from './broker-custody.js';
import {observeStartupReservation,startupReservationDeadline} from './broker-startup.js';
import {custodyPrepareRejected} from '../shared/custody-rejection.js';
import {ROOM_SCHEMA_MANIFEST_ENTRY} from '../shared/room-schema-version.js';
import {custodyAddress,custodyDeadlines,custodyPrepareSchema,CUSTODY_LIMIT_MS,CUSTODY_MANIFEST_ENTRY,generationSchema,sameGeneration,type CustodyDescriptor,type CustodyGeneration} from './custody-protocol.js';

type Phase='prepared'|'draining'|'sealing'|'sealed'|'claimed'|'closed';
type Terminal='transferred'|'held';
type Seal=(cutover:CustodySeal)=>Promise<ParkedCustody>;
const rejected=()=>new BridgeError('handoff_rejected','无法核验本次协调器交接。');
const probe=(generation:CustodyGeneration,timeout:number)=>probeProcesses([nativeProcessProbe(generation)],timeout).then(([state])=>state);
const RESERVATION_OBSERVATION_WAIT_MS=250;

export class CustodyHolder {
  private pending=false;
  private current?:Offer;
  private closed=false;
  constructor(private home:string,private old:CustodyGeneration,private seal:Seal,private abandoned:()=>void,private roomLedger=false){}
  get inProgress():boolean{return this.pending||this.current!==undefined;}
  async prepare(raw:unknown):Promise<CustodyDescriptor>{
    if(this.closed||this.pending||this.current)throw new BridgeError('handoff_busy','协调器正在关闭或已有交接。');

    const parsed=custodyPrepareSchema.safeParse(raw);
    if(!parsed.success)throw custodyPrepareRejected('invalid_request');
    const {startupToken,...request}=parsed.data;
    if(!sameGeneration(this.old,request.expected))throw custodyPrepareRejected('old_generation_changed');
    if(request.updater.pid===this.old.pid)throw custodyPrepareRejected('invalid_request');
    this.pending=true;
    try{
      const deadline=await startupReservationDeadline(this.home,startupToken,request.updater);
      const pointer=activeRuntime(this.home);
      if(!installationEnabled(this.home))throw custodyPrepareRejected('installation_disabled');
      if(pointer?.buildId!==request.buildId)throw custodyPrepareRejected('candidate_pointer_changed');
      if(!ownsRuntime(this.home,pointer.directory))throw custodyPrepareRejected('candidate_ownership_unverified');
      const candidate=runtimeManifest(pointer.directory);
      if(!candidate?.files[CUSTODY_MANIFEST_ENTRY]||this.roomLedger&&!candidate.files[ROOM_SCHEMA_MANIFEST_ENTRY])throw custodyPrepareRejected('candidate_unsupported');
      const updaterState=await probe(request.updater,1500);
      if(updaterState!=='alive')throw custodyPrepareRejected(updaterState==='dead'?'updater_dead':'updater_unknown');
      if(process.platform!=='win32')await socketDirectory(this.home);
      const descriptor={...request,updateId:randomBytes(8).toString('hex'),ticket:randomBytes(32).toString('hex'),expiresAt:Math.min(deadline,Date.now()+CUSTODY_LIMIT_MS)};
      const offer=new Offer(this.home,descriptor,startupToken,this.seal,(committed)=>{
        if(this.current===offer)this.current=undefined;
        if(committed)this.abandoned();
      });
      try{
        await offer.listen();
        const retryUntil=Math.min(offer.acquisitionDeadline,performance.now()+RESERVATION_OBSERVATION_WAIT_MS);
        do{
          if(this.closed)throw custodyPrepareRejected('holder_closed');
          if(!installationEnabled(this.home))throw custodyPrepareRejected('installation_disabled');
          const currentPointer=activeRuntime(this.home);
          if(currentPointer?.buildId!==request.buildId||currentPointer.directory!==pointer.directory)throw custodyPrepareRejected('candidate_pointer_changed');

          const observation=observeStartupReservation(this.home,startupToken,request.updater);
          if(observation==='current'){
            offer.activate();
            this.current=offer;
            return descriptor;
          }
          if(observation!=='busy')break;
          const wait=Math.floor(retryUntil-performance.now());
          if(wait<=0)break;
          await delay(Math.min(50,wait));
        }while(performance.now()<retryUntil);
        throw new BridgeError('broker_reservation_lost','协调器启动预约已无法确认，本次未继续交接。');
      }finally{if(this.current!==offer)offer.close();}
    }finally{this.pending=false;}
  }

  close():void{this.closed=true;this.current?.close();}
}

class Offer {
  private phase:Phase='prepared';
  private readonly controller=new AbortController();
  private readonly deadline:number;
  readonly acquisitionDeadline:number;
  private readonly address:string;
  private readonly endpoint:ReturnType<typeof localRpcServer>;
  private expiry?:NodeJS.Timeout;
  private monitor?:NodeJS.Timeout;
  private claimant?:{identity:CustodyGeneration;socket:Socket};
  private parked?:ParkedCustody;
  private outcomes=new Map<string,Terminal>();
  committed=false;

  constructor(private home:string,private descriptor:CustodyDescriptor,private startupToken:string,private seal:Seal,private finished:(committed:boolean)=>void){
    const {deadline,acquisitionDeadline}=custodyDeadlines(descriptor.expiresAt);
    this.deadline=deadline;this.acquisitionDeadline=acquisitionDeadline;
    this.address=custodyAddress(home,descriptor.updateId);
    this.endpoint=localRpcServer(descriptor.ticket,(method,params,socket)=>this.handle(method,params,socket),true);
  }

  async listen():Promise<void>{
    remainingTime(this.acquisitionDeadline,CUSTODY_LIMIT_MS);
    await this.endpoint.listen(this.address);
    if(process.platform!=='win32')chmodSync(this.address,0o600);
  }

  activate():void{
    remainingTime(this.acquisitionDeadline,CUSTODY_LIMIT_MS);
    this.expiry=setTimeout(()=>this.close(),remainingTime(this.deadline,CUSTODY_LIMIT_MS));
    this.scheduleMonitor();
  }

  private scheduleMonitor():void{
    this.monitor=setTimeout(async()=>{
      try{
        const identity=this.claimant?.identity??this.descriptor.updater;
        if(!installationEnabled(this.home)||this.phase==='prepared'&&observeStartupReservation(this.home,this.startupToken,this.descriptor.updater)==='lost')this.close();
        else if(await probe(identity,remainingTime(this.deadline,1000))==='dead'&&identity===(this.claimant?.identity??this.descriptor.updater))this.close();
      }catch{                                  }
      if(this.phase!=='closed')this.scheduleMonitor();
    },2000);
  }

  close():void{
    if(this.phase==='closed')return;
    this.phase='closed';clearTimeout(this.expiry);clearTimeout(this.monitor);
    this.controller.abort();
    try{this.parked?.close();}finally{void this.endpoint.close().finally(()=>this.finished(this.committed));}
  }

  private checkOpen():void{
    if(this.phase==='closed'||performance.now()>=this.deadline||!installationEnabled(this.home)||activeRuntime(this.home)?.buildId!==this.descriptor.buildId)throw rejected();
  }

  private async handle(method:string,params:unknown,socket:Socket):Promise<unknown>{
    this.checkOpen();
    if(method==='status')return{phase:this.phase,offered:this.parked?.offers.length??0};
    if(method==='abort'){
      if(this.claimant&&this.claimant.socket!==socket)throw rejected();
      this.controller.abort();
      setImmediate(()=>this.close());return{aborting:true};
    }
    if(method==='seal'&&this.phase==='prepared')return this.sealCurrent(socket);
    if(method==='claim'&&this.phase==='sealed')return this.claim(params,socket);
    if(this.phase!=='claimed'||this.claimant?.socket!==socket||!this.parked)throw rejected();
    if(method==='verify'){
      const {id}=z.object({id:z.string()}).parse(params);
      return{live:performance.now()<this.acquisitionDeadline&&!this.outcomes.has(id)&&this.parked.live(id)};
    }
    if(method==='resolve'){
      const {ids,outcome}=z.object({ids:z.array(z.string()).min(1),outcome:z.enum(['held','transferred'])}).parse(params);
      const offered=new Map(this.parked.offers.map(offer=>[offer.id,offer] as const)),selected=new Set(ids);
      const groups=new Set(ids.map(id=>offered.get(id)?.groupId));
      if(groups.has(undefined)||this.parked.offers.some(offer=>groups.has(offer.groupId)&&!selected.has(offer.id))||
        ids.some(id=>this.outcomes.has(id)?this.outcomes.get(id)!==outcome:outcome==='transferred'&&(performance.now()>=this.acquisitionDeadline||!this.parked!.live(id))))throw rejected();
      for(const id of selected)if(!this.outcomes.has(id)){
        this.outcomes.set(id,outcome);this.parked.release(id);
      }
      return{resolved:true};
    }
    throw rejected();
  }

  private async sealCurrent(socket:Socket){
    this.phase='draining';
    const abort=()=>{if(!this.committed)this.controller.abort();};
    socket.once('close',abort);
    try{
      await startupReservationDeadline(this.home,this.startupToken,this.descriptor.updater);
      if(await probe(this.descriptor.updater,remainingTime(this.acquisitionDeadline,1500))!=='alive'||this.controller.signal.aborted||socket.destroyed)throw rejected();
      const parked=await this.seal({updateId:this.descriptor.updateId,buildId:this.descriptor.buildId,signal:this.controller.signal,commit:()=>{
        this.checkOpen();remainingTime(this.acquisitionDeadline,CUSTODY_LIMIT_MS);
        if(this.controller.signal.aborted)throw rejected();
        this.committed=true;this.phase='sealing';
      }});
      this.parked=parked;
      try{this.checkOpen();}catch(error){parked.close();throw error;}
      this.phase='sealed';return{phase:this.phase,offered:parked.offers.length};
    }catch(error){
      setImmediate(()=>this.close());
      if(this.committed)throw new DeliveryError('handoff_failed','封存已经提交，交接结果尚未核实。',true);
      throw error;
    }
    finally{socket.off('close',abort);}
  }

  private async claim(raw:unknown,socket:Socket){
    const {identity,buildId}=z.object({identity:generationSchema,buildId:z.string()}).parse(raw);
    const offered=this.descriptor;
    if(buildId!==offered.buildId||identity.pid===offered.expected.pid||identity.pid===offered.updater.pid)throw rejected();
    await startupReservationDeadline(this.home,this.startupToken,offered.updater);
    const timeout=remainingTime(this.acquisitionDeadline,1500);
    const [updater,successor]=await probeProcesses([offered.updater,identity].map(nativeProcessProbe),timeout);
    if(updater!=='alive'||successor!=='alive')throw rejected();
    this.checkOpen();
    if(this.phase!=='sealed'||this.controller.signal.aborted||socket.destroyed)throw rejected();
    this.phase='claimed';this.claimant={identity,socket};
    socket.once('close',()=>this.close());
    return{offers:this.parked!.offers};
  }
}
