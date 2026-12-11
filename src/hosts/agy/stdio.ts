import type {ChildProcess} from 'node:child_process';
import {TextDecoder} from 'node:util';
import {closeContainedCommand, spawnContainedCommand} from '../../process/contained-command.js';
import {DeliveryError} from '../../shared/errors.js';
import {imageAdmissionRejection,type ImageAdmissionRejection} from '../../shared/image-admission.js';
import type {PermissionClass} from '../../types.js';
import {prependWindowsSystem32} from './hook-bundle.js';

type RpcId = string | number;
export type AgyObject = Record<string, unknown>;
export const rpcObject = (value: unknown): AgyObject | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as AgyObject : undefined;

const MAX_FRAME = 32 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
const isId = (value: unknown): value is RpcId => typeof value === 'string' || Number.isSafeInteger(value);
const disconnected = () => new DeliveryError('agy_disconnected', 'AGY ACP 连接已断开。', true);

const quotaCodes=new Set(['429','RESOURCE_EXHAUSTED','QUOTA_EXCEEDED','RATE_LIMIT_EXCEEDED','USER_RATE_LIMIT_EXCEEDED',
  'DAILY_LIMIT_EXCEEDED','TOO_MANY_REQUESTS','INSUFFICIENT_QUOTA']);
const authCodes=new Set(['401','UNAUTHENTICATED','AUTHENTICATION_REQUIRED','API_KEY_INVALID','INVALID_API_KEY',
  'KEY_INVALID','API_KEY_EXPIRED','ACCESS_TOKEN_EXPIRED','INVALID_TOKEN']);
const statusName=(value:unknown):string=>typeof value==='string'||typeof value==='number'?
  String(value).trim().replace(/([a-z0-9])([A-Z])/g,'$1_$2').toUpperCase():'';
const imageStatuses:Record<string,number>={INVALID_ARGUMENT:400,UNSUPPORTED_MEDIA_TYPE:415,UNPROCESSABLE_ENTITY:422};
const publicProviderStatuses=new Set([...quotaCodes,...authCodes,'MODEL_NOT_FOUND','NOT_FOUND','PERMISSION_DENIED',
  'UNAVAILABLE','INTERNAL','UNKNOWN','DEADLINE_EXCEEDED','MODEL_CAPACITY_EXHAUSTED','PREFILL_QUEUE_OVERLOADED',
  'GEMINI_ENTERPRISE_USER_QUOTA_EXHAUSTED','INVALID_ARGUMENT','UNSUPPORTED_MEDIA_TYPE','UNPROCESSABLE_ENTITY']);

export interface AgyProviderError {
  code:'agy_quota'|'agy_spend_cap'|'agy_login_required'|'agy_model_not_found'|'agy_permission_denied'|'agy_provider_error';
  httpStatus?:number;
  upstreamStatus?:string;
  model?:string;
  modelExplicit?:true;
  authNeedsLogin?:true;
  retryAfterMs?:number;
}

function retryDuration(value:unknown):number|undefined{
  const data=rpcObject(value);
  const seconds=typeof value==='string'&&/^\d+(?:\.\d+)?s$/.test(value)?Number(value.slice(0,-1)):
    data&&/^\d+$/.test(String(data.seconds??''))?Number(data.seconds)+Number(data.nanos??0)/1e9:undefined;
  if(seconds!==undefined&&seconds>0&&seconds<=35*86400)return Math.ceil(seconds*1000);
}

function agyRetryDelay(details:AgyObject|undefined,upstream:AgyObject|undefined):number|undefined{
  const entries=[details,upstream,...[details?.details,upstream?.details].flatMap(value=>Array.isArray(value)?value:[])];
  const delays=entries.flatMap(value=>{
    const row=rpcObject(value),headers=rpcObject(row?.headers),meta=rpcObject(row?.metadata);
    const retryAfter=headers?.['Retry-After']??headers?.['retry-after'];
    const delay=retryDuration(row?.retryDelay??row?.retry_delay??meta?.quotaResetDelay??
      (typeof retryAfter==='number'||typeof retryAfter==='string'?retryAfter+'s':undefined));
    return delay===undefined?[]:[delay];
  });
  if(delays.length)return Math.max(...delays);
}


