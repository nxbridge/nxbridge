import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { temporary } from './support/temporary.js';

const cli=path.join(path.dirname(fileURLToPath(import.meta.url)),'..','cli.js');
const run=(home:string,...args:string[])=>spawnSync(process.execPath,[cli,...args],{encoding:'utf8',env:{...process.env,NXBRIDGE_HOME:home},timeout:30000});

test('拼错的命令输出说明到 stderr 并以失败退出',t=>{
  const result=run(temporary(t),'stauts');
  assert.equal(result.status,1);
  assert.equal(result.stdout,'');
  assert.match(result.stderr,/命令：setup\/update/);
  assert.equal(JSON.parse(result.stderr.trim().split('\n').at(-1)!).code,'unknown_command');
});

test('帮助列出全部面向用户的命令并成功退出',t=>{
  const result=run(temporary(t),'help');
  assert.equal(result.status,0);
  for(const command of ['on/off claude|codex','config list','reload','retire --member','doctor [--current]','partner-profile'])assert.ok(result.stdout.includes(command),command);
});
