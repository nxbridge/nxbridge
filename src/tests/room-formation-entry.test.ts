import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {ElicitRequestSchema,type ElicitRequest,type ElicitResult} from '@modelcontextprotocol/sdk/types.js';
import {serveMcp} from '../integration/mcp/server.js';
import {roomAdminArgs,roomCommandArgs,runRoomAdmin,runRoomCommand} from '../app/commands/room-command.js';
import {BrokerSession,type brokerCall} from '../ipc/ipc.js';
import {RpcClient} from '../ipc/rpc.js';
import {BridgeError} from '../shared/errors.js';
import type {RoomFormationPlan,RoomFormationReceipt} from '../shared/room-formation.js';
import {temporary} from './support/temporary.js';
import {formationReceiptModel,formationReceiptText} from '../integration/room-formation-view.js';
import {confirmFormation,type FormationRpc} from '../integration/room-formation-confirm.js';

const actor={host:'codex',sessionId:'root',memberId:'member',callId:'tool-call',binding:{key:'window',epoch:'current'}} as const;
const plan:RoomFormationPlan={plan_id:'plan',version:1,expires_at:Date.now()+600000,status:'pending',slots:[
  {slot_id:'codex',host:'codex',mode:'self',candidates:[]},
  {slot_id:'claude',host:'claude',mode:'choose',candidates:[
    {key:'attach-a',kind:'attach',facts:{name:'窗口甲',owner:'user',cwd:'C:\\工作\\项目'}},
    {key:'new-a',kind:'new',facts:{name:'Claude',owner:'nxbridge',model:'claude-sonnet-4-6'}},
  ]},
  {slot_id:'agy',host:'agy',mode:'choose',candidates:[
    {key:'restore-g',kind:'restore',facts:{name:'模型乙',owner:'nxbridge'}},
    {key:'new-g',kind:'new',facts:{name:'Gemini',owner:'nxbridge'}},
  ]},
]};
const receipt:RoomFormationReceipt={plan_id:plan.plan_id,version:plan.version,status:'committed',room_id:'room',
  members:[{slot_id:'codex',name:'Codex',host:'codex',kind:'self',activation:'live'},
    {slot_id:'claude',name:'窗口甲',host:'claude',kind:'attach',activation:'live'},
    {slot_id:'agy',name:'Gemini',host:'agy',kind:'new',activation:'starting'}],
  draft_sent:false,draft_message_id:'saved-original'};
const meta={threadId:'root',sessionId:'root',callId:actor.callId};

type Call={method:string;params:Record<string,any>};
function brokerFixture(options:{initial?:RoomFormationPlan;legacy?:boolean;unsupported?:boolean;changed?:boolean;
  pendingDraft?:boolean;pendingPlan?:boolean;superseded?:boolean;notReady?:number;deferred?:boolean}={}){
  const calls:Call[]=[];
  let current=options.initial??plan,commits=0,notReady=options.notReady??0;
  const call=(async(method:string,params:Record<string,any>={},_options?:unknown)=>{
    if(method==='mcp.register')return{id:actor.memberId,kind:'root',binding:actor.binding};
    if(method==='launch.capture'||method==='messages.pending-hint')return{};
    calls.push({method,params});
    switch(method){
      case'ping':return{capabilities:{room:true,...(options.legacy?{}:{formation:1}),...(options.deferred?{formation_queue:true}:{})}};
      case'send':return{status:'formation_required',plan:current,...(options.pendingDraft||options.pendingPlan?
        {reason_code:'formation_pending',pending_plan:true,...(options.pendingDraft?{pending_draft:true}:{})}:{})};
      case'pair.code':return{status:'legacy'};
      case'room.formation.origin':return actor;
      case'room.formation.prepare':
        if(options.unsupported)throw new BridgeError('unknown_method','旧协调器');
        return current;
      case'room.formation.get':return current;
      case'room.formation.refresh':
        return current={...current,version:current.version+1,slots:current.slots.map(slot=>({...slot,
          candidates:slot.candidates.map(candidate=>({...candidate,key:candidate.key+'-fresh'}))}))};
      case'room.formation.form':return{plan_id:current.plan_id,version:current.version,plan:current,
        lease_id:'private-lease-'+current.version,expires_at:current.expires_at};
      case'room.formation.release':return current;
      case'room.formation.cancel':return current={...current,status:'cancelled'};
      case'room.formation.commit':
        if(notReady>0){
          notReady--;
          throw Object.assign(new BridgeError('formation_candidate_not_ready','所选窗口不可用'),{user_text:'窗口甲还没换上新规则。'});
        }
        if(options.changed&&++commits===1)throw new BridgeError('formation_changed','候选已经变化');
        if(options.superseded){
          current={...current,status:'committed',receipt};
          throw new BridgeError('formation_lease_changed','另一原生表单已提交');
        }
        return{...receipt,version:current.version,...(options.pendingPlan&&!options.pendingDraft?{draft_message_id:undefined}:{})};
      default:throw new BridgeError('unknown_method','未知夹具方法');
    }
  }) as typeof brokerCall;
  return{call,calls,methods:()=>calls.filter(call=>call.method.startsWith('room.formation.')).map(call=>call.method.split('.').at(-1))};
}

