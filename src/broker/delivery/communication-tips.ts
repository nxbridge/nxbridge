import type { Store } from '../../storage/store.js';
import { hostLabel, type Message, type Peer } from '../../types.js';
import type { RoomDelivery, RoomMessage } from '../../shared/room-model.js';
import { classifyModelFamily } from '../../shared/model-family.js';
import { GEMINI_MEMBER_MSG_CLAUSE, SHARED_REPORT_CONCISE_CLAUSE } from '../../integration/member-rules.js';
import { shortRoomMessageId } from '../rooms/message-ids.js';
import { formatPendingHintLine, type PendingInboxProjection } from '../rooms/pending-projection.js';
import { roomAlias, roomMemberName } from '../rooms/presentation.js';
import { CooperationTips } from './cooperation-tips.js';
export type { SyncReminder } from './cooperation-tips.js';

export const ROOM_LONG_MESSAGE_CHARS=1500;

export interface RoomCommunicationTipInput {
  peer:Peer;
  message:RoomMessage;
  deliveries:readonly RoomDelivery[];
  callId:string;
  turnId?:string;
  unreadPending?:PendingInboxProjection;

  includeUnreadTip?:boolean;
}

type TipKind='report'|'reuse';
type Channel='partner'|'agent';
interface Sample {chars:number;nxref:boolean;channel:Channel;tip?:TipKind}
interface Totals {samples:number;chars:number;nxref:number}
interface TipState {
  membershipId?:string|null;
  total:Totals;partnerSends:number;agentPrompts:number;firings:Record<TipKind,number>;
  following:Record<TipKind,Totals>;recent:Sample[];
  lastFired:Partial<Record<TipKind,number>>;lastTip?:{kind:TipKind;sequence:number};turns:string[];

  firedContext?:Partial<Record<TipKind,string>>;
  calls:{id:string;tip?:string}[];
}
const totals=():Totals=>({samples:0,chars:0,nxref:0});
const initial=():TipState=>({total:totals(),partnerSends:0,agentPrompts:0,firings:{report:0,reuse:0},following:{report:totals(),reuse:totals()},recent:[],lastFired:{},turns:[],calls:[]});
const add=(total:Totals,sample:Sample)=>{total.samples++;total.chars+=sample.chars;if(sample.nxref)total.nxref++;};


function deliberateVerbatim(text:string):boolean{
  const value=text.trim();
  if(/^(?:```[^\n]*\n[\s\S]*\n```|~~~[^\n]*\n[\s\S]*\n~~~|"[\s\S]*"|“[\s\S]*”)$/u.test(value))return true;
  if(/^(?:\[[^\]\n]{0,40}\]\s*)?(?:verbatim|exact (?:text|payload)|quote(?:d)? (?:text|payload)|原文|逐字(?:转发|引用)?|原样(?:转发|引用)?|以下(?:内容)?(?:请|需)?(?:原样|逐字))\s*[:：\n]/iu.test(value))return true;
  if(value.startsWith('{')||value.startsWith('['))try{const parsed=JSON.parse(value);if(parsed&&typeof parsed==='object')return true;}catch{}
  return false;
}




