import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {custodyAddress,custodyPrepareSchema,CUSTODY_MANIFEST_ENTRY,CUSTODY_PROTOCOL} from '../broker/custody-protocol.js';
import {updateBroker} from '../install/setup-broker.js';
import {beginUpgradeRetry,canResumeUpgrade,readUpgradeRetry,saveUpgradeRetry,settleUpgradeRetry} from '../ipc/broker-upgrade-retry.js';
import {UPGRADE_HOLD_MS} from '../broker/upgrade-fence.js';
import {connectLocalRpc,localRpcServer,type brokerCall} from '../ipc/ipc.js';
import {RpcClient} from '../ipc/rpc.js';
import {ensureHome} from '../ipc/home.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import {upgradeFixture} from './support/broker-upgrade-fixture.js';
import {custodyPrepareRejected,custodyUpdaterUnconfirmed} from '../shared/custody-rejection.js';
import {brokerUpdateDiagnostics,brokerUpdateFailure} from '../install/broker-update-diagnostics.js';
import {currentStartupToken,reserveBrokerStartup} from '../broker/broker-startup.js';
import {acquireBrokerOwner,type BrokerOwner} from '../broker/broker-owner.js';
import {processIdentity} from '../process/process.js';
import {differentGeneration} from './support/process-generation.js';
import {temporary} from './support/temporary.js';

const candidate={owner:'nxbridge-publish-v1' as const,buildId:'0.1.1-123456789abc',version:'0.1.1',files:{[CUSTODY_MANIFEST_ENTRY]:'fixture'},dependencies:{}};
const old={pid:2147483646,runtime:{generation:'old',buildId:'0.1.1-2441d4ab28d8'}};
const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

for(const scenario of ['暂缓','停派中','上次的停派','撤销','同版本新待办','停用','旧服务换代','结果不确定','超时','待办撤销后超时','目标缺失'])test('私有交接区分暂缓、待核实和失效的升级目标，'+scenario,async t=>{
  const f=await upgradeFixture(t,false,candidate.buildId),updateId='aabbccdd11005566',ticket='5'.repeat(64);
  const identity=await processIdentity(process.pid);
  const hold=scenario==='停派中'?f.pending:scenario==='上次的停派'?{...f.pending,createdAt:f.pending.createdAt-1}:undefined;
  const serving={pid:identity.pid,runtime:{...old.runtime,generation:identity.startedAt},handoff:{protocol:CUSTODY_PROTOCOL,
    ...(hold?{busyPreflight:true,upgradeHold:hold}:{})}};
  if(scenario!=='目标缺失')writeFileSync(f.entry,'');
  f.publish();f.record();
  let seals=0;
  const server=localRpcServer(ticket,async method=>{
    if(method==='status')return{phase:'closed'};
    if(method==='abort')return{};
    assert.equal(method,'seal');seals++;
    if(scenario.includes('撤销'))writeFileSync(f.stateFile,'{}');
    if(scenario.includes('超时'))throw new BridgeError('timeout','原服务未及时确认');
    if(scenario==='同版本新待办')writeFileSync(f.stateFile,JSON.stringify({brokerUpgradePending:{...f.pending,createdAt:f.pending.createdAt+1}}));
    if(scenario==='停用')f.record(true);
    throw new DeliveryError('handoff_busy','尚在处理原生操作',scenario==='结果不确定');
  },true);
  await server.listen(custodyAddress(f.home,updateId));
  const broker=(async(method,raw,options)=>{
    assert.ok(!options?.reserved);
    if(method==='broker.handoff.prepare'){
      const {protocol,expected,updater,buildId}=custodyPrepareSchema.parse(raw);
      return{protocol,expected,updater,buildId,updateId,ticket,expiresAt:Date.now()+30000};
    }
    assert.equal(method,'ping');
    return seals&&scenario==='旧服务换代'?{...serving,runtime:{...serving.runtime,generation:'new'}}:serving;
  }) as typeof brokerCall;
  try{
    const result=await updateBroker(f.home,candidate,broker,undefined,undefined,{pending:f.pending,
      onLegacyCleared:()=>assert.fail('暂缓或失败不得清除待办')});
    assert.equal(seals,1);assert.equal(result.restarted,false);
    assert.equal(result.brokerUpgradePending,scenario==='暂缓'||hold?true:undefined);
    assert.equal(result.legacySeal,hold?undefined:true);
    assert.equal(result.upgradeHeld,scenario==='停派中'?true:undefined);
    assert.equal(result.brokerUpgradeUnconfirmed,scenario==='结果不确定'||scenario.includes('超时')?true:undefined);
    const automatic=hold||['暂缓','结果不确定','超时'].includes(scenario);
    assert.equal(result.failure?.code,automatic?undefined:scenario.includes('超时')?'timeout':'handoff_busy');
    assert.equal(result.retryCommand,undefined);
  }finally{await server.close();}
});

