import { overrideEnvironment } from '../tests/support/environment.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify, stripVTControlCharacters } from 'node:util';
import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { temporaryDirectory } from '../tests/support/temporary.js';
import { publishEnvironment } from './publish-fixture.js';
import { PACKAGE_ROOT } from '../shared/package-location.js';
import { readJson } from '../shared/files.js';
import { brokerCall, ensureBroker } from '../ipc/ipc.js';
import { DEFAULT_CONFIG } from '../config/defaults.js';
import { resolveCli } from '../process/host-command.js';
import { startTerminal, type Terminal } from './portable-terminal-fixture.js';

const execute=promisify(execFile);

const publish=process.env.NXBRIDGE_TEST_PUBLISH_DIR?path.resolve(process.env.NXBRIDGE_TEST_PUBLISH_DIR):path.join(PACKAGE_ROOT,'publish');
const real=(file:string)=>{const value=realpathSync.native(file);return process.platform==='win32'?value.toLowerCase():value;};

function pathNode(env:NodeJS.ProcessEnv=process.env):string{
  for(const directory of (env.PATH??'').split(path.delimiter)){
    const file=directory&&path.join(directory.replace(/^"|"$/g,''),process.platform==='win32'?'node.exe':'node');
    if(file&&existsSync(file))return file;
  }
  throw Error('PATH 中没有 node');
}
function receipts(home:string):any[]{
  const directory=path.join(home,'run','mod-read');if(!existsSync(directory))return[];
  return readdirSync(directory).filter(name=>name.endsWith('.json')&&!name.startsWith('window-')).flatMap(name=>{try{return[readJson<any>(path.join(directory,name))];}catch{return[];}});
}