const characters=(text:string)=>/[\ud800-\udbff][\udc00-\udfff]/.test(text)?Array.from(text):text;
type Characters=ReturnType<typeof characters>;
function anchors(body:Characters):{index:Map<number,number[]>;power:number}{
  const index=new Map<number,number[]>();let power=1;for(let i=1;i<150;i++)power=Math.imul(power,31);
  for(let start=0;start+150<=body.length;start+=150){
    let hash=0;for(let i=start;i<start+150;i++)hash=(Math.imul(hash,31)+body[i]!.codePointAt(0)!)|0;
    const rows=index.get(hash)??[];rows.push(start);index.set(hash,rows);
  }
  return{index,power};
}
function matchedChars(body:Characters,source:Characters,lookup:ReturnType<typeof anchors>):number{
  const code=(i:number)=>typeof source==='string'?source.charCodeAt(i):source[i]!.codePointAt(0)!;
  let hash=0;
  for(let i=0;i<source.length;i++){
    if(i>=150)hash=(hash-Math.imul(code(i-150),lookup.power))|0;
    hash=(Math.imul(hash,31)+code(i))|0;
    if(i<149)continue;
    const starts=lookup.index.get(hash);if(!starts)continue;
    const offset=i-149;
    for(const start of starts){
      let length=0;while(length<150&&body[start+length]===source[offset+length])length++;
      if(length!==150)continue;
      let left=0;while(left<start&&left<offset&&body[start-left-1]===source[offset-left-1])left++;
      let right=150;while(start+right<body.length&&offset+right<source.length&&body[start+right]===source[offset+right])right++;
      if(left+right>=300)return left+right;
    }
  }
  return 0;
}

function findReuse(store:Store,peer:Peer,body:Characters,roomId?:string,excludeMessage?:string,membershipId?:string){
  const lookup=anchors(body);
  let budget=4*1024*1024;
  for(const source of store.iterateReferenceCandidates(peer,roomId,membershipId)){
    if(source.kind==='msg'&&source.id===excludeMessage||source.text.length<300)continue;
    budget-=source.text.length;if(budget<0)break;
    const matched=matchedChars(body,characters(source.text),lookup);
    if(matched)return{kind:source.kind,id:source.id,matched};
  }
}

const escapeRegex=(value:string)=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const stripFencedCode=(text:string)=>text.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g,' ');
const stripCodeAndRefs=(text:string)=>stripFencedCode(text)
  .replace(/`[^`\n]*`/g,' ')
  .replace(/\bnxref:(?:msg|agent|img):[^\s`<>"'“”‘’「」『』()[\]{},;，；。：！？、]+/gi,' ');

function longMessageRuleClause(peer:Peer):string{
  return classifyModelFamily(peer.model)==='gemini'?GEMINI_MEMBER_MSG_CLAUSE:SHARED_REPORT_CONCISE_CLAUSE;
}


function imperativeUnaddressedMembers(store:Store,message:RoomMessage,deliveries:readonly RoomDelivery[]):string[]{
  if(message.broadcast||message.intent==='operator'||message.intent==='close')return[];
  const unaddressed=deliveries.filter(d=>!d.addressed);
  if(!unaddressed.length)return[];
  const addressedLabels=new Set<string>();
  for(const copy of deliveries){
    if(!copy.addressed)continue;
    const recipient=store.peer(copy.peerId);
    for(const label of [roomAlias(store,message.roomId,copy.peerId),roomMemberName(recipient),hostLabel(recipient.host)]){
      if(label)addressedLabels.add(label.toLowerCase());
    }
  }
  const body=stripFencedCode(message.body);
  const matched:string[]=[];
  for(const copy of unaddressed){
    const recipient=store.peer(copy.peerId);
    const alias=roomAlias(store,message.roomId,copy.peerId);
    const labels=[...new Set([alias,roomMemberName(recipient),hostLabel(recipient.host)].filter(v=>v&&v.length>=3&&!addressedLabels.has(v.toLowerCase())))];
    const hit=labels.some(label=>{
      const esc=escapeRegex(label);
      return new RegExp(`(?:^|[.!?\\n])\\s*(?:[-*•]\\s*)?@?${esc}(?:\\s*[,:：])?\\s+(?:please|pls|can you|could you|will you)\\b`,'iu').test(body)
        ||new RegExp(`(?:^|\\n)\\s*(?:[-*•]|\\d+[.)])?\\s*@?${esc}\\s*[,:：]\\s*(?:please|pls|can you|could you|handle|investigate|trace|confirm|integrate|implement|resume)\\b`,'iu').test(body)
        ||new RegExp(`(?:^|[。！？\\n])\\s*(?:[-*•]\\s*)?@?${esc}\\s*[,:：]?\\s*(?:请(?!求)|帮(?:我|忙看|看)|麻烦|看下|看一下|查一下|跑一下|改一下|修一下)`,'iu').test(body);
    });
    if(hit&&!matched.includes(alias))matched.push(alias);
  }
  return matched;
}


