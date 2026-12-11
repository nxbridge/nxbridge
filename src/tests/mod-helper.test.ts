import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {readFileSync,readdirSync} from 'node:fs';
import {build} from 'esbuild';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {claudeModConfigHome} from '../integration/mod/mod-control.js';
import {overrideEnvironment} from './support/environment.js';

const helper=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-helper.js')).href);
const control=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-control.js')).href);
const outcome=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-outcome.js')).href);

test('Mod 辅助程序以安装 home 启动，POSIX、盘符和 UNC 路径不依赖已删除的临时工作树',async()=>{
  for(const home of ["/home/example1/.nxbridge",'C:\\用户\\.nxbridge','C:/用户/.nxbridge','\\\\server\\share\\.nxbridge','//server/share/.nxbridge']){
    helper.resetHelperHome();
    const response={exitCode:0,stdout:'{}'},argv=['node','--no-warnings','/plugin/bridge.cjs','mod','-'];
    let calls=0;
    const sdk={plugin:{root:'/plugin'},fs:{read:async(file:string)=>{assert.equal(file,'/plugin/runtime.json');return JSON.stringify({home,entry:'/updating-runtime/nxbridge.mjs'});}},
      process:{run:async(args:string[],options:any)=>{calls++;assert.deepEqual(args,argv);assert.deepEqual(options,{cwd:home,stdin:'保持正文',timeoutMs:135000});return response;}}};
    assert.equal(await helper.runHelper(sdk,argv,{cwd:'/deleted-worktree',stdin:'保持正文',timeoutMs:135000}),response);
    assert.equal(calls,1);
  }
});

test('Mod 辅助程序缺少有效安装 home 时明确启动失败，不回退会话目录或启动进程',async()=>{
  const runtime=[{},null,{home:''},{home:'.'},{home:'C:relative'},{home:'\\relative'},{home:"/home/example2\u0000example3"},'{'];
  for(const value of runtime){
    helper.resetHelperHome();
    let calls=0;
    const sdk={plugin:{root:'/plugin'},fs:{read:async()=>typeof value==='string'?value:JSON.stringify(value)},process:{run:async()=>{calls++;}}};
    await assert.rejects(helper.runHelper(sdk,['node']),{code:'helper_start_failed',uncertain:false,user_text:'nxbridge 的辅助程序没能启动。'});
    assert.equal(calls,0);
  }
  helper.resetHelperHome();await assert.rejects(helper.runHelper({plugin:{root:'/plugin'},fs:{read:async()=>{throw Error('missing runtime');}}},['node']),
    (error:any)=>error.code==='helper_start_failed'&&error.uncertain===false&&error.model_message.includes('missing runtime'));
});

test('Mod 辅助程序缓存本代安装 home，更新移除旧插件记录后仍能启动，重载后重新读取',async()=>{
  helper.resetHelperHome();let reads=0,removed=false;
  const sdk={plugin:{root:'/plugin'},fs:{read:async()=>{reads++;if(removed)throw Error('old plugin removed');return'{"home":"/stable-home"}';}},
    process:{run:async(_args:unknown,options:any)=>{assert.equal(options.cwd,'/stable-home');return{exitCode:0,stdout:'{}'};}}};
  await helper.runHelper(sdk,['node']);removed=true;await helper.runHelper(sdk,['node']);assert.equal(reads,1);
  helper.resetHelperHome();await assert.rejects(helper.runHelper(sdk,['node']),{code:'helper_start_failed',uncertain:false});assert.equal(reads,2);
});

test('Mod 辅助程序只把原生启动前拒绝认定为未执行，超时中断和未知 HooksError 均保留不确定性',async()=>{
  const failed='nxbridge: $.process.run(node) failed to start: ENOENT: cwd missing';
  for(const [message,known] of [[failed,true],['nxbridge: $.process.run(node) aborted (still running)',false],['the hook was aborted',false],['ENOENT: cwd missing',false],['unexpected HooksError',false],['child stderr: '+failed,false]] as const){
    const original=Object.assign(Error(message),{name:'HooksError'});
    const sdk={plugin:{root:'/plugin'},fs:{read:async()=>'{"home":"/bridge-home"}'},process:{run:async()=>{throw original;}}};
    await assert.rejects(helper.runHelper(sdk,['node']), (error:any)=>{
      assert.equal(error.code,known?'helper_start_failed':'helper_outcome_unknown');assert.equal(error.uncertain,!known);
      assert.equal(error.model_message,known?'nxbridge helper failed to start (ENOENT: cwd missing); this helper call did not run; check the original operation before retrying'
        :'connection lost or confirmation timeout; outcome unknown, may have applied; check delivery before retry; resend may duplicate');
      return true;
    });
  }
  assert.equal(helper.helperOutcomeError(Error(failed)).uncertain,true,'流式进程错误不能套用 process.run 的启动证明');
});

