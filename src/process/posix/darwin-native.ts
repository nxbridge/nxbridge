import {embeddedSource} from "../../shared/embedded-source.js";
import {isUtf8} from 'node:buffer';
import {execFile,type ExecFileOptionsWithStringEncoding} from 'node:child_process';
import path from 'node:path/posix';
import {promisify} from 'node:util';
import {BridgeError} from '../../shared/errors.js';

type Run=(binary:string,args:string[],options:ExecFileOptionsWithStringEncoding)=>Promise<{stdout:string}>;
const execute=promisify(execFile),unverified=()=>new BridgeError('process_identity_unknown','macOS 原生进程参数无法核验。');

interface LsofFile {pid:number;fd:string;type?:string;device?:string;name?:string}
export function parseLsofFields(text:string):LsofFile[]{
  const files:LsofFile[]=[];let pid=0,current:LsofFile|undefined;
  for(const field of text.split(text.includes('\0')?'\0':'\n')){
    const line=field.replace(/^\n+/,''),key=line[0],value=line.slice(1);
    if(key==='p'){pid=Number(value);current=undefined;}
    else if(key==='f'){current={pid,fd:value};files.push(current);}
    else if(current){if(key==='t')current.type=value;if(key==='d'||key==='D'&&!current.device)current.device=value.toLowerCase();if(key==='n')current.name=value;}
  }
  return files;
}


const argumentQuery=                                 embeddedSource("javascript", `
function run(args) {
 ObjC.import('Foundation');
 ObjC.bindFunction('sysctl',['int',['void *','unsigned int','void *','unsigned long *','void *','unsigned long']]);
 var mib=$.NSData.alloc.initWithBase64EncodedStringOptions(args[0],0),size=Ref();
 if($.sysctl(mib.bytes,3,null,size,null,0)!==0)return '';
 var length=Number(size[0]);if(!Number.isSafeInteger(length)||length<5||length>4194304)return '';
 var data=$.NSMutableData.dataWithLength(length);
 if($.sysctl(mib.bytes,3,data.mutableBytes,size,null,0)!==0)return '';
 data.setLength(Number(size[0]));
 return ObjC.unwrap(data.base64EncodedStringWithOptions(0));
}
`);


export function parseDarwinArguments(bytes:Buffer):string[]|undefined{
  if(bytes.length<5)return;
  const count=bytes.readInt32LE(),imageEnd=bytes.indexOf(0,4);
  if(imageEnd<=4||count<1||count>bytes.length-imageEnd-1)return;
  let from=imageEnd+1;
  while(from<bytes.length&&bytes[from]===0)from++;
  const args:string[]=[];
  for(let i=0;i<count;i++){
    const end=bytes.indexOf(0,from);if(end<0)return;
    const arg=bytes.subarray(from,end);if(!isUtf8(arg))return;
    args.push(arg.toString('utf8'));from=end+1;
  }
  return args;
}

export async function readDarwinArguments(pid:number,timeout:number,run:Run=execute):Promise<string[]>{
  const mib=Buffer.alloc(12);mib.writeInt32LE(1,0);mib.writeInt32LE(49,4);mib.writeInt32LE(pid,8);
  let phase:'query'|'decode'='query';
  try{
    const {stdout}=await run('/usr/bin/osascript',['-l','JavaScript','-e',argumentQuery,'--',mib.toString('base64')],{encoding:'utf8',timeout,maxBuffer:6*1024*1024});
    phase='decode';
    const args=parseDarwinArguments(Buffer.from(stdout.trim(),'base64'));if(args)return args;
  }catch{                                                  }
  throw Object.assign(unverified(),{phase});
}


const socketInfo={size:792,type:176,family:184,options:188,kind:256,address:280,stream:1,unix:1,accept:0x2,unixKind:3};
export function parseDarwinListener(bytes:Buffer):string|undefined{
  const {size,type,family,options,kind,address,stream,unix,accept,unixKind}=socketInfo;
  if(bytes.length!==size||bytes.readInt32LE(type)!==stream||bytes.readInt32LE(family)!==unix||!(bytes.readUInt16LE(options)&accept)||bytes.readInt32LE(kind)!==unixKind)return;
  const length=bytes[address]!;
  if(bytes[address+1]!==unix||length<3||length>106)return;
  const value=bytes.subarray(address+2,address+length),nul=value.indexOf(0),name=nul<0?value:value.subarray(0,nul);
  if(!isUtf8(name))return;
  const filename=name.toString('utf8');if(path.isAbsolute(filename))return filename;
}

const listenerQuery=                                 embeddedSource("javascript", `
function run(args) {
 ObjC.import('Foundation');
 ObjC.bindFunction('proc_pidfdinfo',['int',['int','int','int','void *','int']]);
 var pid=Number(args[0]),length=Number(args[1]),data=$.NSMutableData.dataWithLength(length),result=[];
 for(var i=2;i<args.length;i++){
  if($.proc_pidfdinfo(pid,Number(args[i]),3,data.mutableBytes,length)===length)result.push(ObjC.unwrap(data.base64EncodedStringWithOptions(0)));
 }
 return result.join('\\n');
}
`);

export async function readDarwinListeners(pid:number,descriptors:number[],run:Run=execute):Promise<string[]>{
  if(!descriptors.length)return[];
  const {stdout}=await run('/usr/bin/osascript',['-l','JavaScript','-e',listenerQuery,'--',String(pid),String(socketInfo.size),...descriptors.map(String)],{encoding:'utf8',timeout:2000,maxBuffer:1024*1024});
  return stdout.split('\n').flatMap(line=>{const file=line&&parseDarwinListener(Buffer.from(line,'base64'));return file?[file]:[];});
}
