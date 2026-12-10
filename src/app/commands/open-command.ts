import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { administrativeTarget, type TargetSelector } from '../../broker/pairing/admin-target.js';
import { brokerCall } from '../../ipc/ipc.js';
import { terminalText } from '../../integration/mcp/presentation.js';
import {BridgeError} from '../../shared/errors.js';
import {hostLabel,type Host} from '../../types.js';

export interface OpenCandidate {member_id:string;name:string;partner_name:string;session_id:string|null;cwd:string}
export interface OpenCandidatesResult {candidates:OpenCandidate[];reason?:'needs_human'|'background'}

export function formatOpenCandidateList(host:Host,candidates:readonly OpenCandidate[],interrupt=false):string{
  const hostName=hostLabel(host);
  const suffix=host==='claude'&&interrupt?' --interrupt':'';
  return candidates.map((row,index)=>
    `  ${index+1}. ${hostName}「${row.name}」${row.partner_name?` ↔ ${row.partner_name}`:''} · ${row.cwd} · nxbridge open ${host} --member ${row.member_id}${suffix}`
  ).join('\n');
}

export async function selectOpenCandidate(
  host:Host,
  result:OpenCandidatesResult,
  {interrupt=false,isTty=Boolean(stdin.isTTY),write=(text:string)=>{stdout.write(text);},prompt}:
  {interrupt?:boolean;isTty?:boolean;write?:(text:string)=>void;prompt?:(question:string)=>Promise<string>}={},
):Promise<TargetSelector|undefined>{
  const {candidates,reason}=result;
  if(!candidates.length)return{};
  if(candidates.length===1)return{peer_id:candidates[0]!.member_id};
  const hostName=hostLabel(host);
  const list=formatOpenCandidateList(host,candidates,interrupt);
  const prefix=reason==='needs_human'?`这个项目有多个等待人工处理的后台 ${hostName}`:`这个项目有多个可切到前台的后台 ${hostName}`;
  if(!isTty)throw new BridgeError('open_selection_required',terminalText(`${prefix}，请运行下面其中一条命令：\n${list}`));
  write(terminalText(`${prefix}：\n${list}`)+'\n');
  let answer='';
  if(prompt){
    answer=(await prompt('输入编号，直接回车取消：')).trim();
  }else{
    const input=createInterface({input:stdin,output:stdout});
    try{answer=(await input.question('输入编号，直接回车取消：')).trim();}
    finally{input.close();}
  }
  if(!answer)return;
  const candidate=/^[1-9]\d*$/.test(answer)?candidates[Number(answer)-1]:undefined;
  if(!candidate)throw new BridgeError('invalid_selection',`编号无效，未打开任何会话；请重新运行 nxbridge open ${host}。`);
  return{peer_id:candidate.member_id};
}


export async function openTarget(host:Host,args:string[],interrupt=false):Promise<TargetSelector|undefined>{
  const selected=await administrativeTarget(args);
  if((host!=='codex'&&host!=='claude')||Object.keys(selected).length)return selected;
  const result=await brokerCall<OpenCandidatesResult>('open.candidates',{cwd:process.cwd(),host,include_all:true});
  if(!result.candidates.length)return selected;
  return selectOpenCandidate(host,result,{interrupt});
}
