import test from 'node:test';
import assert from 'node:assert/strict';
import {unlinkSync} from 'node:fs';
import {listenBroker,connectBroker} from '../ipc/ipc.js';
import {ensureHome} from '../ipc/home.js';
import {ipcAddress} from '../shared/local-paths.js';
import {temporary} from './support/temporary.js';

test('旧 Unix 监听关闭不得删除替代监听的公开地址',{skip:process.platform==='win32'},async t=>{
  const home=temporary(t);
  await ensureHome(home);
  const previous=await listenBroker(home,async()=>({generation:'previous'}));
  t.after(previous.close);

  unlinkSync(ipcAddress(home));
  const current=await listenBroker(home,async()=>({generation:'current'}));
  t.after(current.close);
  await previous.close();
  const client=await connectBroker(home,1000);
  try{assert.equal((await client.request<{generation:string}>('ping')).generation,'current');}
  finally{client.close();}
});
