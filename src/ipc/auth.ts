import {createCipheriv,createDecipheriv,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {BridgeError} from '../shared/errors.js';

const protocol='nxbridge-ipc-v1';
const nonce=()=>randomBytes(32).toString('hex');
const hex=(value:unknown,length:number):value is string=>typeof value==='string'&&new RegExp('^[a-f0-9]{'+length+'}$').test(value);
export const IPC_AUTH_LINE=4096;
export const ipcAuthScope=(address:string)=>process.platform==='win32'?address.toLowerCase():address;
export const ipcAuthFailure=(submitted=false)=>Object.assign(new BridgeError('ipc_auth_failed',submitted?'本地通信响应校验失败；请求可能已提交，执行结果尚未确认，请先核对结果，勿直接重试。':'无法核验本地协调器身份，未发送令牌或业务请求。'),{uncertain:submitted,phase:submitted?'enqueue':'prepare'});
const equal=(left:string,right:string)=>Buffer.byteLength(left)===Buffer.byteLength(right)&&timingSafeEqual(Buffer.from(left),Buffer.from(right));
function object(line:string):Record<string,unknown>{
  let value:unknown;try{value=JSON.parse(line);}catch{throw ipcAuthFailure();}
  if(!value||typeof value!=='object'||Array.isArray(value))throw ipcAuthFailure();
  return value as Record<string,unknown>;
}
const proof=(secret:string,scope:string,purpose:string,client:string,server:string)=>createHmac('sha256',secret).update(protocol+'\0'+scope+'\0'+purpose+'\0'+client+'\0'+server).digest('hex');


export class IpcCipher {
  private sent=0;
  private received=0;
  private outgoing:Buffer;
  private incoming:Buffer;
  constructor(secret:string,client:string,server:string,role:'client'|'server',scope='local-rpc'){
    const key=(direction:string)=>Buffer.from(proof(secret,scope,'data-'+direction,client,server),'hex');
    this.outgoing=key(role);this.incoming=key(role==='client'?'server':'client');
  }
  private iv(sequence:number):Buffer{const bytes=Buffer.alloc(12);bytes.writeBigUInt64BE(BigInt(sequence),4);return bytes;}
  encode(text:string):string{
    if(this.sent===Number.MAX_SAFE_INTEGER)throw ipcAuthFailure();
    const n=++this.sent,cipher=createCipheriv('aes-256-gcm',this.outgoing,this.iv(n));
    const bytes=Buffer.concat([cipher.update(text,'utf8'),cipher.final()]);
    return JSON.stringify({n,data:bytes.toString('base64'),tag:cipher.getAuthTag().toString('hex')});
  }
  decode(frame:Record<string,unknown>):string{
    if(!Number.isSafeInteger(frame.n)||frame.n!==this.received+1||typeof frame.data!=='string'||!hex(frame.tag,32))throw ipcAuthFailure();
    try{
      const decipher=createDecipheriv('aes-256-gcm',this.incoming,this.iv(frame.n as number));decipher.setAuthTag(Buffer.from(frame.tag,'hex'));
      const bytes=Buffer.concat([decipher.update(Buffer.from(frame.data,'base64')),decipher.final()]);
      this.received++;return bytes.toString('utf8');
    }catch{throw ipcAuthFailure();}
  }
}

export class IpcClientAuth {
  private client=nonce();
  private server?:string;
  private cipher?:IpcCipher;
  ready=false;
  constructor(private secret:string,private scope='local-rpc'){}
  hello():string{return JSON.stringify({auth:'hello',protocol,nonce:this.client});}
  receive(line:string):{reply?:string;payload?:string}{
    const frame=object(line);
    if(this.ready)return{payload:this.cipher!.decode(frame)};
    if(!this.server){
      if(frame.auth!=='challenge'||frame.protocol!==protocol||frame.client!==this.client||!hex(frame.nonce,64)||!hex(frame.proof,64)||!equal(frame.proof,proof(this.secret,this.scope,'server',this.client,frame.nonce)))throw ipcAuthFailure();
      this.server=frame.nonce;this.cipher=new IpcCipher(this.secret,this.client,this.server,'client',this.scope);
      return{reply:JSON.stringify({auth:'proof',proof:proof(this.secret,this.scope,'client',this.client,this.server)})};
    }
    if(frame.auth!=='ready'||!hex(frame.proof,64)||!equal(frame.proof,proof(this.secret,this.scope,'ready',this.client,this.server)))throw ipcAuthFailure();
    this.ready=true;return{};
  }
  encode(text:string):string{if(!this.ready)throw ipcAuthFailure();return this.cipher!.encode(text);}
}

export class IpcServerAuth {
  private client?:string;
  private server?:string;
  private cipher?:IpcCipher;
  private mode:'new'|'proof'|'secure'|'legacy'='new';
  get ready():boolean{return this.mode==='secure'||this.mode==='legacy';}
  get legacy():boolean{return this.mode==='legacy';}
  constructor(private secret:string,private legacyAccess?:{secret:string;admit:()=>boolean},private scope='local-rpc'){}
  receive(line:string,maxMessage=Infinity):{reply?:string;message?:Record<string,unknown>}{
    const frame=object(line);
    if(this.mode==='secure'){const plain=this.cipher!.decode(frame);if(plain.length>maxMessage)throw ipcAuthFailure();return{message:object(plain)};}
    if(this.mode==='new'&&frame.auth==='hello'){
      if(line.length>IPC_AUTH_LINE||frame.protocol!==protocol||!hex(frame.nonce,64))throw ipcAuthFailure();
      this.client=frame.nonce;this.server=nonce();this.mode='proof';
      return{reply:JSON.stringify({auth:'challenge',protocol,client:this.client,nonce:this.server,proof:proof(this.secret,this.scope,'server',this.client,this.server)})};
    }
    if(this.mode==='proof'){
      if(frame.auth!=='proof'||!hex(frame.proof,64)||!equal(frame.proof,proof(this.secret,this.scope,'client',this.client!,this.server!)))throw ipcAuthFailure();
      this.cipher=new IpcCipher(this.secret,this.client!,this.server!,'server',this.scope);this.mode='secure';
      return{reply:JSON.stringify({auth:'ready',proof:proof(this.secret,this.scope,'ready',this.client!,this.server!)})};
    }

    if(line.length>maxMessage||!this.legacyAccess||typeof frame.token!=='string'||!equal(frame.token,this.legacyAccess.secret)||this.mode==='new'&&!this.legacyAccess.admit())throw ipcAuthFailure();
    this.mode='legacy';return{message:frame};
  }
  encode(text:string):string{if(!this.ready)throw ipcAuthFailure();return this.mode==='secure'?this.cipher!.encode(text):text;}
}
