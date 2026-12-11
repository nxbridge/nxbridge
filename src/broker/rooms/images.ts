import {BridgeError} from '../../shared/errors.js';
import type {ImageAsset, RoomAttachment} from '../../shared/room-model.js';
import type {Store} from '../../storage/store.js';
import type {Actor, Endpoint, Peer} from '../../types.js';
import {readCodexPromptImages, type CodexPromptImageSource} from '../../hosts/codex/codex-prompt-images.js';
import {ImageCaptureInbox, type ImageCaptureInput} from '../../media/capture-inbox.js';
import {IMAGE_LIMITS, nativeImageAlias, type ImageRenderInput, type ImageRenderResult, type ImageSendScope, type ImageWireFormat} from '../../media/contracts.js';
import {imageReadGrant, parseImageScope, type ImageReceiverEvidence, type UserImageOptIn} from '../../media/read-grant.js';
import {renderImages} from '../../media/render.js';
import {imageAdmissionRejection,type ImageAdmissionRejection} from '../../shared/image-admission.js';
import {ImageSnapshots} from '../../media/snapshots.js';
import {imagePauseKey,imageRejections,imageWakePaused,type ImageReceiverPauses} from './image-pauses.js';
import type {RoomContext} from './coordinator.js';
export {roomImageSelection} from '../delivery/image-references.js';

export interface PreparedOwnImages {
  readonly scope: ImageSendScope;
  readonly turnId: string;
  readonly sourceRefs: ReadonlyMap<string, string>;
}

export interface PreparedRoomImages extends PreparedOwnImages {
  readonly membershipId: string;
}

export interface RoomImagePorts {
  receiverEvidence?(peer: Peer, endpoint: Endpoint | undefined, format: ImageWireFormat):
    ImageReceiverEvidence | undefined | Promise<ImageReceiverEvidence | undefined>;
  userOptIn?(providerScope: string, model: string): UserImageOptIn | undefined;
}

export interface RoomImageRender extends ImageRenderResult {scopeRevision?: string}

const unavailable = () => new BridgeError('image_ref_unavailable', '图片引用不可用或不属于当前提示和已授权的信件。');
const missingSource = () => new BridgeError('image_source_unavailable', '当前原生用户提示没有可核验的图片批次。');
const staleMembership = () => new BridgeError('room_membership_changed', '房间成员代次或窗口租约已改变，请查看最新状态。');
const countLimit = () => new BridgeError('image_count_limit', '一条信件中的图片数量超过上限。');
const exposureKey = (peer: Peer) => 'roomImageExposure:' + peer.id;
const routeIdentity = (endpoint: Endpoint) => JSON.stringify([endpoint.epoch,endpoint.bindingEpoch,endpoint.runtimeId]);
type ImageExposure = {sessionId:string;route:string;turnId:string;scopes:string[]};


export class RoomImages {
  private readonly snapshots: ImageSnapshots;
  private readonly inbox: ImageCaptureInbox;
  private collecting?: Promise<number>;

  constructor(home: string, private readonly store: Store, private readonly ports: RoomImagePorts = {}) {
    this.snapshots = new ImageSnapshots(home, store.media);
    this.inbox = new ImageCaptureInbox(home, this.snapshots);
  }

  private requireCurrentPeer(peer: Peer) {
    const current = this.store.getPeer(peer.id);
    if (!current || current.enabled === false || !peer.sessionId || current.sessionId !== peer.sessionId) throw staleMembership();
  }

  private requireCurrent(context: RoomContext) {
    const {room, member, peer} = context;
    this.requireCurrentPeer(peer);
    const cooperation = this.store.cooperationFor(peer.id);
    if (cooperation?.id !== room.id || cooperation.membershipId !== member.id) throw staleMembership();
  }

  private sourceScope(peer: Peer, actor: Actor): ImageSendScope {
    const binding = this.store.bindings.current(peer.id);
    if (binding?.transitioning || (binding && actor.binding?.epoch !== binding.epoch)) throw staleMembership();
    return {peerId: peer.id, sessionId: actor.sessionId,
      epoch: binding?.epoch ?? this.store.endpoint(peer.id)?.epoch};
  }


