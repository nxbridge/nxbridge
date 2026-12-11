import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fixture } from './support/broker-fixture.js';
import { registration } from './support/registration.js';
import { formatGlobalStatus, formatStatus } from '../integration/mcp/presentation.js';
import { HELP_TEXT } from '../app/help.js';
import { selectOpenCandidate } from '../app/commands/open-command.js';
import { processIdentity } from '../process/process.js';

test('全局状态的各配对待处理数不受最近一百条消息限制',t=>{
  const {store,broker,c,x}=fixture(t),quiet=store.pair(c.id,x.id);
  store.accept(quiet,c,'较早的待处理消息','quiet');
  const other=store.register(registration('claude','active-c')),target=store.register(registration('codex','active-x')),busy=store.pair(other.id,target.id);
  for(let index=0;index<101;index++)store.accept(busy,other,'后续消息',String(index));
  const status=broker.status() as {pairs:{id:string;pending:number}[];messages:unknown[]};
  assert.equal(status.messages.length,100);assert.equal(status.pairs.find(pair=>pair.id===quiet.id)!.pending,1);
  assert.equal(status.pairs.find(pair=>pair.id===busy.id)!.pending,101);
  assert.match(formatGlobalStatus(status),/待处理消息：1；/);
});

test('多组管理拒绝默认及未知目标，原生窗口和显式选择只作用于对应配对',async t=>{
  const {store,broker,c,x}=fixture(t),p1=store.pair(c.id,x.id);
  const c2=store.register(registration('claude','other-c',{cwd:path.resolve('/other')})),x2=store.register(registration('codex','other-x',{cwd:c2.cwd,endpoint:{mode:'app-server',address:'unix://test-server-2',epoch:'other-x',pid:process.pid,procStart:'test-2'}})),p2=store.pair(c2.id,x2.id);
  store.updatePeer(x.id,{owner:'nxbridge'});store.updatePeer(x2.id,{owner:'nxbridge'});
  const b=store.bindings.activate({host:'claude',configHome:path.resolve('/isolated'),pid:101,procStart:'g'},c2.id,'other-c','verified');
  for(const method of ['pause','resume','unpair'])await assert.rejects(broker.dispatch(method,{}),{code:'pair_selector_required'});
  for(const method of ['open','codex.restart.target'])await assert.rejects(broker.dispatch(method,method==='open'?{host:'codex'}:{}),{code:'target_required'});
  await assert.rejects(broker.dispatch('pause',{pair_id:'missing'}),{code:'unpaired'});
  await assert.rejects(broker.dispatch('pause',{session_id:'missing'}),{code:'ambiguous_context'});
  await assert.rejects(broker.dispatch('pause',{native:{host:'claude',pid:101,procStart:'reused'}}),{code:'ambiguous_context'});
  await broker.dispatch('pause',{native:{host:b.host,pid:b.pid,procStart:b.procStart}});
  assert.equal(store.pairFor(c.id)?.paused,false);assert.equal(store.pairFor(c2.id)?.paused,true);
  await broker.dispatch('resume',{peer_id:x2.id});assert.equal(store.pairFor(c2.id)?.paused,false);
  assert.equal((await broker.dispatch('codex.restart.target',{pair_id:p1.id}) as any).peer_id,x.id);
  await broker.dispatch('unpair',{session_id:'other-x'});assert.equal(store.pairFor(c2.id),undefined);assert.equal(store.pairFor(c.id)?.id,p1.id);
  assert.ok(formatGlobalStatus(broker.status()).includes('配对 1'));assert.equal(store.pairById(p2.id)?.archived,true);
  const status:any=broker.status();
  status.capabilities.startupRoutes=[{memberId:x.id,reason:'核对会话记录超时，仍在后台继续。'}];
  assert.match(formatGlobalStatus(status),new RegExp(`会话核对：「${x.name}（[^）]*${x.id.slice(0,8)}）」核对会话记录超时，仍在后台继续。`));
});

