import assert from 'node:assert/strict';
import test from 'node:test';
import {ClaudeMcpAuthority,claudeFallbackTool} from '../hosts/claude/mcp-authority.js';

const origin={sessionId:'root',pid:10,procStart:'generation'};
const call={tool_use_id:'native-call',tool_name:'mcp__plugin_nxbridge_codex__read_messages',tool_input:{message_ids:['one']}};

test('原生主会话凭证按调用、进程代次和参数只消费一次',()=>{
  const authority=new ClaudeMcpAuthority();
  assert.equal(authority.issue(origin,call,100),true);
  authority.consume(origin,call.tool_use_id,'read_messages',{message_ids:['one']},200);
  assert.throws(()=>authority.consume(origin,call.tool_use_id,'read_messages',call.tool_input,201),{code:'root_tool_unverified'});
  for(const [scope,tool,input,now]of [
    [{...origin,pid:11},'read_messages',call.tool_input,200],
    [{...origin,procStart:'new'},'read_messages',call.tool_input,200],
    [{...origin,sessionId:'child'},'read_messages',call.tool_input,200],
    [origin,'receive_messages',call.tool_input,200],
    [origin,'read_messages',{message_ids:['other']},200],
    [origin,'read_messages',call.tool_input,60100],
  ] as const){
    authority.issue(origin,call,100);
    assert.throws(()=>authority.consume(scope,call.tool_use_id,tool,input,now),{code:'root_tool_unverified'});
  }
});

test('共享主会话编号的原生子代理无法取得历史读取凭证，其他工具不被加上审批改写',()=>{
  const authority=new ClaudeMcpAuthority();
  assert.equal(authority.issue(origin,{...call,agent_id:'child'},100),false);
  assert.throws(()=>authority.consume(origin,call.tool_use_id,'read_messages',call.tool_input,101),{code:'root_tool_unverified'});
  assert.equal(authority.issue(origin,{...call,agent_transcript_path:'child.jsonl'},100),false);
  assert.equal(authority.issue(origin,{tool_name:'mcp__plugin_nxbridge_codex__send_message'},100),true);
  assert.equal(authority.issue(origin,{tool_name:call.tool_name},100),false);
  assert.equal(claudeFallbackTool('Read'),undefined);
});
