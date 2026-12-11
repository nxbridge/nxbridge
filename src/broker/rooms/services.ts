import type {Store} from '../../storage/store.js';
import type {RoomOutboundActiveCopy,RoomOutboundActiveDelivery,RoomPendingActivity} from '../../storage/rooms.js';
import type {Actor,BridgeConfig,Endpoint,Peer} from '../../types.js';
import type {Adapters} from '../coordinator.js';
import type {RoomMemberView,RoomMessage} from '../../shared/room-model.js';
import type {ImageWireFormat} from '../../media/contracts.js';
import {IMAGE_LIMITS} from '../../media/contracts.js';
import type {RuntimeNotice} from '../health/contracts.js';
import type {AgyMemberScope,AgyOpenResult,AgyRecoveryBlock,AgyRoute} from '../../hosts/agy/contracts.js';
import {pruneStaleAgyHookBundles,resolveHookNode} from '../../hosts/agy/hook-bundle.js';
import {agyMcpServer} from '../../integration/mcp/agy-session.js';
import {CLI_PATH} from '../../shared/package-location.js';
import {runtimeFor} from '../../hosts/managed-runtimes.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';
import {RoomImages} from './images.js';
import {codexImageEvidence,observedClaudeImageEvidence,agyImageEvidence} from './image-evidence.js';
import {AgyRoomRuntime,type AgyUserOrigin} from './agy-runtime.js';
import {RoomRuntime,type RoomRuntimePorts} from './runtime.js';
import {NativeRoomUser} from './native-user.js';
import {RoomInstructions,type MemberRulesComposer} from './instructions.js';
import {currentMemberEndpoint,observedMemberFacts} from './member-facts.js';
import {RoomReplyDuties} from './reply-duties.js';
import {receivedRoomMessage} from './presentation.js';
import {agyTaskContext} from './agy-context.js';
import {resolveRoomMessageId} from './message-ids.js';
import type {RoomContext} from './coordinator.js';
import type {CodexFunctionOutput} from '../../hosts/host-contract.js';
import type {RoomInjectionOutput} from '../../hosts/codex/codex-direct.js';
import type {TurnHealth} from '../health/turn-health.js';
import {neutralRuleCapability} from '../../shared/member-rule-capability.js';
import {AGY_PROMPT_BATCH_CUTOFF_KEY} from '../../storage/settings.js';
import type {AgyTurnFailure} from './agy-provider-state.js';
import type {ProviderPauses} from '../health/provider-pause.js';
import {readAgyUsage} from '../../hosts/agy/launch.js';

export interface RoomServicePorts extends Omit<RoomRuntimePorts,'renderCodex'> {
  profileSource?(peer:Peer):AgyTurnFailure['profileSource'];
  modelObserved?(peer:Peer,model:string|undefined):void;
  modelSelectionProtected?(peer:Peer):boolean;
  profilePending?(peer:Peer):boolean;
  wakeWork(work:readonly RoomPendingActivity[]):readonly RoomPendingActivity[];
  prepareProfile?(peer:Peer):Promise<boolean>;
  profileHeld?(peer:Peer):boolean;
  authorizeOrigin(message:RoomMessage,actor:Actor):AgyUserOrigin|undefined;
  userRequest(origin:AgyUserOrigin,id:string):void;
  userRequestEnded(origin:AgyUserOrigin,id:string,roomId:string):void;
  deliveryHeld(message:RoomMessage,delivery:import('../../shared/room-model.js').RoomDelivery,code:string,recoveryPossible?:true,failure?:AgyTurnFailure):void;
  recoveryBlocked?(senderId:string,route:AgyRoute,code:AgyRecoveryBlock):void;
  notices?(peer:Peer,endpoint:Endpoint,draining?:true):readonly RuntimeNotice[];
  prepareWorkNotice?(peer:Peer,maxBytes:number):RuntimeNotice|undefined;
  wakeNotice?(peer:Peer,maxBytes:number,admit:boolean):RuntimeNotice|undefined;
  pauses?:ProviderPauses;
  pauseChanged?():void;
  memberViews?(roomId:string):readonly RoomMemberView[];
  replyOwed?(waitingMemberId:string,id:string,message:string):void;
  recoveryFacts?(route:AgyRoute):string|undefined;
}


