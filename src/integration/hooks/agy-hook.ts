import {readFileSync} from 'node:fs';
import {AGY_HOOK_TOKEN_ENV} from '../../hosts/agy/hook-bundle.js';
import {brokerCall} from '../../ipc/ipc.js';
import {bridgeHome} from '../../shared/local-paths.js';
import {hookBudget,hookDeadline,hookStartedAt} from '../../shared/time-budget.js';

interface AgyHookStdin {
  hookEventName?:unknown;
  conversationId?:unknown;
  invocationNum?:unknown;
  initialNumSteps?:unknown;
  transcriptPath?:unknown;
}

async function readStdin(timeoutMs:number):Promise<string>{
  if(process.stdin.isTTY)return'';
  return new Promise<string>(resolve=>{
    const chunks:Buffer[]=[];
    let settled=false;
    const done=(text:string)=>{if(settled)return;settled=true;clearTimeout(timer);resolve(text);};
    const timer=setTimeout(()=>done(Buffer.concat(chunks).toString('utf8')),timeoutMs);
    timer.unref();
    process.stdin.on('data',(chunk:Buffer)=>chunks.push(Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk)));
    process.stdin.on('end',()=>done(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error',()=>done(''));
  });
}

export async function runAgyHook(
  rawStdin:string,
  options:{
    token?:string;
    home?:string;
    env?:NodeJS.ProcessEnv;
    startedAt?:number;
    pid?:number;
    call?:(method:string,params:unknown,opts:{home:string;start:false;deadline:number})=>Promise<{inject_text?:string}|undefined>;
  }={},
):Promise<string>{
  const env=options.env??process.env;
  const token=options.token??env[AGY_HOOK_TOKEN_ENV];
  if(!token)return'{}';
  let payload:AgyHookStdin;
  try{payload=JSON.parse(rawStdin) as AgyHookStdin;}catch{return'{}';}
  if(payload.hookEventName!=='PreInvocation')return'{}';
  const conversationId=typeof payload.conversationId==='string'&&payload.conversationId?payload.conversationId:undefined;
  const invocationNum=typeof payload.invocationNum==='number'&&Number.isInteger(payload.invocationNum)?payload.invocationNum:undefined;

  if(!conversationId||(invocationNum??0)<1)return'{}';
  const initialNumSteps=typeof payload.initialNumSteps==='number'&&Number.isInteger(payload.initialNumSteps)?payload.initialNumSteps:undefined;
  const transcriptPath=typeof payload.transcriptPath==='string'&&payload.transcriptPath?payload.transcriptPath:undefined;
  const started_at=options.startedAt??hookStartedAt();
  const budget=hookBudget('agy','PreInvocation').request;
  try{
    const deadline=hookDeadline(started_at,budget);
    const home=options.home||env.NXBRIDGE_HOME||bridgeHome();
    const call=options.call??((method,params,opts)=>brokerCall<{inject_text?:string}>(method,params,opts));
    const response=await call('agy.hook.event',{
      token,
      event:'PreInvocation',
      conversation_id:conversationId,
      invocation_num:invocationNum,
      ...(initialNumSteps!==undefined?{initial_num_steps:initialNumSteps}:{}),
      ...(transcriptPath?{transcript_path:transcriptPath}:{}),
      hook_pid:options.pid??process.pid,
      started_at,
    },{home,start:false,deadline});
    if(typeof response?.inject_text==='string'&&response.inject_text){
      return JSON.stringify({injectSteps:[{systemMessage:{systemMessage:response.inject_text}}]});
    }
  }catch{

  }
  return'{}';
}

export async function agyHookCommand(tokenFile?:string):Promise<void>{
  let token:string|undefined,home:string|undefined;
  if(tokenFile){
    try{
      const cfg=JSON.parse(readFileSync(tokenFile,'utf8')) as {token?:unknown;home?:unknown};
      if(typeof cfg.token==='string'&&cfg.token)token=cfg.token;
      if(typeof cfg.home==='string'&&cfg.home)home=cfg.home;
    }catch{}
  }
  const raw=await readStdin(250);
  const output=await runAgyHook(raw,{...(token?{token}:{}),...(home?{home}:{})});
  process.stdout.write(output);
}