test('帮助说明写明 open 为后台转前台、仅一个后台成员时可省目标，且成员 ID 空格统一',()=>{
  assert.match(HELP_TEXT,/后台转前台：nxbridge open claude\|codex/);
  assert.match(HELP_TEXT,/后台搭档设置：nxbridge partner-profile codex\|claude\|agy \[目标\]/);
  assert.match(HELP_TEXT,/只有一个对应的后台成员时不用写目标/);
  assert.match(HELP_TEXT,/成员 ID 见 nxbridge status/);
  assert.doesNotMatch(HELP_TEXT,/<成员ID>|<配对ID>|<会话ID>|<请求ID>/);
});

test('两个房间各有空闲后台 Codex 且存在用户前台 Codex 窗口时，open 只列可切到前台的后台成员，仅剩一个时自动选中',async t=>{
  const {store,broker,c,x}=fixture(t),native=await processIdentity(process.pid);
  const g1=store.register(registration('agy','agy-1',{cwd:c.cwd,name:'Gemini-1'}));
  store.rooms.create([c.id,x.id,g1.id]);
  store.updatePeer(x.id,{owner:'nxbridge',state:'ready'});

  const dir2=path.resolve('/room-two');
  const c2=store.register(registration('claude','room2-c',{cwd:dir2,name:'Claude-2'}));
  const x2=store.register(registration('codex','room2-x',{cwd:dir2,name:'后端 Codex'}));
  const g2=store.register(registration('agy','agy-2',{cwd:dir2,name:'Gemini-2'}));
  store.rooms.create([c2.id,x2.id,g2.id]);
  store.updatePeer(x2.id,{owner:'nxbridge',state:'ready'});


  const dir3=path.resolve('/user-fg');
  const cFg=store.register(registration('claude','fg-c',{cwd:dir3,name:'前台配对 Claude'}));
  const xFg=store.register(registration('codex','fg-x',{cwd:dir3,name:'用户前台 Codex'}));
  store.pair(cFg.id,xFg.id);

  await assert.rejects(broker.dispatch('open',{host:'codex'}),err=>{
    const message=(err as {code?:string;message?:string}).message??'';
    assert.equal((err as {code?:string}).code,'target_required');
    assert.ok(message.startsWith('有多个可切到前台的后台成员，请运行下面其中一条命令：\n'));
    assert.ok(message.includes(`${x.cwd} · nxbridge open codex --member ${x.id}`));
    assert.ok(message.includes(`后端 Codex（Codex） · ${dir2} · nxbridge open codex --member ${x2.id}`));
    assert.ok(!message.includes(xFg.id),'用户前台 Codex 不应出现在后台候选里');
    assert.ok(!message.includes('用户前台 Codex'));
    return true;
  });


  store.updatePeer(x2.id,{enabled:false});
  const opened=await broker.dispatch('open',{host:'codex'}) as {peer:{id:string};leaseId?:string};
  assert.equal(opened.peer.id,x.id);
  assert.ok(opened.leaseId);
  await broker.dispatch('open.return',{peer_id:x.id,session_id:x.sessionId!,lease_id:opened.leaseId!,foreground_outcome:'not_started'});


  store.updatePeer(x2.id,{enabled:true});
  store.updatePeer(c2.id,{cwd:c.cwd});store.updatePeer(x2.id,{cwd:c.cwd});
  const bgList=await broker.dispatch('open.candidates',{cwd:c.cwd,host:'codex',include_all:true}) as {candidates:{member_id:string;partner_name:string}[];reason:string};
  assert.equal(bgList.reason,'background');
  assert.deepEqual(bgList.candidates.map(row=>row.member_id).sort(),[x.id,x2.id].sort());
  assert.ok(bgList.candidates.every(row=>row.partner_name.includes('Claude「')&&row.partner_name.includes('Gemini「')));


  store.updatePeer(c2.id,{enabled:false});store.updatePeer(g2.id,{enabled:false});
  const soloPartner=await broker.dispatch('open.candidates',{cwd:c.cwd,host:'codex',include_all:true}) as {candidates:{member_id:string;partner_name:string}[]};
  const room2Row=soloPartner.candidates.find(row=>row.member_id===x2.id)!;
  assert.equal(room2Row.partner_name,'');


  store.updatePeer(c2.id,{enabled:true});
  store.updatePeer(x.id,{state:'needsHuman'});store.updatePeer(x2.id,{state:'needsHuman'});
  store.saveEndpoint({...store.endpoint(x.id)!,pid:native.pid,procStart:native.startedAt});
  store.saveEndpoint({...store.endpoint(x2.id)!,pid:native.pid,procStart:native.startedAt});
  const nh=await broker.dispatch('open.candidates',{cwd:c.cwd}) as {candidates:{member_id:string;partner_name:string}[]};
  assert.deepEqual(nh.candidates.map(row=>row.member_id).sort(),[x.id,x2.id].sort());
});

