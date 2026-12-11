import type {ImageAsset, ImageOrigin, RoomAttachment} from '../shared/room-model.js';

export const IMAGE_LIMITS = {
  count: 8,
  originalBytes: 32 * 1024 * 1024,
  aggregateBytes: 32 * 1024 * 1024,
  inlineBytes: 1536 * 1024,
  textBytes: 256 * 1024,
  pixels: 16_000_000,
  dimension: 16_384,
} as const;

export type ImageMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
export const inlineImageMime = (mime: string): mime is 'image/png' | 'image/jpeg' => mime === 'image/png' || mime === 'image/jpeg';
export const nativeImageAlias = (value: string): string | undefined => /^[0-9a-f]{8}$/i.test(value) ? value.toLowerCase() : undefined;

export interface CapturedPromptImage {
  sourceImageId: string;
  label: string;
  mediaType: string;
  data: Uint8Array;
}


export interface TrustedPromptBatch {
  origin: Omit<ImageOrigin, 'sourceImageId'>;
  variant: ImageAsset['variant'];
  images: readonly CapturedPromptImage[];
}

export interface ImageCatalog {
  get(id: string): ImageAsset | undefined;
  byOrigin(origin: ImageOrigin): ImageAsset | undefined;
  add(asset: ImageAsset): ImageAsset;
  unreferencedExpired(now?: number, limit?: number): ImageAsset[];
  deleteUnreferenced(id: string, now?: number): boolean;
}

export interface ImageSendScope {
  peerId: string;
  sessionId: string;
  epoch?: string;
}

export interface ImageSendSelection {
  actor: ImageSendScope;
  selectedRefs: readonly string[];

  authorizedForwardRefs?: readonly string[];
  retainedDraftRefs?: readonly string[];
}

export interface ImageSnapshotAccess {
  byOrigin(origin: ImageOrigin): ImageAsset | undefined;
  capture(batch: TrustedPromptBatch): Promise<ImageAsset[]>;
  resolveForSend(selection: ImageSendSelection): RoomAttachment[];
  read(asset: ImageAsset): Promise<Buffer>;
  file(asset: ImageAsset): string;
  collectExpired(now?: number): Promise<number>;
}

export type ImageReadGrant =
  | {mode: 'pixels'; scopeRevision: string}
  | {mode: 'reference'; reason: 'unknown_model' | 'unknown_provider' | 'unsupported_transport' | 'blocked_scope'};

export type ImageWireFormat = 'mcp' | 'claude-mod' | 'codex-function' | 'agy-acp';

export interface InlineImage {
  ref: string;
  label: string;
  mimeType: ImageMime;
  data: string;
}

export type ImageWireBlock =
  | {type: 'text'; text: string}
  | {type: 'image'; mimeType: ImageMime; data: string}
  | {type: 'image'; source: {type: 'base64'; media_type: ImageMime; data: string}}
  | {type: 'input_text'; text: string}
  | {type: 'input_image'; image_url: string};

export interface ImageRenderInput {
  format: ImageWireFormat;
  text: string;

  assets: readonly ImageAsset[];
  grant: ImageReadGrant;

  envelope?: (blocks: readonly ImageWireBlock[]) => unknown;
}

export interface ImageRenderResult {
  wire: ImageWireBlock[];
  renderedRefs: string[];
  remainingRefs: string[];
}
