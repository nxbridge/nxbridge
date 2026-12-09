import {open} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import type {ImageWireFormat} from '../../media/contracts.js';
import type {ImageReceiverEvidence} from '../../media/read-grant.js';
import type {Endpoint, Host, Peer} from '../../types.js';

type Provider = ImageReceiverEvidence['provider'];
type Vision = ImageReceiverEvidence['vision'];
type RuntimeModel = {sessionId: string; model: string; runtimeId?: string; inputModalities?: readonly string[]};

export interface CodexImageState extends RuntimeModel {
  providerId: string;
  config: unknown;
  cliVersion?: string;
}

export interface ClaudeImageState extends RuntimeModel {
  providerMode: 'anthropic' | 'bedrock' | 'vertex' | 'foundry' | 'unknown';
  baseUrl?: string | null;
}

export interface AgyImageState extends RuntimeModel {
  imageCapability: boolean;
  configuredBaseUrl?: string | null;
}

export function observedClaudeImageEvidence(peer:Peer,endpoint:Endpoint,format:ImageWireFormat):ImageReceiverEvidence|undefined{
  const observation=endpoint.imageReceiver;
  return observation?claudeImageEvidence(peer,endpoint,format,{sessionId:peer.sessionId!,model:observation.model,
    providerMode:observation.provider_mode,baseUrl:observation.base_url,runtimeId:endpoint.runtimeId},true):undefined;
}

const asObject = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const unknownProvider: Provider = {kind: 'unknown', scope: ''};
const modalities = (value: unknown): Vision => Array.isArray(value) && value.length && value.every(item => typeof item === 'string')
  ? value.includes('image') ? 'supported' : 'unsupported' : 'unknown';

function providerUrl(baseUrl: unknown): string | undefined {
  if (typeof baseUrl !== 'string' || !baseUrl) return;
  let parsed: URL;
  try { parsed = new URL(baseUrl); } catch { return; }

  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) return;
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}


export function imageProviderScope(host: Host, providerId: string, baseUrl: string): string | undefined {
  const url = providerUrl(baseUrl);
  return url && providerId ? JSON.stringify([host, providerId, url]) : undefined;
}

function resolvedProvider(host: Host, providerId: string, url: string, kind: Provider['kind']): Provider {
  const scope = imageProviderScope(host, providerId, url);
  return scope ? {kind, scope} : unknownProvider;
}

function evidence(peer: Peer, endpoint: Endpoint, renderer: ImageWireFormat, rendererReady: boolean, state: RuntimeModel,
  vision: Vision, provider: Provider): ImageReceiverEvidence | undefined {
  if (!endpoint.active || endpoint.pendingContext || endpoint.peerId !== peer.id || !state.model || !peer.sessionId || state.sessionId !== peer.sessionId) return;
  return {nativeSessionId: state.sessionId, routeGeneration: JSON.stringify([
    endpoint.epoch, endpoint.bindingEpoch, endpoint.runtimeId, state.runtimeId, endpoint.modRevision,
  ]), renderer, rendererReady, model: state.model, vision, provider};
}

const codexOfficialUrls = new Set(['https://api.openai.com/v1', 'https://chatgpt.com/backend-api/codex']);

function codexProvider(state: CodexImageState, config: Record<string, unknown>): Provider {
  const provider = asObject(asObject(config.model_providers)?.[state.providerId]);
  if (state.providerId !== 'openai') {
    return typeof provider?.base_url === 'string' ? resolvedProvider('codex', state.providerId, provider.base_url, 'custom') : unknownProvider;
  }
  const openaiUrl = config.openai_base_url, chatgptUrl = config.chatgpt_base_url;
  if (provider || (openaiUrl != null && typeof openaiUrl !== 'string') || (chatgptUrl != null && typeof chatgptUrl !== 'string')) return unknownProvider;
  const override = providerUrl(openaiUrl);
  if (openaiUrl && !override) return unknownProvider;
  if (override) return resolvedProvider('codex', 'openai', override, codexOfficialUrls.has(override) ? 'official' : 'custom');
  const chatgptOverride = providerUrl(chatgptUrl);
  if (chatgptUrl && chatgptOverride !== 'https://chatgpt.com' && chatgptOverride !== 'https://chatgpt.com/backend-api') return unknownProvider;
  return resolvedProvider('codex', 'openai', 'https://api.openai.com/v1', 'official');
}



