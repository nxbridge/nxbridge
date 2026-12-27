import test from 'node:test';
import assert from 'node:assert/strict';
import {compareGeneration,type GenerationFormat} from '../process/process.js';
import {compareWindowScope,type WindowScope} from '../process/window-scope.js';
import {takeoverWaitProblem} from '../broker/health/takeover-wait.js';
import {addWindowNative,applyWindowReport,windowDecision,type ProcessState,type TakeoverWindow,type WindowContainer,
  type WindowProcess,type WindowReport} from '../hosts/window-evidence.js';
import {modelTraces} from './support/model-traces.js';

type State=ProcessState;
interface Decision {verdict:string;verifiedNativeForCurrentSession:boolean;backendDead:boolean}
interface Frame {
  facts:{
    current:boolean;previous:boolean;os:WindowScope['domain'];entryFormat:GenerationFormat|'legacy';
    gate:{stage:string;protocol:TakeoverWindow['protocol']|'refused';controller:State;saved:boolean};
    windows:{entry:State;native:State;second:State;other:State};bound:'entry'|'native'|'second'|'none';
    box:{kind:WindowContainer['kind'];inspection:string;receipt:string;authority:string;holder:State;waited:boolean;continuous:boolean};
    boot:{scope:string;captured:boolean};endpoint:{wrapper:State;native:State};blockers:{'#set':string[]};
  };
  decision:Decision;visible:boolean;hintAfterMs:number;watch:{age:number;declared:boolean;applied:Decision;pending:Decision};
}
const pid=(id:number):WindowProcess=>({pid:id,procStart:String(id+1000)});
const controller=pid(100),entry=pid(101),native=pid(102),second=pid(103);
const scope=(os:WindowScope['domain']):WindowScope=>({domain:os,machine:'a'.repeat(64),uptime:100,
  distro:os==='wsl2'?'发行版':undefined,bootId:'fd312e98-ea9d-4437-bfac-a9c3e3ca49d3'});