test('open claude 过滤用户前台 Claude：1 个后台 + 1 个前台直接选中，2 个后台列出候选并支持 open.candidates',async t=>{
  const {store,broker,c,x,claude}=fixture(t);
  (claude as any).handle=async(id:string)=>id;

  store.pair(c.id,x.id);

  const dir2=path.resolve('/bg-claude-1');
  const cBg1=store.register(registration('claude','bg-c1',{cwd:dir2,name:'后台 Claude 1'}));
  const xBg1=store.register(registration('codex','bg-x1',{cwd:dir2,name:'搭档 Codex 1'}));
  store.updatePeer(cBg1.id,{owner:'nxbridge'});
  store.pair(cBg1.id,xBg1.id);


  const one=await broker.dispatch('open',{host:'claude'}) as {peer:{id:string};leaseId?:string};
  assert.equal(one.peer.id,cBg1.id);
  await broker.dispatch('open.return',{peer_id:cBg1.id,session_id:cBg1.sessionId!,lease_id:one.leaseId!,foreground_outcome:'not_started'});


  const claudeCand=await broker.dispatch('open.candidates',{cwd:dir2,host:'claude',include_all:true}) as {candidates:{member_id:string;partner_name:string}[]};
  assert.deepEqual(claudeCand.candidates.map(row=>row.member_id),[cBg1.id]);
  assert.equal(claudeCand.candidates[0]!.partner_name,'Codex「搭档 Codex 1」');


  const dir3=path.resolve('/bg-claude-2');
  const cBg2=store.register(registration('claude','bg-c2',{cwd:dir3,name:'后台 Claude 2'}));
  const xBg2=store.register(registration('codex','bg-x2',{cwd:dir3,name:'搭档 Codex 2'}));
  store.updatePeer(cBg2.id,{owner:'nxbridge'});
  store.pair(cBg2.id,xBg2.id);

  await assert.rejects(broker.dispatch('open',{host:'claude',interrupt:true}),err=>{
    const message=(err as {code?:string;message?:string}).message??'';
    assert.equal((err as {code?:string}).code,'target_required');
    assert.ok(message.startsWith('有多个可切到前台的后台成员，请运行下面其中一条命令：\n'));
    assert.ok(message.includes(`后台 Claude 1（Claude） · ${dir2} · nxbridge open claude --member ${cBg1.id} --interrupt`));
    assert.ok(message.includes(`后台 Claude 2（Claude） · ${dir3} · nxbridge open claude --member ${cBg2.id} --interrupt`));
    assert.ok(!message.includes(c.id),'用户前台 Claude 不应出现在候选里');
    return true;
  });


  await assert.rejects(broker.dispatch('codex.restart.target',{}),err=>{
    const message=(err as {code?:string;message?:string}).message??'';
    assert.equal((err as {code?:string}).code,'target_required');
    assert.ok(message.startsWith('有多个可操作的成员，请运行下面其中一条命令：\n'));
    assert.ok(message.includes(`nxbridge restart codex --member ${x.id}`));
    return true;
  });
  await assert.rejects(broker.dispatch('partner.profile',{action:'get',host:'codex'}),err=>{
    const message=(err as {code?:string;message?:string}).message??'';
    assert.equal((err as {code?:string}).code,'target_required');
    assert.ok(message.startsWith('有多个可操作的成员，请运行下面其中一条命令：\n'));
    assert.ok(message.includes(`nxbridge partner-profile codex --member ${x.id}`));
    return true;
  });
});