async function composerLaunch(t:TestContext,hop:boolean):Promise<void>{
  const temp=temporaryDirectory(),root=temp.directory,home=path.join(root,'bridge'),claudehome=path.join(root,'claude'),codexhome=path.join(root,'codex'),mode=hop?'hop':'direct';
  for(const d of [home,claudehome,codexhome])mkdirSync(d,{recursive:true});
  let terminal:Terminal|undefined,requests=0;const errors:string[]=[],done='COMPOSER_LAUNCH_DONE_'+mode.toUpperCase();
  const model=http.createServer(async(req,res)=>{try{
    let raw='';for await(const c of req)raw+=c;
    if(!req.url?.includes('/v1/messages')||req.url.includes('count_tokens')){res.writeHead(200,{'content-type':'application/json'});res.end('{"input_tokens":1,"data":[]}');return;}
    const body=JSON.parse(raw);requests++;const text=body.tools?.some((v:any)=>v.name==='ListAgents')?done:'{"state":"done"}';
    const response={id:'composer-'+requests,type:'message',role:'assistant',model:body.model,content:[{type:'text',text}],stop_reason:'end_turn',stop_sequence:null,usage:{input_tokens:10,output_tokens:5}};
    if(!body.stream){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(response));return;}
    res.writeHead(200,{'content-type':'text/event-stream'});
    for(const e of [{type:'message_start',message:{...response,content:[],stop_reason:null}},{type:'content_block_start',index:0,content_block:{type:'text',text:''}},{type:'content_block_delta',index:0,delta:{type:'text_delta',text}},{type:'content_block_stop',index:0},{type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:5}},{type:'message_stop'}])res.write('event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n');res.end();
  }catch(error){errors.push(String(error));res.writeHead(500);res.end(String(error));}});
  await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));
  const env={NXBRIDGE_HOME:home,CLAUDE_CONFIG_DIR:claudehome,CODEX_HOME:codexhome,ANTHROPIC_API_KEY:'composer-launch-local-key',ANTHROPIC_BASE_URL:`http://127.0.0.1:${(model.address() as any).port}`,DISABLE_AUTOUPDATER:'1',DISABLE_TELEMETRY:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'},restoreEnvironment=overrideEnvironment(env);

  t.after(async()=>{try{await terminal?.close();try{await brokerCall('shutdown',{releaseOwned:false},{home,start:false});}catch{}await temp.cleanup();}finally{model.closeAllConnections();await new Promise<void>(resolve=>model.close(()=>resolve()));restoreEnvironment();}});
  writeFileSync(path.join(home,'config.json'),JSON.stringify({...DEFAULT_CONFIG,implicit:'never',compatibilityWake:'strict',claudeHome:claudehome,codexHome:codexhome}),'utf8');
  writeFileSync(path.join(claudehome,'.claude.json'),JSON.stringify({hasCompletedOnboarding:true,customApiKeyResponses:{approved:[env.ANTHROPIC_API_KEY.slice(-20)],rejected:[]},projects:{[root.replaceAll('\\','/')]:{hasTrustDialogAccepted:true}}}),'utf8');
  writeFileSync(path.join(claudehome,'settings.json'),JSON.stringify({crossSessionInbound:'accept',autoUpdatesChannel:'stable',env:{ANTHROPIC_API_KEY:env.ANTHROPIC_API_KEY,ANTHROPIC_BASE_URL:env.ANTHROPIC_BASE_URL,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'}}),'utf8');

  let node=process.execPath;
  if(hop){const directory=path.join(root,'node-private');mkdirSync(directory);node=path.join(directory,path.basename(process.execPath));copyFileSync(process.execPath,node);}
  const bin=path.join(root,'fixture-bin');mkdirSync(bin,{recursive:true});
  await execute(node,['--no-warnings',path.join(publish,'nxbridge.mjs'),'setup','--bin-dir',bin],{env:publishEnvironment(home,bin),windowsHide:true,timeout:90000,maxBuffer:8*1024*1024});
  const marketplace=path.join(home,'marketplace'),plugin=readJson<any>(path.join(marketplace,'plugins','claude','runtime.json')),launcher=readJson<any>(path.join(home,'bin','runtime.json')),hostNode=pathNode();
  assert.equal(path.resolve(plugin.launcher),path.join(home,'bin','nxbridge.cjs'));
  if(hop){assert.equal(real(launcher.node),real(node));assert.notEqual(real(launcher.node),real(hostNode),'多跳形态需要运行时 node 与 PATH node 不同');}
  else assert.equal(real(launcher.node),real(hostNode),'直接形态需要以 PATH 中的 node 运行测试');
  (await ensureBroker(home)).close();const cli=resolveCli('claude');
  terminal=await startTerminal(root,home,cli.command,[...cli.prefix,'--plugin-dir',path.join(marketplace,'plugins/claude'),'--model','claude-sonnet-4-6'],root,{...process.env,TERM:'xterm-256color',COLORTERM:'truecolor'});
  const status=()=>brokerCall<any>('status',{},{home}),wait=(check:()=>boolean|Promise<boolean>,reason:string)=>terminal!.wait(check,reason+'；'+errors.join(';'),30000);

  await wait(async()=>(await status()).peers.some((p:any)=>p.host==='claude'&&p.context),'原生 Mod 未登记窗口');
  const peer=(await status()).peers.find((p:any)=>p.host==='claude'&&p.context);let receipt:any;

  const rejected=()=>{const shown=stripVTControlCharacters(terminal!.output),at=shown.indexOf('hooks module did not load');if(at>=0)throw Error('Mod 未被宿主载入：'+shown.slice(at,at+600).replace(/\s+/gu,' '));};
  await wait(()=>{rejected();return!!(receipt=receipts(home).find(r=>r.sessionId===peer.sessionId));},'Mod 未签发 control-open 票据');
  assert.equal(receipt.native.pid,terminal.identity.pid);
  assert.equal(receipt.composer,true,'control-open 未获本人输入能力：'+JSON.stringify({mode,node:launcher.node,hostNode,receipt:{...receipt,secret:undefined}}));
  await terminal.prompt('本人输入启动形态验收 '+mode);
  await wait(async()=>terminal!.output.includes(done)&&(await status()).peers.some((p:any)=>p.id===peer.id&&p.state==='ready'),'原生轮次未结束');assert.equal(errors.length,0);
  receipt=receipts(home).find(r=>r.sessionId===peer.sessionId);
  t.diagnostic(JSON.stringify({mode,nativePid:terminal.identity.pid,runtimeNode:launcher.node,hostNode,composer:receipt?.composer===true,composerBound:!!receipt?.binding,openedAt:receipt?.openedAt,modelRequests:requests,realModelCalls:0}));
}



const PORTABLE=['win32','linux'].includes(process.platform);
test('实际 Claude Mod 直接启动：control-open 票据带本人输入能力',{skip:!PORTABLE,timeout:170000},t=>composerLaunch(t,false));
test('实际 Claude Mod 经稳定入口多一跳：control-open 票据带本人输入能力',{skip:!PORTABLE,timeout:170000},t=>composerLaunch(t,true));
