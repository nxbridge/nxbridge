import {randomUUID} from 'node:crypto';
import {mkdir, open, readFile, readdir, stat, unlink} from 'node:fs/promises';
import path from 'node:path';
import type {ImageAsset, ImageOrigin} from '../shared/room-model.js';
import {BridgeError} from '../shared/errors.js';
import {decodeImageBase64} from './base64.js';
import {IMAGE_LIMITS, nativeImageAlias, type CapturedPromptImage, type ImageSnapshotAccess} from './contracts.js';

type CaptureOrigin = Omit<ImageOrigin, 'sourceImageId'>;
type Descriptor = Omit<CapturedPromptImage, 'data'> & {byteLength: number};
type EncodedImage = Omit<CapturedPromptImage, 'data'> & {data: string};

export type ImageCaptureInput =
  | {phase: 'capture'; images: readonly EncodedImage[]}
  | {phase: 'begin'; images: readonly Descriptor[]}
  | {phase: 'chunk'; uploadId: string; imageIndex: number; offset: number; data: string}
  | {phase: 'finish'; uploadId: string};

export type ImageCaptureResult =
  | {status: 'staging'; uploadId: string}
  | {status: 'chunk_saved'; nextOffset: number}
  | {status: 'captured' | 'already_captured'; images: Pick<ImageAsset, 'id' | 'label'>[]};

interface Upload {
  id: string;
  key: string;
  images: {description: Descriptor; offset: number}[];
  touchedAt: number;
  busy: boolean;
}

const uploadTTL = 120_000;
const maxUploads = 8;
const maxChunkBytes = 1024 * 1024;
const uploadPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.\d+\.part$/;
const captureKey = (origin: CaptureOrigin) => JSON.stringify([origin.originPeerId, origin.sourceSessionId, origin.sourceEpoch, origin.sourceTurnId]);
const missing = () => new BridgeError('image_capture_expired', '这张图片的临时采集步骤已过期或不属于当前提示。');
const size = () => new BridgeError('image_batch_limit', '用户提示图片数量或字节数超过采集上限。');
const noFile = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const canonicalImage = <T extends {sourceImageId:string}>(image:T):T => ({...image, sourceImageId:nativeImageAlias(image.sourceImageId) ?? image.sourceImageId});
const receivedImages = (assets: readonly ImageAsset[], status: 'captured' | 'already_captured'): ImageCaptureResult => ({
  status, images: assets.map(({id, label}) => ({id, label})),
});

function guardBatch(images: readonly Descriptor[]): void {
  if (images.length > IMAGE_LIMITS.count
    || images.some(image => !Number.isSafeInteger(image.byteLength) || image.byteLength < 1 || image.byteLength > IMAGE_LIMITS.originalBytes)
    || images.reduce((sum, image) => sum + image.byteLength, 0) > IMAGE_LIMITS.aggregateBytes) throw size();
}


export class ImageCaptureInbox {
  private readonly directory: string;
  private readonly uploads = new Map<string, Upload>();
  private readonly direct = new Set<{key: string; images: readonly Descriptor[]}>();

  constructor(home: string, private readonly snapshots: Pick<ImageSnapshotAccess, 'byOrigin' | 'capture'>) {
    this.directory = path.join(home, 'media', 'incoming');
  }

  private part(id: string, index: number): string {
    return path.join(this.directory, id + '.' + index + '.part');
  }

  private existing(origin: CaptureOrigin, images: readonly {sourceImageId: string}[]): (ImageAsset | undefined)[] {
    return images.map(({sourceImageId}) => this.snapshots.byOrigin({...origin, sourceImageId}));
  }

  private async save(origin: CaptureOrigin, existing: readonly (ImageAsset | undefined)[],
    load: (index: number) => CapturedPromptImage | Promise<CapturedPromptImage>): Promise<ImageCaptureResult> {
    if (existing.length && existing.every(asset => asset !== undefined)) return receivedImages(existing, 'already_captured');
    const missing = existing.flatMap((asset, index) => asset ? [] : [index]);
    const images = await Promise.all(missing.map(load));
    const saved = await this.snapshots.capture({origin, variant: 'host_prepared', images});
    let next = 0;
    return receivedImages(existing.map(asset => asset ?? saved[next++]!), 'captured');
  }

  pending(origin: CaptureOrigin, sourceImageId: string): boolean {
    const key = captureKey(origin);
    return [...this.direct].some(capture => capture.key === key && capture.images.some(image => image.sourceImageId === sourceImageId))
      || [...this.uploads.values()].some(upload =>
      upload.key === key && (upload.busy || Date.now() - upload.touchedAt <= uploadTTL)
      && upload.images.some(({description}) => description.sourceImageId === sourceImageId));
  }