test('openTarget 在非 TTY 下不重复打印候选列表，且无启用搭档时不拼出“↔ 房间”',async()=>{
  const written:string[]=[];
  const result={
    reason:'background' as const,
    candidates:[
      {member_id:'m1',name:'Codex',partner_name:'Claude「主窗口」、Gemini「Gemini」',session_id:'s1',cwd:'C:\\work\\a'},
      {member_id:'m2',name:'后端',partner_name:'',session_id:'s2',cwd:'C:\\work\\b'},
    ],
  };
  await assert.rejects(selectOpenCandidate('codex',result,{isTty:false,write:text=>written.push(text)}),err=>{
    const message=(err as {code?:string;message?:string}).message??'';
    assert.equal((err as {code?:string}).code,'open_selection_required');
    assert.ok(message.includes('这个项目有多个可切到前台的后台 Codex，请运行下面其中一条命令：'));
    assert.ok(message.includes('Codex「Codex」 ↔ Claude「主窗口」、Gemini「Gemini」 · C:\\work\\a · nxbridge open codex --member m1'));
    assert.ok(message.includes('Codex「后端」 · C:\\work\\b · nxbridge open codex --member m2'));
    assert.ok(!message.includes('↔ 房间'));
    return true;
  });
  assert.equal(written.length,0,'非 TTY 下不得先向 stdout 重复打印列表');

  const picked=await selectOpenCandidate('codex',result,{isTty:true,write:text=>written.push(text),prompt:async()=>'2'});
  assert.deepEqual(picked,{peer_id:'m2'});
  assert.equal(written.length,1);
});

