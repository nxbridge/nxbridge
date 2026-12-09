import assert from 'node:assert/strict';
import test from 'node:test';
import {invalidModHooks, invalidDollarCalls} from './mod-hook-declarations.mjs';

test('打包后的 Mod 钩子只接受顶层函数声明或绑定函数的 const', () => {
  const text = [
    'async function declared(e,t,n){return n(t)}',
    'const bound=async(e,t,n)=>n(t);',
    'var merged=async(e,t,n)=>n(t),other=1;',
    'export function register(o){',
    '  const local=async(e,t,n)=>n(t);',
    "  o('tool.call',{tool:'A'},declared);o('session.start',bound);o('tool.call',{tool:'B'},merged);o('classic.Stop',local);",
    "  o('tool.call',async(e,t,n)=>n(t));o('session.end',other);",
    '}',
  ].join('\n');
  assert.deepEqual(invalidModHooks(text), ['classic.Stop -> local', 'session.end -> other', 'tool.call -> merged']);
});

test('$ 只能交给顶层函数声明、绑定函数的 const 或导入的函数', () => {
  const text = [
    "import { imported } from './other.js';",
    'async function declared($,x){return x}',
    'const bound=async($,x)=>x;',
    'var merged=async($,x)=>x;',
    'export function register(on){',
    '  const local=async($,x)=>x;',
    "  on('session.start',async($,e,next)=>{await declared($,1);await bound($,2);await imported($,3);await local($,4);await merged($,5);await helper.run($,6);new Thing($);$.ui.status(declared);return next(e);});",
    '}',
  ].join('\n');
  assert.deepEqual(invalidDollarCalls(text, 'fixture.js'), ['fixture.js:7: local', 'fixture.js:7: merged', 'fixture.js:7: helper.run', 'fixture.js:7: Thing']);
});