async function mcpFixture(t:TestContext,handler?:(request:ElicitRequest)=>ElicitResult|Promise<ElicitResult>,fixture=brokerFixture()){
  const home=temporary(t),connection=new BrokerSession(home),rpc=new RpcClient(()=>{},()=>{});
  t.mock.method(connection,'connect',async()=>rpc);
  t.mock.method(connection,'request',fixture.call);
  const [local,remote]=InMemoryTransport.createLinkedPair();
  const server=await serveMcp('codex',{connection,transport:remote,codexRuntime:Promise.resolve({pid:process.pid,procStart:'fixture',appServer:true,managedDaemon:false})});
  const client=new Client({name:'formation-test',version:'1'},{capabilities:handler?{elicitation:{form:{}}}:{}});
  if(handler)client.setRequestHandler(ElicitRequestSchema,handler);
  t.after(async()=>{await client.close();await server.close();rpc.close();});
  await client.connect(local);
  return{...fixture,client,invoke:async(name='send_message',args:Record<string,unknown>={message:'第一条消息'})=>{
    const result=await client.callTool({name,arguments:args,_meta:meta}) as {isError?:boolean;content:{text:string}[]};
    return{isError:result.isError,value:JSON.parse(result.content[0]!.text),text:result.content[0]!.text};
  }};
}

test('Codex 首次发信由一份原生表单收齐各宿主的选择，模型看不到租约',async t=>{
  const requests:ElicitRequest[]=[];
  const f=await mcpFixture(t,request=>{requests.push(request);return{action:'accept',content:{claude:'attach-a',agy:'new-g'}};});
  const tools=(await f.client.listTools()).tools;
  const choice=tools.find(tool=>tool.name==='choose_partner')!;
  assert.deepEqual(Object.keys(choice.inputSchema.properties??{}),['mode','plan_id','profiles']);
  const forged=await f.invoke('choose_partner',{plan_id:'plan',lease_id:'private-lease-1',selections:{claude:'attach-a'}});
  assert.equal(forged.isError,true);assert.equal(requests.length,0);assert.deepEqual(f.methods(),[]);
  const sent=await f.invoke();
  assert.equal(sent.isError,undefined);
  assert.equal(sent.value.status,'committed');assert.equal(sent.value.draft_message_id,'saved-original');assert.equal(sent.value.draft_sent,false);
  assert.equal(sent.value.send_outcome,'accepted');assert.equal(sent.value.message_id,'saved-original');assert.equal(sent.value.persisted,true);
  assert.doesNotMatch(sent.text,/private-lease/);
  assert.equal(requests.length,1);
  const form=requests[0]!.params;
  assert.equal(form.mode,'form');
  if(form.mode!=='form')return assert.fail('应使用原生表单');
  assert.deepEqual(form.requestedSchema.required,['claude','agy']);
  assert.ok(Object.values(form.requestedSchema.properties).every(field=>!('default' in field)));
  assert.deepEqual(f.methods(),['form','commit']);
  assert.deepEqual(f.calls.find(call=>call.method==='room.formation.commit')?.params,{actor,source:'mcp',
    plan_id:'plan',version:1,lease_id:'private-lease-1',selections:{claude:'attach-a',agy:'new-g'}});
  assert.equal(f.calls.filter(call=>call.method==='send').length,1);
});

