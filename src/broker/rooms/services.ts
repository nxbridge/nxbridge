import type {Store} from '../../storage/store.js';
import type {RoomOutboundActiveCopy,RoomOutboundActiveDelivery,RoomPendingActivity} from '../../storage/rooms.js';
import type {Actor,BridgeConfig,Endpoint,Peer} from '../../types.js';
import type {Adapters} from '../coordinator.js';
import type {RoomMemberView,RoomMessage} from '../../shared/room-model.js';
import {IMAGE_LIMITS,type ImageRenderInput,type ImageWireFormat} from '../../media/contracts.js';
import type {RuntimeNotice} from '../health/contracts.js';
import type {AgyMemberScope,AgyOpenResult,AgyRecoveryBlock,AgyRoute} from '../../hosts/agy/contracts.js';
import {pruneStaleAgyHookBundles,resolveHookNode} from '../../hosts/agy/hook-bundle.js';
import {AgyRoomCustody} from './agy-custody.js';
import {agyMcpServer} from '../../integration/mcp/agy-session.js';
import {roomImagesLine,roomImagesRevokedLine} from '../../integration/room-copy.js';
import {agyPluginRevision} from '../../hosts/agy/plugin.js';
import {CLI_PATH} from '../../shared/package-location.js';
import {runtimeFor} from '../../hosts/managed-runtimes.js';
import {hostVersion} from '../../hosts/host-version.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';
import {RoomImages} from './images.js';
import {probeReceiver} from './image-probes.js';
import {codexImageEvidence,observedClaudeImageEvidence,agyImageEvidence} from './image-evidence.js';
import {AgyRoomRuntime,type AgyRoomPorts,type AgyUserOrigin} from './agy-runtime.js';
import {renderAgyMidturn} from './agy-midturn.js';
import {AgyForegroundDelivery} from './agy-foreground-delivery.js';
import {RoomRuntime,type RoomRuntimePorts} from './runtime.js';
import {NativeRoomUser} from './native-user.js';
import {RoomInstructions,type MemberRulesComposer} from './instructions.js';
import {currentMemberEndpoint,observedMemberFacts} from './member-facts.js';
import {RoomReplyDuties} from './reply-duties.js';
import {receivedRoomMessage,roomPresentation} from './presentation.js';
import {liveRoomPayload,recordTipOmission} from './completion-tip.js';
import {agyTaskContext} from './agy-context.js';
import {resolveVisibleRoomMessageId} from './message-ids.js';
import type {RoomContext} from './coordinator.js';
import type {CodexFunctionOutput} from '../../hosts/host-contract.js';
import type {RoomInjectionOutput} from '../../hosts/codex/codex-direct.js';
import {codexPickupInjection} from '../../hosts/codex/codex-native-rpc.js';
import type {TurnHealth} from '../health/turn-health.js';
import {neutralRuleCapability} from '../../shared/member-rule-capability.js';
import {AGY_PROMPT_BATCH_CUTOFF_KEY} from '../../storage/settings.js';
import type {AgyTurnFailure} from './agy-provider-state.js';
import type {ProviderPauses} from '../health/provider-pause.js';
import {readAgyUsage} from '../../hosts/agy/launch.js';

