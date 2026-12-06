import {
  closeSync, existsSync, fstatSync, ftruncateSync, openSync, readSync, renameSync,
  statSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs';

const unavailable = (error: unknown) =>
  ['ENOENT', 'EACCES', 'EPERM', 'EBUSY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '');

function shiftBackups(filename: string, backups: number): void {
  const last = `${filename}.${backups}`;
  if (existsSync(last)) unlinkSync(last);
  for (let index = backups - 1; index >= 1; index--) {
    const source = `${filename}.${index}`;
    if (existsSync(source)) renameSync(source, `${filename}.${index + 1}`);
  }
}


export function rotateLog(filename: string, maxBytes: number, backups: number): boolean {
  try {
    if (statSync(filename).size < maxBytes) return false;
    shiftBackups(filename, backups);
    renameSync(filename, filename + '.1');
    return true;
  } catch (error) {
    if (unavailable(error)) return false;
    throw error;
  }
}

const rotationMarker = Buffer.from('[日志轮转：并发追加可能丢失]\n');
const shortMarker = Buffer.from('[轮转]\n');
const tinyMarker = Buffer.from('!\n');
const utf8Continuation = (byte: number) => (byte & 0xc0) === 0x80;

function utf8End(content: Buffer): number {

  let lead = content.length - 1;
  while (lead >= 0 && utf8Continuation(content[lead]!)) lead--;
  if (lead < 0) return 0;
  const byte = content[lead]!;
  const width = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc2 ? 2 : 1;
  return content.length - lead < width ? lead : content.length;
}

function markedTail(snapshot: Buffer, capacity: number): Buffer {

  const marker = capacity >= rotationMarker.length * 2 ? rotationMarker
    : capacity >= shortMarker.length * 2 ? shortMarker : tinyMarker.subarray(0, capacity);
  let from = snapshot.length - (capacity - marker.length);
  const end = utf8End(snapshot);
  if (snapshot[from - 1] !== 0x0a) {
    const newline = snapshot.indexOf(0x0a, from);
    if (newline >= 0 && newline + 1 < end) from = newline + 1;
    else {

      while (from < end && utf8Continuation(snapshot[from]!)) from++;
    }
  }
  return Buffer.concat([marker, snapshot.subarray(from, end)]);
}


export const LOG_MAX_BYTES_CEILING = 64 * 1024 * 1024;


export function capLog(filename: string, maxBytes: number, backups = 0): boolean {
  maxBytes = Math.min(maxBytes, LOG_MAX_BYTES_CEILING);
  let fd: number | undefined;
  try {
    if (statSync(filename).size <= maxBytes) return false;
    fd = openSync(filename, 'r+');
    const size = fstatSync(fd).size;
    if (size <= maxBytes) return false;

    const capacity = Math.max(1, Math.floor(maxBytes / 2));

    const snapshot = Buffer.allocUnsafe((backups ? maxBytes : capacity) + 1);
    for (let filled = 0; filled < snapshot.length;) {
      const read = readSync(fd, snapshot, filled, snapshot.length - filled, size - snapshot.length + filled);
      if (read === 0) return false;
      filled += read;
    }
    const tail = markedTail(snapshot, capacity);

    for (let written = 0; written < tail.length;) {
      const count = writeSync(fd, tail, written, tail.length - written, written);
      if (count === 0) throw new Error(`写入日志尾段失败：${filename}`);
      written += count;
    }
    ftruncateSync(fd, tail.length);
    if (backups) try {

      shiftBackups(filename, backups);
      writeFileSync(filename + '.1', markedTail(snapshot, maxBytes), { mode: 0o600 });
    } catch (error) {

      if (!unavailable(error)) throw error;
    }
    return true;
  } catch (error) {
    if (unavailable(error)) return false;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
