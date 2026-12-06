import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { BridgeError } from '../../shared/errors.js';
import { persistentSocketLocation } from '../../shared/local-paths.js';

export function persistentSocketDirectory(home: string, socketSuffix: string, userHome = homedir()): string {
  const directory = persistentSocketLocation(home, socketSuffix, userHome);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.()) {
    throw new BridgeError('socket_directory_conflict', `持久 Unix socket 需要当前用户拥有的实际目录：${directory}`);
  }

  if ((stat.mode & 0o777) !== 0o700) chmodSync(directory, 0o700);
  return directory;
}
