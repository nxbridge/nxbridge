import {AjvJsonSchemaValidator} from '@modelcontextprotocol/sdk/validation/ajv';
import {BridgeError} from '../../shared/errors.js';
import type {NativeUserRequestContent} from '../../shared/native-user.js';
import type {AgyCapabilities, AgyNativeDecision, AgyPermissionOption, AgyStopReason} from './contracts.js';
import {rpcObject, type AgyObject} from './stdio.js';

const stopReasons: readonly string[] = ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'];
const permissionKinds: readonly string[] = ['allow_once', 'allow_always', 'reject_once', 'reject_always'];

export function capabilitiesOf(value: unknown): AgyCapabilities {
  const response = rpcObject(value);
  if (response?.protocolVersion !== 1) throw new BridgeError('agy_protocol_version', 'AGY 未协商到受支持的 ACP v1。');
  const agent = rpcObject(response.agentCapabilities);
  const session = rpcObject(agent?.sessionCapabilities);
  const version = rpcObject(response.agentInfo)?.version;
  return {
    protocolVersion: 1,
    ...(typeof version === 'string' ? {agentVersion: version} : {}),
    images: rpcObject(agent?.promptCapabilities)?.image === true,
    loadSession: agent?.loadSession === true,
    resumeSession: rpcObject(session?.resume) !== undefined,
    closeSession: rpcObject(session?.close) !== undefined,
  };
}

export function stopReasonOf(value: unknown): AgyStopReason|undefined {
  const reason = rpcObject(value)?.stopReason;
  if(typeof reason==='string'&&stopReasons.includes(reason))return reason as AgyStopReason;
}

export interface AgyContextUsage {used:number;size:number}

export function contextUsage(update:AgyObject):AgyContextUsage|undefined{
  const {used,size}=update;
  if(typeof used==='number'&&Number.isSafeInteger(used)&&used>=0&&
    typeof size==='number'&&Number.isSafeInteger(size)&&size>0)return{used,size};
}

export function offersCompact(update:AgyObject):boolean{
  if(!Array.isArray(update.availableCommands))return false;
  return update.availableCommands.filter(command=>rpcObject(command)?.name==='compact').length===1;
}


export function toolActivity(update:AgyObject|undefined):{id:string;state:'pending'|'in_progress'|'terminal'}|undefined{
  const kind=update?.sessionUpdate,id=update?.toolCallId,status=update?.status;
  if((kind!=='tool_call'&&kind!=='tool_call_update')||typeof id!=='string'||!id)return;
  if(status==='completed'||status==='failed')return{id,state:'terminal'};
  if(status==='pending'||status==='in_progress')return{id,state:status};
  if(kind==='tool_call'&&status==null)return{id,state:'pending'};
}

export function modelProgress(update:AgyObject|undefined):'thinking'|'response'|undefined{
  const kind=update?.sessionUpdate;
  if(kind!=='agent_thought_chunk'&&kind!=='agent_message_chunk')return;
  const content=rpcObject(update?.content);
  if(!content)return;
  if(content.type==='text'&&typeof content.text==='string'&&content.text.length>0)return kind==='agent_thought_chunk'?'thinking':'response';
  if(kind!=='agent_message_chunk')return;
  if((content.type==='image'||content.type==='audio')&&typeof content.data==='string'&&content.data||
    content.type==='resource_link'&&typeof content.uri==='string'&&content.uri)return'response';
  if(content.type==='resource'){
    const resource=rpcObject(content.resource);
    if(resource&&[resource.text,resource.blob].some(value=>typeof value==='string'&&value.length>0))return'response';
  }
}

export interface AgyOption {
  id: string;
  category: 'model' | 'thought_level';
  current: string;
  values: readonly {id: string; name: string}[];
  method?:'session/set_model';
}

export function profileOptions(value: unknown): AgyOption[] | undefined {
  if (!Array.isArray(value)) return;
  const result: AgyOption[] = [];
  for (const raw of value) {
    const option = rpcObject(raw);
    if (option?.type !== 'select' || typeof option.id !== 'string' || typeof option.currentValue !== 'string' || !Array.isArray(option.options)) continue;
    const category = option.category ?? option.id;
    if (category !== 'model' && category !== 'thought_level') continue;
    const values: AgyOption['values'][number][] = [];
    for (const entry of option.options) {
      const group = rpcObject(entry);
      for (const rawValue of Array.isArray(group?.options) ? group.options : [entry]) {
        const configValue = rpcObject(rawValue);
        if (typeof configValue?.value === 'string' && typeof configValue.name === 'string') {
          values.push({id: configValue.value, name: configValue.name});
        }
      }
    }
    result.push({id: option.id, category, current: option.currentValue, values});
  }
  return result;
}


