



export function providerCause(r:{kind?:string;statusCode?:number}):{zh:string;en:string}{
  const code=r.statusCode?`返回 ${r.statusCode}`:'',status=r.statusCode?String(r.statusCode):'';
  if(r.kind==='auth')return{zh:`模型服务拒绝了登录凭据（${code||'认证失败'}）`,en:`model service rejected the credentials (${status||'auth failed'})`};
  if(r.kind==='quota')return{zh:`模型服务限流或额度不足（${code||'限流'}）`,en:`model service rate-limited or out of quota (${status||'rate limit'})`};
  if(r.kind==='timeout')return{zh:'模型服务请求超时',en:'model service request timed out'};
  if(r.kind==='network')return{zh:'连不上模型服务',en:"can't reach the model service"};
  if(r.kind==='request')return{zh:'模型请求失败',en:'model request failed'};
  return(r.statusCode??0)>=500?{zh:`模型服务暂时不可用（${code}）`,en:`model service temporarily unavailable (${status})`}
    :{zh:`模型服务拒绝了请求（${code||'请求失败'}）`,en:`model service refused the request (${status||'request failed'})`};
}