export interface RoomServicePorts extends Omit<RoomRuntimePorts,'renderCodex'>,Pick<AgyRoomPorts,'syncTip'|'usage'|'compacted'|'historyMissing'> {
  ownedBroker?:boolean;
  profileSource?(peer:Peer):AgyTurnFailure['profileSource'];
  modelObserved?(peer:Peer,model:string|undefined):void;
  agyProfileResumed?(peer:Peer,open:Pick<AgyOpenResult,'route'|'transcriptRoot'>):void;
  modelSelectionProtected?(peer:Peer):boolean;
  profilePending?(peer:Peer):boolean;
  wakeWork(work:readonly RoomPendingActivity[]):readonly RoomPendingActivity[];
  prepareProfile?(peer:Peer):Promise<void>;
  authorizeOrigin(message:RoomMessage,actor:Actor):AgyUserOrigin|undefined;
  userRequest(origin:AgyUserOrigin,id:string):void;
  userRequestEnded(origin:AgyUserOrigin,id:string,roomId:string,withdrawn?:{kind:'permission'|'form';sessionChanged:boolean},feedback?:string):void;
  deliveryHeld(message:RoomMessage,delivery:import('../../shared/room-model.js').RoomDelivery,code:string,recoveryPossible?:true,failure?:AgyTurnFailure):void;
  recoveryBlocked?(senderId:string,route:AgyRoute,code:AgyRecoveryBlock,retryId?:string):void;
  notices?(peer:Peer,endpoint:Endpoint,draining?:true):readonly RuntimeNotice[];
  prepareWorkNotice?(peer:Peer,maxBytes:number):RuntimeNotice|undefined;
  wakeNotice?(peer:Peer,maxBytes:number,admit:boolean):RuntimeNotice|undefined;
  pauses?:ProviderPauses;
  pauseChanged?():void;
  memberViews?(roomId:string):readonly RoomMemberView[];
  replyOwed?(waitingMemberId:string,id:string,message:string,completionTurn?:string,subjectId?:string):void;
  recoveryFacts?(route:AgyRoute):string|undefined;
}


export class RoomServices {
  private readonly exposeImages:NonNullable<RoomRuntimePorts['exposeImages']>;
  readonly images:RoomImages;
  readonly runtime:RoomRuntime;
  readonly agy:AgyRoomRuntime;
  readonly agyForeground:AgyForegroundDelivery;
  readonly nativeUser:NativeRoomUser;
  readonly instructions:RoomInstructions;
  readonly replyDuties:RoomReplyDuties;
  private readonly agyOpen=new Map<string,AgyOpenResult>();
  private readonly agyDeliveredFacts=new Map<string,string>();
  private readonly agyPendingFacts=new Map<string,string>();

  private agyFactsKey(route:AgyRoute):string{
    return [route.roomId,route.membershipId,route.generation,route.sessionId].join(':');
  }

  prune(sessions:ReadonlyMap<string,string|null>,endpoints:readonly Endpoint[]):void{
    this.runtime.prune(sessions);
    this.agyForeground.prune(endpoints);
    this.instructions.prune(sessions,endpoints);
    const retained=new Set<string>();
    for(const [id,{route}] of this.agyOpen){
      const usage=this.agy.routeUsage(route);
      if(!usage){this.agyOpen.delete(id);continue;}
      const key=this.agyFactsKey(route);
      retained.add(key);
      if(usage==='live')this.agyPendingFacts.delete(key);
    }
    for(const map of [this.agyDeliveredFacts,this.agyPendingFacts])
      for(const key of map.keys())if(!retained.has(key))map.delete(key);
  }

