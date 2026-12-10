import assert from 'node:assert/strict';
import test from 'node:test';
import {RoomCoordinator,type RoomMemberFactChange} from '../broker/rooms/coordinator.js';
import {observedMemberFacts} from '../broker/rooms/member-facts.js';
import {Recovery} from '../broker/recovery/recovery.js';
import {Takeovers} from '../broker/recovery/takeover.js';
import {TopicRelease} from '../broker/rooms/topic-release.js';
import {CodexForegroundWindows} from '../hosts/codex/codex-foreground.js';
import {classifyModelFamily} from '../shared/model-family.js';
import {Store} from '../storage/store.js';
import type {Actor,Peer} from '../types.js';
import {registration} from './support/registration.js';

test('只根据原生模型编号或已知别名识别家族',()=>{
  for(const [model,family] of [
    ['claude-opus-4-6-thinking','claude'],['claude-3-7-sonnet-20250219','claude'],['sonnet','claude'],
    ['claude-fable-5-2','claude'],['claude-fable-5-1','claude'],['fable','claude'],['claude-mythos-1','claude'],
    ['claude-opus-5-5[1m]','claude'],['opus[1m]','claude'],['sonnet[200k]','claude'],
    ['global.anthropic.claude-fable-5-2-v1:0','claude'],
    ['gpt-6.2-sol','gpt'],['o4-mini','gpt'],['gpt-daybreak-blue-latest','gpt'],
    ['gemini-4-neon-high','gemini'],['models/gemini-2.5-flash','gemini'],['gemini-4','gemini'],
    ['gemini-pro-orchestrator','gemini'],['gemini-pro-orchestrator-neon','gemini'],['gemini-pro-orchestrator-argon','gemini'],
    [null,'unknown'],['gpt-proxy','unknown'],['Claude','unknown'],['Gemini','unknown'],['Codex','unknown'],
  ] as const)assert.equal(classifyModelFamily(model),family);
});

test('只报告当前原生窗口，托管归属、驻留服务和提问能力不能代替窗口证据',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const c=registration('claude','claude-session',{model:'claude-sonnet-4-6'});
  Object.assign(c.endpoint,{configHome:c.cwd,nativeSession:{interactive:true}});
  const claude=store.register(c);
  const x=registration('codex','codex-session',{model:'gpt-6.2-sol'});
  Object.assign(x.endpoint,{configHome:x.cwd,mode:'embedded',processKind:'foreground'});
  const codex=store.register(x);
  const managed=registration('codex','managed-session',{model:'gpt-6.2-astra'});
  Object.assign(managed.endpoint,{address:'test-managed',managedSessionId:managed.sessionId,runtimeId:'managed-runtime'});
  const background=store.register(managed);
  const bare=registration('codex','bare-session');
  Object.assign(bare.endpoint,{questionSupport:true,address:'test-bare'});
  const unknown=store.updatePeer(store.register(bare).id,{owner:'nxbridge',model:'gpt-6.2-sol'});
  const facts=(peer:Peer)=>observedMemberFacts(store,store.peer(peer.id));
  assert.deepEqual(facts(claude),{model:'claude-sonnet-4-6',model_family:'claude',user_window:'here'});
  assert.equal(facts(codex).user_window,'here');
  assert.equal(facts(background).user_window,'background');
  assert.deepEqual(facts(unknown),{model:null,model_family:'unknown',user_window:'unknown'});

  const remote=new CodexForegroundWindows(store,async()=>{});
  const foreground={pid:process.pid,procStart:'fixture-foreground'};
  remote.register({sessionId:managed.sessionId,endpoint:managed.endpoint.address,runtimeId:'old-runtime',foreground});
  assert.equal(facts(background).user_window,'background');
  remote.register({sessionId:managed.sessionId,endpoint:managed.endpoint.address,runtimeId:managed.endpoint.runtimeId,foreground});
  assert.equal(facts(background).user_window,'here');
  store.bindings.save({...store.bindings.current(codex.id)!,transitioning:true});
  assert.deepEqual(facts(codex),{model:null,model_family:'unknown',user_window:'unknown'});
  store.deactivate(claude.id);
  assert.equal(facts(claude).user_window,'unknown');
});

