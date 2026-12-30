import {MOD_REVISION} from '../../mod-revision.js';
import {runtimeStamp} from '../../storage/effect-scope.js';
import type {Endpoint,NativeInbound,Peer,PermissionClass} from '../../types.js';
import type {OutageClaimant} from '../broker-outage.js';
import type {HealthSnapshot,RoomHealthSnapshot} from './snapshot.js';

export interface ModOutageEvidence {
  inbound?:NativeInbound;
  permission?:PermissionClass;
  permissionAt?:number;
  inbox?:string;
  contextStart?:boolean;
}


export function outageClaimant(value:HealthSnapshot|RoomHealthSnapshot,native:{pid:number;procStart:string}):OutageClaimant{
  const {sender,senderEndpoint}=value,source=senderEndpoint?.native??senderEndpoint;
  const format=source?.pid===native.pid&&source.procStart===native.procStart?source.generationFormat:undefined;
  return{host:sender.host,peerId:sender.id,sessionId:sender.sessionId!,pid:native.pid,procStart:native.procStart,
    ...(format?{generationFormat:format}:{}),
    ...('roomId'in value?{roomScope:runtimeStamp(value.scope,value.senderEndpoint.deliveryRevision)}:{})};
}

function permitsNotice(policy:NativeInbound['policy']|undefined,permission:PermissionClass|undefined){

  return policy===undefined||policy==='accept'||policy==='default'&&!!permission&&permission!=='unknown';
}


export function claudeRoomOutageAllowed(peer:Peer,endpoint:Endpoint,revision?:string,evidence?:ModOutageEvidence):boolean{
  if(peer.host!=='claude'||peer.owner!=='user'||peer.enabled===false||!['root','fork'].includes(peer.kind)||
    !['ready','busy'].includes(peer.state)||!endpoint.active||endpoint.pendingContext||endpoint.mode!=='claude-inbox'||
    revision!==MOD_REVISION||endpoint.modRevision!==revision||evidence?.contextStart||
    evidence?.inbox!==undefined&&evidence.inbox!==endpoint.address)return false;
  const saved=endpoint.nativeInbound,mode=endpoint.nativePermission,permission=mode?.permission??saved?.permission;

  if(evidence?.permission!==undefined&&permission!==undefined&&evidence.permission!==permission&&
    (evidence.permissionAt??0)<=(mode?.modeObservedAt??mode?.observedAt??saved?.observedAt??0))return false;
  return permitsNotice(saved?.policy,permission)&&
    permitsNotice(evidence?.inbound?.policy??saved?.policy,evidence?.permission??evidence?.inbound?.permission??permission);
}
