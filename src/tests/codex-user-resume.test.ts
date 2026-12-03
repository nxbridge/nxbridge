import {test} from 'node:test';
import assert from 'node:assert/strict';
import {codexResumeCommand} from '../hosts/codex/codex-hook-text.js';

test('用户窗口恢复命令保留 POSIX 项目和配置目录，不复用或绕过后台',()=>{
  assert.equal(codexResumeCommand('session','/srv/codex home','linux',"/srv/o'k/project"),"CODEX_HOME='/srv/codex home' codex --cd '/srv/o'\\''k/project' resume session");
});

test('用户窗口恢复命令按 PowerShell 规则引用目录并保留普通恢复路径',()=>{
  assert.equal(codexResumeCommand('session',"C:\\Profiles\\o'k",'win32','C:\\Work Spaces\\project'),"$env:CODEX_HOME='C:\\Profiles\\o''k'; codex --cd 'C:\\Work Spaces\\project' resume session");
  assert.equal(codexResumeCommand('session',undefined,'win32'),'codex resume session');
});
