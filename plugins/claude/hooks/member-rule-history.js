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
      const found = rules.map(candidate => ({ candidate, offset: text.indexOf(candidate.text) }))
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
async function readRuleDisk($) {
  const { transcriptPath } = await $.session.info();
  const { size } = await $.fs.stat(transcriptPath);
  if (size <= 2 * RANGE) return $.fs.read(transcriptPath, { length: 2 * RANGE });

  const first = await $.fs.read(transcriptPath, { length: RANGE });
  const last = await $.fs.read(transcriptPath, { offset: size - RANGE, length: RANGE });
  return first.slice(0, first.lastIndexOf('\n') + 1) + last.slice(last.indexOf('\n') + 1);
}

function storedCandidates(text) {
  const entries = [];
  for (const line of text.split('\n')) {
    if (!line.includes(MEMBER_RULE_HEADER_PREFIX) && !line.includes('nxbridge: your model family is now ')) continue;
    try {
      const { uuid, attachment, type } = JSON.parse(line);
      if (type !== 'attachment' || !attachment || typeof uuid !== 'string') continue;
      const bodies = attachment.type === 'context_sections' ? attachment.sections?.filter(block => block.name === RULE_BLOCK).map(block => block.text) :
        attachment.type === 'hook_additional_context' && ['prompt.submit', 'tool.call'].includes(attachment.hookName) ? attachment.content : undefined;
      for (const body of bodies ?? []) {
        const candidate = exactRules.get(body);
        if (candidate) entries.push({ candidate, uuid });
      }
    } catch {}
  }
  return entries;
}


export async function recoverRuleHistory($, rows) {
  const { full, latest } = visibleRules(rows);
  if (!full) return { uncertain: rows.length >= 4096 };
  let records;
  try { records = storedCandidates(await readRuleDisk($)); }
  catch { return { uncertain: true, awaitingDisk: true }; }
  async function anchor(candidate, minimum) {
    for (let index = records.length - 1; index >= minimum; index--) {
      const row = records[index];
      if (row.candidate === candidate && await rowsAfter($, row.uuid)) return { row, index };
    }
    return undefined;
  }
  const first = await anchor(full, 0);
  if (!first) return { uncertain: true, awaitingDisk: true };
  const last = latest === full ? first : await anchor(latest, first.index + 1);
  if (!last) return { uncertain: true, awaitingDisk: true };
  return { proof: { fullRow: first.row.uuid, fullFamily: full.family, familyRow: last.row.uuid, family: latest.family } };
}
