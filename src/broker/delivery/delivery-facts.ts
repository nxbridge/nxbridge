import type {DatabaseSync} from 'node:sqlite';
import {statement} from '../../storage/sql-statements.js';
import {noDirectClosure} from '../../storage/rooms.js';
import {ledgerVersion} from '../../storage/schema-rooms.js';
import {ROOM_SCHEMA_VERSION} from '../../shared/room-schema-version.js';

export const messageFactColumns='id,pair_id,sender,recipient,state,created_at,updated_at,original_reply_to,in_reply_to,reply_expected';


export function expectedReplyRows(db:DatabaseSync,pairId:string,peerId:string,since=0,contract?:{at:number;boundary:string[]},limit=3):Record<string,unknown>[] {
  if(!contract){
    const row=statement(db,'SELECT value FROM settings WHERE key=?').get('replyContract:'+peerId);
    if(!row)return[];
    contract=JSON.parse(row.value as string) as {at:number;boundary:string[]};
  }

  const rooms=ledgerVersion(db)===ROOM_SCHEMA_VERSION;
  const open=rooms?`AND EXISTS (SELECT 1 FROM room_messages m WHERE m.id=v.id AND ${noDirectClosure})`:'';
  const countsAsReply=rooms?`AND NOT EXISTS (SELECT 1 FROM room_messages original WHERE original.id=r.id
    AND (original.request_key IS NOT NULL OR original.broadcast=1 OR original.intent IN ('operator','close')))`:'';
  return statement(db,`SELECT ${messageFactColumns} FROM messages v
    WHERE pair_id=? AND recipient=? AND reply_expected=1 AND state='contextObserved' AND updated_at>=?
      AND NOT(updated_at=? AND id IN (SELECT value FROM json_each(?))) ${open}
      AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.pair_id=v.pair_id AND r.sender=v.recipient AND
        (r.in_reply_to=v.id OR r.original_reply_to=v.id OR (r.rowid>v.rowid AND r.created_at>=v.updated_at ${countsAsReply})))
    ORDER BY v.rowid DESC LIMIT ?`).all(pairId,peerId,Math.max(since,contract.at),contract.at,JSON.stringify(contract.boundary),limit);
}

export function deliveryIssueRows(db:DatabaseSync,pairId:string,recipient:string):Record<string,unknown>[] {

  return statement(db,'SELECT '+messageFactColumns+" FROM messages WHERE pair_id=? AND recipient=? AND (state IN ('accepted','sending','runtimeQueued','held') OR state IN ('unknown','refused','expired') AND rowid>COALESCE((SELECT MAX(rowid) FROM messages WHERE pair_id=? AND recipient=? AND state IN ('contextObserved','responded')),0)) ORDER BY rowid").all(pairId,recipient,pairId,recipient);
}
