import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdirSync, writeFileSync, symlinkSync } from 'node:fs';
import { temporaryAlias } from './support/temporary.js';
import { isRenamedWindowsHostImage, isStandaloneClaudeImage, relaunchHostImage, updatedHostEntry } from '../hosts/host-image.js';
import {LAUNCH_VERSION_PROBE_TEXT} from '../hosts/launch-failure.js';

test('桌面版本检查提示保留带空格和单引号的完整程序路径',()=>{
  const exe=process.platform==='win32'?String.raw`C:\Program Files\Claude's app\claude.exe`:"/opt/Claude's app/claude";
  const command=process.platform==='win32'?String.raw`& 'C:\Program Files\Claude''s app\claude.exe' --version`:String.raw`'/opt/Claude'\''s app/claude' --version`;
  const text=LAUNCH_VERSION_PROBE_TEXT.desktop(exe,'暂时不可读');
  assert.ok(text.includes('运行 '+command+'，'));
  assert.match(text,/所以没有启动/);
  assert.doesNotMatch(text,/会自动重试/);
});

test('原安装自更新后只追随同渠道稳定入口，不借用 PATH、其他安装或越界链接',t=>{
  const root=temporaryAlias(t),old=path.join(root,'Cellar','codex','0.164.0','bin','codex'),current=path.join(root,'Cellar','codex','0.166.0'),opt=path.join(root,'opt');mkdirSync(path.join(current,'bin'),{recursive:true});mkdirSync(opt);writeFileSync(path.join(current,'bin','codex'),'原生入口','utf8');symlinkSync(current,path.join(opt,'codex'),process.platform==='win32'?'junction':'dir');
  assert.equal(updatedHostEntry(old,'codex'),path.join(opt,'codex','bin','codex'));assert.equal(relaunchHostImage(old,'codex','darwin'),path.join(opt,'codex','bin','codex'));assert.equal(updatedHostEntry(old,'claude'),undefined);
  const other=path.join(root,'Caskroom','codex','0.164.0','codex-aarch64-apple-darwin'),bin=path.join(root,'bin');mkdirSync(bin);symlinkSync(path.join(current,'bin','codex'),path.join(bin,'codex'));assert.equal(updatedHostEntry(other,'codex'),undefined);
});

test('Claude 官方原生版本目录接续自身入口，任意自定义版本目录不猜测',t=>{
  const root=temporaryAlias(t),versions=path.join(root,'.local','share','claude','versions'),bin=path.join(root,'.local','bin');mkdirSync(versions,{recursive:true});mkdirSync(bin);const current=path.join(versions,'2.1.34');writeFileSync(current,'原生入口','utf8');symlinkSync(current,path.join(bin,'claude'));
  assert.equal(updatedHostEntry(path.join(versions,'2.1.30'),'claude'),path.join(bin,'claude'));assert.equal(updatedHostEntry(path.join(root,'custom','2.1.30'),'claude'),undefined);
  const deleted=path.join(versions,'2.1.30 (deleted)');
  assert.equal(relaunchHostImage(deleted,'claude'),path.join(bin,'claude'));
  assert.equal(isStandaloneClaudeImage(deleted),false);
  assert.equal(relaunchHostImage('C:\\tools\\codex.exe.old.123','codex','win32'),'C:\\tools\\codex.exe');
});

test('Windows 改名映像的识别与重启入口规范化采用同一精确后缀',()=>{
  const root='C:\\tools\\',old=root+'CLAUDE.EXE.old.1793751136207';
  assert.equal(isRenamedWindowsHostImage(old,'claude'),true);
  assert.equal(relaunchHostImage(old,'claude','win32'),root+'claude.exe');
  for(const name of ['codex.exe.old.42','claude.exe.old.','claude.exe.old.-1','claude.exe.old.1.exe','myclaude.exe.old.42']){
    assert.equal(isRenamedWindowsHostImage(root+name,'claude'),false);
    assert.equal(relaunchHostImage(root+name,'claude','win32'),root+name);
  }
});

test('Claude 原生版本号作为映像文件名时只接受官方独立安装路径',()=>{
  assert.equal(isStandaloneClaudeImage("/Users/example1/.local/share/claude/versions/2.1.34"),true);
  assert.equal(isStandaloneClaudeImage("/home/example1/.local/share/claude/versions/2.1.34"),true);
  for(const image of ["/Users/example1/custom/2.1.34","/Users/example1/.local/share/claude/versions/2.1.34.bak",
    "/Users/example1/.local/share/other/versions/2.1.34",'.local/share/claude/versions/2.1.34'])
    assert.equal(isStandaloneClaudeImage(image),false);
});

test('daemon 接续自身 current，VS Code 只认正式安装清单',t=>{
  const root=temporaryAlias(t),daemon=path.join(root,'packages','app-server-daemon'),release=path.join(daemon,'releases','0.168.0','bin');mkdirSync(release,{recursive:true});writeFileSync(path.join(release,'codex'),'入口','utf8');symlinkSync(path.dirname(release),path.join(daemon,'current'),process.platform==='win32'?'junction':'dir');
  assert.equal(updatedHostEntry(path.join(daemon,'releases','0.167.1','bin','codex'),'codex'),path.join(daemon,'current','bin','codex'));
  const extensions=path.join(root,'extensions'),active=path.join(extensions,'openai.chatgpt-2.0','bin');mkdirSync(active,{recursive:true});writeFileSync(path.join(active,'codex'),'入口','utf8');
  const old=path.join(extensions,'openai.chatgpt-1.0','bin','codex');assert.equal(updatedHostEntry(old,'codex'),undefined);
  const activate=(relativeLocation:string)=>writeFileSync(path.join(extensions,'extensions.json'),JSON.stringify([{identifier:{id:'openai.chatgpt'},relativeLocation}]),'utf8');
  activate('openai.chatgpt-2.0');assert.equal(updatedHostEntry(old,'codex'),path.join(active,'codex'));
  const foreign=path.join(path.dirname(root),'foreign','openai.chatgpt-3.0','bin');mkdirSync(foreign,{recursive:true});writeFileSync(path.join(foreign,'codex'),'其他安装','utf8');
  symlinkSync(path.dirname(foreign),path.join(extensions,'openai.chatgpt-3.0'),process.platform==='win32'?'junction':'dir');
  activate('openai.chatgpt-3.0');assert.equal(updatedHostEntry(old,'codex'),undefined,'正式清单不能让入口越出原安装渠道');
});