for(const issue of ['上次交接未结束','准备回执丢失','准备时换代','明确拒绝'])test('准备阶段仅对同一个仍有效的升级自动接续，'+issue,async t=>{
  const f=await upgradeFixture(t,false,candidate.buildId);
  writeFileSync(f.entry,'');f.publish();f.record();
  let prepares=0;
  const broker=(async(method,_params,options)=>{
    assert.ok(!options?.reserved);
    if(method==='broker.handoff.prepare'){
      prepares++;
      if(issue==='准备回执丢失')throw new DeliveryError('timeout','准备结果未确认',true);
      if(issue==='明确拒绝')throw custodyPrepareRejected('candidate_unsupported');
      throw new DeliveryError('handoff_busy','已有交接');
    }
    assert.equal(method,'ping');
    const generation=prepares&&issue==='准备时换代'?'different':old.runtime.generation;
    return{pid:old.pid,runtime:{...old.runtime,generation},handoff:{protocol:CUSTODY_PROTOCOL}};
  }) as typeof brokerCall;
  const result=await updateBroker(f.home,candidate,broker,undefined,undefined,{pending:f.pending});
  assert.equal(prepares,1);assert.equal(result.restarted,false);
  const resumed=issue==='上次交接未结束'||issue==='准备回执丢失';
  assert.equal(result.legacySeal,undefined,'准备阶段还没有发送封存请求');
  assert.equal(result.brokerUpgradePending,undefined);
  assert.equal(result.brokerUpgradeUnconfirmed,resumed?true:undefined);
  assert.equal(result.failure?.code,resumed?undefined:issue==='明确拒绝'?'handoff_rejected':'handoff_busy');
});

test('旧版忙房间两次封存超时后连续明确拒绝，下一轮空闲停派内完成交接',async t=>{
  const f=await upgradeFixture(t,false,candidate.buildId),updateId='1029384756abcdef',ticket='3'.repeat(64);
  writeFileSync(f.entry,'');f.publish();f.record();
  const identity=await processIdentity(process.pid);

  let now=0,until=0,seals=0,starts=0;
  const server=localRpcServer(ticket,async method=>{
    if(method==='status')return{phase:'closed'};
    assert.equal(method,'seal');
    if(++seals<=2)throw new BridgeError('timeout','封存超时');
    if(now>=until)throw new DeliveryError('handoff_busy','仍在工作');
    return{phase:'sealed',offered:0};
  },true);
  await server.listen(custodyAddress(f.home,updateId));
  const broker=(async(method,params,options)=>{
    if(method==='broker.handoff.prepare'){
      const {protocol,expected,updater,buildId}=custodyPrepareSchema.parse(params);
      return{protocol,expected,updater,buildId,updateId,ticket,expiresAt:Date.now()+60000};
    }
    assert.equal(method,'ping');
    if(options?.reserved){
      assert.ok(options.custody);assert.ok(now<until);starts++;
      assert.equal(options.custody.startupToken,await currentStartupToken(f.home));
      assert.deepEqual(options.custody.descriptor.expected,{pid:identity.pid,startedAt:identity.startedAt});
      return{pid:identity.pid,runtime:{generation:'new',buildId:candidate.buildId}};
    }
    return{pid:identity.pid,runtime:{generation:identity.startedAt,buildId:'old'},handoff:{protocol:CUSTODY_PROTOCOL}};
  }) as typeof brokerCall;
  try{
    for(let i=0;i<11;i++){
      const saved=readUpgradeRetry(f.home,f.pending);
      if(i===10)until=now+UPGRADE_HOLD_MS;
      assert.ok(saved.retryAt-now<=30000);now=saved.retryAt;
      assert.ok(canResumeUpgrade(saved,'patrol',now));
      const claimed=beginUpgradeRetry(saved,now);
      saveUpgradeRetry(f.home,f.pending,claimed);
      const result=await updateBroker(f.home,candidate,broker,undefined,undefined,{pending:f.pending});
      assert.equal(result.restarted,i===10);
      if(result.restarted)break;
      const next=settleUpgradeRetry(claimed,result,now);
      assert.equal(next.legacy,i<2?i+1:0);
      saveUpgradeRetry(f.home,f.pending,next);
    }
    assert.equal(starts,1);assert.equal(seals,11);
  }finally{await server.close();}
});

