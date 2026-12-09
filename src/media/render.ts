import type {ImageAsset} from '../shared/room-model.js';
import {BridgeError} from '../shared/errors.js';
import {IMAGE_COPY} from '../integration/room-copy.js';
import {
  IMAGE_LIMITS, inlineImageMime, type ImageRenderInput, type ImageRenderResult, type ImageSnapshotAccess,
  type ImageWireBlock, type ImageWireFormat, type InlineImage,
} from './contracts.js';

const wireText = (format: ImageWireFormat, text: string): ImageWireBlock => ({type: format === 'codex-function' ? 'input_text' : 'text', text});
const writer = {
  'mcp': (image: InlineImage) => ({type: 'image', mimeType: image.mimeType, data: image.data}) as const,
  'agy-acp': (image: InlineImage) => ({type: 'image', mimeType: image.mimeType, data: image.data}) as const,
  'claude-mod': (image: InlineImage) => ({type: 'image', source: {type: 'base64', media_type: image.mimeType, data: image.data}}) as const,
  'codex-function': (image: InlineImage) => ({type: 'input_image', image_url: 'data:' + image.mimeType + ';base64,' + image.data}) as const,
} satisfies Record<ImageWireFormat, (image: InlineImage) => ImageWireBlock>;

const availability = ({label, id}: ImageAsset) => label + ' (' + id + ')';
const base64Length = (n: number) => 4 * Math.ceil(n / 3);


export async function renderImages(input: ImageRenderInput, snapshots: Pick<ImageSnapshotAccess, 'read' | 'file'>): Promise<ImageRenderResult> {
  const {assets, format, grant, text} = input;
  if (Buffer.byteLength(text) > IMAGE_LIMITS.textBytes) throw new BridgeError('image_text_limit', '这批信件正文超过图片渲染的文本上限。');
  const payload = [wireText(format, text)];
  const byteSize = (blocks: readonly ImageWireBlock[]) => Buffer.byteLength(JSON.stringify(input.envelope?.(blocks) ?? blocks));
  const omitted = new Map(assets.map(asset => [asset.id, asset]));
  const renderedRefs: string[] = [];
  const addRemainder = (blocks: ImageWireBlock[], remaining: Iterable<ImageAsset>) => {
    const references = Array.from(remaining, asset => {
      const formatAllowed = inlineImageMime(asset.mimeType);
      const large = grant.mode === 'pixels' && formatAllowed && base64Length(asset.byteLength) > IMAGE_LIMITS.inlineBytes;
      return availability(asset) + (large ? ' — ' + snapshots.file(asset) : !formatAllowed ? ' — ' + asset.mimeType : '');
    });
    if (!references.length) return blocks;
    const reason = grant.mode === 'pixels' ? IMAGE_COPY.notInlined : IMAGE_COPY.notCleared;
    return [...blocks, wireText(format, reason + '\n' + references.join('\n'))];
  };
  if (grant.mode === 'pixels') for (const asset of omitted.values()) {
    if (renderedRefs.length === IMAGE_LIMITS.count) break;
    if (!inlineImageMime(asset.mimeType) || base64Length(asset.byteLength) > IMAGE_LIMITS.inlineBytes) continue;
    const label = wireText(format, availability(asset));
    const remaining = [...omitted.values()].filter(candidate => candidate.id !== asset.id);
    const sizeWithLabel = byteSize(addRemainder([...payload, label], remaining));
    if (sizeWithLabel + base64Length(asset.byteLength) > IMAGE_LIMITS.inlineBytes) continue;
    let bytes: Buffer;
    try { bytes = await snapshots.read(asset); }
    catch (error) {
      if (!(error instanceof BridgeError) || error.code !== 'image_ref_unavailable') throw error;
      continue;
    }
    const block = writer[format]({ref: asset.id, label: asset.label, mimeType: asset.mimeType, data: bytes.toString('base64')});
    if (byteSize(addRemainder([...payload, label, block], remaining)) > IMAGE_LIMITS.inlineBytes) continue;
    payload.push(label, block);
    omitted.delete(asset.id);
    renderedRefs.push(asset.id);
  }
  const wire = addRemainder(payload, omitted.values());
  if (byteSize(wire) > IMAGE_LIMITS.inlineBytes) throw new BridgeError('image_render_limit', '这批信件及其图片引用超过渲染上限。');
  return {wire, renderedRefs, remainingRefs: [...omitted.keys()]};
}