test('nxbridge status 显示成员 ID 和统一的转前台命令，且不泄漏到窗口内状态、不重复启动重试、不给前台/关闭/暂停成员显示',t=>{
  const {store,broker,c,x}=fixture(t);
  store.updatePeer(x.id,{owner:'nxbridge'});
  store.pair(c.id,x.id);
  const pairText=formatGlobalStatus(broker.status());
  assert.ok(pairText.includes(`ID ${c.id}`));
  assert.ok(pairText.includes(`ID ${x.id}`));
  assert.ok(pairText.includes(` · 转前台：nxbridge open codex --member ${x.id}`));
  assert.ok(!pairText.includes('后台；转前台：'));


  const inWindow=formatStatus(broker.status({host:'claude',sessionId:'c',callId:'s1'}));
  assert.ok(!inWindow.includes('转前台：'));
  assert.ok(!inWindow.includes(`ID ${x.id}`));


  const retryText=formatGlobalStatus({
    pairs:[{id:'p1',claude:'c1',codex:'x1',paused:false,pending:0}],
    peers:[
      {id:'c1',name:'Claude',host:'claude',kind:'root',owner:'user',state:'ready',cwd:'C:\\work\\p',enabled:true},
      {id:'x1',name:'Codex',host:'codex',kind:'root',owner:'nxbridge',state:'offline',cwd:'C:\\work\\p',enabled:true,launchFailure:{code:'launch_owner_unverified',message:'需要重试'}},
    ],
    messages:[],questions:[],capabilities:{},
  });
  assert.equal(retryText.split('nxbridge open codex --member x1').length-1,1);
  assert.ok(!retryText.includes('转前台：'));


  const suppressedPair=formatGlobalStatus({
    pairs:[
      {id:'p-paused',claude:'cp',codex:'xp',paused:true,pending:0},
      {id:'p-fg',claude:'cf',codex:'xf',paused:false,pending:0},
      {id:'p-off',claude:'co',codex:'xo',paused:false,pending:0},
    ],
    peers:[
      {id:'cp',name:'Claude',host:'claude',kind:'root',owner:'user',state:'ready',cwd:'C:\\work\\p',enabled:true},
      {id:'xp',name:'Codex',host:'codex',kind:'root',owner:'nxbridge',state:'ready',cwd:'C:\\work\\p',enabled:true},
      {id:'cf',name:'Claude',host:'claude',kind:'root',owner:'user',state:'ready',cwd:'C:\\work\\p',enabled:true},
      {id:'xf',name:'Codex',host:'codex',kind:'root',owner:'nxbridge',state:'ready',cwd:'C:\\work\\p',enabled:true,in_foreground:true},
      {id:'co',name:'Claude',host:'claude',kind:'root',owner:'user',state:'ready',cwd:'C:\\work\\p',enabled:true},
      {id:'xo',name:'Codex',host:'codex',kind:'root',owner:'nxbridge',state:'ready',cwd:'C:\\work\\p',enabled:false},
    ],
    messages:[],questions:[],capabilities:{},
  });
  assert.ok(!suppressedPair.includes('转前台：'));


  const roomText=formatGlobalStatus({
    pairs:[],
    rooms:[
      {id:'room-1',kind:'room',paused:false,members:[
        {member_id:'c1',name:'Claude',host:'claude',state:'ready',enabled:true,user_window:'here'},
        {member_id:'x1',name:'Codex',host:'codex',state:'busy',enabled:true,user_window:'background'},
        {member_id:'c2',name:'bg-claude',host:'claude',state:'busy',enabled:true,user_window:'background'},
        {member_id:'x2',name:'taken-codex',host:'codex',state:'ready',enabled:true,user_window:'here'},
        {member_id:'x3',name:'off-codex',host:'codex',state:'ready',enabled:false},
        {member_id:'x4',name:'failed-codex',host:'codex',state:'offline',enabled:true,launch_failure:{code:'session_unverified'}},
        {member_id:'g1',name:'Gemini',host:'agy',state:'ready',enabled:true},
      ]},
      {id:'room-paused',kind:'room',paused:true,members:[
        {member_id:'xp2',name:'Codex',host:'codex',state:'ready',enabled:true},
      ]},
    ],
    peers:[
      {id:'c1',name:'Claude',host:'claude',kind:'root',owner:'user',sessionId:'s1',cwd:'C:\\work\\p',state:'ready'},
      {id:'x1',name:'Codex',host:'codex',kind:'root',owner:'nxbridge',sessionId:'s2',cwd:'C:\\work\\p',state:'busy'},
      {id:'c2',name:'bg-claude',host:'claude',kind:'root',owner:'nxbridge',sessionId:'s3',cwd:'C:\\work\\p',state:'busy'},
      {id:'x2',name:'taken-codex',host:'codex',kind:'root',owner:'nxbridge',sessionId:'s4',cwd:'C:\\work\\p',state:'ready',in_foreground:true},
      {id:'x3',name:'off-codex',host:'codex',kind:'root',owner:'nxbridge',sessionId:'s5',cwd:'C:\\work\\p',state:'ready',enabled:false},
      {id:'x4',name:'failed-codex',host:'codex',kind:'root',owner:'nxbridge',sessionId:'s8',cwd:'C:\\work\\p',state:'offline'},
      {id:'g1',name:'Gemini',host:'agy',kind:'root',owner:'nxbridge',sessionId:'s6',cwd:'C:\\work\\p',state:'ready'},
      {id:'xp2',name:'Codex',host:'codex',kind:'root',owner:'nxbridge',sessionId:'s7',cwd:'C:\\work\\p',state:'ready'},
    ],
    messages:[],questions:[],capabilities:{},
  });
  assert.ok(roomText.includes('房间 1（room-1） · C:\\work\\p'));
  assert.ok(roomText.includes('成员（窗口）：Claude · 就绪 · ID c1\n'));
  assert.ok(roomText.includes('成员（后台）：Codex · 工作中 · ID x1 · 转前台：nxbridge open codex --member x1\n'));
  assert.ok(roomText.includes('成员（后台）：bg-claude（Claude） · 工作中 · ID c2 · 转前台：nxbridge open claude --member c2 --interrupt\n'));
  assert.ok(!roomText.includes('nxbridge open codex --member x2'));
  assert.ok(!roomText.includes('nxbridge open codex --member x3'));
  assert.ok(!roomText.includes('nxbridge open codex --member x4'));
  assert.ok(!roomText.includes('nxbridge open codex --member xp2'));
  assert.doesNotMatch(roomText,/nxbridge open agy/);


  const childActive=formatGlobalStatus({
    pairs:[{id:'pc1',claude:'cc1',codex:'xc1',paused:false,pending:0}],
    peers:[
      {id:'cc1',name:'Claude',host:'claude',kind:'root',owner:'nxbridge',state:'ready',cwd:'C:\\work\\p',enabled:true,backgroundMode:'child',takeoverCommand:'nxbridge open claude --member cc1'},
      {id:'xc1',name:'Codex',host:'codex',kind:'root',owner:'user',state:'ready',cwd:'C:\\work\\p',enabled:true},
    ],
    messages:[],questions:[],capabilities:{},
  });
  assert.ok(childActive.includes(' · 托管子进程；转前台：nxbridge open claude --member cc1'));
  assert.ok(!childActive.includes('；接管：'));

  const childSuppressed=formatGlobalStatus({
    pairs:[
      {id:'pc2',claude:'cc2',codex:'xc2',paused:true,pending:0},
      {id:'pc3',claude:'cc3',codex:'xc3',paused:false,pending:0},
      {id:'pc4',claude:'cc4',codex:'xc4',paused:false,pending:0},
    ],
    peers:[
      {id:'cc2',name:'Claude',host:'claude',kind:'root',owner:'nxbridge',state:'ready',cwd:'C:\\work\\p',enabled:true,backgroundMode:'child',takeoverCommand:'nxbridge open claude --member cc2'},
      {id:'xc2',name:'Codex',host:'codex',kind:'root',owner:'user',state:'ready',cwd:'C:\\work\\p',enabled:true},
      {id:'cc3',name:'Claude',host:'claude',kind:'root',owner:'nxbridge',state:'ready',cwd:'C:\\work\\p',enabled:false,backgroundMode:'child',takeoverCommand:'nxbridge open claude --member cc3'},
      {id:'xc3',name:'Codex',host:'codex',kind:'root',owner:'user',state:'ready',cwd:'C:\\work\\p',enabled:true},
      {id:'cc4',name:'Claude',host:'claude',kind:'root',owner:'nxbridge',state:'ready',cwd:'C:\\work\\p',enabled:true,backgroundMode:'child',worker:{phase:'user'},takeoverCommand:'nxbridge open claude --member cc4'},
      {id:'xc4',name:'Codex',host:'codex',kind:'root',owner:'user',state:'ready',cwd:'C:\\work\\p',enabled:true},
    ],
    messages:[],questions:[],capabilities:{},
  });
  assert.ok(!childSuppressed.includes('转前台：'));
});

