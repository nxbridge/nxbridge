import {randomUUID} from 'node:crypto';
import {mkdir, readFile, readdir, stat, unlink} from 'node:fs/promises';
import path from 'node:path';
import type {ImageAsset, ImageOrigin, RoomAttachment} from '../shared/room-model.js';
import {BridgeError} from '../shared/errors.js';
import {IMAGE_COPY} from '../integration/room-copy.js';
import {atomicWriteFileAsync} from '../storage/atomic-file.js';
import {IMAGE_LIMITS, type ImageCatalog, type ImageSendSelection, type ImageSnapshotAccess, type TrustedPromptBatch} from './contracts.js';
import {inspectCapturedImage} from './image-decoder.js';

const STAGING_TTL_MS = 24 * 60 * 60 * 1000;
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const suffixes = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp'], ['image/gif', 'gif']]);
const missing = () => new BridgeError('image_ref_unavailable', '图片引用不可用或不属于当前会话和已授权的信件。');
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const safeLabel = (text: string) => text.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 120) || IMAGE_COPY.defaultLabel;

async function remove(filename: string): Promise<void> {
  try { await unlink(filename); }
  catch (error) { if (!absent(error)) throw error; }
}

export class ImageSnapshots implements ImageSnapshotAccess {
  private readonly directory: string;

  constructor(home: string, private readonly catalog: ImageCatalog) {
    this.directory = path.join(home, 'media', 'snapshots');
  }

  file(asset: ImageAsset): string {
    const suffix = suffixes.get(asset.mimeType);
    if (!suffix || !idPattern.test(asset.id)) throw missing();
    return path.join(this.directory, asset.id + '.' + suffix);
  }

  async read(asset: ImageAsset): Promise<Buffer> {

    try { return await readFile(this.file(asset)); }
    catch (error) { if (!absent(error)) throw error; throw missing(); }
  }

  byOrigin(origin: ImageOrigin): ImageAsset | undefined {
    return this.catalog.byOrigin(origin);
  }

  async capture(batch: TrustedPromptBatch): Promise<ImageAsset[]> {
    if (batch.images.length > IMAGE_LIMITS.count
      || batch.images.reduce((bytes, image) => bytes + image.data.byteLength, 0) > IMAGE_LIMITS.aggregateBytes) {
      throw new BridgeError('image_batch_limit', '这批用户图片超过采集数量或总字节上限。');
    }
    const images: ImageAsset[] = [];
    for (const image of batch.images) {
      const origin = {...batch.origin, sourceImageId: image.sourceImageId};
      const existing = this.byOrigin(origin);
      if (existing) {
        images.push(existing);
        continue;
      }
      const bytes = Buffer.from(image.data);
      const decoded = await inspectCapturedImage(bytes);
      if (image.mediaType.toLowerCase() !== decoded.mimeType) throw new BridgeError('image_type_mismatch', '宿主报告的图片类型与原始字节不符。');
      const now = Date.now();
      const asset: ImageAsset = {
        ...origin, ...decoded, id: randomUUID(), byteLength: bytes.length, label: safeLabel(image.label),
        variant: batch.variant, createdAt: now, expiresAt: now + STAGING_TTL_MS,
      };
      const filename = this.file(asset);
      await mkdir(this.directory, {recursive: true, mode: 0o700});
      await atomicWriteFileAsync(filename, bytes);
      let recorded: ImageAsset;
      try { recorded = this.catalog.add(asset); }
      catch (error) {
        await remove(filename).catch(() => {});
        throw error;
      }
      if (recorded.id !== asset.id) await remove(filename);
      images.push(recorded);
    }
    return images;
  }

  resolveForSend(selection: ImageSendSelection): RoomAttachment[] {
    const forwarded = new Set(selection.authorizedForwardRefs);
    const retained = new Set(selection.retainedDraftRefs);
    const refs = [...new Set(selection.selectedRefs)];
    if (refs.length > IMAGE_LIMITS.count) throw new BridgeError('image_count_limit', '一条信件中的图片数量超过上限。');
    let byteLength = 0;
    return refs.map(ref => {
      const asset = idPattern.test(ref) ? this.catalog.get(ref) : undefined;
      const {peerId, sessionId, epoch} = selection.actor;
      if (!asset || (!forwarded.has(ref) && (asset.originPeerId !== peerId || asset.sourceSessionId !== sessionId
        || asset.sourceEpoch !== epoch || asset.expiresAt <= Date.now()&&!retained.has(ref)))) throw missing();
      byteLength += asset.byteLength;
      if (byteLength > IMAGE_LIMITS.aggregateBytes) throw new BridgeError('image_batch_limit', '信件图片超过原始字节总量上限。');
      return {ref};
    });
  }

  async collectExpired(now = Date.now()): Promise<number> {
    let count = 0;
    for (const asset of this.catalog.unreferencedExpired(now)) {
      if (this.catalog.deleteUnreferenced(asset.id, now)) {
        await remove(this.file(asset));
        count++;
      }
    }

    const entries = await readdir(this.directory, {withFileTypes: true}).catch(error => {
      if (absent(error)) return [];
      throw error;
    });
    for (const entry of entries) {
      const {name, ext} = path.parse(entry.name);
      if (!entry.isFile() || !idPattern.test(name) || !['.png', '.jpg', '.webp', '.gif'].includes(ext) || this.catalog.get(name)) continue;
      const filename = path.join(this.directory, entry.name);
      const created = await stat(filename).catch(error => {if (!absent(error)) throw error;});
      if (!created || now - created.mtimeMs < STAGING_TTL_MS || this.catalog.get(name)) continue;
      await remove(filename);
      count++;
    }
    return count;
  }
}
