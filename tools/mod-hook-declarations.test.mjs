import assert from 'node:assert/strict';
import test from 'node:test';
import {invalidModHooks} from './mod-hook-declarations.mjs';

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