  async captureClaude(peer: Peer, actor: Actor, input: ImageCaptureInput) {
    this.requireCurrentPeer(peer);
    if (peer.host !== 'claude' || !['root', 'fork'].includes(peer.kind) || actor.host !== peer.host || actor.via
      || actor.sessionId !== peer.sessionId || !actor.turnId) throw missingSource();
    const scope = this.sourceScope(peer, actor);
    if (!scope.epoch) throw missingSource();
    const result = await this.inbox.accept({originPeerId: scope.peerId, sourceSessionId: scope.sessionId,
      sourceEpoch: scope.epoch, sourceTurnId: actor.turnId}, input);
    this.requireCurrentPeer(peer);
    if (this.sourceScope(peer, actor).epoch !== scope.epoch) throw staleMembership();
    return result;
  }


  async prepareOwn(peer: Peer, actor: Actor, refs: readonly string[], codexSource?: CodexPromptImageSource): Promise<PreparedOwnImages | undefined> {
    if (new Set(refs).size > IMAGE_LIMITS.count) throw countLimit();
    const selected = [...new Set(refs.filter(ref => ref.startsWith('#')))];
    if (!selected.length) return;
    this.requireCurrentPeer(peer);
    if (peer.host !== 'codex' || !['root', 'fork'].includes(peer.kind) || actor.host !== peer.host || actor.via
      || !codexSource || !actor.turnId || actor.turnId !== codexSource.turnId || actor.sessionId !== peer.sessionId
      || codexSource.sessionId !== actor.sessionId) throw missingSource();
    const scope = this.sourceScope(peer, actor);
    if (!scope.epoch) throw missingSource();
    const origin = {originPeerId: scope.peerId, sourceSessionId: scope.sessionId, sourceEpoch: scope.epoch, sourceTurnId: codexSource.turnId};
    const requireCurrentSource = () => {
      this.requireCurrentPeer(peer);
      if (this.sourceScope(peer, actor).epoch !== scope.epoch) throw staleMembership();
    };
    const sourceRefs = new Map<string, string>();
    for (const sourceImageId of selected) {
      const cached = this.store.media.byOrigin({...origin, sourceImageId});
      if (cached) sourceRefs.set(sourceImageId, cached.id);
    }
    const missing = selected.filter(ref => !sourceRefs.has(ref));
    if (missing.length) {
      const images = await readCodexPromptImages(codexSource, new Set(missing));
      const byId = new Map(images.map(image => [image.sourceImageId, image]));
      const chosen = missing.map(ref => {
        const image = byId.get(ref);
        if (!image) throw unavailable();
        return image;
      });
      requireCurrentSource();
      for (const asset of await this.snapshots.capture({origin, variant: 'host_prepared', images: chosen})) {
        sourceRefs.set(asset.sourceImageId, asset.id);
      }
      requireCurrentSource();
    }
    return {scope, turnId: codexSource.turnId, sourceRefs};
  }

  async prepareSend(context: RoomContext, actor: Actor, refs: readonly string[], codexSource?: CodexPromptImageSource): Promise<PreparedRoomImages | undefined> {
    this.requireCurrent(context);
    const prepared = await this.prepareOwn(context.peer, actor, refs, codexSource);
    if (!prepared) return;
    this.requireCurrent(context);
    return {...prepared, membershipId: context.member.id};
  }

  ownDraftAttachments(peer:Peer,actor:Actor,refs:readonly string[],selectionId?:string):RoomAttachment[]{
    this.requireCurrentPeer(peer);
    const scope=this.sourceScope(peer,actor);
    if(actor.host!==peer.host||actor.via||actor.sessionId!==peer.sessionId||!actor.turnId||!scope.epoch)throw unavailable();
    const selectedRefs=refs.map(ref=>{
      const alias=nativeImageAlias(ref);
      const asset=alias?this.store.media.byOrigin({originPeerId:peer.id,sourceSessionId:actor.sessionId,sourceEpoch:scope.epoch,sourceTurnId:actor.turnId!,sourceImageId:alias}):this.store.media.get(ref);
      if(!asset||asset.sourceTurnId!==actor.turnId)throw unavailable();
      return asset.id;
    });
    return this.snapshots.resolveForSend({actor:scope,selectedRefs,
      retainedDraftRefs:selectionId?selectedRefs.filter(ref=>this.store.media.heldDraftAttachment(ref,selectionId)):undefined});
  }

