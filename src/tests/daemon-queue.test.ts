import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {CodexNativeRpc} from '../hosts/codex/codex-native-rpc.js';
import type {RpcMessage} from '../ipc/rpc.js';
import {DeliveryError,RuntimeRecoveryHold} from '../shared/errors.js';
import {modelTraces} from './support/model-traces.js';

type View={gate:string;reads:number;writes:number;uncertain:boolean};
const root={threadId:'root'};
function connection(t:TestContext,dedicated=false){
  t.mock.timers.enable({apis:['setTimeout']});
  let now=0,current=true;
  const reads:RpcMessage[]=[],writes:RpcMessage[]=[];
  const rpc=new CodexNativeRpc(call=>{
    if(call.method==='thread/loaded/list'||call.method==='thread/turns/list'){
      const data=call.method==='thread/loaded/list'?['root']:[];
      queueMicrotask(()=>rpc.receive({id:call.id,result:{data}}));
    }else{
      assert.equal(call.params.threadId,root.threadId);
      assert.ok(call.method==='thread/read'||call.method==='turn/start');
      (call.method==='thread/read'?reads:writes).push(call);
    }
  },()=>{},'test://daemon-queue',()=>now);
  if(dedicated)rpc.threadGuard=()=>true;
  else rpc.bindSharedDaemon(()=>current);
  t.after(()=>rpc.close());
  const tick=async(ms:number)=>{
    now+=ms;t.mock.timers.tick(ms);
    await new Promise<void>(resolve=>setImmediate(resolve));
  };
  const reply=(call:RpcMessage,id='root')=>rpc.receive({id:call.id,result:{thread:{id}}});
  const read=(timeout=10)=>rpc.request('thread/read',root,{timeout});
  const write=(timeout=10)=>rpc.request('turn/start',root,{timeout,mutation:true});
  return{rpc,reads,writes,tick,reply,read,write,replace:()=>{current=false;}};
}

for(const [name,frames] of modelTraces<View>('daemonQueue'))test('共享和专用连接的原生队列回放 '+name,async t=>{
  const f=connection(t,frames.some(frame=>frame.event==='dedicated'));
  const {rpc,reads,writes}=f;
  let uncertain=false;
  const pending=new Map<RpcMessage,{registration:boolean;outcome:Promise<unknown>}>();
  for(const {event,state} of frames){
    let gate='idle';
    const registration=event==='hook'||event==='mcp';
    if(registration||event==='read'||event==='write'){
      if(registration)rpc.daemonActivity(root.threadId);
      const calls=event==='write'?writes:reads,before=calls.length;
      const outcome=(event==='write'?f.write():f.read()).catch((error:unknown)=>error);
      if(calls.length>before){
        pending.set(calls.at(-1)!,{registration,outcome});
        gate='sent';
      }else{
        const error=await outcome;
        assert.ok(error instanceof RuntimeRecoveryHold&&!error.uncertain);
        if(error.code==='native_thread_wedged')gate='wedged';
        else{assert.equal(error.code,'native_thread_unconfirmed');gate=registration?'unverified':'held';}
      }
    }else if(event==='timeout'){
      await f.tick(10);
      for(const [call,flight] of pending){
        const error=await flight.outcome;
        if(call.method==='turn/start'){
          assert.ok(error instanceof DeliveryError&&error.code==='timeout'&&error.uncertain);
          uncertain=error.uncertain;
        }else{
          assert.ok(error instanceof RuntimeRecoveryHold&&error.code==='native_thread_unconfirmed');
          if(flight.registration)gate='unverified';
        }
      }
      pending.clear();
    }else if(event==='active')rpc.receive({method:'turn/started',params:root});
    else if(event==='elapse')await f.tick(30000);
    else if(event==='lateFirst'||event==='lateSecond')f.reply(reads[event==='lateFirst'?0:1]!);
    else if(event==='lateWrite')rpc.receive({id:writes[0]!.id,result:{turn:{id:'late'}}});
    else if(event==='success'||event==='mismatch'){
      const call=reads.at(-1)!,flight=pending.get(call);
      assert.ok(flight);
      f.reply(call,event==='success'?'root':'other');
      const result=await flight.outcome;
      if(event==='mismatch'){
        assert.ok(result instanceof RuntimeRecoveryHold&&result.code==='native_thread_unconfirmed'&&!result.uncertain);
        gate='unverified';
      }else{
        assert.deepEqual(result,{thread:{id:'root'}});
        gate='verified';
      }
      pending.delete(call);
    }else assert.ok(event==='init'||event==='dedicated',event);
    assert.deepEqual({gate,reads:reads.length,writes:writes.length,uncertain},state,event);
  }
});

const held={code:'native_thread_unconfirmed',phase:'prepare',uncertain:false};
test('迟到回执清空旧等待也不能越过在途核验，错会话与换代不能签发许可',async t=>{
  const f=connection(t);
  const first=assert.rejects(f.read(),held);
  await f.tick(10);await first;
  f.rpc.receive({method:'turn/started',params:{threadId:'other'}});
  await assert.rejects(f.read(),held);
  f.rpc.daemonActivity('root');
  const probe=assert.rejects(f.read(),held);
  f.reply(f.reads[0]!);
  await assert.rejects(f.read(),held);
  await assert.rejects(f.write(),held);
  f.reply(f.reads[1]!,'other');await probe;
  const next=assert.rejects(f.read(),held);
  await f.tick(10);await next;
  f.reply(f.reads[2]!,'other');
  await assert.rejects(f.write(),held);
  f.rpc.daemonActivity('root');
  const replaced=assert.rejects(f.read(),held);
  f.replace();f.reply(f.reads[3]!);await replaced;
  assert.equal(f.writes.length,0);
});

for(const verifying of [false,true])test('在途'+(verifying?'核验':'普通')+'读取与过时的缺席证明都不能解除后来超时的写入',async t=>{
  const f=connection(t);
  const write=assert.rejects(f.write(20),{code:'timeout',uncertain:true});
  if(verifying){
    const first=assert.rejects(f.read(),held);
    await f.tick(10);await first;
    f.rpc.daemonActivity('root');
  }
  const check=f.rpc.daemonAbsenceCheck();
  const read=assert.rejects(f.read(50),held);
  await f.tick(20);await write;
  f.reply(f.reads.at(-1)!);await read;
  check?.(new Set());
  await f.tick(30000);
  f.rpc.daemonActivity('root');
  await assert.rejects(f.read(),held);
  await assert.rejects(f.write(),held);
  assert.equal(f.writes.length,1);
  const absent=f.rpc.daemonAbsenceCheck();
  assert.ok(absent);absent(new Set());
  const next=f.read();f.reply(f.reads.at(-1)!);await next;
  assert.equal(f.writes.length,1);
});
