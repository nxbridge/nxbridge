import {BridgeError} from './errors.js';

const normalHook={request:9000,process:9400,hostSeconds:10};
const codexShortHook={request:2300,process:2700,hostSeconds:3};

const agyHook={request:3500,process:4200,hostSeconds:5};

const claudeEndHook={request:1000,process:1200,hostSeconds:1.5};
export const CLAUDE_MOD_END_REQUEST_MS=3500;

export function hookBudget(host:string|undefined,event?:string){
  if(host==='claude'&&event==='SessionEnd')return claudeEndHook;
  if(host==='codex'&&(event==='SessionEnd'||event==='Interrupt'))return codexShortHook;
  if(host==='agy')return agyHook;
  return normalHook;
}

export function hookStartedAt():number{
  const inherited=Number(process.env.NXBRIDGE_HOOK_STARTED_AT),age=performance.timeOrigin-inherited;
  return Number.isFinite(inherited)&&age>=0&&age<10000?inherited:performance.timeOrigin;
}

export const hookDeadline=(startedAt:number,budget:number)=>performance.now()+budget-Math.max(0,Date.now()-startedAt);


export function remainingTime(deadline:number|undefined,limit:number):number{
  const left=deadline===undefined?limit:Math.min(limit,Math.floor(deadline-performance.now()));
  if(left<=0)throw new BridgeError('timeout','本次操作的总时间预算已用完。');
  return left;
}
