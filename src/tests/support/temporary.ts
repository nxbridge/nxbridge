import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { cleanupTestProcesses, registerTestDirectory } from '../../process/test-processes.js';
import {delay} from '../../shared/time.js';

interface FixtureRoot {realPath:string;linkedNodes:Set<string>}
const fixtureRoots=new Map<string,FixtureRoot>();
function inside(root:string,file:string):boolean{
  const relative=path.relative(root,file);
  return relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative);
}

export function fixtureHardLink(source:string,destination:string):void{
  const origin=path.resolve(source),target=path.resolve(destination);
  const candidates=[...fixtureRoots].filter(([root])=>inside(root,origin)&&inside(root,target));
  if(!candidates.length)throw Error('测试硬链接的来源和目标必须位于同一隔离夹具内。');
  const realOrigin=realpathSync.native(origin),realParent=realpathSync.native(path.dirname(target));
  if(!candidates.some(([,root])=>inside(root.realPath,realOrigin)&&inside(root.realPath,realParent)))throw Error('测试硬链接的来源或目标经过了夹具外的路径。');
  linkSync(realOrigin,path.join(realParent,path.basename(target)));
}


export function readOnlyNodeFixture(destination:string):void{
  const fixtures=process.env.NXBRIDGE_TEST_WINDOWS_FIXTURES;
  if(process.platform!=='win32'||!fixtures){
    copyFileSync(process.execPath,destination);
    return;
  }
  const target=path.resolve(destination),realParent=realpathSync.native(path.dirname(target));
  const fixture=[...fixtureRoots].find(([root,value])=>inside(root,target)&&inside(value.realPath,realParent))?.[1];
  if(!fixture)throw Error('只读宿主程序的目标必须位于已登记的隔离夹具内。');
  const source=path.join(fixtures,'node.exe'),sourceFile=lstatSync(source,{bigint:true}),runningNode=statSync(process.execPath,{bigint:true});
  if(!sourceFile.isFile()||!inside(fixtures,realpathSync.native(source))||sourceFile.dev===runningNode.dev&&sourceFile.ino===runningNode.ino){
    throw Error('只读宿主程序必须使用本轮监督器创建的独立副本。');
  }
  const realTarget=path.join(realParent,path.basename(target));
  try{linkSync(source,realTarget);}catch(error){
    if((error as NodeJS.ErrnoException).code!=='EXDEV')throw error;

    copyFileSync(source,realTarget);
    return;
  }
  fixture.linkedNodes.add(path.relative(fixture.realPath,realTarget));
}


function prepareFixtureRemoval(directory:string,linkedNodes:Set<string>,relativeDirectory=''):void{
  for(const entry of readdirSync(directory,{withFileTypes:true})){
    const filename=path.join(directory,entry.name),relative=path.join(relativeDirectory,entry.name);


    if(entry.isSymbolicLink()||linkedNodes.has(relative)){unlinkSync(filename);continue;}
    if(entry.isDirectory())prepareFixtureRemoval(filename,linkedNodes,relative);else if(entry.isFile())chmodSync(filename,0o666);
  }
  chmodSync(directory,0o700);
}
async function removeFixture(directory:string,linkedNodes:Set<string>):Promise<void>{
  for(let attempt=0;;attempt++)try{
    if(process.platform==='win32'&&existsSync(directory))prepareFixtureRemoval(directory,linkedNodes);
    rmSync(directory,{recursive:true});return;
  }catch(error){
    const code=(error as NodeJS.ErrnoException).code;
    if(code==='ENOENT'&&!existsSync(directory))return;

    if(attempt>=6||!['ENOENT','EBUSY','EPERM','ENOTEMPTY','EMFILE','ENFILE'].includes(code??''))throw error;

    await delay(200*(attempt+1));
  }
}
export function temporaryDirectory(root=tmpdir()):{directory:string;cleanup:()=>Promise<void>}{
  const directory=mkdtempSync(path.join(root,'nxbridge-test-'));
  const fixture:FixtureRoot={realPath:realpathSync.native(directory),linkedNodes:new Set()};
  fixtureRoots.set(path.resolve(directory),fixture);
  registerTestDirectory(directory);
  return{directory,cleanup:async()=>{if(path.dirname(path.resolve(directory))!==path.resolve(root)||!path.basename(directory).startsWith('nxbridge-test-'))throw Error('临时目录越界');const cleanup=await cleanupTestProcesses(directory);if(cleanup.notes.length)throw Error('隔离进程回收未完成，保留测试目录：'+cleanup.notes.join('；'));await removeFixture(directory,fixture.linkedNodes);fixtureRoots.delete(path.resolve(directory));}};
}
export function temporary(t:TestContext):string{const tmp=temporaryDirectory();t.after(tmp.cleanup);return tmp.directory;}


export function temporaryAlias(t:TestContext):string{
  const root=temporary(t),actual=path.join(root,'actual'),alias=path.join(root,'alias');
  mkdirSync(actual);symlinkSync(actual,alias,process.platform==='win32'?'junction':'dir');
  return alias;
}