test('控制面就绪后不等待后台连接，也不把认领中的路由计为保留或已接管',async t=>{
  const home=temporary(t);let calls=0;
  const broker=(async(_method,_params,options)=>{
    if(!calls++)throw Object.assign(Error('尚未运行'),{code:'ENOENT'});
    assert.ok(options?.reserved);
    return{pid:process.pid,runtime:{generation:'successor',buildId:candidate.buildId},
      handoff:{protocol:CUSTODY_PROTOCOL,used:true,transferred:1,held:2,pendingRoutes:3}};
  }) as typeof brokerCall;
  const result=await updateBroker(home,candidate,broker);
  assert.equal(calls,2);assert.equal(result.restarted,true);
  assert.deepEqual(result.handoff,{supported:true,used:true,transferred:1,held:2,pendingRoutes:3});
});

for(const changed of [false,true])test('首次就绪轮询用尽后只在原交接期限核验新写入者，换代='+changed,async t=>{
  const home=temporary(t),updateId='ffeeddccbbaa9988',ticket='7'.repeat(64);
  await ensureHome(home);
  let owner:BrokerOwner|undefined,starts=0,seals=0,polls=0,limit:number|undefined;
  const endpoint=localRpcServer(ticket,async method=>{
    assert.equal(method,'seal');seals++;
    return {phase:'sealed',offered:3};
  },true);
  await endpoint.listen(custodyAddress(home,updateId));
  const broker=(async(method,raw,options)=>{
    if(method==='broker.handoff.prepare'){
      const {protocol,expected,updater,buildId}=custodyPrepareSchema.parse(raw);
      return{protocol,expected,updater,buildId,updateId,ticket,expiresAt:Date.now()+30000};
    }
    assert.equal(method,'ping');
    if(options?.reserved){
      starts++;limit=options.deadline;
      owner=await acquireBrokerOwner(home,undefined,{buildId:candidate.buildId});
      owner.update('serving');
      throw new BridgeError('broker_start_failed','短轮询先于启动回补结束');
    }
    assert.equal(options?.start,false);
    if(!owner)return{...old,handoff:{protocol:CUSTODY_PROTOCOL}};
    if(options.deadline!==undefined){
      assert.equal(options.deadline,limit);
      if(++polls===1)throw new BridgeError('broker_timeout','管道正忙');
    }
    return{pid:owner.record.pid,runtime:{generation:changed?'other':owner.record.startedAt,buildId:candidate.buildId},
      handoff:{protocol:CUSTODY_PROTOCOL,used:true,transferred:1,held:1,pendingRoutes:1}};
  }) as typeof brokerCall;
  const result=await updateBroker(home,candidate,broker).finally(async()=>{owner?.release();await endpoint.close();});
  assert.deepEqual({starts,seals,polls},{starts:1,seals:1,polls:2});
  assert.equal(result.restarted,!changed);
  if(changed)assert.equal(result.failure?.code,'broker_changed');
  else assert.deepEqual(result.handoff,{supported:true,used:true,transferred:1,held:1,pendingRoutes:1});
});

test('旧入口的 ECONNREFUSED 不能单独启动协调器',async t=>{
  const home=temporary(t);let attempts=0;
  const error=Object.assign(Error('隔离入口拒绝连接'),{code:'ECONNREFUSED'});
  const broker=(async(_method,_params,options)=>{
    if(options?.reserved)attempts++;
    throw error;
  }) as typeof brokerCall;
  const result=await updateBroker(home,candidate,broker);
  assert.equal(result.failure?.code,'ECONNREFUSED');
  assert.equal(attempts,0);
});

test('更新复用发布入口前的同一预约，仅在旧写入者核验通过后解除启动限制',async t=>{
  const home=temporary(t),startup=await reserveBrokerStartup(home,await processIdentity(process.pid));
  let ambiguous=true,cleared=false,starts=0;
  const broker=(async(_method,_params,options)=>{
    assert.equal(await currentStartupToken(home),startup.token);
    if(!options?.reserved)throw Object.assign(Error('旧入口尚未就绪'),{code:ambiguous?'ECONNREFUSED':'ENOENT'});
    assert.equal(cleared,true);
    starts++;
    return{pid:process.pid,runtime:{generation:'new',buildId:candidate.buildId}};
  }) as typeof brokerCall;
  const options={startup,onLegacyCleared:()=>{assert.equal(cleared,false);cleared=true;}};
  try{
    assert.equal((await updateBroker(home,candidate,broker,undefined,undefined,options)).restarted,false);
    assert.equal(cleared,false);
    ambiguous=false;
    assert.equal((await updateBroker(home,candidate,broker,undefined,undefined,options)).restarted,true);
    assert.equal(await currentStartupToken(home),startup.token);
    assert.equal(starts,1);
  }finally{await startup();}
});

