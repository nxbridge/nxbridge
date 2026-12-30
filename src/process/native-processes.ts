import path from 'node:path';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { ownedProcesses } from './owned-processes.js';
import { codexIsManagedDaemon, generationFormat, probeProcesses, processIdentity, type GenerationFormat } from './process.js';
import { normalizedHome } from '../integration/hooks/session-bindings.js';
import {BridgeError} from '../shared/errors.js';
import {delay} from '../shared/time.js';
import {readJsonAfterWrite} from '../shared/file-observation.js';
import {storageError,StorageBusyError} from '../storage/storage-errors.js';
import {type Endpoint,type SessionBinding} from '../types.js';

export interface KnownNativeProcess {pid:number;startedAt:string;configHome?:string}

async function ledgerSnapshot(database:string,host:'codex'|'claude'):Promise<{endpoints:Endpoint[];bindings:SessionBinding[]}>{
  const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const deadline=performance.now()+3000;
  for(;;){
    try{
      const db=new DatabaseSync(database,{readOnly:true,timeout:0});
      try{

        db.exec('BEGIN');
        const endpoints=db.prepare('SELECT endpoints.data FROM endpoints JOIN peers ON peers.id=endpoints.peer_id WHERE peers.host=?').all(host)
          .map(row=>JSON.parse(String(row.data)) as Endpoint);
        const bindings=db.prepare('SELECT data FROM window_bindings').all().map(row=>JSON.parse(String(row.data)) as SessionBinding);
        db.exec('COMMIT');
        return{endpoints,bindings};
      }finally{db.close();}
    }catch(error){
      const timeLeft=deadline-performance.now();

      if(timeLeft<=0||!(storageError(error,'known_native_processes','prepare') instanceof StorageBusyError))throw error;
      await delay(Math.min(50,timeLeft));
    }
  }
}


export async function knownNativeProcesses(home:string,host:'codex'|'claude',configHome?:string):Promise<KnownNativeProcess[]>{
  const candidates=new Map<string,KnownNativeProcess&{format?:GenerationFormat}>(),database=path.join(home,'nxbridge.db');
  const add=(pid:number|null|undefined,startedAt:string|null|undefined,observedHome?:string,format?:GenerationFormat)=>{
    if(!pid||!startedAt||configHome&&observedHome&&normalizedHome(configHome)!==normalizedHome(observedHome))return;
    const key=pid+':'+startedAt,previous=candidates.get(key);

    if(previous&&previous.format!==format)format=undefined;
    candidates.set(key,{pid,startedAt,format,...(observedHome?{configHome:observedHome}:{})});
  };
  if(existsSync(database)){
    const {endpoints,bindings}=await ledgerSnapshot(database,host);
    for(const endpoint of endpoints){
      add(endpoint.pid,endpoint.procStart,endpoint.configHome,endpoint.generationFormat);
      add(endpoint.native?.pid,endpoint.native?.procStart,endpoint.configHome,endpoint.native?.generationFormat);
    }
    for(const binding of bindings)if(binding.host===host)add(binding.pid,binding.procStart,binding.configHome,binding.generationFormat);
  }

  const ownership=ownedProcesses(home);
  for(const record of ownership.records)if((host==='codex'?['codex-runtime']:['claude-native','claude-child','claude-worker']).includes(record.role))add(record.identity.pid,record.identity.startedAt,record.configHome,record.identity.generationFormat);
  if(host==='codex'&&configHome){
    let pid:number|undefined;
    try{pid=(await readJsonAfterWrite<{pid:number}>(path.join(configHome,'app-server-daemon','daemon.pid'),performance.now()+250)).pid;}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    if(pid)try{const identity=await processIdentity(pid);if(await codexIsManagedDaemon(identity))add(pid,identity.startedAt,configHome,generationFormat);}
    catch(error){if((error as BridgeError).code!=='process_missing')throw error;}
  }
  const unique=[...candidates.values()];
  const states=await probeProcesses(unique.map(({pid,startedAt,format})=>({pid,procStart:startedAt,generationFormat:format})),10000);
  if(states.includes('unknown'))throw new BridgeError('process_identity_unknown','已登记宿主的进程代次尚无法核验。');
  return unique.filter((_value,index)=>states[index]==='alive').map(({format,...value})=>value);
}
