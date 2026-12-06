import {execFile,type ExecFileOptionsWithStringEncoding} from 'node:child_process';
import {promisify} from 'node:util';
import {normalizePsStart,psEnvironment} from '../process/posix/posix-process.js';
export {parseLsofFields} from '../process/posix/darwin-native.js';

const execute=promisify(execFile);

export function macosEvidenceIdentity(text:string):{pid:number;startedAt:string;image:string}|undefined{
  const row=/^\s*(\d+)\s+\d+\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+\S+\s+\S+\s+(.+?)\s*$/.exec(text);
  return row?{pid:Number(row[1]),startedAt:normalizePsStart(row[2]!),image:row[3]!}:undefined;
}
export async function readMacProcessOutput(binary:string,args:string[],run:(binary:string,args:string[],options:ExecFileOptionsWithStringEncoding)=>Promise<{stdout:string}>=execute):Promise<string>{
  try{return(await run(binary,args,{env:psEnvironment('darwin'),encoding:'utf8',timeout:2000,maxBuffer:1024*1024})).stdout;}
  catch(error){const value=error as {code?:unknown;stdout?:unknown;signal?:unknown;killed?:boolean};if(value.code===1&&!value.signal&&!value.killed&&typeof value.stdout==='string'&&value.stdout.trim())return value.stdout;throw error;}
}
