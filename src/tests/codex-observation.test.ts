import assert from 'node:assert/strict';
import path from 'node:path';
import {test} from 'node:test';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {CodexAdapter} from '../hosts/codex/adapter.js';
import {RpcClient} from '../ipc/rpc.js';
import {Store} from '../storage/store.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';

type Turn={id:string;status:'inProgress'|'completed'|'interrupted'|'failed';startedAt:number;completedAt?:number};

for(const [name,frames] of modelTraces<{paused:boolean;claims:number}>('codexObservation'))
test('Codex 轮次补证与消息领取：'+name,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Math.floor(Date.now()/1000)*1000});
  const tmp=temporaryDirectory(),home=tmp.directory,db=path.join(home,'test.db');
  const config={...DEFAULT_CONFIG,implicit:'never' as const,codexHome:home,claudeHome:home};
  const threadId='root',address='unix://'+path.join(home,'native.sock'),turns:Turn[]=[];
  const native={pid:4101,procStart:'native'},initial=frames[1]?.event;
  const settle=()=>new Promise<void>(resolve=>setImmediate(resolve));
  const thread=()=>({id:threadId,cwd:home,status:{type:turns.at(-1)?.status==='inProgress'?'active':'idle'}});
  let intercept:{mode:string;hold:(reply:()=>void)=>void}|undefined;
  let pending:{done:Promise<void>;release?:()=>void}|undefined;
  let unsubscribe:{reply?:()=>void;done:Promise<string>}|undefined;
  function connect(adapter:CodexAdapter){
    const rpc=new RpcClient(({method,id,params})=>{
      if(method==='thread/turns/list'){
        const mode=intercept?.mode;
        const listed=mode==='oldest'?turns.slice(0,1):mode==='lag'?turns.slice(0,-1):
          mode==='unproven'?turns.slice(1):turns.slice();
        const rows=listed.reverse().slice(0,params.limit);

        if(mode==='split')rows[0]={...rows[0]!,status:rows[0]!.status==='inProgress'?'completed':'inProgress'};
        const data=initial==='noBoundary'?rows.map(({id,status})=>({id,status})):rows;
        const reply=()=>rpc.receive({id,result:{data}});
        if(intercept)intercept.hold(reply);else queueMicrotask(reply);
        return;
      }
      assert.ok(method==='thread/read'||method==='thread/resume'||method==='thread/unsubscribe',method);
      const result=method==='thread/unsubscribe'?{}:{thread:thread()};
      if(method==='thread/unsubscribe'&&unsubscribe)unsubscribe.reply=()=>rpc.receive({id,result});
      else queueMicrotask(()=>rpc.receive({id,result}));
    },()=>{},address);
    adapter['installPool'](address,rpc);
    return rpc;
  }
  function open(){
    const store=new Store(db),adapter=new CodexAdapter(config,home);
    const broker=new Broker(store,config,{codex:adapter,claude:new FakeAdapter()} as unknown as Adapters,home);

    const observe=broker['observeActiveCodex'].bind(broker);
    broker['observeActiveCodex']=async()=>{};
    t.mock.method(broker,'pump',async()=>{});
    t.mock.method(broker,'reconcile',async()=>true);
    return{store,adapter,broker,observe,rpc:connect(adapter)};
  }
  let active=open(),messageId:string|undefined;
  async function close(){await active.broker.stop();active.store.close();}
  t.after(async()=>{
    try{pending?.release?.();unsubscribe?.reply?.();await pending?.done;await unsubscribe?.done;}
    finally{await close();await tmp.cleanup();}
  });
  const x=active.store.register(registration('codex',threadId,{cwd:home,
    endpoint:{mode:'app-server',address,epoch:address,pid:null,procStart:null}}));
  const c=active.store.register(registration('claude','c',{cwd:home})),pair=active.store.pair(c.id,x.id);
  const peer=()=>active.store.peer(x.id),endpoint=()=>active.store.endpoint(x.id)!;
  const subscription=()=>active.adapter.deliveryTurnSubscription(peer(),endpoint());

  const attached=()=>active.adapter.hasSubscription(peer(),endpoint());
  const status=(type:string)=>active.rpc.receive({method:'thread/status/changed',params:{threadId,status:{type}}});
  function start(notify=attached()){
    t.mock.timers.tick(1000);
    const turn:Turn={id:'T'+(turns.length+1),status:'inProgress',startedAt:Date.now()/1000};
    turns.push(turn);
    if(notify)active.rpc.receive({method:'turn/started',params:{threadId,turn}});
    else status('active');
  }
  function finish(status:Exclude<Turn['status'],'inProgress'>,notify=attached()){
    const turn={...turns.at(-1)!,status,completedAt:Date.now()/1000};
    turns[turns.length-1]=turn;
    if(notify)active.rpc.receive({method:'turn/completed',params:{threadId,turn}});
  }
  async function registerPid(){
    await active.broker.dispatch('mcp.register',registration('codex',threadId,{cwd:home,endpoint:{
      mode:'embedded',processKind:'app-server',address:'',epoch:'embedded:'+threadId,configHome:home,...native}}));
    assert.deepEqual(endpoint().native,native);
  }
  async function learnPid(){
    assert.equal(endpoint().native,undefined);
    if(pending)assert.ok(pending.release);
    if(turns.at(-1)?.status!=='inProgress')return registerPid();
    assert.ok(attached());
    const {rpc,broker,adapter}=active,turnId=turns.at(-1)!.id;
    const prior=adapter['eventSender'](address,threadId);
    const item={type:'mcpToolCall',id:'call-1',server:'nxbridge',tool:'receive_messages'};
    assert.ok(prior);
    rpc.receive({method:'item/started',params:{threadId,turnId,item:{...item,status:'inProgress'}}});
    assert.equal(broker.health.get(address,threadId)?.state,'waitingTool');
    await registerPid();

    adapter.emit('interrupted',threadId,address,turnId,prior);
    assert.equal(peer().state,'busy');
    rpc.receive({method:'item/completed',params:{threadId,turnId,item:{...item,status:'completed',result:{content:[]}}}});
    assert.equal(broker.health.get(address,threadId)?.state,'running');
  }
  async function reconnect(){
    const {rpc,adapter,store,broker}=active,prior=endpoint();

    if(pending){assert.ok(pending.release);pending.release();pending.release=undefined;}
    rpc.disconnected();
    assert.equal(store.endpoint(x.id),undefined);
    active.rpc=connect(adapter);
    active.rpc.receive({method:'thread/started',params:{thread:thread()}});
    await settle();
    if(prior.native)await registerPid();
    assert.equal(endpoint().epoch,prior.epoch);
    assert.notEqual(endpoint().deliveryRevision,prior.deliveryRevision);
    assert.equal(attached(),false);

    rpc.receive({method:'turn/started',params:{threadId,turn:{id:'old',status:'inProgress'}}});
    adapter.emit('interrupted',threadId,address,turns.at(-1)!.id,prior);
    assert.notEqual(broker.health.get(address,threadId)?.turnId,'old');
  }
  async function prompt(turn:Turn){
    assert.deepEqual(endpoint().native,native);
    await active.broker.dispatch('hook',{hook_event_name:'UserPromptSubmit',session_id:threadId,
      context_key:native.pid+':'+native.procStart+':'+threadId,turn_id:turn.id,prompt:'继续',
      nxbridge_rule_output_started_at:turn.startedAt*1000});
  }
  for(const {event,state} of frames){
    const {broker,store,adapter}=active;
    switch(event){
      case 'init':
        if(initial!=='neverAttached'){await adapter.attach(peer(),endpoint());assert.ok(subscription());}
        if(initial==='healthOnly'||initial==='noBoundary'||initial==='neverAttached'){

          const at=Date.now()/1000;
          turns.push({id:'T1',status:'completed',startedAt:at,completedAt:at});
        }else{start();finish('completed');}
        status('idle');break;
      case 'healthOnly':
        assert.equal(broker.health.read(address,{...thread(),turns:[...turns]})?.turnId,'T1');break;
      case 'noBoundary':
        assert.equal(broker.health.get(address,threadId),undefined);
        if(frames.some(frame=>frame.event==='unsubscribed'))
          unsubscribe={done:adapter.releaseIdle(peer(),endpoint(),()=>true)};
        break;
      case 'neverAttached':
        assert.equal(attached(),false);assert.equal(broker.health.get(address,threadId),undefined);break;
      case 'unsubscribed':

        assert.ok(unsubscribe?.reply);unsubscribe.reply();start(false);
        assert.equal(await unsubscribe.done,'released');
        unsubscribe=undefined;assert.equal(subscription(),undefined);break;
      case 'release':
        assert.equal(await adapter.releaseIdle(peer(),endpoint(),()=>true),'released');
        assert.equal(subscription(),undefined);break;
      case 'busy':
        assert.equal(subscription(),undefined);assert.equal(attached(),false);
        if(turns.at(-1)?.status!=='inProgress')start();
        break;
      case 'queue':messageId=store.accept(pair,c,'待投递消息','来信').id;break;
      case 'promote':{
        Object.assign(broker.adapters,{agy:new AgyAdapter(home,{},async()=>{throw new Error('回放不启动宿主。');})});
        broker.installRoomSupport();
        const before=store.cooperationFor(x.id)!;
        store.rooms.adoptPair(pair.id,store.rooms.room(pair.id)!.revision);
        assert.equal(store.cooperationFor(x.id)?.membershipId,before.membershipId);
        assert.equal(store.cooperationFor(x.id)?.kind,'room');
        break;
      }
      case 'attach':await adapter.attach(peer(),endpoint());assert.ok(subscription());break;
      case 'lag':
      case 'oldest':
      case 'unproven':
      case 'split':
      case 'read':{

        if(event!=='read')assert.equal(broker['codexInput'].status(peer())?.kind,'observation');
        const reached=new Promise<()=>void>(hold=>{intercept={mode:event,hold};});
        const done=active.observe(peer(),true);
        pending={done,release:await Promise.race([reached,done.then(()=>undefined)])};
        if(event!=='read')assert.ok(pending.release);
        intercept=undefined;break;
      }
      case 'learnPid':await learnPid();break;
      case 'reconnect':await reconnect();break;
      case 'prompt':await prompt(turns.at(-1)!);break;
      case 'oldPrompt':await prompt(turns.at(-2)!);break;
      case 'started':
      case 'next':{
        if(pending)assert.ok(pending.release);
        if(initial==='started')assert.ok(attached());
        else if(!attached())await adapter.attach(peer(),endpoint());
        const current=subscription();assert.ok(current);start();
        assert.equal(broker.health.get(address,threadId)?.turnId,turns.at(-1)!.id);
        assert.equal(broker.health.deliveryTurn(address,threadId,current)?.kind,'working');break;
      }
      case 'result':
        assert.ok(pending);pending.release?.();await pending.done;
        if(turns.at(-1)?.status==='inProgress'&&(turns.length===2||initial==='neverAttached')){
          assert.ok(pending.release);
          const current=subscription();assert.ok(current);
          assert.equal(broker.health.deliveryTurn(address,threadId,current),undefined);
          if(initial==='neverAttached'||initial==='noBoundary'){
            assert.equal(broker.health.get(address,threadId)?.turnId,turns.at(-1)!.id);
            assert.equal(broker['codexInput'].observing(peer(),endpoint()),true);
          }
        }
        pending=undefined;break;
      case 'interrupt':finish('interrupted');break;
      case 'lostInterrupt':
        assert.ok(attached());
        assert.equal(broker.health.get(address,threadId)?.turnId,turns.at(-1)!.id);
        finish('interrupted',false);
        if(store.cooperationFor(x.id)?.kind==='room'){

          assert.deepEqual(broker['roomServices']!.runtime.wakeOriginalIds(peer()),[]);
          await adapter.observeActive(peer(),endpoint());
          assert.equal(peer().state,'ready');
          assert.equal(broker['codexInput'].observing(peer(),endpoint()),true);
        }
        break;
      case 'complete':finish('completed');break;
      case 'fail':finish('failed');break;
      case 'idle':status('idle');break;
      case 'lateInterrupt':
        assert.ok(subscription());
        active.rpc.receive({method:'turn/completed',params:{threadId,turn:turns[1]}});break;
      case 'restart':await close();active=open();break;
      case 'resume':await broker.dispatch('resume',{pair_id:pair.id});break;
      case 'deliver':
        assert.ok(messageId);
        if(store.cooperationFor(x.id)?.kind==='room'){
          if(broker['roomServices']!.runtime.wakeOriginalIds(peer()).includes(messageId))
            store.rooms.claim(store.rooms.deliveryFor(messageId,x.id)!,endpoint().epoch,0);
        }else if(broker['codexWakeAllowed'](peer(),endpoint(),pair.id))store.claimPair(messageId,0,endpoint());
        break;
      default:assert.fail('未知轨迹事件 '+event);
    }
    await settle();
    const member=peer(),message=messageId?active.store.rooms.deliveryFor(messageId,x.id):undefined;
    if(messageId)assert.ok(message);
    if(event==='busy'){

      assert.equal(member.state,'busy');
      assert.notEqual(active.broker.health.get(address,threadId)?.turnId,turns.at(-1)!.id);
    }
    if(event==='idle'&&!state.paused)assert.equal(member.state,'ready');
    assert.deepEqual({paused:member.state==='paused',claims:message?.attempts??0},state,event);
    assert.equal(member.pauseReason==='interrupted',state.paused,event);
    if(message){
      assert.equal(message.state,state.claims?'sending':'accepted',event);
      assert.equal(message.evidence,null,event);
    }
  }
});