test('仅支持后台的托管宿主重连时保留后台事实，不沿用旧连接的模型',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const registered=store.register(registration('agy','background-room-member'));
  const peer=store.updatePeer(registered.id,{owner:'nxbridge'}),profile=()=>({model:'gemini-4-neon'});
  assert.deepEqual(observedMemberFacts(store,peer,profile),{model:'gemini-4-neon',model_family:'gemini',user_window:'background'});
  store.deactivate(peer.id);
  for(const state of ['ready','starting','offline'] as const){
    const current=store.updatePeer(peer.id,{state});
    assert.deepEqual(observedMemberFacts(store,current,profile),{model:null,model_family:'unknown',user_window:'background'});
  }
  const unattested=store.updatePeer(peer.id,{owner:'user',state:'ready'});
  assert.equal(observedMemberFacts(store,unattested,profile).user_window,'unknown');
});

test('模型观测随端点代次和对话一起切换，省略同代次字段不抹掉观测',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const input=registration('claude','session',{model:'claude-sonnet-4-6'});
  Object.assign(input.endpoint,{configHome:input.cwd,nativeSession:{interactive:true}});
  const original=store.register(input);
  const facts=()=>observedMemberFacts(store,store.peer(original.id));
  store.register({...input,model:undefined,endpoint:{...input.endpoint,nativeSession:undefined}});
  assert.equal(facts().model,'claude-sonnet-4-6');
  store.adopt(original.id,{...input,model:undefined,endpoint:{...input.endpoint,procStart:'new-generation',nativeSession:undefined}});
  assert.deepEqual(facts(),{model:null,model_family:'unknown',user_window:'unknown'});
  store.observeRuntimeModel(store.peer(original.id),'claude-opus-4-6');
  assert.equal(facts().model,'claude-opus-4-6');
  store.observeRuntimeModel(store.peer(original.id),null);
  assert.equal(facts().model,null);
});

test('窗口证据在同代次重载和 clear/resume 后保留，历史路径和新进程不能继承旧对话事实',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const input=registration('claude','before');
  Object.assign(input.endpoint,{configHome:input.cwd,mcpForm:true,nativeSession:{interactive:true,userSurface:'composer',transcriptPath:'/native/before.jsonl'}});
  const peer=store.register(input),facts=()=>observedMemberFacts(store,store.peer(peer.id));
  store.register({...input,endpoint:{...input.endpoint,mcpForm:undefined,nativeSession:{interactive:false}}});
  assert.equal(store.endpoint(peer.id)?.mcpForm,true,'同一绑定的普通 Mod 登记不抹掉 MCP 表单能力');
  assert.equal(facts().user_window,'here','同一进程重载时不能要求用户重新输入');
  store.register({...input,sessionId:'after',contextStart:true,contextReason:'reset',endpoint:{...input.endpoint,mcpForm:undefined,nativeSession:undefined}});
  assert.equal(store.endpoint(peer.id)?.mcpForm,undefined,'新绑定不能沿用旧对话的 MCP 能力');
  assert.equal(facts().user_window,'here');
  assert.deepEqual(store.endpoint(peer.id)?.nativeSession,{userSurface:'composer'},'新对话不能沿用旧历史路径或未经上报的弹窗能力');
  store.register({...input,sessionId:'resumed',contextStart:true,contextReason:'switch',endpoint:{...input.endpoint,nativeSession:{interactive:true}}});
  store.register({...input,sessionId:'resumed',endpoint:{...input.endpoint,nativeSession:{interactive:false}}});
  assert.equal(facts().user_window,'here','resume 后同一进程重载仍保留窗口证据');
  assert.equal(store.endpoint(peer.id)?.nativeSession?.interactive,false,'新 Mod 的实际弹窗门槛不会继承旧值');
  store.adopt(peer.id,{...input,sessionId:'resumed',endpoint:{...input.endpoint,epoch:'new-native-window',procStart:'new-window-generation',nativeSession:undefined}});
  assert.equal(facts().user_window,'unknown','另一个原生进程必须重新提供界面证据');
});

