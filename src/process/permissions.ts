import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {chmodSync} from 'node:fs';
import path from 'node:path';
import {windowsTool} from '../shared/windows-tools.js';
import {protectWindowsDirectory} from './windows/windows-integrity.js';
import {stateDirectory} from '../storage/state-directory.js';
const execute=promisify(execFile);
const privateDirectories=new Map<string,Promise<void>|null>();


export async function privateDirectory(directory: string,repair=false,recursiveRepair=false): Promise<void> {
  const created=stateDirectory(directory,0o700),key=path.resolve(directory),pending=privateDirectories.get(key);
  if(pending){if(repair)await pending.catch(()=>{});else await pending;}
  if(created===undefined&&!repair&&privateDirectories.get(key)!==null)return;
  const work=protectDirectory(directory,repair,recursiveRepair);privateDirectories.set(key,work);
  try{await work;if(privateDirectories.get(key)===work)privateDirectories.delete(key);}

  catch(error){if(privateDirectories.get(key)===work)privateDirectories.set(key,null);throw error;}
}

async function protectDirectory(directory:string,repair:boolean,recursiveRepair:boolean):Promise<void>{
  if (process.platform === 'win32') {


    await protectWindowsDirectory(directory,repair&&await isElevated(),recursiveRepair);
  } else chmodSync(directory, 0o700);
}

let elevated: Promise<boolean> | undefined;
export function isElevated(): Promise<boolean> {
  if (process.platform !== 'win32') return Promise.resolve(false);
  return elevated ??= execute(windowsTool('whoami.exe'), ['/groups', '/fo', 'csv', '/nh'], { windowsHide: true })
    .then(({ stdout }) => /S-1-16-(12288|16384)(?!\d)/.test(stdout))
    .catch(error=>{elevated=undefined;throw error;});
}
