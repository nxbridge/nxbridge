import {markdownInline, markdownProse} from './markdown-spans.js';
import {nativeImageAlias} from '../../media/contracts.js';

const assetPattern = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const imageToken = new RegExp('\\bnxref:img:(#[1-9]\\d*|' + assetPattern + ')(?![\\w#/\\\\-])', 'gi');
const legacyToken = /\[img:(#[1-9]\d*|[\w-]+)\](?![([])/gi;
const exactReference = new RegExp('^(?:nxref:img:)?(#[1-9]\\d*|' + assetPattern + ')$', 'i');

export const imageReferenceId = (value: string): string => {
  const ref = value.trim();
  return exactReference.exec(ref)?.[1]?.toLowerCase() ?? nativeImageAlias(ref) ?? ref;
};

function visitImageTokens(text: string, token: RegExp, visit: (match: RegExpMatchArray, at: number) => void) {
  const scan = (start: number, end: number) => {
    for (const match of text.slice(start, end).matchAll(token)) {
      const at = start + match.index;
      if (/[\\/]/.test(text[at - 1] ?? '')) continue;
      const lineStart = at === 0 ? 0 : text.lastIndexOf('\n', at - 1) + 1;
      if (/^(?: {0,3}>| {4}|\t)/.test(text.slice(lineStart, Math.min(at, lineStart + 4)))) continue;
      visit(match, at);
    }
  };
  for (const span of markdownProse(text)) {
    let offset = span.start;
    for (const literal of markdownInline(text, span, true)) {
      scan(offset, literal.start);
      offset = literal.end;
    }
    scan(offset, span.end);
  }
}


export function imageReferencesIn(text: string): string[] {
  const refs: string[] = [];
  visitImageTokens(text, imageToken, match => refs.push(imageReferenceId(match[1]!)));
  return refs;
}


export function roomImageSelection(text: string, selected: readonly string[] = [], sourceRefs?: ReadonlyMap<string, string>) {
  const refs = new Set(selected.map(imageReferenceId)), parts: string[] = [];
  let previous = 0;
  const token = new RegExp(imageToken.source + '|' + legacyToken.source, 'gi');
  visitImageTokens(text, token, (match, at) => {
    const ref = imageReferenceId((match[1] ?? match[2])!), snapshot = sourceRefs?.get(ref);
    refs.add(ref);
    if (match[2] || snapshot) {
      parts.push(text.slice(previous, at));
      if (match[1] && snapshot) parts.push('nxref:img:' + snapshot);
      previous = at + match[0].length;
    }
  });
  return {body: parts.length ? parts.join('') + text.slice(previous) : text, refs: [...refs]};
}
