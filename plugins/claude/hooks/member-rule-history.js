import { CLAUDE_RULES, FAMILY_NOTICE, FAMILY_SECTIONS, MEMBER_RULE_HEADER_PREFIX, MEMBER_RULES_REVISION, RULES_HEADER } from './member-rules.generated.js';

export const RULE_BLOCK = 'nxbridge:member-rules';
const families = Object.keys(CLAUDE_RULES);
const rule = (kind, family, text) => ({ kind, family, text });
const fullRules = Object.fromEntries(families.map(family =>
  [family, rule('full', family, RULES_HEADER(MEMBER_RULES_REVISION) + CLAUDE_RULES[family])]));
const familyRules = Object.fromEntries(families.map(family =>
  [family, rule('family', family, FAMILY_NOTICE(family, FAMILY_SECTIONS[family]))]));
const rules = [...Object.values(fullRules), ...Object.values(familyRules)];
const exactRules = new Map(rules.map(candidate => [candidate.text, candidate]));
export const memberRule = (family, full) => (full ? fullRules : familyRules)[family];

function textBlocks(content) {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap(block => block.type === 'text' && typeof block.text === 'string' ? [block.text] :
    block.type === 'tool_result' ? textBlocks(block.content) : []);
}

export const containsRule = (content, candidate) => textBlocks(content).some(text => text.includes(candidate.text));

export function visibleRules(rows) {
  let full, latest;
  for (const row of rows) {
    if (row.role !== 'user') continue;
    for (const text of textBlocks(row.content)) {
      const found = rules.map(candidate => ({ candidate, offset: text.lastIndexOf(candidate.text) }))
        .filter(value => value.offset !== -1).sort((left, right) => left.offset - right.offset);
      for (const { candidate } of found) {
        if (candidate.kind === 'full') full = candidate;
        if (full) latest = candidate;
      }
    }
  }
  return { full, latest };
}

export async function apiRows($) {
  const rows = await $.session.messages({ as: 'api' });
  if (!Array.isArray(rows)) throw Error('读不到原生模型上下文');
  return rows;
}


export async function rowsAfter($, id) {
  if (!id) return undefined;
  const rows = await $.session.messages({ after: id });
  return Array.isArray(rows) ? rows : undefined;
}

const RANGE = 2 * 1024 * 1024;
const MAX_LINE = 2 * RANGE;
const decoder = new TextDecoder('utf-8', { fatal: true });

function storedCandidates(bytes) {
  try {
    const line = decoder.decode(bytes);
    if (!line.includes(MEMBER_RULE_HEADER_PREFIX) && !line.includes('nxbridge: your model family is now ')) return [];
    const { uuid, attachment, type } = JSON.parse(line);
    if (type !== 'attachment' || !attachment || typeof uuid !== 'string' || !uuid) return [];
    const bodies = attachment.type === 'context_sections' ? attachment.sections?.filter(block => block.name === RULE_BLOCK).map(block => block.text) :
      attachment.type === 'hook_additional_context' && ['prompt.submit', 'tool.call'].includes(attachment.hookName) ? attachment.content : undefined;
    if (!Array.isArray(bodies)) return [];
    return bodies.flatMap(body => {
      const candidate = exactRules.get(body);
      return candidate ? [{ candidate, uuid }] : [];
    });
  } catch { return []; }
}

function decodeBytes(base64) {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(base64);

  const binary = atob(base64), bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function readBytes($, path, offset, length) {
  const { base64 } = await $.fs.read(path, { as: 'bytes', offset, length });
  const bytes = decodeBytes(base64);
  if (bytes.length !== length) throw Error('规则记录文件读取不完整');
  return bytes;
}

export function ruleDiskSearch(full, latest) {
  return { full, latest, parts: [], lineBytes: 0 };
}


function* recordsFromChunk(search, offset, bytes) {
  let end = bytes.length;
  while (end > 0) {
    const newline = bytes.lastIndexOf(10, end - 1);
    const start = newline + 1;
    search.lineBytes += end - start;
    if (search.lineBytes <= MAX_LINE) search.parts.push(bytes.subarray(start, end));
    else search.parts.length = 0;
    if (newline < 0 && offset > search.floor) return;
    const from = offset + start, length = search.lineBytes;
    search.tailStart ??= from;
    if (length > 0 && length <= MAX_LINE) {
      let line = search.parts[0];
      if (search.parts.length > 1) {
        line = new Uint8Array(length);
        let written = 0;
        for (let index = search.parts.length - 1; index >= 0; index--) {
          line.set(search.parts[index], written);
          written += search.parts[index].length;
        }
      }
      for (const record of storedCandidates(line).reverse()) yield { ...record, from, length };
    }
    search.parts.length = 0;
    search.lineBytes = 0;
    end = newline;
  }
}

async function matchesDisk($, path, record) {
  const { from, length, uuid, candidate } = record;
  return storedCandidates(await readBytes($, path, from, length)).some(row => row.uuid === uuid && row.candidate === candidate);
}

async function diskSnapshot($) {
  const { transcriptPath: path } = await $.session.info();
  const { size, mtimeMs } = await $.fs.stat(path);
  if (!Number.isSafeInteger(size) || size < 0) throw Error('规则记录文件大小无效');
  return { path, size, mtimeMs };
}

export function retryRuleDisk(search) {

  if (!search) return undefined;
  return { ...ruleDiskSearch(search.full, search.latest), previous: search };
}


export async function advanceRuleDisk($, search, ranges) {
  if (!search.snapshot) {
    const snapshot = search.snapshot = await diskSnapshot($);
    const previous = search.previous;
    if (previous?.complete && !previous.unanchored && previous.snapshot.path === snapshot.path &&
      previous.snapshot.size === snapshot.size && previous.snapshot.mtimeMs === snapshot.mtimeMs) return {};
    search.offset = snapshot.size;
    search.floor = 0;
    if (previous?.snapshot?.path === snapshot.path && previous.tailStart !== undefined && snapshot.size > previous.snapshot.size &&
      (previous.offset === previous.floor || previous.fullRow)) {
      search.floor = previous.tailStart;
    }
  }
  const { path } = search.snapshot;
  while (search.offset > search.floor && ranges-- > 0) {
    const length = Math.min(RANGE, search.offset - search.floor);
    const offset = search.offset - length, bytes = await readBytes($, path, offset, length);
    for (const row of recordsFromChunk(search, offset, bytes)) {
      if (row.candidate !== search.full && (row.candidate !== search.latest || search.familyRow)) continue;
      if (!await rowsAfter($, row.uuid)) { search.unanchored = true; continue; }
      if (row.candidate === search.full) {
        search.fullRow = row;
        if (search.latest === search.full) search.familyRow = row;
        break;
      }
      search.familyRow = row;
    }
    search.offset = offset;
    if (search.fullRow) break;
  }
  if (!search.fullRow && search.offset > search.floor) return { pending: true };
  search.parts.length = 0;
  const full = search.fullRow ?? (search.floor > 0 ? search.previous.fullRow : undefined), family = search.familyRow;
  const current = await diskSnapshot($);
  if (current.path !== path || current.size < search.snapshot.size ||
    current.size === search.snapshot.size && current.mtimeMs !== search.snapshot.mtimeMs) return { changed: true };
  if (!full || !family) {
    search.complete = current.size === search.snapshot.size;
    return { grew: !search.complete };
  }

  if (!await matchesDisk($, path, full) || family !== full && !await matchesDisk($, path, family)) return { changed: true };
  return { proof: { fullRow: full.uuid, fullFamily: search.full.family, familyRow: family.uuid, family: search.latest.family } };
}
