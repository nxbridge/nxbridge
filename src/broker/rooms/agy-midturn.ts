import type {Store} from '../../storage/store.js';
import type {RoomPendingActivity} from '../../storage/rooms.js';
import type {RoomMessage} from '../../shared/room-model.js';
import {hookBudget,hookDeadline} from '../../shared/time-budget.js';
import {AGY_HOOK_CLAIM_RESERVE_MS} from '../../hosts/agy/hook-bundle.js';
import type {AgyMidturnRender,AgyRoomOriginal} from './agy-runtime.js';
import {receivedRoomMessage,roomPresentation} from './presentation.js';
import {liveRoomPayload} from './completion-tip.js';

const MAX_BATCH=16;

export const agyPickupNotice=(count:number)=>`nxbridge: ${count} room message(s) waiting. Call receive_messages.`;


export function agyHookDeadlines(input:{event:string;started_at:number;monotonic_start_ms?:number}){
  const start=Math.min(input.started_at,Date.now());
  const request=hookDeadline(start,hookBudget('agy',input.event).request,input.monotonic_start_ms);
  const claim=request-AGY_HOOK_CLAIM_RESERVE_MS;
  return{request,claim,verifiedClaim:(osStartMs:number)=>claim-Math.max(0,start-osStartMs)};
}

export function selectAgyBatch(store:Store,pending:readonly RoomPendingActivity[]):AgyRoomOriginal[]{

  const ordered=pending.slice(MAX_BATCH).some(original=>original.message.intent==='operator')
    ?pending.filter(original=>original.message.intent==='operator').slice(0,MAX_BATCH)
    :pending.slice(0,MAX_BATCH);
  const items:AgyRoomOriginal[]=[];
  for(const original of ordered){
    const message=store.rooms.message(original.message.id);
    if(message)items.push({message,delivery:original.delivery});
  }
  return items;
}


export function renderAgyMidturn(store:Store,body:(message:RoomMessage)=>string,roomId:string,
  originals:readonly AgyRoomOriginal[],batchId:string,pendingCount?:number):AgyMidturnRender|undefined{
  const MIDTURN_LIMIT=65536;

  const packet=(messages:unknown[],count=messages.length)=>JSON.stringify({
    midturn_batch:batchId,
    room_id:roomId,
    midturn:true,
    authority:'member_messages_only_no_tool_approval',
    ...(pendingCount&&pendingCount>count?{pickup_notice:agyPickupNotice(pendingCount-count)}:{}),
    messages,
  });
  const presentation=roomPresentation(store,roomId);
  const packPrefix=(items:readonly AgyRoomOriginal[])=>{
    const rows:ReturnType<typeof receivedRoomMessage>[]=[];
    const selected:AgyRoomOriginal[]=[];
    const shortIds:string[]=[];
    let rowBytes=0;
    for(const original of items){

      if(original.message.attachments.length)break;
      const row=receivedRoomMessage(store,original.message,original.delivery,body(original.message),{shortMessageId:true,shortRefs:true,presentation});

      rowBytes+=Buffer.byteLength(JSON.stringify(row))+(rows.length?1:0);
      if(rowBytes+Buffer.byteLength(packet([],rows.length+1))>MIDTURN_LIMIT)break;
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
  const {payload:text,tipOmission}=liveRoomPayload(store,packed.selected,packed.rows,packet,MIDTURN_LIMIT);
  return{text,count:packed.rows.length,selected:packed.selected,shortIds:packed.shortIds,tipOmission};
}
