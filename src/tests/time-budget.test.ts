import test from 'node:test';
import assert from 'node:assert/strict';
import { brokerCall, listenBroker } from '../ipc/ipc.js';
import {ensureHome} from '../ipc/home.js';
import { temporary } from './support/temporary.js';
import { remainingTime } from '../shared/time-budget.js';

test('同一截止点贯穿连接和后续 RPC，先前等待不会重置总预算',async t=>{
  const home=temporary(t);await ensureHome(home);
  let entered!:()=>void,reply:(()=>void)|undefined,now=1000;
  const server=await listenBroker(home,async()=>new Promise<object>(resolve=>{reply=()=>resolve({});entered();}));t.after(()=>server.close());
  t.mock.method(performance,'now',()=>now);t.mock.timers.enable({apis:['setTimeout']});
  const arriving=()=>new Promise<void>(resolve=>{entered=resolve;});
  const advance=(milliseconds:number)=>{now+=milliseconds;t.mock.timers.tick(milliseconds);};
  try{
    const deadline=now+130,firstArriving=arriving(),first=brokerCall('first',{}, {home,start:false,deadline});
    await firstArriving;advance(80);reply!();await first;
    const secondArriving=arriving(),expired=assert.rejects(brokerCall('second',{}, {home,start:false,deadline}),{code:'timeout'});
    await secondArriving;advance(50);await expired;
    assert.throws(()=>remainingTime(deadline,2000),{code:'timeout'});
  }finally{reply?.();t.mock.timers.reset();t.mock.restoreAll();}
});
