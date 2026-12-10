import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdirSync,symlinkSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {selectHostLaunch} from '../hosts/host-launch.js';
import {assertClaudeResumeOptions,claudePtyHistoryMatches,CLAUDE_RESUME_FLAG_HOLD} from '../hosts/claude/claude-resume.js';
import {temporary} from './support/temporary.js';

test('直接 Claude 启动参数拒绝会分叉的选项，保留不透明启动器和分隔符',t=>{
  const home=temporary(t),binary=path.join(home,process.platform==='win32'?'claude.exe':'claude');
  const direct=(...options:string[])=>selectHostLaunch('claude',{...DEFAULT_CONFIG,claudeHome:home,claudeCommand:[binary,...options]},{home,cwd:home});
  for(const [option,value] of [['--disable-slash-commands',undefined],['--fork-session',undefined],['--permission-mode','default']] as const){
    assert.throws(()=>assertClaudeResumeOptions(direct(option,...value?[value]:[])),{code:CLAUDE_RESUME_FLAG_HOLD,message:option});
    if(value)assert.throws(()=>assertClaudeResumeOptions(direct(option+'='+value)),{code:CLAUDE_RESUME_FLAG_HOLD,message:option});
    assert.doesNotThrow(()=>assertClaudeResumeOptions(direct('--',option)));
  }
  const npm=path.join(home,'node_modules','@anthropic-ai','claude-code','cli.js');
  const command=(entry:string)=>selectHostLaunch('claude',{...DEFAULT_CONFIG,claudeHome:home,claudeCommand:[entry,'--disable-slash-commands']},{home,cwd:home});
  assert.throws(()=>assertClaudeResumeOptions(command(npm)),{code:CLAUDE_RESUME_FLAG_HOLD});
  assert.doesNotThrow(()=>assertClaudeResumeOptions(command(path.join(home,'wrapper.mjs'))));
  for(const option of ['--dangerously-skip-permissions','--allow-dangerously-skip-permissions'])
    assert.doesNotThrow(()=>assertClaudeResumeOptions(direct(option)));
});

test('Claude PTY 的恢复历史必须解析为原配置目录里的同一份文件',t=>{
  const home=temporary(t),config=path.join(home,'settings'),link=path.join(home,'settings-link'),session=randomUUID();
  const project=path.join(config,'projects','A project'),history=path.join(project,session+'.jsonl');
  mkdirSync(project,{recursive:true});writeFileSync(history,'{}\n');
  symlinkSync(config,link,process.platform==='win32'?'junction':'dir');
  const viaLink=path.join(link,'projects','A project',session+'.jsonl'),external=path.join(home,session+'.jsonl');
  writeFileSync(external,'{}\n');
  assert.equal(claudePtyHistoryMatches(viaLink,history,link,session),true);
  if(process.platform==='win32')assert.equal(claudePtyHistoryMatches(history.toUpperCase().replaceAll('\\','/'),viaLink,config,session),true);
  assert.equal(claudePtyHistoryMatches(external,external,config,session),false);
  assert.equal(claudePtyHistoryMatches(history,external,config,session),false);
  assert.equal(claudePtyHistoryMatches(history,history,config,randomUUID()),false);
  assert.equal(claudePtyHistoryMatches(path.relative(home,history),history,config,session),false);
});