for(const action of ['cancel','decline'] as const)test(`Codex 用户表单返回 ${action} 时保留对应的草稿状态`,async t=>{
  const f=await mcpFixture(t,()=>({action}));
  const result=await f.invoke();
  assert.equal(result.value.status,action==='cancel'?'formation_required':'formation_cancelled');
  assert.deepEqual(f.methods(),['form',action==='cancel'?'release':'cancel']);
  assert.doesNotMatch(result.text,/private-lease/);
});

test('候选变化后只刷新一次，并要求用户再次确认新的候选键',async t=>{
  let shown=0;
  const f=await mcpFixture(t,()=>{
    const tail=++shown===1?'':'-fresh';
    return{action:'accept',content:{claude:'attach-a'+tail,agy:'new-g'+tail}};
  },brokerFixture({changed:true}));
  const result=await f.invoke();
  assert.equal(result.value.status,'committed');
  assert.equal(shown,2);
  assert.deepEqual(f.methods(),['form','commit','release','get','refresh','form','commit']);
  const commits=f.calls.filter(call=>call.method==='room.formation.commit');
  assert.equal(commits[1]?.params.lease_id,'private-lease-2');
  assert.deepEqual(commits[1]?.params.selections,{claude:'attach-a-fresh',agy:'new-g-fresh'});
});

test('另一份原生表单已经提交时只读取原回执，旧表单不会抢回租约',async t=>{
  const f=await mcpFixture(t,()=>({action:'accept',content:{claude:'attach-a',agy:'new-g'}}),brokerFixture({superseded:true}));
  assert.equal((await f.invoke()).value.draft_message_id,'saved-original');
  assert.deepEqual(f.methods(),['form','commit','release','get']);
});

for(const repeats of [false,true])test(`等待新规则的候选仍可选，拒绝后只重新确认一次（再次拒绝：${repeats}）`,async t=>{
  const unready={...plan,slots:plan.slots.map(slot=>({...slot,candidates:slot.candidates.map(candidate=>candidate.key==='attach-a'?
    {...candidate,facts:{...candidate.facts,rules_ready:false}}:candidate)}))};
  let shown=0;
  const f=await mcpFixture(t,request=>{
    shown++;
    assert.equal(request.params.mode,'form');
    assert.match(JSON.stringify(request.params.requestedSchema),/尚未确认收到协作规则/);
    if(shown===2)assert.match(request.params.message,/窗口甲还没换上新规则/);
    return{action:'accept',content:shown===1?{claude:'attach-a',agy:'new-g'}:
      {claude:repeats?'attach-a-fresh':'new-a-fresh',agy:'new-g-fresh'}};
  },brokerFixture({initial:unready,notReady:repeats?2:1}));
  const result=await f.invoke();
  assert.equal(shown,2);
  assert.deepEqual(f.methods(),['form','commit','release','get','refresh','form','commit',...(repeats?['release']:[])]);
  assert.equal(result.value.status,repeats?'formation_required':'committed');
  if(repeats){
    assert.equal(result.value.reason,'candidate_not_ready');
    assert.match(result.value.message,/room not formed: a chosen session lacks current rules; plan kept; user may pick another option/);
  }
  assert.doesNotMatch(result.text,/private-lease|userText|user_text/);
});

test('确认旧待发消息的房间时明确说明新消息从未入队',async t=>{
  const f=await mcpFixture(t,request=>{
    assert.match(request.params.message,/这条新消息没有发出，也没有排队/);
    return{action:'accept',content:{claude:'attach-a',agy:'new-g'}};
  },brokerFixture({pendingDraft:true}));
  const {value}=await f.invoke();
  assert.equal(value.status,'formation_previous_draft');
  assert.equal(value.new_message_sent,false);assert.equal(value.new_message_queued,false);
  assert.equal(value.receipt.draft_message_id,'saved-original');
  assert.equal(value.send_outcome,'rejected');assert.equal(value.message_id,undefined);assert.equal(value.persisted,false);
  assert.match(value.message,/Earlier message saved-original/);
  assert.equal(f.calls.filter(call=>call.method==='send').length,1);
});