  attachments(context: RoomContext, actor: Actor, refs: readonly string[], prepared?: PreparedOwnImages | PreparedRoomImages): RoomAttachment[] {
    this.requireCurrent(context);
    const scope = this.sourceScope(context.peer, actor);
    if (prepared && (('membershipId' in prepared && prepared.membershipId !== context.member.id) || prepared.scope.peerId !== scope.peerId
      || prepared.scope.sessionId !== scope.sessionId || prepared.scope.epoch !== scope.epoch
      || prepared.turnId !== actor.turnId)) throw staleMembership();

    if (actor.host !== context.peer.host || actor.via || actor.sessionId !== context.peer.sessionId) throw unavailable();
    const sourceTurnId = actor.turnId;
    const selectedRefs = [...new Set(refs.map(ref => {
      const alias = nativeImageAlias(ref);
      if (!alias) return prepared?.sourceRefs.get(ref) ?? ref;
      if (context.peer.host !== 'claude' || actor.host !== 'claude' || !sourceTurnId || !scope.epoch) throw unavailable();
      const origin = {originPeerId: scope.peerId, sourceSessionId: scope.sessionId, sourceEpoch: scope.epoch, sourceTurnId};
      const asset = this.store.media.byOrigin({...origin, sourceImageId: alias});
      if (asset) return asset.id;
      if (this.inbox.pending(origin, alias)) throw new BridgeError('ref_pending', '当前用户提示的图片仍在采集，信件尚未发送。');
      throw unavailable();
    }))];
    if (selectedRefs.length > IMAGE_LIMITS.count) throw countLimit();
    const authorizedForwardRefs = selectedRefs.filter(ref => this.store.rooms.visibleAttachment(context.room.id, context.member.id, ref));
    return this.snapshots.resolveForSend({actor: scope, selectedRefs, authorizedForwardRefs});
  }

  assetsForMember(context: RoomContext, refs: readonly string[]): ImageAsset[] {
    this.requireCurrent(context);
    return [...new Set(refs)].map(ref => {
      if (!this.store.rooms.visibleAttachment(context.room.id, context.member.id, ref)) throw unavailable();
      const asset = this.store.media.get(ref);
      if (!asset) throw unavailable();
      return asset;
    });
  }

  private rejected(peer: Peer) {
    return imageRejections(peer,this.store.setting<ImageReceiverPauses>(imagePauseKey(peer)));
  }

  recordRejection(peer: Peer, scopeRevision: string, status: number | undefined, message: string): boolean {
    const rejection=imageAdmissionRejection(status,message);
    return !!rejection&&this.recordNativeRejection(peer,scopeRevision,rejection);
  }

  recordNativeRejection(peer: Peer, scopeRevision: string, {status}: ImageAdmissionRejection): boolean {
    if (!peer.sessionId || this.store.getPeer(peer.id)?.sessionId !== peer.sessionId || parseImageScope(scopeRevision)?.[0] !== peer.sessionId) return false;
    const rejected = this.rejected(peer);
    if (rejected.some(item => item.scopeRevision === scopeRevision)) return true;
    const item = {scopeRevision, rejectedAt: Date.now(), status};
    this.store.transaction(() => {
      this.store.setSetting(imagePauseKey(peer), {sessionId: peer.sessionId, rejected: [...rejected, item]});
      this.store.event('room.image.paused', {peerId: peer.id, rejectedAt: item.rejectedAt, status}, [peer.id]);
    });
    return true;
  }


  exposed(peer: Peer, endpoint: Endpoint, turnId: string, scopes: readonly string[]): void {
    if(!scopes.length||!peer.sessionId||!this.currentReceiver(peer,endpoint))return;
    const route=routeIdentity(endpoint),existing=this.store.setting<ImageExposure[]>(exposureKey(peer))??[];

    const nativeScopes=scopes.filter(scope=>{
      const parsed=parseImageScope(scope);
      if(parsed?.[0]!==peer.sessionId)return false;
      try{const generation:unknown=JSON.parse(parsed[1]);return Array.isArray(generation)&&JSON.stringify(generation.slice(0,3))===route;}catch{return false;}
    });
    if(!nativeScopes.length)return;
    const matching=existing.filter(value=>value.sessionId===peer.sessionId);
    const found=matching.find(value=>value.route===route&&value.turnId===turnId);
    const combined=[...new Set([...(found?.scopes??[]),...nativeScopes])];
    if(found&&combined.length===found.scopes.length)return;
    this.store.setSetting(exposureKey(peer),[...matching.filter(value=>value!==found),
      {sessionId:peer.sessionId,route,turnId,scopes:combined}].slice(-16));
  }

