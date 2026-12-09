import {z} from 'zod';
import type {AgyMemberScope, AgyRoute, AgyStdioMcpServer} from '../../hosts/agy/contracts.js';
import type {Actor, Peer} from '../../types.js';
import {BridgeError} from '../../shared/errors.js';

const tokenKey='NXBRIDGE_AGY_MCP_TOKEN',scopeKey='NXBRIDGE_AGY_MCP_SCOPE';
const scopeSchema=z.object({roomId:z.string().min(1),memberId:z.string().min(1),membershipId:z.string().min(1)}).strict();
const unverified=()=>new BridgeError('agy_mcp_unverified','当前 Gemini 工具不属于已核验的房间会话。');

export function agyMcpServer(entry:string,home:string,scope:AgyMemberScope,token:string,command=process.execPath):AgyStdioMcpServer{
  return{name:'nxbridge',command,args:[entry,'mcp','--host','agy'],env:[
    {name:'NXBRIDGE_HOME',value:home},{name:tokenKey,value:token},{name:scopeKey,value:JSON.stringify(scope)},
  ]};
}

export function agyMcpLaunch(env:NodeJS.ProcessEnv=process.env):{token:string;scope:AgyMemberScope}|undefined{
  const token=env[tokenKey],scope=env[scopeKey];
  if(!token||!scope)return;
  try{return{token,scope:scopeSchema.parse(JSON.parse(scope))};}catch{return;}
}

export interface AgyMcpIdentity {actor:Actor;peer:Peer;route:AgyRoute}


export async function requireAgyMcpIdentity(launch:ReturnType<typeof agyMcpLaunch>,bridge:{pid:number;procStart:string},
  request:(params:{token:string;bridge_pid:number;bridge_proc_start:string})=>Promise<AgyMcpIdentity>):Promise<AgyMcpIdentity>{
  if(!launch)throw unverified();
  const identity=await request({token:launch.token,bridge_pid:bridge.pid,bridge_proc_start:bridge.procStart});
  const {actor,peer,route}=identity,scope=launch.scope;
  if(route.roomId!==scope.roomId||route.membershipId!==scope.membershipId||route.memberId!==scope.memberId
    ||peer.id!==route.memberId||peer.host!=='agy'||actor.host!=='agy'||actor.memberId!==peer.id||actor.sessionId!==route.sessionId
    ||peer.sessionId!==route.sessionId||actor.via)throw unverified();
  return identity;
}
