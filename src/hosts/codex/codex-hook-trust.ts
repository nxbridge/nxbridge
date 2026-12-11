import { lstatSync, readdirSync, realpathSync, statSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { configClient } from './stdio-codex.js';
import { selectHostLaunch } from '../host-launch.js';
import type { BridgeConfig, Peer } from '../../types.js';
import { trustRequiredAdvice } from './codex-hook-text.js';

export type HookTrust='trusted'|'required'|'unknown';
export type HookTrustIssue='hooks_trust_required'|'hooks_restart_required';
export const hookApprovalRequired=(error:string)=>/plugin contents changed;\s*hook approval required/i.test(error);

export function hookTrustMessage(peer:Pick<Peer,'id'|'owner'>,issue:HookTrustIssue,human=false):string{
  if(issue==='hooks_trust_required')return human
    ?'Codex 的 nxbridge hooks 需要重新信任：在使用该配置目录的 Codex 窗口里打开 /hooks，信任 nxbridge。'
    :trustRequiredAdvice;
  if(peer.owner==='nxbridge')return human
    ?`Codex 已信任新版 hooks，但这个后台会话还在用旧的信任状态；nxbridge 会在它空闲时自动按原会话重启。要马上处理，可在它空闲后在 Codex 之外的终端运行 nxbridge restart codex --member ${peer.id}。`
    :`hooks trusted on disk; this bg session still runs old snapshot; nxbridge auto-restarts it (same session) when idle; if hooks keep failing, tell user: when idle run nxbridge restart codex --member ${peer.id} outside codex`;
  return human
    ?'Codex 已信任新版 hooks，但该会话仍使用旧定义或信任快照；请等它空闲后退出并按原会话 ID 恢复，或重新打开该 Codex 会话。'
    :'hooks trusted on disk but this Codex session still runs old definitions/trust snapshot; when idle, user exits and resumes the same session id (or reopens it); tell user';
}

interface NativeHook {pluginId?:string;enabled?:boolean;trustStatus?:string;currentHash?:string}
export function hookTrustFromList(hooks:NativeHook[]):HookTrust{
  const own=hooks.filter(hook=>hook.pluginId==='nxbridge@nxbridge-local'&&hook.enabled!==false);
  if(own.some(hook=>hook.trustStatus==='untrusted'||hook.trustStatus==='modified'))return'required';
  return own.length&&own.every(hook=>hook.trustStatus==='trusted'||hook.trustStatus==='managed')?'trusted':'unknown';
}


export async function readCodexHookTrust(config:BridgeConfig,home:string,configHome:string,cwd:string):Promise<HookTrust>{
  const selected={...config,codexHome:configHome};
  const client=await configClient(selected,home,selectHostLaunch('codex',selected,{home,cwd,configHome}));
  try{
    const result=await client.request('hooks/list',{cwds:[cwd]},{timeout:5000});
    return hookTrustFromList((result.data??[]).flatMap((row:{hooks?:NativeHook[]})=>row.hooks??[]));
  }finally{await client.close();}
}

const cacheLifetime=60000;
const pathKey=(file:string)=>process.platform==='win32'?file.toLowerCase():file;
type TrustPaths=[home:string,cwd:string];
export interface HookTrustObservation {
  current(configHome:string,cwd:string):HookTrust;
  configKey(configHome:string):string;
  check(configHome:string,cwd:string,options:{refreshExpired?:boolean}):Promise<HookTrust>;
}

function canonicalHome(resolved:string):string|undefined{
  try{return realpathSync.native(resolved);}
  catch{return undefined;}
}
function trustPaths(home:string,cwd:string):TrustPaths|undefined{

  const canonical=canonicalHome(path.resolve(home));return canonical?[canonical,path.resolve(cwd)]:undefined;
}

type FileStamp=[file:string,metadata:string];

function fileStamp(file:string,info:BigIntStats):FileStamp{
  return [pathKey(file),`${info.dev}:${info.ino}:${info.mode}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`];
}

function addConfigStamp(stamps:FileStamp[],file:string):void{
  const info=statSync(file,{bigint:true,throwIfNoEntry:false});
  if(info)stamps.push(fileStamp(file,info));
}

function addTreeStamps(stamps:FileStamp[],root:string):void{
  const base=statSync(root,{bigint:true,throwIfNoEntry:false});
  if(!base)return;
  const pending=[{file:root,info:base}];
  while(pending.length){
    const {file,info}=pending.pop()!;
    stamps.push(fileStamp(file,info));
    if(!info.isDirectory())continue;
    for(const name of readdirSync(file).sort()){
      const child=path.join(file,name);
      pending.push({file:child,info:lstatSync(child,{bigint:true})});
    }
  }
}


function directoryStamp(directory:string):FileStamp{
  const info=statSync(directory,{bigint:true});return[pathKey(directory),`${info.dev}:${info.ino}`];
}

function homeStamps(home:string):FileStamp[]|undefined{
  try{
    const stamps=[directoryStamp(home)];
    addConfigStamp(stamps,path.join(home,'config.toml'));
    addTreeStamps(stamps,path.join(home,'.hook-trust'));
    addTreeStamps(stamps,path.join(home,'plugins','cache','nxbridge-local','nxbridge'));
    return stamps;
  }catch{return undefined;}
}

function trustStamp(home:string,cwd:string,readHome=homeStamps):string|undefined{
  try{
    const shared=readHome(home);if(!shared)return undefined;

    const [identity,...files]=shared,stamps=[identity!,directoryStamp(cwd),...files];
    addConfigStamp(stamps,path.join(cwd,'config.toml'));
    for(let directory=cwd;;){
      addConfigStamp(stamps,path.join(directory,'.codex','config.toml'));
      const parent=path.dirname(directory);
      if(parent===directory)break;
      directory=parent;
    }
    return JSON.stringify(stamps);
  }catch{return undefined;}
}

interface TrustCheck {
  stamp:string|undefined;
  work:Promise<HookTrust>;
  settled?:{at:number;result:HookTrust};
}

function stillCurrent(check:TrustCheck,stamp:string|undefined):boolean{
  if(stamp!==undefined&&check.stamp===stamp)return true;

  check.stamp=undefined;
  return false;
}


export class CodexHookTrust {
  private checks=new Map<string,TrustCheck>();
  constructor(private read:(configHome:string,cwd:string)=>Promise<HookTrust>){}
  current(configHome:string,cwd:string):HookTrust{
    return this.snapshot(configHome,cwd).trust;
  }
  snapshot(configHome:string,cwd:string):{trust:HookTrust;revision?:string;checkedAt?:number}{
    const paths=trustPaths(configHome,cwd);if(!paths)return{trust:'unknown'};
    return this.snapshotAt(paths,JSON.stringify(paths.map(pathKey)));
  }

  observe<T>(work:(observation:HookTrustObservation)=>T):T{
    const homes=new Map<string,string|undefined>(),stamps=new Map<string,FileStamp[]|undefined>(),results=new Map<string,HookTrust>();
    const resolve=(configHome:string)=>{
      const absolute=path.resolve(configHome);

      if(!homes.has(absolute))homes.set(absolute,canonicalHome(absolute));
      return{absolute,canonical:homes.get(absolute)};
    };
    const readHome=(home:string)=>{if(!stamps.has(home))stamps.set(home,homeStamps(home));return stamps.get(home);};
    const pathsFor=(home:string,cwd:string):TrustPaths|undefined=>{
      const {canonical}=resolve(home);return canonical?[canonical,path.resolve(cwd)]:undefined;
    };
    return work({
      configKey:configHome=>{const {absolute,canonical}=resolve(configHome);return pathKey(canonical??absolute);},
      current:(configHome,cwd)=>{
        const paths=pathsFor(configHome,cwd);if(!paths)return'unknown';
        const scope=JSON.stringify(paths),prior=results.get(scope);
        if(prior!==undefined)return prior;
        const trust=this.snapshotAt(paths,JSON.stringify(paths.map(pathKey)),readHome).trust;results.set(scope,trust);return trust;
      },

      check:(configHome,cwd,options)=>{
        const paths=pathsFor(configHome,cwd);return paths?this.checkAt(paths,options,readHome):Promise.resolve('unknown');
      },
    });
  }
  private snapshotAt(paths:TrustPaths,key:string,readHome=homeStamps):{trust:HookTrust;revision?:string;checkedAt?:number}{
    const entry=this.checks.get(key);
    if(!entry?.stamp||!stillCurrent(entry,trustStamp(...paths,readHome)))return{trust:'unknown'};
    return{trust:entry.settled?.result??'unknown',revision:entry.stamp,checkedAt:entry.settled?.at};
  }
  check(configHome:string,cwd:string,options:{refreshExpired?:boolean}={}):Promise<HookTrust>{
    const paths=trustPaths(configHome,cwd);if(!paths)return Promise.resolve('unknown');
    return this.checkAt(paths,options);
  }
  private checkAt(paths:TrustPaths,options:{refreshExpired?:boolean},readHome=homeStamps):Promise<HookTrust>{
    const key=JSON.stringify(paths.map(pathKey)),stamp=trustStamp(...paths,readHome),previous=this.checks.get(key);
    if(previous){
      const valid=stillCurrent(previous,stamp);
      if(!previous.settled||valid&&(options.refreshExpired===false||Date.now()-previous.settled.at<cacheLifetime))return previous.work;
    }
    if(stamp===undefined)return Promise.resolve('unknown');
    const entry:TrustCheck={stamp,work:Promise.resolve().then(async()=>{
      let result:HookTrust;
      try{result=await this.read(...paths);}catch{result='unknown';}
      if(!stillCurrent(entry,trustStamp(...paths)))result='unknown';
      entry.settled={at:Date.now(),result};
      return result;
    })};
    this.checks.set(key,entry);
    return entry.work;
  }
}
