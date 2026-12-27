import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {roomNoticeScope} from '../broker/health/contracts.js';
import {codexForegroundEndKey,type CodexForegroundEnd} from '../broker/recovery/session-hosting.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {CodexAdapter} from '../hosts/codex/adapter.js';
import {saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import {RpcClient,type RpcMessage} from '../ipc/rpc.js';
import {directMemberScope} from '../shared/codex-delivery-scope.js';
import {Store} from '../storage/store.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';

interface Frame {read:boolean;unsubscribe:boolean;fenced:boolean;closed:boolean}

function fixture(t:TestContext){
  t.mock.timers.enable({apis:['Date'],now:10_000_000});
  const {directory:home,cleanup}=temporaryDirectory(),store=new Store(':memory:');
  const config={...DEFAULT_CONFIG,codexHome:home,claudeHome:home};
  const codex=new CodexAdapter(config,home);
  const broker=new Broker(store,config,{codex,claude:new FakeAdapter()} as unknown as Adapters,home);

  t.mock.method(broker,'pump',async()=>{});
  const sockets:RpcClient[]=[];
  const registrations:(()=>void)[]=[];
  function holdRegistration(){
    let complete!:()=>void;
    const pending=new Promise<void>(resolve=>{complete=resolve;});
    registrations.push(complete);
    return {pending,complete};
  }
  t.after(async()=>{

    for(const complete of registrations)complete();
    for(const socket of sockets)socket.close();
    await broker.stop();store.close();await cleanup();
  });
  const x=store.register(registration('codex','root',{state:'ready',cwd:home,endpoint:{
    mode:'app-server',address:'unix://subscription',epoch:'first',pid:null,procStart:null,configHome:home,
  }}));
  const sender=store.register(registration('claude','sender',{cwd:home,state:'ready',endpoint:{
    mode:'claude-inbox',address:'inbox',epoch:'sender',pid:null,procStart:null,
  }}));
  const other=store.placeholder('agy',home,'旁听成员');
  const endpoint=store.endpoint(x.id)!,{address}=endpoint,session=x.sessionId!,key=address+'|'+session;
  saveManagedRuntime(home,{id:randomUUID(),owner:managedMarker(home),kind:'owned',state:'ready',
    endpoint:address,createdAt:Date.now(),threadUnloadDelaySecs:0});


  const sent:string[]=[];
  let started:()=>void,reading:{rpc:RpcClient;id:RpcMessage['id']}|undefined,check:Promise<void>|undefined;
  function connect(){
    const rpc=new RpcClient(request=>{
      const {id,method,params}=request;
      if(method==='thread/loaded/list'){rpc.receive({id,result:{data:[]}});return;}
      sent.push((codex['clients'].get(address)===rpc?'':'旧连接 ')+method+' '+params?.threadId);
      if(method==='thread/read'&&!reading){reading={rpc,id};started();return;}
      rpc.receive({id,result:{}});
    },()=>{});
    sockets.push(rpc);
    codex['clients'].set(address,rpc);
    codex['attached'].add(key);
    codex['subscriptionOwners'].set(key,{peer:x,endpoint,rpc});
  }
  connect();
  codex.connect=async target=>{
    assert.equal(target,address);
    return codex['clients'].get(address)!;
  };
  async function begin(event:string){
    const issued=new Promise<void>(resolve=>{started=resolve;});

    check=broker['releaseIdleCodexSubscriptions'](event==='poll'?undefined:address,event==='exit'?session:undefined);
    await Promise.race([issued,check]);
  }
  async function finish(event:string){
    assert.ok(reading);
    const {rpc,id}=reading;
    reading=undefined;
    const status=event==='waiting'?{type:'active',activeFlags:['waitingForApproval']}:
      {type:event==='busy'?'active':event==='unloaded'?'notLoaded':'idle'};
    if(event==='missing'||event==='unverified')rpc.receive({id,error:{code:-32600,
      message:event==='missing'?'thread not loaded: '+session:'会话状态暂时无法确认'}});
    else rpc.receive({id,result:{thread:{id:session,status}}});
    await check;
  }
  function verify(state:Frame,where:string){
    const expected=[];
    if(state.read)expected.push('thread/read '+session);
    if(state.unsubscribe)expected.push('thread/unsubscribe '+session);
    assert.deepEqual(sent.splice(0),expected,where);
    const gate=store.setting<CodexForegroundEnd>(codexForegroundEndKey(address,session)),route=store.endpoint(x.id);
    assert.equal(!!gate,state.fenced,where);
    if(gate)assert.equal(gate.epoch,route?.epoch,where);
    assert.equal(!route,state.closed,where);
    assert.equal(store.peer(x.id).state==='offline',state.closed,where);
  }
  return{broker,codex,store,x,sender,other,endpoint,begin,finish,verify,connect,holdRegistration,
    replaceOwner(){codex['subscriptionOwners'].set(key,{...codex['subscriptionOwners'].get(key)!});},
    detach(){codex['attached'].delete(key);codex['subscriptionOwners'].delete(key);}};
}

test('巡检中选择器退出立即阻止唤醒，原读取没有在审批中退订的权限',async t=>{
  const {broker,store,x,sender,other,endpoint,begin,finish,verify}=fixture(t);
  store.rooms.create([sender.id,x.id,other.id]);
  await begin('poll');
  const exit=broker['releaseIdleCodexSubscriptions'](endpoint.address);
  verify({read:true,unsubscribe:false,fenced:true,closed:false},'合并检查');
  await finish('waiting');await exit;
  verify({read:false,unsubscribe:false,fenced:true,closed:false},'原巡检保留订阅');
  await begin('poll');await finish('waiting');
  verify({read:true,unsubscribe:true,fenced:true,closed:false},'退出检查释放订阅');
});

test('同一连接重新订阅后，旧的未加载回执不能撤销新的观察资格',async t=>{
  const {store,x,sender,other,begin,finish,verify,replaceOwner}=fixture(t);
  store.rooms.create([sender.id,x.id,other.id]);
  await begin('poll');replaceOwner();await finish('missing');
  verify({read:true,unsubscribe:false,fenced:false,closed:false},'旧读取作废');
  await begin('poll');await finish('idle');
  verify({read:true,unsubscribe:true,fenced:false,closed:false},'新订阅仍在');
});

test('前台启动在首次异步等待前撤销退出门禁，登记结束后旧读取仍然失效',async t=>{
  const {broker,store,x,sender,other,endpoint,begin,finish,verify,holdRegistration}=fixture(t);
  store.rooms.create([sender.id,x.id,other.id]);
  await begin('exit');
  verify({read:true,unsubscribe:false,fenced:true,closed:false},'旧窗口退出待核验');
  const checks=broker['codexSubscriptionChecks'],reopening=checks.reopening.bind(checks);

  const {pending,complete}=holdRegistration();
  checks.reopening=(address,id)=>reopening(address,id,()=>pending);
  const started=broker.dispatch('codex.foreground.started',{endpoint:endpoint.address,session_id:x.sessionId,
    foreground:{pid:2147483647,procStart:'1'}});
  verify({read:false,unsubscribe:false,fenced:false,closed:false},'启动同步撤销门禁');
  let ended=false;
  const exit=broker['releaseIdleCodexSubscriptions'](endpoint.address,x.sessionId!).then(()=>{ended=true;});
  verify({read:false,unsubscribe:false,fenced:false,closed:false},'旧窗口退出不能封住正在登记的新窗口');
  complete();
  await started;
  assert.equal(ended,false,'旧退出仍须等待读取结束');
  await finish('missing');
  await exit;
  verify({read:false,unsubscribe:false,fenced:false,closed:false},'启动前的读取作废');
});

for(const [name,frames] of modelTraces<Frame>('roomCodexSubscriptions'))
test('用户房间 Codex 订阅逐帧对照 Quint '+name,async t=>{
  const {broker,codex,store,x,sender,other,endpoint,begin,finish,verify,connect,detach,holdRegistration}=fixture(t);
  const ledger=store.rooms,direct='codexDirect:'+x.id;
  const registrations:(()=>Promise<unknown>)[]=[];
  let room=frames[1]?.event==='pair'?'':ledger.create([sender.id,x.id,other.id]).id;
  let serial=0,active='',settle:(()=>void)|undefined;
  const send=(to=x.id,replyRequired=false,from=sender.id,inReplyTo?:string)=>ledger.accept({
    roomId:room,expectedRevision:ledger.room(room)!.revision,senderId:from,body:'任务 '+(++serial),
    callId:String(serial),inReplyTo,addressees:[{peerId:to,replyRequired}],
  }).message.id;
  const copy=(id:string)=>ledger.deliveryFor(id,x.id)!;
  for(const [index,{event,state}] of frames.entries()){
    const where=name+' 第 '+index+' 帧 '+event;
    switch(event){
      case 'init':break;
      case 'poll':case 'selector':case 'exit':await begin(event);break;
      case 'busy':case 'waiting':case 'idle':case 'unloaded':case 'unverified':case 'missing':await finish(event);break;
      case 'nativeReady':case 'nativeWaiting':case 'nativeBusy':{

        codex['discoverThread']=async()=>{};
        broker['observeActiveCodex']=async()=>{};
        const status=event==='nativeWaiting'?{type:'active',activeFlags:['waitingForApproval']}:
          {type:event==='nativeBusy'?'active':'idle'};
        codex['notify'](endpoint.address,{method:'thread/status/changed',params:{threadId:x.sessionId,status}},undefined,endpoint);
        assert.equal(store.peer(x.id).state,event==='nativeWaiting'?'needsHuman':event==='nativeBusy'?'busy':'ready',where);
        break;
      }
      case 'opening':{

        const {pending,complete}=holdRegistration();
        t.mock.method(codex,'resumeForeground',()=>pending,{times:1});
        const work=broker.dispatch('codex.foreground.prepare',{endpoint:endpoint.address,
          session_id:x.sessionId,cwd:x.cwd,home:broker.home});
        registrations.push(()=>{complete();return work;});
        break;
      }
      case 'registered':{
        const complete=registrations.shift();
        assert.ok(complete,where);await complete();break;
      }
      case 'detached':detach();break;
      case 'pair':room=store.pair(sender.id,x.id).id;break;
      case 'promote':ledger.join(room,other.id);break;
      case 'accepted':{
        const pair=store.pairFor(x.id);
        active=pair?store.accept(pair,sender,'配对原件','original').id:send();
        settle=()=>assert.ok(ledger.transition(copy(active),'contextObserved'));
        break;
      }
      case 'sending':assert.ok(ledger.claim(copy(active),endpoint.epoch),where);break;
      case 'runtimeQueued':case 'held':assert.ok(ledger.transition(copy(active),event),where);break;
      case 'unknown':{
        const original=copy(send());
        assert.ok(ledger.claim(original,endpoint.epoch),where);
        assert.ok(ledger.transition(original,'unknown'),where);break;
      }
      case 'other':send(other.id,false,x.id);break;
      case 'passive':send(other.id);break;
      case 'lastMs':t.mock.timers.tick(1_799_999);break;
      case 'halfHour':t.mock.timers.tick(1);break;
      case 'paused':case 'enabled':ledger.setPaused(room,event==='paused');break;
      case 'disabled':store.updatePeer(x.id,{enabled:false});break;
      case 'rejoin':ledger.leave(room,x.id);ledger.join(room,x.id);break;
      case 'duty':{
        const id=send(x.id,true);
        assert.ok(ledger.transition(copy(id),'contextObserved'),where);
        settle=()=>send(sender.id,false,x.id,id);
        break;
      }
      case 'answer':{
        const messageId=send();
        assert.ok(ledger.transition(copy(messageId),'contextObserved'),where);
        store.saveQuestion({id:'question',pairId:room,from:sender.id,to:x.id,format:'claude',actorKey:'question',
          status:'pending',createdAt:Date.now(),expiresAt:Date.now()+60000,messageId,items:[],original:[]});
        settle=()=>store.saveQuestion({...store.question('question'),status:'answered'});
        break;
      }
      case 'wake':case 'passiveNotice':{
        const wake=event==='wake',scope=roomNoticeScope(room,ledger.membership(room,x.id)!.id,x,endpoint.epoch);
        assert.ok(broker.deliveryHealth.enqueue(room,x.id,{id:event,message:'投递提醒',state:'pending',scope,
          kind:wake?'room:delivery_terminal':'room:question_result',subjectId:sender.id,tier:wake?4:3,wake,consumesNoticeCredit:false}),where);
        settle=()=>broker.deliveryHealth.cancel(room,x.id,event);
        break;
      }
      case 'inject':case 'continuation':case 'staleRoute':{

        const id=send(),original=copy(id),epoch=endpoint.epoch;
        assert.ok(ledger.claim(original,epoch),where);
        assert.ok(ledger.transition(original,event==='inject'?'unknown':'contextObserved'),where);
        const scope=JSON.stringify([directMemberScope(store.cooperationFor(x.id)!),JSON.stringify([x.sessionId,epoch])]);
        const source={id,expected:{attempts:1,epoch}};
        store.setSetting(direct,{scope,attempts:event==='inject'?[{...source,callId:id}]:[],
          ...(event==='inject'?{}:{continuation:{anchor:id,attempts:1,at:Date.now(),uncertain:true,sources:[source]}})});
        settle=()=>store.setSetting(direct,null);
        break;
      }
      case 'settle':assert.ok(settle,where);settle();settle=undefined;break;
      case 'reconnect':connect();break;
      case 'open':await broker.dispatch('codex.foreground.prepare',{endpoint:endpoint.address,
        session_id:x.sessionId,cwd:x.cwd,home:broker.home});break;
      case 'switch':store.updatePeer(x.id,{sessionId:'new-session'});break;
      case 'move':store.saveEndpoint({...endpoint,address:'unix://next'});break;
      case 'snapshot':case 'rebind':
        store.deactivate(x.id);store.saveEndpoint({...endpoint,epoch:'next'});break;
      default:assert.fail(where);
    }
    verify(state,where);
  }
});
