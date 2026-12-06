import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdtempSync, readFileSync, readdirSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';


const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),committed=path.join(root,'publish');
const manifest=directory=>JSON.parse(readFileSync(path.join(directory,'publish.json'),'utf8'));
function hashes(directory,prefix='',files={}){
  for(const item of readdirSync(directory,{withFileTypes:true})){
    const filename=path.join(directory,item.name),relative=prefix+item.name;
    if(item.isDirectory())hashes(filename,relative+'/',files);
    else if(relative!=='publish.json')files[relative]=createHash('sha256').update(readFileSync(filename)).digest('hex');
  }
  return files;
}
const differences=(expected,actual)=>[...new Set([...Object.keys(expected),...Object.keys(actual)])].filter(name=>expected[name]!==actual[name]).sort();

if(!existsSync(path.join(committed,'publish.json'))){process.stdout.write('没有提交的 publish/，跳过发布产物核对。\n');process.exit(0);}
const scratch=mkdtempSync(path.join(os.tmpdir(),'nxbridge-publish-check-')),fresh=path.join(scratch,'publish');
try{
  const build=spawnSync(process.execPath,[path.join(root,'tools','build-publish.mjs'),'--output',fresh,'--check'],{cwd:root,encoding:'utf8'});
  if(build.status!==0){process.stderr.write(build.stderr||build.stdout);throw Error('核对用的临时构建失败。');}
  const recorded=manifest(committed),rebuilt=manifest(fresh);
  const tampered=differences(recorded.files,hashes(committed)),stale=differences(rebuilt.files,recorded.files);
  for(const name of tampered)process.stderr.write('publish/ 文件与 publish.json 记录不一致：'+name+'\n');
  for(const name of stale)process.stderr.write('publish/ 落后于源码：'+name+'\n');
  if(tampered.length||stale.length||recorded.buildId!==rebuilt.buildId){
    process.stderr.write(`publish/ 需要重建（提交的 ${recorded.buildId}，当前源码构建 ${rebuilt.buildId}）：运行 npm run build:publish 后一并提交。\n`);
    process.exitCode=1;
  }
}finally{rmSync(scratch,{recursive:true,force:true});}
