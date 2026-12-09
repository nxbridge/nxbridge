import {crc32, inflateSync} from 'node:zlib';
import {BridgeError} from '../shared/errors.js';
import {IMAGE_LIMITS, inlineImageMime, type ImageMime} from './contracts.js';

export interface ImageDimensions {
  mimeType: ImageMime;
  width: number;
  height: number;
}

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const invalid = () => new BridgeError('image_invalid', '图片的文件格式或内容无效。');
const animation = () => new BridgeError('image_animation_unsupported', '这个宿主没有提供可共享的静态图片版本。');

function dimensions(mimeType: ImageMime, width: number, height: number): ImageDimensions {
  if (!width || !height) throw invalid();
  if (inlineImageMime(mimeType) && (width > IMAGE_LIMITS.dimension || height > IMAGE_LIMITS.dimension
    || width * height > IMAGE_LIMITS.pixels)) throw new BridgeError('image_dimensions', '图片尺寸超过解码上限。');
  return {mimeType, width, height};
}

function png(bytes: Buffer): ImageDimensions {
  if (bytes.length < 33 || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') throw invalid();
  const shape = dimensions('image/png', bytes.readUInt32BE(16), bytes.readUInt32BE(20));
  const data: Buffer[] = [];

  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    const end = offset + 8 + size;
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) throw invalid();
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (type === 'acTL') throw animation();
    if (type === 'IDAT') data.push(bytes.subarray(offset + 8, end));
    if (type === 'IEND') {
      if (!data.length || size !== 0 || end + 4 !== bytes.length) throw invalid();
      validatePngStream(bytes, shape, data);
      return shape;
    }
    offset = end + 4;
  }
  throw invalid();
}

const channelsByColorType = [1, 0, 3, 1, 2, 0, 4];
const adam7 = [[0,0,8,8],[4,0,8,8],[0,4,4,8],[2,0,4,4],[0,2,2,4],[1,0,2,2],[0,1,1,2]] as const;

function validatePngStream(bytes: Buffer, shape: ImageDimensions, parts: readonly Buffer[]): void {
  const channels = channelsByColorType[bytes[25]!];
  const depth = bytes[24]!;
  if (!channels || ![1,2,4,8,16].includes(depth) || bytes[28]! > 1) throw invalid();
  const passes = bytes[28] ? adam7 : [[0,0,1,1] as const];
  const expected = passes.reduce((sum, [x,y,dx,dy]) => {
    const width = Math.ceil((shape.width-x)/dx), height = Math.ceil((shape.height-y)/dy);
    return sum + (width>0&&height>0 ? height * (Math.ceil(width * depth * channels / 8) + 1) : 0);
  },0);
  const compressed = Buffer.concat(parts);

  const {buffer,engine} = inflateSync(compressed,{maxOutputLength:expected,info:true}) as unknown as {buffer:Buffer;engine:{bytesWritten:number}};
  if (buffer.length !== expected || engine.bytesWritten !== compressed.length) throw invalid();
}

function jpeg(bytes: Buffer): ImageDimensions {
  if (bytes.length < 6 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) throw invalid();
  let shape: ImageDimensions | undefined;
  for (let offset = 2; offset + 3 < bytes.length;) {
    if (bytes[offset++] !== 0xff) throw invalid();
    while (bytes[offset] === 0xff) offset++;
    const m = bytes[offset++];
    if (m === undefined || offset + 2 > bytes.length) throw invalid();
    const size = bytes.readUInt16BE(offset);
    if (size < 2 || offset + size > bytes.length - 2) throw invalid();
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) {
      if (size < 8 || shape) throw invalid();
      shape = dimensions('image/jpeg', bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3));
    }
    if (m === 0xda) {
      if (!shape || offset + size >= bytes.length - 2) throw invalid();
      return shape;
    }
    offset += size;
  }
  throw invalid();
}

function webp(bytes: Buffer): ImageDimensions {
  if (bytes.length < 20 || bytes.readUInt32LE(4) + 8 !== bytes.length) throw invalid();
  let canvas: ImageDimensions | undefined;
  let raster: ImageDimensions | undefined;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const type = bytes.toString('ascii', offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    offset = start + length + (length & 1);
    if (offset > bytes.length) throw invalid();
    if (type === 'VP8X') {
      if (canvas || length !== 10) throw invalid();
      canvas = dimensions('image/webp', bytes.readUIntLE(start + 4, 3) + 1, bytes.readUIntLE(start + 7, 3) + 1);
    }
    if (type === 'VP8 ') {
      if (raster || length < 10 || bytes.readUIntBE(start + 3, 3) !== 0x9d012a) throw invalid();
      raster = dimensions('image/webp', bytes.readUInt16LE(start + 6) & 0x3fff, bytes.readUInt16LE(start + 8) & 0x3fff);
    }
    if (type === 'VP8L') {
      if (raster || length < 5 || bytes[start] !== 0x2f) throw invalid();
      const packed = bytes.readUInt32LE(start + 1);
      raster = dimensions('image/webp', (packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1);
    }
  }
  if (offset !== bytes.length || (!raster && !canvas)) throw invalid();
  return canvas ?? raster!;
}

function gif(bytes: Buffer): ImageDimensions {
  if (bytes.length < 14 || bytes.at(-1) !== 0x3b) throw invalid();
  return dimensions('image/gif', bytes.readUInt16LE(6), bytes.readUInt16LE(8));
}

export function capturedImageMime(bytes: Buffer): ImageMime {
  if (bytes.subarray(0, 8).equals(pngSignature)) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  const signature = bytes.toString('ascii', 0, 6);
  if (signature === 'GIF87a' || signature === 'GIF89a') return 'image/gif';
  throw new BridgeError('image_format_unsupported', '只接受宿主采集的 PNG、JPEG、WebP 或 GIF 图片。');
}


export function imageFormat(bytes: Buffer, mimeType=capturedImageMime(bytes)): ImageDimensions {
  if (bytes.length > IMAGE_LIMITS.originalBytes) throw new BridgeError('image_size', '图片原始字节超过采集上限。');
  switch(mimeType){
    case 'image/png': return png(bytes);
    case 'image/jpeg': return jpeg(bytes);
    case 'image/webp': return webp(bytes);
    case 'image/gif': return gif(bytes);
  }
}
