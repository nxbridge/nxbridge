import {BridgeError,describeError} from '../../shared/errors.js';
import {isEmbeddedWake,type Host} from '../../types.js';
import { modelError, referenceDeny } from '../mcp/model-error.js';
import {CLAUDE_END_FAILURE,codexSessionAnchor,hookTimeoutMessage} from './hook-output.js';
import {hookBudget,hookStartedAt} from '../../shared/time-budget.js';

function hookErrorResult(rawHost:string|undefined,input:any,error:unknown):unknown{
  const control=input?.hook_event_name==='UserPromptSubmit'&&!input.agent_id&&!input.agent_transcript_path&&typeof input.prompt==='string'&&/^\s*nxbridge\s+(?:on|off|status)(?:\s+(?:self|codex|claude|agy))?\s*$/.test(input.prompt);
  const result=control?{decision:'block',reason:'nxbridge 命令结果尚未确认：'+describeError(error)}:input?.hook_event_name==='UserPromptSubmit'&&isEmbeddedWake(input.prompt)?{continue:false}:input?.hook_event_name==='PreToolUse'&&typeof input?.tool_input?.message==='string'&&input.tool_input.message.includes('nxref:')?{hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:referenceDeny(modelError(error).message)}}:{};
  return rawHost==='codex'?codexSessionAnchor(input,result):result;
}


export async function hookCommand(args:string[],execute:(host:Host,input:any,provided:(ack:()=>Promise<void>)=>void)=>Promise<unknown>):Promise<void>{
  const hostIndex=args.indexOf('--host'),rawHost=hostIndex<0?undefined:args[hostIndex+1];let input:any,writing=false,flushed=false,expired=false,guard:NodeJS.Timeout|undefined,flushGuard:NodeJS.Timeout|undefined;
  const startedAt=hookStartedAt();
  const write=(output:string)=>{
    writing=true;
    return new Promise<boolean>(resolve=>{
      const failed=()=>{process.exitCode=1;if(expired)process.exit(1);resolve(false);};

      process.stdout.once('error',failed);
      try{process.stdout.write(output,error=>{
        if(error){failed();return;}
        process.stdout.off('error',failed);
        flushed=true;if(expired)process.exit(0);resolve(true);
      });}catch{process.stdout.off('error',failed);failed();}
    });
  };

  const arm=(budget:ReturnType<typeof hookBudget>)=>{
    clearTimeout(guard);if(rawHost!=='codex'&&rawHost!=='claude')return;
    guard=setTimeout(()=>{
      expired=true;if(flushed){process.exit(0);return;}

      flushGuard=setTimeout(()=>process.exit(1),150);
      if(!writing){
        const marker=hookTimeoutMessage(budget.hostSeconds);
        if(input?.hook_event_name==='SessionEnd'){process.stderr.write((rawHost==='claude'?CLAUDE_END_FAILURE:marker)+'\n',()=>process.exit(1));return;}
        const error=new BridgeError('timeout','本次 hook 已到总时间上限，结果尚未确认。');
        process.stderr.write('nxbridge hook：'+error.message+'\n');
        void write(JSON.stringify({...hookErrorResult(rawHost,input,error) as object,systemMessage:marker})+'\n');
      }
    },Math.max(0,budget.process-(performance.timeOrigin-startedAt)-performance.now()));
  };
  arm(hookBudget(rawHost,rawHost==='codex'?'SessionEnd':undefined));
  try{
    process.stdin.setEncoding('utf8');let data='';for await(const chunk of process.stdin){data+=chunk;if(data.length>2*1024*1024)throw new BridgeError('input_too_large','输入超过限制。');}input=JSON.parse(data);
    arm(hookBudget(rawHost,input.hook_event_name));
    let acknowledge:(()=>Promise<void>)|undefined;
    if(rawHost!=='claude'&&rawHost!=='codex')throw new BridgeError('invalid_arguments','hook 宿主必须为 claude 或 codex。');
    const host=rawHost,value=await execute(host,input,ack=>{acknowledge=ack;});
    if(writing)return;
    const result=host==='codex'?codexSessionAnchor(input,value):value;
    if(!await write(JSON.stringify(result,null,2)+'\n'))return;
    try{await acknowledge?.();}catch(error){process.stderr.write('nxbridge 通知回执：'+describeError(error)+'\n');}
  }catch(error){
    if(rawHost==='claude'&&input?.hook_event_name==='SessionEnd'){
      process.stderr.write(CLAUDE_END_FAILURE+'\n');process.exitCode=1;
    }else{
      process.stderr.write('nxbridge hook：'+describeError(error)+'\n');
      if(!writing)await write(JSON.stringify(hookErrorResult(rawHost,input,error),null,2)+'\n');
    }
  }finally{clearTimeout(guard);if(!expired)clearTimeout(flushGuard);}
}