  private exposedScopes(peer:Peer,endpoint:Endpoint,turnId:string):readonly string[]{
    const route=routeIdentity(endpoint);
    return this.store.setting<ImageExposure[]>(exposureKey(peer))?.find(value=>
      value.sessionId===peer.sessionId&&value.route===route&&value.turnId===turnId)?.scopes??[];
  }

  hasExposure(peer:Peer,endpoint:Endpoint,turnId:string):boolean{
    return this.exposedScopes(peer,endpoint,turnId).length>0;
  }

  rejectExposed(peer: Peer, endpoint: Endpoint, turnId: string, rejection: ImageAdmissionRejection):boolean{
    if(!this.currentReceiver(peer,endpoint))return false;
    let recorded=false;
    for(const scope of this.exposedScopes(peer,endpoint,turnId))recorded=this.recordNativeRejection(peer,scope,rejection)||recorded;
    return recorded;
  }

  status(peer: Peer) {
    return {rejected_scopes: this.rejected(peer).map(({scopeRevision, rejectedAt, status}) => {
      const scope = parseImageScope(scopeRevision);
      return {rejected_at: rejectedAt, status, ...(scope ? {renderer:scope[2], model:scope[3]} : {})};
    })};
  }

  private currentReceiver(peer: Peer, endpoint: Endpoint):boolean{
    const current = this.store.getPeer(peer.id);
    return !!current&&current.sessionId===peer.sessionId&&current.enabled!==false&&this.store.endpoints(peer.id).some(item=>item.active
      && item.epoch===endpoint.epoch&&item.address===endpoint.address&&item.bindingEpoch===endpoint.bindingEpoch&&item.runtimeId===endpoint.runtimeId);
  }

  private async receiver(peer: Peer, endpoint: Endpoint | undefined, format: ImageWireFormat): Promise<ImageReceiverEvidence | undefined> {
    if (!peer.sessionId || !endpoint?.active || endpoint.peerId !== peer.id) return;
    const evidence = await this.ports.receiverEvidence?.(peer, endpoint, format);
    if(!this.currentReceiver(peer,endpoint))return;
    return evidence?.nativeSessionId === peer.sessionId && evidence.renderer === format ? evidence : undefined;
  }


  async wakePaused(peer: Peer, endpoint: Endpoint | undefined, format: ImageWireFormat): Promise<boolean> {
    const rejected = this.rejected(peer);
    if (!rejected.length) return false;
    const evidence = await this.receiver(peer, endpoint, format);
    return !!evidence&&imageWakePaused(rejected,evidence);
  }

  private async grant(peer: Peer, endpoint: Endpoint | undefined, format: ImageWireFormat) {
    const evidence = await this.receiver(peer, endpoint, format);
    return imageReadGrant(evidence, {
      userOptIn: evidence && this.ports.userOptIn?.(evidence.provider.scope, evidence.model),
      blocked: scope => this.rejected(peer).some(item => item.scopeRevision === scope),
    });
  }

  async render(peer: Peer, endpoint: Endpoint | undefined, format: ImageWireFormat, text: string, assets: readonly ImageAsset[],
    envelope?: ImageRenderInput['envelope']): Promise<RoomImageRender> {
    const grant = assets.length ? await this.grant(peer, endpoint, format) : imageReadGrant(undefined);
    const result = await renderImages({format, text, assets, grant, envelope}, this.snapshots);
    if (grant.mode === 'reference') return result;

    const current = await this.grant(peer, endpoint, format);
    if (current.mode !== 'pixels' || current.scopeRevision !== grant.scopeRevision) {
      return renderImages({format, text, assets, grant: imageReadGrant(undefined), envelope}, this.snapshots);
    }
    return result.renderedRefs.length ? {...result, scopeRevision: grant.scopeRevision} : result;
  }

  collectExpired(now = Date.now()): Promise<number> {
    return this.collecting ??= (async () => {
      await this.inbox.collectExpired(now);
      return this.snapshots.collectExpired(now);
    })().finally(() => {this.collecting = undefined;});
  }
}
