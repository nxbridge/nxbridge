import test from 'node:test';
import assert from 'node:assert/strict';
import {modComposerLaunch,readModReadReceipt,bindModReadReceipt} from '../integration/mod/mod-read-receipt.js';
import {fixture} from './support/broker-fixture.js';
import {composerAuthority} from './support/composer.js';
import {processIdentity,type ProcessIdentity} from '../process/process.js';
import {mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {atomicJson,readJson} from '../shared/files.js';
import {mod} from '../integration/mod/mod-control.js';
import {managedMarker} from '../install/installation.js';
import {temporary} from './support/temporary.js';
import {MOD_REVISION} from '../mod-revision.js';
import {registration} from './support/registration.js';

test('人工能力只签给 Mod 控制入口及当前原生直属父进程',async()=>{
  const native={pid:101,parentPid:1,name:'claude',startedAt:'native'},identity={pid:native.pid,native},args=['node','bridge.cjs','mod','-'];
  const read=async(pid:number):Promise<ProcessIdentity>=>pid===process.pid?{pid,parentPid:101,name:'node',startedAt:'child'}:native;
  assert.equal(await modComposerLaunch(identity,args,read),true);
  for(const command of ['mcp','hook','service'])assert.equal(await modComposerLaunch(identity,['node','bridge.cjs',command,'-'],read),false);
  assert.equal(await modComposerLaunch(identity,args,async pid=>({...await read(pid),...(pid===process.pid?{parentPid:102}:{})})),false);
  assert.equal(await modComposerLaunch(identity,args,async pid=>({...await read(pid),...(pid===native.pid?{startedAt:'reused'}:{})})),false);
});

test('不同 Node 的桥接只接受安装记录中的单跳 Mod 入口',async t=>{
  const home=temporary(t),root=path.join(home,'marketplace'),bridge=path.join(root,'plugins','claude','bridge.cjs'),native={pid:101,parentPid:1,name:'claude',startedAt:'native'},identity={pid:101,native};
  mkdirSync(path.dirname(bridge),{recursive:true});writeFileSync(bridge,'','utf8');
  atomicJson(path.join(home,'install-manifest.json'),{owner:managedMarker(home),roots:[{directory:root,files:{'plugins/claude/bridge.cjs':'fixture'}}]});
  let command=['node','--no-warnings',bridge,'mod','-'];
  const read=async(pid:number):Promise<ProcessIdentity>=>pid===process.pid?{pid,parentPid:202,name:'node',startedAt:'current'}:pid===202?{pid,parentPid:101,name:'node',startedAt:'bridge'}:native;
  const permitted=()=>modComposerLaunch(identity,['node','entry.mjs','mod','-'],read,home,async()=>command);
  assert.equal(await permitted(),true);
  command=['node',bridge,'mcp','-'];assert.equal(await permitted(),false);
  command=['node',path.join(home,'unowned.cjs'),'mod','-'];assert.equal(await permitted(),false);
  command=['node',bridge,'mod','-'];
  assert.equal(await modComposerLaunch(identity,['node','entry.mjs','mod','-'],async pid=>({...await read(pid),...(pid===202?{parentPid:303}:{})}),home,async()=>command),false);
  const launcher=path.join(home,'bin','nxbridge.cjs');mkdirSync(path.dirname(launcher));writeFileSync(launcher,'// '+managedMarker(home)+'\n','utf8');
  atomicJson(path.join(home,'setup-state.json'),{managedFiles:[{file:launcher}]});command=['node',launcher,'mod','-'];assert.equal(await permitted(),true);
  atomicJson(path.join(home,'setup-state.json'),{managedFiles:[]});assert.equal(await permitted(),false);
});

test('伪造 composer 来源不能开启、改配置或配对；原生票据仍受秘密与上下文代次限制',async t=>{
  const f=fixture(t),actor={host:'claude' as const,sessionId:f.c.sessionId!,callId:'human'};
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,modRevision:MOD_REVISION});
  const calls=[['member.switch',{target:'self',enabled:true,user_requested:true}],['config.human',{args:['status']}],['pair.code.commit',{code:'1234'}]] as const;
  for(const [method,input] of calls)await assert.rejects(f.broker.dispatch(method,{actor,...input,origin:'composer'}),{code:'composer_unverified'});
  const authority=await composerAuthority(f.broker,actor);
  await f.broker.dispatch('config.human',{...authority,args:['list'],origin:'composer'});
  await f.broker.dispatch('member.switch',{...authority,target:'self',enabled:false,user_requested:true});
  await f.broker.dispatch('member.switch',{...authority,target:'self',enabled:true,user_requested:true,origin:'composer'});assert.equal(f.store.peer(f.c.id).enabled,true);
  assert.throws(()=>bindModReadReceipt(f.broker.home,authority.composer_credential,actor.sessionId,{...authority.actor.binding,epoch:'new-epoch'}),{code:'mod_read_unavailable'});
  const next=await composerAuthority(f.broker,actor);
  assert.throws(()=>readModReadReceipt(f.broker.home,authority.composer_credential),{code:'mod_read_unavailable'});
  await assert.rejects(f.broker.dispatch('member.switch',{...next,composer_credential:{...next.composer_credential,secret:'0'.repeat(64)},target:'self',enabled:true,user_requested:true,origin:'composer'}),{code:'composer_unverified'});
});

