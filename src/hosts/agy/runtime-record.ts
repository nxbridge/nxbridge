import {createHash} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {atomicJson, readJson} from '../../shared/files.js';
import {BridgeError} from '../../shared/errors.js';
import type {OwnedIdentity} from '../../process/process-stop.js';
import type {AgyMemberScope,AgyTranscriptRoot} from './contracts.js';

type RuntimePhase = 'starting' | 'opening' | 'ready' | 'active' | 'held' | 'closed';

export interface StoredAgyTranscriptRoot {
  rawRoot: string;
  realRoot: string;
  dev?: string;
  ino?: string;
}

export function encodeTranscriptRoot(root: AgyTranscriptRoot): StoredAgyTranscriptRoot {
  return {
    rawRoot: root.rawRoot,
    realRoot: root.realRoot,
    ...(root.dev !== undefined ? {dev: root.dev.toString()} : {}),
    ...(root.ino !== undefined ? {ino: root.ino.toString()} : {}),
  };
}

export function decodeTranscriptRoot(raw: unknown): AgyTranscriptRoot | undefined {
  if (!raw || typeof raw !== 'object') return;
  const {rawRoot, realRoot, dev, ino} = raw as Record<string, unknown>;
  if (typeof rawRoot !== 'string' || !rawRoot || typeof realRoot !== 'string' || !realRoot) return;
  if (dev !== undefined && (typeof dev !== 'string' || !/^\d+$/.test(dev))) return;
  if (ino !== undefined && (typeof ino !== 'string' || !/^\d+$/.test(ino))) return;
  return {
    rawRoot,
    realRoot,
    ...(dev !== undefined ? {dev: BigInt(dev)} : {}),
    ...(ino !== undefined ? {ino: BigInt(ino)} : {}),
  };
}

export interface AgyRuntimeRecord {
  version: 1;
  scope: AgyMemberScope;
  generation: string;
  cwd: string;
  executable: string;
  command?:readonly string[];
  phase: RuntimePhase;
  sessionId?: string;
  process?: OwnedIdentity;
  recoveryUsed?: true;
  needsContextRecovery?: true;
  transcriptRoot?: StoredAgyTranscriptRoot;
}

export const scopeKey = (scope: AgyMemberScope): string => JSON.stringify([scope.roomId, scope.memberId, scope.membershipId]);

export class AgyRuntimeRecords {
  private readonly dir: string;

  constructor(home: string) {
    this.dir = path.join(home, 'run', 'agy-members');
  }

  private file(scope: AgyMemberScope): string {
    return path.join(this.dir, createHash('sha256').update(scopeKey(scope)).digest('hex') + '.json');
  }

  get(scope: AgyMemberScope): AgyRuntimeRecord | undefined {
    let record: AgyRuntimeRecord;
    try { record = readJson<AgyRuntimeRecord>(this.file(scope)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new BridgeError('agy_record_unverified', '无法读取 AGY 托管会话的持久归属。');
    }
    if (!record || record.version !== 1 || !record.scope || scopeKey(record.scope) !== scopeKey(scope) ||
      typeof record.generation!=='string'||!record.generation||typeof record.cwd!=='string'||typeof record.executable!=='string') {
      throw new BridgeError('agy_record_unverified', 'AGY 托管会话的持久归属无法核验。');
    }
    return record;
  }

  set(record: AgyRuntimeRecord): void {
    mkdirSync(this.dir, {recursive: true});
    atomicJson(this.file(record.scope), record);
  }
}