test('Mod 辅助程序退出错误不套用启动失败文本，正文解析失败保留未知结果',async()=>{
  const response={exitCode:1,stderr:'nxbridge: $.process.run(node) failed to start: child output'};
  assert.equal(await helper.runHelper({plugin:{root:'/plugin'},fs:{read:async()=>'{"home":"/bridge-home"}'},process:{run:async()=>response}},['node']),response);
  assert.throws(()=>helper.helperValue('truncated'),{code:'helper_outcome_unknown',uncertain:true});
});

test('Mod 辅助程序保留应用层代码与原错误对象，但原生 HooksError 和裸系统错误仍按未知结果处理',async()=>{
  const stale=Object.assign(Error('原生回调开始后对话已经切换，未更新新上下文。'),{name:'BridgeError',code:'stale_context',recoverable:true,user_text:'原来的连接正在恢复。'});
  const typed=Object.assign(Error('已有执行结论'),{code:'application_refused',uncertain:false,model_message:'application refused this call'});
  for(const original of [stale,typed]){
    const sdk={plugin:{root:'/plugin'},fs:{read:async()=>'{"home":"/bridge-home"}'},process:{run:async()=>{throw original;}}};
    await assert.rejects(helper.runHelper(sdk,['node']),error=>error===original);
  }
  for(const original of [Object.assign(Error('unknown native hook failure'),{name:'HooksError',code:'stale_context',uncertain:false,model_message:'must not be trusted'}),Object.assign(Error('missing cwd'),{code:'ENOENT'})]){
    const sdk={plugin:{root:'/plugin'},fs:{read:async()=>'{"home":"/bridge-home"}'},process:{run:async()=>{throw original;}}};
    await assert.rejects(helper.runHelper(sdk,['node']),{code:'helper_outcome_unknown',uncertain:true});
  }
});

test('Mod 辅助程序读取安装目录期间耗尽总期限，迟到后也不能启动业务进程',async()=>{
  helper.resetHelperHome();
  let enter!:()=>void,release!:()=>void,cancelled=false,calls=0;
  const entered=new Promise<void>(resolve=>enter=resolve),gate=new Promise<void>(resolve=>release=resolve);
  const sdk={plugin:{root:'/plugin'},fs:{read:async()=>{enter();await gate;return'{"home":"/bridge-home"}';}},process:{run:async()=>{calls++;}}};
  const pending=helper.runHelper(sdk,['node'],{}, {check:()=>{if(cancelled)throw Error('Stop check deadline elapsed');return 100;}});
  await entered;cancelled=true;release();await assert.rejects(pending,/deadline/);assert.equal(calls,0);
});

test('Mod 辅助程序重载时围住旧代迟到的安装读取，旧结果不能写缓存或启动进程',async()=>{
  helper.resetHelperHome();let enter!:()=>void,release!:()=>void,starts=0;
  const entered=new Promise<void>(resolve=>enter=resolve),gate=new Promise<void>(resolve=>release=resolve);
  const old={plugin:{root:'/same-plugin'},fs:{read:async()=>{enter();await gate;return'{"home":"/old-home"}';}},process:{run:async()=>{starts++;}}};
  const pending=helper.runHelper(old,['node']);const rejected=assert.rejects(pending,{code:'helper_generation_changed',uncertain:false});await entered;
  helper.resetHelperHome();
  const current={plugin:{root:'/same-plugin'},fs:{read:async()=>'{"home":"/current-home"}'},process:{run:async(_args:unknown,options:any)=>{starts++;assert.equal(options.cwd,'/current-home');return{exitCode:0,stdout:'{}'};}}};
  await helper.runHelper(current,['node']);release();await rejected;await helper.runHelper(current,['node']);assert.equal(starts,2);
  const racing=helper.runHelper(current,['node']);helper.resetHelperHome();await assert.rejects(racing,{code:'helper_generation_changed',uncertain:false});assert.equal(starts,2);
});

test('Mod 辅助程序的相对 Claude 配置只对原始工作区解析，目录已删除也不改环境或 cwd',t=>{
  const restore=overrideEnvironment({CLAUDE_CONFIG_DIR:'.claude-local'});t.after(restore);
  const original=path.resolve('deleted-original-worktree'),cwd=process.cwd();
  assert.equal(claudeModConfigHome(original),path.join(original,'.claude-local'));
  assert.equal(process.env.CLAUDE_CONFIG_DIR,'.claude-local');assert.equal(process.cwd(),cwd);
  assert.throws(()=>claudeModConfigHome(undefined),{code:'claude_session_unverified'});
});

