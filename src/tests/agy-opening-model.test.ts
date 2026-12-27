import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdirSync,symlinkSync,writeFileSync} from 'node:fs';
import test from 'node:test';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import type {AgyOpenInput,AgyOpenResult} from '../hosts/agy/contracts.js';
import {sameAgyLaunch,selectAgy,type AgyLaunch} from '../hosts/agy/launch.js';
import {agyPluginDirectory} from '../hosts/agy/plugin.js';
import {pinAgyTranscriptRoot} from '../hosts/agy/hook-bundle.js';
import {AgyRuntimeRecords,agyCommandKey,encodeTranscriptRoot,type AgyRuntimeRecord} from '../hosts/agy/runtime-record.js';
import {openAgyStdio,type AgyStdio} from '../hosts/agy/stdio.js';
import {currentWindowScope,prepareWindowScope} from '../process/window-scope.js';
import {processIdentity} from '../process/process.js';
import {BridgeError} from '../shared/errors.js';
import {fixture,until} from './support/agy-field.js';
import {modelTraces} from './support/model-traces.js';
import {temporaryAlias} from './support/temporary.js';

interface OpeningView {
  code:string;phase:string;sid:string;process:boolean;used:boolean;recreated:boolean;
  news:number;resumes:number;ready:boolean;fence:boolean;quota:boolean;
}

const sessionId='saved-field-session';
const signal=()=>{let release!:()=>void;const wait=new Promise<void>(done=>{release=done;});return{wait,release};};
const missing={pid:2_000_000_000,startedAt:'1'};


function launchCase(home:string,kind:string){
  const file=process.platform==='win32'?'agy.exe':'agy';
  const install=path.join(home,'install'),alias=path.join(home,'alias');
  mkdirSync(install);symlinkSync(install,alias,process.platform==='win32'?'junction':'dir');
  const native=path.join(install,file);
  writeFileSync(native,'隔离的入口标记',{mode:0o755});
  const wrapper=['legacyWrapper','changedWrapper','newOptions','inlineAcp','wrapperWithPlugin'].includes(kind);
  const inline=['inlineAcp','wrapperWithPlugin','unverifiedLink'].includes(kind);
  const env={HOME:home,USERPROFILE:home,PATH:inline?'':alias};
  const config={...DEFAULT_CONFIG,...(wrapper?{agyCommand:[process.execPath,'prefix']}:{}),
    ...(kind==='newOptions'?{agyArgs:['--log-file','custom']}:{})};
  if(kind==='wrapperWithPlugin')mkdirSync(agyPluginDirectory(env),{recursive:true});
  let launch:AgyLaunch|undefined;
  try{launch=selectAgy(config,env,home);}catch(error){
    assert.equal(kind,'unverifiedLink');assert.equal((error as BridgeError).code,'agy_unavailable');
  }
  const saved=agyCommandKey(wrapper&&kind!=='changedWrapper'?{executable:process.execPath,prefix:['prefix']}:
    {executable:kind==='changedLinkTarget'?path.join(home,'previous',file):path.join(alias,file)});
  return{launch,saved,env};
}

