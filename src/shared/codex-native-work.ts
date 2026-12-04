import {BridgeError} from './errors.js';

interface NativeWorkScope {
  threadId:string;
  childName?:string;
}

interface NativeWorkCount {
  observed:number;
  complete:boolean;
}

export type CodexNativeWorkBlocker=NativeWorkScope&(
  {kind:'active'|'unverified'}
  |{kind:'queue';count?:NativeWorkCount}
  |{kind:'root_terminal'|'child_terminal';verdict:'verified_live'|'unverified';processId?:string;itemId?:string;commandName?:string;count?:NativeWorkCount;
    osIdentity?:{pid:number;procStart:string}}
);

export class CodexNativeWorkError extends BridgeError {
  constructor(code:string,message:string,public readonly nativeWorkBlocker:CodexNativeWorkBlocker){super(code,message);}
}


export function codexNativeWorkLabel(value:unknown,maxLength=80):string|undefined{
  return typeof value==='string'?value.replace(/[\p{Cc}\p{Cf}]/gu,' ').trim().slice(0,maxLength)||undefined:undefined;
}

const identifier=(value:unknown)=>typeof value==='string'&&value.length<=160&&value.trim()&&!/[\p{Cc}\p{Cf}]/u.test(value)?value:undefined;
const commandLabel=(value:unknown)=>typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,59}$/.test(value)?value:undefined;

export function parseCodexNativeWorkBlocker(value:unknown):CodexNativeWorkBlocker|undefined{
  if(!value||typeof value!=='object')return;
  const data=value as Record<string,unknown>,kind=data.kind,threadId=identifier(data.threadId);
  if(typeof kind!=='string'||!threadId)return;
  const childName=codexNativeWorkLabel(data.childName),scope={threadId,...(childName?{childName}:{})};
  if(kind==='active'||kind==='unverified')return{...scope,kind};
  const rawCount=data.count as Partial<NativeWorkCount>|undefined;
  const count=typeof rawCount?.observed==='number'&&Number.isSafeInteger(rawCount.observed)&&rawCount.observed>0&&typeof rawCount.complete==='boolean'
    ?{observed:rawCount.observed,complete:rawCount.complete}:undefined;
  if(kind==='queue')return{...scope,kind,...(count?{count}:{})};
  if(kind!=='root_terminal'&&kind!=='child_terminal'||data.verdict!=='verified_live'&&data.verdict!=='unverified')return;
  const processId=identifier(data.processId),itemId=identifier(data.itemId),commandName=commandLabel(data.commandName);
  const rawOsIdentity=data.osIdentity as {pid?:unknown;procStart?:unknown}|undefined,pid=rawOsIdentity?.pid,procStart=identifier(rawOsIdentity?.procStart);
  const osIdentity=data.verdict==='verified_live'&&processId&&itemId&&typeof pid==='number'&&Number.isSafeInteger(pid)&&pid>0&&procStart?{pid,procStart}:undefined;
  return{...scope,kind,verdict:osIdentity?'verified_live':'unverified',...(osIdentity?{osIdentity}:{}),
    ...(processId?{processId}:{}),...(itemId?{itemId}:{}),...(commandName?{commandName}:{}),...(count?{count}:{})};
}
