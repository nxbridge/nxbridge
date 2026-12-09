import {open} from 'node:fs/promises';
import {BridgeError} from '../../shared/errors.js';
import {decodeImageBase64} from '../../media/base64.js';
import {IMAGE_LIMITS, type CapturedPromptImage} from '../../media/contracts.js';
import {currentRollout, observeRolloutHeader, parseCodexRolloutRecord, rolloutReads} from './codex-rollout.js';

const sourceReadBytes = 4 * Math.ceil(IMAGE_LIMITS.aggregateBytes / 3) + 4 * 1024 * 1024;
const unavailable = () => new BridgeError('image_source_unavailable', '当前 Codex 原生用户提示没有可核验的图片批次。');
const ambiguous = () => new BridgeError('image_source_ambiguous', '当前 Codex 用户提示的图片编号无法唯一确认。');
const labelPattern = /^<image name=\[Image #([1-9]\d*)\](?: path="[\s\S]*")?>\s*$/;

export interface CodexPromptImageSource {
  transcriptPath: string;
  sessionId: string;
  turnId: string;
}

function decodeBatch(content: unknown[], selected?: ReadonlySet<string>): CapturedPromptImage[] {
  let total = 0;
  const seen = new Set<string>();
  const images: CapturedPromptImage[] = [];
  for (let index = 0; index < content.length; index++) {
    const image = content[index] as {type?: string; image_url?: unknown} | undefined;
    if (image?.type !== 'input_image') continue;
    const lead = content[index - 1] as {type?: string; text?: unknown} | undefined;
    const end = content[index + 1] as {type?: string; text?: unknown} | undefined;
    const label = lead?.type === 'input_text' && typeof lead.text === 'string' ? labelPattern.exec(lead.text) : null;
    if (!label || end?.type !== 'input_text' || typeof end.text !== 'string' || !end.text.trimStart().startsWith('</image>')) throw ambiguous();
    const sourceImageId = '#' + label[1];
    if (seen.has(sourceImageId)) throw ambiguous();
    seen.add(sourceImageId);
    if (selected && !selected.has(sourceImageId)) continue;
    if (images.length === IMAGE_LIMITS.count) throw new BridgeError('image_batch_limit', '用户提示的图片数量超过采集上限。');
    const url = image.image_url;
    if (typeof url !== 'string' || !url.startsWith('data:')) throw unavailable();
    const separator = url.indexOf(',');
    if (separator < 0 || !url.startsWith(';base64', separator - 7)) throw unavailable();
    const data = decodeImageBase64(url.slice(separator + 1));
    total += data.byteLength;
    if (total > IMAGE_LIMITS.aggregateBytes) throw new BridgeError('image_batch_limit', '用户提示图片超过原始字节总量上限。');
    images.push({sourceImageId, label: '[Image ' + sourceImageId + ']', mediaType: url.slice(5, separator - 7), data});
  }
  return images;
}


export async function readCodexPromptImages(source: CodexPromptImageSource, selected?: ReadonlySet<string>): Promise<CapturedPromptImage[]> {
  if (!source.turnId) throw unavailable();
  const file = await open(source.transcriptPath, 'r');
  try {
    const snapshot = await file.stat({bigint: true});
    const size = Number(snapshot.size);
    if (!snapshot.isFile() || !Number.isSafeInteger(size)) throw unavailable();
    const read = rolloutReads(file);
    const {header} = await observeRolloutHeader(read, size, source.sessionId);
    if (!header) throw unavailable();
    const start = Math.max(header.end, size - sourceReadBytes);
    const tail = await read(start, size - start);
    currentRollout(source.transcriptPath, snapshot);
    if (tail.length !== size - start || (tail.length && tail.at(-1) !== 10)) throw unavailable();
    const first = start === header.end ? 0 : tail.indexOf(10) + 1;
    if (start !== header.end && !first) throw unavailable();
    let current: CapturedPromptImage[] | undefined;
    for (let end = tail.length - 1; end >= first;) {
      const prior = end > 0 ? tail.lastIndexOf(10, end - 1) : -1;
      const offset = prior + 1;
      if (offset < first) break;
      const row = parseCodexRolloutRecord(tail.subarray(offset, end));
      if (row === null) throw unavailable();
      const item = row?.payload;
      if (row?.type === 'event_msg' && ['task_started', 'turn_started'].includes(item?.type)) {
        if (item.turn_id !== source.turnId || current === undefined) throw unavailable();
        return current;
      }
      if (!current && row?.type === 'response_item' && item?.type === 'message' && item.role === 'user'
        && Array.isArray(item.content) && item.content.some((part: {type?:string} | undefined) => part?.type === 'input_image')) {
        current = decodeBatch(item.content, selected);
      }
      end = prior;
    }
    throw unavailable();
  } finally {
    await file.close();
  }
}