for(const changed of [false,true])test(changed?'接班待结算期间换代不能采用另一协调器的结果':'IPC 已服务时只轮询同代接班结果，未结算的计数不能提前报告',async t=>{
  const home=temporary(t);let reads=0,launches=0;
  const next={pid:process.pid,runtime:{generation:'successor',buildId:candidate.buildId}};
  const broker=(async(method,_params,options)=>{
    assert.equal(method,'ping');
    if(options?.reserved){
      launches++;return{...next,handoff:{protocol:CUSTODY_PROTOCOL,used:true,transferred:0,held:2,pending:true}};
    }
    assert.equal(options?.start,false);
    if(reads++===0)throw Object.assign(Error('尚未运行'),{code:'ENOENT'});
    return{...next,runtime:{...next.runtime,generation:changed?'other-generation':'successor'},
      handoff:{protocol:CUSTODY_PROTOCOL,used:true,transferred:2,held:0}};
  }) as typeof brokerCall;
  const result=await updateBroker(home,candidate,broker);
  assert.equal(launches,1);assert.equal(result.restarted,!changed);
  if(changed)assert.equal((result.error as BridgeError).code,'broker_changed');
  else assert.deepEqual(result.handoff,{supported:true,used:true,transferred:2,held:0});
});

for(const code of ['timeout','broker_timeout'])test('接班查询的一次短超时不抢占整体截止，也不重发启动：'+code,async t=>{
  const home=temporary(t),next={pid:process.pid,runtime:{generation:'successor',buildId:candidate.buildId}};
  let initial=true,launches=0,polls=0;
  const broker=(async(method,_params,options)=>{
    assert.equal(method,'ping');
    if(options?.reserved){launches++;return{...next,handoff:{protocol:CUSTODY_PROTOCOL,used:true,transferred:0,held:9,pending:true}};}
    assert.equal(options?.start,false);
    if(initial){initial=false;throw Object.assign(Error('尚未运行'),{code:'ENOENT'});}
    if(++polls===1)throw new BridgeError(code,'初始化回补期间的短查询超时');
    return{...next,handoff:{protocol:CUSTODY_PROTOCOL,used:true,transferred:9,held:0}};
  }) as typeof brokerCall;
  const result=await updateBroker(home,candidate,broker);
  assert.equal(result.restarted,true);assert.equal(result.error,undefined);assert.equal(launches,1);
  assert.deepEqual(result.handoff,{supported:true,used:true,transferred:9,held:0});
});

for(const failure of ['换代','身份错误','总截止'] as const)test('接班短查询超时后的重查仍遵守原代次、身份和总截止：'+failure,async t=>{
  const home=temporary(t),clock=performance.now.bind(performance);let initial=true,launches=0,polls=0,offset=0;
  t.mock.method(performance,'now',()=>clock()+offset);
  const fault=new BridgeError('ipc_token_invalid','原 IPC 身份不再有效');
  const next={pid:process.pid,runtime:{generation:'successor',buildId:candidate.buildId}};
  const broker=(async(_method,_params,options)=>{
    if(options?.reserved){launches++;return{...next,handoff:{protocol:CUSTODY_PROTOCOL,used:true,transferred:0,held:9,pending:true}};}
    if(initial){initial=false;throw Object.assign(Error('尚未运行'),{code:'ENOENT'});}
    if(options?.timeout!==undefined){
      polls++;
      if(polls===1){if(failure==='总截止')offset+=60000;throw new BridgeError('timeout','单次回执未及时到达');}
      if(failure==='身份错误')throw fault;
    }
    return{...next,runtime:{...next.runtime,generation:failure==='换代'?'different-successor':'successor'},
      handoff:{protocol:CUSTODY_PROTOCOL,used:true,transferred:9,held:0}};
  }) as typeof brokerCall;
  const result=await updateBroker(home,candidate,broker);
  assert.equal(result.restarted,false);assert.equal(launches,1);
  assert.equal((result.error as BridgeError).code,failure==='换代'?'broker_changed':failure==='身份错误'?'ipc_token_invalid':'timeout');
  if(failure==='总截止')assert.equal(polls,1,'总截止耗尽后不能再发下一次查询');
});

