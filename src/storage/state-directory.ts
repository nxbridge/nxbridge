import {closeSync,fsyncSync,mkdirSync,openSync} from 'node:fs';
import {open} from 'node:fs/promises';
import path from 'node:path';

const pendingDirectories=new Map<string,string>();

function directorySyncFailure(directory:string,error:unknown):void{

  if(['EACCES','EPERM','EINVAL','ENOTSUP','EOPNOTSUPP','ENOSYS'].includes((error as NodeJS.ErrnoException).code??''))return;
  if(error instanceof Error)error.message='状态目录无法同步 '+directory+'：'+error.message;
  throw error;
}


export function syncDirectory(directory:string):void{
  if(process.platform==='win32')return;
  let descriptor:number|undefined;
  try{descriptor=openSync(directory,'r');fsyncSync(descriptor);}
  catch(error){directorySyncFailure(directory,error);}
  finally{if(descriptor!==undefined)closeSync(descriptor);}
}

export async function syncDirectoryAsync(directory:string):Promise<void>{
  if(process.platform==='win32')return;
  let handle:Awaited<ReturnType<typeof open>>|undefined;
  try{handle=await open(directory,'r');await handle.sync();}
  catch(error){directorySyncFailure(directory,error);}
  finally{await handle?.close();}
}


export function stateDirectory(directory:string,mode=0o777):string|undefined{
  const resolved=path.resolve(directory),created=mkdirSync(resolved,{recursive:true,mode});
  if(process.platform==='win32')return created;
  if(created!==undefined){
    const parent=path.dirname(created),pending=pendingDirectories.get(resolved);
    if(pending===undefined||parent.length<pending.length)pendingDirectories.set(resolved,parent);
  }
  const through=pendingDirectories.get(resolved);if(through===undefined)return created;

  for(let current=resolved;;){
    syncDirectory(current);if(current===through)break;current=path.dirname(current);
  }
  pendingDirectories.delete(resolved);
  return created;
}
