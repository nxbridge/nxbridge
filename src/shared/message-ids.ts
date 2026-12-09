import {BridgeError} from './errors.js';

export const MESSAGE_ID_PREFIX_RE=/^[\w-]+$/;
export const SHORT_MESSAGE_ID_MIN=8;

export interface AmbiguousMessageRef {
  status:'ambiguous';
  candidates:string[];
}
export type MessageRefResolution<T>=
  | {status:'ok';message:T}
  | {status:'missing'}
  | AmbiguousMessageRef;


export function minimalDisambiguatingPrefixes(ids:readonly string[],minLength=SHORT_MESSAGE_ID_MIN):string[]{
  const unique=[...new Set(ids)];
  if(unique.length<=1)return unique.map(id=>id.slice(0,Math.max(minLength,1)));
  const maxLength=Math.max(...unique.map(id=>id.length));
  for(let length=Math.max(minLength,1);length<=maxLength;length++){
    const prefixes=unique.map(id=>id.slice(0,length));
    if(new Set(prefixes).size===unique.length)return prefixes;
  }
  return unique;
}

export function ambiguousMessageError(code:'ambiguous_reply'|'ambiguous_ref',reference:string,candidates:readonly string[]):BridgeError{
  const list=candidates.join(', ');
  const message=code==='ambiguous_ref'
    ?`nxref 引用 ${JSON.stringify(reference)} 匹配多条消息，请使用更长编号（候选：${list}）。`
    :`回复编号 ${JSON.stringify(reference)} 在当前范围中有多个匹配，请使用更长编号（候选：${list}）。`;
  return Object.assign(new BridgeError(code,message),{room_params:{ref:reference,candidates}});
}