test('先有手动组房间计划时，完成该计划不会把本次发信当成草稿保存',async t=>{
  const f=await mcpFixture(t,request=>{
    assert.match(request.params.message,/有一个组房间计划还在等确认.*这条消息没有发出，也没有排队/);
    return{action:'accept',content:{claude:'attach-a',agy:'new-g'}};
  },brokerFixture({pendingPlan:true}));
  const {value}=await f.invoke();
  assert.equal(value.status,'formation_previous_plan');
  assert.equal(value.new_message_sent,false);assert.equal(value.new_message_queued,false);
  assert.equal(value.receipt.draft_message_id,undefined);
  assert.match(value.message,/Your latest message was neither sent nor queued. Send it again if still needed./);
  assert.doesNotMatch(value.message,/Earlier message/);
});

test('关闭此前手动计划的表单仍说明本次发信没有排队',async t=>{
  const f=await mcpFixture(t,()=>({action:'cancel'}),brokerFixture({pendingPlan:true}));
  const {value}=await f.invoke();
  assert.equal(value.pending_plan,true);assert.equal(value.pending_draft,undefined);
  assert.match(value.message,/latest message was neither sent nor queued/);
  assert.doesNotMatch(value.message,/earlier draft/);
  assert.deepEqual(f.methods(),['form','release']);
});

test('现代选择入口只传宿主设置，Codex 档位在 RPC 中映射为内部字段',async t=>{
  const f=await mcpFixture(t,undefined);
  const result=await f.invoke('choose_partner',{mode:'grow',profiles:{codex:{model:'gpt-6.2-sol',service_tier:'flex'},agy:{effort:0}}});
  assert.equal(result.value.reason,'unavailable');
  assert.deepEqual(f.calls.find(call=>call.method==='room.formation.prepare')?.params,
    {actor,mode:'grow',requested_profiles:{codex:{model:'gpt-6.2-sol',serviceTier:'flex'},agy:{effort:0}}});
});

test('无法渲染表单时提供原计划的终端入口，有任一不可用成员时不领取表单',async t=>{
  const missing=await mcpFixture(t);
  const result=await missing.invoke();
  assert.match(result.value.message,/nxbridge room form --member member --plan plan/);
  assert.deepEqual(missing.methods(),[]);
  const unavailable={...plan,slots:plan.slots.map(slot=>slot.host==='agy'?{...slot,mode:'unavailable' as const,candidates:[]}:slot)};
  const blocked=await mcpFixture(t,()=>assert.fail('无法组成完整房间时不打开表单'),brokerFixture({initial:unavailable}));
  assert.equal((await blocked.invoke()).value.reason,'blocked');
  assert.deepEqual(blocked.methods(),[]);
});

test('自动组房间回执不领取用户表单，旧协调器仅进入原配对入口',async t=>{
  const automatic=await mcpFixture(t,()=>assert.fail('自动组成的房间不需要表单'),brokerFixture({initial:{...plan,status:'committed',receipt}}));
  const result=await automatic.invoke('choose_partner',{});
  assert.equal(result.value.status,'committed');assert.deepEqual(automatic.methods(),['prepare']);
  for(const options of [{legacy:true},{unsupported:true}]){
    const old=await mcpFixture(t,undefined,brokerFixture(options));
    assert.equal((await old.invoke('choose_partner',{})).value.status,'legacy');
    assert.ok(old.calls.some(call=>call.method==='pair.code'));
  }
});

