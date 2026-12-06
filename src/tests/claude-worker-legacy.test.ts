import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {chmodSync,mkdirSync,writeFileSync} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {childCall,claudeChildFile,type ClaudeChildRecord} from '../hosts/claude/claude-child.js';
import {fileHashes,IPC_AUTH_MANIFEST_ENTRY,legacyBrokerRuntime,stageRuntime} from '../install/runtime-install.js';
import {managedMarker} from '../install/installation.js';
import {ensureHome} from '../ipc/home.js';
import {ipcToken} from '../ipc/token.js';
import {recordOwnedProcess,forgetOwnedProcess,currentLinuxBootId,rememberOwnedChild,releaseOwnedProcess} from '../process/owned-processes.js';
import {processIdentity} from '../process/process.js';
import {atomicJson} from '../shared/files.js';
import {temporaryDirectory} from './support/temporary.js';

test('旧托管 Claude 只在核验归属后收取限用的控制请求',{skip:process.platform!=='linux'},async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),source=path.join(temp.directory,'source');
  const worker=await processIdentity(process.pid),peerId='legacy-worker',sessionId=randomUUID();
  const name='cc-'+createHash('sha256').update(peerId).digest('hex').slice(0,16)+'.sock';
  const parent=path.join(home,'run'),address=path.join(parent,name);
  await ensureHome(home);
  const token=ipcToken(home),received:string[]=[],sockets=new Set<net.Socket>();
  const server=net.createServer(socket=>{
    sockets.add(socket);socket.on('close',()=>sockets.delete(socket));socket.on('error',()=>{});
    socket.setEncoding('utf8');let buffer='';
    socket.on('data',chunk=>{
      buffer+=chunk;const end=buffer.indexOf('\n');if(end<0)return;
      const request=JSON.parse(buffer.slice(0,end));
      if(request.token!==token){if(request.token!==undefined)received.push('无效令牌');socket.destroy();return;}
      received.push(request.method);
      socket.end(JSON.stringify({jsonrpc:'2.0',id:request.id,result:{method:request.method}})+'\n');
    });
  });
  const owned:Awaited<ReturnType<typeof recordOwnedProcess>>[]=[];
  t.after(async()=>{
    for(const socket of sockets)socket.destroy();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    for(const record of owned)forgetOwnedProcess(record);
    await temp.cleanup();
  });
  const runtimeFile=path.join(parent,`runtime-${worker.pid}-${worker.startedAt}.json`);
  for(const file of ['nxbridge.mjs','question-control.mjs','plugins/claude/bridge.cjs','plugins/codex/bridge.cjs','nxbridge-collaboration.md']){
    const filename=path.join(source,file);mkdirSync(path.dirname(filename),{recursive:true});writeFileSync(filename,'','utf8');
  }
  const stage=async(authenticated:boolean)=>{
    if(authenticated)writeFileSync(path.join(source,IPC_AUTH_MANIFEST_ENTRY),'1\n','utf8');
    const version='0.1.1',files=fileHashes(source,['publish.json']),dependencies={};
    const buildId=version+'-'+createHash('sha256').update(JSON.stringify({files,dependencies})).digest('hex').slice(0,12);
    atomicJson(path.join(source,'publish.json'),{owner:'nxbridge-publish-v1',version,buildId,files,dependencies});
    const candidate=await stageRuntime(home,source);
    atomicJson(runtimeFile,{owner:managedMarker(home),pid:worker.pid,generation:worker.startedAt,entry:candidate.entry,buildId});
    return candidate;
  };
  const legacy=await stage(false);
  server.listen(address);await once(server,'listening');
  const control:ClaudeChildRecord={version:1,bootId:currentLinuxBootId(),worker,peerId,sessionId,cwd:home,address,phase:'active',hasSession:true,updatedAt:Date.now()};
  atomicJson(claudeChildFile(home,peerId),control);
  const register=(role:'claude-worker'|'host-control',member=peerId)=>recordOwnedProcess(home,{role,identity:worker,peerId:member,sessionId,proof:{kind:'spawn'}});
  owned.push(await register('host-control'),await register('claude-worker','foreign-worker'));
  await assert.rejects(childCall(home,control,'status'),{code:'claude_worker_unverified'});
  owned.push(await register('claude-worker'));
  await assert.rejects(childCall(home,{...control,worker:{...worker,startedAt:worker.startedAt+'1'}},'status'),{code:'claude_worker_unverified'});
  await assert.rejects(childCall(home,control,'profile',{model:'opus'}),{code:'ipc_peer_closed',uncertain:false});
  chmodSync(parent,0o777);
  try{await assert.rejects(childCall(home,control,'status'),{code:'claude_worker_unverified'});}
  finally{chmodSync(parent,0o700);}
  assert.deepEqual(received,[]);
  const allowed=['status','profile.get','interrupt','stop'] as const;
  for(const method of allowed)assert.deepEqual(await childCall(home,control,method),{method});
  await t.test('旧协调器合并同代登记，仍拒绝两个不同的活代次',async()=>{
    for(let index=0;index<2;index++)owned.push(await recordOwnedProcess(home,{role:'broker',identity:worker,proof:{kind:'spawn'}}));
    const deadline=()=>performance.now()+5000;
    assert.deepEqual(await legacyBrokerRuntime(home,deadline()),{pid:worker.pid,startedAt:worker.startedAt,buildId:legacy.buildId});
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});await once(child,'spawn');
    const proof=await rememberOwnedChild(home,child,'broker');
    assert.ok(proof);
    try{
      const {pid,startedAt}=proof.identity;
      atomicJson(path.join(parent,`runtime-${pid}-${startedAt}.json`),{owner:managedMarker(home),pid,generation:startedAt,entry:legacy.entry,buildId:legacy.buildId});
      assert.equal(await legacyBrokerRuntime(home,deadline()),undefined);
    }finally{await releaseOwnedProcess(proof);}
  });
  await stage(true);
  await assert.rejects(childCall(home,control,'status'),{code:'claude_worker_unverified'});
  assert.deepEqual(received,allowed);
});
