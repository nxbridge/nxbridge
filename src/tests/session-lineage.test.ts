import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { Store } from '../storage/store.js';
import { Questions } from '../integration/mcp/questions.js';
import { claudeRecoveryBoundary, registrationWindow } from '../integration/hooks/session-bindings.js';
import { hook } from '../integration/hooks/hook-control.js';
import { mod, type ModExecution } from '../integration/mod/mod-control.js';
import { claudeRegistration } from '../hosts/claude/identity.js';
import { atomicJson } from '../shared/files.js';
import { PACKAGE_ROOT } from '../shared/package-location.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {MOD_REVISION} from '../mod-revision.js';
import {VERSION} from '../version.js';
import {type Actor,type Host,type RegisterInput} from '../types.js';
import { fixture } from './support/broker-fixture.js';
import { registration } from './support/registration.js';
import { temporaryDirectory } from './support/temporary.js';

function window(host:Host,sessionId:string,pid:number,extra:Partial<RegisterInput>={}):RegisterInput{
  return registration(host,sessionId,{endpoint:{mode:host==='claude'?'claude-inbox':'embedded',address:host==='claude'?'inbox-'+pid:'',epoch:host+':'+pid+':'+sessionId,pid,procStart:'generation-'+pid,configHome:path.resolve('/isolated',host)},...extra});
}
function actor(store:Store,peerId:string,callId='call'):Actor{
  const peer=store.peer(peerId),binding=store.bindings.current(peerId)!;
  return{host:peer.host,sessionId:peer.sessionId!,callId,binding:{key:binding.key,epoch:binding.epoch}};
}

function publishClaudeSession(configHome:string,pid:number,procStart:string,sessionId:string){
  const directory=path.join(configHome,'sessions'),record={sessionId,cwd:configHome,pid,procStart};
  mkdirSync(directory,{recursive:true});atomicJson(path.join(directory,pid+'.json'),record);
  return record;
}

test('会话索引只缩小候选，不能用与成员记录不符的身份接续会话',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const unrelated=store.register(registration('codex','original')),wanted=store.register(registration('codex','wanted'));
  (store as any).db.prepare('UPDATE peers SET session_id=? WHERE id=?').run('wanted',unrelated.id);
  assert.equal(store.find('codex','wanted')?.id,wanted.id);
  assert.equal(store.find('codex','original')?.id,unrelated.id,'旧记录错列也不能漏掉实际会话');
  assert.equal(store.register(registration('codex','wanted')).id,wanted.id);
  assert.equal(store.getPeer(unrelated.id)?.sessionId,'original');
});

test('会话迁移保留旧配对、成员、消息及调用幂等，重复打开不再迁移',t=>{
  const temp=temporaryDirectory(),file=path.join(temp.directory,'legacy.db'),{DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db=new DatabaseSync(file),c={...registration('claude','c'),id:'member-c',owner:'user',state:'ready',updatedAt:1},x={...c,id:'member-x',host:'codex',sessionId:'x'};
  db.exec(`CREATE TABLE peers(id TEXT PRIMARY KEY,host TEXT NOT NULL,session_id TEXT,data TEXT NOT NULL,UNIQUE(host,session_id));
    CREATE TABLE pairs(id TEXT PRIMARY KEY,claude TEXT REFERENCES peers(id),codex TEXT REFERENCES peers(id),paused INTEGER DEFAULT 0,archived INTEGER DEFAULT 0,created_at INTEGER);
    CREATE UNIQUE INDEX one_current_pair ON pairs(archived) WHERE archived=0; PRAGMA user_version=4`);
  for(const p of [c,x])db.prepare('INSERT INTO peers VALUES(?,?,?,?)').run(p.id,p.host,p.sessionId,JSON.stringify(p));
  db.exec("INSERT INTO pairs VALUES('pair-old','member-c','member-x',0,0,42)");db.close();
  let store=Store.openBroker(file);const pair=store.currentPair()!,before=store.peers(),message=store.accept(pair,store.peer(c.id),'迁移后仍可回复','original');
  const c2=store.register(window('claude','c2',20)),x2=store.register(window('codex','x2',21));store.pair(c2.id,x2.id);store.close();
  store=new Store(file);t.after(async()=>{store.close();await temp.cleanup();});
  assert.equal(store.pairFor(c.id)?.id,'pair-old');assert.deepEqual(store.peers().slice(0,2),before);
  assert.equal(store.message(message.id).body,'迁移后仍可回复');assert.equal(store.accept(pair,store.peer(c.id),'迁移后仍可回复','original').id,message.id);
  assert.equal(store.pairs().length,2);assert.throws(()=>store.currentPair(),{code:'pair_selector_required'});
});

for(const action of ['ABORT','ROLLBACK'])test('失败迁移整笔回滚，解除故障后可重新迁移：'+action,t=>{
  const temp=temporaryDirectory(),file=path.join(temp.directory,'rollback.db'),{DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  let db=new DatabaseSync(file);
  db.exec(`CREATE TABLE peers(id TEXT PRIMARY KEY,host TEXT,session_id TEXT,data TEXT,UNIQUE(host,session_id));
    CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT,updated_at INTEGER DEFAULT 0);
    INSERT INTO settings VALUES('keep','42',0);
    CREATE TRIGGER fail_migration BEFORE UPDATE ON settings BEGIN SELECT RAISE(${action},'fixture failure'); END;
    PRAGMA user_version=4`);db.close();
  assert.throws(()=>Store.openBroker(file),/fixture failure/);
  db=new DatabaseSync(file);assert.equal(db.prepare('PRAGMA user_version').get()?.user_version,4);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='window_bindings'").get(),undefined);
  assert.match(String(db.prepare("SELECT sql FROM sqlite_master WHERE name='peers'").get()?.sql),/UNIQUE/);
  db.exec('DROP TRIGGER fail_migration');db.close();
  const store=Store.openBroker(file);t.after(async()=>{store.close();await temp.cleanup();});assert.equal(store.setting('keep'),42);
});

test('两端清空、分支、切回旧会话均保留窗口成员与搭档，旧调用失效',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const c=store.register(window('claude','c',10)),x=store.register(window('codex','x',11)),pair=store.pair(c.id,x.id);
  const old=actor(store,c.id);
  for(const [id,reason] of [['new','reset'],['branch','fork'],['c','switch']] as const){
    assert.equal(store.register(window('claude',id,10,{contextStart:true,contextReason:reason})).id,c.id);
    assert.equal(store.pairFor(c.id)?.id,pair.id);
  }
  assert.equal(store.bindings.lineage(c.id).length,4);assert.throws(()=>store.resolve(old),{code:'stale_context'});
  assert.equal(store.contextNotices(x.id).length,3);assert.equal(new Set(store.contextNotices(x.id).map(n=>n.epoch)).size,3);
  const epoch=store.bindings.current(c.id)!.epoch;store.register(window('claude','c',10));assert.equal(store.bindings.current(c.id)!.epoch,epoch);
  assert.throws(()=>store.register(window('claude','new',10)),{code:'stale_context'});
});

test('房间上下文通知跟随原双方资格，重新加入或收件窗口切换后不可见',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const c=store.register(window('claude','c',10)),x=store.register(window('codex','x',11));
  const other=store.register(window('codex','other',12)),room=store.rooms.create([c.id,x.id,other.id]);
  const change=(id:string)=>store.register(window('claude',id,10,{contextStart:true,contextReason:'reset'}));
  change('first');
  assert.equal(store.contextNotices(x.id).length,1);
  store.rooms.leave(room.id,c.id);store.rooms.join(room.id,c.id);
  assert.deepEqual(store.contextNotices(x.id),[]);
  change('second');
  assert.deepEqual(store.contextNotices(x.id).map(n=>n.sessionId),['second']);
  store.register(window('codex','changed',11,{contextStart:true,contextReason:'switch'}));
  assert.deepEqual(store.contextNotices(x.id),[]);
  assert.deepEqual(store.contextNotices(other.id).map(n=>n.sessionId),['second','changed']);
  store.rooms.leave(room.id,other.id);store.rooms.join(room.id,other.id);
  assert.deepEqual(store.contextNotices(other.id),[]);
});