const codex164Images = new Set(['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra',
  'gpt-5.6-luna', 'gpt-daybreak-blue-latest', 'gpt-daybreak-red-latest', 'gpt-5.5', 'codex-auto-review']);
const codexAddedImages = new Map([['gpt-6.1-terra',165], ['gpt-6.2-sol',170], ['gpt-6.2-astra',170]]);

function codexBuiltInVision(version: string | undefined, model: string): Vision {
  const minor = Number(/^0\.(16[4-9]|170)\.0$/.exec(version ?? '')?.[1]);
  return Number.isFinite(minor) && (codex164Images.has(model) || minor >= (codexAddedImages.get(model) ?? Infinity))
    ? 'supported' : 'unknown';
}

async function localCatalogVision(file: unknown, model: string): Promise<Vision> {
  if (typeof file !== 'string' || !file) return 'unknown';
  try {
    const filename = file.startsWith('file:') ? fileURLToPath(file) : file;
    if (!path.isAbsolute(filename)) return 'unknown';
    const input = await open(filename, 'r');
    try {
      const stat = await input.stat();
      if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return 'unknown';
      const catalog = asObject(JSON.parse(await input.readFile('utf8')));
      if (!Array.isArray(catalog?.models)) return 'unknown';
      const matches = catalog.models.map(asObject).filter(entry => entry?.slug === model);
      return matches.length === 1 ? modalities(matches[0]?.input_modalities) : 'unknown';
    } finally { await input.close(); }
  } catch { return 'unknown'; }
}

export async function codexImageEvidence(peer: Peer, endpoint: Endpoint, renderer: ImageWireFormat, state: CodexImageState,
  rendererReady: boolean): Promise<ImageReceiverEvidence | undefined> {
  if (peer.host !== 'codex' || !['mcp', 'codex-function'].includes(renderer)) return;
  const config = asObject(state.config);
  const provider = config ? codexProvider(state, config) : unknownProvider;
  let vision = modalities(state.inputModalities);
  if (vision === 'unknown' && config?.model_catalog_json != null) {

    vision = await localCatalogVision(config.model_catalog_json, state.model);
  } else if (vision === 'unknown' && provider.kind === 'official') vision = codexBuiltInVision(state.cliVersion, state.model);
  return evidence(peer, endpoint, renderer, rendererReady, state, vision, provider);
}


const claudeVisionModels = new Set(['claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-4-6', 'claude-opus-4-5-20251101',
  'claude-sonnet-4-5-20250929', 'claude-haiku-4-5-20251001', 'claude-opus-4-1-20250805', 'claude-opus-4-20250514', 'claude-sonnet-4-20250514']);

export function claudeImageEvidence(peer: Peer, endpoint: Endpoint, renderer: ImageWireFormat, state: ClaudeImageState,
  rendererReady: boolean): ImageReceiverEvidence | undefined {
  if (peer.host !== 'claude' || !['mcp', 'claude-mod'].includes(renderer)) return;
  const direct = state.providerMode === 'anthropic', url = state.baseUrl === null && direct ? 'https://api.anthropic.com' : providerUrl(state.baseUrl);
  const official = direct && (url === 'https://api.anthropic.com' || url === 'https://api.anthropic.com/v1');
  const provider = url && state.providerMode !== 'unknown'
    ? resolvedProvider('claude', state.providerMode, url, official ? 'official' : 'custom') : unknownProvider;
  const declared = modalities(state.inputModalities);
  const vision = declared === 'unknown' && official && claudeVisionModels.has(state.model) ? 'supported' : declared;
  return evidence(peer, endpoint, renderer, rendererReady, state, vision, provider);
}

export function agyImageEvidence(peer: Peer, endpoint: Endpoint, renderer: ImageWireFormat, state: AgyImageState,
  rendererReady: boolean): ImageReceiverEvidence | undefined {
  if (peer.host !== 'agy' || !['mcp', 'agy-acp'].includes(renderer)) return;
  const declared = modalities(state.inputModalities);

  const vision = state.imageCapability && declared!=='unsupported' ? 'supported' : 'unsupported';
  const provider: Provider = state.configuredBaseUrl === undefined ? {kind:'native',scope:'agy:acp'}
    : state.configuredBaseUrl === null ? unknownProvider : resolvedProvider('agy','acp',state.configuredBaseUrl,'custom');
  return evidence(peer,endpoint,renderer,rendererReady&&state.imageCapability,state,vision,provider);
}