test('无可用后台成员时，open 对关闭、前台、混合与零后台情形都给出准确原因和可执行下一步',async t=>{
  const {store,broker,c,x}=fixture(t);
  store.pair(c.id,x.id);

  await assert.rejects(broker.dispatch('open',{host:'codex'}),err=>{
    assert.equal((err as {code?:string}).code,'unpaired');
    assert.match((err as {message?:string}).message??'',/nxbridge status/);
    return true;
  });


  const dir2=path.resolve('/off-two');
  const c2=store.register(registration('claude','off-c2',{cwd:dir2,name:'Claude 2'}));
  const x2=store.register(registration('codex','off-x2',{cwd:dir2,name:'后台 Codex 2',endpoint:{mode:'app-server',address:'unix://off-2',epoch:'off-x2',pid:process.pid,procStart:'off-2'}}));
  store.pair(c2.id,x2.id);
  store.updatePeer(x.id,{owner:'nxbridge',enabled:false});
  store.updatePeer(x2.id,{owner:'nxbridge',enabled:false});
  await assert.rejects(broker.dispatch('open',{host:'codex'}),err=>{
    const message=(err as {code?:string;message?:string}).message??'';
    assert.equal((err as {code?:string}).code,'member_disabled');
    assert.ok(message.includes(`nxbridge on codex --member ${x.id}`));
    assert.ok(message.includes(`nxbridge on codex --member ${x2.id}`));
    assert.ok(!message.includes('nxbridge open codex'));
    return true;
  });


  const ep1=store.endpoint(x.id)!;
  const b1=store.bindings.activate({host:'codex',configHome:path.resolve('/fg-cfg-1'),pid:process.pid,procStart:'fg-1'},x.id,x.sessionId!,'verified');
  store.saveEndpoint({...ep1,bindingEpoch:b1.epoch,pid:b1.pid,procStart:b1.procStart,processKind:'foreground'});
  store.updatePeer(x.id,{enabled:true});
  await assert.rejects(broker.dispatch('open',{host:'codex'}),err=>{
    const message=(err as {code?:string;message?:string}).message??'';
    assert.equal((err as {code?:string}).code,'foreground_active');
    assert.ok(message.includes(`ID ${x.id}`));
    assert.ok(message.includes(`nxbridge on codex --member ${x2.id}`));
    return true;
  });
  assert.equal((broker as any).takeovers.get(x.id),undefined,'不得建立接管租约');


  const ep2=store.endpoint(x2.id)!;
  const b2=store.bindings.activate({host:'codex',configHome:path.resolve('/fg-cfg-2'),pid:process.pid,procStart:'fg-2'},x2.id,x2.sessionId!,'verified');
  store.saveEndpoint({...ep2,bindingEpoch:b2.epoch,pid:b2.pid,procStart:b2.procStart,processKind:'foreground'});
  store.updatePeer(x2.id,{enabled:true});
  await assert.rejects(broker.dispatch('open',{host:'codex'}),err=>{
    const message=(err as {code?:string;message?:string}).message??'';
    assert.equal((err as {code?:string}).code,'foreground_active');
    assert.ok(message.includes('所有后台 Codex 都已切到前台窗口'));
    assert.ok(message.includes(`ID ${x.id}`));
    assert.ok(message.includes(`ID ${x2.id}`));
    return true;
  });


  store.unpair(store.pairFor(c2.id)!.id);
  await assert.rejects(broker.dispatch('open',{host:'codex'}),err=>{
    const message=(err as {code?:string;message?:string}).message??'';
    assert.equal((err as {code?:string}).code,'foreground_active');
    assert.ok(message.includes(`ID ${x.id}`));
    return true;
  });
  assert.equal((broker as any).takeovers.get(x.id),undefined,'无租约的前台窗口不得落入打开流程');
});