test('已开始服务但接班结果一直未结算时沿用固定预算，不再次启动或无限等待',async t=>{
  const home=temporary(t),clock=performance.now.bind(performance);let calls=0,offset=0,launches=0;
  t.mock.method(performance,'now',()=>clock()+offset);
  const broker=(async(_method,_params,options)=>{
    if(options?.reserved)launches++;
    else if(calls++===0)throw Object.assign(Error('尚未运行'),{code:'ENOENT'});

    offset+=60000;
    return{pid:process.pid,runtime:{generation:'successor',buildId:candidate.buildId},
      handoff:{protocol:CUSTODY_PROTOCOL,used:true,transferred:0,held:2,pending:true}};
  }) as typeof brokerCall;
  const result=await updateBroker(home,candidate,broker);
  assert.equal(launches,1);assert.equal(result.restarted,false);assert.equal((result.error as BridgeError).code,'timeout');
  assert.equal(result.handoff.transferred,0);
});

function oldQuestions(home:string,expiry:number){
  const db=new DatabaseSync(path.join(home,'nxbridge.db'));
  db.exec("CREATE TABLE questions(status TEXT, expires_at INTEGER); WITH RECURSIVE rows(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM rows WHERE n<101) INSERT INTO questions SELECT 'expired',0 FROM rows");
  db.prepare("INSERT INTO questions VALUES('awaiting_user',?)").run(expiry);return db;
}

for(const reused of [false,true])test('公开 0.1.1 按连接能力选择旧版排空，并携带原协调器精确代次和启动预约：'+(reused?'PID 已复用':'进程已退出'),async t=>{
  const home=temporary(t),db=oldQuestions(home,Date.now()-1000),steps:string[]=[];
  db.prepare("UPDATE questions SET status='answered' WHERE status='awaiting_user'").run();db.close();
  const generation=reused?differentGeneration((await processIdentity(process.ppid)).startedAt):old.runtime.generation;
  const serving={pid:reused?process.ppid:old.pid,runtime:{generation,buildId:'0.1.1-647860bfa1e3'}};
  const broker=(async(method,_params,options)=>{
    steps.push(method);
    assert.equal(method,'ping');
    return options?.reserved?{pid:process.pid,runtime:{generation:'public-upgrade',buildId:candidate.buildId},handoff:{protocol:CUSTODY_PROTOCOL,used:false,transferred:0,held:0}}:serving;
  }) as typeof brokerCall;
  const result=await updateBroker(home,candidate,broker,undefined,undefined,{shutdown:async(_home,request)=>{
    steps.push('shutdown');
    assert.deepEqual(request?.expected,{pid:serving.pid,startedAt:serving.runtime.generation});
    assert.ok(request?.startupToken);
    return{state:'stopping'};
  }});
  assert.equal(result.restarted,true);assert.equal(result.error,undefined);
  assert.deepEqual(steps,['ping','shutdown','ping']);
  assert.deepEqual(result.handoff,{supported:false,used:false,transferred:0,held:0});
});

for(const buildId of ['0.1.1-965cfcc58ae0','0.1.1-965cfcc58ae1'])test('支持精确代次的旧版等待活动问题，与构建编号无关：'+buildId,async t=>{
  const home=temporary(t),steps:string[]=[];
  oldQuestions(home,Date.now()-1000).close();
  const serving={...old,runtime:{...old.runtime,buildId}};
  const broker=(async(method,_params,options)=>{
    assert.equal(options?.start,false);steps.push(method);assert.equal(method,'ping');return serving;
  }) as typeof brokerCall;
  const result=await updateBroker(home,candidate,broker);
  assert.equal(result.restarted,false);
  assert.deepEqual(steps,['ping','ping']);
  assert.equal((result.error as BridgeError).code,'handoff_legacy_wait');
});

test('旧版有活动问题时延后更新，未知交接协议不会停止或尝试交接',async t=>{
  for(const known of [false,true]){
    const home=temporary(t),steps:string[]=[];
    if(known)oldQuestions(home,Date.now()-1000).close();
    const serving=known?old:{...old,handoff:{protocol:-1}};
    const broker=(async(method,_params,options)=>{
      assert.equal(options?.start,false);steps.push(method);
      assert.equal(method,'ping');return serving;
    }) as typeof brokerCall;
    const result=await updateBroker(home,candidate,broker);
    assert.deepEqual(steps,['ping','ping']);
    assert.equal(result.restarted,false);assert.deepEqual(result.servingGeneration,{pid:serving.pid,...serving.runtime});
    assert.equal((result.error as BridgeError).code,known?'handoff_legacy_wait':'handoff_unsupported');
  }
});

