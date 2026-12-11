


export function observeRateLimits(context,limits,at){
  if(!context||!Array.isArray(limits))return;
  context.claudeRateLimits={at,windows:limits.filter(limit=>typeof limit?.kind==='string'&&limit.kind&&Number.isFinite(limit.percentUsed)).slice(0,8).map(limit=>({
    type:limit.kind.slice(0,64),percentUsed:limit.percentUsed,
    ...(typeof limit.resetsAt==='string'&&Number.isFinite(Date.parse(limit.resetsAt))?{resetsAt:limit.resetsAt.slice(0,64)}:{}),
  }))};
  if(context.nativeHealth)context.nativeHealth.claudeRateLimits=context.claudeRateLimits;
}

export function startProgress(context,turnId,nativeStart=true){
  const now=Date.now();
  if(nativeStart&&turnId&&context.nativeHealth?.turnId===turnId)return;
  context.nativeHealth={turnId:turnId??context.sessionId+':'+now,lastProgressAt:now,lastEventAt:now,state:'running',tools:[],source:'native-mod',
    ...(context.claudeRateLimits?{claudeRateLimits:context.claudeRateLimits}:{}),
    ...(nativeStart&&turnId?{deliveryTurn:{kind:'working',at:now}}:{})};

  context.nativeBackground={observedAt:now};
}
export function progress(context,turnId,kind,toolId,work=true){
  if(!context.nativeHealth)startProgress(context,turnId,false);
  const value=context.nativeHealth;if(turnId&&value.turnId!==turnId)return;
  const now=Date.now();value.lastEventAt=now;
  if(kind==='tool_start'&&toolId)value.tools=[...new Set([...value.tools,toolId])];
  if(kind==='tool_end'&&toolId)value.tools=value.tools.filter(id=>id!==toolId);
  if(kind==='ready'||kind==='paused'||kind==='failed'){
    value.state=(kind==='failed'||(value.state==='failed'&&kind!=='paused'))?'failed':'ready';
    if(kind!=='ready'||value.state==='failed')delete value.deliveryTurn;
    else if(turnId&&value.deliveryTurn?.kind==='working')value.deliveryTurn={kind:'completed',at:now};
    value.completion=kind==='paused'?'interrupted':kind==='failed'?'failed':'completed';value.tools=[];delete value.retry;
  }
  else if(kind==='human')value.state='needsHuman';
  else if(work){
    if(turnId&&!value.completion&&(!['tool_start','tool_end'].includes(kind)||toolId))value.deliveryTurn={kind:'working',at:now};
    value.lastProgressAt=now;value.observedProgressAt=now;value.state='running';delete value.retry;
  }
}
export function streamProgress(context,turnId,chunk){

  if((['text','thinking'].includes(chunk?.kind)&&chunk.text?.length)||(chunk?.kind==='input'&&chunk.json?.length)||chunk?.kind==='tool')progress(context,turnId,'progress');
  const event=chunk?.type==='stream_event'?chunk.event:chunk;
  if(chunk?.type==='system'&&chunk.subtype==='api_retry'){
    if(!context.nativeHealth)startProgress(context,turnId,false);
    const value=context.nativeHealth;if(turnId&&value.turnId!==turnId)return;
    value.lastEventAt=Date.now();value.state='networkRetrying';value.retry={message:'Claude 原生 API 重试',since:value.retry?.since??Date.now()};return;
  }
  if(['content_block_start','content_block_delta','assistant'].includes(event?.type))progress(context,turnId,'progress');
}