test('Phase 1: CLI-5 全局状态不用本窗口/搭档标签，CLI-17 同名成员带目录与短 ID，P0-3 房间成员 pause/resume 给出 room 命令',async t=>{
  const {store,broker,c,x}=fixture(t);
  store.updatePeer(x.id,{owner:'nxbridge'});
  store.pair(c.id,x.id);
  const globalText=formatGlobalStatus(broker.status());
  assert.doesNotMatch(globalText,/本窗口：|搭档：/);
  assert.match(globalText,/Claude（窗口）：/);
  assert.match(globalText,/Codex（后台）：/);

  const inWindow=formatStatus(broker.status({host:'claude',sessionId:'c',callId:'s-win'}));
  assert.match(inWindow,/本窗口：/);
  assert.match(inWindow,/搭档：/);


  const dupGlobal=formatGlobalStatus({
    pairs:[],
    peers:[
      {id:'aaaaaaaa-1111',name:'Codex',host:'codex',cwd:'C:\\work\\proj-alpha',owner:'nxbridge',state:'ready'},
      {id:'bbbbbbbb-2222',name:'Codex',host:'codex',cwd:'C:\\work\\proj-beta',owner:'nxbridge',state:'ready'},
    ],
    messages:[],questions:[],
    capabilities:{
      integrationIssues:[
        {scope:'runtime',code:'hooks_refresh_pending',peerId:'aaaaaaaa-1111',state:'waiting_idle',retry_command:'nxbridge restart codex --member aaaaaaaa-1111'},
        {scope:'runtime',code:'hooks_refresh_pending',peerId:'bbbbbbbb-2222',state:'waiting_idle',retry_command:'nxbridge restart codex --member bbbbbbbb-2222'},
      ],
    },
  });
  assert.ok(dupGlobal.includes('后台 Codex「Codex（proj-alpha · aaaaaaaa）」：'));
  assert.ok(dupGlobal.includes('后台 Codex「Codex（proj-beta · bbbbbbbb）」：'));


  const cRoom=store.register(registration('claude','cr',{name:'Claude',cwd:path.resolve('/r')}));
  const xRoom=store.register(registration('codex','xr',{name:'Codex',cwd:path.resolve('/r')}));
  const gRoom=store.register(registration('agy','gr',{name:'Gemini',cwd:path.resolve('/r')}));
  store.updatePeer(xRoom.id,{owner:'nxbridge',state:'ready'});
  store.updatePeer(gRoom.id,{owner:'nxbridge',state:'ready'});

  store.saveEndpoint({...store.endpoint(xRoom.id)!,managedSessionId:xRoom.sessionId!});
  const room=store.rooms.create([cRoom.id,xRoom.id,gRoom.id]);
  broker.enableRooms();
  const liveRoomStatus=formatStatus(broker.status({host:'claude',sessionId:'cr',callId:'s-room'}));
  assert.ok(liveRoomStatus.startsWith(`房间（3 人 · ${room.id}）\n`),liveRoomStatus);
  assert.ok(liveRoomStatus.includes(`本窗口：Claude · 就绪 · ID ${cRoom.id}\n`),liveRoomStatus);
  assert.ok(liveRoomStatus.includes(`成员（后台）：Codex · 就绪 · ID ${xRoom.id} · 转前台：nxbridge open codex --member ${xRoom.id}\n`),liveRoomStatus);
  assert.ok(liveRoomStatus.includes(`成员（后台）：Gemini · 就绪 · ID ${gRoom.id}`),liveRoomStatus);
  assert.doesNotMatch(liveRoomStatus,/nxbridge open agy/);
  await assert.rejects(broker.dispatch('resume',{peer_id:cRoom.id}),(err:any)=>{
    assert.equal(err?.code,'room_member_not_pair');
    assert.ok(err.message.includes(`nxbridge room resume --room ${room.id}`));
    assert.ok(err.message.includes(`nxbridge room leave --room ${room.id} --member ${cRoom.id}`));
    assert.match(err.message,/独立终端/);
    assert.ok(err.model_message.includes(room.id));assert.ok(err.model_message.includes(cRoom.id));
    return true;
  });
});
