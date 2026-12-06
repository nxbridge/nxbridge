import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs, { closeSync, existsSync, openSync, readFileSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { capLog, LOG_MAX_BYTES_CEILING } from '../storage/logs.js';
import { temporary } from './support/temporary.js';

test('日志标明轮转窗口的丢失风险，截短后的追加仍通过原句柄写入', t => {
  const file = path.join(temporary(t), 'active.log');
  writeFileSync(file, '历史内容\n'.repeat(100) + '最近日志\n');
  const append = openSync(file, 'a');
  const truncate = fs.ftruncateSync;
  t.mock.method(fs, 'ftruncateSync', (fd: number, length: number) => {
    writeSync(append, '截短前追加\n');
    truncate(fd, length);
    writeSync(append, '截短后追加\n');
  });
  syncBuiltinESMExports();
  try {
    assert.equal(capLog(file, 256), true);
    writeSync(append, '随后追加\n');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    closeSync(append);
  }
  const log = readFileSync(file, 'utf8');
  assert.match(log, /^\[日志轮转：并发追加可能丢失\]\n/);
  assert.doesNotMatch(log, /截短前追加|\0/);
  assert.ok(log.endsWith('最近日志\n截短后追加\n随后追加\n'));
  assert.equal(capLog(file, 256), false);
});

test('日志尾段保留完整 CRLF 行，并丢弃末尾尚未写完的 UTF-8 字符', t => {
  const file = path.join(temporary(t), 'lines.log');
  writeFileSync(file, Buffer.concat([
    Buffer.from('历史内容\r\n'.repeat(100) + '截断候选\r\n最近🌱\r\n'),
    Buffer.from([0xe5, 0xbe]),
  ]));
  assert.equal(capLog(file, 56), true);
  assert.equal(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file)), '[轮转]\n最近🌱\r\n');
});

test('极小容量保留轮转标记，超长记录保留可容纳的 UTF-8 尾段', t => {
  const file = path.join(temporary(t), 'long.log');
  writeFileSync(file, '汉'.repeat(100));
  assert.equal(capLog(file, 24), true);
  assert.equal(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file)), '!\n汉汉汉');
  assert.equal(capLog(file, 1), true);
  assert.equal(readFileSync(file, 'utf8'), '!');
  assert.equal(capLog(file, 1), false);
});

test('活动日志只轮转有界备份，原追加句柄继续写入当前文件', t => {
  const file = path.join(temporary(t), 'backup.log');
  const append = openSync(file, 'a');
  try {
    for (const generation of ['第一代', '第二代', '第三代']) {
      writeSync(append, '历史内容\n'.repeat(100) + generation + '\n');
      assert.equal(capLog(file, 256, 2), true);
    }
    writeSync(append, '当前一代\n');
  } finally {
    closeSync(append);
  }
  assert.ok(readFileSync(file, 'utf8').endsWith('第三代\n当前一代\n'));
  for (const [index, generation] of [[1, '第三代'], [2, '第二代']] as const) {
    const backup = `${file}.${index}`;
    assert.ok(statSync(backup).size <= 256);
    assert.ok(readFileSync(backup, 'utf8').endsWith(generation + '\n'));
  }
  assert.equal(existsSync(file + '.3'), false);
});

test('配置的日志上限再大，轮换也按内存上限计，不会一次分配整份超大日志', t => {
  const file = path.join(temporary(t), 'huge.log');
  writeFileSync(file, Buffer.alloc(LOG_MAX_BYTES_CEILING + 1024, 0x61));
  assert.equal(capLog(file, Number.MAX_SAFE_INTEGER, 1), true);
  assert.ok(statSync(file).size <= LOG_MAX_BYTES_CEILING / 2 + 64);
  assert.ok(statSync(file + '.1').size <= LOG_MAX_BYTES_CEILING + 64);
});