test('已授权的自动排队不会弹表单，后续请求可核对或取消原计划',async t=>{
  const queued={...plan,status:'queued' as const,reason_code:'waiting_rules',draft_pending:true as const};
  const automatic=await mcpFixture(t,()=>assert.fail('已排队的自动组房间无需表单'),brokerFixture({initial:queued,deferred:true}));
  const result=await automatic.invoke('choose_partner',{mode:'grow'});
  assert.equal(result.value.status,'queued');assert.deepEqual(automatic.methods(),['prepare']);
  assert.match(result.value.message,/automatically.*no action is needed/);
  assert.equal(automatic.calls.find(call=>call.method==='room.formation.prepare')?.params.actor.formationCapability,2);
  const after=await mcpFixture(t,()=>assert.fail('发信不得打开计划管理表单'),brokerFixture({initial:queued,deferred:true,pendingDraft:true}));
  const later=await after.invoke();
  assert.equal(later.value.status,'queued');assert.equal(later.value.new_message_queued,false);
  assert.deepEqual(after.methods(),[]);
  const manage=await mcpFixture(t,()=>({action:'accept',content:{action:'cancel'}}),brokerFixture({initial:queued,deferred:true}));
  assert.equal((await manage.invoke('choose_partner',{plan_id:'plan'})).value.status,'formation_cancelled');
  assert.deepEqual(manage.methods(),['get','form','cancel']);
});

for(const action of ['dismiss','decline','repick'] as const)test(`原生管理表单与后台提交同时发生时使用真实回执：${action}`,async()=>{
  const queued={...plan,status:'queued' as const,reason_code:'waiting_rules'},calls:string[]=[];
  const rpc:FormationRpc=async<T>(method:string):Promise<T>=>{
    calls.push(method);
    if(method==='room.formation.form')return{plan:queued,lease_id:'lease',expires_at:queued.expires_at} as T;
    return{...queued,status:'committed',receipt} as T;
  };
  const result=await confirmFormation(queued,rpc,'mcp',async()=>({action}));
  assert.equal(result.plan.status,'committed');assert.equal(result.receipt,receipt);
  assert.deepEqual(calls,['room.formation.form',action==='dismiss'?'room.formation.release':'room.formation.cancel']);
});

test('终端沿用原计划，拒绝空白和越界编号，只用有效人工输入提交',async()=>{
  const terminal_origin={tty:true,pid:process.pid,procStart:'terminal'} as const;
  const f=brokerFixture(),input=['','3,1','1,2'],output:string[]=[];
  await runRoomCommand(roomCommandArgs(['form','--member','member','--plan','plan']),{origin:async()=>terminal_origin,call:f.call,
    terminal:{read:async()=>input.shift()!,write:line=>output.push(line)}});
  assert.deepEqual(f.methods(),['origin','get','form','commit']);
  const commit=f.calls.at(-1)!.params;
  assert.deepEqual(commit.terminal_origin,terminal_origin);
  assert.deepEqual(commit.selections,{claude:'attach-a',agy:'new-g'});
  assert.ok(output.some(value=>value.includes('你的消息已保存，等待成员接收。')));
  assert.ok(output.every(value=>!value.includes('private-lease')));
});

for(const dismiss of [true,false])test(`终端${dismiss?'关闭':'明确取消'}只结算当前租约`,async()=>{
  const terminal_origin={tty:true,pid:process.pid,procStart:'terminal'} as const,f=brokerFixture();
  await runRoomCommand(roomCommandArgs(['grow','--member','member']),{origin:async()=>terminal_origin,call:f.call,
    terminal:{read:async()=>{if(dismiss)throw new DOMException('终端关闭','AbortError');return 'q';},write:()=>{}}});
  assert.deepEqual(f.methods(),['origin','prepare','form',dismiss?'release':'cancel']);
  const end=f.calls.at(-1)!.params;
  assert.equal(end.lease_id,'private-lease-1');assert.equal(end.version,undefined);
  assert.equal(end.terminal_origin,dismiss?undefined:terminal_origin);
});

const adminOrigin={tty:true,pid:process.pid,procStart:'real-terminal'} as const;
function roomAdminFixture(status:unknown,writeError?:BridgeError){
  const calls:{method:string;params:unknown;write:boolean}[]=[];
  const call=(async(method:string,params:unknown,options?:{mutation?:boolean})=>{
    calls.push({method,params,write:options?.mutation===true});
    if(method==='status')return status;
    if(writeError)throw writeError;
    return{id:'room-a',revision:4};
  }) as typeof brokerCall;
  return{calls,run:(...args:string[])=>runRoomAdmin(roomAdminArgs(args),adminOrigin,call)};
}