  constructor(private store:Store,config:BridgeConfig,private adapters:Adapters,home:string,ports:RoomServicePorts,rules?:MemberRulesComposer){
    this.nativeUser=new NativeRoomUser(store,ports.userRequest,ports.userRequestEnded);
    this.instructions=new RoomInstructions(store,rules,peer=>observedMemberFacts(store,peer,(p,e)=>this.agyProfile(p,e)).model_family,home);
    this.replyDuties=new RoomReplyDuties(store,(...args)=>ports.replyOwed?.(...args));
    this.images=new RoomImages(home,store,{receiverEvidence:async(peer,endpoint,format)=>{
      if(!endpoint)return;
      if(peer.host==='claude'){
        const observed=observedClaudeImageEvidence(peer,endpoint,format);
        if(config.claudeCommand?.length)return observed;
        return probeReceiver(home,observed,endpoint,undefined,process.env,config.claudeBinary);
      }
      if(peer.host==='agy'){
        const opened=this.agyOpen.get(peer.id),profile=this.agyProfile(peer,endpoint);
        if(!opened||!profile?.model)return;
        return agyImageEvidence(peer,endpoint,format,{sessionId:opened.route.sessionId,runtimeId:opened.route.generation,
          model:profile.model,inputModalities:profile.inputModalities,imageCapability:opened.capabilities.images,configuredBaseUrl:opened.configuredBaseUrl},true);
      }
      const state=await adapters.codex.imageState(peer,endpoint),native=runtimeFor(home,{peerId:peer.id,endpoint:endpoint.address})?.value;
      const evidence=await codexImageEvidence(peer,endpoint,format,{...state,configHome:native?.configHome??endpoint.configHome??config.codexHome,cliVersion:hostVersion(native?.version??'')},true);
      return probeReceiver(home,evidence,endpoint,{state,native});
    }});
    if(store.setting<number>(AGY_PROMPT_BATCH_CUTOFF_KEY)===undefined)store.setSetting(AGY_PROMPT_BATCH_CUTOFF_KEY,Date.now());
    this.exposeImages=(peer,endpoint,turnId,scopes)=>{
      this.images.exposed(peer,endpoint,turnId,scopes);
      if(peer.host==='codex')ports.exposeImages?.(peer,endpoint,turnId,scopes);
    };
    this.runtime=new RoomRuntime(store,adapters.claude,{...ports,
      rulesAdopted:peer=>this.instructions.adopted(peer),
      agyActivePromptIds:peerId=>this.agy.activePromptIds(peerId),
      agyAcpPickup:(...args)=>this.agy.pickup(...args),
      agyTranscript:(peer,membershipId)=>this.agy.transcriptSource(peer,membershipId),
      exposeImages:this.exposeImages,
      renderCodex:(...args)=>this.renderCodex(...args)});
    this.agyForeground=new AgyForegroundDelivery(store,this.instructions,this.runtime,ports,this.replyDuties);
    const custody=ports.ownedBroker?new AgyRoomCustody(store):undefined;
    pruneStaleAgyHookBundles(home,custody?.launchIds());
    this.agy=new AgyRoomRuntime(store,config,adapters.agy,{
      home,custody,historyMissing:ports.historyMissing,
      wakeAdmission:ports.wakeAdmission,
      syncTip:ports.syncTip,usage:ports.usage,compacted:ports.compacted,
      wakeWork:ports.wakeWork,wake:ports.wake,
      prepareWorkNotice:ports.prepareWorkNotice,workNoticeOutcome:ports.noticeOutcome,wakeNotice:ports.wakeNotice,
      pauses:ports.pauses,pauseChanged:ports.pauseChanged,quotaUsage:(peer,image)=>readAgyUsage(config,home,peer.cwd,image),
      prepareProfile:ports.prepareProfile,
      profileSource:ports.profileSource,
      modelObserved:ports.modelObserved,modelSelectionProtected:ports.modelSelectionProtected,
      profilePending:ports.profilePending,
      authorizeOrigin:ports.authorizeOrigin,deliveryHeld:ports.deliveryHeld,recoveryBlocked:ports.recoveryBlocked,nativeUser:this.nativeUser,
      mcpServers:(scope:AgyMemberScope,token:string)=>[agyMcpServer(CLI_PATH,home,scope,token,process.execPath,true)],
      pluginRevision:()=>agyPluginRevision(process.env),
      hookConfig:()=>({entry:CLI_PATH,home,node:resolveHookNode(home)}),
      renderMidturn:(open,originals,batchId)=>renderAgyMidturn(store,ports.body,open.route.roomId,originals,batchId),
      registered:(open,peer)=>{
        const current=this.registerAgy(open,peer);
        ports.agyProfileResumed?.(current,open);
        ports.modelObserved?.(current,current.model??undefined);
      },
      rulesSubmitting:(route,rules)=>this.instructions.submitAgy(route,rules),
      rulesSettled:(route,rules,observed)=>this.instructions.settleAgy(route,rules,observed),
      completed:(route,turnId,work)=>{
        const key=this.agyFactsKey(route),pending=this.agyPendingFacts.get(key);
        this.agyPendingFacts.delete(key);
        if(pending)this.agyDeliveredFacts.set(key,pending);
        if(turnId)this.replyDuties.ended(store.peer(route.memberId),turnId,work);
      },
      midturnObserved:(route,turnId,ids)=>this.replyDuties.observed(store.peer(route.memberId),turnId,ids),
      imageRejected:(route,scopes,rejection)=>{
        const peer=store.peer(route.memberId);
        for(const scope of scopes)this.images.recordNativeRejection(peer,scope,rejection);
      },
      render:async(open,originals,contextRecovery,batchId,review)=>{
        const factsRouteKey=this.agyFactsKey(open.route);
        this.agyPendingFacts.delete(factsRouteKey);
        const peer=store.peer(open.route.memberId),endpoint=store.endpoint(peer.id);
        if(!endpoint)throw new BridgeError('room_route_changed','AGY 会话线路已变化。');
        const prepared=this.instructions.prepareAgy(open.route,contextRecovery),recovery=contextRecovery&&ports.recoveryFacts?.(open.route);
        if(contextRecovery&&(!recovery||!prepared))throw new BridgeError('agy_context_recovery_unavailable','暂时无法准备 AGY 的恢复上下文。');
        const prefix=[prepared?.text,recovery,review].filter(Boolean).join('\n\n');
        const textLimit=IMAGE_LIMITS.textBytes-(prefix?Buffer.byteLength(prefix):0);

        if(review&&!originals.length){
          if(textLimit<0)throw new BridgeError('agy_prompt_limit','继续提示和房间规则超过原生提示的文本上限。');
          return{content:[{type:'text' as const,text:prefix}],count:0,selected:[],rules:prepared?.adoption,contextRecovery};
        }
        const rawFacts=ports.memberViews?.(open.route.roomId).map(({member_id,model,model_family,user_window})=>
          ({member_id,model,model_family,user_window}));
        const factsSnapshot=rawFacts?.length?JSON.stringify(rawFacts):undefined;
        const needFacts=!!factsSnapshot&&(contextRecovery===true||this.agyDeliveredFacts.get(factsRouteKey)!==factsSnapshot);

        const packet=(messages:unknown[],facts=needFacts?rawFacts:undefined,context?:ReturnType<typeof agyTaskContext>)=>JSON.stringify({room_id:open.route.roomId,
          ...(batchId?{prompt_batch:batchId}:{}),
          ...(context?.operator&&!context.observed.some(message=>message.intent==='operator')?{latest_observed_op:context.operator}:{}),
          ...(context?.observed.length?{current_context:{newer_than:context.newerThan,purpose:'already observed; apply newer state, do not repeat completed work',messages:context.observed}}:{}),
          ...(context?.line?{newer_pending:context.line}:{}),messages,
          ...(facts?.length?{member_facts:facts}:{})});
        const presentation=roomPresentation(store,open.route.roomId);
        const pack=(items:readonly import('./agy-runtime.js').AgyRoomOriginal[])=>{
          let facts=needFacts?rawFacts:undefined;
          const packedRows:ReturnType<typeof receivedRoomMessage>[]=[],selected:import('./agy-runtime.js').AgyRoomOriginal[]=[];
          for(const original of items){
            const row=receivedRoomMessage(store,original.message,original.delivery,ports.body(original.message),{shortMessageId:true,shortRefs:true,presentation});
            let bytes=Buffer.byteLength(packet([...packedRows,row],facts));
            if(!selected.length&&facts?.length&&bytes>textLimit){
              facts=[];
              bytes=Buffer.byteLength(packet([row],facts));
            }
            if(bytes>textLimit){
              if(!selected.length)throw new BridgeError('agy_prompt_limit','这条原文加上房间规则后超过原生提示的文本上限。');
              break;
            }
            selected.push(original);packedRows.push(row);
          }
          return{facts,rows:packedRows,selected};
        };
        let packed=pack(originals);

        if(packed.selected.length<originals.length&&originals.slice(packed.selected.length).some(original=>original.message.intent==='operator')){
          const operators=originals.filter(original=>original.message.intent==='operator');
          if(operators.length)packed=pack(operators);
        }
        let {facts}=packed;
        const {rows:packedRows,selected}=packed;
        const context=agyTaskContext(store,open.route,selected);

        while(context.observed.length&&Buffer.byteLength(packet(packedRows,facts,context))>textLimit)context.observed.shift();
        if(Buffer.byteLength(packet(packedRows,facts,context))>textLimit&&facts?.length)facts=[];
        if(Buffer.byteLength(packet(packedRows,facts,context))>textLimit)context.line=undefined;
        if(Buffer.byteLength(packet(packedRows,facts,context))>textLimit)context.operator=undefined;
        const messages=selected.map(original=>original.message);
        const text=packet(packedRows,facts,context);
        const {payload:textWithExtras,tipOmission}=liveRoomPayload(store,selected,packedRows,rows=>rows===packedRows?text:packet(rows,facts,context),textLimit);
        const prepend=(wire:unknown)=>prefix?[{type:'text' as const,text:prefix},...wire as import('../../hosts/agy/contracts.js').AgyPromptContent[]]:wire;
        const rendered=await this.images.render(peer,endpoint,'agy-acp',{text,textWithExtras},this.assets(peer,messages),wire=>({
          jsonrpc:'2.0',id:Number.MAX_SAFE_INTEGER,method:'session/prompt',params:{sessionId:open.route.sessionId,prompt:prepend(wire)},
        }));
        if(facts?.length&&factsSnapshot)this.agyPendingFacts.set(factsRouteKey,factsSnapshot);
        else this.agyPendingFacts.delete(factsRouteKey);
        return{content:prepend(rendered.wire) as import('../../hosts/agy/contracts.js').AgyPromptContent[],count:selected.length,selected,
          imageScope:rendered.scopeRevision,imageCurrent:rendered.imageCurrent,tipOmission:tipOmission??rendered.extrasOmitted,
          ...(prepared?.adoption?{rules:prepared.adoption}:{}),contextRecovery};
      },
    });
    adapters.agy.bindRoomEvents(this.agy.events);
  }