test('没有登记 Mod 修订的窗口仍要求本人输入票据，不能借旧版兼容路径绕过',async t=>{
  const f=fixture(t),actor={host:'claude' as const,sessionId:f.c.sessionId!,callId:'without-mod'};
  for(const [method,input] of [['member.switch',{target:'self',enabled:true,user_requested:true}],['config.human',{args:['list']}],['pair.code.commit',{code:'1234'}]] as const)
    await assert.rejects(f.broker.dispatch(method,{actor,...input,origin:'composer'}),{code:'composer_unverified'});
});

test('已登记的旧 Mod 无需新票据即可开启、配置和配对；当前修订忽略调用方声称的旧版本',async t=>{
  const f=fixture(t),oldRevision='0'.repeat(16);
  const native=await processIdentity(process.pid);
  const source=f.store.register(registration('codex',f.x.sessionId!,{endpoint:{...f.store.endpoint(f.x.id)!,mode:'embedded',procStart:native.startedAt,configHome:f.broker.home}}));
  const target=f.store.register(registration('claude','old-mod',{endpoint:{...f.store.endpoint(f.c.id)!,epoch:'old-mod',procStart:native.startedAt,modRevision:oldRevision}}));
  const actor={host:'claude' as const,sessionId:target.sessionId!,memberId:target.id,callId:'old-human'};
  const configured=await f.broker.dispatch('config.human',{actor,origin:'composer',args:['list']}) as any;
  assert.ok(Array.isArray(configured.entries));
  const sourceBinding=f.store.bindings.current(source.id)!,targetBinding=f.store.bindings.current(target.id)!;
  const ticket=await f.broker.dispatch('pair.code',{actor:{host:'codex',sessionId:source.sessionId!,memberId:source.id,callId:'old-pair',binding:{key:sourceBinding.key,epoch:sourceBinding.epoch}}}) as {pairing_code:string};
  await f.broker.dispatch('pair.code.commit',{actor:{...actor,binding:{key:targetBinding.key,epoch:targetBinding.epoch}},origin:'composer',code:ticket.pairing_code});
  assert.ok(f.store.pairFor(target.id));
  await f.broker.dispatch('member.switch',{actor,target:'self',enabled:false,user_requested:true});
  await f.broker.dispatch('member.switch',{actor,target:'self',enabled:true,user_requested:true,origin:'composer'});
  assert.equal(f.store.peer(target.id).enabled,true);
  f.store.saveEndpoint({...f.store.endpoint(target.id)!,modRevision:MOD_REVISION});
  await assert.rejects(f.broker.dispatch('member.switch',{actor,target:'self',enabled:true,user_requested:true,origin:'composer',composer_credential:{revision:oldRevision}}),{code:'composer_unverified'});
});

test('没有人工能力的普通输入继续执行，但不能补充唤醒额度',async t=>{
  const f=fixture(t);f.store.updatePeer(f.x.id,{owner:'nxbridge'});f.store.pair(f.c.id,f.x.id);
  const actor={host:'claude' as const,sessionId:f.c.sessionId!,callId:'prompt'},human={human_origin:'composer',human_turn_id:'human',human_input_at:1000};
  const budget=(f.broker as any).turnEnds.budget;
  await f.broker.dispatch('peer.prompt',{actor,...human});assert.equal(f.store.peer(f.c.id).state,'busy');assert.equal(budget.humanInputAt(f.c.id),undefined);
  const authority=await composerAuthority(f.broker,actor);
  await f.broker.dispatch('peer.prompt',{...authority,...human});assert.equal(budget.humanInputAt(f.c.id),1000);
});

test('关闭的 Claude 窗口恢复新会话后，可凭当前人工票据重新开启且不依赖旧上下文',async t=>{
  const f=fixture(t),actor={host:'claude' as const,sessionId:f.c.sessionId!,callId:'off-on'},authority=await composerAuthority(f.broker,actor);
  const receipt=readModReadReceipt(f.broker.home,authority.composer_credential);
  await f.broker.dispatch('member.switch',{...authority,target:'self',enabled:false,user_requested:true});
  const record={sessionId:'resumed-while-off',cwd:f.c.cwd,procStart:receipt.native.procStart},file=path.join(f.broker.home,'run','mod-read',receipt.id+'.json');
  atomicJson(path.join(receipt.configHome,'sessions',receipt.native.pid+'.json'),record);
  atomicJson(file,{...receipt,sessionId:record.sessionId,revision:'new-mod-revision',binding:undefined});
  const disabledActor={...actor,memberId:f.c.id};
  await assert.rejects(f.broker.dispatch('member.switch',{actor:disabledActor,composer_credential:{...authority.composer_credential,secret:'0'.repeat(64)},target:'self',enabled:true,user_requested:true,origin:'composer'}),{code:'composer_unverified'});
  const current=readJson<any>(file),foreignPid=receipt.native.pid+1;
  atomicJson(path.join(receipt.configHome,'sessions',foreignPid+'.json'),record);atomicJson(file,{...current,native:{...receipt.native,pid:foreignPid}});
  await assert.rejects(f.broker.dispatch('member.switch',{actor:disabledActor,composer_credential:authority.composer_credential,target:'self',enabled:true,user_requested:true,origin:'composer'}),{code:'composer_unverified'});
  atomicJson(file,current);
  await mod({operation:'switch',sessionId:record.sessionId,inbox:'test-inbox',target:'self',enabled:true,origin:'composer',composer_credential:authority.composer_credential},{home:f.broker.home,configHome:receipt.configHome,identity:{pid:receipt.native.pid,record,native:{pid:receipt.native.pid,parentPid:1,name:'claude',startedAt:receipt.native.procStart}},request:((method:string,params:unknown)=>f.broker.dispatch(method,params)) as any});
  assert.equal(f.store.peer(f.c.id).enabled,true);
});