test('房间管理命令提交明确成员和已读取版本，只带独立终端证明',async()=>{
  const f=roomAdminFixture({rooms:[{id:'room-a',revision:3}],pairs:[]});
  assert.match(await f.run('create','--member','a','--member','b','--member','c'),/房间已创建.*版本 4/);
  assert.deepEqual(f.calls[0],{method:'room.create',params:{peer_ids:['a','b','c'],terminal_origin:adminOrigin},write:true});
  for(const action of ['join','leave','pause','resume','archive']){
    const peerParams=action==='join'||action==='leave'?['--member','c']:[];
    await f.run(action,'--room','room-a',...peerParams);
    assert.deepEqual(f.calls.slice(-2),[{method:'status',params:undefined,write:false},
      {method:'room.'+action,params:{room_id:'room-a',revision:3,terminal_origin:adminOrigin,
        ...(peerParams.length?{peer_id:'c'}:{})},write:true}]);
  }
});

test('房间管理拒绝无效参数、过期版本与不存在的房间，CAS 冲突时不重试',async()=>{
  for(const args of [
    ['create','--member','a'],['create','--member','a','--member','a'],['join','--room','room-a'],
    ['leave','--room','room-a','--member','a','--member','b'],['pause','--room','room-a','--member','a'],
    ['archive','--room','room-a','--revision','9007199254740992'],['resume','--room','room-a','--revision','0'],
  ])assert.throws(()=>roomAdminArgs(args),{code:'invalid_arguments'});
  const f=roomAdminFixture({rooms:[{id:'room-a',revision:3}]},new BridgeError('room_membership_changed','名单刚改变'));
  await assert.rejects(f.run('pause','--room','missing'),{code:'room_missing'});
  await assert.rejects(f.run('leave','--room','room-a','--member','a','--revision','2'),{code:'room_membership_changed'});
  assert.ok(f.calls.every(call=>!call.write));
  await assert.rejects(f.run('leave','--room','room-a','--member','a','--revision','3'),{code:'room_membership_changed'});
  assert.equal(f.calls.filter(call=>call.write).length,1);
  assert.equal(f.calls.at(-1)?.method,'room.leave');
});

test('可按旧配对的已知版本加入成员，退出和归档沿用原解除入口',async()=>{
  const f=roomAdminFixture({pairs:[{id:'pair-a',revision:2},{id:'old-pair'}]});
  await f.run('join','--room','pair-a','--member','c');
  assert.equal((f.calls.at(-1)?.params as {revision:number}).revision,2);
  for(const action of ['leave','archive']){
    await assert.rejects(f.run(action,'--room','pair-a',...(action==='leave'?['--member','a']:[])),/nxbridge unpair --pair pair-a/);
  }
  await assert.rejects(f.run('join','--room','old-pair','--member','c'),{code:'room_revision_required'});
  await f.run('join','--room','old-pair','--member','c','--revision','2');
  assert.equal(f.calls.filter(call=>call.write).length,2);
});

test('扩员回执列出已在房间里的成员：同宿主多成员靠名字区分，离线的说明消息先排队',()=>{
  const receipt:RoomFormationReceipt={plan_id:'p',version:1,status:'committed',room_id:'r',draft_sent:false,members:[
    {slot_id:'codex',member_id:'me',name:'Codex',host:'codex',kind:'self',activation:'live'},
    {member_id:'a',name:'旧窗口',host:'claude',kind:'retained',activation:'live'},
    {member_id:'b',name:'Claude',host:'claude',kind:'retained',activation:'queued'},
    {slot_id:'agy',member_id:'g',name:'Gemini',host:'agy',kind:'new',activation:'starting'}]};
  assert.equal(formationReceiptText(receipt),'已组成房间：Codex（本窗口）、Claude「旧窗口」（已在房间里）、Claude（已在房间里，消息先排队）、Gemini（新建，启动中）。');
  assert.equal(formationReceiptModel(receipt),'Room formed: Codex (codex, you), 旧窗口 (claude, retained, live), Claude (claude, retained, queued), Gemini (agy, new, starting).');
});
