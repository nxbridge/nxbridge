import { createInterface } from 'node:readline';
import { backendCodexClient } from './codex-client-identity.js';
import { selectHostLaunch, type HostLaunch } from '../host-launch.js';
import { acquireHostControl, hostControlFailure } from '../host-control.js';
import { RpcClient, type RpcMessage } from '../../ipc/rpc.js';
import type { BridgeConfig } from '../../types.js';
import {bridgeHome} from '../../shared/local-paths.js';
import { spawnContainedCommand, containedCommandFailure, containedCommandExit, closeContainedCommand } from '../../process/contained-command.js';
import type { ChildProcess } from 'node:child_process';
import { commandDiagnostics } from '../../shared/diagnostic-redaction.js';

function diagnosticTail(){
  let text='',discard=false;
  return {
    append(chunk:string){
      if(discard){const newline=chunk.indexOf('\n');if(newline===-1)return;chunk=chunk.slice(newline+1);discard=false;}
      text+=chunk;
      if(text.length<=8192)return;

      const newline=text.indexOf('\n',text.length-8192);
      discard=newline===-1;text=discard?'':text.slice(newline+1);
    },
    value:()=>text,
  };
}

class ControlRpcClient extends RpcClient {
  constructor(send:(message:RpcMessage)=>void,private finish:()=>Promise<void>,private diagnosticText:(text:string)=>string){super(send,()=>{void finish();});}
  override receive(message:RpcMessage,measurement?:{bytes:number;parseMs:number}):void{
    if(typeof message.error?.message==='string')message={...message,error:{...message.error,message:this.diagnosticText(message.error.message)}};
    super.receive(message,measurement);
  }
  override close():Promise<void>{super.close();return this.finish();}
}


export async function configClient(config:BridgeConfig,home?:string,launch?:HostLaunch):Promise<RpcClient>{
  const selectedHome=home??bridgeHome();
  return backendCodexClient(()=>openConfigTransport(config,selectedHome,launch));
}

async function openConfigTransport(config:BridgeConfig,home:string,selectedLaunch?:HostLaunch):Promise<RpcClient>{
  const launch=selectedLaunch??selectHostLaunch('codex',config,{home});
  const args=[...launch.executable.prefix,'--no-daemon','app-server','--listen','stdio://'],release=await acquireHostControl(launch.executable.command);
  let diagnostic:ReturnType<typeof commandDiagnostics>|undefined;
  const diagnosticText=(text:string)=>(diagnostic??=commandDiagnostics(args,launch.env)).text(text);
  const failure=(error:unknown)=>hostControlFailure('codex',args,error,launch.env);
  let child:ChildProcess;
  try{child=await spawnContainedCommand(launch.executable.command,args,{home,cwd:launch.cwd,env:launch.env,stdio:['pipe','pipe','pipe']});}catch(error){release();throw failure({code:'host_ownership_unknown',detail:String(error)});}
  const stderr=diagnosticTail(),stdout=diagnosticTail(),output=()=>({stderr:stderr.value(),stdout:stdout.value()});
  let closing:Promise<void>|undefined;
  const finish=():Promise<void>=>{
    if(!closing){
      closing=closeContainedCommand(child).finally(()=>{
        lines.close();child.stdin?.destroy();child.stdout?.destroy();child.stderr?.destroy();
      });

      void closing.catch(error=>process.stderr.write('控制进程回收未完成：'+String(error)+'\n'));
    }
    return closing;
  };

  child.stdin!.on('error',()=>{});
  const rpc=new ControlRpcClient(message=>child.stdin!.write(JSON.stringify(message)+'\n'),finish,diagnosticText);
  const lines=createInterface({input:child.stdout!});
  rpc.on('diagnostic',message=>process.stderr.write(diagnosticText(message)+'\n'));
  lines.on('line',line=>{stdout.append(line+'\n');rpc.receiveText(line);});
  child.stderr?.setEncoding('utf8').on('data',chunk=>stderr.append(chunk));
  child.on('error',error=>rpc.disconnected(failure({...error,...output()}).message));
  child.on('close',(code,signal)=>{release();({code,signal}=containedCommandExit(child,code,signal));const cause=containedCommandFailure(child);rpc.disconnected(failure({code:(cause as NodeJS.ErrnoException|undefined)?.code??code,signal,...output(),detail:cause?.message}).message);lines.close();});
  if(rpc.closed)throw failure({code:child.exitCode,signal:child.signalCode,...output()});return rpc;
}
