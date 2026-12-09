import {build} from 'esbuild';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import type {TestContext} from 'node:test';
import {brokerCall} from '../../ipc/ipc.js';
import {ensureHome} from '../../ipc/home.js';
import {managedMarker} from '../../install/installation.js';
import {PACKAGE_ROOT} from '../../shared/package-location.js';
import {atomicJson} from '../../shared/files.js';
import {ROOM_SCHEMA_MANIFEST_ENTRY} from '../../shared/room-schema-version.js';
import {delay} from '../../shared/time.js';
import {VERSION} from '../../version.js';
import {temporaryDirectory} from './temporary.js';

export async function upgradeFixture(t:TestContext,bundle=true){
  const temp=temporaryDirectory(),root=temp.directory,home=path.join(root,'bridge'),buildId='resume-fixture-v1';
  const directory=path.join(home,'runtime',buildId),entry=path.join(directory,'nxbridge.mjs'),stateFile=path.join(home,'setup-state.json');
  t.after(async()=>{
    try{await brokerCall('shutdown',{}, {home,start:false,mutation:true,timeout:1500});}
    catch{                               }
    await temp.cleanup();
  });
  await ensureHome(home);
  mkdirSync(directory,{recursive:true});
  mkdirSync(path.join(home,'bin'),{recursive:true});
  const marker=managedMarker(home),pending={buildId,createdAt:Date.now(),repairLegacy:false};
  atomicJson(path.join(directory,'.nxbridge-runtime.json'),{owner:marker});
  atomicJson(path.join(directory,'publish.json'),{owner:'nxbridge-publish-v1',buildId,version:'fixture',
    files:{'nxbridge.mjs':'fixture',[ROOM_SCHEMA_MANIFEST_ENTRY]:'fixture'},dependencies:{}});
  if(bundle)await build({absWorkingDir:PACKAGE_ROOT,entryPoints:['src/cli.ts'],outfile:entry,bundle:true,platform:'node',format:'esm',
    target:'node24',logLevel:'silent',define:{__NXBRIDGE_BUNDLED__:'true',__NXBRIDGE_VERSION__:JSON.stringify(VERSION)},
    external:['node:*','bufferutil','utf-8-validate'],
    banner:{js:"import {createRequire as __nxCreateRequire} from 'node:module';const require=__nxCreateRequire(import.meta.url);"}});
  const publish=()=>atomicJson(path.join(home,'bin','runtime.json'),{owner:marker,home,version:'fixture',node:process.execPath,directory,entry,buildId});
  const record=(disabled=false)=>atomicJson(stateFile,{version:1,disabled,brokerUpgradePending:pending});
  const ping=()=>brokerCall<{pid:number;runtime:{buildId:string}}>('ping',{}, {home,start:false,timeout:300});
  return{root,home,entry,buildId,stateFile,pending,publish,record,ping};
}

export async function untilUpgrade<T>(probe:()=>T|undefined|Promise<T|undefined>,failure:string):Promise<T>{
  const deadline=performance.now()+16000;
  for(;;){
    const value=await probe();
    if(value!==undefined)return value;
    if(performance.now()>=deadline)throw Error(failure);
    await delay(50);
  }
}