for(const [name,trace] of modelTraces<OpeningView>('agyOpening'))test('Gemini 启动生产回放 '+name,async t=>{
  const f=fixture(t,'controlled'),{home}=f,kind=trace[0]!.event;

  const profileHome=temporaryAlias(t);
  const scope={memberId:'member',membershipId:'new',roomId:'room'};
  const source={...scope,membershipId:'previous',roomId:'history',generation:'history',sessionId};
  const records=new AgyRuntimeRecords(home),disk=()=>records.get(scope);
  const live=await processIdentity(process.pid),alive={pid:live.pid,startedAt:live.startedAt,generationFormat:live.generationFormat};
  const root=path.join(profileHome,'.gemini','antigravity-cli');
  const base:AgyRuntimeRecord={version:1,ownerMode:'acp',scope,cwd:home,generation:'local',executable:process.execPath,
    phase:'opening',process:alive,transcriptRoot:encodeTranscriptRoot(pinAgyTranscriptRoot(root))};
  const upgrade=trace.some(step=>step.event==='upgrade'),legacy=kind.startsWith('pidless');
  const history=['historical','exhaustedHistory','closedHistory'].includes(kind);
  const sourceChanged=trace.some(step=>step.event==='sourceChanged');
  const recreated=kind==='recreating'||kind==='pidlessRecreate';
  const entry=upgrade?launchCase(profileHome,kind):undefined;
  const sid=upgrade||history||kind==='closedWindow'||kind==='pidlessResume';
  if(history)records.set({...base,scope:source,generation:source.generation,sessionId,
    ...(kind==='closedHistory'?{phase:'closed',ownerMode:'foreground'}:{phase:'held'})});
  if(upgrade)records.set({...base,sessionId,phase:'held',launchKey:entry!.saved});
  else if(legacy)records.set({...base,sessionId:sid?sessionId:undefined,phase:sid?'starting':'retrying',
    process:undefined,recreated:recreated?true:undefined});
  else if(kind==='closedWindow')records.set({...base,sessionId,phase:'closed',ownerMode:'foreground'});
  else if(kind==='exhaustedHistory')records.set({...base,phase:'held',emptyRetryUsed:true});
  else if(kind==='recreating')records.set({...base,phase:'retrying',recreated:true});
  else if(kind!=='fresh'&&kind!=='closedHistory')records.set(base);

  const abort=new AbortController(),closed=signal();
  let quota=upgrade,code=legacy?'agy_previous_unresolved':'',stopOK=true,badIdentity=false,stopping=false;
  let wire:AgyStdio|undefined,operation:Promise<void>|undefined,result:AgyOpenResult|undefined;
  let spawned=false,initialized=false,finished=false,identity=signal(),submit=signal();
  const adapter=new AgyAdapter(home,{},async input=>{
    spawned=true;
    await identity.wait;
    if(badIdentity){

      return{child:{get pid(){throw Error('读取 PID 失败');}},close:async()=>{if(!stopOK)throw Error('等待子进程退出');}} as unknown as AgyStdio;
    }
    wire=await openAgyStdio({...input,env:{...process.env,HOME:profileHome,USERPROFILE:profileHome},executable:process.execPath,
      prefix:[f.script,f.log,f.control],args:[]});
    if(sourceChanged){
      const close=wire.close.bind(wire);
      t.mock.method(wire,'close',async()=>{stopping=true;await closed.wait;await close();});
    }
    const request=wire.request.bind(wire);
    t.mock.method(wire,'request',(...args:Parameters<AgyStdio['request']>)=>{
      const call=request(...args);
      if(args[0]!=='initialize')return call;
      initialized=true;
      return{written:call.written,response:call.response.then(async result=>{await submit.wait;return result;})};
    });
    return wire;
  });

  const input:AgyOpenInput={scope,cwd:home,executable:process.execPath,intent:sid?'resume':'create',expectedSessionId:sid?sessionId:undefined,
    env:entry?.env??{HOME:profileHome,USERPROFILE:profileHome},launchKey:entry?.launch?.launchKey,matchesLegacyKey:entry?.launch?.matchesLegacyKey,
    customLaunch:entry?.launch?.customLaunch,restoreFrom:history?source:undefined,signal:abort.signal,
    authorizeEmptyRetry:()=>assert.ok(!history,'历史恢复不能使用补建机会'),
    ...(recreated?{recreate:{...scope,generation:'original',process:missing},consumeRecreation:()=>{}}:{})};
  const calls=(method:string)=>f.messages().filter(row=>row.method===method);
  const answer=async(params:Record<string,boolean>)=>{await wire!.notify('_answer',params);await operation;};
  try{
    for(const [i,{event,state}] of trace.entries()){
      const why=name+' #'+i+' '+event;
      if(event==='dead'||event==='alive'||event==='historyDead'||event==='historyAlive'){
        const target=event.startsWith('history')?source:scope,record=records.get(target);
        if(record?.process)records.set({...record,process:event.toLowerCase().endsWith('dead')?missing:alive});
      }else if(event==='bootProof'||event==='closedChild'){
        stopOK=true;
        if(stopping){closed.release();await operation;assert.equal(code,'agy_stale_route',why);}
        if(event==='bootProof'){
          await prepareWindowScope();
          const boot=currentWindowScope(),record=disk()!;
          if(boot){
            const previous=boot.domain==='windows'?{...boot,uptime:boot.uptime!+86400}:
              {...boot,bootId:'00000000-1111-2222-3333-444444444444'};
            records.set({...record,startFence:{...record.startFence!,boot:previous}});
          }else{

            records.set({...record,startFence:{...record.startFence!,process:missing}});
          }
        }
        await adapter.previousProcessState(scope);
        assert.equal(disk()?.startFence,undefined,why);code='';
      }else if(event==='upgrade')quota=sameAgyLaunch(entry!.saved,entry!.launch);
      else if(event==='quotaDue')quota=false;
      else if(event==='spawn'&&!quota){
        if(entry&&!entry.launch){code='agy_unavailable';}
        else{
          identity=signal();submit=signal();spawned=initialized=finished=false;
          badIdentity=trace[i+1]?.event==='identityError';if(badIdentity)stopOK=false;
          operation=adapter.openOwned(input).then(opened=>{result=opened;code='';},error=>{code=error.code;}).finally(()=>{finished=true;});
          await until(()=>spawned||finished);
          if(spawned)code='';
        }
      }else if(event==='sourceChanged')records.set({...records.get(source)!,generation:'replacement'});
      else if(event==='identity'||event==='identityError'){
        identity.release();
        if(spawned)await until(()=>initialized||finished||stopping);
      }else if(event==='unverifiedClose')await operation;
      else if(event==='submit'&&initialized&&!finished){
        submit.release();
        await until(()=>calls('session/new').length+calls('session/resume').length===state.news+state.resumes||finished);
      }else if(event==='rotate')records.set({...disk()!,generation:'replacement'});
      else if(event==='reply')await answer({});
      else if(event==='invalidParams')await answer({reject:true});
      else if(event==='rejected'&&!finished)await answer({login:true});
      else if(event==='disconnect'){wire!.disconnect();await operation;}
      else if(event==='rearm'){
        if(await adapter.rearmOwned(scope,()=>{},undefined,disk()!.generation))code='';
      }else if(event==='register'){
        assert.ok(result,why);adapter.activateOwned(result.route);assert.equal(result.state,'ready',why);
      }
      const record=disk();
      assert.equal(calls('session/new').length,state.news,why);
      assert.equal(calls('session/resume').length,state.resumes,why);
      assert.equal(calls('session/prompt').length,0,why);
      assert.equal(quota,state.quota,why);
      assert.equal(!!record?.emptyRetryUsed,state.used,why);
      assert.equal(!!record?.recreated,state.recreated,why);
      assert.equal(record?.sessionId,state.sid?sessionId:undefined,why);
      assert.equal(!!record?.startFence,state.fence,why);

      const tombstone=record?.phase==='closed'&&!record.process&&!record.sessionId&&!record.retryDue;
      assert.equal(tombstone?'':record?.phase??'',state.phase,why);
      assert.equal(!!record?.process?.startedAt,state.process,why);
      if(state.code)assert.equal(code,state.code,why);
      if(result)assert.equal(result.route.sessionId,sessionId,why);
    }
    if(trace.some(step=>step.event==='rotate'))assert.equal(disk()?.generation,'replacement');
    if(history)assert.equal(records.get(source)?.sessionId,sessionId);
    if(sourceChanged)assert.equal(records.get(source)?.generation,'replacement');
  }finally{
    abort.abort();identity.release();submit.release();closed.release();stopOK=true;
    await operation;
    if(wire)await wire.close();
  }
});