export function sessionProfileOptions(value:unknown):AgyOption[]{
  const response=rpcObject(value),options=profileOptions(response?.configOptions)??[];
  const models=rpcObject(response?.models);
  if(!options.some(option=>option.category==='model')&&typeof models?.currentModelId==='string'&&models.currentModelId){
    const values=Array.isArray(models.availableModels)?models.availableModels.flatMap(raw=>{
      const model=rpcObject(raw);
      return typeof model?.modelId==='string'&&typeof model.name==='string'?[{id:model.modelId,name:model.name}]:[];
    }):[];
    options.push({id:'model',category:'model',current:models.currentModelId,values,method:'session/set_model'});
  }
  return options;
}

export function permissionOptions(value: unknown): AgyPermissionOption[] | undefined {
  if (!Array.isArray(value) || !value.length) return;
  const options: AgyPermissionOption[] = [];
  const ids = new Set<string>();
  for (const raw of value) {
    const option = rpcObject(raw);
    if (typeof option?.optionId !== 'string' || !option.optionId || ids.has(option.optionId)
      || typeof option.name !== 'string' || typeof option.kind !== 'string' || !permissionKinds.includes(option.kind)) return;
    ids.add(option.optionId);
    options.push({optionId: option.optionId, name: option.name, kind: option.kind as AgyPermissionOption['kind']});
  }
  return options;
}

const invalidDecision = () => new BridgeError('agy_invalid_native_decision', '答复与 AGY 原生请求不匹配。');

let stringFormats: Map<string, ReturnType<AjvJsonSchemaValidator['getValidator']>> | undefined;
function matchesStringFormat(value: string, format: unknown): boolean {
  if (format === undefined) return true;
  if (typeof format !== 'string') return false;
  if (!stringFormats) {

    const validator = new AjvJsonSchemaValidator();
    stringFormats = new Map(['email', 'uri', 'date', 'date-time'].map(name => [name, validator.getValidator({type: 'string', format: name})]));
  }
  return stringFormats.get(format)?.(value).valid === true;
}

function matchesStringEnum(value: string, schema: AgyObject): boolean {
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false;
  if (Array.isArray(schema.oneOf) && !schema.oneOf.some(choice => rpcObject(choice)?.const === value)) return false;
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some(choice => rpcObject(choice)?.const === value)) return false;
  return true;
}

function within(value: number, min: unknown, max: unknown): boolean {
  return (typeof min !== 'number' || value >= min) && (typeof max !== 'number' || value <= max);
}

function matchesField(value: unknown, schema: AgyObject): boolean {
  switch (schema.type) {
    case 'string':

      return typeof value === 'string' && schema.pattern === undefined && matchesStringFormat(value, schema.format)
        && within(Array.from(value).length, schema.minLength, schema.maxLength) && matchesStringEnum(value, schema);
    case 'boolean': return typeof value === 'boolean';
    case 'integer':
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) && (schema.type !== 'integer' || Number.isSafeInteger(value))
        && within(value, schema.minimum, schema.maximum);
    case 'array': {
      const items = rpcObject(schema.items);
      return !!items && Array.isArray(value) && within(value.length, schema.minItems, schema.maxItems)
        && new Set(value).size === value.length && value.every(item => typeof item === 'string' && matchesStringEnum(item, items));
    }
    default: return false;
  }
}

export function decisionResult(request: NativeUserRequestContent, decision: AgyNativeDecision): AgyObject {
  if (request.kind === 'permission' && decision.kind === 'permission') {
    if (decision.outcome === 'cancelled') return {outcome: {outcome: 'cancelled'}};
    if (decision.outcome === 'selected' && request.options.some(option => option.optionId === decision.optionId)) {
      return {outcome: {outcome: 'selected', optionId: decision.optionId}};
    }
  } else if (request.kind === 'form' && decision.kind === 'form') {
    if (decision.action === 'cancel' || decision.action === 'decline') return {action: decision.action};
    if (decision.action === 'accept') {
      const props = rpcObject(request.requestedSchema.properties);
      const fields = rpcObject(decision.content);
      if (!props || !fields || (Array.isArray(request.requestedSchema.required)
        && request.requestedSchema.required.some(key => typeof key !== 'string' || !Object.hasOwn(fields, key)))) throw invalidDecision();
      for (const [key, value] of Object.entries(fields)) {
        const schema = Object.hasOwn(props, key) ? rpcObject(props[key]) : undefined;
        if (!schema || !matchesField(value, schema)) throw invalidDecision();
      }
      return {action: 'accept', content: fields};
    }
  }
  throw invalidDecision();
}