test('新会话原因未知仍在原配对内，结束旧上下文不暂停配对',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const c=store.register(window('claude','c',10)),x=store.register(window('codex','x',11));store.pair(c.id,x.id);
  const old=actor(store,x.id);assert.equal(store.endContext(old),true);assert.equal(store.pairFor(x.id)?.paused,false);
  assert.equal(store.register(window('codex','new',11)).id,x.id);
  assert.equal(store.contextNotices(c.id)[0]?.reason,'unknown');assert.throws(()=>store.endContext(old),{code:'stale_context'});
  assert.equal(store.peer(x.id).sessionId,'new');
});

test('结束原因随旧窗口租约保存，普通 hook 先登记后继也保留原因且只消费一次',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const c=store.register(window('claude','c',10)),x=store.register(window('codex','x',11));store.pair(c.id,x.id);
  for(const reason of ['reset','switch'] as const){
    const old=actor(store,c.id);store.endContext(old,reason);

    store.register(window('claude',old.sessionId,10));
    const ending=store.bindings.current(c.id)!;
    assert.equal(ending.transitioning,true);
    assert.equal(store.endBoundContext(ending,'unknown',Date.now()),false);
    const next='after-'+reason;store.register(window('claude',next,10));
    assert.equal(store.bindings.lineage(c.id).at(-1)?.reason,reason);
    assert.equal(store.contextNotices(x.id).at(-1)?.reason,reason);
    assert.throws(()=>store.endContext(old,reason),{code:'stale_context'});
    store.register(window('claude','later-'+reason,10));assert.equal(store.bindings.lineage(c.id).at(-1)?.reason,'unknown');
  }
});

test('Claude 同会话明确恢复保留租约，旧结束和旧开始都不能改变新边界',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  let now=1000;t.mock.method(Date,'now',()=>now);
  const peer=store.register(window('claude','continued',10)),initial=store.bindings.current(peer.id)!;
  now=1110;
  assert.equal(store.endBoundContext(initial,'switch',1100),true);
  now=1120;
  store.register(window('claude','continued',10));
  assert.equal(store.bindings.current(peer.id)?.transitioning,true);
  assert.equal(store.bindings.current(peer.id)?.observedAt,1120);
  assert.equal(store.bindings.current(peer.id)?.lifecycleBoundaryAt,1100);
  assert.throws(()=>store.register(window('claude','continued',10,{contextStart:true,boundaryStartedAt:1090})),{code:'stale_context'});
  now=1140;
  store.register(window('claude','continued',10,{contextStart:true,boundaryStartedAt:1130}));
  const reopened=store.bindings.current(peer.id)!;
  assert.equal(reopened.transitioning,false);
  assert.equal(reopened.epoch,initial.epoch);
  assert.equal(reopened.lifecycleBoundaryAt,1130);

  now=1145;
  store.register(window('claude','continued',10,{contextStart:true,boundaryStartedAt:1120}));
  assert.equal(store.bindings.current(peer.id)?.lifecycleBoundaryAt,1130);
  assert.throws(()=>store.register(window('claude','continued',10,{contextStart:true,boundaryStartedAt:1090})),{code:'stale_context'});
  assert.doesNotThrow(()=>store.register(window('claude','continued',10,{boundaryStartedAt:1125})));
  assert.equal(store.endBoundContext(initial,'unknown',1115),false);
  assert.equal(store.bindings.current(peer.id)?.transitioning,false);
  now=1160;
  assert.equal(store.endBoundContext(reopened,'reset',1150),true);
});

