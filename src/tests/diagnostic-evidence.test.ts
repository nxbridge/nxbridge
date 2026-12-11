import assert from 'node:assert/strict';
import {mkdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {configurationCommand} from '../app/commands/config-command.js';
import {diagnoseGeminiHost} from '../app/commands/doctor.js';
import {buildDoctorVerdict,buildRepairVerdict} from '../app/commands/doctor-verdict.js';
import {inspectLegacyBrokers} from '../broker/broker-legacy.js';
import {brokerOutageNotice,inspectBrokerOutageLedger,observeBrokerReachable} from '../broker/broker-outage.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {configurationStatus,writeConfiguration} from '../config/configuration.js';
import {loadConfig} from '../config/load.js';
import {inspectAgyHost} from '../hosts/agy/launch.js';
import {temporary} from './support/temporary.js';

test('原生 Gemini 只运行受限的版本读取，包装入口不执行',async t=>{
  const home=realpathSync.native(temporary(t)),exe=path.join(home,process.platform==='win32'?'agy.exe':'agy');
  const exeConfig={...DEFAULT_CONFIG,agyBinary:exe};
  const execute=t.mock.fn(async(_program:string,_args:string[],_options:unknown)=>({stdout:'agy 1.2.3\n',stderr:''}));
  assert.deepEqual(await inspectAgyHost(exeConfig,home,home,execute),
    {state:'not_installed',source:'binary',reason:'configured_entry_missing',executable:exe});
  assert.equal(execute.mock.callCount(),0);
  writeFileSync(exe,'仅文件存在，执行由测试桩控制','utf8');
  assert.deepEqual(await inspectAgyHost(exeConfig,home,home,execute),{state:'available',version:'agy 1.2.3',executable:exe});
  assert.deepEqual(execute.mock.calls[0]?.arguments.slice(0,2),[exe,['--version']]);
  const script=path.join(home,'custom.mjs');
  writeFileSync(script,'export {};','utf8');
  assert.equal((await inspectAgyHost({...exeConfig,agyCommand:[script]},home,home,execute)).state,'unverified');
  assert.equal(execute.mock.callCount(),1);
});

test('失效的 Gemini 包装命令优先处理覆盖项，手写和自动保存配置各走可用入口',async t=>{
  const home=temporary(t),script=path.join(home,'missing.mjs'),native=path.join(home,process.platform==='win32'?'agy.exe':'agy');
  writeFileSync(native,'隔离的版本入口','utf8');
  writeConfiguration(home,[{key:'hosts.agy.binary',value:native},{key:'hosts.agy.command',value:[script]}],'terminal');
  const execute=t.mock.fn(async()=>({stdout:'agy 1.2.3',stderr:''}));
  const geminiHost=await inspectAgyHost(loadConfig(home),home,home,execute);
  assert.deepEqual(geminiHost,{state:'not_installed',source:'command',reason:'configured_entry_missing',executable:script});
  assert.equal(execute.mock.callCount(),0);
  const step=(configuration=configurationStatus(home))=>buildDoctorVerdict({geminiHost,configuration}).issues[0]?.step_zh??'';
  assert.match(step(),/nxbridge config unset hosts\.agy\.command/);

  const terminal={origin:{pid:7,procStart:'10',tty:true as const},
    ancestry:async()=>({ancestors:[{pid:7,parentPid:0,name:'xonsh',startedAt:'10'}],complete:true,reason:'root'})};
  await configurationCommand(home,['unset','hosts.agy.command'],terminal);
  assert.equal((await inspectAgyHost(loadConfig(home),home,home,execute)).state,'available');

  const userFile=path.join(home,'config.toml');
  writeFileSync(userFile,'[hosts.agy]\ncommand = '+JSON.stringify([script])+'\n','utf8');
  assert.match(step(),/config\.toml.*hosts\.agy\.command/);
  assert.doesNotMatch(step(),/config unset/);
  await assert.rejects(configurationCommand(home,['unset','hosts.agy.command'],terminal),{code:'config_user_override'});
});

test('Gemini 启用或有成员时才探测；缺少入口、未核验和版本可读各自有结论',async t=>{
  const home=temporary(t),disabled={...DEFAULT_CONFIG,enabledHosts:{agy:false}};
  const inspect=t.mock.fn(async()=>({state:'not_installed' as const}));
  assert.deepEqual(await diagnoseGeminiHost(disabled,home,home,[],inspect),{state:'disabled',enabled:false});
  const unknown=await diagnoseGeminiHost(disabled,home,home,undefined,inspect);
  assert.deepEqual(unknown,{state:'unverified',reason:'roster_unavailable',enabled:false});
  assert.match(buildDoctorVerdict({geminiHost:unknown}).unchecked[0]?.zh??'',/房间成员名单/);
  const roster=[{kind:'room' as const,id:'r',paused:false,members:[{host:'agy' as const,member_id:'g',enabled:false}]}];
  const attached=await diagnoseGeminiHost(disabled,home,home,roster,inspect);
  const enabled=await diagnoseGeminiHost(DEFAULT_CONFIG,home,home,undefined,inspect);
  assert.equal(inspect.mock.callCount(),2);
  for(const geminiHost of [attached,enabled]){
    const verdict=buildDoctorVerdict({geminiHost});
    assert.equal(verdict.issues[0]?.code,'agy_unavailable');
    assert.match(verdict.issues[0]?.step_zh??'',/hosts\.agy\.binary/);
    assert.equal(verdict.unchecked.length,0);
  }
  assert.equal(buildDoctorVerdict({geminiHost:{enabled:true,state:'available',version:'agy 1.2.3'}}).status,'ok');
  assert.equal(buildDoctorVerdict({geminiHost:{enabled:true,state:'unverified',reason:'version_failed'}}).unchecked[0]?.section,'gemini');
});

test('中断记录不可读时保留原文件，已核验离线只提供启动协调器的路径',async t=>{
  const home=temporary(t),run=path.join(home,'run'),file=path.join(run,'broker-outage.db');
  mkdirSync(run);
  assert.equal(inspectBrokerOutageLedger(home),undefined);
  writeFileSync(file,'不完整的原始中断记录','utf8');
  const outageLedgerIssue=inspectBrokerOutageLedger(home);
  assert.equal(outageLedgerIssue?.file,file);
  assert.equal(outageLedgerIssue?.kind,'invalid');
  assert.equal(await brokerOutageNotice(home,{host:'codex',peerId:'p',sessionId:'s',pid:100,procStart:'a'}),undefined);
  observeBrokerReachable(home);
  assert.equal(readFileSync(file,'utf8'),'不完整的原始中断记录');
  const offline=buildDoctorVerdict({outageLedgerIssue,broker:{state:'offline'}});
  assert.equal(offline.issues[0]?.command,'nxbridge bootstrap');
  assert.match(offline.issues[0]?.step_zh??'',/不会修复这份中断记录/);
  const serving=buildDoctorVerdict({outageLedgerIssue,broker:{state:'serving',serving:{pid:1}}});
  assert.equal(serving.issues[0]?.command,undefined);
  assert.match(serving.issues[0]?.step_zh??'',/不要删除这个文件/);
});

test('修复只读到不可核验的登记时列出原记录，不给出重复诊断或停止指令',async t=>{
  const home=temporary(t),run=path.join(home,'run'),file=path.join(run,'runtime-100-a.json');
  mkdirSync(run);
  writeFileSync(file,'损坏的运行记录','utf8');
  const legacy=await inspectLegacyBrokers(home,{resources:false});
  assert.equal(legacy.unverified[0]?.record_file,file);
  const result={preview:true,broker:{state:'conflict',lock:{state:'unknown'}},legacy};
  for(const fromDoctor of [false,true]){
    const verdict=buildRepairVerdict(result,{fromDoctor});
    assert.equal(verdict.ok,false);
    assert.equal(verdict.next_command,undefined);
    assert.doesNotMatch(JSON.stringify(verdict),/nxbridge repair|nxbridge doctor|taskkill/);
    assert.ok(verdict.items.some(item=>item.zh.includes(file)));
  }
  const unavailableResource=buildRepairVerdict({...result,legacy:{verified:[],unverified:[{reason:'broker_resource_unverified'}]}});
  assert.doesNotMatch(JSON.stringify(unavailableResource),/归属记录|读取权限/);
});

test('不完整的现存恢复领取不参与准入，普通恢复观测也保留原始记录',async t=>{
  const home=temporary(t),run=path.join(home,'run');
  mkdirSync(run);
  const actor={host:'codex' as const,peerId:'p',sessionId:'s',pid:100,procStart:'generation'};
  await brokerOutageNotice(home,actor,{now:1000});
  const db=new DatabaseSync(path.join(run,'broker-outage.db'));
  try{
    const write=db.prepare('UPDATE outage SET data=? WHERE slot=1'),read=db.prepare('SELECT data FROM outage WHERE slot=1');
    const value=JSON.parse(String(read.get()!.data));
    for(const bad of [{state:undefined},{state:'new_state'},{procStart:''},{pid:0},{at:null}]){
      const raw=JSON.stringify({...value,claim:{...actor,state:'reserved',at:121001,...bad}});
      write.run(raw);
      assert.equal(inspectBrokerOutageLedger(home)?.kind,'invalid');
      observeBrokerReachable(home,122000);
      assert.equal(await brokerOutageNotice(home,actor,{now:123000}),undefined);
      assert.equal(await brokerOutageNotice(home,{...actor,pid:200},{now:123000}),undefined);
      assert.equal(read.get()!.data,raw);
    }
  }finally{db.close();}
});
