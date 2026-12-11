import {open} from 'node:fs/promises';

export interface BlockingWindow {
  key:string;
  resetsAt?:number;
  label?:string;
}

export interface ResetEvidence {
  resetsAt:number;
  precision:'exact'|'minute';
  source:string;
  windows?:BlockingWindow[];
  windowLabel?:string;
  modelGroup?:string;
  bucketKey?:string;
  alternativeModels?:string[];
  alternativeGroups?:{name:string;remainingPct:number}[];
}

export const resetTimestamp=(value:unknown,now:number):number|undefined=>
  typeof value==='number'&&Number.isSafeInteger(value)&&value>0&&value<=now+35*86400000?value:undefined;

const months='Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const monthPattern=months.join('|');
const timePattern='(\\d{1,2})(?::([0-5]\\d))?\\s*(am|pm)';
const wallClock=new RegExp('^(?:('+monthPattern+') (\\d{1,2})(?:st|nd|rd|th)?(?:, (\\d{4}))?,? )?'+timePattern+'$','i');


export function parseProviderClock(value:string,now:number,zone?:string):number|undefined{
  const match=wallClock.exec(value);
  if(!match)return;
  const [,month,day,year,hour,minute,period]=match;
  if(+hour!<1||+hour!>12)return;
  try{
    const format=new Intl.DateTimeFormat('en-US',{timeZone:zone,year:'numeric',month:'numeric',day:'numeric',
      hour:'numeric',minute:'numeric',hourCycle:'h23'});
    const wall=(date:number)=>{
      const p=Object.fromEntries(format.formatToParts(date).map(part=>[part.type,Number(part.value)]));
      return Date.UTC(p.year!,p.month!-1,p.day!,p.hour,p.minute);
    };
    const today=new Date(wall(now)),target=Date.UTC(year?+year:today.getUTCFullYear(),
      month?months.findIndex(m=>m.toLowerCase()===month.toLowerCase()):today.getUTCMonth(),
      day?+day:today.getUTCDate(),+hour!%12+(period!.toLowerCase()==='pm'?12:0),minute?+minute:0);
    if(day&&new Date(target).getUTCDate()!==+day)return;
    const offsets=new Set([target-86400000,target,target+86400000].map(at=>wall(at)-at));
    const matches=[...offsets].map(offset=>target-offset).filter(at=>wall(at)===target);
    return matches.length===1&&matches[0]!>now?resetTimestamp(matches[0],now):undefined;
  }catch{return undefined;}
}

const seconds=(value:unknown,now:number)=>typeof value==='number'&&Number.isSafeInteger(value)?resetTimestamp(value*1000,now):undefined;
const iso=(value:unknown,now:number)=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)?
  resetTimestamp(Date.parse(value),now):undefined;
function latest(windows:BlockingWindow[],source:string,extras:Partial<ResetEvidence>={}):ResetEvidence|undefined{
  const last=windows.filter(w=>w.resetsAt!==undefined).sort((a,b)=>b.resetsAt!-a.resetsAt!)[0];
  if(last)return{precision:'exact',source,windows,resetsAt:last.resetsAt!,windowLabel:last.label,...extras};
}

const claudeRejected=(row:any)=>row?.apiErrorIsTransient===true||row?.api_error_is_transient===true||
  ['overloaded','server_error','authentication_failed','invalid_request','model_not_found'].includes(row?.error)||
  [400,401,403,404,409].includes(row?.apiErrorStatus??row?.api_error_status)||(row?.apiErrorStatus??row?.api_error_status)>=500||
  /not your usage limit/i.test(typeof row?.error_details==='string'?row.error_details:'');
const claudeLabel=(key:string)=>key==='five_hour'?'5h':key.startsWith('seven_day')?'weekly':key;
export function claudeStructuredReset(row:any,now:number,source:string):ResetEvidence|undefined{
  if(claudeRejected(row))return;
  const api=row?.api_error??row?.apiError;
  const info=row?.quotaLimits??row?.rate_limit_info??row?.api_error_params?.rate_limit_info;
  if(!info||info.dailyCapPaused===true||info.status!=='rejected'&&api!=='usage_limit_reached')return;
  const spend=row?.error==='billing_error'||info.rateLimitType==='overage'||info.overageDisabledReason==='org_spend_cap_reached';
  const resetsAt=seconds(spend?info.overageResetsAt:info.resetsAt,now);
  if(resetsAt===undefined)return;
  const key=typeof info.rateLimitType==='string'&&/^[a-z_]{1,48}$/.test(info.rateLimitType)?info.rateLimitType:'rate_limit';
  return latest([{key,resetsAt,label:spend?'spend_limit':claudeLabel(key)}],source,
    {bucketKey:/^seven_day_(opus|sonnet)$/.test(key)?key:undefined});
}

