import {BridgeError} from '../shared/errors.js';
import {IMAGE_LIMITS} from './contracts.js';


export function decodeImageBase64(data: string): Buffer {
  if (data.length > 4 * Math.ceil(IMAGE_LIMITS.originalBytes / 3)) {
    throw new BridgeError('image_size', '图片原始字节超过采集上限。');
  }
  const end = data.endsWith('==') ? data.length - 2 : data.endsWith('=') ? data.length - 1 : data.length;
  if (!end || data.length % 4 !== 0 || /[^A-Za-z0-9+/]/.test(data.slice(0, end))) {
    throw new BridgeError('image_invalid', '宿主返回的图片编码无效。');
  }
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > IMAGE_LIMITS.originalBytes) throw new BridgeError('image_size', '图片原始字节超过采集上限。');
  return bytes;
}
