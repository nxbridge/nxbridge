import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import type {TestContext} from 'node:test';
import {CodexAdapter} from '../../hosts/codex/adapter.js';
import {createRuntimeToken,runtimeFile,saveManagedRuntime,type ManagedRuntime} from '../../hosts/managed-runtimes.js';
import {managedMarker} from '../../install/installation.js';
import {declareOwnedNative,prepareProcessRegistry,releaseRecordedProcesses,rememberOwnedChild} from '../../process/owned-processes.js';
import {spawnPosixSupervisor,startPosixNative} from '../../process/posix/posix-supervisor.js';
import {processIdentity} from '../../process/process.js';
import {launchIndependentWindows} from '../../process/windows/windows-background.js';
import {delay} from '../../shared/time.js';
import {type BridgeConfig,type Peer} from '../../types.js';


export async function unregisteredCodex(t:TestContext,home:string,peer:Peer,threads:'empty'|'idle'|'busy'|'multiple'|'create-disconnect',creationReceipt=false){
  const listener=net.createServer();
  await new Promise<void>((resolve,reject)=>{listener.once('error',reject);listener.listen(0,'127.0.0.1',resolve);});
  const port=(listener.address() as net.AddressInfo).port;
  await new Promise<void>((resolve,reject)=>listener.close(error=>error?reject(error):resolve()));
  const id=randomUUID(),endpoint='ws://127.0.0.1:'+port,ready=path.join(home,'codex-fixture-'+id+'.ready');
  const script=fileURLToPath(new URL('./unregistered-codex-wire.js',import.meta.url));
  const runtime:ManagedRuntime={id,peerId:peer.id,owner:managedMarker(home),kind:'owned',state:'starting',endpoint,dedicated:true,
    authenticatedLoopback:true,createdAt:Date.now(),...(creationReceipt?{unregisteredCreation:{attempt:randomUUID(),cwd:home}}:{})};
  saveManagedRuntime(home,runtime);
  const args=[script,String(port),ready,threads,createRuntimeToken(home,runtime),runtimeFile(home,id)];
  await prepareProcessRegistry(home);
  t.after(async()=>{assert.deepEqual(await releaseRecordedProcesses(home,record=>record.proof.launchId===id),[]);});
  const owned=process.platform==='win32'?
    await launchIndependentWindows({home,executable:process.execPath,args,cwd:home,env:process.env,logfile:ready+'.log',role:'codex-runtime',launchId:id,peerId:peer.id,configHome:home}):
    await (async()=>{
      const child=spawnPosixSupervisor(process.execPath,args,{cwd:home,env:process.env,stdio:'ignore',waitForNative:true,startGated:true,home});
      const receipt=await rememberOwnedChild(home,child,'codex-runtime',{peerId:peer.id,configHome:home,posixGroup:true},id);
      assert.ok(receipt);await startPosixNative(child);return receipt;
    })();
  const until=Date.now()+5000;
  while(!existsSync(ready)){assert.ok(Date.now()<until,'隔离的 App Server 未启动');await delay(25);}
  const native=await processIdentity(Number(readFileSync(ready,'utf8')));
  await declareOwnedNative(owned,native);
  Object.assign(runtime,{state:'ready',pid:native.pid,procStart:native.startedAt,wrapperPid:owned.identity.pid,wrapperProcStart:owned.identity.startedAt});
  saveManagedRuntime(home,runtime);
  return runtime;
}

export function retirementAdapter(t:TestContext,home:string,config:BridgeConfig,...fixtures:ManagedRuntime[]):CodexAdapter{
  const adapter=new CodexAdapter(config,home);
  t.after(()=>adapter.close());

  t.mock.method(adapter as unknown as {verifyReleaseEndpoint(runtime:ManagedRuntime,native:{pid:number;startedAt:string}):Promise<void>},
    'verifyReleaseEndpoint',async(runtime:ManagedRuntime,native:{pid:number;startedAt:string})=>{
    assert.ok(fixtures.some(saved=>saved.id===runtime.id&&saved.endpoint===runtime.endpoint&&saved.pid===native.pid&&saved.procStart===native.startedAt));
  });
  return adapter;
}