export function claudeTextReset(value:unknown,now:number):ResetEvidence|undefined{
  if(typeof value!=='string')return;
  const match=/^You've hit your (session|weekly) limit · resets ([^()\r\n]+) \(([A-Za-z0-9_+./-]+)\)$/.exec(value.trim());
  if(!match)return;
  const resetsAt=parseProviderClock(match[2]!,now,match[3]);
  if(resetsAt!==undefined)return{resetsAt,precision:'minute',source:'claude_text_fallback',windowLabel:match[1]==='session'?'5h':'weekly'};
}

export function claudeMeasureReset(rateLimits:unknown,now:number):ResetEvidence|undefined{
  if(!Array.isArray(rateLimits))return;
  return latest(rateLimits.flatMap(item=>{
    const key=item?.type??item?.rateLimitType??item?.id;
    if(typeof key!=='string'||!/^[\w-]{1,48}$/.test(key)||!(item.percentUsed>=100))return [];
    return [{key,resetsAt:iso(item.resetsAt,now),label:claudeLabel(key)}];
  }),'claude_mod_usage');
}

export function claudeMeasureHealthy(rateLimits:unknown,windows:readonly BlockingWindow[]):boolean{
  return Array.isArray(rateLimits)&&windows.length>0&&windows.every(window=>rateLimits.some(item=>
    (item?.type??item?.rateLimitType??item?.id)===window.key&&typeof item.percentUsed==='number'&&item.percentUsed>=0&&item.percentUsed<100));
}

interface ClaudeTranscriptReset {reset?:ResetEvidence;disqualified?:true}
export async function readClaudeReset(file:string,sessionId:string,at:number):Promise<ClaudeTranscriptReset>{
  const fd=await open(file,'r').catch(()=>undefined);if(!fd)return{};
  try{
    const {size}=await fd.stat(),start=Math.max(0,size-256*1024),buffer=Buffer.alloc(size-start);
    const {bytesRead}=await fd.read(buffer,0,buffer.length,start);
    const rows=buffer.subarray(0,bytesRead).toString('utf8').split(/\r?\n/);
    if(start)rows.shift();
    for(const line of rows.reverse()){
      const row=JSON.parse(line||'null');
      if(row?.type!=='assistant'&&row?.type!=='user')continue;
      if(row.sessionId!==sessionId||row.isSidechain===true||row.type!=='assistant')return{};
      const when=Date.parse(row.timestamp);
      if(!Number.isFinite(when)||Math.abs(when-at)>30000||!row.isApiErrorMessage&&row.apiError!=='usage_limit_reached')return{};
      if(claudeRejected(row)||row.quotaLimits?.dailyCapPaused===true||row.api_error_params?.rate_limit_info?.dailyCapPaused===true)
        return {disqualified:true};
      return {reset:claudeStructuredReset(row,at,'claude_transcript_quota_limits')};
    }
    return{};
  }catch{return{};}finally{await fd.close();}
}

interface CodexWindow {usedPercent?:number;windowDurationMins?:number;resetsAt?:number;remainingPercent?:number}
export interface CodexRates {
  limitId?:string;limitName?:string;normalModelSlug?:string;primary?:CodexWindow;secondary?:CodexWindow;
  individualLimit?:CodexWindow;rateLimitReachedType?:string;spendControlReached?:boolean;
}
export function codexRates(raw:any):CodexRates{
  if(!raw||typeof raw!=='object')return{};
  const string=(name:string,wire:string)=>typeof(raw[name]??raw[wire])==='string'&&(raw[name]??raw[wire]).length<=100?raw[name]??raw[wire]:undefined;
  const window=(part:any)=>{
    if(!part||typeof part!=='object')return;
    const number=(name:string,wire:string)=>Number.isSafeInteger(part[name]??part[wire])?part[name]??part[wire]:undefined;
    return{usedPercent:number('usedPercent','used_percent'),windowDurationMins:number('windowDurationMins','window_minutes'),
      resetsAt:number('resetsAt','resets_at'),remainingPercent:number('remainingPercent','remaining_percent')};
  };
  return{limitId:string('limitId','limit_id'),limitName:string('limitName','limit_name'),normalModelSlug:string('normalModelSlug','normal_model_slug'),
    primary:window(raw.primary),secondary:window(raw.secondary),individualLimit:window(raw.individualLimit??raw.individual_limit),
    rateLimitReachedType:string('rateLimitReachedType','rate_limit_reached_type'),
    spendControlReached:typeof(raw.spendControlReached??raw.spend_control_reached)==='boolean'?raw.spendControlReached??raw.spend_control_reached:undefined};
}

const defined=<T extends object>(value:T):Partial<T>=>Object.fromEntries(Object.entries(value).filter(([,v])=>v!==undefined)) as Partial<T>;
export function mergeCodexRates(prior:CodexRates|undefined,next:CodexRates):CodexRates{
  const out={...prior,...defined(next)};
  for(const slot of ['primary','secondary','individualLimit'] as const){
    const window=next[slot],previous=prior?.[slot];
    if(window)out[slot]={...(window.windowDurationMins===undefined||window.windowDurationMins===previous?.windowDurationMins?previous:undefined),...defined(window)};
  }
  return out;
}