test('原生启动入口交错与后台收养保留 Claude 当前回执和回复的租约',async t=>{
  const {store,broker,x}=fixture(t),configHome=path.join(broker.home,'claude-start-order'),sessionId='native-start-order',inbox='native-start-inbox';
  const pid=process.pid,procStart='claude-start-generation',record={sessionId,cwd:broker.home,procStart};
  const identity={pid,record,native:{pid,parentPid:process.ppid,name:'claude',startedAt:procStart}};
  const request:ModExecution['request']=async<T>(method:string,params:unknown)=>broker.dispatch(method,params) as Promise<T>;
  const execution:ModExecution={home:broker.home,configHome,identity,request};
  const registration=claudeRegistration(identity,inbox,false,{configHome});registration.replyContract=1;
  const base=Date.now();let now=base+150;t.mock.method(Date,'now',()=>now);
  const provisional=await request<{id:string;owner:string;binding:Actor['binding']}>('register',registration);
  assert.equal(provisional.owner,'user');
  const background=store.placeholder('claude',record.cwd);
  store.adopt(background.id,registration);
  const pair=store.pair(background.id,x.id),incoming=store.accept(pair,x,'收养时已经到达的来信','native-start-incoming');
  now=base+200;
  await hook('claude',{hook_event_name:'SessionStart',session_id:sessionId,source:'startup'},()=>{},
    {home:broker.home,startedAt:base+100,claude:{identity,address:inbox,configHome},call:request});
  const earlyMod={sessionId,inbox,contextStart:true,boundary_started_at:base+50};
  now=base+210;
  const started=await mod({operation:'observe',...earlyMod,message_id:incoming.id,state:'contextObserved'},execution) as {context:{binding:Actor['binding']};value:{recorded:boolean}};
  assert.equal(started.value.recorded,true);assert.deepEqual(started.context.binding,provisional.binding);
  assert.equal(store.peer(background.id).owner,'nxbridge');
  assert.equal(store.message(incoming.id).state,'contextObserved');
  const context={sessionId,inbox,binding:started.context.binding,contextStart:false};
  await mod({operation:'state',...context,state:'busy'},execution);
  assert.equal(store.peer(background.id).state,'busy');
  await mod({operation:'send',...context,callId:'native-start-reply',in_reply_to:incoming.id,message:'收养后正常回复'},execution);
  assert.equal(store.messageByCall(background.id,sessionId+':native-start-reply')?.inReplyTo,incoming.id);
  assert.equal(store.bindings.lineage(background.id).length,1);

  const stale={...context,contextStart:true,binding:{...context.binding,epoch:'old'}};
  await assert.rejects(mod({operation:'observe',...stale,message_id:incoming.id,state:'contextObserved'},execution),{code:'stale_context'});
  const before=store.bindings.current(background.id)!;
  now=base+300;assert.equal(store.endBoundContext(before,'switch',now),true);
  now=base+350;
  await assert.rejects(mod({operation:'state',...earlyMod,state:'ready'},execution),{code:'stale_context'});
  assert.equal(store.bindings.current(background.id)?.transitioning,true);
  await mod({operation:'state',...earlyMod,boundary_started_at:base+325,state:'ready'},execution);
  assert.equal(store.bindings.current(background.id)?.transitioning,false);
});

test('同一会话明确恢复后旧结束原因作废，不污染随后真正切换的上下文',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  for(const host of ['claude','codex'] as const){
    const peer=store.register(window(host,'continued',10));
    for(const reason of ['reset','switch'] as const){
      const before=actor(store,peer.id);store.endContext(before,reason);
      store.register(window(host,before.sessionId,10,{contextStart:true,contextReason:'unknown'}));
      assert.equal(store.bindings.current(peer.id)?.transitionReason,undefined);
      assert.equal(store.bindings.current(peer.id)?.epoch,before.binding!.epoch);
      store.endContext(actor(store,peer.id));store.register(window(host,'after-'+reason,10));
      assert.equal(store.bindings.lineage(peer.id).at(-1)?.reason,'unknown');
    }
  }
});

test('经典钩子新激活租约后仍接受同一次 Claude 恢复的较早 Mod 起点',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  let now=1000;t.mock.method(Date,'now',()=>now);
  const peer=store.register(window('claude','resumed',10)),previous=actor(store,peer.id).binding;
  now=1100;store.register(window('claude','other',10,{contextStart:true,boundaryStartedAt:1090}));
  now=1200;store.register(window('claude','resumed',10,{contextStart:true,boundaryStartedAt:1180}));
  const classic=store.bindings.current(peer.id)!;
  now=1230;store.register(window('claude','resumed',10,{contextStart:true,boundaryStartedAt:1190}));
  const mod=store.bindings.current(peer.id)!;
  assert.equal(mod.epoch,classic.epoch);
  assert.equal(mod.lifecycleBoundaryAt,1190);
  assert.throws(()=>store.register(window('claude','resumed',10,{contextStart:true,boundaryStartedAt:1099})),{code:'stale_context'});
  assert.equal(store.endBoundContext(mod,'switch',1189),false);
  assert.deepEqual(store.bindings.current(peer.id),mod);

  assert.throws(()=>store.register(window('claude','resumed',10,{contextStart:true,boundaryStartedAt:1220,expectedBinding:previous})),{code:'stale_context'});
  store.register(window('claude','resumed',10,{contextStart:true,boundaryStartedAt:1189}));
  assert.equal(store.bindings.current(peer.id)?.lifecycleBoundaryAt,1190);
});