test('已知旧版按原到期时间等待活动问题，完成后立即接班',async t=>{
  const home=temporary(t),db=oldQuestions(home,Date.now()+2500),steps:string[]=[],checkpoints:any[]=[];
  const broker=(async(method,_params,options)=>{
    steps.push(method);
    return options?.start===false?old:{pid:process.pid,runtime:{generation:'next',buildId:candidate.buildId},handoff:{protocol:CUSTODY_PROTOCOL,used:false,transferred:0,held:0}};
  }) as typeof brokerCall;
  try{
    const result=await updateBroker(home,candidate,broker,undefined,message=>{
      const prefix='协调器更新进度 ';
      if(message.startsWith(prefix)){checkpoints.push(JSON.parse(message.slice(prefix.length)));return;}
      steps.push('progress');assert.deepEqual(steps,['ping','progress']);
      setTimeout(()=>db.prepare("UPDATE questions SET status='answered' WHERE status='awaiting_user'").run(),50);
    },{shutdown:async()=>{steps.push('shutdown');return{state:'stopping'};}});
    assert.equal(result.restarted,true);assert.deepEqual(steps,['ping','progress','shutdown','ping']);
    assert.deepEqual(checkpoints.map(value=>value.phase),['preflight','reserved','legacy_drain','wait_ready','ready']);
    assert.ok(checkpoints.every((value,index)=>value.buildId===candidate.buildId&&value.elapsedMs>=(checkpoints[index-1]?.elapsedMs??0)));
    assert.equal(checkpoints.at(-1).serving.generation,'next');
  }finally{db.close();}
});

test('不支持交接的候选包和已拒绝的协商都不会退回旧版停止流程',async t=>{
  for(const compatible of [false,true]){
    const home=temporary(t),steps:string[]=[];
    const broker=(async(method,_params,options)=>{
      assert.equal(options?.start,false);steps.push(method);
      if(method==='broker.handoff.prepare')throw new BridgeError('handoff_rejected','模拟拒绝');
      assert.equal(method,'ping');return{...old,handoff:{protocol:CUSTODY_PROTOCOL}};
    }) as typeof brokerCall;
    const result=await updateBroker(home,compatible?candidate:{...candidate,files:{}},broker);
    assert.deepEqual(steps,compatible?['ping','broker.handoff.prepare','ping']:['ping','ping']);
    assert.equal(result.restarted,false);assert.equal(result.handoff.supported,true);
    assert.equal((result.error as BridgeError).code,compatible?'handoff_rejected':'handoff_candidate_unsupported');
  }
});

test('交接诊断记录原查询和准备的收发时间、类别及探测计数，不泄露凭据或异常正文',async t=>{
  const home=temporary(t),steps:string[]=[],progress:string[]=[];
  let secret='',fault:BridgeError|undefined;
  const broker=(async(method,params,options)=>{
    steps.push(method);assert.equal(options?.start,false);
    if(method==='broker.handoff.prepare'){
      assert.ok(options?.deadline&&options.timeout&&options.timeout<=5000);
      secret=(params as {startupToken:string}).startupToken;
      fault=new BridgeError('handoff_rejected','敏感异常：'+secret+' secret-ticket');throw fault;
    }
    return{...old,handoff:{protocol:CUSTODY_PROTOCOL}};
  }) as typeof brokerCall;
  const result=await updateBroker(home,candidate,broker,undefined,value=>progress.push(value));
  assert.equal(result.error,fault);assert.equal(result.restarted,false);
  assert.deepEqual(result.failure,{phase:'prepare',code:'handoff_rejected',message:'无法核验本次协调器交接。'});
  assert.deepEqual(steps,['ping','broker.handoff.prepare','ping']);
  assert.equal(result.traceLog,path.join(home,'run','broker-update.log'));assert.equal(result.traceError,undefined);
  const log=readFileSync(result.traceLog!,'utf8'),rows=log.trim().split('\n').map(line=>JSON.parse(line));
  assert.ok(Buffer.byteLength(log)<=65536);assert.ok(secret);
  for(const value of [log,...progress]){assert.ok(!value.includes(secret));assert.ok(!value.includes('secret-ticket'));assert.ok(!value.includes('敏感异常'));}
  for(const operation of ['old_ping','prepare']){
    const measured=rows.filter(row=>row.operation===operation);
    assert.deepEqual(measured.map(row=>row.edge),['sent','settled']);
    assert.ok(measured.every(row=>Number.isFinite(Date.parse(row.at))));
    assert.ok(measured[1].durationMs>=0);assert.ok(measured[1].probes.requests>=0);
  }
  assert.equal(rows.find(row=>row.operation==='prepare'&&row.edge==='settled').code,'handoff_rejected');
  assert.equal(rows.at(-1).serving.buildId,old.runtime.buildId);
});