function codexWindows(value:CodexRates,now:number){
  const id=value.limitId??'codex';
  return (['primary','secondary','individualLimit'] as const).flatMap(slot=>{
    const w=value[slot],mins=w?.windowDurationMins,individual=slot==='individualLimit';
    if(!w||!individual&&!(typeof mins==='number'&&mins>0))return [];
    const used=individual?(w.remainingPercent===undefined?undefined:100-w.remainingPercent):w.usedPercent;
    const label=individual?'individual':mins!<=360?'5h':mins!>=10000?'weekly':mins+'m';
    return [{key:id+':'+(individual?'individual':mins),label,used,resetsAt:seconds(w.resetsAt,now)}];
  });
}

export const codexSpendStopped=(rates:CodexRates|undefined):boolean=>
  rates?.spendControlReached===true||rates?.rateLimitReachedType?.endsWith('_credits_depleted')===true;

export function codexHealthy(raw:CodexRates,pause:ResetEvidence,now:number):boolean{
  if(!raw.limitId||codexSpendStopped(raw))return false;
  const windows=codexWindows(raw,now);
  return !!pause.windows?.length&&pause.windows.every(blocked=>{
    const matching=windows.filter(window=>window.key===blocked.key);
    return matching.length>0&&matching.every(window=>window.used!==undefined&&window.used>=0&&window.used<100);
  });
}

export function codexReset(error:any,rates:CodexRates|undefined,now:number,zone?:string):ResetEvidence|undefined{
  if((error?.codexErrorInfo??error?.codex_error_info)!=='usageLimitExceeded')return;
  const message=typeof error.message==='string'?error.message:'';
  if(/^(?:Quota exceeded|Your workspace is out of credits|You hit your spend cap)|usage not included/i.test(message)||
    codexSpendStopped(rates))return;
  if(rates){
    const windows=codexWindows(rates,now).filter(window=>window.used!==undefined&&window.used>=100)
      .map(({key,resetsAt,label})=>({key,resetsAt,label}));
    const reset=latest(windows,'codex_rate_limits_snapshot',{bucketKey:rates.normalModelSlug});
    if(reset)return reset;
  }
  const match=/\btry again at ([A-Za-z0-9,: ]+)\.$/i.exec(message);
  if(!match)return;
  const resetsAt=parseProviderClock(match[1]!,now,zone);
  if(resetsAt!==undefined)return{resetsAt,precision:'minute',source:'codex_error_text_fallback'};
}

const groupModels=(value:unknown):string[]=>typeof value==='string'?
  [...value.matchAll(/\b(?:gemini|claude|gpt|o[134])(?:[- .][a-z0-9]+)+/gi)].map(match=>match[0].toLowerCase().replace(/[ .]+/g,'-')):[];
const groupModel=(value:string)=>value.toLowerCase().replace(/^models\//,'').replace(/[ .]+/g,'-');
function agyGroupMatches(group:any,model:string):boolean{
  const models=Array.isArray(group?.models)?group.models.filter((value:unknown):value is string=>typeof value==='string').map(groupModel):groupModels(group?.description);
  return models.includes(groupModel(model));
}

export function agyUsageReset(value:any,model:string,now:number):{reset:ResetEvidence;alternativeModels:string[]}|undefined{
  const groups=value?.command?.data?.groups;
  if(!Array.isArray(groups))return;
  const matches=groups.filter(group=>agyGroupMatches(group,model));
  if(matches.length!==1)return;
  const group=matches[0];
  if(!Array.isArray(group.buckets)||typeof group.name!=='string')return;
  const windows:BlockingWindow[]=group.buckets.flatMap((bucket:any)=>{
    if(typeof bucket.id!=='string'||typeof bucket.remaining_fraction!=='number'||bucket.remaining_fraction>0)return [];
    return [{key:bucket.id,resetsAt:iso(bucket.reset_time,now),label:['5h','weekly'].includes(bucket.window)?bucket.window:undefined}];
  });
  const alternatives=groups.filter(other=>other!==group&&typeof other?.name==='string'&&Array.isArray(other.buckets)&&other.buckets.length>0&&
    other.buckets.every((bucket:any)=>bucket.remaining_fraction>0&&bucket.remaining_fraction<=1));
  const reset=latest(windows,'agy_usage_cli',{modelGroup:group.name.slice(0,100),bucketKey:group.name.slice(0,100),
    alternativeGroups:alternatives.map(other=>({name:other.name.slice(0,100),remainingPct:Math.floor(Math.min(...other.buckets.map((bucket:any)=>bucket.remaining_fraction))*100)}))});
  if(reset)return {reset,alternativeModels:alternatives.flatMap(other=>
    Array.isArray(other.models)?other.models.filter((v:unknown):v is string=>typeof v==='string').map(groupModel):groupModels(other.description))};
}

export const agyOutsideBucket=(model:string|undefined,alternatives:readonly string[]|undefined)=>
  !!model&&alternatives?.includes(groupModel(model))===true;
