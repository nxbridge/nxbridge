import type {Store} from '../../storage/store.js';
import type {Peer} from '../../types.js';
import type {Room} from '../../shared/room-model.js';
import {BridgeError} from '../../shared/errors.js';
import type {RoomInstructions} from './instructions.js';
import {sessionFile} from '../../hosts/codex/codex-session-profile.js';
import {readCodexHistory} from '../../hosts/codex/codex-history.js';


export class RoomEngineAdmission {
  private reads=new Map<string,Promise<void>>();
  constructor(private store:Store,private instructions:RoomInstructions,private settled:(peer:Peer)=>boolean){}
  get pending():boolean{return this.reads.size!==0;}

  poll():Room[]{
    if(!this.instructions.revision)return[];
    const adopted:Room[]=[];
    for(const room of this.store.rooms.list()){
      if(room.kind!=='pair'||room.paused)continue;
      const members=this.store.rooms.members(room.id).map(member=>this.store.peer(member.peerId));
      if(members.length!==2||!members.every(peer=>this.instructions.adopted(peer)&&this.settled(peer)))continue;
      try{
        const current=this.store.rooms.adoptPair(room.id,room.revision);
        this.store.event('room.engine.adopted',{roomId:room.id,rulesRevision:this.instructions.revision});
        adopted.push(current);
      }catch(error){

        if(!(error instanceof BridgeError&&error.code==='room_promotion_pending'))throw error;
      }
    }
    return adopted;
  }

  async reconcileLegacyCodex(enabled:(peerId:string)=>boolean,peerId?:string,exclude?:ReadonlySet<string>):Promise<void>{
    const groups=new Map<string,ReturnType<Store['rooms']['legacyCodexDeliveries']>>();
    for(const row of this.store.rooms.legacyCodexDeliveries(peerId)){
      if(!row.origin.configHome||exclude?.has(row.copy.peerId)||!enabled(row.copy.peerId))continue;
      const key=JSON.stringify([row.copy.peerId,row.origin.sessionId,row.origin.configHome]),rows=groups.get(key);
      if(rows)rows.push(row);else groups.set(key,[row]);
    }
    await Promise.all([...groups].map(([key,rows])=>{
      const active=this.reads.get(key);if(active)return active;
      const work=(async()=>{
        const {copy,origin}=rows[0]!,file=sessionFile(origin.configHome!,origin.sessionId);
        if(!file)return;
        const history=await readCodexHistory(file,origin.sessionId,{since:Math.min(...rows.map(row=>row.createdAt))});
        if(history.status!=='supported'||!enabled(copy.peerId))return;
        const ids=new Set(rows.map(row=>row.copy.messageId));
        for(const receipt of history.receipts)if(!receipt.roomReceipt&&ids.has(receipt.messageId))
          this.store.rooms.observeLegacyCodexDelivery(copy.peerId,origin.sessionId,receipt.messageId,
            '旧 Codex 会话的持久历史确认投递，turn='+receipt.turnId+'，item='+receipt.itemId);
      })().finally(()=>this.reads.delete(key));
      this.reads.set(key,work);return work;
    }));
  }
}
