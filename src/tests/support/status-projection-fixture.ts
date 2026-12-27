import type {TestContext} from 'node:test';
import {StartupRoutes} from '../../broker/startup-routes.js';
import {carrierProbe} from '../../broker/lifecycle/closed-generation.js';
import {carrierActions,carrierResume,statusDeliveryWait} from '../../broker/health/status-carrier.js';
import {projectStatus} from '../../broker/health/status-projection.js';
import type {PartnerProfileIntent} from '../../broker/profiles/partner-profile.js';
import {observeTier,tierDetails} from '../../broker/profiles/profile-tier.js';
import {permissionGuidance} from '../../integration/mcp/permission-guidance.js';
import type {DeliveryWait} from '../../broker/delivery/delivery-guidance.js';
import {codexDeliveryHoldText} from '../../broker/delivery/codex-delivery-hold-text.js';
import type {LoginAttempt} from '../../broker/health/login-rejection.js';
import type {IncidentStatus} from '../../broker/health/runtime-incidents.js';
import type {Endpoint,Peer} from '../../types.js';
import type {StatusProblem} from '../../integration/room-copy.js';
import {fixture} from './broker-fixture.js';
import {StatusModProbe} from './status-mod-probe.js';

type Input=Parameters<typeof projectStatus>[0];
type Member=Input['members'][number];
type Issue=NonNullable<Input['integrationIssues']>[number];
const jumps:Record<string,number>={ms:1,before:299999,five:300000,ten:600000,day:86400000,routeCeiling:120000,beforeVisible:179999};
const copy={zh:'请核对原会话。',en:'Check the original conversation.'};
const baseTime=1700000000000;
const session=(id:string)=>'session-'+id;

class Participant {
  data:Member;
  account=true;
  window:boolean;
  control:boolean;
  foreground=false;
  departure?:number;
  tier?:PartnerProfileIntent;
  work=false;
  constructor(readonly peer:Peer,readonly endpoint:Endpoint,managed=false){
    this.window=!managed;this.control=managed;
    this.data={host:peer.host,member_id:peer.id,address:peer.name,name:peer.name,state:'ready',
      enabled:true,sessionId:session(peer.id),owner:managed?'nxbridge':'user'};
  }
  verify(yes=true){
    this.window=yes&&this.data.owner==='user';this.control=yes&&!this.window;
    this.account=yes;this.data.sessionId=yes?session(this.peer.id):null;
    return this;
  }
  view(room:Input['room'],blocked=false){
    const data=this.data,peer={...this.peer,state:data.state,sessionId:data.sessionId??null,owner:data.owner!,
      launchFailure:data.launchFailure&&{at:0,message:'测试启动失败',...data.launchFailure}};
    const window=this.window?'here':peer.owner==='nxbridge'?'background':'unknown';
    const evidence=carrierActions(peer,room?{...room,kind:room.kind!,membershipId:peer.id}:undefined,
      this.account?this.endpoint:undefined,window,this.foreground,blocked||!this.control);
    const exit=this.departure===undefined?undefined:{at:this.departure,work:this.work,pending:Number(this.work),
      resume:evidence.session_verified?carrierResume(peer,this.endpoint):undefined};
    const member={...data,...evidence,id:peer.id,user_window:window,carrier_exit:exit};
    if(this.tier)member.partner_profile={...member.partner_profile,...tierDetails(peer,this.tier)};
    return{...member,...(data.delivery_wait?{delivery_wait:statusDeliveryWait(member,data.delivery_wait,room?.paused)}:{})};
  }
}