  private registerAgy(open:AgyOpenResult,peer:Peer):Peer{
    const native=this.adapters.agy.ownedProcess(open.route);

    if(this.store.activeEndpoints(peer.id).some(endpoint=>endpoint.epoch!==open.route.generation)||this.store.bindings.current(peer.id))
      throw new BridgeError('agy_previous_unresolved','Gemini 已登记另一持有者，本次打开结果未采用。');
    this.store.saveEndpoint({peerId:peer.id,mode:'agy-acp',address:'agy:'+open.route.generation,epoch:open.route.generation,
      runtimeId:open.route.generation,pid:native?.pid??null,procStart:native?.startedAt??null,seenAt:Date.now(),active:true,roomCapability:1,
      ...neutralRuleCapability(this.instructions.revision)});
    this.store.afterCommit('agy_room_open',()=>{
      this.agyOpen.set(peer.id,open);
      const currentKey=this.agyFactsKey(open.route),prefix=open.route.roomId+':'+open.route.membershipId+':';
      for(const map of [this.agyDeliveredFacts,this.agyPendingFacts])
        for(const key of map.keys())if(key.startsWith(prefix)&&key!==currentKey)map.delete(key);
    });
    const profile=this.adapters.agy.modelProfile(peer);
    return this.store.updatePeer(peer.id,{model:profile.model,effort:profile.effort});
  }

