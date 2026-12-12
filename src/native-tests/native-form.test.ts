import { overrideEnvironment } from '../tests/support/environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { temporaryDirectory } from '../tests/support/temporary.js';
import { setupPublish as setup } from './publish-fixture.js';
import { brokerCall, ensureBroker } from '../ipc/ipc.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import { processIdentity } from '../process/process.js';
import {resolveCli} from '../process/host-command.js';
import { startTerminal, type Terminal } from './portable-terminal-fixture.js';
import {Store} from '../storage/store.js';
import {deliveryHealthKey} from '../broker/health/contracts.js';


test('实际 Claude 提问：本轮用户表单、成员交办及原生转交',{timeout:90000},async t=>{
  const temp=temporaryDirectory(),root=temp.directory,home=path.join(root,'bridge'),claudehome=path.join(root,'claude'),codexhome=path.join(root,'codex');
  for(const d of [home,claudehome,codexhome])mkdirSync(d,{recursive:true});
  const nativeQuestions=[{header:'发布范围',question:'选择本次发布范围？',options:[
    {label:'甲',description:'NATIVE_TYPED_DESCRIPTION',preview:'NATIVE_TYPED_PREVIEW'},{label:'乙',description:'另一选项'}],multiSelect:false}];
  const forwardQuestions=[{id:'first',header:'第一题',question:'原生转交第一题？',isOther:true,options:[{label:'甲',description:'NATIVE_FORM_DESCRIPTION'},{label:'乙',description:'另一选择'}]},
    {id:'second',header:'第二题',question:'原生转交第二题？',isOther:true,options:[{label:'确认',description:'保留第二题'},{label:'取消',description:'另一选择'}]}];
  let phase:'init'|'typed'|'peer'|'forward'='init',requestId='',terminal:Terminal|undefined;
  const requests:any[]=[],errors:string[]=[];
  const model=http.createServer(async(req,res)=>{try{
    let raw='';for await(const c of req)raw+=c;
    if(!req.url?.includes('/v1/messages')||req.url.includes('count_tokens')){res.writeHead(200,{'content-type':'application/json'});res.end('{"input_tokens":1,"data":[]}');return;}
    const body=JSON.parse(raw);requests.push(body);const main=body.tools?.some((v:any)=>v.name==='ListAgents'),results=(body.messages??[]).flatMap((m:any)=>Array.isArray(m.content)?m.content:[]);
    const id='native-form-'+phase,ask=main&&phase!=='init'&&!results.some((v:any)=>v.type==='tool_result'&&v.tool_use_id===id);
    const input=phase==='forward'?{request_id:requestId,action:'needs_user',rationale:'NATIVE_FORWARD_CONTEXT'}:{questions:nativeQuestions};
    const text=main?'NATIVE_FORM_DONE_'+phase:'{"state":"done"}',content=ask?{type:'tool_use',id,name:phase==='forward'?'mcp__nxbridge__answer_question':'AskUserQuestion',input}:{type:'text',text};
    const response={id:'form-'+requests.length,type:'message',role:'assistant',model:body.model,content:[content],stop_reason:ask?'tool_use':'end_turn',stop_sequence:null,usage:{input_tokens:10,output_tokens:5}};
    if(!body.stream){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(response));return;}
    res.writeHead(200,{'content-type':'text/event-stream'});
    for(const e of [{type:'message_start',message:{...response,content:[],stop_reason:null}},{type:'content_block_start',index:0,content_block:ask?{...content,input:{}}:{type:'text',text:''}},{type:'content_block_delta',index:0,delta:ask?{type:'input_json_delta',partial_json:JSON.stringify(input)}:{type:'text_delta',text}},{type:'content_block_stop',index:0},{type:'message_delta',delta:{stop_reason:response.stop_reason,stop_sequence:null},usage:{output_tokens:5}},{type:'message_stop'}])res.write('event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n');res.end();
  }catch(error){errors.push(String(error));res.writeHead(500);res.end(String(error));}});
  await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));
  const cli=resolveCli('claude'),codex=resolveCli('codex');
  const env={HOME:root,USERPROFILE:root,NXBRIDGE_HOME:home,CLAUDE_CONFIG_DIR:claudehome,CODEX_HOME:codexhome,
    CLAUDE_CODE_OAUTH_TOKEN:undefined,ANTHROPIC_AUTH_TOKEN:undefined,ANTHROPIC_API_KEY:'native-form-local-key',
    ANTHROPIC_BASE_URL:`http://127.0.0.1:${(model.address() as any).port}`,DISABLE_AUTOUPDATER:'1',DISABLE_TELEMETRY:'1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'},restoreEnvironment=overrideEnvironment(env);
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;delete process.env.ANTHROPIC_AUTH_TOKEN;
  t.after(async()=>{try{await terminal?.close();try{await brokerCall('shutdown',{releaseOwned:false},{home,start:false});}catch{}await temp.cleanup();}finally{model.closeAllConnections();await new Promise<void>(resolve=>model.close(()=>resolve()));restoreEnvironment();}});
  writeFileSync(path.join(home,'config.json'),JSON.stringify({...DEFAULT_CONFIG,implicit:'never',compatibilityWake:'strict',claudeHome:claudehome,codexHome:codexhome,
    claudeBinary:cli.prefix[0]??cli.command,codexBinary:codex.prefix[0]??codex.command}),'utf8');
  writeFileSync(path.join(claudehome,'.claude.json'),JSON.stringify({hasCompletedOnboarding:true,customApiKeyResponses:{approved:[env.ANTHROPIC_API_KEY.slice(-20)],rejected:[]},projects:{[root.replaceAll('\\','/')]:{hasTrustDialogAccepted:true}}}),'utf8');
  writeFileSync(path.join(claudehome,'settings.json'),JSON.stringify({crossSessionInbound:'accept',autoUpdatesChannel:'stable',env:{ANTHROPIC_API_KEY:env.ANTHROPIC_API_KEY,ANTHROPIC_BASE_URL:env.ANTHROPIC_BASE_URL,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'}}),'utf8');
  await setup();const marketplace=path.join(home,'marketplace');(await ensureBroker(home)).close();
  terminal=await startTerminal(root,home,cli.command,[...cli.prefix,'--plugin-dir',path.join(marketplace,'plugins/claude'),'--model','claude-sonnet-4-6'],root,{...process.env,TERM:'xterm-256color',COLORTERM:'truecolor'});
  const status=()=>brokerCall<any>('status',{}, {home}),wait=(check:()=>boolean|Promise<boolean>,reason:string)=>terminal!.wait(check,reason+'；'+errors.join(';'),30000);
  await terminal.prompt('初始化原生多题验收');await wait(async()=>(await status()).peers.some((p:any)=>p.host==='claude'&&p.context),'原生 Mod 未登记窗口');
  await wait(async()=>terminal!.output.includes('NATIVE_FORM_DONE')&&(await status()).peers.some((p:any)=>p.host==='claude'&&p.state==='ready'),'初始化原生轮次未结束');
  let s=await status();const c=s.peers.find((p:any)=>p.host==='claude'&&p.context),identity=await processIdentity(process.pid),x=await brokerCall<any>('register',{host:'codex',sessionId:'native-form-counterpart',cwd:root,kind:'root',permission:'prompting',endpoint:{mode:'embedded',address:'',epoch:'form-counterpart',pid:process.pid,procStart:identity.startedAt}},{home});
  await brokerCall('pair',{claude:c.id,codex:x.id},{home});await wait(async()=>(await status()).endpoints.some((e:any)=>e.peerId===c.id&&e.active&&e.questionSupport),'Mod 未发布问答能力');
  const actor=(callId:string)=>({host:'codex',sessionId:x.sessionId,callId});
  const rendered=(offset:number,marker:string)=>stripVTControlCharacters(terminal!.output.slice(offset)).replace(/\s+/gu,'').includes(marker);
  const typedOffset=terminal.output.length;
  phase='typed';await terminal.prompt('用户本轮亲自请求提问');
  await wait(()=>rendered(typedOffset,'NATIVE_TYPED_PREVIEW'),'未在用户输入轮次绘制原生表单和预览');
  await terminal.prompt('');await terminal.prompt('');
  await wait(async()=>{
    s=await status();
    return s.questions.some((q:any)=>q.userAudience==='inline'&&q.status==='answered'&&q.answers?.q1?.answers[0]==='甲');
  },'本轮表单未提交原生答案');
  await wait(()=>terminal!.output.includes('NATIVE_FORM_DONE_typed'),'用户提问轮次未结束');

  phase='peer';
  await brokerCall('send',{actor:actor('member-task'),message:'成员交办的原生问题验收'},{home});
  await wait(async()=>{s=await status();return s.questions.some((q:any)=>q.from===c.id&&q.to===x.id&&q.status==='pending');},'成员轮次的内建提问未送到交办成员');
  const peerRequest=s.questions.find((q:any)=>q.from===c.id&&q.to===x.id&&q.status==='pending');
  await brokerCall('question.answer',{actor:actor('member-answer'),input:{request_id:peerRequest.id,answers:{q1:{answers:['乙']}},rationale:'成员提供工程答案。'}},{home});
  await wait(()=>terminal!.output.includes('NATIVE_FORM_DONE_peer'),'成员答案未返回原生轮次');

  await wait(()=>{
    const store=Store.openMaintenance(path.join(home,'nxbridge.db'));
    try{store.updatePeer(x.id,{owner:'nxbridge'});return true;}
    catch(error){if((error as {errcode?:number}).errcode===5)return false;throw error;}
    finally{store.close();}
  },'未能设置隔离夹具成员的后台归属');
  const offset=terminal.output.length;
  phase='forward';
  const pending=await brokerCall<any>('question.user',{actor:actor('multi-form'),version:1,questions:forwardQuestions},{home});
  requestId=pending.request_id;
  assert.equal(pending.status,'pending');assert.equal(pending.forwarding_member_id,c.id);
  await wait(async()=>rendered(offset,'NATIVE_FORM_DONE_forward')&&rendered(offset,'有问题需要你决定，已保存。')&&
    (await status()).questions.some((q:any)=>q.id===requestId&&q.status==='awaiting_user'),'成员唤醒轮次未保存待用户决策的问题');
  assert.equal(rendered(offset,'原生转交第一题？'),false,'成员唤醒轮次提前弹出了表单');
  const userOffset=terminal.output.length;
  await terminal.prompt('继续');
  await wait(()=>rendered(userOffset,'原生转交第一题？')&&
    (rendered(userOffset,'TypeSomething.')||rendered(userOffset,'Typesomething.')),'未绘制完整原生第一题及自由选项');
  assert.ok(rendered(userOffset,'补充：NATIVE_FORWARD_CONTEXT'));

  const first=terminal.output.length;await terminal.prompt('');await wait(()=>rendered(first,'确认'),'未绘制原生第二题');
  await terminal.prompt('');await terminal.prompt('');
  await wait(async()=>{s=await status();return s.questions.find((q:any)=>q.id===requestId)?.status==='answered';},'原生多题答案未回填');
  const answered=s.questions.find((q:any)=>q.id===requestId);assert.equal(answered.source.kind,'user_via_native');assert.deepEqual(answered.answers,{first:{answers:['甲']},second:{answers:['确认']}});
  const saved=Store.openMaintenance(path.join(home,'nxbridge.db'));
  try{
    assert.ok(saved.messages(100).some(message=>message.callId==='question-result:'+requestId&&message.to===x.id));
    assert.ok(JSON.stringify(saved.setting(deliveryHealthKey(answered.pairId,c.id))).includes('question-result:'+requestId));
  }finally{saved.close();}
  await wait(()=>requests.some(r=>JSON.stringify(r.messages).includes('NATIVE_FORWARD_CONTEXT')&&
    JSON.stringify(r.messages).includes('user_via_native')),'转交成员未收到已持久化的用户回执');
  assert.deepEqual(errors,[]);
  t.diagnostic(JSON.stringify({nativePid:terminal.identity.pid,typed:true,peer:true,requestId,multiQuestion:true,realModelCalls:0}));
});
