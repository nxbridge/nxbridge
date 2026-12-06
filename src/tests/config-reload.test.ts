import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync,unlinkSync} from 'node:fs';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import path from 'node:path';
import {ConfigurationReload} from '../config/config-reload.js';
import {loadBridgeConfig} from '../config/configuration.js';
import { temporary } from './support/temporary.js';

test('手写配置新增、半写、修正和删除可热读取；解析失败保留最后有效配置且不重复报错',t=>{
  const home=temporary(t),file=path.join(home,'config.toml');let now=0,config=loadBridgeConfig(home),applies=0;
  const reload=new ConfigurationReload(home,()=>now),poll=()=>{now+=1001;return reload.poll(()=>{const latest=loadBridgeConfig(home);config=latest;applies++;});};
  assert.equal(poll(),'unchanged');writeFileSync(file,'[hosts.codex]\nbinary="/first"\n','utf8');assert.equal(poll(),'applied');assert.equal(config.codexBinary,'/first');
  writeFileSync(file,'[hosts.codex]\nbinary="','utf8');assert.equal(poll(),'failed');assert.equal(config.codexBinary,'/first');assert.ok(reload.status.error);assert.equal(poll(),'unchanged');assert.equal(applies,1);
  writeFileSync(file,'[hosts.codex]\nbinary="/second-newer"\n','utf8');assert.equal(poll(),'applied');assert.equal(config.codexBinary,'/second-newer');assert.equal(reload.status.error,undefined);
  unlinkSync(file);assert.equal(poll(),'applied');assert.equal(config.codexBinary,undefined);assert.equal(applies,3);
  now-=60_000;writeFileSync(file,'[hosts.codex]\nbinary="/after-clock-change"\n','utf8');
  assert.equal(poll(),'applied');assert.equal(config.codexBinary,'/after-clock-change');
});

test('配置签名暂时不可读时保留状态，构造和主动应用也可等待探测恢复',t=>{
  const home=temporary(t),file=path.join(home,'config.toml'),stat=fs.statSync;
  let blocked=true,now=0;
  t.mock.method(fs,'statSync',(...args:Parameters<typeof fs.statSync>)=>{
    if(blocked&&args[0]===file)throw Object.assign(new Error('暂时无法读取配置元数据'),{code:'EACCES'});
    return stat(...args);
  });
  syncBuiltinESMExports();t.after(()=>{t.mock.reset();syncBuiltinESMExports();});
  const reload=new ConfigurationReload(home,()=>now),poll=(apply:()=>void)=>{now+=1001;return reload.poll(apply);};
  assert.match(reload.status.error!,/读取配置元数据/);
  assert.equal(poll(()=>assert.fail('签名不可读期间不应用配置')),'unchanged');
  blocked=false;assert.equal(poll(()=>{}),'applied');assert.equal(reload.status.error,undefined);
  blocked=true;assert.equal(poll(()=>assert.fail('签名不可读期间不应用配置')),'failed');
  assert.equal(poll(()=>assert.fail('签名不可读期间不应用配置')),'unchanged');
  assert.throws(()=>reload.apply(()=>{throw Error('直接应用失败');}),/直接应用失败/);
  reload.apply(()=>{});assert.equal(reload.status.appliedAt,now);assert.match(reload.status.error!,/读取配置元数据/);
  blocked=false;assert.equal(poll(()=>{}),'applied');assert.equal(reload.status.error,undefined);
});

test('热重载仅在两个 TOML 都不存在时观察旧 JSON',t=>{
  const home=temporary(t),file=path.join(home,'config.toml'),legacy=path.join(home,'config.json');let now=0,current:string|undefined;
  writeFileSync(file,'[hosts.codex]\nbinary="/toml"\n','utf8');
  const reload=new ConfigurationReload(home,()=>now),poll=()=>{now+=1001;return reload.poll(()=>{current=loadBridgeConfig(home).codexBinary;});};
  writeFileSync(legacy,JSON.stringify({codexBinary:'/legacy'}),'utf8');
  assert.equal(poll(),'unchanged');
  unlinkSync(file);assert.equal(poll(),'applied');assert.equal(current,'/legacy');
});

test('配置正文暂时不可读时同一版本可重试，读取期间写入的新版本也会在下一轮应用',t=>{
  const home=temporary(t),file=path.join(home,'config.toml');let now=0,current:string|undefined;
  const reload=new ConfigurationReload(home,()=>now),poll=(apply:()=>void)=>{now+=1001;return reload.poll(apply);};
  const unavailable=()=>{throw Object.assign(new Error('配置暂时不可读'),{code:'EBUSY'});};
  writeFileSync(file,'[hosts.codex]\nbinary="/first"\n','utf8');
  assert.equal(poll(unavailable),'failed');assert.equal(poll(unavailable),'unchanged');
  assert.equal(poll(()=>{
    current=loadBridgeConfig(home).codexBinary;
    writeFileSync(file,'[hosts.codex]\nbinary="/second-new-version"\n','utf8');
  }),'applied');
  assert.equal(current,'/first');
  assert.equal(poll(()=>{current=loadBridgeConfig(home).codexBinary;}),'applied');
  assert.equal(current,'/second-new-version');assert.equal(reload.status.error,undefined);
  reload.apply(()=>{
    current=loadBridgeConfig(home).codexBinary;
    writeFileSync(file,'[hosts.codex]\nbinary="/third"\n','utf8');
  });
  assert.equal(current,'/second-new-version');
  assert.equal(poll(()=>{current=loadBridgeConfig(home).codexBinary;}),'applied');
  assert.equal(current,'/third');
});
