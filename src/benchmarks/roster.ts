import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,statSync} from 'node:fs';
import path from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {claimRoomBatch} from '../broker/rooms/runtime.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {captureCodexHookRefresh,publishCodexHookRefresh} from '../hosts/codex/codex-hook-refresh.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {launchProfilesFile,profileState,recordManagedSessionLaunch} from '../hosts/launch-profiles.js';
import {managedRuntimes,runtimeFor,saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import {processIdentity} from '../process/process.js';
import {atomicJson} from '../shared/files.js';
import {Store} from '../storage/store.js';
import {FakeAdapter} from '../tests/support/fake-adapter.js';
import {registration} from '../tests/support/registration.js';
import type {Endpoint,Pair,Peer} from '../types.js';
import {seedLaunchProfiles} from './io.js';

const shapes={
  win:{peers:294,members:53,managed:24,pairs:14,groups:5,endpoints:50,unknown:280},
  wsl:{peers:82,members:20,managed:8,pairs:2,groups:2,endpoints:17,unknown:216},
};


export class BenchCodex extends FakeAdapter{
  readonly dispatch=new Map<string,number>();
  private sessions=new Map<string,FakeAdapter>();
  private session(peer:Peer){
    let session=this.sessions.get(peer.id);
    if(!session)this.sessions.set(peer.id,session=new FakeAdapter());
    return session;
  }
  override async injectionState(peer:Peer,endpoint:Endpoint){return this.session(peer).injectionState(peer,endpoint);}
  override async inject(peer:Peer,endpoint:Endpoint,callId:string,output:string){
    const now=performance.now();
    for(const item of JSON.parse(output).messages??[]){
      assert.ok(!this.dispatch.has(item.message_id),'重复提交');
      this.dispatch.set(item.message_id,now);
    }
    await this.session(peer).inject(peer,endpoint,callId,output);
  }
  override async continueInjected(peer:Peer,endpoint:Endpoint){
    return this.session(peer).continueInjected(peer,endpoint);
  }
  override async attach(peer:Peer,endpoint:Endpoint){
    this.attached.push({peer,endpoint});
    return this.connect(endpoint.address);
  }
  pauseHandoff(){return{pending:()=>false,resume:()=>{}};}
  async prepareHandoff(){}
  parkHandoff(){return{offers:[],live:()=>false,release:()=>{},close:()=>{}};}
}

export function coordinator(home:string,store:Store,trusted:boolean){
  const codex=new BenchCodex(),claude=new FakeAdapter();
  const agy=new AgyAdapter(home,{},async()=>{throw Error('禁止启动原生宿主');});
  const binary=path.join(home,'no-host');
  const broker=new Broker(store,{...DEFAULT_CONFIG,implicit:'never',codexHome:home,claudeHome:home,
    codexBinary:binary,claudeBinary:binary},{codex,claude,agy} as unknown as Adapters,home,undefined,
    {entry:binary,generation:'bench',windowsIndependent:true});
  const internals=broker as unknown as {hookTrust:object;workPending:boolean};
  let reads=0;
  Object.assign(internals.hookTrust,{read:async()=>{reads++;return trusted?'trusted':'required';}});
  broker.installRoomSupport();
  return{broker,codex,claude,trustReads:()=>reads,pending:()=>internals.workPending};
}

async function registrar(home:string,store:Store){
  const native=await processIdentity(process.pid);
  const db=(store as unknown as {db:DatabaseSync}).db;
  assert.equal(db.prepare('PRAGMA synchronous').get()!.synchronous,2);
  mkdirSync(path.join(home,'plugins','cache','nxbridge-local','nxbridge','local'),{recursive:true});
  let serial=0;
  function register(host:Peer['host'],parent?:Peer){
    const id='bench-'+serial++,configHome=host==='claude'?path.join(home,id):home;
    const input=registration(host,id,{cwd:home,state:parent?'busy':'ready',kind:parent?'subagent':'root',parentId:parent?.sessionId??undefined});
    Object.assign(input.endpoint,{address:'unix://'+id,configHome,procStart:native.startedAt,roomCapability:1});
    if(host==='claude'){
      mkdirSync(path.join(configHome,'sessions'),{recursive:true});
      atomicJson(path.join(configHome,'sessions',process.pid+'.json'),{sessionId:id,pid:process.pid,procStart:native.startedAt});
    }
    return store.register(input);
  }
  function managed(stale=false,executable?:string){
    const peer=register('codex'),id=randomUUID(),endpoint=store.endpoint(peer.id)!;
    store.updatePeer(peer.id,{owner:'nxbridge',state:stale?'busy':'ready'});
    store.saveEndpoint({...endpoint,runtimeId:id});
    saveManagedRuntime(home,{id,kind:'owned',owner:managedMarker(home),state:'ready',peerId:peer.id,
      sessionId:peer.sessionId!,endpoint:endpoint.address,pid:process.pid,procStart:native.startedAt,configHome:home,createdAt:Date.now(),dedicated:true,executable});
    return peer;
  }
  return{register,managed,db};
}

export async function seed(home:string,store:Store,platform:keyof typeof shapes,peers=shapes[platform].peers){
  const shape={...shapes[platform],peers},{register,managed,db}=await registrar(home,store);
  const pairs:Pair[]=[],unknown:string[]=[];
  const groups=Array.from({length:shape.groups},()=>[] as string[]);
  store.transaction(()=>{

    const busy=managed(true);
    publishCodexHookRefresh(home,captureCodexHookRefresh(home,home,randomUUID()));
    const parent=store.endpoint(busy.id)!;
    for(let i=0;i<6;i++){
      const child=register('codex',busy);
      store.saveEndpoint({...store.endpoint(child.id)!,address:parent.address,runtimeId:parent.runtimeId});
    }
    for(let i=0;i<shape.pairs;i++)pairs.push(store.pair(register('claude').id,i?managed().id:busy.id));
    for(let i=0;i<shape.managed-shape.pairs;i++)groups[i%shape.groups]!.push(managed().id);
    const remaining=shape.members-shape.pairs-shape.managed;
    for(let i=0;i<remaining;i++){
      const peer=i<shape.groups?store.placeholder('agy',home):register('claude');
      if(i<shape.groups)store.updatePeer(peer.id,{enabled:false,sessionId:'agy-'+i});
      else if(i>=remaining-(shape.members+6-shape.endpoints-shape.groups)){
        store.deactivate(peer.id,store.endpoint(peer.id)!.epoch);
        store.updatePeer(peer.id,{enabled:false,state:'offline'});
      }
      groups[i%shape.groups]!.push(peer.id);
    }
    for(const group of groups)store.rooms.create(group);
    for(let i=store.peers().length;i<shape.peers;i++){
      const old=store.placeholder(i%2?'codex':'claude',home);
      store.updatePeer(old.id,{owner:'user',sessionId:'past-'+i,state:'offline'});
    }

    const body='历史正文'.repeat(platform==='win'?650:430);
    const targets=pairs.map(pair=>{
      const peer=store.peer(pair.codex);
      return{membershipId:store.rooms.membership(pair.id,peer.id)!.id,epoch:store.endpoint(peer.id)!.epoch,
        sessionId:peer.sessionId!,transport:'codex' as const};
    });
    for(let i=0;i<2470;i++){
      const pair=pairs[i%pairs.length]!,sender=store.peer(pair.claude);
      const message=store.accept(pair,sender,body,'history-'+i);
      claimRoomBatch(store,targets[i%pairs.length]!,[store.rooms.deliveryFor(message.id,pair.codex)!],
        {id:randomUUID(),anchor:message.id});
      if(i<shape.unknown){
        store.transition(message.id,'unknown','模拟丢失回执');unknown.push(message.id);
      }else store.transition(message.id,'contextObserved','历史证据');
    }
  });
  assert.equal(store.peers().length,shape.peers);
  assert.equal(store.activeEndpoints().length,shape.endpoints);
  assert.equal(store.rooms.list().reduce((n,r)=>n+store.rooms.members(r.id).length,0),shape.members);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const bytes=Number(db.prepare('PRAGMA page_count').get()!.page_count)*Number(db.prepare('PRAGMA page_size').get()!.page_size);
  return{shape,pairs,unknown,bytes};
}


export async function seedLive(home:string,store:Store,offlinePeers=338){
  const {register,managed,db}=await registrar(home,store);
  const pending=[12,13,2,9,1,1],offline:string[]=[],pollers:string[]=[],turns:string[]=[];
  store.transaction(()=>{
    for(let i=0;i<14;i++){
      const claude=register('claude'),codex=managed(),pair=store.pair(claude.id,codex.id);

      store.saveEndpoint({...store.endpoint(codex.id)!,roomCapability:undefined});
      for(let j=0;j<3;j++){
        const message=store.accept(pair,codex,'历史正文','history-'+j);
        store.transition(message.id,'contextObserved','已有回执');
      }
      if(i>=12)pollers.push(claude.id);
      if(i<pending.length){

        store.transition(store.accept(pair,codex,'暂存正文','held').id,'held','等待用户决定');
        for(let j=0;j<pending[i]!;j++)store.accept(pair,codex,'等待重新上线','pending-'+j);
        store.deactivate(claude.id);
        store.updatePeer(claude.id,{enabled:false,state:'offline'});
        offline.push(claude.id);
      }
    }
    for(let i=0;i<5;i++){
      const claude=register('claude'),codex=managed(false,path.join(home,'no-host')),agy=store.placeholder('agy',home);
      store.updatePeer(agy.id,{enabled:false,state:'offline',sessionId:'agy-'+i});
      store.rooms.create([claude.id,codex.id,agy.id]);
      if(i<4)pollers.push(claude.id);
      if(i<2)turns.push(codex.id);
    }
    for(let i=0;i<5;i++)managed();
    for(let i=0;i<34;i++)saveManagedRuntime(home,{id:randomUUID(),kind:'owned',owner:managedMarker(home),
      state:'failed',nativeExited:true,endpoint:'unix://retired-'+i,createdAt:Date.now()-86400000});

    const count=offlinePeers-offline.length-5,extra=12;
    for(let i=0;i<count;i++){
      const peer=store.placeholder(i%2?'codex':'claude',home);
      store.updatePeer(peer.id,{owner:'user',sessionId:'past-'+i,state:'offline'});
      for(let j=0;j<(i<extra?3:2);j++)store.saveEndpoint({peerId:peer.id,epoch:'past-'+j,address:'unix://past-'+i,
        mode:peer.host==='codex'?'app-server':'claude-inbox',pid:null,procStart:null,active:false,seenAt:Date.now()-86400000});
    }
  });
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const runtimes=managedRuntimes(home);
  seedLaunchProfiles(home,'live');
  const busy=turns.map(id=>{
    const threadId=store.peer(id).sessionId!,runtime=runtimeFor(home,{peerId:id},runtimes)!.value;
    recordManagedSessionLaunch(home,threadId,home,runtime);
    return{id,threadId,turnId:'turn-'+threadId,runtime};
  });
  const profiles=profileState(home);
  const shape={peers:store.peers().length,endpoints:store.endpoints().length,pairs:store.pairs().length,
    rooms:store.rooms.list().filter(room=>room.kind==='room').length,messages:store.messages().length,
    runtimes:runtimes.length,exited:runtimes.filter(row=>row.value.nativeExited).length,
    profiles:profiles.profiles.length,observations:profiles.observations?.length};
  const offlineDelta=offlinePeers-338;
  assert.deepEqual(shape,{peers:375+offlineDelta,endpoints:709+2*offlineDelta,pairs:14,rooms:5,messages:86,runtimes:58,exited:34,profiles:68,observations:605});
  const checkQueue=()=>{
    assert.equal(store.pairs().length,shape.pairs);
    assert.deepEqual(offline.map(id=>store.pendingCount(id)),pending);
    assert.equal(store.pendingRecipients().length,offline.length);
    assert.equal(store.messages().filter(row=>row.state==='held').length,offline.length);
  };
  return{shape:{...shape,profileBytes:statSync(launchProfilesFile(home)).size,pending},pollers,busy,checkQueue};
}
