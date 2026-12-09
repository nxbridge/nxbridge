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

export class AgyRpcError extends DeliveryError {
  readonly imageRejection?:ImageAdmissionRejection;
  constructor(readonly rpcCode: number,data?:unknown,message?:unknown) {
    const details=rpcObject(data),upstream=rpcObject(details?.error);

    const providerStatus=rpcCode===-32000?[upstream?.status,upstream?.code,upstream?.statusCode,details?.status,details?.code,details?.statusCode]:[rpcCode];
    const reasons=rpcCode===-32000?[details?.reason,upstream?.reason,...[details?.details,details?.errors,upstream?.details,upstream?.errors].flatMap(entries=>
      Array.isArray(entries)?entries.map(value=>rpcObject(value)?.reason):[])]:[];
    const names=[...providerStatus,...reasons].map(statusName);
    const requiresAuthentication=rpcCode===-32000&&(
      (Array.isArray(details?.authMethods)&&details.authMethods.some(value=>typeof rpcObject(value)?.id==='string'))||
      (message==='Authentication required'&&!names.some(Boolean)));
    const reason=names.some(name=>quotaCodes.has(name))?'agy_quota':
      requiresAuthentication||names.some(name=>authCodes.has(name))?'agy_login_required':undefined;
    super(reason??'agy_rpc_'+rpcCode,
      reason==='agy_quota'?'AGY 额度暂时用完了。':reason==='agy_login_required'?'AGY 需要登录或可用的凭据。':'AGY ACP 返回错误 '+rpcCode+'。',true);
    if(!reason&&rpcCode!==-32602){
      const httpStatus=providerStatus.map(statusName).map(code=>imageStatuses[code]??Number(code)).find(code=>[400,415,422].includes(code));
      this.imageRejection=imageAdmissionRejection(httpStatus,upstream?.message??details?.message??message);
    }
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
  private pending = new Map<number, {resolve: (result: unknown) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout; onResponse?: (result:unknown) => void}>();
  private chunks: Buffer[] = [];
  private bytes = 0;
  private failure?: Error;
  private closing?: Promise<void>;
  onInbound?: (message: AgyInbound) => void;
  onDisconnect?: (error: Error) => void;

  constructor(readonly child: ChildProcess, private readonly stop: () => Promise<void>, readonly permission: PermissionClass = 'unknown', readonly contained = false) {
    if (!child.stdin || !child.stdout) throw new Error('AGY ACP 缺少标准输入输出。');
    child.stdout.on('data', (chunk: Buffer) => this.consume(chunk));
    child.stdout.on('end', () => this.disconnect(this.bytes ? this.invalidFrame() : disconnected()));
    child.stdout.on('error', () => this.disconnect(disconnected()));
    child.stdin.on('error', () => this.disconnect(disconnected()));
    child.on('error', () => this.disconnect(disconnected()));
    child.on('close', () => this.disconnect(disconnected()));

    child.stderr?.resume();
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
      this.pending.set(id, {resolve, reject, timer, onResponse});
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

export async function openAgyStdio(launch: {executable: string; cwd: string; env: NodeJS.ProcessEnv; home: string; addDirs?: readonly string[]; authorize?:()=>void}): Promise<AgyStdio> {
  const args = ['acp', '--dangerously-skip-permissions', ...(launch.addDirs ?? []).flatMap(dir => ['--add-dir', dir])];
  const child = await spawnContainedCommand(launch.executable, args, {
    cwd: launch.cwd, env: prependWindowsSystem32(launch.env), home: launch.home, beforeSpawn:launch.authorize, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  return new AgyStdio(child, () => closeContainedCommand(child), 'bypass', true);
}
