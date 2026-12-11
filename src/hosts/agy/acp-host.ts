import path from 'node:path';
import {processArguments,processDescendants,selectNativeHost,type ProcessIdentity} from '../../process/process.js';
import type {AgyAcpHostIdentity} from './contracts.js';
import {matchesExecutableImage} from './hook-bundle.js';

export function hasAgyAcpArguments(args:readonly string[],addDirs:readonly string[]):boolean{
  return args.includes('acp')&&addDirs.length>0&&addDirs.every(dir=>args.some((arg,index)=>arg==='--add-dir'&&args[index+1]===dir));
}


export async function pinAgyAcpHost(
  owned:ProcessIdentity,
  expectedNativeImage:string,
  addDirs:readonly string[],
):Promise<AgyAcpHostIdentity|undefined>{
  if(process.platform==='win32'||!path.isAbsolute(expectedNativeImage)||!/^agy(?:\.exe)?$/i.test(path.basename(expectedNativeImage)))return;
  try{
    const rows=await processDescendants(owned,{identity:owned,posixGroup:true}),byPid=new Map(rows.map(row=>[row.pid,row]));
    const candidates:ProcessIdentity[]=[];
    for(const row of rows){
      if(['Z','X'].includes(row.state??'')||!matchesExecutableImage(row.image,expectedNativeImage))continue;
      const newer=process.platform==='linux'?BigInt(row.startedAt)>=BigInt(owned.startedAt):
        Date.parse(row.startedAt+' UTC')>=Date.parse(owned.startedAt+' UTC');
      if(!newer)continue;
      let ancestor:ProcessIdentity|undefined=row;
      const seen=new Set<number>();
      while(ancestor&&ancestor.parentPid!==owned.pid&&!seen.has(ancestor.pid)){
        seen.add(ancestor.pid);ancestor=byPid.get(ancestor.parentPid);
      }
      if(ancestor?.parentPid!==owned.pid||!hasAgyAcpArguments(await processArguments(row,3000),addDirs))continue;
      candidates.push(row);
    }
    const native=selectNativeHost(candidates,rows);
    return Object.freeze({pid:native.pid,startedAt:native.startedAt,image:expectedNativeImage});
  }catch{

    return;
  }
}