function unlinkedCitedRoomIds(store:Store,message:RoomMessage):string[]{
  if(message.inReplyTo||message.intent!=='message')return[];
  const cleaned=stripCodeAndRefs(message.body);
  const tokens:string[]=[];
  for(const match of cleaned.matchAll(/\b(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{8,16})\b/gi)){
    const token=match[0]!.toLowerCase();
    if(!tokens.includes(token))tokens.push(token);
    if(tokens.length>=3)break;
  }
  if(!tokens.length)return[];
  const visibleIds=store.rooms.recentVisibleIds(message.roomId,message.senderMembershipId,128).filter(id=>id!==message.id);
  if(!visibleIds.length)return[];
  const matched:string[]=[];
  for(const token of tokens){
    const hits=visibleIds.filter(id=>id===token||id.startsWith(token));
    if(hits.length!==1)continue;
    const shortId=shortRoomMessageId(store,message.roomId,hits[0]!);
    if(!matched.includes(shortId))matched.push(shortId);
  }
  return matched;
}

function openTopicOwedLabels(store:Store,message:RoomMessage,deliveries:readonly RoomDelivery[]):string[]{
  if(!message.topicId||message.intent==='operator')return[];
  const targets=deliveries.filter(d=>d.addressed||message.broadcast).map(d=>d.peerId);
  if(!targets.length)return[];
  return store.rooms.openTopicOwedReplies(message.roomId,message.senderMembershipId,message.topicId,targets,message.inReplyTo)
    .map(entry=>`${shortRoomMessageId(store,message.roomId,entry.id)} (${roomAlias(store,message.roomId,entry.senderId)})`);
}

