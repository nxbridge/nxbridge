
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {chmodSync,constants,copyFileSync,globSync,mkdtempSync,mkdirSync,realpathSync,rmSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
const workspace=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');

process.env.DISABLE_AUTOUPDATER='1';
const args=process.argv.length>2?process.argv.slice(2):['--test','--test-timeout=30000','dist/tests/**/*.test.js'];
const files=args.filter(value=>value.endsWith('.test.js')).flatMap(value=>/[*?{]/.test(value)?[...globSync(value,{cwd:workspace})].sort():[value]);
const batchSize=args.includes('--test-concurrency=1')?1:6;
const {assignGatedWindowsJob,windowsHookIdentityHelper,windowsTemporaryDirectory}=await import('../dist/process/windows/windows-hook-identity.js');
const windows=process.platform==='win32';
const fixturesKey='NXBRIDGE_TEST_WINDOWS_FIXTURES';
const needsFixtures=windows&&!process.env[fixturesKey];
function prepareNodeFixture(fixtures){
  mkdirSync(fixtures,{recursive:true});
  const binary=path.join(fixtures,'node.exe');
  copyFileSync(process.execPath,binary,constants.COPYFILE_EXCL);

  chmodSync(binary,0o666);
}
function removeScratch(directory,parent,fixtures){
  if(realpathSync(directory)!==directory||path.dirname(directory)!==parent)throw Error('测试归属目录越界，未清理');
  if(fixtures)try{unlinkSync(path.join(fixtures,'node.exe'));}catch(error){if(error.code!=='ENOENT')throw error;}
  rmSync(directory,{recursive:true,maxRetries:6,retryDelay:200});
}
if(files.length>batchSize){

  const flags=args.filter(value=>!value.endsWith('.test.js'));let code=0,active,interrupted=false;
  const interrupt=()=>{interrupted=true;active?.kill('SIGTERM');};for(const signal of ['SIGINT','SIGTERM'])process.on(signal,interrupt);
  let fixtures;
  try{
    if(needsFixtures){

      fixtures=realpathSync(await windowsTemporaryDirectory());
      await windowsHookIdentityHelper(fixtures,30000);
      prepareNodeFixture(fixtures);
      process.env[fixturesKey]=fixtures;
    }
    for(let offset=0;offset<files.length&&!interrupted;offset+=batchSize){
      const batch=files.slice(offset,offset+batchSize);
      console.log(JSON.stringify({testBatch:{index:Math.floor(offset/batchSize)+1,total:Math.ceil(files.length/batchSize),files:batch}}));
      active=spawn(process.execPath,[fileURLToPath(import.meta.url),...flags,...batch],{cwd:workspace,env:process.env,windowsHide:true,stdio:'inherit'});
      const status=await new Promise(resolve=>{active.once('error',()=>resolve(1));active.once('close',value=>resolve(value??1));});if(status)code=status;
    }
  }finally{
    if(fixtures)removeScratch(fixtures,path.dirname(fixtures),fixtures);
  }
  process.exit(interrupted?130:code);
}

const windowsScratch=windows?realpathSync(await windowsTemporaryDirectory()):undefined;
const parent=windowsScratch?path.dirname(windowsScratch):realpathSync(tmpdir());
const registry=windowsScratch??mkdtempSync(path.join(parent,'nxbridge-test-processes-')),scope=randomUUID();
const localFixtures=needsFixtures?path.join(registry,'native-identity'):undefined;
if(localFixtures)process.env[fixturesKey]=localFixtures;
const removeRegistry=()=>removeScratch(registry,parent,localFixtures);
let childStarted=false;
const cleanBeforeSpawn=()=>{
  if(!childStarted)try{removeRegistry();}catch(error){console.error('测试启动临时目录未能清理：'+String(error));}
};
process.once('exit',cleanBeforeSpawn);

if(windowsScratch)process.env.LOCALAPPDATA=process.env.TEMP=process.env.TMP=windowsScratch;
process.env.NXBRIDGE_TEST_PROTECTED_HOMES??=JSON.stringify([...new Set([process.env.NXBRIDGE_HOME,path.join((await import('node:os')).homedir(),'.nxbridge')].filter(Boolean).map(value=>path.resolve(value)))]);
process.env.NXBRIDGE_PROCESS_REGISTRY=registry;process.env.NXBRIDGE_TEST_SCOPE=scope;

const scopeHome=path.join(registry,'runner');mkdirSync(scopeHome);
for(const [key,name]of [['NXBRIDGE_HOME','bridge'],['CODEX_HOME','codex'],['CLAUDE_CONFIG_DIR','claude']]){
  process.env[key]=path.join(scopeHome,name);mkdirSync(process.env[key]);
}
writeFileSync(path.join(process.env.NXBRIDGE_HOME,'config.json'),JSON.stringify({codexHome:process.env.CODEX_HOME,claudeHome:process.env.CLAUDE_CONFIG_DIR}),'utf8');
const {processIdentity}=await import('../dist/process/process.js');
const {recordOwnedProcess,rememberOwnedChild,releaseOwnedProcess}=await import('../dist/process/owned-processes.js');
const {windowsPowerShell}=await import('../dist/shared/windows-tools.js');
const {spawnPosixSupervisor,posixSupervisorExit}=await import('../dist/process/posix/posix-supervisor.js');
const {cleanupTestProcesses,registerTestDirectory,snapshotTestServices,testServiceLeaks}=await import('../dist/process/test-processes.js');
const {ownedProcessState,stopOwnedProcess}=await import('../dist/process/process-stop.js');
const {atomicJson}=await import('../dist/shared/files.js');
registerTestDirectory(registry);
const servicesBefore=snapshotTestServices();
const gate=path.join(scopeHome,'start.json');
const launch=process.platform==='win32'?spawn:spawnPosixSupervisor;
const child=launch(process.execPath,['--import',new URL('./test-process-gate.mjs',import.meta.url).href,...args],{cwd:workspace,env:{...process.env,NXBRIDGE_TEST_START_GATE:gate},windowsHide:true,stdio:'inherit'});
childStarted=true;process.off('exit',cleanBeforeSpawn);
const ended=new Promise(resolve=>{child.once('error',error=>resolve({code:1,error:String(error)}));child.once('close',(code,signal)=>{const native=posixSupervisorExit(child);resolve({code:native?.code??code??1,signal:native?.signal??signal});});});
let root,rootRecord,watchdog,interrupted=false,trackingErrors=[];
const interrupt=()=>{if(interrupted)return;interrupted=true;if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');};
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,interrupt);
let result;
try{
  const timeout=Number(process.env.NXBRIDGE_TEST_SESSION_TIMEOUT_MS??180000);
  if(!Number.isSafeInteger(timeout)||timeout<100||timeout>180000)throw Error('测试会话上限必须为 100～180000 毫秒');
  const deadline=performance.now()+timeout;
  const expired=new Promise(resolve=>{watchdog=setTimeout(()=>{interrupt();resolve({code:124,error:'测试会话超时'});},timeout);});
  if(windows){

    const budget=()=>{const remaining=Math.floor(deadline-performance.now());if(remaining<=0)throw Error('测试会话超时');return Math.min(30000,remaining);};
    await windowsHookIdentityHelper(undefined,budget());
    if(localFixtures&&files.length)prepareNodeFixture(localFixtures);
    await promisify(execFile)(windowsPowerShell(),['-NoLogo','-NoProfile','-NonInteractive','-Command',"$null=[Microsoft.Win32.Registry]::CurrentUser.Name;$null=(@{}|ConvertTo-Json -Compress)"],{windowsHide:true,timeout:budget()});
  }
  if(child.pid){
    root=await processIdentity(child.pid);
    if(process.platform==='win32'){const job=await assignGatedWindowsJob(root,path.join(scopeHome,'container.done'));rootRecord=await recordOwnedProcess(scopeHome,{role:'host-control',identity:root,parent:await processIdentity(process.pid),proof:{kind:'spawn',launchId:scope},windowsJob:job.name,windowsHolder:job.holder,completionFile:job.completionFile});}
    else rootRecord=await rememberOwnedChild(scopeHome,child,'host-control',{posixGroup:true},scope);
  }
  atomicJson(gate,{scope});
  result=await Promise.race([ended,expired]);
}catch(error){result={code:1,error:error?.stack??String(error)};
}finally{
  clearTimeout(watchdog);

  if(rootRecord)try{await releaseOwnedProcess(rootRecord);}catch(error){trackingErrors.push(String(error));}
  else if(child.exitCode===null&&child.signalCode===null){if(root)try{await stopOwnedProcess(root,{force:true});}catch(error){trackingErrors.push(String(error));}else child.kill();}
  const cleanup=await cleanupTestProcesses();
  const untrackedServices=testServiceLeaks(servicesBefore);
  for(const service of untrackedServices)cleanup.notes.push(`隔离服务 ${service.pid}/${service.startedAt} 未被回收，home=${service.home}；保留监督证据，未扩大停止权限。`);
  console.log(JSON.stringify({testProcessCleanup:{scope,trackedPids:[...new Set(cleanup.pids)],processes:cleanup.processes,untrackedServices,notes:cleanup.notes,diagnostics:cleanup.diagnostics,trackingErrors}}));
  const liveTestHost=child.pid&&child.exitCode===null&&child.signalCode===null;
  if(cleanup.notes.length||trackingErrors.length||liveTestHost)process.exitCode=1;
  if(cleanup.notes.length||liveTestHost)console.error('测试进程清理尚未完成，证据保留：'+registry);
  else removeRegistry();
}
if(result?.error)console.error(result.error);
process.exitCode=process.exitCode||result?.code||0;