for(const first of ['经典入口','Mod'])test('Claude 切回同名会话时双入口保留旧租约的结束边界：'+first,async t=>{
  const {store,broker,x}=fixture(t),configHome=path.join(broker.home,'rotate'),pid=process.pid,procStart='native-rotation',inbox='rotation-inbox';
  const processProof={pid,parentPid:process.ppid,name:'claude',startedAt:procStart};
  const publish=(sessionId:string)=>({pid,native:processProof,record:publishClaudeSession(configHome,pid,procStart,sessionId)});
  const request:ModExecution['request']=async<T>(method:string,params:unknown)=>broker.dispatch(method,params) as Promise<T>;
  const classic=(identity:ReturnType<typeof publish>,startedAt:number)=>hook('claude',{hook_event_name:'SessionStart',session_id:identity.record.sessionId,source:'resume'},()=>{},
    {home:broker.home,startedAt,claude:{identity,address:inbox,configHome},call:request});
  const modStart=(identity:ReturnType<typeof publish>,startedAt:number)=>mod({operation:'state',sessionId:identity.record.sessionId,inbox,contextStart:true,boundary_started_at:startedAt,state:'ready'},
    {home:broker.home,configHome,identity,request});
  const base=Date.now();let now=base+1000;t.mock.method(Date,'now',()=>now);
  const initial=publish('before'),peer=await request<{id:string}>('register',claudeRegistration(initial,inbox,false,{configHome})),old=actor(store,peer.id);
  store.pair(peer.id,x.id);
  now=base+1200;await classic(publish('between'),base+1170);
  const between=store.bindings.current(peer.id)!;

  now=base+1310;assert.equal(store.endBoundContext(between,'switch',base+1300),true);
  now=base+1350;const resumedIdentity=publish('before');
  now=base+1460;
  await assert.rejects(modStart(initial,base+1299),{code:'stale_context'});
  const order=first==='经典入口'?[()=>classic(resumedIdentity,base+1450),()=>modStart(resumedIdentity,base+1350)]:
    [()=>modStart(resumedIdentity,base+1350),()=>classic(resumedIdentity,base+1450)];
  for(const start of order)await start();
  const resumed=store.bindings.current(peer.id)!;
  assert.equal(resumed.sessionId,'before');assert.notEqual(resumed.epoch,old.binding!.epoch);
  assert.equal(store.bindings.lineage(peer.id).at(-1)?.reason,'switch');
  await assert.rejects(modStart(initial,base+1299),{code:'stale_context'});
  assert.throws(()=>store.resolve(old),{code:'stale_context'});
  assert.equal(store.endBoundContext(between,'switch',base+1300),false);
});

test('Claude 跨进程登记迟到时不能把已离开的原生对话再次登记为当前并改变忙闲',async t=>{
  const {store,broker,x}=fixture(t),configHome=path.join(broker.home,'delayed'),pid=process.pid,procStart='native-delayed',inbox='delayed-inbox';
  const native={pid,parentPid:process.ppid,name:'claude',startedAt:procStart};
  const publish=(sessionId:string)=>({pid,native,record:publishClaudeSession(configHome,pid,procStart,sessionId)});
  const request:ModExecution['request']=async<T>(method:string,params:unknown)=>broker.dispatch(method,params) as Promise<T>;
  const base=Date.now();let now=base+1000;t.mock.method(Date,'now',()=>now);
  const peer=await request<{id:string}>('register',claudeRegistration(publish('departed'),inbox,false,{configHome}));store.pair(peer.id,x.id);
  const departed=store.bindings.current(peer.id)!;
  now=base+1350;const delayed=publish('delayed-start');

  now=base+1370;
  const control=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-control.js')).href);
  let currentIdentity:ReturnType<typeof publish>,observed:number[]=[];
  const sdk={session:{id:async()=> 'current-start',cwd:async()=>configHome},env:{get:async()=>inbox},plugin:{root:configHome},
    fs:{read:async()=>JSON.stringify({home:broker.home})},
    process:{run:async(_args:string[],{stdin}:{stdin:string})=>{
      const input=JSON.parse(stdin);
      if(input.operation==='control-open')return{exitCode:0,stdout:'{}'};
      observed.push(input.boundary_started_at);
      return{exitCode:0,stdout:JSON.stringify(await mod(input,{home:broker.home,configHome,identity:currentIdentity,request}))};
    }}};
  const captured=await control.captureContext(sdk);
  assert.equal(captured.sessionId,'current-start');assert.equal(captured.contextStart,true);
  now=base+1410;assert.equal(store.endBoundContext(departed,'switch',base+1400),true);
  now=base+1460;
  const state=(identity:ReturnType<typeof publish>,startedAt:number)=>mod({operation:'state',sessionId:identity.record.sessionId,inbox,contextStart:true,boundary_started_at:startedAt,state:'busy'},
    {home:broker.home,configHome,identity,request});
  await assert.rejects(state(delayed,base+1350),{code:'stale_context'});
  assert.equal(store.bindings.current(peer.id)?.sessionId,'departed');assert.equal(store.bindings.current(peer.id)?.transitioning,true);
  assert.notEqual(store.peer(peer.id).state,'busy');
  currentIdentity=publish(captured.sessionId);
  await assert.rejects(state(delayed,base+1350),{code:'stale_context'});
  await assert.rejects(control.call(sdk,'state',{state:'busy'}),{code:'stale_context'});
  await hook('claude',{hook_event_name:'SessionStart',session_id:captured.sessionId,source:'resume'},()=>{},
    {home:broker.home,startedAt:base+1450,claude:{identity:currentIdentity,address:inbox,configHome},call:request});
  await control.call(sdk,'state',{state:'busy'});
  assert.deepEqual(observed,[base+1370,base+1370],'经典入口激活首次会话后，Mod 应保留原捕获时间');
  assert.equal(store.bindings.current(peer.id)?.sessionId,'current-start');assert.equal(store.peer(peer.id).state,'busy');
});

