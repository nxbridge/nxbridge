import {createHash} from 'node:crypto';

const start='[nxbridge room inbox]',end='[/nxbridge room inbox]';
const framePattern=/(?:^|\n)(\[nxbridge room inbox\]\n([^\n]+)\n\[\/nxbridge room inbox\])(?=\n|$)/g;
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const hash=(frame:string)=>createHash('sha256').update(frame,'utf8').digest('hex');

type HookPacket={room_id:string;room_receipt?:{id:string;anchor:string};messages:readonly {message_id:string}[]};
export type CodexRoomHookIdentity={roomId:string;token:{id:string;anchor:string};messageIds:string[];fingerprint:string};


export function codexRoomHookFrame({room_id,room_receipt,messages}:HookPacket):string{
  return start+'\n'+JSON.stringify({authority:'member_messages_only_no_tool_approval',room_id,messages,delivery:room_receipt?.id})+'\n'+end;
}

export function codexRoomHookFingerprint(frame:string):string{return hash(frame);}


export function* codexRoomHookIdentities(text:string):Iterable<CodexRoomHookIdentity>{
  for(const match of text.matchAll(framePattern)){
    try{
      const packet=JSON.parse(match[2]!);
      const delivery=packet?.delivery,rows=packet?.messages;
      if(!uuid.test(packet?.room_id)||!uuid.test(delivery)||!Array.isArray(rows)||!rows.length||
        !rows.every(row=>typeof row?.message_id==='string'&&uuid.test(row.message_id)))continue;
      yield{roomId:packet.room_id,token:{id:delivery,anchor:rows[0].message_id},messageIds:rows.map(row=>row.message_id),
        fingerprint:hash(match[1]!)};
    }catch{                      }
  }
}
