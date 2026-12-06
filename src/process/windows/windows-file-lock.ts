import {execFile,execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {CLI_PATH} from '../../shared/package-location.js';
import {readJson} from '../../shared/files.js';
import {remainingTime} from '../../shared/time-budget.js';
import {preparedWindowsHelper,windowsHelperStatus,windowsHookIdentityHelper} from './windows-hook-identity.js';

const unavailable='未能确认当前占用进程。';
const execute=promisify(execFile);

function formatOwners(stdout:string):string{
  const rows:unknown=JSON.parse(stdout);
  if(Array.isArray(rows)){
    const owners=rows.filter(row=>Number.isSafeInteger(row?.pid)&&row.pid>0&&typeof row.name==='string').map(row=>"PID "+row.pid+" "+row.name.replace(/[\r\n]/g,' '));
    if(owners.length)return 'Restart Manager 当前占用快照：'+owners.join('、')+'。';
  }
  return unavailable;
}


export function windowsFileLockOwners(filename:string):string{
  if(process.platform!=='win32')return unavailable;
  const deadline=performance.now()+3000;
  const run=(program:string,args:string[])=>execFileSync(program,args,{
    windowsHide:true,timeout:remainingTime(deadline,3000),maxBuffer:32*1024,encoding:'utf8',stdio:['ignore','pipe','pipe'],
  });
  try{
    let binary=preparedWindowsHelper();
    if(!binary){
      const expected=windowsHelperStatus(),home=path.dirname(path.dirname(path.dirname(expected.binary)));
      const state=path.join(home,'setup-state.json');
      if(!expected.prepared&&existsSync(state)&&readJson<{disabled?:boolean}>(state).disabled)return unavailable;

      const result=execFileSync(process.execPath,[CLI_PATH,'prepare-native'],{
        env:{...process.env,NXBRIDGE_HOME:home},windowsHide:true,timeout:remainingTime(deadline,3000),
        maxBuffer:32*1024,encoding:'utf8',stdio:['ignore','pipe','pipe'],
      });
      const prepared=JSON.parse(result).windowsHelper;
      if(prepared?.revision!==expected.revision||prepared.binary!==expected.binary||!prepared.prepared)return unavailable;
      binary=expected.binary;
    }
    return formatOwners(run(binary,['file-owners',path.resolve(filename)]));
  }catch{                                }
  return unavailable;
}

export async function windowsFileLockOwnersAsync(filename:string):Promise<string>{
  if(process.platform!=='win32')return unavailable;
  const deadline=performance.now()+3000;
  try{
    const binary=await windowsHookIdentityHelper(undefined,remainingTime(deadline,3000));
    const {stdout}=await execute(binary,['file-owners',path.resolve(filename)],{
      windowsHide:true,timeout:remainingTime(deadline,3000),maxBuffer:32*1024,encoding:'utf8',
    });
    return formatOwners(stdout);
  }catch{return unavailable;}
}
