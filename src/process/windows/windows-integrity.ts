import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import {withWindowsDirectoryHelper} from './windows-hook-identity.js';

const execute=promisify(execFile);


export async function protectWindowsDirectory(directory:string,medium:boolean,recursive:boolean):Promise<void>{
  await withWindowsDirectoryHelper(binary=>execute(binary,['directory-acl',path.resolve(directory),medium?'medium':'preserve',recursive?'recursive':'root'],{windowsHide:true}));
}
