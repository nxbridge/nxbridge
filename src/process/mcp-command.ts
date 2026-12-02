import {accessSync,closeSync,constants,openSync,readSync,realpathSync,statSync} from 'node:fs';
import path from 'node:path';
import {sameDirectory} from '../shared/files.js';
import {windowsArguments,type ProcessIdentity} from './process.js';

export interface McpCommand {
  command:string;
  args?:readonly string[];
  cwd?:string;
  env?:Record<string,string>;
}
export interface McpCommandContext {cwd?:string;path?:string;pathExt?:string}

                                                   
export function mcpArgumentsProvable(args:readonly string[],platform=process.platform):boolean{
  return platform!=='darwin'||args.every(value=>value!==''&&!/[\s'"]/.test(value));
}

const sameFile=(first:string,second:string):boolean=>{
  try{return sameDirectory(realpathSync.native(first),realpathSync.native(second));}
  catch{return false;}
};
const environment=(value:Record<string,string>|undefined,name:string):string|undefined=>
  Object.entries(value??{}).find(([key])=>process.platform==='win32'?key.toUpperCase()===name:key===name)?.[1];

function resolveCommand(command:string,cwd:string,context:McpCommandContext,env?:Record<string,string>):string|undefined{
  const extensions=process.platform==='win32'?(environment(env,'PATHEXT')??context.pathExt??'.EXE;.CMD;.BAT;.COM').split(';'):[''];
  const filenames=process.platform==='win32'&&!path.extname(command)?[...extensions.filter(Boolean).map(extension=>command+extension.toLowerCase()),command]:[command];
  const directories=path.isAbsolute(command)||/[\\/]/.test(command)?['']:(environment(env,'PATH')??context.path)?.split(path.delimiter);
  if(!directories)return;
  for(const directory of directories)for(const filename of filenames){
    const candidate=directory?path.resolve(cwd,directory,filename):path.resolve(cwd,filename);
    try{if(statSync(candidate).isFile()){if(process.platform!=='win32')accessSync(candidate,constants.X_OK);return candidate;}}catch{                                }
  }
}

function shebang(file:string):string|undefined{
  let fd:number|undefined;
  try{
    fd=openSync(file,'r');const bytes=Buffer.alloc(4096),length=readSync(fd,bytes,0,bytes.length,0);
    const line=bytes.subarray(0,length).toString('utf8').split(/\r?\n/,1)[0];
    return line?.startsWith('#!')?line.slice(2).trim():undefined;
  }finally{if(fd!==undefined)closeSync(fd);}
}

                                            
function splitInterpreter(line:string):string[]|undefined{
  if(/[$`]/.test(line))return;
  const tokens:string[]=[],pattern=/'([^']*)'|"([^"\\]*(?:\\.[^"\\]*)*)"|([^\s'"\\]+)|\\(.)/g;
  let token='',end=0,quoted=false;
  for(const match of line.matchAll(pattern)){
    const gap=line.slice(end,match.index);
    if(gap&&!/^\s+$/.test(gap))return;
    if(gap&&(token||quoted)){tokens.push(token);token='';quoted=false;}
    if(match[1]!==undefined||match[2]!==undefined)quoted=true;
    token+=match[1]??match[2]?.replace(/\\(.)/g,'$1')??match[3]??match[4]??'';
    end=match.index!+match[0].length;
  }
  if(line.slice(end).trim())return;
  if(token||quoted)tokens.push(token);
  return tokens;
}

interface Invocation {image:string;args:{value:string;file?:true}[]}
                                                                 
export function mcpInterpreter(line:string,platform=process.platform):{command:string;args:string[]}|undefined{
  const directive=platform==='darwin'?line.split('#',1)[0]!.trim():line;
  const match=/^(\S+)(?:\s+(.*))?$/.exec(directive);if(!match)return;
  let command=match[1]!,args=match[2]?(platform==='darwin'?match[2].split(/[ \t]+/):[match[2]]):[];
  if(path.posix.basename(command)==='env'){
    const first=args[0]??'';
    if(first==='-S'||first==='--split-string'){
      const split=args[1]===undefined?undefined:splitInterpreter(args[1]);if(!split)return;args=[...split,...args.slice(2)];
    }else{
      const option=/^(?:-S(?:\s+|$)|--split-string(?:=|\s+))/.exec(first);
      if(option){const split=splitInterpreter(first.slice(option[0].length));if(!split)return;args=[...split,...args.slice(1)];}
    }
    if(!args.length||!args[0]||args[0].startsWith('-')||args[0].includes('='))return;
    command=args[0];args=args.slice(1);
  }
  return{command,args};
}
function invocation(file:string,args:Invocation['args'],cwd:string,context:McpCommandContext,env:Record<string,string>|undefined,seen=new Set<string>()):Invocation|undefined{
  const canonical=realpathSync.native(file);
  if(seen.has(canonical)||seen.size>=8)return;
  seen.add(canonical);
  const line=shebang(canonical);
  if(!line)return{image:canonical,args};
  const interpreter=mcpInterpreter(line);if(!interpreter)return;
  const resolved=resolveCommand(interpreter.command,cwd,context,env);if(!resolved)return;
  return invocation(resolved,[...interpreter.args.map(value=>({value})),{value:file,file:true},...args],cwd,context,env,seen);
}

                                                       
function batchArgument(value:string):string|undefined{
  if(/[\0\r\n]/.test(value))return;
  const quote=!value||value.endsWith('\\')||[...value].some(character=>
    character.charCodeAt(0)<128&&!/[\w#$*+./:?@\\-]/.test(character)||/[\x00-\x1f\x7f-\x9f]/.test(character));
  let encoded=value.replace(/(\\*)"/g,(_match,slashes:string)=>slashes+slashes+'""').replace(/%/g,'%%cd:~,%');
  if(quote)encoded='"'+encoded.replace(/\\+$/,slashes=>slashes+slashes)+'"';
  return encoded;
}
function commandShellMatches(image:string,line:string|undefined,file:string,args:readonly string[],cwd:string):boolean{
  if(process.platform!=='win32'||!/\.(?:cmd|bat)$/i.test(file))return false;
  const system=process.env.SystemRoot;
  if(!line||!system||!sameFile(image,path.join(system,'System32','cmd.exe')))return false;
  const prelude=/^\s*(?:"[^"]*"|[^\s"]+) \/e:ON \/v:OFF \/d \/c /i.exec(line);if(!prelude)return false;
  const payload=line.slice(prelude[0].length);if(!payload.startsWith('""'))return false;
  const closing=payload.indexOf('"',2);if(closing<0)return false;
  const script=payload.slice(2,closing);
                                          
  if(/[\0\r\n%]/.test(script)||!sameFile(path.resolve(cwd,script),file))return false;
  const encoded=args.map(batchArgument);if(encoded.some(value=>value===undefined))return false;
  return payload.slice(closing+1)===(encoded.length?' '+encoded.join(' '):'')+'"';
}

                                                
export function matchesMcpCommand(candidate:ProcessIdentity,observed:readonly string[]|string,command:McpCommand,context:McpCommandContext={}):boolean{
  const line=typeof observed==='string'?observed:undefined,argv=typeof observed==='string'?windowsArguments(observed):observed;
  if(!candidate.image||!argv.length)return false;
  const args=command.args??[];if(!mcpArgumentsProvable(args))return false;
  const cwd=command.cwd?path.resolve(context.cwd??process.cwd(),command.cwd):context.cwd??process.cwd();
  const file=resolveCommand(command.command,cwd,context,command.env);
  if(file)try{
    if(commandShellMatches(candidate.image,line,file,args,cwd))return true;
    const expected=invocation(file,args.map(value=>({value})),cwd,context,command.env);
    if(expected&&!mcpArgumentsProvable(expected.args.slice(0,expected.args.length-args.length).map(arg=>arg.value)))return false;
    if(expected&&sameFile(expected.image,candidate.image)&&expected.args.length===argv.length-1
      &&expected.args.every((arg,index)=>arg.file?!!argv[index+1]&&sameFile(arg.value,path.resolve(cwd,argv[index+1]!)):arg.value===argv[index+1]))return true;
  }catch{                              }
                                       
  if(path.isAbsolute(command.command))return sameFile(command.command,candidate.image)&&args.length===argv.length-1&&args.every((arg,index)=>arg===argv[index+1]);
  if(path.basename(command.command)!==command.command)return false;
  const basename=(value:string)=>process.platform==='win32'?path.basename(value).toLowerCase().replace(/\.exe$/,''):path.basename(value);
  return basename(command.command)===basename(argv[0]!)&&basename(candidate.image)===basename(command.command)
    &&args.length===argv.length-1&&args.every((arg,index)=>arg===argv[index+1]);
}
