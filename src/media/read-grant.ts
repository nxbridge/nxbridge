import type {ImageReadGrant, ImageWireFormat} from './contracts.js';
import {imageAdmissionRejection} from '../shared/image-admission.js';

export interface ImageReceiverEvidence {
  nativeSessionId: string;
  routeGeneration: string;
  renderer: ImageWireFormat;
  rendererReady: boolean;
  model: string;
  vision: 'supported' | 'unsupported' | 'unknown';
  provider: {kind: 'official' | 'native' | 'custom' | 'unknown'; scope: string};
}

export interface UserImageOptIn {providerScope: string; model: string}

type ImageScope = [session: string, generation: string, renderer: ImageWireFormat, model: string, provider: string];

export function imageScopeOf(evidence: ImageReceiverEvidence): ImageScope {
  return [evidence.nativeSessionId, evidence.routeGeneration, evidence.renderer, evidence.model, evidence.provider.scope];
}

export function parseImageScope(revision: string): ImageScope | undefined {
  try {
    const value: unknown = JSON.parse(revision);
    if (Array.isArray(value) && value.length === 5 && value.every(item => typeof item === 'string' && item)
      && ['mcp', 'claude-mod', 'codex-function', 'agy-acp'].includes(value[2])) return value as ImageScope;
  } catch {                       }
}


export function imageReadGrant(
  evidence: ImageReceiverEvidence | undefined,
  options: {userOptIn?: UserImageOptIn; blocked?: (scope: string) => boolean} = {},
): ImageReadGrant {
  if (!evidence?.rendererReady) return {mode: 'reference', reason: 'unsupported_transport'};
  if (evidence.vision !== 'supported' || !evidence.model) return {mode: 'reference', reason: 'unknown_model'};
  const {provider} = evidence;
  if (!provider.scope || (provider.kind !== 'official' && provider.kind !== 'native' && (provider.kind !== 'custom'
    || options.userOptIn?.providerScope !== provider.scope || options.userOptIn.model !== evidence.model))) {
    return {mode: 'reference', reason: 'unknown_provider'};
  }
  const scopeRevision = JSON.stringify(imageScopeOf(evidence));
  if (options.blocked?.(scopeRevision)) return {mode: 'reference', reason: 'blocked_scope'};
  return {mode: 'pixels', scopeRevision};
}


export function isImageAdmissionRejection(status: number | undefined, message: string): boolean {
  return imageAdmissionRejection(status, message) !== undefined;
}