export class RoomServices {
  readonly images:RoomImages;
  readonly runtime:RoomRuntime;
  readonly agy:AgyRoomRuntime;
  readonly nativeUser:NativeRoomUser;
  readonly instructions:RoomInstructions;
  readonly replyDuties:RoomReplyDuties;
  private readonly agyOpen=new Map<string,AgyOpenResult>();
  private readonly agyDeliveredFacts=new Map<string,string>();
  private readonly agyPendingFacts=new Map<string,string>();

  private agyFactsKey(route:AgyRoute):string{
    return [route.roomId,route.membershipId,route.generation,route.sessionId].join(':');
  }

  constructor(private store:Store,config:BridgeConfig,private adapters:Adapters,home:string,ports:RoomServicePorts,rules?:MemberRulesComposer){
    this.nativeUser=new NativeRoomUser(store,ports.userRequest,ports.userRequestEnded);
    this.instructions=new RoomInstructions(store,rules,peer=>observedMemberFacts(store,peer,(p,e)=>this.agyProfile(p,e)).model_family,home);
    this.replyDuties=new RoomReplyDuties(store,(memberId,id,message)=>ports.replyOwed?.(memberId,id,message));
    this.images=new RoomImages(home,store,{receiverEvidence:async(peer,endpoint,format)=>{
      if(!endpoint)return;
      if(peer.host==='claude')return observedClaudeImageEvidence(peer,endpoint,format);
      if(peer.host==='agy'){
        const opened=this.agyOpen.get(peer.id),profile=this.agyProfile(peer,endpoint);
        if(!opened||!profile?.model)return;
        return agyImageEvidence(peer,endpoint,format,{sessionId:opened.route.sessionId,runtimeId:opened.route.generation,
          model:profile.model,imageCapability:opened.capabilities.images,configuredBaseUrl:opened.configuredBaseUrl},true);
      }
      const state=await adapters.codex.imageState(peer,endpoint),native=runtimeFor(home,{peerId:peer.id,endpoint:endpoint.address})?.value;
      return codexImageEvidence(peer,endpoint,format,{...state,cliVersion:/\b(0\.\d+\.\d+)\b/.exec(native?.version??'')?.[1]},true);
    }});
    if(store.setting<number>(AGY_PROMPT_BATCH_CUTOFF_KEY)===undefined)store.setSetting(AGY_PROMPT_BATCH_CUTOFF_KEY,Date.now());
    this.runtime=new RoomRuntime(store,adapters.claude,{...ports,
      automaticAllowed:async(peer,endpoint)=>!await this.imageWakePaused(peer,endpoint),
      rulesAdopted:peer=>this.instructions.adopted(peer),
      agyActivePromptIds:peerId=>this.agy.activePromptIds(peerId),
      agyTranscript:(peer,membershipId)=>this.agy.transcriptSource(peer,membershipId),
      exposeImages:(peer,endpoint,turnId,scopes)=>{
        this.images.exposed(peer,endpoint,turnId,scopes);
        ports.exposeImages?.(peer,endpoint,turnId,scopes);
      },
      renderCodex:(peer,endpoint,text,messages)=>this.renderCodex(peer,endpoint,text,messages)});
    pruneStaleAgyHookBundles(home);
    this.agy=new AgyRoomRuntime(store,config,adapters.agy,{
      wakeWork:ports.wakeWork,wake:ports.wake,
      prepareWorkNotice:ports.prepareWorkNotice,workNoticeOutcome:ports.noticeOutcome,wakeNotice:ports.wakeNotice,
      pauses:ports.pauses,pauseChanged:ports.pauseChanged,quotaUsage:peer=>readAgyUsage(config,home,peer.cwd),
      prepareProfile:ports.prepareProfile,profileHeld:ports.profileHeld,
      profileSource:ports.profileSource,
      modelObserved:ports.modelObserved,modelSelectionProtected:ports.modelSelectionProtected,
      profilePending:ports.profilePending,
      authorizeOrigin:ports.authorizeOrigin,deliveryHeld:ports.deliveryHeld,recoveryBlocked:ports.recoveryBlocked,nativeUser:this.nativeUser,
      mcpServers:(scope:AgyMemberScope,token:string)=>[agyMcpServer(CLI_PATH,home,scope,token)],
      hookConfig:()=>({entry:CLI_PATH,home,node:resolveHookNode(home)}),
      renderMidturn:(open,originals,batchId)=>{
        const MIDTURN_LIMIT=65536;

        const packet=(messages:unknown[])=>JSON.stringify({
          midturn_batch:batchId,
          room_id:open.route.roomId,
          midturn:true,
          authority:'member_messages_only_no_tool_approval',
          messages,
        });
        const packPrefix=(items:readonly import('./agy-runtime.js').AgyRoomOriginal[])=>{
          const rows:ReturnType<typeof receivedRoomMessage>[]=[];
          const selected:import('./agy-runtime.js').AgyRoomOriginal[]=[];
          const shortIds:string[]=[];
          for(const original of items){

            if(original.message.attachments.length)break;
            const row=receivedRoomMessage(store,original.message,original.delivery,ports.body(original.message),{shortMessageId:true,shortRefs:true});
            const bytes=Buffer.byteLength(packet([...rows,row]));
            if(bytes>MIDTURN_LIMIT)break;
            rows.push(row);
            selected.push(original);
            shortIds.push(row.message_id);
          }
          return{rows,selected,shortIds};
        };
        let packed=packPrefix(originals);

        const headIsOperator=originals[0]?.message.intent==='operator';
        const picked=new Set(packed.selected.map(o=>o.message.id));
        if(!headIsOperator&&originals.some(o=>o.message.intent==='operator'&&!picked.has(o.message.id))){
          const ops=packPrefix(originals.filter(o=>o.message.intent==='operator'));
          if(ops.rows.length)packed=ops;
        }
        if(!packed.rows.length)return;
        return{text:packet(packed.rows),count:packed.rows.length,selected:packed.selected,shortIds:packed.shortIds};
      },
      registered:(open,peer)=>this.registerAgy(open,peer),
      rulesSubmitting:(route,rules)=>rules?this.instructions.submitAgy(route,rules):this.instructions.agyReadyWithoutRules(route),
      rulesSettled:(route,rules,observed)=>this.instructions.settleAgy(route,rules,observed),
      completed:route=>{
        const key=this.agyFactsKey(route),pending=this.agyPendingFacts.get(key);
        this.agyPendingFacts.delete(key);
        if(pending)this.agyDeliveredFacts.set(key,pending);
        this.replyDuties.ended(store.peer(route.memberId));
      },
      imageRejected:(route,scopes,rejection)=>{
        const peer=store.peer(route.memberId);
        for(const scope of scopes)this.images.recordNativeRejection(peer,scope,rejection);
      },
      render:async(open,originals,contextRecovery,batchId)=>{
        const factsRouteKey=this.agyFactsKey(open.route);
        this.agyPendingFacts.delete(factsRouteKey);
        const peer=store.peer(open.route.memberId),endpoint=store.endpoint(peer.id);
        if(!endpoint||await this.images.wakePaused(peer,endpoint,'agy-acp'))throw new BridgeError('image_scope_paused','该原生线路的图片输入已被模型服务拒绝。');
        const prepared=this.instructions.prepareAgy(open.route,contextRecovery),recovery=contextRecovery&&ports.recoveryFacts?.(open.route);
        if(contextRecovery&&(!recovery||!prepared))throw new BridgeError('agy_context_recovery_unavailable','暂时无法准备 AGY 的恢复上下文。');
        const prefix=[prepared?.text,recovery].filter(Boolean).join('\n\n');
        const textLimit=IMAGE_LIMITS.textBytes-(prefix?Buffer.byteLength(prefix):0);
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
        const pack=(items:readonly import('./agy-runtime.js').AgyRoomOriginal[])=>{
          let facts=needFacts?rawFacts:undefined;
          const packedRows:ReturnType<typeof receivedRoomMessage>[]=[],selected:import('./agy-runtime.js').AgyRoomOriginal[]=[];
          for(const original of items){
            const row=receivedRoomMessage(store,original.message,original.delivery,ports.body(original.message),{shortMessageId:true,shortRefs:true});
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
        const prepend=(wire:unknown)=>prefix?[{type:'text' as const,text:prefix},...wire as import('../../hosts/agy/contracts.js').AgyPromptContent[]]:wire;
        const rendered=await this.images.render(peer,endpoint,'agy-acp',text,this.assets(peer,messages),prepend);
        if(facts?.length&&factsSnapshot)this.agyPendingFacts.set(factsRouteKey,factsSnapshot);
        else this.agyPendingFacts.delete(factsRouteKey);
        return{content:prepend(rendered.wire) as import('../../hosts/agy/contracts.js').AgyPromptContent[],count:selected.length,selected,imageScope:rendered.scopeRevision,
          ...(prepared?.adoption?{rules:prepared.adoption}:{}),contextRecovery};
      },
    });
    adapters.agy.bindRoomEvents(this.agy.events);
  }

  private registerAgy(open:AgyOpenResult,peer:Peer):void{
    const native=this.adapters.agy.ownedProcess(open.route);
    this.store.deactivate(peer.id);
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
    this.store.updatePeer(peer.id,{model:profile.model,effort:profile.effort});
  }

  private agyRoute(peer:Peer,endpoint:Endpoint){
    const opened=this.agyOpen.get(peer.id),cooperation=this.store.cooperationFor(peer.id);
    if(!opened||opened.route.sessionId!==peer.sessionId||opened.route.generation!==endpoint.runtimeId||
      opened.route.roomId!==cooperation?.id||opened.route.membershipId!==cooperation?.membershipId)return;
    return opened.route;
  }

  agyRuleCarrier(peer:Peer,endpoint:Endpoint):boolean{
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

  async renderCodex(peer:Peer,endpoint:Endpoint,text:string,messages:readonly RoomMessage[]):Promise<Omit<RoomInjectionOutput,'noticeIds'>>{
    const assets=this.assets(peer,messages);
    if(!assets.length)return{wire:text};
    const rendered=await this.images.render(peer,endpoint,'codex-function',text,assets);
    return{wire:rendered.wire as CodexFunctionOutput,imageScope:rendered.scopeRevision};
  }

  async result(actor:Actor,value:unknown,format:ImageWireFormat,selectedRefs?:readonly string[]){
    if(!value||typeof value!=='object')return value;
    const peer=this.store.resolve(actor);if(!peer)return value;
    const result=value as {messages?:{message_id?:string;id?:string}[]};
    const roomId=this.store.cooperationFor(peer.id)?.id;
    const messages=(result.messages??[]).flatMap(row=>{
      const ref=row.message_id??row.id??'';
      let message=this.store.rooms.message(ref);
      if(!message&&roomId&&ref){const resolved=resolveRoomMessageId(this.store,roomId,ref);if(resolved.status==='ok')message=resolved.message;}
      return message?[message]:[];
    });
    if(!messages.some(message=>message.attachments.length)&&!selectedRefs?.length)return value;

    const refs=[...new Set(messages.flatMap(message=>message.attachments.map(attachment=>attachment.ref)))];
    if(selectedRefs?.some(ref=>!refs.includes(ref)))throw new BridgeError('image_ref_unavailable','图片引用不属于本次已授权的原信件。');
    if(peer.host!=='agy'&&!actor.turnId)return{...value,image_delivery:{status:'reference_only',image_refs:selectedRefs??refs}};
    const assets=(selectedRefs??refs).flatMap(ref=>{const asset=this.store.media.get(ref);return asset?[asset]:[];});
    try{
      const endpoint=this.store.endpoint(peer.id),rendered=await this.images.render(peer,endpoint,format,JSON.stringify(value),assets);
      if(rendered.scopeRevision&&endpoint){
        const agy=peer.host==='agy'?this.agyOpen.get(peer.id):undefined;
        if(agy)this.agy.exposeImage(agy.route,rendered.scopeRevision);
        else if(actor.turnId)this.images.exposed(peer,endpoint,actor.turnId,[rendered.scopeRevision]);
      }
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

  imageWakePaused(peer:Peer,endpoint:Endpoint|undefined):Promise<boolean>{
    return this.images.wakePaused(peer,endpoint,peer.host==='codex'?'codex-function':peer.host==='claude'?'claude-mod':'agy-acp');
  }

  poll():void{this.runtime.poll();this.agy.poll();}
  drain(paused:boolean):void{this.runtime.drain(paused);this.agy.drain(paused);}
  handoffReady():boolean{return this.runtime.handoffReady()&&this.agy.handoffReady();}
  async stop(releaseOwned:boolean):Promise<void>{this.nativeUser.close();await this.agy.stop(releaseOwned);await this.runtime.stop();}
  status(peer:Peer){
    const room=this.store.cooperationFor(peer.id);
    return{images:this.images.status(peer),native_requests:this.nativeUser.status(peer.id),
      ...(room?{agy:this.agy.status(room.id)}:{})};
  }
  remember(message:RoomMessage,actor:Actor):void{this.agy.rememberOrigin(message,actor);}
}