for(const [name,frames] of modelTraces<Frame>('takeoverExit'))test('接管退出逐帧回放 '+name,()=>{
  const initial=frames[0]!.state.facts;
  let ledger:TakeoverWindow={protocol:initial.gate.protocol==='refused'?'legacy':initial.gate.protocol,
    mode:initial.box.kind==='job'?'opaque':initial.box.kind,natives:[]};
  let last:Frame|undefined;
  for(const [index,{event,state}] of frames.entries()){
    const {facts:f,watch,decision}=state,{gate,windows:h,box:b}=f,where=name+'/'+index+'/'+event;
    const local=f.current&&f.boot.scope==='sameDomain';
    if(last?.watch.declared&&['claim','ack','sendGo'].includes(event))assert.deepEqual(state,last,where);
    if(event==='claim'&&gate.saved)ledger={...ledger,entry};
    const inPlace=event==='registeredEntry'||event==='remoteEntry';
    if(h.native==='alive'&&!ledger.natives.length)ledger=addWindowNative(ledger,inPlace?entry:native);
    if(h.second==='alive'&&(ledger.natives.length===1||event==='jobMember'))
      ledger=addWindowNative(ledger,inPlace?entry:ledger.natives.length===1?second:pid(103+index));
    if(event==='sameRegistration')assert.equal(addWindowNative(ledger,native),ledger,where);
    const report:WindowReport|undefined=!local?undefined:
      event==='noSpawn'?{outcome:'not_started',controller}:
      event==='otherController'?{outcome:'not_started',controller:pid(104)}:
      event==='waitedEntry'?{outcome:'waited',controller,entry}:undefined;
    const received=applyWindowReport(ledger,controller,report,gate.controller,h.entry);
    ledger=received.window;
    assert.equal(!!ledger.waited,b.waited,where);
    assert.equal(received.noSpawn,gate.stage==='never',where);
    if(local&&last&&!last.facts.previous&&(event==='bootIdChanged'||event==='uptimeDropped')){
      const original=scope(f.os);
      const now=event==='bootIdChanged'?{...original,bootId:'afe87915-f238-4dd5-bf2b-c645012de64e'}:{...original,uptime:5};
      assert.equal(compareWindowScope(f.boot.captured?original:undefined,now)==='reboot',f.previous,where);
    }
    if(local&&!f.previous&&(event==='reuse'||event==='ticks')&&last&&['alive','unknown'].includes(last.facts.windows.entry)){
      const format=f.os==='windows'?'win-filetime':f.os==='darwin'?'darwin-lstart':'linux-starttime';
      const saved=format==='darwin-lstart'?'Tue Nov  3 03:24:30 2026':event==='ticks'?'2':'4';
      const current={generation:format==='darwin-lstart'?'Wed Nov  4 03:24:30 2026':'1',ticks:'2',localTicks:'3'};
      assert.equal(compareGeneration(saved,f.entryFormat==='legacy'?undefined:f.entryFormat,current,format),h.entry,where);
    }
    const inspection=b.inspection==='controllerOnly'?'empty':b.inspection==='busy'||b.inspection==='empty'?b.inspection:'unknown';
    const observed=windowDecision({local,previous:f.previous,protocol:ledger.protocol,claimed:gate.saved,currentGate:f.entryFormat!=='legacy',noSpawn:received.noSpawn,
      controller:gate.controller,entry:h.entry,natives:ledger.natives.map((_,i)=>i===0?h.native:h.second),others:[h.other],
      backend:f.endpoint.native==='none'?f.endpoint.wrapper:f.endpoint.native,
      native:f.bound==='none'?undefined:f.bound==='entry'?entry:ledger.natives.at(f.bound==='native'?0:-1),
      box:{kind:b.kind,holder:b.holder,inspection,recorded:b.authority==='recorded',receipt:b.receipt==='exact',waited:ledger.waited,
        registeredInGroup:['registered','remote'].includes(b.authority)&&b.continuous},
      unavailable:['machineGone','distroGone'].includes(f.boot.scope)});
    const actual={verdict:observed.verdict,backendDead:observed.backendDead,verifiedNativeForCurrentSession:!!observed.native};
    assert.deepEqual(actual,decision,where);
    const hint=f.current?observed.assertAfterMs??-1:-1;
    assert.equal(hint,state.hintAfterMs,where);
    if(event==='capture'&&watch.pending.verdict!=='none')assert.deepEqual(actual,watch.pending,where);
    if(event==='patrol'&&f.current)assert.deepEqual(actual,watch.applied,where);
    const submitted=event==='assertExit'||event==='agentAssert';
    const declared=f.current&&(!!last?.watch.declared||submitted&&hint>=0&&(last?.watch.age??-1)>=hint&&
      (hint!==0||last?.watch.applied.verdict==='unknown')&&!f.blockers['#set'].length&&!['waiting','ack','go'].includes(gate.stage));
    assert.equal(watch.declared,declared,where);

    const immediate=hint===0&&watch.applied.verdict==='unknown'&&!declared&&!f.blockers['#set'].length;
    const visible=watch.age>=0&&!takeoverWaitProblem({member_id:'target',name:'成员',host:'codex'},
      {since:0,reason:declared?'asserted':immediate?'opaque':'missing',token:immediate?'confirmed':undefined,domain:f.os},
      watch.age).quiet;
    assert.equal(visible,state.visible,where);
    if(submitted&&last){
      if(!declared||last.watch.declared)assert.deepEqual(state,last,where);
      else{
        assert.deepEqual(f,last.facts,where);
        assert.deepEqual(decision,last.decision,where);
        assert.equal(watch.age,last.watch.age,where);
        assert.deepEqual(watch.applied,last.watch.applied,where);
        assert.equal(watch.pending.verdict,'none',where);
      }
    }
    last=state;
  }
  if(name==='thirdGeneration')assert.equal(ledger.natives.length,4,'同为存活的不同代次也不能被覆盖');
});