test('更新不提供进度回调时仍覆盖上次日志；日志不可写也不改变启动或交接结果',async t=>{
  for(const blocked of [false,true]){
    const home=temporary(t),log=path.join(home,'run','broker-update.log');mkdirSync(path.dirname(log));
    if(blocked)mkdirSync(log);else writeFileSync(log,'旧记录'.repeat(40000),'utf8');
    const broker=(async(_method,_params,options)=>{
      if(options?.start===false)throw Object.assign(Error('尚未运行'),{code:'ENOENT'});
      return{pid:process.pid,runtime:{generation:'new',buildId:candidate.buildId}};
    }) as typeof brokerCall;
    const result=await updateBroker(home,candidate,broker);
    assert.equal(result.restarted,true);assert.equal(result.failure,undefined);
    if(blocked){assert.equal(result.traceError,'EISDIR');assert.equal(result.traceLog,undefined);}
    else{
      assert.equal(result.traceError,undefined);assert.equal(result.traceLog,log);
      const content=readFileSync(log,'utf8');assert.ok(!content.includes('旧记录'));assert.match(content,/"phase":"ready"/);
    }
  }
});

test('仅固定交接拒绝原因进入公开失败消息，其他异常正文和未知代码不回显',()=>{
  for(const reason of ['invalid_request','old_generation_changed','installation_disabled','candidate_pointer_changed','candidate_ownership_unverified','candidate_unsupported','updater_dead','updater_unknown','holder_closed'] as const){
    const error=custodyPrepareRejected(reason),failure=brokerUpdateFailure('prepare',error);
    assert.equal(failure.code,'handoff_rejected');assert.equal(failure.message,error.message);
  }
  assert.deepEqual(brokerUpdateFailure('preflight',{code:'private-secret-token',message:'不应回显'}),{phase:'preflight',message:'无法核验本次协调器交接。'});
  const failure=brokerUpdateFailure('preflight',{code:'bootstrap_context_unavailable',message:'private-secret-token'});
  assert.equal(failure.code,'bootstrap_context_unavailable');assert.match(failure.nextStep!,/普通 PowerShell.*nxbridge update/);
  assert.doesNotMatch(failure.message,/private-secret-token/);
});

test('准备拒绝在公开 RPC 保留旧文案，并单独携带可验证的原因',async t=>{
  const home=temporary(t),ticket='8'.repeat(64),address=custodyAddress(home,'c90adf01fe123044');
  await ensureHome(home);
  const refusal=custodyPrepareRejected('updater_unknown');
  const server=localRpcServer(ticket,async()=>{throw refusal;});
  await server.listen(address);t.after(server.close);
  const rpc=await connectLocalRpc(address,ticket,2000);t.after(()=>rpc.close());
  await assert.rejects(rpc.request('broker.handoff.prepare'),error=>{
    assert.deepEqual({code:(error as BridgeError).code,message:(error as Error).message},{code:'handoff_rejected',message:refusal.message});
    assert.equal((error as {handoffReason?:unknown}).handoffReason,'updater_unknown');
    return custodyUpdaterUnconfirmed(error);
  });
  await assert.rejects(rpc.request('ping'),error=>{
    assert.equal((error as {handoffReason?:unknown}).handoffReason,undefined);return true;
  });
});

test('明确的准备原因优先，只有原因缺省才识别旧版固定文案',async()=>{
  const legacy='旧版后台服务拒绝了交接：旧版后台服务没能及时确认发起更新的程序（可能当时正忙）';
  for(const [data,message,retry] of [
    [{handoffReason:'updater_unknown'},'文案改动',true],
    [undefined,legacy,true],
    [{handoffReason:'holder_closed'},legacy,false],
    [{handoffReason:'未来的原因值'},legacy,false],
    [{handoffReason:'updater_unknown',uncertain:true},legacy,false],
  ] as const){
    const rpc=new RpcClient(request=>queueMicrotask(()=>rpc.receive({id:request.id,error:{code:'handoff_rejected',message,data}})),()=>{});
    await assert.rejects(rpc.request('broker.handoff.prepare'),error=>{
      assert.equal(custodyUpdaterUnconfirmed(error),retry);
      if(retry)assert.equal(brokerUpdateFailure('prepare',error).message,legacy);
      return true;
    });
  }
});