  private agyRoute(peer:Peer,endpoint:Endpoint){
    const opened=this.agyOpen.get(peer.id),cooperation=this.store.cooperationFor(peer.id);
    if(!opened||opened.route.sessionId!==peer.sessionId||opened.route.generation!==endpoint.runtimeId||
      opened.route.roomId!==cooperation?.id||opened.route.membershipId!==cooperation?.membershipId)return;
    return opened.route;
  }

  agyRuleCarrier(peer:Peer,endpoint:Endpoint):boolean{
    if(endpoint.mode==='agy-foreground')return !!endpoint.bindingEpoch&&endpoint.nativeSession?.interactive===true;
    const route=this.agyRoute(peer,endpoint);
    if(!route)return false;
    try{
      const native=this.adapters.agy.ownedProcess(route);
      return !!native&&native.pid===endpoint.pid&&native.startedAt===endpoint.procStart;
    }catch(error){if(error instanceof BridgeError&&error.code==='agy_stale_route')return false;throw error;}
  }

  agyProfile(peer:Peer,endpoint:Endpoint){
    if(!this.agyRoute(peer,endpoint))return;
    return this.adapters.agy.roomProfile(peer,endpoint);
  }

  outboundActiveDelivery(roomId:string,member:RoomMemberView|undefined):RoomOutboundActiveDelivery|undefined{
    if(!member?.enabled||member.host!=='agy')return;
    const peer=this.store.peer(member.member_id),endpoint=currentMemberEndpoint(this.store,peer);
    if(endpoint?.mode!=='agy-acp')return;
    const active=this.agy.activeDelivery(peer.id);
    if(!active||active.roomId!==roomId||active.membershipId!==member.membership_id||active.sessionId!==peer.sessionId||
      active.generation!==endpoint.runtimeId||active.generation!==endpoint.epoch)return;
    const copies:RoomOutboundActiveCopy[]=[];
    for(const [kind,batch] of [
      ['initial_offer',active.initialClaims],['midturn_offer',active.midturnOffered],['midturn_observed',active.midturnObserved],
    ] as const){
      for(const {messageId,topicId,attempts,epoch} of batch)
        if(epoch===active.generation)copies.push({messageId,topicId,attempts,epoch,kind});
    }
    if(copies.length)return{membershipId:active.membershipId,copies};
  }

