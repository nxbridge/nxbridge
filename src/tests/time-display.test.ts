import test from 'node:test';
import assert from 'node:assert/strict';
import {displayTimestamp} from '../shared/time.js';

test('展示时间统一为 UTC 秒，不把临近下一秒的期限向后舍入',()=>{
  const precise='2026-12-07T08:00:59.999Z';
  for(const value of [precise,Date.parse(precise),new Date(precise),'2026-12-07T16:00:59.999+08:00']){
    assert.equal(displayTimestamp(value),'2026-12-07T08:00:59Z');
    assert.ok(Date.parse(String(displayTimestamp(value)))<=Date.parse(precise));
  }
  assert.equal(displayTimestamp(-1),'1969-12-31T23:59:59Z');
});

test('旧记录的缺失、无效日期和非日期字段原样保留，不阻断结果展示',()=>{
  for(const value of [undefined,null,NaN,Infinity,Number.MAX_SAFE_INTEGER,'未知日期',new Date(NaN),false,{at:1}]){
    assert.equal(displayTimestamp(value),value);
  }
});
