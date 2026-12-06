import type { Message, Peer } from '../../types.js';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import {markdownInline,markdownProse,trimTrailingPunctuation} from './markdown-spans.js';

export interface FileReference { path:string; start?:number; end?:number }
export type DeliveryMessage = Message & { hint?:string;notice?:boolean;noticeSource?:string;beforeSubmit?:(deadline?:number)=>Promise<boolean>;senderSnapshot?:()=>Peer };

function unsafeWindowsPath(value:string):boolean{
  const windows=value.replaceAll('/','\\');

  return /^\\{2,}|^\\(?:\?\?|Device|Global\?\?)(?:\\|$)/i.test(windows)||windows.split('\\').some(component=>{
    const base=component.split(/[.:]/,1)[0]!.trimEnd();
    return /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|(?:COM|LPT)[1-9¹²³])$/i.test(base);
  });
}
interface FileReferenceIo {platform:NodeJS.Platform;exists:(file:string)=>boolean;home:()=>string}
const defaultIo:FileReferenceIo={platform:process.platform,exists:existsSync,home:homedir};
const MAX_PROBES=256;


export function parseFileReferences(body:string,cwd=process.cwd(),io:FileReferenceIo=defaultIo):FileReference[]{
  const windows=io.platform==='win32',filesystem=windows?path.win32:path.posix;
  const found=new Map<string,FileReference>(),probes=new Map<string,boolean>();
  const add=(raw:string)=>{
    let filename=trimTrailingPunctuation(raw.trim(),'.,;!?，；。！？');
    if(!filename||/^[a-z][a-z\d+.-]*:\/\//i.test(filename)||/^(?:www\.|mailto:)/i.test(filename))return;
    const address=filename.indexOf('@',1),dot=filename.lastIndexOf('.');
    if(address!==-1&&dot>address+1&&dot<filename.length-1&&!/[/\\\s]/.test(filename))return;
    let start:number|undefined,end:number|undefined;
    const range=/(?::([1-9]\d*)(?:-([1-9]\d*))?|#L([1-9]\d*)(?:-L?([1-9]\d*))?)$/i.exec(filename);
    if(range){
      start=Number(range[1]??range[3]);end=range[2]||range[4]?Number(range[2]??range[4]):undefined;
      if(!Number.isSafeInteger(start)||(end!==undefined&&(!Number.isSafeInteger(end)||end<start)))return;
      filename=filename.slice(0,range.index);
    }
    if(/^(?:v?\d+\.)+\d+$/i.test(filename)||/[#?*|=<>\r\n]/.test(filename)||/:(?![\\/])/.test(filename))return;

    if(filename.includes(':')&&!/^[a-z]:[\\/][^:]+$/i.test(filename))return;
    const normalized=filename.replaceAll('\\','/').replace(/^(?:\.\/)+/,'');
    if(!normalized||/^(?:\.{1,2}|\/|~\/?)$/.test(normalized))return;
    const leaf=normalized.replace(/\/$/,'').split('/').at(-1)!;
    if(!/^[\p{L}\p{N}_.@~ /+\-:]+$/u.test(normalized)||!/[\p{L}\p{N}_]/u.test(leaf))return;
    if(!normalized.includes('/')&&!/\.[\p{L}\d]+$/u.test(leaf)&&start===undefined)return;
    if(windows&&unsafeWindowsPath(filename))return;
    const resolved=/^~[\\/]/.test(filename)?filesystem.join(io.home(),filename.slice(2)):filename;
    const target=windows||!path.win32.isAbsolute(resolved)?filesystem.resolve(cwd,resolved):resolved;
    if(windows&&unsafeWindowsPath(target))return;
    const ref={path:filename,...(start===undefined?{}:{start}),...(end===undefined?{}:{end})};
    const normalizedTarget=filesystem.resolve(cwd,target).replaceAll('\\','/').replace(/\/$/,''),pathKey=windows?normalizedTarget.toLowerCase():normalizedTarget;
    let exists=probes.get(pathKey);
    if(exists===undefined){if(probes.size>=MAX_PROBES)return;exists=io.exists(target);probes.set(pathKey,exists);}
    if(!exists)return;
    const key=JSON.stringify([pathKey,start,end??start]);
    if(!found.has(key))found.set(key,ref);
  };
  const prose:string[]=[];
  for(const range of markdownProse(body))prose.push(body.slice(range.start,range.end));
  const rest=prose.join('\n').replace(/\[[^\[\]\r\n]*\]\(\s*(?:<([^<>\r\n]+)>|([^\s()]+))(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))?\s*\)/g,(_all,angle:string|undefined,target:string|undefined)=>{add(angle??target!);return ' ';});
  const parts:string[]=[];let offset=0;
  for(const span of markdownInline(rest,{start:0,end:rest.length})){
    add(rest.slice(span.contentStart,span.contentEnd));parts.push(rest.slice(offset,span.start));offset=span.end;
  }
  parts.push(rest.slice(offset));
  const bare=parts.join(' ').replace(/\b(?:[a-z][a-z\d+.-]*:\/\/|www\.)[^\s<>]+/gi,' ');
  for(const token of bare.match(/[^\s`<>"'“”‘’「」『』()[\]{},;，；。：！？、]+/gu)??[])add(token);
  return [...found.values()];
}

export function fileHintFields(body:string,cwd=process.cwd()):{hint?:string}{
  const count=parseFileReferences(body,cwd).length;

  return count<2?{}:{hint:`nxbridge: ${count} file refs; if reading: one parallel call, mind encoding`};
}
