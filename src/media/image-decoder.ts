import {Worker} from 'node:worker_threads';
import {BridgeError} from '../shared/errors.js';
import {IMAGE_LIMITS, inlineImageMime} from './contracts.js';
import {capturedImageMime, imageFormat, type ImageDimensions} from './image-format.js';

declare const __NXBRIDGE_BUNDLED__: boolean;
const bundled = typeof __NXBRIDGE_BUNDLED__ === 'boolean' && __NXBRIDGE_BUNDLED__;
const workerPath = new URL(bundled ? './media-decode-worker.mjs' : './decode-worker.js', import.meta.url);


export async function inspectCapturedImage(bytes: Uint8Array): Promise<ImageDimensions> {
  if (bytes.byteLength > IMAGE_LIMITS.originalBytes) throw new BridgeError('image_size', '图片原始字节超过采集上限。');
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const mimeType = capturedImageMime(buffer);
  if (!inlineImageMime(mimeType)) return imageFormat(buffer,mimeType);

  const owned = Uint8Array.from(bytes);
  const worker = new Worker(workerPath, {
    workerData: owned, transferList: [owned.buffer], resourceLimits: {maxOldGenerationSizeMb: 64},
    stdout: true, stderr: true,
  });
  worker.stdout?.resume();
  worker.stderr?.resume();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<ImageDimensions>((resolve, reject) => {
      const failed = () => reject(new BridgeError('image_decoder_failed', '图片解码进程未能完成校验。'));
      timer = setTimeout(() => reject(new BridgeError('image_decode_timeout', '图片解码超过时间上限。')), 10000);
      worker.once('error', failed);
      worker.once('exit', failed);
      worker.once('message', result => {
        if (result?.image) resolve(result.image as ImageDimensions);
        else if (result?.error) reject(new BridgeError(result.error.code, result.error.message));
        else failed();
      });
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}
