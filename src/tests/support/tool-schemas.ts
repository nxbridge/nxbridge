import assert from 'node:assert/strict';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import type { JsonSchemaType } from '@modelcontextprotocol/sdk/validation';
import { CONFIG_FIELDS } from '../../config/config-schema.js';

const jsonTypes = new Set(['array', 'boolean', 'integer', 'null', 'number', 'object', 'string']);
const validator = new AjvJsonSchemaValidator();

function schemaObject(input: unknown, path: string): Record<string, unknown> {
  assert.ok(input && typeof input === 'object' && !Array.isArray(input), path + ' 必须是 schema 对象');
  return input as Record<string, unknown>;
}

function assertTypedSchema(input: unknown, path: string, allowImplicitUnionTypes: boolean, objectBranch = false): void {
  const schema = schemaObject(input, path);

  const implicitType = allowImplicitUnionTypes && (schema.anyOf !== undefined ||
    objectBranch && Array.isArray(schema.required) && schema.required.length > 0);
  if (schema.type !== undefined || !implicitType) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    assert.ok(types.length && types.every(type => typeof type === 'string' && jsonTypes.has(type)), path + ' 缺少有效的 type');
    if (types.includes('array')) assert.ok(Object.hasOwn(schema, 'items'), path + ' 缺少 items');
  }
  if (schema.properties !== undefined) {
    for (const [name, child] of Object.entries(schemaObject(schema.properties, path + '.properties'))) {
      assertTypedSchema(child, path + '.properties.' + name, allowImplicitUnionTypes);
    }
  }
  for (const key of ['items', 'additionalProperties']) {
    if (schema[key] === undefined || key === 'additionalProperties' && typeof schema[key] === 'boolean') continue;
    assertTypedSchema(schema[key], path + '.' + key, allowImplicitUnionTypes);
  }
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    const branches = schema[key];
    if (branches === undefined) continue;
    assert.ok(Array.isArray(branches) && branches.length, path + '.' + key + ' 必须含有分支');
    branches.forEach((branch, i) => assertTypedSchema(branch, path + '.' + key + '[' + i + ']',
      allowImplicitUnionTypes, key === 'anyOf' && schema.type === 'object'));
  }
}

export function assertRegisteredToolSchemas(tools: readonly { name: string; inputSchema: unknown }[], surface: string,
  allowImplicitUnionTypes = false): void {
  assert.ok(tools.length, surface + ' 没有注册任何工具');
  for (const tool of tools) {
    const path = surface + '.' + tool.name;
    assert.equal(schemaObject(tool.inputSchema, path).type, 'object', path + ' 需要对象参数');
    assertTypedSchema(tool.inputSchema, path, allowImplicitUnionTypes);
    const validate = validator.getValidator(tool.inputSchema as JsonSchemaType);
    if (tool.name !== 'config') continue;
    const samples = ['on-demand', 'notify', 'allow-verified', 'recommended', 'NXBRIDGE_TOKEN', '文本',
      0, 1, -0.5, true, false, [], [100, 200], ['node', '--argument', '']];
    for (const { key, schema } of CONFIG_FIELDS) {
      const values = samples.filter(value => schema.safeParse(value).success);
      assert.ok(values.length, '需要为配置项 ' + key + ' 补充有效值示例');
      for (const value of values) {
        for (const input of [{ action: 'set', key, value }, { action: 'propose', edits: [{ key, value }] }]) {
          assert.equal(validate(input).valid, true, path + ' 应允许 ' + JSON.stringify(input));
        }
      }
    }
    assert.equal(validate({ action: 'propose', edits: [{ key: 'questions.timeout_ms' }] }).valid, true,
      path + ' 应允许省略编辑的 value');
  }
}