  async accept(origin: CaptureOrigin, input: ImageCaptureInput): Promise<ImageCaptureResult> {
    const key = captureKey(origin);
    if (input.phase === 'capture') {
      if (input.images.length > IMAGE_LIMITS.count) throw size();
      const images = input.images.map(canonicalImage);
      const existing = this.existing(origin, images);
      const bytes = images.map((image, index) => existing[index] ? undefined : decodeImageBase64(image.data));
      const descriptors = images.map(({data, ...image}, index) =>
        ({...image, byteLength: existing[index]?.byteLength ?? bytes[index]!.byteLength}));
      guardBatch(descriptors);
      const capture = {key, images: descriptors};
      this.direct.add(capture);
      try { return await this.save(origin, existing, index => ({...descriptors[index]!, data: bytes[index]!})); }
      finally { this.direct.delete(capture); }
    }
    if (input.phase === 'begin') {
      guardBatch(input.images);
      const images = input.images.map(canonicalImage);
      const existing = this.existing(origin, images);
      if (existing.length && existing.every(asset => asset !== undefined)) return receivedImages(existing, 'already_captured');
      if (this.uploads.size >= maxUploads || [...this.uploads.values()].some(upload => upload.key === key)) {
        throw new BridgeError('image_capture_busy', '已有图片采集正在完成。');
      }
      const id = randomUUID();
      const upload = {id, key, touchedAt: Date.now(), busy: false, images: images.map(description => ({description, offset: 0}))};
      this.uploads.set(id, upload);
      return {status: 'staging', uploadId: id};
    }
    const upload = this.uploads.get(input.uploadId);
    if (!upload || upload.key !== key || upload.busy || Date.now() - upload.touchedAt > uploadTTL) throw missing();
    upload.busy = true;
    try {
      if (input.phase === 'chunk') {
        if (input.data.length > 4 * Math.ceil(maxChunkBytes / 3)) throw size();
        const bytes = decodeImageBase64(input.data);
        const image = upload.images[input.imageIndex];
        if (!image || input.offset !== image.offset || bytes.length > maxChunkBytes
          || image.offset + bytes.length > image.description.byteLength) throw missing();
        await mkdir(this.directory, {recursive: true, mode: 0o700});
        const file = await open(this.part(upload.id, input.imageIndex), image.offset === 0 ? 'wx' : 'r+', 0o600);
        try {
          let written = 0;
          while (written < bytes.length) {
            const result = await file.write(bytes, written, bytes.length - written, image.offset + written);
            if (!result.bytesWritten) throw new BridgeError('image_capture_write', '图片分片未能写入。');
            written += result.bytesWritten;
          }
        } finally { await file.close(); }
        image.offset += bytes.length;
        return {status: 'chunk_saved', nextOffset: image.offset};
      }
      if (upload.images.some(image => image.offset !== image.description.byteLength)) throw missing();
      const descriptions = upload.images.map(image => image.description);
      return await this.save(origin, this.existing(origin, descriptions), async index =>
        ({...descriptions[index]!, data: await readFile(this.part(upload.id, index))}));
    } finally {
      upload.touchedAt = Date.now();
      upload.busy = false;
      if (input.phase === 'finish') await this.remove(upload);
    }
  }

  private async remove(upload: Upload): Promise<void> {
    this.uploads.delete(upload.id);
    await Promise.all(upload.images.map((_, index) => unlink(this.part(upload.id, index)).catch(error => {
      if (!noFile(error)) throw error;
    })));
  }

  async collectExpired(now = Date.now()): Promise<void> {
    for (const upload of this.uploads.values()) {
      if (!upload.busy && now - upload.touchedAt > uploadTTL) await this.remove(upload);
    }
    const files = await readdir(this.directory, {withFileTypes: true}).catch(error => {
      if (noFile(error)) return [];
      throw error;
    });
    for (const file of files) {
      if (!file.isFile() || !uploadPattern.test(file.name) || this.uploads.has(file.name.split('.')[0]!)) continue;
      const filename = path.join(this.directory, file.name);
      const status = await stat(filename).catch(error => {if (!noFile(error)) throw error;});
      if (status && now - status.mtimeMs > uploadTTL) await unlink(filename).catch(error => {if (!noFile(error)) throw error;});
    }
  }
}