export function classifyAgyProviderError(input:{rpcCode?:number;data?:unknown;message?:unknown;stderr?:string;activeModel?:string}):AgyProviderError|undefined{
  if(input.rpcCode!==undefined&&input.rpcCode<0&&input.rpcCode!==-32000)return;
  let details=rpcObject(input.data);

  if(!details&&typeof input.message==='string'){
    try{details=rpcObject(JSON.parse(input.message));}catch{}
  }
  const upstream=rpcObject(details?.error);
  const statuses=[upstream?.status,upstream?.code,upstream?.statusCode,upstream?.httpStatus,
    details?.status,details?.code,details?.statusCode,details?.httpStatus];
  if(input.rpcCode!==undefined&&input.rpcCode!==-32000)statuses.push(input.rpcCode);
  const reasons=[details?.reason,upstream?.reason,...[details?.details,details?.errors,upstream?.details,upstream?.errors].flatMap(entries=>
    Array.isArray(entries)?entries.map(value=>rpcObject(value)?.reason):[])];
  const names=[...statuses,...reasons].map(statusName);
  const httpStatus=names.map(name=>Number(name)).find(status=>Number.isInteger(status)&&status>=400&&status<=599);
  const upstreamStatus=names.find(name=>publicProviderStatuses.has(name));
  const authMethods=Array.isArray(details?.authMethods)&&details.authMethods.some(value=>typeof rpcObject(value)?.id==='string');
  const authText=[input.message,input.stderr].some(value=>typeof value==='string'&&
    /(?:^|\n)\s*(?:Authentication required|failed to load CLI credentials)(?:[.:\s]|$)/i.test(value));
  const explicitAuth=authMethods||authText&&!names.some(Boolean);
  const observedModel=input.activeModel;
  const errorMessage=upstream?.message??details?.message;
  const modelName=observedModel?.replace(/^models\//,''),escapedModel=modelName?.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const missingModel=escapedModel!==undefined&&typeof errorMessage==='string'&&
    new RegExp('(?:^|[.:;\\n]\\s*)(?:the\\s+|requested\\s+)?(?:models/|model\\s+["\'`]?)'+escapedModel+'["\'`]?\\s+(?:(?:is|was)\\s+)?(?:not\\s+(?:found|available|supported)|unavailable|does\\s+not\\s+exist)\\b','i').test(errorMessage);
  const modelExplicit=names.includes('MODEL_NOT_FOUND')||names.some(name=>name==='404'||name==='NOT_FOUND')&&
    missingModel;
  const planText=typeof input.message==='string'&&/^(?:5-hour (?:third-party )?|weekly )usage limit reached(?:[.!]|$)/i.test(input.message.trim());
  const code=names.some(name=>['INSUFFICIENT_QUOTA','GEMINI_ENTERPRISE_USER_QUOTA_EXHAUSTED'].includes(name))?'agy_spend_cap':
    names.some(name=>quotaCodes.has(name))||planText?'agy_quota':explicitAuth||names.some(name=>authCodes.has(name))?'agy_login_required':
    modelExplicit?'agy_model_not_found':names.some(name=>name==='403'||name==='PERMISSION_DENIED')?'agy_permission_denied':
    httpStatus===404||httpStatus!==undefined&&httpStatus>=500||names.some(name=>['NOT_FOUND','UNAVAILABLE','INTERNAL','UNKNOWN','DEADLINE_EXCEEDED','MODEL_CAPACITY_EXHAUSTED','PREFILL_QUEUE_OVERLOADED'].includes(name))?
      'agy_provider_error':undefined;
  if(!code)return;
  const retryAfterMs=code==='agy_quota'?agyRetryDelay(details,upstream):undefined;
  return{code,...(httpStatus===undefined?{}:{httpStatus}),...(upstreamStatus?{upstreamStatus}:{}),
    ...(retryAfterMs!==undefined?{retryAfterMs}:{}),
    ...(observedModel?{model:observedModel}:{}),...(modelExplicit?{modelExplicit:true}:{}),
    ...(code==='agy_login_required'&&explicitAuth?{authNeedsLogin:true}:{})};
}

export class AgyRpcError extends DeliveryError {
  readonly imageRejection?:ImageAdmissionRejection;
  readonly providerError?:AgyProviderError;
  readonly #providerInput:{rpcCode:number;data?:unknown;message?:unknown};
  constructor(readonly rpcCode: number,data?:unknown,message?:unknown) {
    const details=rpcObject(data),upstream=rpcObject(details?.error);
    const providerError=classifyAgyProviderError({rpcCode,data,message}),reason=providerError?.code;
    super(reason??'agy_rpc_'+rpcCode,
      reason==='agy_quota'?'AGY 额度暂时用完了。':reason==='agy_login_required'?'AGY 需要登录或可用的凭据。':'AGY ACP 返回错误 '+rpcCode+'。',true);
    this.#providerInput={rpcCode,data,message};
    this.providerError=providerError;
    if((!reason||reason==='agy_provider_error')&&rpcCode!==-32602){
      const providerStatus=rpcCode===-32000?[upstream?.status,upstream?.code,upstream?.statusCode,details?.status,details?.code,details?.statusCode]:[rpcCode];
      const httpStatus=providerStatus.map(statusName).map(code=>imageStatuses[code]??Number(code)).find(code=>[400,415,422].includes(code));
      this.imageRejection=imageAdmissionRejection(httpStatus,upstream?.message??details?.message??message);
    }
  }

  providerErrorFor(activeModel?:string):AgyProviderError|undefined{
    return classifyAgyProviderError({...this.#providerInput,activeModel});
  }
}

export interface AgyRpcCall {
  written: Promise<void>;
  response: Promise<unknown>;
}

export interface AgyInbound {
  id?: RpcId;
  method: string;
  params: unknown;
}

export class AgyStdio {
  private nextId = 0;
  private pending = new Map<number, {method:string;resolve: (result: unknown) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout; onResponse?: (result:unknown) => void}>();
  private chunks: Buffer[] = [];
  private bytes = 0;
  private failure?: Error;
  private closing?: Promise<void>;
  private stderrTail=Buffer.alloc(0);
  private starting=true;
  onInbound?: (message: AgyInbound) => void;
  onDisconnect?: (error: Error) => void;

  constructor(readonly child: ChildProcess, private readonly stop: () => Promise<void>, readonly permission: PermissionClass = 'unknown', readonly contained = false) {
    if (!child.stdin || !child.stdout) throw new Error('AGY ACP 缺少标准输入输出。');
    child.stdout.on('data', (chunk: Buffer) => this.consume(chunk));
    child.stdout.on('end', () => {
      if(this.bytes){this.disconnect(this.invalidFrame());return;}

      setImmediate(()=>this.disconnect(this.startupFailure()??disconnected()));
    });
    child.stdout.on('error', () => this.disconnect(disconnected()));
    child.stdin.on('error', () => this.disconnect(disconnected()));
    child.on('error', () => this.disconnect(disconnected()));
    child.on('close', code => {
      const failure=code!==0?this.startupFailure():undefined;
      this.stderrTail=Buffer.alloc(0);
      this.disconnect(failure??disconnected());
    });

    child.stderr?.on('data',(chunk:Buffer)=>{if(this.starting)this.stderrTail=Buffer.concat([this.stderrTail,chunk]).subarray(-4096);});
  }

  private startupFailure():DeliveryError|undefined{
    if(this.starting&&classifyAgyProviderError({stderr:this.stderrTail.toString('utf8')})?.code==='agy_login_required')
      return new DeliveryError('agy_login_required','AGY 需要登录或可用的凭据。',true);
  }

  get closed(): boolean { return this.failure !== undefined; }

  private invalidFrame(): DeliveryError {
    return new DeliveryError('agy_invalid_frame', 'AGY ACP 返回了无效或过长的协议消息。', true);
  }

  private consume(chunk: Buffer): void {
    let start = 0;
    while (start < chunk.length && !this.closed) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      this.bytes += part.length;
      if (this.bytes > MAX_FRAME) {
        this.disconnect(this.invalidFrame());
        return;
      }
      if (part.length) this.chunks.push(part);
      if (end < 0) return;
      try {
        const data = Buffer.concat(this.chunks, this.bytes);
        this.chunks = [];
        this.bytes = 0;
        this.receive(JSON.parse(utf8.decode(data)));
      } catch {
        this.disconnect(this.invalidFrame());
      }
      start = end + 1;
    }
  }

  private receive(value: unknown): void {
    const message = rpcObject(value);
    if (message?.jsonrpc !== '2.0') throw this.invalidFrame();
    const {method, id} = message;
    if (typeof method === 'string') {
      if (id !== undefined && !isId(id)) throw this.invalidFrame();
      this.onInbound?.({method, id, params: message.params});
      return;
    }
    const error = rpcObject(message.error);
    const hasResult = Object.hasOwn(message, 'result');
    if (!isId(id) || (hasResult === Boolean(error)) || (error && !Number.isSafeInteger(error.code))) {
      throw this.invalidFrame();
    }
    if (typeof id !== 'number') return;
    const call = this.pending.get(id);
    if (!call) return;
    this.pending.delete(id);
    clearTimeout(call.timer);
    if(!error&&['session/new','session/resume','session/load'].includes(call.method)){
      this.starting=false;this.stderrTail=Buffer.alloc(0);
    }
    call.onResponse?.(message.result);
    if (error) call.reject(new AgyRpcError(error.code as number,error.data,error.message));
    else call.resolve(message.result);
  }

  request(method: string, params: unknown, timeout?: number, onResponse?: (result:unknown) => void): AgyRpcCall {
    const id = ++this.nextId;
    const frame = this.frame({id, method, params});
    const response = new Promise<unknown>((resolve, reject) => {
      const timer = timeout === undefined ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(new DeliveryError('agy_rpc_timeout', 'AGY ACP 等待原生回执超时。', true));
      }, timeout);
      this.pending.set(id, {method,resolve, reject, timer, onResponse});
    });
    void response.catch(() => {});
    const written = this.write(frame);
    void written.catch(() => {});
    return {written, response};
  }

  notify(method: string, params: unknown): Promise<void> {
    return this.write(this.frame({method, params}));
  }

  respond(id: RpcId, result: unknown): Promise<void> {
    return this.write(this.frame({id, result}));
  }

  reject(id: RpcId, code: number, message: string): Promise<void> {
    return this.write(this.frame({id, error: {code, message}}));
  }

  private frame(message: AgyObject): string {
    const frame = JSON.stringify({jsonrpc: '2.0', ...message}) + '\n';
    if (Buffer.byteLength(frame) > MAX_FRAME) throw new DeliveryError('agy_frame_limit', 'AGY ACP 消息超过传输大小限制。');
    return frame;
  }

  private write(frame: string): Promise<void> {
    if (this.failure || !this.child.stdin!.writable) {
      const failure = this.failure ?? disconnected();
      this.disconnect(failure);
      return Promise.reject(failure);
    }
    return new Promise<void>((resolve, reject) => {
      this.child.stdin!.write(frame, 'utf8', error => {
        if (error) {
          const failure = disconnected();
          this.disconnect(failure);
          reject(failure);
        } else resolve();
      });
    });
  }

  disconnect(error: Error = disconnected()): void {
    if (this.failure) return;
    this.failure = error;
    this.chunks = [];
    this.bytes = 0;
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(error);
    }
    this.pending.clear();
    this.onDisconnect?.(error);
  }

  close(): Promise<void> {
    this.disconnect();
    return this.closing ??= this.stop();
  }
}

export async function openAgyStdio(launch: {executable: string; prefix?:readonly string[]; cwd: string; env: NodeJS.ProcessEnv; home: string; addDirs?: readonly string[]; authorize?:()=>void}): Promise<AgyStdio> {
  const args = [...(launch.prefix??[]),'acp', '--dangerously-skip-permissions', ...(launch.addDirs ?? []).flatMap(dir => ['--add-dir', dir])];
  const child = await spawnContainedCommand(launch.executable, args, {
    cwd: launch.cwd, env: prependWindowsSystem32(launch.env), home: launch.home, beforeSpawn:launch.authorize, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  return new AgyStdio(child, () => closeContainedCommand(child), 'bypass', true);
}