test('旧 Claude 租约可自动收敛首次启动的双入口，已切换的旧边界保持有效',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  let now=1000;t.mock.method(Date,'now',()=>now);
  const initial=store.register(window('claude','before-migration',11)),initialBinding=store.bindings.current(initial.id)!;
  const {contextStartFloorAt:_initialMissing,...oldInitial}=initialBinding;
  store.bindings.save({...oldInitial,lifecycleBoundaryAt:950});
  now=1010;
  assert.equal(store.register(window('claude','before-migration',11,{contextStart:true,boundaryStartedAt:940})).id,initial.id);
  assert.equal(store.bindings.current(initial.id)?.lifecycleBoundaryAt,950);
  assert.equal(store.bindings.current(initial.id)?.contextStartFloorAt,0);
  const firstSuccessor=store.register(window('claude','first-successor',11,{contextStart:true,boundaryStartedAt:now}));
  const inherited=store.bindings.current(firstSuccessor.id)!;
  store.bindings.save({...inherited,contextStartFloorAt:now});
  assert.equal(store.register(window('claude','first-successor',11,{contextStart:true,boundaryStartedAt:now-1})).id,firstSuccessor.id);
  assert.equal(store.bindings.current(firstSuccessor.id)?.contextStartFloorAt,0);
  const peer=store.register(window('claude','legacy-start',10)),current=store.bindings.current(peer.id)!;
  const {contextStartFloorAt:_missing,...legacy}=current;
  store.bindings.save({...legacy,lifecycleBoundaryAt:1050});
  const register=(boundaryStartedAt:number)=>store.register(window('claude','legacy-start',10,{contextStart:true,boundaryStartedAt}));
  now=1100;
  assert.throws(()=>register(1049),{code:'stale_context'});
  register(1080);register(1070);
  assert.throws(()=>register(1049),{code:'stale_context'});
  assert.equal(store.bindings.current(peer.id)?.lifecycleBoundaryAt,1080);
});

test('旧版显式下界加后继启动可恢复已知 Claude 会话，后续启动观察不改写恢复起点',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  let now=1000;t.mock.method(Date,'now',()=>now);
  const peer=store.register(window('claude','resumed',10));
  now=1100;store.register(window('claude','other',10,{contextStart:true,boundaryStartedAt:1090}));
  now=1200;store.register(window('claude','resumed',10,{contextStart:true,boundaryStartedAt:1180}));
  const current=store.bindings.current(peer.id)!,{contextRecoveryStartedAt:_start,...legacy}=current;
  store.bindings.save(legacy);
  const proof=()=>claudeRecoveryBoundary(store.bindings.get(current.key)!);
  assert.deepEqual(proof(),{floorAt:1100,startedAt:1180});
  now=1250;store.register(window('claude','resumed',10,{contextStart:true,boundaryStartedAt:1240}));
  assert.equal(store.bindings.current(peer.id)?.lifecycleBoundaryAt,1240);
  assert.deepEqual(proof(),{floorAt:1100,startedAt:1180});
  assert.throws(()=>store.register(window('claude','resumed',10,{contextStart:true,boundaryStartedAt:1099})),{code:'stale_context'});
});

test('没有窗口租约的旧 Claude 结束请求不能结束恢复同一会话的新原生窗口',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const peer=store.register(window('claude','shared',10)),old=actor(store,peer.id);
  store.updatePeer(peer.id,{owner:'nxbridge'});store.endContext(old,'switch');
  store.adopt(peer.id,window('claude','shared',11,{contextStart:true}));
  const replacement=store.bindings.current(peer.id)!;
  assert.notEqual(replacement.epoch,old.binding!.epoch);
  assert.equal(replacement.contextStartFloorAt,0);assert.equal(replacement.contextEndAt,undefined);assert.equal(replacement.transitioning,false);
  assert.equal(store.endContext({host:'claude',sessionId:'shared',callId:'bare-end'},'switch'),false);
  assert.throws(()=>store.endContext(old,'switch'),{code:'stale_context'});
  assert.deepEqual(store.bindings.current(peer.id),replacement);
});

for(const state of ['online','offline','archived'] as const)test('同窗口恢复另一成员的'+state+'历史不迁移配对',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const a=store.register(window('claude','a',10)),b=store.register(window('claude','b',20)),x=store.register(window('codex','x',11)),y=store.register(window('codex','y',21));
  const p1=store.pair(a.id,x.id),p2=store.pair(b.id,y.id);
  if(state==='offline')store.updatePeer(b.id,{state:'offline'});if(state==='archived')store.unpair(p2.id);
  assert.equal(store.register(window('claude','b',10,{contextStart:true,contextReason:'switch'})).id,a.id);
  assert.equal(store.pairFor(a.id)?.id,p1.id);assert.equal(store.pairFor(y.id)?.id,state==='archived'?undefined:p2.id);
  assert.equal(store.resolve(actor(store,a.id))?.id,a.id);assert.equal(store.resolve(actor(store,b.id))?.id,b.id);
  assert.throws(()=>store.find('claude','b'),{code:'ambiguous_context'});
});

