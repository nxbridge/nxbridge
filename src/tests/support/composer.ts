import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import type {Broker} from '../../broker/coordinator.js';
import type {Actor} from '../../types.js';
import {atomicJson,readJson} from '../../shared/files.js';
import {openModReadReceipt,type ModReadReceipt} from '../../integration/mod/mod-read-receipt.js';
import {MOD_REVISION} from '../../mod-revision.js';


export async function composerAuthority(broker:Broker,actor:Actor){
  const peer=broker.store.resolve(actor);assert.ok(peer);
  const endpoint=broker.store.endpoint(peer.id),binding=broker.store.bindings.current(peer.id);assert.ok(endpoint?.pid&&endpoint.procStart&&binding);
  broker.store.saveEndpoint({...endpoint,modRevision:MOD_REVISION});
  const configHome=endpoint.configHome??broker.home,record={sessionId:peer.sessionId!,cwd:peer.cwd,procStart:endpoint.procStart};
  mkdirSync(path.join(configHome,'sessions'),{recursive:true});atomicJson(path.join(configHome,'sessions',endpoint.pid+'.json'),record);
  const composer_credential=await openModReadReceipt(broker.home,configHome,{pid:endpoint.pid,record,native:{pid:endpoint.pid,parentPid:1,name:'claude',startedAt:endpoint.procStart}},MOD_REVISION);
  const file=path.join(broker.home,'run','mod-read',composer_credential.id+'.json');
  atomicJson(file,{...readJson<ModReadReceipt>(file),composer:true});
  return{actor:{...actor,memberId:peer.id,binding:{key:binding.key,epoch:binding.epoch}},composer_credential};
}
