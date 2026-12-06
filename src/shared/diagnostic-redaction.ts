const HIDDEN='[已隐藏]';
const URL_TEXT=/\b[a-z][a-z\d+.-]{0,31}:\/\/[^\s<>"'`]+/gi;
const CREDENTIAL=/(?:^|_)(?:auth(?:orization)?(?:_?token)?|(?:access|bearer|refresh)_?token|token|password|passwd|(?:client_?)?secret|(?:private|api|access|session)_?key|credential|cookie)s?(?:_|$)/;
const HEADER=/\b((?:proxy-)?authorization|(?:set-)?cookie)(["']?[ \t]*[:=][ \t]*)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\r\n]*?(?=["'][ \t]*(?:[,}\]]|$)|\r?$))/gim;
const FIELD=/\b([a-z][\w.-]{0,95})(["']?[ \t]*[:=][ \t]*)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|\[已隐藏\]|[^\s,;&"'{}\]]+)/gi;
const BEARER=/\b(Bearer)[ \t]+[a-z\d._~+/=-]+/gi;
const API_KEY_ERROR=/(\b(?:api[ -]key|access token) (?:provided|used)[ \t]*:[ \t]*)[^\s,;"']+/gi;
const credentialName=(name:string)=>CREDENTIAL.test(name.replace(/([a-z\d])([A-Z])/g,'$1_$2').toLowerCase().replaceAll('-','_'));
const privateConfig=(name:string)=>name.split(/[.[\]"']/).some(part=>credentialName(part)||/^(?:env|(?:http|env_http)[-_]headers|headers|settings)$/i.test(part));
type Remember=(value:string)=>void;
const privateQuery=(name:string)=>credentialName(name)||/^key$|(?:^|[-_])sig(?:nature)?$/i.test(name);

function hiddenValue(value:string,remember?:Remember):string{
  const quote=value.startsWith('"')?'"':value.startsWith("'")?"'":'';
  const quoted=!!quote&&value.endsWith(quote);
  remember?.(quoted?value.slice(1,-1):value);
  return quoted?quote+HIDDEN+quote:HIDDEN;
}

function redactUrl(value:string,remember?:Remember):string{
  let url:URL;
  try{url=new URL(value);}catch{

    const query=value.indexOf('?');
    return value.slice(value.indexOf('://')+3).split(/[/?#]/,1)[0]?.includes('@')||
      query!==-1&&[...new URLSearchParams(value.slice(query+1)).keys()].some(privateQuery)?HIDDEN:value;
  }
  let changed=false;
  if(url.username||url.password){
    for(const part of [url.username,url.password])if(part){
      remember?.(part);
      try{remember?.(decodeURIComponent(part));}catch{                       }
    }
    url.username=HIDDEN;
    if(url.password)url.password=HIDDEN;
    changed=true;
  }
  for(const key of new Set(url.searchParams.keys()))if(privateQuery(key)){
    for(const secret of url.searchParams.getAll(key))remember?.(secret);
    url.searchParams.set(key,HIDDEN);changed=true;
  }
  return changed?url.href.replaceAll(encodeURIComponent(HIDDEN),HIDDEN):value;
}

export function redactDiagnosticText(value:string,remember?:Remember):string{
  return value.replace(URL_TEXT,match=>redactUrl(match,remember))
    .replace(HEADER,(_whole,key:string,separator:string,secret:string)=>{
      remember?.(secret.replace(/^["']?(?:Bearer|Basic)[ \t]+/i,'').replace(/["']$/,''));
      return key+separator+hiddenValue(secret,remember);
    })
    .replace(FIELD,(whole,key:string,separator:string,secret:string)=>key.split('.').some(credentialName)?key+separator+hiddenValue(secret,remember):whole)
    .replace(BEARER,(match,scheme:string)=>{remember?.(match.slice(scheme.length).trim());return scheme+' '+HIDDEN;})
    .replace(API_KEY_ERROR,(match,prefix:string)=>{remember?.(match.slice(prefix.length));return prefix+HIDDEN;});
}


export function redactCommand(args:readonly string[],remember?:Remember):string[]{
  let next:'hide'|'config'|undefined,env=false;
  const hide=(value:string)=>{if(remember)redactDiagnosticText(value,remember);return hiddenValue(value,remember);};
  const config=(value:string)=>{
    const equals=value.indexOf('=');
    return equals>0&&privateConfig(value.slice(0,equals))?value.slice(0,equals+1)+hide(value.slice(equals+1)):redactDiagnosticText(value,remember);
  };
  return args.map(arg=>{
    const pending=next;next=undefined;
    if(pending==='config')return config(arg);
    const flag=/^--?([a-z][\w-]*)(?:=([\s\S]*))?$/i.exec(arg);
    const secretFlag=flag&&(credentialName(flag[1]!)||/^(?:(?:extra-|http-)?headers?|proxy|proxy-user|user|settings)$/i.test(flag[1]!)||/^-[HuU](?:=|$)/.test(arg));
    if(pending==='hide'){
      if(secretFlag&&flag[2]===undefined)next='hide';
      return hide(arg);
    }
    if(secretFlag){
      if(flag[2]!==undefined)return arg.slice(0,arg.indexOf('=')+1)+hide(flag[2]);
      next='hide';return arg;
    }
    if(arg.startsWith('-H')&&arg.length>2){const value=arg.slice(arg[2]==='='?3:2);return arg.slice(0,arg.length-value.length)+hide(value);}
    if(arg==='-c'||arg==='--config'){next='config';return arg;}
    if(arg.startsWith('-c='))return '-c='+config(arg.slice(3));
    if(arg.startsWith('--config='))return '--config='+config(arg.slice(9));
    if(/(?:^|[\\/])env(?:\.exe)?$/i.test(arg)){env=true;return arg;}
    const assignment=/^([a-z_]\w*)=/i.exec(arg);
    if(assignment&&(env||credentialName(assignment[1]!))){
      return assignment[0]+hide(arg.slice(assignment[0].length));
    }
    if(!arg.startsWith('-'))env=false;
    return redactDiagnosticText(arg,remember);
  });
}


export function commandDiagnostics(args:readonly string[],env:NodeJS.ProcessEnv){
  const values=new Set<string>();
  const remember=(value:string)=>{
    if(value.length<4||value===HIDDEN||values.has(value))return;
    values.add(value);
    if(!value.startsWith('{')&&!value.startsWith('['))return;
    let parsed:unknown;try{parsed=JSON.parse(value);}catch{return;}
    const pending=[parsed];
    while(pending.length){const part=pending.pop();if(typeof part==='string'&&part.length>=4&&part!==HIDDEN)values.add(part);else if(part&&typeof part==='object')for(const nested of Object.values(part))pending.push(nested);}
  };
  const command=redactCommand(args,remember);
  for(const [key,value] of Object.entries(env))if(value){
    if(credentialName(key))remember(value);
    else if(/(?:^|_)headers?$/i.test(key)){remember(value);redactDiagnosticText(value,remember);}
    else if(value.includes('://'))value.replace(URL_TEXT,match=>redactUrl(match,remember));
  }
  const ordered=[...values].sort((a,b)=>b.length-a.length);
  const text=(value:string)=>{
    let clean=redactDiagnosticText(value);
    for(const secret of ordered)clean=clean.replaceAll(secret,HIDDEN);
    return clean;
  };
  return {command:command.map(text),text};
}


export function redactDiagnosticView<T>(value:T):T{
  const visit=(item:unknown,key=''):unknown=>{
    if(typeof item==='string'){
      if(key==='body')return item;
      return /(?:error|failure|details?|stderr|stdout|message|reason)$/i.test(key)?redactDiagnosticText(item):item.includes('://')?item.replace(URL_TEXT,match=>redactUrl(match)):item;
    }
    if(Array.isArray(item))return key==='command'&&item.every(row=>typeof row==='string')?redactCommand(item):item.map(row=>visit(row,key));
    if(item&&typeof item==='object'&&(Object.getPrototypeOf(item)===Object.prototype||Object.getPrototypeOf(item)===null))return Object.fromEntries(Object.entries(item).map(([field,entry])=>[field,visit(entry,field)]));
    return item;
  };
  return visit(value) as T;
}