test('新窗口不能只凭历史、离线缓存或已归档关系接管成员',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const c=store.register(window('claude','c',10)),x=store.register(window('codex','x',11)),pair=store.pair(c.id,x.id);
  store.updatePeer(c.id,{state:'offline'});
  const fresh=store.register(window('claude','c',20));assert.notEqual(fresh.id,c.id);assert.equal(store.pairFor(fresh.id),undefined);
  assert.equal(store.bindings.reopen(registrationWindow(window('claude','c',30))!,'c')?.peerId,c.id);
  store.unpair(pair.id);
  assert.equal(store.bindings.reopen(registrationWindow(window('claude','c',30))!,'c'),undefined);
  const archived=store.register(window('claude','c',30));assert.notEqual(archived.id,c.id);assert.equal(store.pairFor(archived.id),undefined);
});

test('前台恢复托管历史不夺取托管成员，托管原生调用按成员区分同一历史',async t=>{
  const {store,broker,c,x}=fixture(t),pair=store.pair(c.id,x.id);store.updatePeer(x.id,{owner:'nxbridge'});
  const foreground=await broker.dispatch('mcp.register',window('codex','x',501,{endpoint:{...window('codex','x',501).endpoint,processKind:'foreground'}})) as any;
  assert.notEqual(foreground.id,x.id);assert.equal(store.pairFor(foreground.id),undefined);assert.equal(store.pairFor(x.id)?.id,pair.id);
  assert.equal(store.resolve({host:'codex',memberId:x.id,sessionId:'x',callId:'managed'})?.id,x.id);
  assert.equal(store.resolve({...actor(store,foreground.id),memberId:foreground.id})?.id,foreground.id);
  assert.throws(()=>store.resolve({host:'codex',sessionId:'x',callId:'legacy'}),{code:'ambiguous_context'});
  assert.throws(()=>store.resolve({...actor(store,foreground.id),memberId:x.id}),{code:'stale_context'});
});

test('切回同名会话后旧边界和子代理租约失效，新代次可正常发信',t=>{
  const {store,broker,c}=fixture(t),root=store.register(window('codex','root',511));store.pair(c.id,root.id);
  const lease=actor(store,root.id),oldTime=Date.now()-1000;
  const child=store.register({...window('codex','child',511),kind:'subagent',parentId:'root',expectedBinding:lease.binding});
  assert.equal(store.resolve({host:'codex',sessionId:'child',via:'child',callId:'before',binding:lease.binding})?.id,child.id);
  store.register(window('codex','other',511));store.register(window('codex','root',511,{contextStart:true}));
  assert.throws(()=>store.register(window('codex','root',511,{boundaryStartedAt:oldTime})),{code:'stale_context'});
  assert.throws(()=>broker.send({actor:{host:'codex',sessionId:'child',via:'child',callId:'late',binding:lease.binding},message:'旧子代理'}),{code:'stale_context'});
  const sent=broker.send({actor:actor(store,root.id,'fresh'),message:'新代次'});assert.equal(store.message(sent.message_id).from,root.id);
});

test('托管启动接续临时成员时保留原生租约、沿袭、子代理归属和端点能力',t=>{
  const {store,c}=fixture(t),owned=store.placeholder('claude',c.cwd),x=store.register(window('codex','adoption-partner',519)),pair=store.pair(owned.id,x.id);
  const input=window('claude','adoption-native',518),provisional=store.register({...input,endpoint:{...input.endpoint,questionSupport:true}}),lease=actor(store,provisional.id);
  const child=store.register({...input,sessionId:'adoption-native#child',kind:'subagent',parentId:input.sessionId,expectedBinding:lease.binding});
  assert.equal(store.adopt(owned.id,input).id,owned.id);
  assert.equal(store.resolve(lease)?.id,owned.id);assert.equal(store.bindings.current(owned.id)?.epoch,lease.binding!.epoch);
  assert.equal(store.find('claude',input.sessionId)?.id,owned.id);assert.equal(store.pairFor(owned.id)?.id,pair.id);
  assert.equal(store.bindings.lineage(owned.id).length,1);assert.equal(store.endpoint(owned.id)?.questionSupport,true);
  assert.equal(store.peer(child.id).rootPeerId,owned.id);assert.equal(store.resolve({host:'claude',sessionId:child.sessionId!,callId:'after-adoption',via:'child',binding:lease.binding})?.id,child.id);
});

test('同一租约归并保留最后一次真实的 Mod 核验，托管权限和在线连续性从接续时重新核实',t=>{
  t.mock.timers.enable({apis:['Date'],now:1_000_000});
  const {store,broker,c}=fixture(t),owned=store.placeholder('claude',c.cwd),input=window('claude','mod-adoption',520);
  const mod={modVersion:VERSION,modRevision:MOD_REVISION};
  const provisional=store.register({...input,endpoint:{...input.endpoint,...mod,questionSupport:true,roomCapability:1,
    neutralRulesCapability:1,neutralRulesRevision:'rules',
    nativePermission:{mode:'bypassPermissions',permission:'bypass',observedAt:Date.now()}}});
  const monitor=broker.pairAnomalies;
  monitor.integration(provisional,{pickup:{attempts:2,exhausted:true}});
  t.mock.timers.tick(15_000);
  monitor.integration(provisional,{mod:true,...mod});
  const heartbeat=Date.now();
  t.mock.timers.tick(15_000);
  store.setSetting('ownedClaudePolicy:'+owned.id,{sessionId:input.sessionId});
  const merge=()=>store.adopt(owned.id,input);
  assert.throws(()=>store.transaction(()=>{merge();throw Error('回滚接续');}),/回滚接续/);
  assert.equal(monitor.evidence(provisional,false).currentModAt,heartbeat);
  const merged=merge(),endpoint=store.endpoint(merged.id)!,evidence=monitor.evidence(merged,false);
  assert.equal(endpoint.modRevision,MOD_REVISION);assert.equal(endpoint.roomCapability,1);
  assert.equal(endpoint.neutralRulesRevision,'rules');
  assert.equal(endpoint.nativePermission,undefined);assert.equal(evidence.pickup,undefined);
  assert.equal(evidence.modContinuousSince,Date.now());assert.equal(evidence.modSeenAt,heartbeat);
  assert.equal(evidence.currentModAt,heartbeat);

  const old={...input,endpoint:{...input.endpoint,questionSupport:true,modRevision:'a'.repeat(16)}};
  t.mock.timers.tick(heartbeat+120_000-Date.now());
  store.register(old);assert.equal(store.endpoint(merged.id)?.modRevision,MOD_REVISION);
  t.mock.timers.tick(1);
  store.register(old);assert.equal(store.endpoint(merged.id)?.modRevision,old.endpoint.modRevision);
  assert.ok(monitor.requiresComposer(merged));
});

