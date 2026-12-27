import test from 'node:test';
import assert from 'node:assert/strict';
import {lineSplitter} from '../shared/line-splitter.js';

function run(maxLine:number,chunks:string[],stopAfter?:string){
  const lines:string[]=[],overflows:number[]=[];let stopped=false;
  const push=lineSplitter(maxLine,{line:line=>{lines.push(line);if(line===stopAfter)stopped=true;},overflow:length=>overflows.push(length),stopped:()=>stopped});
  for(const chunk of chunks)push(chunk);
  return{lines,overflows};
}

test('单行上限与分块边界无关：恰好上限的行保留，超过上限的行整行丢弃且不影响前后各行',()=>{
  const at=(n:number)=>'a'.repeat(n);
  const whole=['first\n'+at(8)+'\n'+at(9)+'\nlast\n'];

  for(const chunks of [whole,[...whole[0]!],['fi','rst\naaaa','aaaa\naaaaa','aaaa','\nla','st\n']]){
    assert.deepEqual(run(8,chunks),{lines:['first',at(8),'last'],overflows:[9]});
  }
});

test('跨分块的超长行在超出时立即报告一次，其余部分不缓存，直到换行后恢复',()=>{
  const result=run(4,['ab','cde','fgh','ij\nok\n']);
  assert.deepEqual(result,{lines:['ok'],overflows:[5]});
  assert.deepEqual(run(4,['abcdefgh','\n','\nnext\n']),{lines:['next'],overflows:[8]},'空行跳过');
});

test('处理方要求停止后不再交付同一分块中的后续行',()=>{
  assert.deepEqual(run(Infinity,['a\nstop\nb\n']).lines,['a','stop','b']);
  assert.deepEqual(run(Infinity,['a\nstop\nb\n'],'stop').lines,['a','stop']);
});

test('UTF-8 字节上限覆盖多字节文字和跨分块的代理对',()=>{
  assert.deepEqual(run(6,['中文\n中文字\nok\n']),{lines:['中文','ok'],overflows:[9]});
  assert.deepEqual(run(4,['\ud83d','\ude00\nx\n']),{lines:['😀','x'],overflows:[]});
  assert.deepEqual(run(4,['\ud83d','','\ude00\nx\ud83d','\ude00','\n\ude00xx\nok\n']),{lines:['😀','ok'],overflows:[5,5]});
  assert.deepEqual(run(4,['中','文','字\nx\n']),{lines:['x'],overflows:[6]});
});