  context(peer:Peer):RoomContext{
    const cooperation=this.store.cooperationFor(peer.id),room=cooperation&&this.store.rooms.room(cooperation.id),
      member=cooperation&&this.store.rooms.membership(cooperation.id,peer.id);
    if(!room||!member)throw new BridgeError('room_membership_changed','当前成员不再属于此房间或配对。');
    return{room,member,peer};
  }

  private assets(peer:Peer,messages:readonly RoomMessage[]){
    const refs=[...new Set(messages.flatMap(message=>message.attachments.map(attachment=>attachment.ref)))];
    return refs.length?this.images.assetsForMember(this.context(peer),refs):[];
  }

  async renderCodex(peer:Peer,endpoint:Endpoint,text:string,messages:readonly RoomMessage[],textWithoutTips?:string):Promise<Omit<RoomInjectionOutput,'noticeIds'>>{
    const assets=this.assets(peer,messages);
    if(!assets.length)return{wire:text};
    try{
      const content=textWithoutTips===undefined?text:{text:textWithoutTips,textWithExtras:text};
      const rendered=await this.images.render(peer,endpoint,'codex-function',content,assets,wire=>({
        jsonrpc:'2.0',id:Number.MAX_SAFE_INTEGER,method:'thread/inject_items',
        params:codexPickupInjection(peer,endpoint,'nxbridge-room-'+'0'.repeat(36),wire as CodexFunctionOutput),
      }));
      const {imageCurrent:current,extrasOmitted}=rendered;
      return{wire:rendered.wire as CodexFunctionOutput,imageScope:rendered.scopeRevision,

        ...(extrasOmitted?{onInjected:(replaced:boolean)=>{if(!replaced)recordTipOmission(this.store,extrasOmitted);}}:{}),
        referencesIfRevoked:current?()=>current()?undefined:[
          {type:'input_text',text},{type:'input_text',text:roomImagesRevokedLine(assets.map(asset=>asset.id))},
        ]:undefined};
    }catch(error){
      if(!(error instanceof BridgeError)||!['image_text_limit','image_render_limit'].includes(error.code))throw error;

      return{wire:[{type:'input_text',text},{type:'input_text',text:roomImagesLine(assets.map(asset=>asset.id))}]};
    }
  }

