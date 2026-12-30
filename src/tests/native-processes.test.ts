import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdirSync,writeFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import { knownNativeProcesses } from '../process/native-processes.js';
import { generationFormat, processIdentity } from '../process/process.js';
import { differentGeneration } from './support/process-generation.js';
import { recordOwnedProcess, forgetOwnedProcess, type OwnedProcessRecord } from '../process/owned-processes.js';
import { Store } from '../storage/store.js';
import {ensureHome} from '../ipc/home.js';
import { temporary,temporaryDirectory } from './support/temporary.js';
import { registration } from './support/registration.js';
import { mcpRegisterSchema } from '../broker/requests/contracts.js';

test('原生 daemon PID 清单短暂截断时有界重读，缺失仍是空清单',async t=>{
  const home=temporary(t),configHome=path.join(home,'codex'),directory=path.join(configHome,'app-server-daemon'),file=path.join(directory,'daemon.pid');
  assert.deepEqual(await knownNativeProcesses(home,'codex',configHome),[]);
  mkdirSync(directory,{recursive:true});writeFileSync(file,'{"pid":','utf8');
  const timer=setTimeout(()=>writeFileSync(file,JSON.stringify({pid:2147483647}),'utf8'),40);t.after(()=>clearTimeout(timer));
  assert.deepEqual(await knownNativeProcesses(home,'codex',configHome),[]);
});

test('损坏的 daemon PID 清单只占用短发布窗口，期满保留原解析拒绝',async t=>{
  const home=temporary(t),configHome=path.join(home,'codex'),directory=path.join(configHome,'app-server-daemon');
  mkdirSync(directory,{recursive:true});writeFileSync(path.join(directory,'daemon.pid'),'{','utf8');
  const start=performance.now();await assert.rejects(knownNativeProcesses(home,'codex',configHome),SyntaxError);
  assert.ok(performance.now()-start<1500);
});

test('已登记宿主查询只使用当前安装及指定配置目录，合并重复代次并排除死记录',async t=>{
  const fixture=temporaryDirectory(),second=temporaryDirectory(),home=fixture.directory,other=second.directory;await ensureHome(home);await ensureHome(other);
  const store=new Store(path.join(home,'nxbridge.db'));t.after(async()=>{store.close();await fixture.cleanup();await second.cleanup();});const identity=await processIdentity(process.pid),configHome=path.join(home,'codex');
  store.register(registration('codex','known',{endpoint:{mode:'app-server',address:'unix://known',pid:identity.pid,procStart:identity.startedAt,configHome,epoch:'known'}}));
  store.register(registration('codex','dead',{endpoint:{mode:'app-server',address:'unix://dead',pid:2147483647,procStart:'old',configHome,epoch:'dead'}}));
  assert.deepEqual(await knownNativeProcesses(home,'codex',configHome),[{pid:identity.pid,startedAt:identity.startedAt,configHome}]);
  assert.deepEqual(await knownNativeProcesses(other,'codex'),[]);assert.deepEqual(await knownNativeProcesses(home,'codex',path.join(other,'codex')),[]);
});

test('同一 PID 的原生代次已被替换，仍须保留同值但格式未知的独立登记',async t=>{
  const home=temporary(t),store=new Store(path.join(home,'nxbridge.db'));
  try{
    const {pid,startedAt}=await processIdentity(process.pid);
    const old={mode:'app-server' as const,address:'unix://old',pid,procStart:differentGeneration(startedAt),epoch:'old'};
    store.register(registration('codex','old',{endpoint:{...old,generationFormat}}));
    assert.deepEqual(await knownNativeProcesses(home,'codex'),[]);
    store.register(registration('codex','legacy',{endpoint:{...old,address:'unix://legacy',epoch:'legacy'}}));
    await assert.rejects(knownNativeProcesses(home,'codex'),{code:'process_identity_unknown'});
  }finally{store.close();}
});

test('MCP 登记的前台窗口与绑定使用同源代次，PID 复用不再阻塞安装检查',async t=>{
  const home=temporary(t),store=new Store(path.join(home,'nxbridge.db'));
  try{
    const {pid,startedAt}=await processIdentity(process.pid);
    const endpoint={mode:'embedded',address:'',epoch:'old',configHome:home,pid,procStart:differentGeneration(startedAt),generationFormat};
    const input=mcpRegisterSchema.parse({host:'codex',sessionId:'old',kind:'root',cwd:home,endpoint});
    const peer=store.register(input);
    assert.equal(store.bindings.current(peer.id)?.generationFormat,generationFormat);
    assert.deepEqual(await knownNativeProcesses(home,'codex'),[]);
  }finally{store.close();}
});

test('Claude 自有 worker 与原生 child 的启动记录在端点发布前也属于已知持有者',async t=>{
  const fixture=temporaryDirectory(),home=fixture.directory,identity=await processIdentity(process.pid),configHome=path.join(home,'claude'),records:OwnedProcessRecord[]=[];
  for(const role of ['claude-worker','claude-child'] as const)records.push(await recordOwnedProcess(home,{role,identity,configHome,proof:{kind:'spawn'}}));
  t.after(async()=>{for(const record of records)forgetOwnedProcess(record);await fixture.cleanup();});
  assert.deepEqual(await knownNativeProcesses(home,'claude',configHome),[{pid:identity.pid,startedAt:identity.startedAt,configHome}]);assert.deepEqual(await knownNativeProcesses(home,'codex'),[]);
});

test('账本暂被 SQLite 独占时，宿主核验在原预算内让其他工作继续',async t=>{
  const home=temporary(t),database=path.join(home,'nxbridge.db'),identity=await processIdentity(process.pid),store=new Store(database);
  try{
    store.register(registration('codex','known',{endpoint:{mode:'app-server',address:'unix://known',pid:identity.pid,procStart:identity.startedAt,epoch:'known'}}));
  }finally{store.close();}
  const writer=new DatabaseSync(database);

  writer.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
  let released=false;
  const timer=setTimeout(()=>{writer.exec('ROLLBACK');released=true;},100);
  try{
    assert.deepEqual(await knownNativeProcesses(home,'codex'),[{pid:identity.pid,startedAt:identity.startedAt}]);
    assert.equal(released,true);
  }finally{clearTimeout(timer);writer.close();}
});
