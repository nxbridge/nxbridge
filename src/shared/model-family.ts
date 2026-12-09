export type ModelFamily='claude'|'gpt'|'gemini'|'unknown';


export function classifyModelFamily(model:string|null|undefined):ModelFamily{
  const id=model?.trim().toLowerCase().replace(/^(?:(?:[a-z]{2}\.|global\.)?anthropic\.|anthropic\/|openai\/|google\/|models\/)/,'')
    .replace(/\[\d+(?:k|m)\]$/,'');
  if(!id)return 'unknown';
  if(/^(?:opus(?:plan)?|sonnet|haiku|fable|claude-[a-z0-9]+(?:[-.@:][a-z0-9]+)*)$/.test(id))return 'claude';
  if(/^(?:(?:chat)?gpt-\d[a-z0-9.-]*|gpt-daybreak-(?:blue|red)-latest|o[134](?:-[a-z0-9]+)*)$/.test(id))return 'gpt';
  if(/^gemini-(?:\d[a-z0-9.-]*|(?:pro|flash|ultra|nano)(?:[-.][a-z0-9]+)*)$/.test(id))return 'gemini';
  return 'unknown';
}
