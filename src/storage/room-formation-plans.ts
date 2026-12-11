import type {DatabaseSync} from 'node:sqlite';
import type {RoomFormationStatus} from '../shared/room-formation.js';
import {statement} from './sql-statements.js';


const prefix='room-formation:';
const formationRow=`code GLOB '${prefix}*'`;
export const legacySelectionRow=`NOT (${formationRow})`;

export interface RoomFormationRow {
  id:string;
  peerId:string;
  callKey:string;
  expiresAt:number;
  status:RoomFormationStatus;
  retiredAt?:number;
}

export class RoomFormationPlans {
  constructor(private db:DatabaseSync){}

  get<T extends RoomFormationRow>(id:string):T|undefined{
    const row=statement(this.db,'SELECT data FROM pair_selections WHERE id=? AND '+formationRow).get(id);
    return row?JSON.parse(String(row.data)) as T:undefined;
  }

  byCall<T extends RoomFormationRow>(callKey:string):T|undefined{
    const row=statement(this.db,'SELECT data FROM pair_selections WHERE call_key=? AND '+formationRow).get(prefix+callKey);
    return row?JSON.parse(String(row.data)) as T:undefined;
  }

  draftByCall<T extends RoomFormationRow>(peerId:string,sessionId:string,epoch:string|undefined,callId:string):T|undefined{
    const row=statement(this.db,`SELECT data FROM pair_selections WHERE peer_id=? AND ${formationRow}
      AND json_extract(data,'$.draft.actor.sessionId')=? AND json_extract(data,'$.draft.actor.callId')=?
      AND COALESCE(json_extract(data,'$.draft.actor.binding.epoch'),'')=? ORDER BY rowid DESC LIMIT 1`).get(peerId,sessionId,callId,epoch??'');
    return row?JSON.parse(String(row.data)) as T:undefined;
  }

  pending<T extends RoomFormationRow>(peerId:string,scope:string):T|undefined{
    const row=statement(this.db,`SELECT data FROM pair_selections WHERE peer_id=? AND status='pending' AND ${formationRow}
      AND json_extract(data,'$.scope')=? ORDER BY rowid DESC LIMIT 1`).get(peerId,scope);
    return row?JSON.parse(String(row.data)) as T:undefined;
  }

  queued<T extends RoomFormationRow>(peerId?:string):T[]{
    return statement(this.db,`SELECT data FROM pair_selections WHERE status='queued' AND ${formationRow}${peerId?' AND peer_id=?':''}`)
      .all(...(peerId?[peerId]:[])).map(row=>JSON.parse(String(row.data)) as T);
  }

  ruleRecovery<T extends RoomFormationRow>(now:number):T[]{

    return statement(this.db,`SELECT data FROM pair_selections WHERE ${formationRow}
      AND json_extract(data,'$.reasonCode')='rules_session_unverified'
      AND ((status='blocked' AND json_type(data,'$.intent')='object') OR
        (status='pending' AND expires_at>? AND json_extract(data,'$.origin.formationCapability')=2
          AND json_array_length(data,'$.slots')>1
          AND NOT EXISTS(SELECT 1 FROM json_each(data,'$.slots') WHERE json_extract(value,'$.view.mode') NOT IN ('self','auto_create'))))`)
      .all(now).map(row=>JSON.parse(String(row.data)) as T);
  }

  latestOutcome<T extends RoomFormationRow>(peerId:string):T|undefined{
    const row=statement(this.db,`SELECT data FROM pair_selections WHERE peer_id=? AND ${formationRow}
      AND json_type(data,'$.intent')='object' ORDER BY rowid DESC LIMIT 1`).get(peerId);
    return row?JSON.parse(String(row.data)) as T:undefined;
  }

  save(plan:RoomFormationRow):void{

    statement(this.db,`INSERT INTO pair_selections(id,peer_id,call_key,code,status,expires_at,data)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,expires_at=excluded.expires_at,data=excluded.data`)
      .run(plan.id,plan.peerId,prefix+plan.callKey,prefix+plan.id,plan.status,plan.retiredAt??plan.expiresAt,JSON.stringify(plan));
  }
}