test('远程接管用前台租约识别用户窗口，与后台进程身份分离',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const c=store.register(registration('claude','claude-session'));
  const input=registration('codex','codex-session',{model:'gpt-6.2-sol'});
  Object.assign(input.endpoint,{runtimeId:'后台一',managedSessionId:input.sessionId});
  const x=store.updatePeer(store.register(input).id,{owner:'nxbridge'});
  store.pair(c.id,x.id);
  const facts=()=>observedMemberFacts(store,store.peer(x.id));
  const takeovers=new Takeovers(store),lease=takeovers.begin(x,store.endpoint(x.id));
  assert.equal(store.bindings.current(x.id),undefined);
  assert.equal(facts().user_window,'background');
  takeovers.claim(x.id,lease.id,{pid:process.pid+1,procStart:'前台代次'});
  assert.deepEqual(facts(),{model:'gpt-6.2-sol',model_family:'gpt',user_window:'here'});
  store.adopt(x.id,{...input,model:'gpt-6.2-astra',endpoint:{...input.endpoint,runtimeId:'后台二'}});
  assert.deepEqual(facts(),{model:'gpt-6.2-astra',model_family:'gpt',user_window:'background'});
});

test('双人任意组合和三人房间按读取宿主提供相同可恢复事实',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const c=store.register(registration('claude','c',{model:'claude-sonnet-4-6'}));
  const x=store.register(registration('codex','x',{model:'gpt-6.2-astra'}));
  const a=store.register(registration('agy','a',{endpoint:{mode:'agy-acp',address:'agy:test',epoch:'test',
    pid:process.pid,procStart:'test',runtimeId:'test'}}));
  let agyModel='gemini-4-neon-high';
  const changes:RoomMemberFactChange[]=[];
  const coordinator=new RoomCoordinator(store,{topics:new TopicRelease(store,()=>{}),authorizeRoster(){},
    async changeRoster(_change,_members,work){return work();},
    memberFacts:peer=>observedMemberFacts(store,peer,()=>({model:agyModel})),
    memberFactsChanged:(_room,change)=>changes.push(change)});
  const recovery=new Recovery(store,undefined,(room,viewer)=>coordinator.memberViews(room,viewer));
  for(const group of [[c,x],[c,a],[x,a],[c,x,a]]){
    const room=store.rooms.create(group.map(peer=>peer.id));
    for(const viewer of group){
      const actor:Actor={host:viewer.host,sessionId:viewer.sessionId!,memberId:viewer.id,callId:'facts'};
      const members=coordinator.status(actor).members!;
      assert.deepEqual(members.map(member=>member.member_id),group.map(peer=>peer.id));
      assert.ok(members.every(member=>viewer.host==='claude'?member.reply_syntax.startsWith('nxbridge:'):member.reply_syntax.includes('in_reply_to=')));
      const facts=recovery.facts(actor)!.text;
      assert.match(facts,/^members:/m);
      for(const member of members){
        assert.ok(facts.includes(`- ${member.address} (`),`恢复事实缺少成员 ${member.address}`);
        assert.ok(facts.includes(member.member_id.slice(0,8)),`恢复事实缺少成员短编号 ${member.member_id.slice(0,8)}`);
        assert.ok(facts.includes(`${member.model_family}/${member.model}`),`恢复事实缺少模型事实 ${member.model_family}/${member.model}`);
        assert.ok(facts.includes(`user_window=${member.user_window}`),`恢复事实缺少窗口事实 ${member.user_window}`);
      }
      assert.doesNotMatch(facts,/membership_id|reply_syntax|"enabled":true/);
      assert.match(facts,/No verified human surface/);
    }
    if(group.includes(a)){
      coordinator.refreshMemberFacts();changes.length=0;
      store.updatePeer(a.id,{state:'busy'});
      coordinator.refreshMemberFacts();
      assert.equal(changes.length,0);
      agyModel='claude-opus-4-6-thinking';
      assert.equal(coordinator.memberViews(room.id).find(member=>member.member_id===a.id)?.model_family,'claude');
      assert.equal(changes.length,0);
      coordinator.refreshMemberFacts();coordinator.refreshMemberFacts();
      assert.deepEqual(changes.map(change=>[change.memberId,change.before.model_family,change.after.model_family,change.after.user_window]),
        [[a.id,'gemini','claude','background']]);
      agyModel='gemini-4-neon-high';
    }
    store.rooms.archive(room.id);
  }
});
