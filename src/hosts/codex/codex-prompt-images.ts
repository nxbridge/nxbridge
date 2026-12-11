import {type BigIntStats} from 'node:fs';
import {open} from 'node:fs/promises';
import {BridgeError} from '../../shared/errors.js';
import {decodeImageBase64} from '../../media/base64.js';
import {IMAGE_LIMITS, type CapturedPromptImage} from '../../media/contracts.js';
import {currentRollout, matchesRolloutSeam, observeRolloutHeader, parseCodexRolloutRecord, readRolloutSeam, ReverseRolloutFrames, ROLLOUT_SCAN_BYTES, ROLLOUT_SCAN_MS, rolloutReads, rolloutStartEvents, sameRollout, sameRolloutVersion, settleRollout, type RolloutSeam} from './codex-rollout.js';

const IMAGE_ROW_BYTES = 4 * Math.ceil(IMAGE_LIMITS.aggregateBytes / 3) + 4 * 1024 * 1024;
const REQUEST_MS = 90_000;
const unavailable = () => new BridgeError('image_source_unavailable', '当前 Codex 原生用户提示没有可核验的图片批次。');
const ambiguous = () => new BridgeError('image_source_ambiguous', '当前 Codex 用户提示的图片编号无法唯一确认。');
const labelPattern = /^<image name=\[Image #([1-9]\d*)\](?: path="[\s\S]*")?>\s*$/;

export interface CodexPromptImageSource {
  transcriptPath: string;
  sessionId: string;
  turnId: string;
}

interface ImageSearch {
  stat: BigIntStats;
  seam: RolloutSeam;
  scans: ReverseRolloutFrames[];
  image?: {start: number; end: number};
  turnStart?: number;
  barrier?: number;
}
const searches = new Map<string, ImageSearch>();
const running = new Map<string, Promise<CapturedPromptImage[]>>();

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
  const key = JSON.stringify([source.transcriptPath, source.sessionId, source.turnId]);
  const prior = running.get(key);
  if (prior) {
    await prior.catch(() => {});
    return readCodexPromptImages(source, selected);
  }
  const work = findImages(key, source, selected).finally(() => running.delete(key));
  running.set(key, work);
  return work;
}

async function findImages(key: string, source: CodexPromptImageSource, selected?: ReadonlySet<string>): Promise<CapturedPromptImage[]> {
  const deadline = performance.now() + REQUEST_MS;
  const file = await open(source.transcriptPath, 'r');
  try {
    const snapshot = await file.stat({bigint: true});
    const size = Number(snapshot.size);
    if (!snapshot.isFile() || !Number.isSafeInteger(size)) throw unavailable();
    const read = rolloutReads(file);
    const {header} = await observeRolloutHeader(read, size, source.sessionId);
    if (!header) throw unavailable();
    const seam = await readRolloutSeam(read, size);
    if (seam.bytes.at(-1) !== 10) throw unavailable();
    let search = searches.get(key);
    if (search && !sameRolloutVersion(search.stat, snapshot)) {
      if (sameRollout(search.stat, snapshot) && snapshot.size > search.stat.size && await matchesRolloutSeam(read, search.seam)) {
        search.scans.unshift(new ReverseRolloutFrames(Number(search.stat.size), size));
        search.stat = snapshot;
        search.seam = seam;
      } else search = undefined;
    }
    search ??= {stat: snapshot, seam, scans: [new ReverseRolloutFrames(header.end, size)]};
    const state = search;
    searches.delete(key);
    searches.set(key, state);
    while (searches.size > 8) searches.delete(searches.keys().next().value!);

    let image = state.image;
    while (state.scans.length && performance.now() < deadline) {
      const scan = state.scans[0]!;
      let inspect: {start: number; end: number} | undefined;
      const blockSource = (offset: number) => {
        state.barrier = offset;
        state.scans.length = 0;
        return false as const;
      };
      await scan.scan(read, {bytes: ROLLOUT_SCAN_BYTES, deadline: Math.min(deadline, performance.now() + ROLLOUT_SCAN_MS)}, frame => {
        const row = frame.kind === 'line' ? parseCodexRolloutRecord(frame.bytes) : undefined;
        if (frame.kind === 'oversize' && !frame.projection || row === null) return blockSource(frame.end);
        const projection = frame.kind === 'oversize' ? frame.projection : undefined;
        const type = row?.type ?? projection?.type, item = row?.payload, itemType = item?.type ?? projection?.payloadType;
        if (row?.metadata?.compaction_output ?? projection?.compactionOutput) return;
        if (type === 'event_msg') {
          const thread = projection ? projection.eventThreadId : item?.thread_id;
          if (thread !== undefined && thread !== source.sessionId) return;
          const turn = projection ? projection.eventTurnId : item?.turn_id;
          if (!itemType || itemType === 'thread_rolled_back' || itemType === 'turn_aborted' && (turn == null || turn === source.turnId))
            return blockSource(frame.end);
          if (rolloutStartEvents.has(itemType)) {
            if (turn !== source.turnId) return blockSource(frame.end);
            state.turnStart = frame.end;
            if (image && image.start < frame.end) image = undefined;
            state.scans.length = 0;
            return false;
          }
        }
        if (type !== 'response_item' || itemType !== 'message' || (item?.role ?? projection?.role) !== 'user') return;
        const scope = item?.internal_chat_message_metadata_passthrough?.turn_id ?? row?.metadata?.retained_source?.id?.turn_id
          ?? projection?.turnId ?? projection?.retainedTurnId;
        if (scope !== undefined && scope !== source.turnId) return;
        if (projection && (!image || frame.start > image.start)) {
          if (frame.end - frame.start - 1 > IMAGE_ROW_BYTES) return blockSource(frame.end);
          inspect = {start: frame.start, end: frame.end};
          return false;
        }
        if (Array.isArray(item?.content) && item.content.some((part: {type?:string} | undefined) => part?.type === 'input_image')) {
          if (!image || frame.start > image.start) image = {start: frame.start, end: frame.end};
        }
      });
      if (inspect) {
        const length = inspect.end - inspect.start - 1, bytes = await read(inspect.start, length);
        if (bytes.length !== length) throw unavailable();
        const row = parseCodexRolloutRecord(bytes);
        if (Array.isArray(row?.payload?.content) && row.payload.content.some((part: {type?:string} | undefined) => part?.type === 'input_image')) image = inspect;
      }
      state.image = image;
      if (scan.done) state.scans.shift();
    }
    const current = await settleRollout(source.transcriptPath, snapshot, read, seam);
    if (current.size !== snapshot.size || state.turnStart === undefined || (state.barrier ?? 0) >= state.turnStart || state.scans.length || !image) throw unavailable();
    const length = image.end - image.start - 1, bytes = await read(image.start, length);
    currentRollout(source.transcriptPath, snapshot);
    if (bytes.length !== length) throw unavailable();
    const row = parseCodexRolloutRecord(bytes);
    if (!row || !Array.isArray(row.payload?.content)) throw unavailable();
    return decodeBatch(row.payload.content, selected);
  } catch (error) {
    if (!(error instanceof BridgeError) || error.code === 'history_changed' || error.code === 'history_invalid_utf8') searches.delete(key);
    throw error;
  } finally {
    await file.close();
  }
}
