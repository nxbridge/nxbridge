import { commandDiagnostics } from './diagnostic-redaction.js';
import type { Host } from '../types.js';

export interface HostControlResult {
  readonly code?:string|number;
  readonly signal:string|null;
  readonly killed:boolean;
  readonly stdout:string;
  readonly stderr:string;
  readonly diagnostic:(value:string)=>string;
}

const results=new WeakMap<Error,HostControlResult>();
export function hostControlResult(error:unknown):HostControlResult|undefined{
  return error instanceof Error?results.get(error):undefined;
}

export function hostControlFailure(host:Host,args:string[],error:unknown,env:NodeJS.ProcessEnv={}):Error&{code?:string|number;exitCode:number|null;signal:string|null}{
  const native=(error??{}) as {code?:string|number;signal?:string|null;killed?:boolean;stdout?:string|Buffer;stderr?:string|Buffer;detail?:string};
  const exitCode=typeof native.code==='number'?native.code:null,signal=native.signal??null;
  const diagnostic=commandDiagnostics(args,env),tail=(value:unknown)=>diagnostic.text(String(value??'')).slice(-4096).trim()||'（空）';
  const message=`${host} 控制命令 ${diagnostic.command.join(' ')} 失败：退出码=${exitCode??'未取得'}，信号=${signal??'无'}，系统错误=${typeof native.code==='string'?native.code:'无'}，已终止=${native.killed===true}。${native.detail?'\n补充：'+tail(native.detail):''}\n标准错误末尾：${tail(native.stderr)}\n标准输出末尾：${tail(native.stdout)}`;

  const failure=Object.assign(new Error(message),{name:'HostControlError',code:native.code,exitCode,signal});
  results.set(failure,{code:native.code,signal,killed:native.killed===true,stdout:String(native.stdout??''),stderr:String(native.stderr??''),diagnostic:diagnostic.text});
  return failure;
}