export class CommunicationTips {
  readonly cooperation:CooperationTips;
  constructor(private store:Store,options:ConstructorParameters<typeof CooperationTips>[1]={}){this.cooperation=new CooperationTips(store,options);}
  partnerSent(peer:Peer,message:Message):void{if(message.from===peer.id)this.cooperation.contact(peer,message,false);}
  partnerReceived(peer:Peer,message:Message):void{if(message.to===peer.id)this.cooperation.contact(peer,message,true);}
  syncTip(peer:Peer,minutes:number):string|undefined{return this.cooperation.tip(peer,minutes);}
  syncReminder(peer:Peer,minutes:number){return this.cooperation.reminder(peer,minutes);}
  recordRoom(input:RoomCommunicationTipInput):string|undefined{
    const {peer,message,deliveries,callId,turnId,unreadPending,includeUnreadTip}=input;
    if(message.senderId!==peer.id||message.senderMembershipId!==this.store.cooperationFor(peer.id)?.membershipId)return;
    const staticTips=this.store.transaction(()=>{
      const receiptKey='communicationTip:message:'+message.id;
      const receipt=this.store.setting<{tip?:string;tips?:string[]}>(receiptKey);
      if(receipt)return receipt.tips??(receipt.tip?[receipt.tip]:[]);
      const key='communicationTips:'+peer.id,state=this.store.setting<TipState>(key)??initial();
      state.membershipId=message.senderMembershipId;
      const cached=state.calls.find(row=>row.id===callId);
      if(cached)return cached.tip?cached.tip.split('\n'):[];
      const text=message.body,chars=characters(text),sample:Sample={chars:chars.length,nxref:text.includes('nxref:'),channel:'partner'};
      const sequence=state.total.samples+1;
      if(state.lastTip&&sequence-state.lastTip.sequence<=10)add(state.following[state.lastTip.kind],sample);
      const tips:string[]=[];
      const context=this.cooperation.contextKey(peer);
      const eligible=(candidate:TipKind)=>(!turnId||!state.turns.includes(turnId))&&sequence-(state.lastFired[candidate]??-10)>=10&&state.firedContext?.[candidate]!==context;
      let reuseFired=false,reportFired=false;
      const verbatim=deliberateVerbatim(text);

      if(!verbatim&&message.intent!=='operator'&&!sample.nxref&&chars.length>=300&&eligible('reuse')){
        const source=findReuse(this.store,peer,chars,message.roomId,message.id,message.senderMembershipId);
        if(source){
          const {matched}=source;
          const refId=source.kind==='msg'?shortRoomMessageId(this.store,message.roomId,source.id):source.id;
          reuseFired=true;

          tips.push(`nxbridge tip (auto match check, not judgment: ${matched} chars match ${source.kind} ${refId}; if verbatim intended, keep going): reuse -> nxref:${source.kind}:${refId} saves output tokens`);
        }
      }

      if(!verbatim&&message.intent!=='operator'&&chars.length>ROOM_LONG_MESSAGE_CHARS){
        reportFired=true;

        tips.push(`nxbridge notice: long msg (${chars.length} chars > ${ROOM_LONG_MESSAGE_CHARS}): check you followed the requirement below or had to deviate; if a mistake, follow it next time. requirement: ${longMessageRuleClause(peer)}`);
      }

      const unaddressedTargets=imperativeUnaddressedMembers(this.store,message,deliveries);
      if(unaddressedTargets.length){

        tips.push(`nxbridge tip: body appears to direct ${unaddressedTargets.join(', ')}, who ${unaddressedTargets.length>1?'are':'is'} not addressed; resend addressing them directly if action/reply is needed`);
      }

      const citedIds=unlinkedCitedRoomIds(this.store,message);
      if(citedIds.length){
        const syntax=peer.host==='claude'?'nxbridge:<member>#<id>':'in_reply_to=<id>';

        tips.push(`nxbridge tip: cites room msg ${citedIds.join(', ')} without a reply link (started a new topic); use ${syntax} to reply in that topic`);
      }

      const owedLabels=openTopicOwedLabels(this.store,message,deliveries);
      if(owedLabels.length){
        const syntax=peer.host==='claude'?'nxbridge:<sender>#<id>':'in_reply_to=<id>';

        tips.push(`nxbridge tip: open owed replies in this topic: ${owedLabels.join(', ')}; reply using ${syntax} to settle`);
      }
      if(reuseFired){
        sample.tip='reuse';state.firings.reuse++;state.lastFired.reuse=sequence;state.firedContext={...state.firedContext,reuse:context};state.lastTip={kind:'reuse',sequence};
        if(turnId){state.turns.push(turnId);state.turns=state.turns.slice(-64);}
      }
      if(reportFired){
        if(!sample.tip)sample.tip='report';
        state.firings.report++;state.lastFired.report=sequence;state.lastTip={kind:'report',sequence};
      }
      if(reuseFired||reportFired){
        this.store.event('communication.tip',{peerId:peer.id,kind:reuseFired?'reuse':'report',sequence,chars:chars.length,channel:'partner',roomId:message.roomId,tipCount:tips.length});
      }
      const joined=tips.length?tips.join('\n'):undefined;
      add(state.total,sample);state.partnerSends++;
      state.recent.push(sample);state.recent=state.recent.slice(-32);
      state.calls.push({id:callId,...(joined?{tip:joined}:{})});state.calls=state.calls.slice(-64);
      this.store.setSetting(key,state);
      this.store.setSetting(receiptKey,{...(joined?{tip:joined}:{}),...(tips.length?{tips}:{})});
      return tips;
    });

    const combined=[...staticTips];
    if(includeUnreadTip&&unreadPending&&(unreadPending.addressed>0||(unreadPending.operator??0)>0)){

      combined.push(`nxbridge tip: ${formatPendingHintLine(unreadPending)} (${unreadPending.hint})`);
    }
    return combined.length?combined.join('\n'):undefined;
  }
  record(peer:Peer,text:string,channel:Channel,callId:string,turnId?:string,excludeMessage?:string):string|undefined{
    return this.store.transaction(()=>{
      const receiptKey=excludeMessage?'communicationTip:message:'+excludeMessage:undefined,receipt=receiptKey?this.store.setting<{tip?:string}>(receiptKey):undefined;if(receipt)return receipt.tip;
      const key='communicationTips:'+peer.id,state=this.store.setting<TipState>(key)??initial();
      state.membershipId=this.store.cooperationFor(peer.id)?.membershipId??null;
      const cached=state.calls.find(row=>row.id===callId);if(cached)return cached.tip;
      const chars=characters(text),sample:Sample={chars:chars.length,nxref:text.includes('nxref:'),channel};
      const sequence=state.total.samples+1;
      if(state.lastTip&&sequence-state.lastTip.sequence<=10)add(state.following[state.lastTip.kind],sample);
      let kind:TipKind|undefined,tip:string|undefined;
      const context=this.cooperation.contextKey(peer);
      const eligible=(candidate:TipKind)=>(!turnId||!state.turns.includes(turnId))&&sequence-(state.lastFired[candidate]??-10)>=10&&state.firedContext?.[candidate]!==context;
      if(!deliberateVerbatim(text)){
        if(!sample.nxref&&chars.length>=300&&eligible('reuse')){
          const source=findReuse(this.store,peer,chars,this.store.pairFor(peer.id)?.id,excludeMessage);
          if(source){
            kind='reuse';tip=`nxbridge tip (auto match check, not judgment: ${source.matched} chars match ${source.kind} ${source.id}; if verbatim intended, keep going): reuse -> nxref:${source.kind}:${source.id} saves output tokens`;
          }
        }
        if(!tip&&channel==='partner'&&chars.length>2200&&eligible('report')){
          kind='report';tip=`nxbridge tip (auto length check, not judgment: msg ${chars.length} chars; if you intended, keep going): thorough work != thorough report: lead w/ outcome + what reader must decide/do; detail worth keeping -> notes file + path`;
        }
      }
      if(kind){sample.tip=kind;state.firings[kind]++;state.lastFired[kind]=sequence;state.firedContext={...state.firedContext,[kind]:context};state.lastTip={kind,sequence};if(turnId){state.turns.push(turnId);state.turns=state.turns.slice(-64);}this.store.event('communication.tip',{peerId:peer.id,kind,sequence,chars:chars.length,channel});}
      add(state.total,sample);if(channel==='partner')state.partnerSends++;else state.agentPrompts++;
      state.recent.push(sample);state.recent=state.recent.slice(-32);state.calls.push({id:callId,...(tip?{tip}:{})});state.calls=state.calls.slice(-64);
      this.store.setSetting(key,state);if(receiptKey)this.store.setSetting(receiptKey,{...(tip?{tip}:{})});return tip;
    });
  }
  summary(peerId:string):Record<string,unknown>|undefined{
    const state=this.store.setting<TipState>('communicationTips:'+peerId);if(!state)return;
    const values=state.recent.map(s=>s.chars).sort((a,b)=>a-b),{total,partnerSends,agentPrompts,firings,following,recent}=state;
    return{total,partnerSends,agentPrompts,firings,following,recent,window:{samples:values.length,median:values[Math.floor((values.length-1)/2)],p90:values[Math.ceil(values.length*.9)-1]},scope:'original Unicode characters; following=up to 10 subsequent send/Agent calls after latest tip; recent=last 32; matching=recent 128 pair messages + 128 own completed agents, up to 4M source characters'};
  }
}
