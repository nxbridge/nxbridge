
export function agyPickupStep(callId:string):number|undefined{
  const match=/^[^:\s]+:(0|[1-9]\d*)$/.exec(callId);
  if(match&&Number.isSafeInteger(Number(match[1])))return Number(match[1]);
}

export interface AgyPickup {step:number;messages:readonly string[];notices?:readonly string[]}
export type AgyPickupRejection='step_mismatch'|'malformed_packet'|'ordered_ids'|'anchor_mismatch';


export const AGY_PICKUP_BYTES=6*1024;


const timestamp=String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)`;
const toolTimes=new RegExp('^Created At: '+timestamp+'\\r?\\nCompleted At: '+timestamp+'\\r?\\n');

function pickupMismatch(ids:readonly string[],items:unknown,key:'message_id'|'notice_id'):AgyPickupRejection|undefined{
  if(!Array.isArray(items))return'malformed_packet';
  if(ids.length!==items.length)return'ordered_ids';
  for(let index=0;index<ids.length;index++){
    const item=items?.[index];
    if(item?.[key]!==ids[index])return'ordered_ids';
    if(typeof item?.message!=='string')return'malformed_packet';
  }
}


export function agyPickupReceipt(content:unknown,stepIndex:number,steps:ReadonlyMap<string,AgyPickup>,
  rejected?:(batchId:string,reason:AgyPickupRejection)=>void){
  if(Array.isArray(content)){
    if(!content.every(block=>block?.type==='text'&&typeof block.text==='string'))return;
    content=content.map(block=>block.text).join('');
  }
  if(typeof content!=='string'||!content.includes('"room_receipt"'))return;
  let result;
  try{result=JSON.parse(content.replace(toolTimes,''));}catch{return;}
  const token=result?.room_receipt,expected=steps.get(token?.id);
  if(!expected)return;
  const {messages,notices=[]}=expected,ids=messages.length?messages:notices;
  const mismatch=expected.step!==stepIndex?'step_mismatch':result.status!=='received'?'malformed_packet':
    pickupMismatch(messages,result.messages,'message_id')??
    pickupMismatch(notices,result.notices===undefined?[]:result.notices,'notice_id')??
    (!ids.length||ids[0]!==token.anchor?'anchor_mismatch':undefined);
  if(mismatch){rejected?.(token.id,mismatch);return;}
  return{batchId:token.id as string,shortIds:[...ids]};
}