export function projectionFixture(t:TestContext){
  t.mock.timers.enable({apis:['Date'],now:baseTime});
  const {broker,store,c,x}=fixture(t);
  const mod=new StatusModProbe(store,broker.deliveryHealth);
  const routes=new StartupRoutes(()=>{});
  t.after(()=>routes.close());
  function make(id:'1'|'2'|'3',managed=id==='3'){
    const host=id==='1'?'codex':id==='2'?'claude':'agy';
    const base=id==='1'?x:c;
    const peer={...base,host,id,name:['','甲','乙','丙'][Number(id)]!} as Peer;
    const endpoint:Endpoint={...store.endpoint(base.id)!,peerId:id,
      ...(id==='1'&&!managed?{daemon:{address:'shared'}}:{}),
      ...(id==='3'?{mode:managed?'agy-acp' as const:'agy-foreground' as const}:{})};
    return new Participant(peer,endpoint,managed);
  }
  let generation=1;
  let a=make('1'),b=make('2'),g=make('3');
  let room:Input['room']={id:'1',kind:'pair',paused:false};
  let approved=0,paired=true,addressHeld=false,role=true;
  let probe:ReturnType<typeof carrierProbe>|undefined;
  const probePeer=()=>({...a.peer,enabled:a.data.enabled,sessionId:a.data.sessionId??null,owner:a.data.owner!});
  const probeMember=()=>room?{...room,kind:room.kind!,membershipId:a.peer.id}:undefined;
  let completion:number|undefined,claim:number|undefined;
  const logins=new Map<string,LoginAttempt>();
  const system:StatusProblem[]=[],issues:Issue[]=[],incidents:IncidentStatus[]=[];
  const expired:{member_id:string;since:number;zh:string;en:string}[]=[];
  const input:Input={members:[],loginAttempts:logins,systemProblems:system,incidents,expired};
  const completionAvailable=()=>role&&!!b.data.sessionId&&!!a.data.sessionId&&a.account&&a.data.owner==='nxbridge'&&!a.foreground;
  function resetA(){
    issues.length=incidents.length=0;
    logins.delete('1');routes.finish('1');addressHeld=false;
    completion=undefined;input.loss=undefined;
  }
  function resetB(){
    mod.reset();logins.delete('2');approved=expired.length=0;input.permission=undefined;
  }
  function wait(state:DeliveryWait['state'],reason?:DeliveryWait['reason']){
    const prior=a.data.delivery_wait;
    a.data.delivery_wait={host:'codex',member_id:'1',name:a.data.name,state,reason,pending:1,session_id:a.data.sessionId??null,
      message:'原始诊断',since:prior?.state===state?prior.since:Date.now(),
      verifying_context:prior?.state==='context_changing'&&reason==='native_context_changed'};
  }
  function incident(code:string,user:boolean){
    incidents.push({code,id:code,peerId:'1',layer:'native',causeClass:user?'human':'transient',attempts:1,
      state:user?'blocked':'recovering',since:Date.now(),lastFailureAt:Date.now(),message:copy.en,userText:copy.zh,
      ...(user?{action:{owner:'user',text:copy.zh}}:{})});
  }
  function advance(event:string){
    if(jumps[event])t.mock.timers.tick(jumps[event]!);
    const now=Date.now();
    if(['foundDead','foundHolder','foundWork'].includes(event)){
      event=probe?.(probePeer(),a.endpoint,probeMember())?
        event==='foundDead'?'dead':event==='foundHolder'?'verifyHolder':'work':'';
    }
    if(['restart','cut','handoff','takeover','noControl','noProof','noSession','drain','alive'].includes(event))probe=undefined;
    switch(event){
      case'probe':probe=carrierProbe(probePeer(),a.endpoint,probeMember());break;
      case'promote':case'rejoin':case'detach':
        generation++;paired=event==='promote'&&paired;role=false;
        room=event==='detach'?null:{id:String(generation),kind:'room',paused:false};
        resetA();resetB();input.agy=undefined;claim=undefined;
        a=make('1',a.data.owner==='nxbridge').verify(false);
        b=make('2',b.data.owner==='nxbridge').verify(false);g=make('3').verify(false);
        break;
      case'replace':resetA();a=make('1',a.data.owner==='nxbridge').verify(false);break;
      case'lazy':resetB();b=make('2',true);break;
      case'background':resetA();a=make('1',true);break;
      case'takeover':
        a.foreground=a.window=true;a.control=false;a.endpoint.processKind='foreground';
        a.data.health=undefined;a.data.pause_reason=undefined;
        a.data.state=a.data.delivery_wait?.state==='needs_human'?'needsHuman':'ready';
        a.data.hosting=a.data.recovery=undefined;resetA();break;
      case'noControl':a.control=false;break;
      case'noProof':a.account=false;break;
      case'noSession':a.data.sessionId=null;break;
      case'creationAbsent':case'creationSubmitted':
        a.account=false;a.data.sessionId=null;a.data.state='offline';
        a.data.launchFailure={code:'launch_owner_unverified',at:now,...(event==='creationAbsent'?{unsubmittedPairId:room?.id}:{})};break;
      case'noClaudeSession':b.data.sessionId=null;break;
      case'verifyHolder':a.verify();break;
      case'verifyClaude':b.verify();break;
      case'verifyAgy':g.verify();break;
      case'noRole':case'role':role=event==='role';break;
      case'claimAddress':case'releaseAddress':addressHeld=event==='claimAddress';break;
      case'reserveRoute':routes.reserve(['1']);break;
      case'beginRoute':routes.begin(['1']);break;
      case'degradeRoute':routes.fail('1');break;
      case'finishRoute':routes.finish('1');break;
      case'completionRoute':case'completion_pending':completion??=now;break;
      case'completionVerified':if(completionAvailable())completion=undefined;break;
      case'completion_limited':a.data.completion_guard={state:'limited',hold:'wake_budget_exhausted',background_id:'1'};break;
      case'budgetRestored':a.data.completion_guard=undefined;break;
      case'agyClaiming':claim=now;break;
      case'agyRecovered':claim=undefined;break;
      case'restart':case'cut':case'handoff':
        if(routes.incomplete('1')){routes.finish('1');routes.reserve(['1']);}
        if(completion!==undefined)completion=now;
        addressHeld=false;break;
      case'pair_paused':case'room_paused':if(room&&event===room.kind+'_paused')room.paused=true;break;
      case'resumePair':case'resumeRoom':if(room)room.paused=false;break;
      case'enable':case'disable':
        a.data.enabled=event==='enable';a.data.health=undefined;logins.delete('1');break;
      case'takeover_wait':a.data.takeover_wait={reason:'missing',domain:'Linux',since:now-300000};break;
      case'agyWindow':g=make('3',false);break;
      case'disableAgy':case'enableAgy':g.data.host_enabled=g.data.enabled=event==='enableAgy';input.agy=undefined;break;
      case'dead':a.departure=now;break;
      case'alive':a.departure=undefined;a.data.state='ready';break;
      case'work':a.work=true;(a.data.conditionSince??={}).exit=now;break;
      case'drain':a.work=false;break;
      case'member_offline':a.data.state='offline';a.data.stateSince=now;break;
      case'offClaude':b.data.state='offline';b.data.stateSince=now;break;
      case'wake':case'sleep':b.data.wake_pending=event==='wake';b.data.conditionSince={offline:now};break;
      case'alias':case'legacy':{
        const code=event==='alias'?'session_conflict':'legacy_takeover_unverified';
        if(a.data.hosting?.reason!=='session_conflict'){
          a.data.hosting={reason:code,phase:'window_closed'};
          a.data.recovery={state:'blocked',precondition:code};
        }
        break;
      }
      case'conflictLaunch':case'launch_failure':
        a.data.launchFailure={code:event==='conflictLaunch'?'foreground_active':'launch_owner_unverified',at:now};break;
      case'conflictRuntime':incident('foreground_active',true);break;
      case'conflictIncident':incident('takeover_unverified',false);break;
      case'runtime_blocked':incident('runtime_unavailable',true);break;
      case'conflictRecovery':a.data.recovery={state:'recovering',precondition:'takeover_unverified',since:now};break;
      case'resolve':
        for(let i=incidents.length-1;i>=0;i--)if(incidents[i]?.code!=='runtime_unavailable')incidents.splice(i,1);
        a.data.hosting=a.data.recovery=undefined;
        if(a.data.launchFailure?.code==='foreground_active')a.data.launchFailure=undefined;
        break;
      case'restart_incomplete':a.data.state='paused';a.data.pause_reason=event;break;
      case'window_closed':a.data.hosting={phase:event};break;
      case'daemon_offline':wait('offline');break;
      case'waiting_native_input':case'waiting_native_interaction':case'context_changing':wait(event);break;
      case'native_context_changed':wait('context_changing',event);break;
      case'waiting_context':wait('waiting_native_input','awaiting_first_prompt');break;
      case'partnerApproval':case'needs_human':case'twoUsers':
        if(event==='partnerApproval'&&!paired)break;
        wait('needs_human','native_approval');
        if(a.data.state!=='paused')a.data.state='needsHuman';
        if(event==='twoUsers')b.data.state='needsHuman';
        break;
      case'approvalClaude':b.data.state='needsHuman';break;
      case'activeApproval':case'inbound_held':case'permissionAdvisory':case'class_mismatch':case'sender_unknown':{
        if(event==='activeApproval'){if(room?.kind==='pair')approved=1;break;}
        const sender={...a.peer,permission:event==='sender_unknown'?'unknown' as const:'prompting' as const};
        const target={...b.peer,permission:'bypass' as const};
        const held=event==='inbound_held';
        input.permission=permissionGuidance(sender,target,held?{...b.endpoint,nativeInbound:{policy:'hold',permission:'bypass',observedAt:now}}:undefined);
        if(event==='sender_unknown')b.data.conditionSince={sender:now,[`sender:${sender.id}`]:now};
        break;
      }
      case'released':approved=0;break;
      case'login':case'peerLogin':case'loginClaude':case'denied':{
        const member=event==='loginClaude'?b.data:a.data;
        logins.set(member.member_id,{rejection:event==='denied'?403:401});
        member.health??={state:'failed',lastProgressAt:now};break;
      }
      case'provider_retry':
        a.data.health={state:'running',lastProgressAt:now,modelRequest:{at:now,state:'retrying',blocking:true,source:'native-log',kind:'http',statusCode:503}};
        a.data.conditionSince={retry:now};break;
      case'waiting_tool':
        (a.data.conditionSince??={}).tool=now;
        a.data.state='busy';a.data.health={state:'waitingTool',lastProgressAt:now,toolWait:{since:now}};break;
      case'geminiAuth':{
        const at=now-300000;
        input.agy={memberId:'3',membershipId:'3',code:'agy_login_required',state:'held',
          providerPause:{kind:'auth_required',attempts:1,configFingerprint:'test',observedAt:at},
          turnFailure:{at,code:'agy_login_required',authNeedsLogin:true,partial:false},
          status_text:{zh:'请运行 agy acp --login 登录。',en:'Run agy acp --login.'}};break;
      }
      case'recover':
        for(const member of [a.data,b.data])if(logins.delete(member.member_id)&&member.health?.state==='failed')member.health=undefined;
        input.agy=undefined;break;

      case'profile_pending':case'pauseProfile':case'profileClaude':{
        const member=event==='profileClaude'?b:a;
        member.tier=undefined;
        member.data.partner_profile={status:'pending',at:now,requested:{model:'目标'},paused_by_room:event==='pauseProfile'};break;
      }
      case'profile_unknown':case'AGY_PROFILE_UNKNOWN':{
        const member=event==='profile_unknown'?a:g;
        member.tier=undefined;
        member.data.partner_profile={status:'unknown',at:now-300000,unknown_at:now,requested:{model:'目标'}};break;
      }
      case'profile_failed':{
        const current=a.data.partner_profile;
        a.data.partner_profile={...current,status:'failed',failed_at:current?.failed_at??now,requested:{model:'目标'},
          failure_text:{zh:'档位设置未生效。',en:'Profile not applied.'}};break;
      }
      case'profile_warning':case'profileGemini':{
        const member=event==='profileGemini'?g.data:a.data;
        member.partner_profile={...member.partner_profile,status:member.partner_profile?.status==='failed'?'failed':'applied',
          requested:{model:'目标'},effective:{model:'实际'},warnings:['当前模型与请求不同。']};break;
      }
      case'queueProfile':(a.data.partner_profile??={}).queued=true;break;
      case'clearProfile':case'idleProfile':a.tier=a.data.partner_profile=undefined;break;
      case'tierNotice':case'tier_notice':
        a.tier??={source:'explicit',requested:{serviceTier:'fast'},status:'applied',at:now};
        observeTier(a.peer,a.tier,null);
        a.data.partner_profile??={status:'applied'};break;
      case'tierSettled':if(a.tier?.tier)a.tier.tier.done=true;break;
      case'claude_context_hold':case'integratedContext':b.data.claude_context_hold=copy;break;
      case'autoModeText':b.data.claude_auto_mode={phase:'pending',at:now};break;
      case'newExpired':case'expired_question_notices':
        expired.push({member_id:'2',since:now,zh:'问题已过期。',en:'Question expired.'});break;
      case'unknown':case'newHooks':
        if(event==='newHooks')issues.length=0;
        issues.push({peerId:'1',code:'hooks_refresh_pending',state:'waiting_idle',since:event==='unknown'?undefined:now});break;
      case'stale':

        issues.push({peerId:'1',code:'hook_identity_delayed',since:now-86400000,message:'Untranslated diagnostic, member 94821'});break;
      case'sameText':issues.push(...[1,2].map(()=>({peerId:'1',code:'codex_identity_conflict'})));break;
      case'identityRetry':case'identityAction':{
        const issue=issues.find(row=>row.peerId==='1'&&row.code==='codex_identity_conflict');
        const retrying=event==='identityRetry';
        const {status,model}=codexDeliveryHoldText('identity_unverified');
        const fact={retrying,human_message:retrying?status:copy.zh,model_message:retrying?model:copy.en};
        if(issue)Object.assign(issue,fact);
        else issues.push({peerId:'1',code:'codex_identity_conflict',since:now,...fact});
        break;
      }
      case'arbitraryText':issues.push({peerId:'1',code:'busy_unanswered',message:'Untranslated diagnostic, member 94821'});break;
      case'ai_recovery':a.data.launchFailure={code:'claude_policy_unverified',at:now,claude:{missing:'identity',recovery:'eligible'}};break;
      case'config_error':input.configuration={zh:'配置文件无法读取。',en:'Configuration unavailable.'};break;
      case'broker_upgrade_pending':input.upgrade??={since:now};break;
      case'agy_plugin_sync_pending':input.agySync??={since:now};break;
      case'history_recovery':case'profile_warnings':case'retirements':case'runtime_duplicates':
        system.push({owner:event==='runtime_duplicates'?'user':'auto',code:event,zh:{
          history_recovery:'历史记录已恢复。',profile_warnings:'档位配置有警告。',retirements:'后台退出尚未核实。',runtime_duplicates:'请核对重复持有的窗口。'
        }[event],en:event});break;
      case'pair_lost':case'lostPairs':
        input.loss={id:'loss',member_id:'1',pair_id:'pair',session_id:session('1'),partner_id:'2',partner_name:'乙',partner_host:'claude',
          partner_session_id:session('2'),at:now,state:'pending',restore_command:'nxbridge restore',reason:'window_exit',restore_state:'gone'};break;
      case'clearGlobal':system.length=0;input.configuration=input.upgrade=input.agySync=undefined;break;
      case'done':if(room)room.paused=false;resetB();resetA();b=make('2',b.data.owner==='nxbridge');a=make('1',a.data.owner==='nxbridge');break;
      case'clearA':resetA();a=make('1',a.data.owner==='nxbridge');break;
      case'clearB':resetB();b=make('2',b.data.owner==='nxbridge');break;
    }
    const paused=!!room?.paused;
    mod.observe(event,paused,b.data.owner==='nxbridge');
    const {issues:modIssues,wire}=mod.read({...b.peer,state:b.data.state,owner:b.data.owner!},paused);
    b.data.mod_reload_restart=mod.restart===undefined?undefined:{
      state:'waiting',since:mod.restart,status_text:{zh:'后台插件正在更新。',en:'Updating background plugin.'}};
    const members=[a.view(room,routes.blocked('1')||addressHeld),b.view(room)];

    if(room?.kind==='room'||!room&&g.window)members.push(g.view(room));
    const startupRoutes:NonNullable<Input['startupRoutes']>[number][]=routes.status();
    if(claim!==undefined)startupRoutes.push({memberId:'3',since:claim,phase:'claiming',status_text:{zh:'正在恢复 Gemini 线路。',en:'Reconnecting Gemini.'}});
    if(completion!==undefined&&completionAvailable())startupRoutes.push({memberId:'1',since:completion,phase:'completion_pending',
      status_text:{zh:'正在确认上轮完成情况。',en:'Checking completion.'}});
    const data={...input,room,loginAttempts:logins,startupRoutes,members,integrationIssues:issues.concat(modIssues),
      inboundHeld:new Map([['2',approved]])};
    const result=projectStatus(data);
    return{...result,data,wire,paired,held:room?.kind==='pair'?approved:-1};
  }
  return advance;
}