test('临时窗口接续时换会话或换端点都不能继承原 Mod 能力和心跳',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  for(const [index,change] of ['会话','端点'].entries()){
    const input=window('claude','prior-'+index,521+index),owned=store.placeholder('claude',input.cwd);
    store.register({...input,endpoint:{...input.endpoint,questionSupport:true,modRevision:MOD_REVISION}});
    store.adopt(owned.id,change==='会话'?{...input,sessionId:'other',contextStart:true}:
      {...input,endpoint:{...input.endpoint,epoch:'other'}});
    const endpoint=store.endpoint(owned.id)!;
    assert.equal(endpoint.questionSupport,undefined);assert.equal(endpoint.modRevision,undefined);
    assert.equal(store.setting('integration:'+owned.id),undefined);
  }
});

test('App Server 首次原生调用补齐唯一旧路由，歧义或代次冲突不能另建配对',async t=>{
  const {store,broker,c}=fixture(t);
  const x=store.register(registration('codex','native-route',{endpoint:{mode:'app-server',address:'unix://route-a',epoch:'route-a',pid:null,procStart:null}})),pair=store.pair(c.id,x.id);
  const input=registration('codex','native-route',{endpoint:{mode:'embedded',address:'',epoch:'mcp',pid:101,procStart:'native-generation',processKind:'app-server',mcpForm:true}});
  assert.equal((await broker.dispatch('mcp.register',input) as any).id,x.id);assert.equal(store.pairFor(x.id)?.id,pair.id);
  assert.equal(store.endpoint(x.id)?.native?.pid,101);assert.equal(store.peers().filter(p=>p.sessionId==='native-route').length,1);
  assert.equal(store.endpoint(x.id)?.mcpForm,true);
  const legacy={...input,endpoint:{...input.endpoint,processKind:undefined,configHome:'/legacy-mcp-home',mcpForm:undefined}};
  assert.equal((await broker.dispatch('mcp.register',legacy) as any).id,x.id,'旧 MCP 类型缺失不能把已核验 App Server 建成另一前台窗口');
  assert.equal(store.bindings.current(x.id),undefined);assert.equal(store.peers().filter(p=>p.sessionId==='native-route').length,1);
  assert.equal(store.endpoint(x.id)?.mcpForm,true,'同代次旧登记省略能力时不能抹掉原观察');
  await broker.dispatch('mcp.register',{...input,endpoint:{...input.endpoint,mcpForm:false}});
  assert.equal(store.endpoint(x.id)?.mcpForm,false,'明确不支持的原生观察会替换旧能力');
  await assert.rejects(broker.dispatch('mcp.register',{...input,endpoint:{...input.endpoint,pid:102}}),{code:'ambiguous_context'});
  store.register(registration('codex','native-route',{endpoint:{mode:'app-server',address:'unix://route-b',epoch:'route-b',pid:null,procStart:null}}));
  await assert.rejects(broker.dispatch('mcp.register',{...input,endpoint:{...input.endpoint,pid:103}}),{code:'ambiguous_context'});
  assert.equal(store.pairs().length,1);assert.equal(store.peer(x.id).sessionId,'native-route');
});

test('发送竞态保留不确定证据，未提交入站留给新上下文且旧取件缓存不复用',t=>{
  const {store,broker,c}=fixture(t);const x=store.register(window('codex','foreground',11)),pair=store.pair(c.id,x.id);
  const accepted=store.accept(pair,c,'下一上下文取件','accepted'),sending=store.accept(pair,c,'传输中','sending'),seen=store.accept(pair,c,'已见未答','seen');
  store.claim(sending.id);store.transition(seen.id,'contextObserved');
  const old=actor(store,x.id,'pickup');store.register(window('codex','new',11));
  assert.equal(store.message(sending.id).state,'unknown');assert.equal(store.message(seen.id).state,'contextObserved');
  assert.throws(()=>broker.receive(old),{code:'stale_context'});
  const result=broker.receive(actor(store,x.id,'pickup')) as any;
  assert.deepEqual(result.messages.map((m:any)=>m.message_id),[accepted.id]);assert.equal(store.message(sending.id).attempts,1);
  const notice=store.contextNotices(c.id)[0]!;assert.deepEqual(notice.unanswered,[seen.id]);assert.deepEqual(notice.uncertain,[sending.id]);
});

