import type {DatabaseSync} from 'node:sqlite';
import type {ImageAsset,ImageOrigin,RoomAttachment} from '../shared/room-model.js';
import {statement} from './sql-statements.js';

type Row=Record<string,unknown>;
type Transaction=<T>(fn:()=>T)=>T;
const assetFrom=(r:Row):ImageAsset=>({id:r.id as string,originPeerId:r.origin_peer_id as string,
  sourceSessionId:r.source_session_id as string,...(r.source_epoch===null?{}:{sourceEpoch:r.source_epoch as string}),
  sourceTurnId:r.source_turn_id as string,sourceImageId:r.source_image_id as string,label:r.label as string,mimeType:r.mime_type as string,
  byteLength:r.byte_length as number,width:r.width as number,height:r.height as number,variant:r.variant as ImageAsset['variant'],
  createdAt:r.created_at as number,expiresAt:r.expires_at as number});
export const messageAttachmentsProjection=`(SELECT json_group_array(json_object('ref',a.asset_id) ORDER BY a.ordinal)
  FROM room_message_attachments a WHERE a.message_id=m.id) AS attachment_refs`;

export class MediaLedger {
  constructor(private db:DatabaseSync,private transaction:Transaction){}
  get(id:string):ImageAsset|undefined{
    const row=statement(this.db,'SELECT * FROM image_assets WHERE id=?').get(id);
    return row?assetFrom(row):undefined;
  }
  byOrigin(origin:ImageOrigin):ImageAsset|undefined{
    const row=statement(this.db,`SELECT * FROM image_assets WHERE origin_peer_id=? AND source_session_id=?
      AND COALESCE(source_epoch,'')=? AND source_turn_id=? AND source_image_id=?`)
      .get(origin.originPeerId,origin.sourceSessionId,origin.sourceEpoch??'',origin.sourceTurnId,origin.sourceImageId);
    return row?assetFrom(row):undefined;
  }
  add(asset:ImageAsset):ImageAsset{
    return this.transaction(()=>{
      const existing=this.byOrigin(asset);
      if(existing)return existing;
      statement(this.db,`INSERT INTO image_assets(id,origin_peer_id,source_session_id,source_epoch,source_turn_id,source_image_id,label,
        mime_type,byte_length,width,height,variant,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(asset.id,asset.originPeerId,asset.sourceSessionId,asset.sourceEpoch??null,asset.sourceTurnId,asset.sourceImageId,asset.label,
          asset.mimeType,asset.byteLength,asset.width,asset.height,asset.variant,asset.createdAt,asset.expiresAt);
      return asset;
    });
  }

  linkMessage(messageId:string,attachments:readonly RoomAttachment[]):void{
    const link=statement(this.db,'INSERT INTO room_message_attachments(message_id,asset_id,ordinal) VALUES(?,?,?)');
    attachments.forEach(({ref},ordinal)=>link.run(messageId,ref,ordinal));
  }
  referenced(assetId:string,roomId?:string):boolean{
    if(roomId===undefined)return !!statement(this.db,'SELECT 1 FROM room_message_attachments WHERE asset_id=? LIMIT 1').get(assetId);
    return !!statement(this.db,`SELECT 1 FROM room_message_attachments a JOIN room_messages m ON m.id=a.message_id
      WHERE a.asset_id=? AND m.room_id=? LIMIT 1`).get(assetId,roomId);
  }
  unreferencedExpired(now=Date.now(),limit=100):ImageAsset[]{
    return statement(this.db,`SELECT * FROM image_assets i WHERE i.expires_at<=?
      AND NOT EXISTS(SELECT 1 FROM room_message_attachments a WHERE a.asset_id=i.id) ORDER BY expires_at,id LIMIT ?`)
      .all(now,limit).map(assetFrom);
  }
  deleteUnreferenced(id:string,now=Date.now()):boolean{
    return statement(this.db,`DELETE FROM image_assets WHERE id=? AND expires_at<=?
      AND NOT EXISTS(SELECT 1 FROM room_message_attachments a WHERE a.asset_id=image_assets.id)`).run(id,now).changes===1;
  }
}