for(const failAfterSeal of [false,true])test(failAfterSeal?'封存后的身份错误不重发准备':'准备时仅一次身份未知可在同代次与预约下重新申请，实际凭据只封存一次',async t=>{
  const home=temporary(t),updateId='ffeeddccbbaa9988',ticket='7'.repeat(64),calls:string[]=[];
  let prepares=0,deadline:number|undefined;
  await ensureHome(home);
  const endpoint=localRpcServer(ticket,async method=>{calls.push(method);assert.equal(method,'seal');return{phase:'sealed',offered:0};},true);
  await endpoint.listen(custodyAddress(home,updateId));t.after(endpoint.close);
  const broker=(async(method,raw,options)=>{
    calls.push(method);
    if(method==='broker.handoff.prepare'){
      if(++prepares===1){deadline=options?.deadline;assert.ok(deadline);throw custodyPrepareRejected('updater_unknown');}
      assert.equal(options?.deadline,deadline);assert.ok(options?.timeout&&options.timeout<=5000);
      const {protocol,expected,updater,buildId}=custodyPrepareSchema.parse(raw);
      return{protocol,expected,updater,buildId,updateId,ticket,expiresAt:Date.now()+30000};
    }
    assert.equal(method,'ping');
    if(options?.reserved){
      if(failAfterSeal)throw custodyPrepareRejected('updater_unknown');
      return{pid:process.pid,runtime:{generation:'successor',buildId:candidate.buildId},handoff:{protocol:CUSTODY_PROTOCOL,used:true,transferred:0,held:0}};
    }
    if(prepares===1)assert.equal(options?.deadline,deadline);
    return{...old,handoff:{protocol:CUSTODY_PROTOCOL}};
  }) as typeof brokerCall;
  const result=await updateBroker(home,candidate,broker);
  assert.equal(result.restarted,!failAfterSeal);
  assert.deepEqual(calls,['ping','broker.handoff.prepare','ping','broker.handoff.prepare','seal','ping',...(failAfterSeal?['ping']:[])]);
  const log=readFileSync(result.traceLog!,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(log.find(row=>row.operation==='prepare'&&row.edge==='settled').outcome,'failed');
  assert.equal(log.find(row=>row.operation==='prepare_retry'&&row.edge==='settled').outcome,'ok');
});

for(const [scenario,expectedCalls,expectedCode] of [
  ['仍然未知',2,'handoff_rejected'],['其他拒绝',1,'handoff_rejected'],['只匹配错误码',1,'handoff_rejected'],['响应超时',1,'broker_timeout'],
  ['后台换代',1,'broker_changed'],['预约改变',1,'broker_reservation_lost'],['原截止已到',1,'timeout'],['无效凭据',1,'handoff_descriptor_invalid'],
] as const)test('不会重复申请交接或停止后台：'+scenario,async t=>{
  const home=temporary(t),clock=performance.now.bind(performance);let prepares=0,pings=0,offset=0;
  t.mock.method(performance,'now',()=>clock()+offset);
  const broker=(async(method,_raw,options)=>{
    assert.equal(options?.start,false);
    if(method==='broker.handoff.prepare'){
      prepares++;
      if(scenario==='其他拒绝')throw custodyPrepareRejected('updater_dead');
      if(scenario==='只匹配错误码')throw new BridgeError('handoff_rejected','身份未知');
      if(scenario==='响应超时')throw new BridgeError('broker_timeout','未收到准备回执');
      if(scenario==='无效凭据')return{invalid:true};
      if(scenario==='原截止已到')offset+=6000;
      throw custodyPrepareRejected('updater_unknown');
    }
    assert.equal(method,'ping');
    if(++pings===2){
      if(scenario==='后台换代')return{...old,runtime:{...old.runtime,generation:'changed'},handoff:{protocol:CUSTODY_PROTOCOL}};
      if(scenario==='预约改变'){
        const db=new DatabaseSync(path.join(home,'run','broker-startup.db'));
        try{db.exec('DELETE FROM reservation');}finally{db.close();}
      }
    }
    return{...old,handoff:{protocol:CUSTODY_PROTOCOL}};
  }) as typeof brokerCall;
  const result=await updateBroker(home,candidate,broker);
  assert.equal(result.restarted,false);assert.equal(result.failure?.code,expectedCode);assert.equal(prepares,expectedCalls);
});

test('未取得更新预约的尝试不覆盖正在更新的过程记录，预约前记录在取得后补写',async t=>{
  const home=temporary(t),first=brokerUpdateDiagnostics(home,candidate.buildId),log=path.join(home,'run','broker-update.log');
  first.mark('preflight');first.reserved();first.mark('prepare');await first.finish();
  const owned=readFileSync(log,'utf8'),second=brokerUpdateDiagnostics(home,candidate.buildId);
  second.mark('preflight');second.mark('failed',{code:'broker_startup_busy'});
  assert.deepEqual(await second.finish(),{});assert.equal(readFileSync(log,'utf8'),owned);
  const next=brokerUpdateDiagnostics(home,candidate.buildId);next.mark('preflight');
  assert.equal(readFileSync(log,'utf8'),owned);next.reserved();next.mark('reserved');await next.finish();
  assert.deepEqual(readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line).phase),['preflight','reserved']);
});