test('配对换代不把已答复、撤回或记账的请求列为欠答，仍报告未知投递',async t=>{
  const {store,broker,c}=fixture(t);broker.enableRooms();
  const x=store.register(window('codex','foreground',11)),pair=store.pair(c.id,x.id);
  const task=(callId:string)=>store.accept(pair,c,callId,`c:${callId}`,undefined,undefined,'explicit',true);
  const [answered,withdrawn,bookkept,open,unknown]=['已答复','已撤回','已记账','仍待回复','投递未知'].map(task);
  for(const message of [answered,withdrawn,bookkept,open])store.transition(message!.id,'contextObserved');
  store.claim(unknown!.id);store.transition(unknown!.id,'unknown','原始提交证据');
  store.accept(pair,x,'实际答复','reply',answered!.id);
  const requester=actor(store,c.id,'withdraw');
  await broker.dispatch('send',{actor:requester,resolves:[withdrawn!.id]});
  await broker.dispatch('send',{actor:actor(store,x.id,'bookkeeping'),resolves:[bookkept!.id]});
  store.accept(pair,x,'已答复但投递仍未知','reply-to-unknown',unknown!.id);
  store.register(window('codex','new',11));
  const notice=store.contextNotices(c.id)[0]!;
  assert.deepEqual(notice.unanswered,[open!.id]);
  assert.deepEqual(notice.uncertain,[unknown!.id]);
});

test('两组配对可分别挂起问题，回答方切换保留请求和截止时间，提问方切换取消',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());const questions=new Questions(store,DEFAULT_CONFIG);store.applyRotation=r=>questions.rotate(r);
  const c=store.register(window('claude','c',10)),x=store.register(window('codex','x',11)),c2=store.register(window('claude','c2',20)),x2=store.register(window('codex','x2',21));
  const p1=store.pair(c.id,x.id),p2=store.pair(c2.id,x2.id),input={questions:[{id:'q',header:'选项',question:'选择哪项？',options:[{label:'甲',description:'甲'},{label:'乙',description:'乙'}]}]};
  const q1=questions.create(p1,x,actor(store,x.id),input) as any,q2=questions.create(p2,x2,actor(store,x2.id),input) as any;
  const old=actor(store,c.id);questions.answer(c,old,{request_id:q1.request_id,action:'ask_user'});
  store.register(window('claude','new',10,{contextStart:true,contextReason:'reset'}));
  const reoffered=store.question(q1.request_id);assert.equal(reoffered.status,'pending');assert.equal(reoffered.expiresAt,Date.parse(q1.expires_at));assert.equal(store.question(q2.request_id).status,'pending');
  assert.throws(()=>questions.answer(store.peer(c.id),old,{request_id:q1.request_id,answers:{'选择哪项？':'甲'},rationale:'理由'}),{code:'stale_context'});
  questions.answer(store.peer(c.id),actor(store,c.id),{request_id:q1.request_id,answers:{'选择哪项？':'甲'},rationale:'理由'});
  assert.equal(store.question(q1.request_id).status,'answered');
  store.register(window('codex','new-x2',21));assert.equal(store.question(q2.request_id).status,'cancelled');
  assert.equal(store.question(q2.request_id).terminalReason,'origin_context_changed');assert.equal(store.question(q1.request_id).status,'answered');
});

test('上下文轮转的通知与问答变更在同一事务提交，外层回滚不派发',t=>{
  const temp=temporaryDirectory(),file=path.join(temp.directory,'rotation.db'),{DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const store=new Store(file),reader=new DatabaseSync(file,{readOnly:true}),questions=new Questions(store,DEFAULT_CONFIG);
  t.after(async()=>{reader.close();store.close();await temp.cleanup();});
  const c=store.register(window('claude','commit-c',10)),x=store.register(window('codex','commit-x',11)),pair=store.pair(c.id,x.id);
  const question=questions.create(pair,x,actor(store,x.id),{questions:[{id:'q',header:'输入',question:'请输入内容'}]}) as {request_id:string};
  store.applyRotation=r=>questions.rotate(r);
  const observed:string[]=[];
  store.onRotation=r=>{
    assert.deepEqual(r.cancelledQuestions,[question.request_id]);
    assert.equal(reader.prepare('SELECT session_id FROM peers WHERE id=?').get(x.id)?.session_id,'commit-x-next');
    assert.equal(reader.prepare('SELECT status FROM questions WHERE id=?').get(question.request_id)?.status,'cancelled');
    const notice=reader.prepare('SELECT data FROM context_notices WHERE id=?').get(r.id);
    assert.deepEqual(JSON.parse(String(notice?.data)).cancelledQuestions,[question.request_id]);
    observed.push(r.sessionId);
  };
  const rotate=()=>store.register(window('codex','commit-x-next',11,{contextStart:true,contextReason:'reset'}));
  assert.throws(()=>store.transaction(()=>{rotate();assert.equal(store.question(question.request_id).status,'cancelled');assert.deepEqual(observed,[]);throw Error('外层回滚');}),/外层回滚/);
  assert.equal(store.question(question.request_id).status,'pending');assert.deepEqual(store.contextNotices(c.id),[]);assert.deepEqual(observed,[]);
  store.transaction(()=>{rotate();assert.deepEqual(observed,[]);});
  assert.deepEqual(observed,['commit-x-next']);
});

test('配对暂停和全局重启分别作用于正确问题，所有组的安全队列保留',t=>{
  const {store,broker,c,x}=fixture(t),c2=store.register(registration('claude','c2',{cwd:path.resolve('/other')})),x2=store.register(registration('codex','x2',{cwd:path.resolve('/other')}));
  const p1=store.pair(c.id,x.id),p2=store.pair(c2.id,x2.id);
  const a=store.accept(p1,c,'第一组','a'),b=store.accept(p2,c2,'第二组','b');store.setPaused(true,p1.id);
  assert.deepEqual(store.pending().map(m=>m.id),[b.id]);assert.equal((broker.status({host:'claude',sessionId:'c2',callId:'s'}) as any).partner.id,x2.id);
  assert.equal((broker.status() as any).pairs.length,2);assert.equal(store.message(a.id).state,'accepted');
  store.claim(b.id);store.recover();assert.equal(store.message(b.id).state,'unknown');assert.equal(store.message(a.id).state,'accepted');assert.equal(store.pairs().length,2);
});