  async result(actor:Actor,value:unknown,format:ImageWireFormat,selectedRefs?:readonly string[],context?:{connected?:()=>boolean;connection?:object}){
    if(!value||typeof value!=='object')return value;
    const peer=this.store.resolve(actor);if(!peer)return value;
    const result=value as {status?:string;messages?:{message_id?:string;id?:string;tip?:string}[]};
    const room=this.store.cooperationFor(peer.id);
    const messages=(result.messages??[]).flatMap(row=>{
      const ref=row.message_id??row.id??'';
      if(room?.kind==='room'){
        const resolved=resolveVisibleRoomMessageId(this.store,room.id,room.membershipId,ref);
        return resolved.status==='ok'?[resolved.message]:[];
      }
      const message=this.store.rooms.message(ref);
      return message?[message]:[];
    });
    if(!messages.some(message=>message.attachments.length)&&!selectedRefs?.length)return value;

    const refs=[...new Set(messages.flatMap(message=>message.attachments.map(attachment=>attachment.ref)))];
    if(selectedRefs?.some(ref=>!refs.includes(ref)))throw new BridgeError('image_ref_unavailable','图片引用不属于本次已授权的原信件。');
    const references=()=>({...value,image_delivery:{status:'reference_only',image_refs:selectedRefs??refs}});
    if(peer.host!=='agy'&&!actor.turnId)return references();
    const assets=(selectedRefs??refs).flatMap(ref=>{const asset=this.store.media.get(ref);return asset?[asset]:[];});
    try{

      const envelope:ImageRenderInput['envelope']=format==='claude-mod'?wire=>({
        value:{result:wire},context:{sessionId:actor.sessionId,binding:actor.binding},turnFloor:Number.MAX_SAFE_INTEGER,
      }):undefined;
      const live=JSON.stringify(value);
      const content=room?.kind==='room'&&result.status==='received'&&result.messages?.some(row=>row.tip)?
        {text:JSON.stringify({...value,messages:result.messages.map(({tip:_,...row})=>row)}),textWithExtras:live}:live;
      const endpoint=this.store.endpoint(peer.id),rendered=await this.images.render(peer,endpoint,format,content,assets,envelope,context?.connection);
      if(context?.connected?.()===false)return references();
      if(rendered.imageCurrent&&!rendered.imageCurrent())return references();
      if(rendered.scopeRevision&&endpoint){
        const agy=peer.host==='agy'?this.agyOpen.get(peer.id):undefined;
        if(agy)this.agy.exposeImage(agy.route,rendered.scopeRevision);
        else if(actor.turnId)this.exposeImages(peer,endpoint,actor.turnId,[rendered.scopeRevision]);
      }
      recordTipOmission(this.store,rendered.extrasOmitted);
      return format==='claude-mod'?{result:rendered.wire}:{mcp_content:rendered.wire};
    }catch(error){

      const code=error instanceof BridgeError?error.code:'image_render_failed';
      this.store.event('room.image.result.failed',{peerId:peer.id,code,error:redactDiagnosticText(describeError(error))});
      return{...value,image_delivery:{status:'reference_only',image_refs:selectedRefs??refs,error:code}};
    }
  }

  rejectImage(peer:Peer,endpoint:Endpoint,health:TurnHealth|undefined):void{
    if(health?.state==='failed'&&health.imageRejection)this.images.rejectExposed(peer,endpoint,health.turnId,health.imageRejection);
  }

  poll(pending?:ReadonlySet<string>):void{this.runtime.poll({pending});this.agy.poll();}
  drain(paused:boolean):void{this.images.probes.drain(paused);this.runtime.drain(paused);this.agy.drain(paused);}
  handoffReady(waiting?:Set<string>):boolean{

    if(this.agy.handoffReady(waiting))return true;
    waiting?.add('agy');return false;
  }
  sealForHandoff():Promise<void>|void{
    this.runtime.detachForHandoff();this.images.probes.stop();this.nativeUser.close();
    if(!this.agy.holdersDetached)return this.agy.stop(false);
  }
  async stop(releaseOwned:boolean):Promise<void>{this.images.probes.stop();this.nativeUser.close();await this.agy.stop(releaseOwned);await this.runtime.stop();}
  status(peer:Peer){
    const room=this.store.cooperationFor(peer.id);
    return{images:this.images.status(peer),native_requests:this.nativeUser.status(peer.id),
      ...(room?{agy:this.agy.status(room.id,peer)}:{})};
  }
  remember(message:RoomMessage,actor:Actor):void{this.agy.rememberOrigin(message,actor);}
}
