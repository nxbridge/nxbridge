import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {setup} from '../install/setup.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {fixture} from './setup-fixture.js';
import {overrideEnvironment} from './support/environment.js';

test('安装控制命令已核验后，程序临时升级不影响已知配置目录',{skip:process.platform==='win32'},async t=>{
  const f=fixture(t);
  const source=[
    '#!'+process.execPath,
    "const {renameSync}=require('node:fs');",
    "const {basename}=require('node:path');",
    "const host=basename(process.argv[1]),args=process.argv.slice(2);",
    "if(args[0]==='--version')process.stdout.write(host==='codex'?'codex-cli 0.166.0':'2.1.337 (Claude Code)');",
    "else if(args[0]==='agents'){renameSync(process.argv[1],process.argv[1]+'.updating');process.stdout.write('[]');}",
    "else if(args[0]==='plugin'&&['list','marketplace'].includes(args[1]))process.stdout.write('[]');",
    "else {process.stderr.write('意外的隔离命令 '+args.join(' '));process.exitCode=1;}",
  ].join('\n')+'\n';
  for(const host of ['claude','codex'])writeFileSync(path.join(f.bin,host),source,{encoding:'utf8',mode:0o755});
  mkdirSync(f.home,{recursive:true});
  writeFileSync(path.join(f.home,'config.json'),JSON.stringify({...DEFAULT_CONFIG,codexHome:f.codex,claudeHome:f.claude}),'utf8');
  const controlTemp=path.join(f.directory,'control-temp');mkdirSync(controlTemp,{recursive:true});

  const restore=overrideEnvironment({PATH:f.bin+path.delimiter+path.dirname(process.execPath),TMPDIR:controlTemp,TMP:controlTemp,TEMP:controlTemp});
  t.after(restore);
  const services={...f.services};delete services.run;delete services.claudeDirectory;delete services.codexDirectory;

  const result=await setup({home:f.home,dryRun:true},services) as {
    dryRun:boolean;launches:Record<'claude'|'codex',{configHome:string}>;preflight:{requiredCapabilities:{passed:boolean}};
  };
  assert.equal(result.dryRun,true);assert.equal(result.preflight.requiredCapabilities.passed,true);
  assert.equal(result.launches.claude.configHome,f.claude);assert.equal(result.launches.codex.configHome,f.codex);
  assert.equal(existsSync(path.join(f.bin,'claude')),false);
  assert.equal(existsSync(path.join(f.bin,'claude.updating')),true);
});
