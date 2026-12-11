import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { COMMAND_HELP_SPECS, guardCommandArgs } from '../app/command-args.js';
import { wrapperBlock } from '../hosts/shell.js';
import { cliErrorOutput } from '../integration/mcp/model-error.js';
import { BridgeError } from '../shared/errors.js';
import { CLI_PATH, PACKAGE_ROOT } from '../shared/package-location.js';

const execFileAsync=promisify(execFile);

function runCli(args:string[],home:string):Promise<{code:number;stdout:string;stderr:string}>{
  return execFileAsync(process.execPath,[CLI_PATH,...args],{
    env:{...process.env,NXBRIDGE_HOME:home},
    windowsHide:true,
    timeout:10000,
  }).then(
    ({stdout,stderr})=>({code:0,stdout,stderr}),
    error=>({code:typeof error.code==='number'?error.code:1,stdout:String(error.stdout??''),stderr:String(error.stderr??'')}),
  );
}

test('uninstall --help / -h 与拼错参数绝不执行卸载，--dry-run/--purge 仍正常解析',async t=>{
  const home=mkdtempSync(path.join(os.tmpdir(),'nxbridge-cli-args-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const canary=path.join(home,'config.toml');
  mkdirSync(home,{recursive:true});
  writeFileSync(canary,'# keep\n','utf8');

  for(const flag of ['--help','-h']){
    const res=await runCli(['uninstall',flag],home);
    assert.equal(res.code,0,flag);
    assert.match(res.stdout,/用法：nxbridge uninstall \[--dry-run\] \[--purge\]/);
    assert.equal(existsSync(canary),true,`${flag} 不得删除本地文件`);
  }

  for(const bad of [['--dryrun'],['--unknown'],['--dry-run','--typo'],['extra']]){
    const res=await runCli(['uninstall',...bad],home);
    assert.notEqual(res.code,0,bad.join(' '));
    const parsed=JSON.parse(res.stderr) as {code?:string;message?:string};
    assert.equal(parsed.code,'invalid_arguments');
    assert.match(parsed.message??'',/用法：nxbridge uninstall/);
    assert.equal(existsSync(canary),true,`${bad.join(' ')} 不得执行卸载`);
  }

  assert.deepEqual(guardCommandArgs('uninstall',[]),{});
  assert.deepEqual(guardCommandArgs('uninstall',['--dry-run']),{});
  assert.deepEqual(guardCommandArgs('uninstall',['--purge']),{});
  assert.deepEqual(guardCommandArgs('uninstall',['--dry-run','--purge']),{});
});

test('所有面向用户的子命令 --help / -h 只输出用法并正常退出，不执行实际操作',async t=>{
  const home=mkdtempSync(path.join(os.tmpdir(),'nxbridge-cli-help-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));

  const topHelp=await runCli(['-h'],home);
  assert.equal(topHelp.code,0);
  assert.match(topHelp.stdout,/nxbridge：/);

  for(const command of [...Object.keys(COMMAND_HELP_SPECS),'config']){
    for(const flag of ['--help','-h']){
      const result=guardCommandArgs(command,[flag]);
      assert.ok(result.help&&result.help.includes('用法：nxbridge'),`${command} ${flag} 应返回用法`);
    }
  }
  for(const command of ['bootstrap','status','reload','watch','open','doctor','room','config']){
    const res=await runCli([command,'--help'],home);
    assert.equal(res.code,0,`${command} --help 应退出 0`);
    assert.match(res.stdout,/用法：nxbridge/,`${command} --help 应输出中文用法`);
  }
});

test('CLI 错误在交互终端直接输出可读多行文本，非 TTY 保持 JSON 格式',()=>{
  const error=new BridgeError('target_required','有多个可切到前台的后台成员，请运行下面其中一条命令：\n  - Codex · C:\\work\\a · nxbridge open codex --member m1');
  const ttyText=cliErrorOutput(error,{withModelMessage:false,tty:true});
  assert.ok(ttyText.startsWith('nxbridge：有多个可切到前台的后台成员，请运行下面其中一条命令：\n  - Codex · C:\\work\\a · nxbridge open codex --member m1\n'));
  assert.ok(!ttyText.includes('\\\\work\\\\'),`TTY 输出不得转义 Windows 路径：${ttyText}`);
  assert.ok(!ttyText.includes('\\n'),`TTY 输出不得转义换行：${ttyText}`);

  const nonTty=cliErrorOutput(error,{withModelMessage:false,tty:false});
  const parsed=JSON.parse(nonTty) as {code:string;message:string};
  assert.equal(parsed.code,'target_required');
  assert.ok(parsed.message.includes('C:\\work\\a'));
});

test('内部入口、透传命令及已发布插件与包装脚本中的全部 CLI 调用不受帮助预检拦截',()=>{
  for(const [command,args] of [
    ['service',[]],
    ['service-launch',[]],
    ['service-resume-upgrade',['/tmp/state.json']],
    ['prepare-native',[]],
    ['claude-worker',['spec-1']],
    ['mcp',['--host','claude']],
    ['mcp',['--host','codex']],
    ['mcp',['--host','agy']],
    ['mod',['status']],
    ['hook',['--host','claude']],
    ['hook',['--host','codex']],
    ['agy-hook',['PreInvocation']],
    ['codex',['--help']],
    ['codex',['--model','gpt-5.4']],
    ['shell-codex',['W10=']],
    ['setup',['--bin-dir','/tmp/bin']],
    ['update',['--from','/tmp/publish']],
    ['restart',['codex','--member','m1']],
    ['config',['set','hosts.codex.command','["codex","-h"]']],
    ['recover',['codex','--reason','-h','--dry-run']],
  ] as [string,string[]][]){
    assert.deepEqual(guardCommandArgs(command,args),{},`${command} ${args.join(' ')} 必须原样透传`);
  }


  const extractArgs=(raw:string):string[]=>{
    const tokens=raw.match(/"[^"]*"|'[^']*'|\S+/g)??[];
    const bridgeIdx=tokens.findIndex(token=>/bridge\.cjs|nxbridge\.(?:cjs|mjs)/i.test(token));
    assert.ok(bridgeIdx>=0,`未找到桥接入口：${raw}`);
    return tokens.slice(bridgeIdx+1).map(token=>token.replace(/^["']|["']$/g,''));
  };
  let checked=0;
  for(const rel of [
    'plugins/claude/hooks/hooks.json',
    'plugins/claude/.mcp.json',
    'plugins/codex/hooks/hooks.json',
    'plugins/codex/.mcp.json',
  ]){
    const doc=JSON.parse(readFileSync(path.join(PACKAGE_ROOT,rel),'utf8')) as Record<string,any>;
    for(const server of Object.values(doc.mcpServers??{}) as {args?:string[]}[]){
      if(!Array.isArray(server.args))continue;
      const [command,...rest]=server.args.slice(1);
      assert.deepEqual(guardCommandArgs(command,rest),{},`${rel} MCP 调用不应被拦截`);
      checked++;
    }
    for(const groups of Object.values(doc.hooks??{}) as {hooks?:{type?:string;command?:string;args?:string[]}[]}[][]){
      for(const group of groups){
        for(const hook of group.hooks??[]){
          if(hook.type!=='command')continue;
          const argv=Array.isArray(hook.args)?hook.args.slice(1):extractArgs(hook.command??'');
          const [command,...rest]=argv;
          assert.deepEqual(guardCommandArgs(command,rest),{},`${rel} hook 调用不应被拦截`);
          checked++;
        }
      }
    }
  }
  assert.ok(checked>=10,`应校验全部插件入口，实际 ${checked}`);

  for(const shell of ['powershell','bash','zsh'] as const){
    const block=wrapperBlock(shell);
    const match=block.match(/\b(shell-codex|codex)\b/);
    assert.ok(match,`wrapper(${shell}) 应调用 codex 或 shell-codex`);
    assert.deepEqual(guardCommandArgs(match[1],['--help']),{},`wrapper(${shell}) 不应拦截透传参数`);
  }
});

test('Phase 1: open gemini/agy 走 HOST_METADATA.backgroundOnly 友好报错，非法宿主不抛原始 ZodError',async()=>{
  const {dispatchCommand}=await import('../app/dispatch.js');
  for(const arg of ['gemini','agy']){
    await assert.rejects(dispatchCommand('open',[arg]),(err:any)=>{
      assert.equal(err?.code,'open_unsupported');
      assert.match(err?.message,/Gemini 只在后台运行，没有可切到前台的窗口.*nxbridge status/);
      return true;
    });
  }
  await assert.rejects(dispatchCommand('open',['unknown-host']),(err:any)=>{
    assert.equal(err?.code,'invalid_arguments');
    assert.match(err?.message,/用法：nxbridge open claude\|codex/);
    assert.doesNotMatch(err?.message,/invalid_enum_value/);
    return true;
  });
  const {setupArguments}=await import('../install/setup-arguments.js');
  assert.equal(setupArguments(['--dry-run','--json']).json,true);
  assert.deepEqual(guardCommandArgs('uninstall',['--dry-run','--json']),{});
});