test('Mod 辅助程序不会把之前组队草稿的回执提升为本次新消息的成功',()=>{
  const state=outcome.invocation('send','new-call');
  outcome.observeInvocation(state,'send',{status:'formation_required',pending_plan:true,pending_draft:true,plan:{plan_id:'prior-plan',status:'committed',receipt:{draft_sent:true,draft_message_id:'prior-message'}}});
  for(const outer of [false,true]){
    const result=outcome.sendFailure(state,helper.helperStartError('ENOENT'),outer);
    assert.equal(result.success,false);assert.match(result.message,/this new message was not sent or queued; prior_message_id=prior-message/);assert.match(result.message,/plan_id=prior-plan/);
  }
  const own=outcome.invocation('send','own-call');outcome.observeInvocation(own,'send',{status:'formation_required',plan:{plan_id:'own-plan'}});
  outcome.observeInvocation(own,'formation-commit',{draft_message_id:'own-message',draft_sent:true});assert.equal(outcome.sendFailure(own,Error('late read failed')).success,true);
});

test('Mod 辅助程序旁路监测成功或成员关闭不能清除尚未上报的读取诊断',async()=>{
  control.setModVersion(undefined);const requests:any[]=[];let disabled=false;
  const sdk={session:{id:async()=>'diagnostic-context',cwd:async()=>"C:/Users/example4/work"},env:{get:async()=>undefined},plugin:{root:'/plugin'},fs:{read:async()=>'{"home":"/bridge-home"}'},process:{run:async(_args:unknown,options:any)=>{
    const input=JSON.parse(options.stdin);requests.push(input);return{exitCode:0,stdout:JSON.stringify(input.operation==='status'&&disabled?{disabled:true,code:'member_disabled'}:input.operation==='monitor'?{notices:[]}:{})};
  }}};
  const context=await control.captureContext(sdk);control.noteReadFailure('status',{code:'helper_start_failed'},context);
  for(const operation of ['monitor','monitor-prepare','context-recovery-check'])await control.call(sdk,operation,{context});
  assert.ok(requests.every(input=>input.mod_read_diagnostics===undefined));
  disabled=true;await control.call(sdk,'status',{context});disabled=false;await control.call(sdk,'status',{context});await control.call(sdk,'status',{context});
  assert.deepEqual(requests.filter(input=>input.operation==='status').map(input=>!!input.mod_read_diagnostics),[true,true,false]);
});

test('Mod 辅助程序目录只影响子进程启动，发送上下文、原始调用编号和后台错误原样保留',async()=>{
  control.setModVersion(undefined);
  const requests:any[]=[],detail={message:'后台拒收',code:'known_broker_failure',model_message:'broker refusal',uncertain:false,user_text:'后台给出的原因'};
  let reject=false;
  const sdk={session:{id:async()=>'helper-session',cwd:async()=>"C:/Users/example4/work/original"},env:{get:async()=>undefined},plugin:{root:'/plugin'},
    fs:{read:async()=>'{"home":"/stable-nxbridge-home"}'},process:{run:async(args:string[],options:any)=>{
      assert.equal(options.cwd,'/stable-nxbridge-home');assert.equal(args.at(-1),'-');
      const input=JSON.parse(options.stdin);requests.push(input);
      if(reject&&input.operation==='send')return{exitCode:1,stderr:JSON.stringify(detail)};
      return{exitCode:0,stdout:JSON.stringify(input.operation==='send'?{message_id:'saved'}:{})};
    }}};
  assert.deepEqual(await control.call(sdk,'send',{message:'原始正文',callId:'toolu_original_call'}),{message_id:'saved'});
  const sent=requests.find(input=>input.operation==='send');
  assert.equal(sent.cwd,"C:/Users/example4/work/original");assert.equal(sent.sessionId,'helper-session');assert.equal(sent.callId,'toolu_original_call');assert.equal(sent.message,'原始正文');
  reject=true;await assert.rejects(control.call(sdk,'send',{message:'另一次',callId:'toolu_refused'}),detail);
  assert.equal(requests.filter(input=>input.operation==='send'&&input.callId==='toolu_refused').length,1);
});

test('Mod 辅助程序共享调用符合宿主静态规则，压缩打包后的钩子仍是允许的函数声明',async()=>{
  const directory=path.join(PACKAGE_ROOT,'plugins/claude/hooks');
  const {invalidDollarCalls,invalidModHooks}=await import(pathToFileURL(path.join(PACKAGE_ROOT,'tools/mod-hook-declarations.mjs')).href);
  for(const file of readdirSync(directory).filter(file=>file.endsWith('.js')))assert.deepEqual(invalidDollarCalls(readFileSync(path.join(directory,file),'utf8'),file),[]);
  const output=await build({entryPoints:[path.join(directory,'register.js')],bundle:true,platform:'neutral',format:'esm',minify:true,write:false,target:'node24',logLevel:'silent'});
  assert.deepEqual(invalidModHooks(output.outputFiles[0]!.text),[]);
});
