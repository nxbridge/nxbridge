import path from 'node:path';
import {readJson} from '../../shared/files.js';
import type { SessionRecord } from './claude-inbox.js';
import {BridgeError} from '../../shared/errors.js';


export function assertClaudeSession(configHome:string|undefined,sessionId:string,native:{pid:number;procStart:string}):void{
  const unavailable=()=>new BridgeError('claude_session_unverified','Claude 原生会话登记暂时无法核验，未消费通知。');
  if(!configHome)throw unavailable();
  const file=path.join(configHome,'sessions',native.pid+'.json');
  let record:SessionRecord;
  try{record=readJson<SessionRecord>(file);}
  catch(error){

    if(!(error instanceof SyntaxError))throw unavailable();
    try{record=readJson<SessionRecord>(file);}catch{throw unavailable();}
  }
  if(!record||typeof record.sessionId!=='string'||typeof(record.procStartFt??record.procStart)!=='string')throw unavailable();
  if(record.sessionId!==sessionId||(record.procStartFt??record.procStart)!==native.procStart)throw new BridgeError('session_changed','Claude 原生会话已切换，未消费旧上下文的通知。');
}
